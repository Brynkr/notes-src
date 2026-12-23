// Bundles the server into dist/server.js and the web UI into dist/web/.
// The server has no runtime npm dependencies: dist/ is all you deploy.
import * as esbuild from "esbuild";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buildWindow } from "./build-window.mjs";
import { buildInfo } from "./buildinfo.mjs";

const watch = process.argv.includes("--watch");
const info = buildInfo();
const define = { __BUILD__: JSON.stringify(info) };
fs.rmSync("dist", { recursive: true, force: true });
fs.mkdirSync("dist/web", { recursive: true });
// Which build this is, for the installers: they won't replace a newer installed copy with an older one.
const { version } = JSON.parse(fs.readFileSync("package.json", "utf8"));
fs.writeFileSync("dist/build.json", JSON.stringify({ version, ...info }) + "\n");
fs.cpSync("web/static", "dist/web", { recursive: true });
// xterm.js's stylesheet, loaded with the terminal panel.
fs.copyFileSync("node_modules/@xterm/xterm/css/xterm.css", "dist/web/xterm.css");
// pdf.js's own files for the PDF viewer mode (dist/web/pdfjs/), fetched only when a PDF is opened:
// its worker, and the fonts, character maps, colour profile and decoders that PDFs leave to the viewer.
fs.mkdirSync("dist/web/pdfjs", { recursive: true });
fs.copyFileSync("node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs", "dist/web/pdfjs/pdf.worker.js");
for (const dir of ["cmaps", "standard_fonts", "iccs", "wasm"]) {
  // quickjs is for scripts inside PDFs, which Notes doesn't run.
  fs.cpSync(`node_modules/pdfjs-dist/${dir}`, `dist/web/pdfjs/${dir}`, { recursive: true, filter: (src) => !/quickjs/i.test(src) });
}
// The Linux app window, beside server.js.
fs.copyFileSync("desktop/notes-window.py", "dist/notes-window.py");
// The macOS app, compiled on the Mac by the installer.
fs.copyFileSync("desktop/macos/NotesWindow.swift", "dist/NotesWindow.swift");
// The Windows app window (dist/window/); it can only be built on Windows.
if (process.platform === "win32") {
  try {
    await buildWindow();
  } catch (err) {
    fs.rmSync("dist/window", { recursive: true, force: true });
    console.warn(`  The Notes window wasn't built (${err.message}). Notes will open in a browser instead.`);
  }
}

const server = {
  entryPoints: ["server/main.ts"],
  outfile: "dist/server.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: true,
  banner: { js: "#!/usr/bin/env node" },
  define,
  logLevel: "info",
};
// The web UI is split: app.js holds notes mode; IDE mode and the code
// languages load on demand from dist/web/chunks/ (smaller, faster start).
// @codemirror/lang-markdown imports the full HTML language (with the CSS and
// JavaScript parsers) for raw HTML inside notes; give it a small stand-in so
// none of that is in the start-up code. Everything else (code fences, IDE
// mode) still imports the real package, on demand.
const markdownHtmlLite = {
  name: "markdown-html-lite",
  setup(b) {
    b.onResolve({ filter: /^@codemirror\/lang-html$/ }, (args) =>
      /[\\/]@codemirror[\\/]lang-markdown[\\/]/.test(args.importer) ? { path: path.resolve("web/editor/htmllite.ts") } : undefined,
    );
    // The same for the completion package: lang-markdown wants one class from it, for HTML tag
    // completion that notes don't use. The real one (36 KB) loads with web/editor/typingaids.ts.
    b.onResolve({ filter: /^@codemirror\/autocomplete$/ }, (args) =>
      /[\\/]@codemirror[\\/]lang-markdown[\\/]/.test(args.importer) ? { path: path.resolve("web/editor/completelite.ts") } : undefined,
    );
  },
};

const web = {
  // terminal.js is the pop-out terminal window (terminal.html).
  entryPoints: { app: "web/main.ts", terminal: "web/terminal-window.ts" },
  plugins: [markdownHtmlLite],
  outdir: "dist/web",
  entryNames: "[name]",
  chunkNames: "chunks/[name]-[hash]",
  splitting: true,
  metafile: true,
  bundle: true,
  platform: "browser",
  format: "esm",
  target: ["chrome110", "firefox115", "safari16"],
  minify: !watch,
  sourcemap: true,
  define,
  logLevel: "info",
};

