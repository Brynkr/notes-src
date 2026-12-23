// IDE mode's Comprehensive level in headless Chrome, against the stand-in
// language server (tests/fakelsp.mjs): that Basic loads none of it, then
// problems, hover, completion, parameter hints, go to definition, references,
// rename across files, formatting, quick fixes, header ↔ source, a crashed
// server coming back, and that switching back to Basic leaves nothing behind.
// Run: npm run test:ui (or: node scripts/build.mjs && node tests/ui/idepro.mjs)

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";
import { launchOptions } from "./chrome.mjs";

const SHOTS = process.env.SHOTS ?? path.resolve("tests/ui/screenshots");
const PORT = 4796;
const FAKE = path.resolve("tests/fakelsp.mjs");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "notes-idepro-"));
const external = path.join(root, "ext", "stdlib.py");
fs.mkdirSync(path.dirname(external));
fs.writeFileSync(external, "# a library outside the notes folder\nthing = 1\n");
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  NOTES_APP_CONFIG_DIR: path.join(root, "c"),
  NOTES_APP_DATA_DIR: path.join(root, "d"),
  NOTES_LSP_COMMANDS: JSON.stringify({ python: [process.execPath, FAKE], cpp: [process.execPath, FAKE] }),
  FAKE_LSP_EXTERNAL: external,
};
fs.writeFileSync(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = T\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n");
const repo = path.join(root, "notes");
const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
};
const onDisk = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const git = (...args) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" });
fs.mkdirSync(repo);
git("init", "-q", "-b", "main");
put("Work/20261219-090000-plan.md", "# Plan\n\nF12 here does nothing.\n");
put("Work/proj/main.py", "import os\n\n\ndef helper(a, b):\n    return a + b\n\n\nvalue = helper(1, 2)\nresult = BUG\nprint(external_thing)\n");
put("Work/proj/util.py", "from main import helper\n\nx = helper(3, 4)\n");
put("Work/proj/driver.c", '#include "driver.h"\n\nint driver_init(void) {\n    return 0;\n}\n');
put("Work/proj/driver.h", "int driver_init(void);\n");
git("add", "-A");
git("commit", "-q", "-m", "auto: 2026-12-19T09:00:00Z laptop");
fs.mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn(process.execPath, ["dist/server.js", "--repo", repo, "--port", String(PORT), "--no-sync"], { env, stdio: ["ignore", "pipe", "pipe"] });
let log = "";
server.stdout.on("data", (d) => (log += d));
server.stderr.on("data", (d) => (log += d));
for (let i = 0; i < 200 && !log.includes("open:"); i++) await sleep(100);

const browser = await puppeteer.launch(launchOptions());
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 800 });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && !m.text().startsWith("Failed to load resource") && errors.push(m.text()));
/** Everything the page asked the server for: what Basic must never fetch. */
const requests = [];
page.on("request", (r) => requests.push(`${r.method()} ${new URL(r.url()).pathname}`));
const asked = (re) => requests.filter((r) => re.test(r));
const step = async (name, fn) => {
  process.stdout.write(`- ${name} … `);
  await fn();
  console.log("ok");
};
const shot = (name) => page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
const waitFor = async (fn, what, ms = 20_000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
};
const activeTitle = () => page.$eval(".pane.active .pane-title", (e) => e.textContent);
const editorText = () => page.$eval(".pane.active .cm-content", (e) => [...e.querySelectorAll(".cm-line")].map((l) => l.textContent).join("\n"));
const chord = async (mods, key) => {
  for (const m of mods) await page.keyboard.down(m);
  await page.keyboard.press(key);
  for (const m of [...mods].reverse()) await page.keyboard.up(m);
};
/** Where the `nth` occurrence of `text` is drawn in the active editor (its middle), for clicks and hovers. */
const placeOf = (text, nth = 0) =>
  page.evaluate(
    (t, n) => {
      const content = document.querySelector(".pane.active .cm-content");
      const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
      let seen = 0;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        for (let i = node.data.indexOf(t); i >= 0; i = node.data.indexOf(t, i + 1)) {
          if (seen++ !== n) continue;
          const range = document.createRange();
          range.setStart(node, i);
          range.setEnd(node, i + t.length);
          const r = range.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }
      }
      return null;
    },
    text,
    nth,
  );