if (watch) {
  await (await esbuild.context(server)).watch();
  await (await esbuild.context(web)).watch();
} else {
  await esbuild.build(server);
  const result = await esbuild.build(web);
  await minifyStyles(web.target);
  preloadStart(result.metafile);
  writeServiceWorker(result.metafile);
}

/**
 * Name the chunks app.js imports in index.html, so the browser asks for all of them along with
 * it. Otherwise it finds them only once app.js has arrived: a whole round trip more at each
 * start, which over the network (the phone, through the Pi) is most of the wait.
 */
function preloadStart(metafile) {
  const app = "dist/web/app.js";
  const start = new Set();
  const add = (file) => {
    for (const i of metafile.outputs[file].imports) {
      if (i.kind !== "import-statement" || i.external || start.has(i.path)) continue;
      start.add(i.path);
      add(i.path);
    }
  };
  add(app);
  const links = [...start].map((f) => `<link rel="modulepreload" href="/${path.relative("dist/web", f).split(path.sep).join("/")}" />`);
  const page = path.join("dist/web", "index.html");
  const html = fs.readFileSync(page, "utf8");
  const mark = "    <!-- __PRELOAD__ -->";
  if (!html.includes(mark)) throw new Error("index.html has no __PRELOAD__ line for the start-up chunks");
  fs.writeFileSync(page, html.replace(mark, links.map((l) => "    " + l).join("\n")));
  const bytes = [app, ...start].reduce((n, f) => n + metafile.outputs[f].bytes, 0);
  console.log(`  start-up JavaScript ${(bytes / 1024).toFixed(0)} KB in ${start.size + 1} files`);
}

/**
 * The stylesheets are sent as written otherwise: style.css holds up the first paint, and a
 * fifth of it is comments and spacing (matters to the phone over the network, not locally).
 * Only for a real build, like the scripts: `--watch` keeps them readable.
 */
async function minifyStyles(target) {
  let before = 0;
  let after = 0;
  for (const name of fs.readdirSync("dist/web").filter((f) => f.endsWith(".css"))) {
    const file = path.join("dist/web", name);
    const text = fs.readFileSync(file, "utf8");
    const out = await esbuild.transform(text, { loader: "css", minify: true, target, sourcefile: name, logLevel: "warning" });
    fs.writeFileSync(file, out.code);
    before += text.length;
    after += out.code.length;
  }
  console.log(`  stylesheets ${(before / 1024).toFixed(0)} KB -> ${(after / 1024).toFixed(0)} KB`);
}

/** Put the build's file list and a per-build cache name into the service worker. */
function writeServiceWorker(metafile) {
  const files = Object.keys(metafile.outputs)
    .filter((f) => f.endsWith(".js") && f.includes("/chunks/"))
    // Not the viewer modes (pdf.js alone is 500 KB): they only work with the server on this computer, so a
    // copy for offline use would never be used, and a phone would download it for nothing.
    .filter((f) => !/\/chunks\/(pdfdoc|pdf|images)-[A-Z0-9]{8}\.js$/.test(f))
    .map((f) => "/" + path.relative("dist/web", f).split(path.sep).join("/"));
  const hash = createHash("sha256").update(fs.readFileSync("dist/web/app.js")).update(files.join()).update(fs.readFileSync("dist/web/style.css")).digest("hex").slice(0, 10);
  const sw = path.join("dist/web", "sw.js");
  const text = fs.readFileSync(sw, "utf8").replace("__BUILD__", hash).replace("/* __CHUNKS__ */", files.map((f) => `, "${f}"`).join(""));
  fs.writeFileSync(sw, text);
  const kb = (f) => (fs.statSync(f).size / 1024).toFixed(0);
  console.log(`  app.js ${kb("dist/web/app.js")} KB at start; ${files.length} on-demand chunks (${files.map((f) => kb("dist/web" + f)).reduce((a, b) => a + Number(b), 0)} KB)`);
}