/** Put the cursor inside the `nth` occurrence of `text`. */
const cursorOn = async (text, nth = 0) => {
  const at = await waitFor(() => placeOf(text, nth), `"${text}" in the editor`);
  await page.mouse.click(at.x, at.y);
};
const toEnd = async () => {
  await page.click(".pane.active .cm-content");
  await chord(["Control"], "End");
};
const openFile = async (rel, title) => {
  await page.waitForSelector(`.tree-file[data-path="${rel}"]`);
  await page.click(`.tree-file[data-path="${rel}"]`);
  await waitFor(async () => (await activeTitle()) === title, `${title} open`);
};
const setLevel = async (level) => {
  await page.click('.topbar [aria-label="Settings"]');
  await page.waitForSelector(".dialog-backdrop:not([hidden]) .ide-level");
  await page.select(".ide-level", level);
};
const closeSettings = async () => {
  await page.keyboard.press("Escape");
  await page.waitForSelector(".dialog-backdrop:not([hidden]) .ide-level", { hidden: true });
};
const marked = (cls) => page.$$eval(`.pane.active .${cls}`, (els) => els.map((e) => e.textContent));
/** Whether the Problems panel (under the editors) is showing. */
const problemsOpen = () => page.$eval(".ide-bottom", (e) => !e.hidden);
/** The status bar's count of problems ("1 error, 1 warning"), or null when it shows none. */
const problemCount = () => page.$eval(".statusbar .ide-slot", (e) => e.querySelector(".lsp-problems:not([hidden])")?.textContent ?? null);
const statusText = () => page.$eval(".statusbar .ide-slot", (e) => e.querySelector(".lsp-server:not([hidden])")?.textContent ?? null);
const options = () => page.$$eval(".cm-tooltip-autocomplete li", (els) => els.map((e) => e.querySelector(".cm-completionLabel")?.textContent ?? e.textContent));
/** The stand-in servers now running (Linux and macOS; Windows has no pgrep). */
const fakePids = () => {
  if (process.platform === "win32") return null;
  try {
    return execFileSync("pgrep", ["-f", FAKE], { encoding: "utf8" }).split("\n").filter(Boolean);
  } catch {
    return [];
  }
};

try {
  await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".app .sidebar");
  await page.evaluate(() => {
    window.__toasts = [];
    new MutationObserver((ms) => {
      for (const m of ms) for (const n of m.addedNodes) if (n instanceof HTMLElement && n.querySelector?.(".toast-msg")) window.__toasts.push(n.querySelector(".toast-msg").textContent);
    }).observe(document.body, { childList: true, subtree: true });
  });

  await step("Basic (the default) fetches and starts nothing of Comprehensive", async () => {
    await page.click('.mode-switch [data-mode="work"]');
    await page.click(".ide-btn");
    await page.waitForSelector(".explorer:not([hidden]) .tree-row");
    await page.click(".tree-dir");
    await openFile("Work/proj/main.py", "main.py");
    await waitFor(async () => (await page.$(".pane.active .cm-foldGutter")) !== null, "Basic's own extras");
    await sleep(600);
    assert.deepEqual(asked(/idepro/), [], "its code and stylesheet aren't fetched");
    assert.deepEqual(asked(/\/api\/lsp/), [], "the server isn't asked about language servers");
    assert.equal(await page.$(".pane.active .cm-lsp-gutter"), null);
    assert.equal(await problemsOpen(), false, "no Problems panel");
    assert.equal(await page.$eval(".ide-bottom", (e) => e.childElementCount), 0);
    assert.equal(await statusText(), null);
    assert.deepEqual(fakePids() ?? [], [], "no language server is running");
    // Its keys pass through: F12 changes nothing.
    await cursorOn("helper", 1);
    const before = await editorText();
    await page.keyboard.press("F12");
    await page.keyboard.press("F2");
    await sleep(200);
    assert.equal(await editorText(), before);
    assert.equal(await page.$(".cm-lsp-rename-input"), null);
  });

  await step("Settings → IDE mode → Comprehensive: says which servers were found, and applies at once", async () => {
    await setLevel("comprehensive");
    await waitFor(async () => /Python: node found/.test(await page.$eval(".ide-servers", (e) => e.textContent)), "the servers found");
    assert.match(await page.$eval(".ide-servers", (e) => e.textContent), /C \/ C\+\+: node found/);
    await page.$eval(".ide-level", (e) => e.scrollIntoView({ block: "center" }));
    await shot("40-settings-ide-level");
    await closeSettings();
    await waitFor(async () => (await statusText()) === "node", "the language server ready (status bar)");
    assert.equal(asked(/chunks\/idepro-.*\.js$/).length, 1, "its code, once");
    assert.equal(asked(/^GET \/idepro\.css$/).length, 1);
    assert.equal(asked(/^POST \/api\/lsp$/).length, 1, "one session for the one Python folder");
    if (fakePids()) assert.equal(fakePids().length, 1);
  });

  await step("problems are underlined, marked in the gutter, counted in the status bar and listed in the Problems panel", async () => {
    await waitFor(async () => (await marked("cm-lsp-error")).join() === "BUG", "BUG underlined");
    assert.equal(await page.$$eval(".pane.active .cm-lsp-gutter .cm-lsp-dot-error", (els) => els.length), 1);
    assert.equal(await page.$eval(".pane.active .cm-lsp-dot-error", (e) => e.title), "BUG is not defined (fake fake-bug)");
    await waitFor(async () => (await problemCount()) === "1 error", "the count in the status bar");
    assert.equal(await problemsOpen(), false, "closed until asked for");
    await page.click(".lsp-problems"); // the count opens the panel
    await waitFor(problemsOpen, "the Problems panel");
    await page.waitForSelector(".problems-row");
    assert.deepEqual(await page.$$eval(".problems-row", (els) => els.map((e) => [e.dataset.severity, e.querySelector(".problems-msg").textContent, e.querySelector(".problems-at").textContent])), [["error", "BUG is not defined", "9:10"]]);
    assert.equal(await page.$eval(".problems-file .problems-name", (e) => e.textContent), "main.py");
    await shot("41-problems");
  });

  await step("typing keeps the server in step: a new problem appears where it was typed", async () => {
    await toEnd();
    await page.keyboard.type("\nlater = WARN_ME");
    await waitFor(async () => (await marked("cm-lsp-warning")).join() === "WARN_ME", "the warning underlined");
    assert.deepEqual(await marked("cm-lsp-error"), ["BUG"], "the error is still on BUG");
    await waitFor(async () => (await problemCount()) === "1 error, 1 warning", "two problems");
    // A click in the list goes to the place.
    await page.click('.problems-row[data-severity="warning"]');
    await waitFor(() => page.evaluate(() => getSelection()?.toString() === "WARN_ME"), "WARN_ME selected");
    // Ctrl+Alt+P closes the panel, and opens it again.
    await page.click(".pane.active .cm-content");
    await chord(["Control", "Alt"], "KeyP");
    await waitFor(async () => !(await problemsOpen()), "the panel closed");
    await chord(["Control", "Alt"], "KeyP");
    await waitFor(problemsOpen, "and open again");
    // F4 and Shift+F4 step through the file's problems.
    await chord(["Control"], "Home");
    await page.keyboard.press("F4");
    await waitFor(() => page.evaluate(() => getSelection()?.anchorNode?.parentElement?.closest(".cm-line")?.textContent === "result = BUG"), "F4: the first problem");
    await page.keyboard.press("F4");
    await waitFor(() => page.evaluate(() => getSelection()?.anchorNode?.parentElement?.closest(".cm-line")?.textContent === "later = WARN_ME"), "F4 again: the next");
    await chord(["Shift"], "F4");
    await waitFor(() => page.evaluate(() => getSelection()?.anchorNode?.parentElement?.closest(".cm-line")?.textContent === "result = BUG"), "Shift+F4: back");
  });

  await step("hover: the problem, and the server's documentation", async () => {
    // The editor may still be scrolling after F4: follow the word until it stays where it was.
    let bug = null;
    await waitFor(async () => {
      const now = await placeOf("BUG");
      const still = bug !== null && now.x === bug.x && now.y === bug.y;
      bug = now;
      return still;
    }, "the editor to come to rest");
    await page.mouse.move(bug.x, bug.y);
    await waitFor(async () => (await page.$(".cm-lsp-tip-problem")) !== null, "the problem's tooltip");
    assert.equal(await page.$eval(".cm-lsp-tip-problem", (e) => e.textContent), "BUG is not defined (fake fake-bug)");
    await page.mouse.move(5, 5);
    await waitFor(async () => (await page.$(".cm-lsp-tip")) === null, "the tooltip closing");
    const name = await placeOf("helper", 1);
    await page.mouse.move(name.x - 2, name.y);
    await page.mouse.move(name.x, name.y);
    await waitFor(async () => /Fake docs for helper/.test((await page.$eval(".cm-lsp-tip", (e) => e.textContent).catch(() => "")) ?? ""), "the documentation");
    assert.equal(await page.$eval(".cm-lsp-tip .cm-lsp-code", (e) => e.textContent), "def helper(a, b)", "a code block drawn as one");
    assert.equal(await page.$eval(".cm-lsp-tip strong", (e) => e.textContent), "helper");
    await shot("42-hover");
    await page.mouse.move(5, 5);
  });

  await step("completion: the server's list (each name once), a snippet with tab stops, an import added", async () => {
    await toEnd();
    await page.keyboard.type("\nalp");
    await waitFor(async () => (await options()).includes("alpha_function"), "the server's completions");
    assert.deepEqual(await options(), ["alpha_function", "alpha_value"], "no second copy from the word completions");
    await shot("43-completion");
    await sleep(150);
    await page.keyboard.press("Enter");
    await waitFor(async () => (await editorText()).endsWith("alpha_function(a, b)"), "the snippet");
    await page.keyboard.type("1");
    await page.keyboard.press("Tab");
    await page.keyboard.type("2");
    await waitFor(async () => (await editorText()).endsWith("alpha_function(1, 2)"), "tab stops filled");
    await page.keyboard.press("Escape");
    await toEnd();
    await page.keyboard.type("\nbet");
    await waitFor(async () => (await options()).join() === "beta_import", "beta_import offered");
    await sleep(150); // the list takes keys a moment after it opens (CodeMirror's interactionDelay)
    await page.keyboard.press("Enter");
    await waitFor(async () => (await editorText()).startsWith("import beta\nimport os\n"), "the import added at the top");
    assert.ok((await editorText()).endsWith("\nbeta_import"));
    // After a ".": the trigger character asks for members.
    await page.keyboard.type("\nos.");
    await waitFor(async () => (await options()).join() === "member_one,member_two", "members after the dot");
    await page.keyboard.press("Escape");
  });

  await step("parameter hints follow the arguments", async () => {
    await toEnd();
    await page.keyboard.type("\nhelper(");
    await waitFor(async () => (await page.$(".cm-lsp-signature")) !== null, "the hint");
    assert.equal(await page.$eval(".cm-lsp-signature .cm-lsp-code", (e) => e.textContent), "helper(a: int, b: str) -> None");
    assert.equal(await page.$eval(".cm-lsp-signature .cm-lsp-param", (e) => e.textContent), "a: int");
    await page.keyboard.type("1, ");
    await waitFor(async () => (await page.$eval(".cm-lsp-signature .cm-lsp-param", (e) => e.textContent).catch(() => "")) === "b: str", "the second parameter");
    await shot("44-parameter-hint");
    await page.keyboard.press("Escape");
    await waitFor(async () => (await page.$(".cm-lsp-signature")) === null, "Esc closes it");
  });

  await step("F12 goes to the definition; on the definition it lists the uses, and a pick opens that file", async () => {
    await cursorOn("helper", 1); // value = helper(1, 2)
    await page.keyboard.press("F12");
    await waitFor(() => page.evaluate(() => getSelection()?.toString() === "helper" && getSelection().anchorNode.parentElement.closest(".cm-line").textContent.startsWith("def helper")), "def helper selected");
    await page.keyboard.press("F12"); // on the definition itself: its references
    await page.waitForSelector(".switcher-backdrop:not([hidden]) .switcher-row");
    const rows = await page.$$eval(".switcher-backdrop:not([hidden]) .switcher-row .switcher-title", (els) => els.map((e) => e.textContent));
    assert.ok(rows.some((r) => r.includes("def helper(a, b)") && r.includes("Work/proj/main.py:5")), `the definition's line: ${rows.join(" | ")}`);
    assert.ok(rows.some((r) => r.includes("x = helper(3, 4)") && r.includes("Work/proj/util.py:3")), "a file that isn't open, with its line read by the server");
    await shot("45-references");
    await page.type(".switcher-backdrop:not([hidden]) .switcher-input", "x = helper");
    await page.keyboard.press("Enter");
    await waitFor(async () => (await activeTitle()) === "util.py", "util.py opened");
    await waitFor(() => page.evaluate(() => getSelection()?.toString() === "helper"), "the use selected");
  });

  await step("Ctrl+click goes to a definition outside the folders: shown read-only", async () => {
    await page.click('.pane-tab[data-path="Work/proj/main.py"], .tab[data-path="Work/proj/main.py"]').catch(() => openFile("Work/proj/main.py", "main.py"));
    await waitFor(async () => (await activeTitle()) === "main.py", "back in main.py");
    const at = await waitFor(() => placeOf("external_thing"), "external_thing");
    await page.keyboard.down("Control");
    await page.mouse.click(at.x, at.y);
    await page.keyboard.up("Control");
    await page.waitForSelector(".dialog-backdrop:not([hidden]) .peek .cm-content");
    assert.equal(await page.$eval(".peek-title", (e) => e.textContent), external);
    assert.match(await page.$eval(".peek .cm-content", (e) => e.textContent), /a library outside the notes folder/);
    assert.equal(await page.$eval(".peek .cm-content", (e) => e.getAttribute("contenteditable")), "false");
    await shot("46-peek-outside");
    await page.keyboard.press("Escape");
    await page.waitForSelector(".dialog-backdrop:not([hidden]) .peek", { hidden: true });
  });

  await step("F2 renames everywhere: the open file is edited, the other is saved through the server", async () => {
    await cursorOn("helper", 1);
    await page.keyboard.press("F2");
    await page.waitForSelector(".cm-lsp-rename-input");
    assert.equal(await page.$eval(".cm-lsp-rename-input", (e) => e.value), "helper");
    await shot("47-rename");
    await page.keyboard.type("combine"); // the old name is selected: typing replaces it
    await page.keyboard.press("Enter");
    await waitFor(async () => (await editorText()).includes("def combine(a, b)") && !(await editorText()).includes("helper"), "main.py renamed in the editor");
    await waitFor(() => onDisk("Work/proj/util.py") === "from main import combine\n\nx = combine(3, 4)\n", "util.py renamed on disk");
    await waitFor(() => onDisk("Work/proj/main.py").includes("value = combine(1, 2)"), "main.py autosaved");
    // A name the server refuses says why and changes nothing.
    await cursorOn("combine", 1);
    await page.keyboard.press("F2");
    await page.waitForSelector(".cm-lsp-rename-input");
    await page.keyboard.type("refuse_me");
    await page.keyboard.press("Enter");
    await waitFor(() => page.evaluate(() => window.__toasts.some((t) => /Couldn't rename: That name is taken/.test(t))), "the refusal");
    assert.ok((await editorText()).includes("def combine(a, b)"));
  });

  await step("Shift+Alt+F formats the file", async () => {
    await toEnd();
    await page.keyboard.type("\nspaced = 1   ");
    await chord(["Shift", "Alt"], "KeyF");
    await waitFor(async () => (await editorText()).endsWith("spaced = 1\n") || (await editorText()).endsWith("spaced = 1"), "trailing spaces gone");
    assert.ok(!/[ \t]+$/m.test(await editorText()), "no trailing spaces anywhere");
  });

  await step("Ctrl+. offers quick fixes: an edit, and one the server applies through the client", async () => {
    await toEnd();
    await page.keyboard.type("\nother = BUG");
    await waitFor(async () => (await marked("cm-lsp-error")).length === 2, "two BUGs");
    await cursorOn("BUG", 0);
    await chord(["Control"], "Period");
    await page.waitForSelector('.context-menu[aria-label="Quick fixes"] button');
    assert.deepEqual(await page.$$eval(".context-menu button", (els) => els.map((e) => e.textContent)), ["Replace BUG with FIXED", "Fix every BUG in this file"]);
    await shot("48-quick-fixes");
    await page.click(".context-menu button");
    await waitFor(async () => (await editorText()).includes("result = FIXED") && (await marked("cm-lsp-error")).length === 1, "the one BUG fixed");
    await cursorOn("BUG", 0);
    await chord(["Control"], "Period");
    await page.waitForSelector(".context-menu button");
    await page.click(".context-menu button:nth-of-type(2)");
    await waitFor(async () => (await editorText()).includes("other = FIXED") && (await marked("cm-lsp-error")).length === 0, "every BUG fixed by the server's edit");
    await waitFor(async () => (await problemCount()) === "1 warning", "only the warning is left");
  });

  await step("Alt+O switches between a C file and its header, with its own server for C", async () => {
    await openFile("Work/proj/driver.c", "driver.c");
    // No compile_commands.json in this folder: the status bar and a message say clangd is guessing.
    await waitFor(async () => (await statusText()) === "node (guessing the build)", "the C server ready, and guessing");
    await waitFor(() => page.evaluate(() => window.__toasts.some((t) => /no compile_commands\.json/.test(t))), "the message about compile_commands.json");
    assert.equal(asked(/^POST \/api\/lsp$/).length, 2, "a second session: C / C++ in the same folder");
    await page.click(".pane.active .cm-content");
    await chord(["Alt"], "KeyO");
    await waitFor(async () => (await activeTitle()) === "driver.h", "driver.h");
    await page.click(".pane.active .cm-content");
    await chord(["Alt"], "KeyO");
    await waitFor(async () => (await activeTitle()) === "driver.c", "and back");
  });

  if (process.platform !== "win32") {
    await step("a language server that dies is started again, and its problems come back", async () => {
      await openFile("Work/proj/main.py", "main.py");
      await waitFor(async () => (await marked("cm-lsp-warning")).length === 1, "the warning showing");
      const before = fakePids();
      for (const pid of before) process.kill(Number(pid), "SIGKILL");
      await waitFor(async () => (await marked("cm-lsp-warning")).length === 0, "its problems cleared");
      await waitFor(async () => (await statusText()) === "node" && (await marked("cm-lsp-warning")).length === 1, "restarted, problems back");
      assert.ok(fakePids().every((p) => !before.includes(p)), "new processes");
    });
  }

  await step("performance mode switches it off, and back on after", async () => {
    await openFile("Work/proj/main.py", "main.py"); // (on Windows the step before, which opens it, doesn't run)
    await waitFor(async () => (await marked("cm-lsp-warning")).length === 1, "the warning showing");
    await page.click(".perf-btn");
    await waitFor(async () => (await marked("cm-lsp-warning")).length === 0 && !(await problemsOpen()) && (await statusText()) === null, "all of it gone");
    await waitFor(() => (fakePids() ?? []).length === 0, "its servers stopped");
    await page.click(".perf-btn");
    await waitFor(async () => (await marked("cm-lsp-warning")).length === 1 && (await problemCount()) === "1 warning" && (await problemsOpen()), "back, the panel open as it was left");
  });

  await step("back to Basic: the servers stop and nothing of it is left in the editor", async () => {
    await setLevel("basic");
    await closeSettings();
    await waitFor(async () => (await page.$(".pane.active .cm-lsp-gutter")) === null && (await marked("cm-lsp-warning")).length === 0, "underlines and gutter gone");
    assert.equal(await problemsOpen(), false);
    assert.equal(await page.$eval(".ide-bottom", (e) => e.childElementCount), 0, "the panel's contents are gone");
    assert.equal(await statusText(), null);
    await waitFor(() => (fakePids() ?? []).length === 0, "no language server left running");
    assert.ok(await page.$(".pane.active .cm-foldGutter"), "Basic's own extras are still there");
    const sessions = asked(/^POST \/api\/lsp$/).length;
    await cursorOn("combine", 1);
    await page.keyboard.press("F12");
    await toEnd();
    await page.keyboard.type("\nalp");
    await sleep(500);
    assert.equal(asked(/^POST \/api\/lsp$/).length, sessions, "typing in Basic starts nothing");
    assert.equal(await page.$(".cm-lsp-tip"), null);
    await shot("49-back-to-basic");
  });

  await step("notes mode: its keys do nothing in a note", async () => {
    await page.click(".ide-btn");
    await page.waitForSelector(".note-list .note-row, .note-list .note-title");
    await page.click(".note-list .note-title");
    await waitFor(async () => (await activeTitle()) === "Plan", "the note open");
    await page.click(".pane.active .cm-content");
    const before = await editorText();
    await page.keyboard.press("F12");
    await page.keyboard.press("F2");
    await sleep(200);
    assert.equal(await editorText(), before);
  });

  assert.deepEqual(errors, [], "page errors");
  console.log("\nAll IDE Comprehensive checks passed.");
} catch (err) {
  console.log("FAILED");
  console.error(err);
  console.error(log);
  await page.screenshot({ path: path.join(SHOTS, "failure-idepro.png") }).catch(() => undefined);
  console.error("toasts:", await page.evaluate(() => window.__toasts).catch(() => "?"));
  console.error("page errors:", errors);
  process.exitCode = 1;
} finally {
  await browser.close();
  server.kill();
  if (server.exitCode === null && server.signalCode === null) await new Promise((r) => server.once("exit", r));
  await sleep(300);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
