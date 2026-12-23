// 28 Nov additions, in headless Chrome: IDE code loading on demand, the IDE
// minimap, Ctrl+N, the top-left sidebar toggle, multiple cursors, the "AI
// look" appearance switches, Jama links, images in notes, the terminal panel
// the music player add-on, the podcast player add-on (against a stand-in
// directory and feeds) and Jama hover previews (against a fake Jama).
// Run: npm run test:ui

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";
import { launchOptions } from "./chrome.mjs";
import { CLIENT_ID, CLIENT_SECRET, startFakeJama } from "../fakejama.mjs";
import { startFakePodcasts } from "../fakepodcasts.mjs";

const SHOTS = process.env.SHOTS ?? path.resolve("tests/ui/screenshots");
const PORT = 4793;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "notes-extras-"));
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  NOTES_APP_CONFIG_DIR: path.join(root, "c"),
  NOTES_APP_DATA_DIR: path.join(root, "d"),
  // Secrets in memory, not this PC's credential store.
  NOTES_APP_SECRETS: "memory",
  // System-wide music keys through a stand-in: the run never takes F8 and friends from the PC.
  NOTES_HOTKEYS_HELPER: path.resolve("tests/ui/fake-hotkeys.mjs"),
  FAKE_HOTKEYS_LOG: path.join(root, "hotkeys.log"),
  FAKE_HOTKEYS_FIRE: path.join(root, "hotkeys.fire"),
  // The computer's volume through a stand-in too (pause at 0).
  NOTES_VOLUME_HELPER: path.resolve("tests/ui/fake-volume.mjs"),
  FAKE_VOLUME_LOG: path.join(root, "volume.log"),
  FAKE_VOLUME: path.join(root, "volume.now"),
};
const fakeJama = await startFakeJama();
// Podcast feeds, audio and the directory, all on this computer (nothing goes online).
const fakePods = await startFakePodcasts();
env.NOTES_PODCAST_DIRECTORY = fakePods.base;
fs.writeFileSync(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = T\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n");
const repo = path.join(root, "notes");
const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
};
fs.mkdirSync(repo);
execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env });
put("Home/20261128-100000-tasks.md", "# Tasks\n\nalpha\nbeta\ngamma\n\nTrace PROJ-REQ-123 and GID-4567 here.\n");
put("Work/tool.py", "def main():\n    return 1\n");
const LONG = "Home/20261128-090000-long.md";
put(LONG, "# Long\n\n" + Array.from({ length: 300 }, (_, i) => `Line ${i} of a long note.`).join("\n\n") + "\n");
// A small music folder: playable WAVs (8 kHz silence) with RIFF INFO tags.
const MUSIC = path.join(root, "music");
const wav = (seconds, tags = {}) => {
  const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const chunk = (id, body) => Buffer.concat([Buffer.from(id, "latin1"), u32(body.length), body, body.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0)]);
  const info = Object.entries({ INAM: tags.title, IART: tags.artist, IPRD: tags.album, IGNR: tags.genre, ITRK: tags.track && String(tags.track) })
    .filter(([, v]) => v)
    .map(([k, v]) => chunk(k, Buffer.from(v + "\0")));
  const parts = [Buffer.from("WAVE"), chunk("fmt ", Buffer.concat([u16(1), u16(1), u32(8000), u32(16000), u16(2), u16(16)]))];
  if (info.length) parts.push(chunk("LIST", Buffer.concat([Buffer.from("INFO"), ...info])));
  parts.push(chunk("data", Buffer.alloc(Math.round(16000 * seconds))));
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from("RIFF"), u32(body.length), body]);
};
for (const [rel, data] of [
  ["Lab/Tests/01 - Beep.wav", wav(1, { title: "Beep", artist: "Lab", album: "Tests", track: 1, genre: "Alternative Rap" })],
  ["Lab/Tests/02 - Boop.wav", wav(1, { title: "Boop", artist: "Lab", album: "Tests", track: 2, genre: "Rap/Hip Hop" })],
  ["The Owls/Night/01 - Hoot.wav", wav(1, { title: "Hoot", artist: "The Owls", album: "Night", track: 1 })],
]) {
  fs.mkdirSync(path.dirname(path.join(MUSIC, rel)), { recursive: true });
  fs.writeFileSync(path.join(MUSIC, rel), data);
}
// A second music folder, for Add folder.
const MUSIC2 = path.join(root, "music2");
fs.mkdirSync(path.join(MUSIC2, "Birds", "Dawn"), { recursive: true });
fs.writeFileSync(path.join(MUSIC2, "Birds", "Dawn", "01 - Chirp.wav"), wav(1, { title: "Chirp", artist: "Birds", album: "Dawn", track: 1 }));
// An audiobook folder: a book in three playable parts (a folder of WAVs), a one-file book, and an
// .m4b that only lists (tags, a narrator and Nero chapters in its moov; no audio a browser can play).
const m4b = (seconds, tags, chapters) => {
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const atom = (type, ...body) => { const b = Buffer.concat(body); return Buffer.concat([u32(b.length + 8), Buffer.from(type, "latin1"), b]); };
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(seconds * 1000, 16);
  const ilst = Object.entries(tags).map(([k, v]) => atom(k, atom("data", u32(1), Buffer.alloc(4), Buffer.from(v))));
  const chpl = chapters.flatMap(([at, title]) => { const s = Buffer.alloc(8); s.writeBigUInt64BE(BigInt(at) * 10_000_000n); return [s, Buffer.from([Buffer.byteLength(title)]), Buffer.from(title)]; });
  return Buffer.concat([atom("ftyp", Buffer.from("M4B \0\0\0\0M4B mp42")), atom("moov", atom("mvhd", mvhd), atom("udta", atom("meta", Buffer.alloc(4), atom("ilst", ...ilst)), atom("chpl", Buffer.from([1, 0, 0, 0, 0, 0, 0, 0]), Buffer.from([chapters.length]), ...chpl)))]);
};
const BOOKS = path.join(root, "books");
for (const [rel, data] of [
  ["Ann Author/The Trip/01 - Start.wav", wav(3)],
  ["Ann Author/The Trip/02 - Middle.wav", wav(3)],
  ["Ann Author/The Trip/03 - End.wav", wav(2)],
  ["Short Tale.wav", wav(2, { title: "Short Tale", artist: "Cy Brief" })],
  ["Deep Water.m4b", m4b(9 * 3600 + 120, { "©nam": "Deep Water", "©ART": "Bea Diver", "©nrt": "Nora Reader", "©day": "2019" }, Array.from({ length: 12 }, (_, i) => [i * 2710, i ? `Chapter ${i}: ${["Down", "Dark", "Cold", "Deeper", "The Wreck", "Air", "Lights", "The Reef", "Storm", "Up", "Home"][i - 1]}` : "Opening credits"]))],
]) {
  fs.mkdirSync(path.dirname(path.join(BOOKS, rel)), { recursive: true });
  fs.writeFileSync(path.join(BOOKS, rel), data);
}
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
const requests = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && !m.text().startsWith("Failed to load resource") && errors.push(m.text()));
page.on("request", (r) => requests.push(new URL(r.url()).pathname));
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
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${typeof what === "function" ? what() : what}`);
    await sleep(100);
  }
};
const combo = async (mods, key) => {
  for (const m of mods) await page.keyboard.down(m);
  await page.keyboard.press(key);
  for (const m of [...mods].reverse()) await page.keyboard.up(m);
};
const rootVar = (v) => page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), v);
const read = (rel) => fs.readFileSync(path.join(repo, ...rel.split("/")), "utf8");
const TASKS = "Home/20261128-100000-tasks.md";
const openTasks = async () => {
  await page.waitForSelector(`.note-item[data-path="${TASKS}"]`);
  // Clicked in the page in one go: the list can re-render between finding the row and a puppeteer click.
  await page.$eval(`.note-item[data-path="${TASKS}"]`, (e) => e.click());
  await waitFor(async () => (await page.$eval(".pane.active .pane-title", (e) => e.textContent)) === "Tasks", "Tasks open");
};

try {
  await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".app .sidebar");

  await step("notes mode doesn't download IDE mode or the code languages", async () => {
    await openTasks();
    await sleep(500);
    assert.ok(requests.includes("/app.js"));
    assert.equal(requests.filter((p) => /\/chunks\/(ide|languages|minimap|keyboard|diagnostics|terminal|music|podcasts|palette|codeextras|tableedit)-/.test(p)).length, 0, requests.join(" "));
    // Start-up is app.js and the chunks index.html preloads (scripts/build.mjs): what loads once the page is
    // idle (the typing aids, searching in a note) or on use isn't counted, whenever it happens to arrive.
    const jsBytes = await page.evaluate(() => {
      const start = new Set(["/app.js", ...[...document.querySelectorAll('link[rel="modulepreload"]')].map((l) => new URL(l.href).pathname)]);
      const js = performance.getEntriesByType("resource").filter((r) => r.name.endsWith(".js"));
      const at = (r) => new URL(r.name).pathname;
      return js.filter((r) => start.has(at(r))).reduce((a, r) => a + r.decodedBodySize, 0);
    });
    assert.ok(jsBytes > 300 * 1024 && jsBytes < 610 * 1024, `start-up JavaScript ${Math.round(jsBytes / 1024)} KB`);
    const start = await page.$$eval('link[rel="modulepreload"]', (ls) => ls.map((l) => l.href));
    assert.ok(!start.some((s) => /typingaids|searchkit/.test(s)), "completion and searching in a note wait until the page is up");
    assert.equal(await page.$(".minimap-btn:not([hidden])") && (await page.$eval(".minimap-btn", (e) => getComputedStyle(e).display)), "none", "minimap button hidden outside IDE mode");
  });

  await step("IDE mode loads its code on demand; the minimap shows and can be turned off", async () => {
    await page.click(".ide-btn");
    await page.waitForSelector(".explorer .tree-row");
    assert.ok(requests.some((p) => /\/chunks\/ide-/.test(p)), "IDE chunk loaded");
    await page.click('.mode-switch [data-mode="work"]');
    await page.waitForSelector('.tree-file[data-path="Work/tool.py"]');
    await page.click('.tree-file[data-path="Work/tool.py"]');
    await waitFor(() => requests.some((p) => /\/chunks\/languages-/.test(p)), "languages chunk loaded for a code file");
    await page.waitForSelector(".pane.active .cm-minimap-gutter");
    await shot("32-ide-minimap");
    await page.click(".minimap-btn");
    await waitFor(async () => !(await page.$(".pane.active .cm-minimap-gutter")), "minimap off");
    await page.click(".minimap-btn");
    await page.waitForSelector(".pane.active .cm-minimap-gutter");
    await page.click(".ide-btn"); // back to notes mode: no minimap there
    await waitFor(async () => !(await page.$(".cm-minimap-gutter")), "no minimap in notes mode");
    await page.click('.mode-switch [data-mode="home"]');
  });

  await step("the note list's show/hide button is at the top left", async () => {
    const box = await page.$eval(".sidebar-hide", (e) => e.getBoundingClientRect().toJSON());
    assert.ok(box.left < 40 && box.top < 40, `hide button at ${box.left},${box.top}`);
    await page.click(".sidebar-hide");
    await page.waitForSelector(".app.sidebar-collapsed");
    const show = await page.waitForSelector(".topbar .sidebar-toggle", { visible: true });
    const b2 = await show.evaluate((e) => e.getBoundingClientRect().toJSON());
    assert.ok(b2.left < 40 && b2.top < 40, `show button at ${b2.left},${b2.top}`);
    await show.click();
    await waitFor(async () => !(await page.$(".app.sidebar-collapsed")), "list shown again");
    assert.equal(await page.$eval(".topbar .sidebar-toggle", (e) => getComputedStyle(e).display), "none");
  });

  await step("Ctrl+N starts a new note", async () => {
    await page.click(".pane.active .cm-content");
    await combo(["Control"], "KeyN");
    await page.waitForSelector(".new-input", { visible: true });
    await page.keyboard.press("Escape");
  });

  await step("Ctrl+Alt+Down adds cursors on the lines below; typing edits all of them", async () => {
    await openTasks();
    // Put the cursor at the start of the "alpha" line.
    const alpha = await page.evaluateHandle(() => [...document.querySelectorAll(".pane.active .cm-line")].find((l) => l.textContent === "alpha"));
    const ab = await alpha.boundingBox();
    await page.mouse.click(ab.x + 1, ab.y + ab.height / 2);
    await page.keyboard.press("Home");
    await combo(["Control", "Alt"], "ArrowDown");
    await combo(["Control", "Alt"], "ArrowDown");
    // Cursors are drawn on the next frame.
    await waitFor(async () => (await page.$$eval(".pane.active .cm-cursor", (els) => els.length)) === 3, "three cursors", 5000);
    await page.keyboard.type("- ");
    await waitFor(() => read(TASKS).includes("- alpha\n- beta\n- gamma\n"), "all three lines edited and saved");
    await page.keyboard.press("Escape");
    await waitFor(async () => (await page.$$eval(".pane.active .cm-cursor", (els) => els.length)) === 1, "Esc: one cursor again", 5000);
  });

  await step("appearance: sharp corners, no shadows, plain labels, no tints", async () => {
    await page.click(".appearance-btn");
    await page.waitForSelector(".appearance-panel:not([hidden])");
    const toggle = (label) => page.$$eval(".ap-toggle", (els, l) => els.find((e) => e.textContent.includes(l)).click(), label);
    assert.notEqual(await page.$eval(".appearance-panel", (e) => getComputedStyle(e).boxShadow), "none", "shadow by default");
    await page.$$eval(".segmented button", (els) => els.find((e) => e.textContent === "Sharp").click());
    assert.equal(await rootVar("--r-md"), "0px");
    await toggle("Shadows");
    assert.equal(await page.$eval(".appearance-panel", (e) => getComputedStyle(e).boxShadow), "none");
    await toggle("Capital-letter section labels");
    assert.equal(await page.$eval(".ap-section h3", (e) => getComputedStyle(e).textTransform), "none");
    await toggle("Tinted highlights");
    assert.equal(await page.evaluate(() => document.documentElement.dataset.tints), "off");
    await shot("33-plain-look");
    await page.click(".appearance-panel .ap-foot .btn"); // Reset to defaults
    assert.equal(await page.evaluate(() => document.documentElement.dataset.shadows), "on");
    await page.keyboard.press("Escape");
  });

  await step("Jama: IDs become links once the address is set; Ctrl+click opens Jama's search", async () => {
    await openTasks();
    assert.equal(await page.$(".pane.active .cm-jama"), null, "off until configured");
    const r = await fetch(`http://localhost:${PORT}/api/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Notes-App": "1" },
      body: JSON.stringify({ jamaUrl: "acme.jamacloud.com/" }),
    });
    assert.equal(r.status, 200);
    await page.reload({ waitUntil: "domcontentloaded" });
    await openTasks();
    await page.waitForSelector(".pane.active .cm-jama");
    assert.deepEqual(await page.$$eval(".pane.active .cm-jama", (els) => els.map((e) => e.textContent)), ["PROJ-REQ-123", "GID-4567"]);
    await page.evaluate(() => {
      window.__opened = [];
      window.__realOpen = window.open;
      window.open = (u) => (window.__opened.push(u), null);
    });
    await page.keyboard.down("Control");
    await page.click(".pane.active .cm-jama");
    await page.keyboard.up("Control");
    await sleep(50);
    assert.deepEqual(await page.evaluate(() => window.__opened), ["https://acme.jamacloud.com/perspective.req#/search?term=PROJ-REQ-123"]);
    await page.evaluate(() => (window.open = window.__realOpen));
    await shot("34-jama-links");
  });

  await step("Jama previews: with an API client set up, hovering an ID shows the item; the secret is never sent back; per-device switch", async () => {
    const put = (body) => page.evaluate((b) => fetch("/api/settings", { method: "PUT", headers: { "Content-Type": "application/json", "X-Notes-App": "1" }, body: JSON.stringify(b) }).then((r) => r.json()), body);
    const r = await put({ jamaUrl: fakeJama.url, jamaClientId: CLIENT_ID, jamaClientSecret: CLIENT_SECRET });
    assert.equal(r.settings.jamaSecretSet, true);
    assert.equal(JSON.stringify(r).includes(CLIENT_SECRET), false, "the secret never comes back");
    assert.equal(fs.readFileSync(path.join(env.NOTES_APP_CONFIG_DIR, "config.json"), "utf8").includes(CLIENT_SECRET), false, "not in the settings file");
    await page.reload({ waitUntil: "domcontentloaded" });
    await openTasks();
    await page.waitForSelector(".pane.active .cm-jama");
    const hoverFirst = async () => {
      await page.mouse.move(5, 5);
      const box = await (await page.$(".pane.active .cm-jama")).boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    };
    await hoverFirst();
    await page.waitForSelector(".cm-jama-tip .cm-jama-tip-name", { timeout: 10_000 });
    const tip = await page.$eval(".cm-jama-tip", (e) => e.innerText);
    assert.match(tip, /Requirement · PROJ-REQ-123/);
    assert.match(tip, /Brake light turns on within 100 ms/);
    assert.match(tip, /Brakes · changed/);
    assert.match(tip, /shall turn on within 100 ms/);
    assert.equal(await page.$eval(".cm-jama-tip-open", (a) => a.href), `${fakeJama.url}/perspective.req#/items/101?projectId=7`);
    assert.equal(await page.$eval(".pane.active .cm-jama", (e) => e.hasAttribute("title")), false, "no browser tooltip on top of the card");
    await shot("35-jama-preview");

    // Settings shows it's saved (not the value); Test works with what's saved.
    await page.mouse.move(5, 5);
    await page.click('.topbar [aria-label="Settings"]');
    await page.waitForSelector(".jama-secret");
    assert.match(await page.$eval(".jama-secret", (e) => e.placeholder), /Saved in memory/);
    assert.equal(await page.$eval(".jama-secret", (e) => e.value), "");
    await page.click(".jama-test");
    await waitFor(() => page.$eval(".jama-test-result", (e) => e.textContent === "Connected to Jama."), "test result");
    await page.$eval(".jama-api", (e) => e.scrollIntoView({ block: "center" }));
    await shot("36-jama-settings");
    // The per-device switch turns hovering off at once.
    await page.click(".jama-preview-toggle");
    await page.keyboard.press("Escape");
    await page.waitForSelector(".jama-secret", { hidden: true });
    await hoverFirst();
    await sleep(900);
    assert.equal(await page.$(".cm-jama-tip"), null, "no preview when switched off");
    assert.equal(await page.$eval(".pane.active .cm-jama", (e) => e.hasAttribute("title")), true, "the Ctrl+click hint is back");
    await page.evaluate(() => {
      const a = JSON.parse(localStorage.getItem("notes-app:appearance:v1"));
      localStorage.setItem("notes-app:appearance:v1", JSON.stringify({ ...a, jamaPreview: true }));
    });

    // Another address: the saved secret isn't used (or sent) there until it's entered again.
    const tokens = fakeJama.stats.token;
    const moved = await put({ jamaUrl: "https://elsewhere.example.com" });
    assert.equal(moved.settings.jamaSecretSet, false);
    assert.equal((await page.evaluate(() => fetch("/api/info").then((r) => r.json()))).jamaPreview, false);
    const lookup = await page.evaluate(() => fetch("/api/jama/item?id=PROJ-REQ-123", { headers: { "X-Notes-App": "1" } }).then((r) => r.status));
    assert.equal(lookup, 409, "no secret for this address");
    assert.equal(fakeJama.stats.token, tokens);
    const back = await put({ jamaUrl: fakeJama.url });
    assert.equal(back.settings.jamaSecretSet, true, "the old address gets it back");
  });

  await step("images: a pasted screenshot is shrunk, saved beside the notes, embedded and shown", async () => {
    await openTasks();
    await page.click(".pane.active .cm-content");
    await page.keyboard.down("Control");
    await page.keyboard.press("End");
    await page.keyboard.up("Control");
    await page.evaluate(async () => {
      const c = document.createElement("canvas");
      c.width = 2400;
      c.height = 1200;
      const g = c.getContext("2d");
      g.fillStyle = "#3a7a6a";
      g.fillRect(0, 0, 2400, 1200);
      g.fillStyle = "#f2d16b";
      g.fillRect(200, 200, 800, 400);
      const blob = await new Promise((r) => c.toBlob(r, "image/png"));
      const dt = new DataTransfer();
      dt.items.add(new File([blob], "screenshot.png", { type: "image/png" }));
      document.querySelector(".pane.active .cm-content").dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    const image = await waitFor(() => fs.existsSync(path.join(repo, "Home", "images")) && fs.readdirSync(path.join(repo, "Home", "images")).find((f) => f.endsWith(".webp")), "image saved as WebP");
    await waitFor(() => read(TASKS).includes(`![](images/${image})`), "Markdown inserted and saved");
    const img = await page.waitForSelector(".pane.active .cm-image img");
    await waitFor(() => img.evaluate((e) => e.complete && e.naturalWidth > 0), "image shown");
    assert.equal(await img.evaluate((e) => e.naturalWidth), 1600, "longest side shrunk to 1600 px");
    const kb = fs.statSync(path.join(repo, "Home", "images", image)).size / 1024;
    assert.ok(kb < 300, `small file (${kb.toFixed(0)} KB)`);
    await shot("35-image-in-note");
  });

  await step("performance mode drops the extras at once (and brings them back); diagnostics show timings", async () => {
    await openTasks();
    await page.waitForSelector(".pane.active .cm-image img");
    await page.click(".pane.active .cm-content");
    assert.ok(await page.$(".pane.active .cm-activeLine"), "current line highlighted before");
    await combo(["Control"], "Comma");
    await page.waitForSelector(".perf-toggle");
    await page.click(".perf-toggle");
    await waitFor(() => page.$eval("html", (e) => e.dataset.perf === "on" && e.dataset.shadows === "off"), "html marked");
    await waitFor(async () => !(await page.$(".pane.active .cm-image")), "image preview gone");
    assert.equal(await page.$(".pane.active .cm-activeLine"), null, "no current-line highlight");
    assert.equal(await page.$eval(".pane.active .cm-content", (e) => e.getAttribute("spellcheck")), "false");
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("notes-app:appearance:v1")).performance), true, "kept on this device");
    // Diagnostics, from the same Settings section.
    await page.evaluate(() => [...document.querySelectorAll(".dialog-body button")].find((b) => b.textContent === "Diagnostics…").click());
    await page.waitForSelector(".diag-dialog");
    // Only the 12 routes with the most time in all are listed, so which ones varies with the machine: any will do.
    await waitFor(() => page.$eval(".diag-dialog", (e) => e.textContent.includes("Server timings") && /(GET|PUT|POST) \/api\/\w+/.test(e.textContent)), "server timings listed");
    assert.match(await page.$eval(".diag-dialog", (e) => e.textContent), /Typing and responsiveness/);
    assert.match(await page.$eval(".diag-dialog", (e) => e.textContent), /Performance modeon/);
    await shot("36-diagnostics");
    await page.keyboard.press("Escape");
    await waitFor(() => page.$eval(".diag-dialog", (e) => e.closest(".dialog-backdrop").hidden), "diagnostics closed");
    await page.$eval(".perf-toggle", (e) => e.click());
    await page.keyboard.press("Escape");
    await waitFor(() => page.$eval("html", (e) => e.dataset.perf === "off"), "off again");
    await page.waitForSelector(".pane.active .cm-image img");
  });

  await step("the ⚡ button in the top bar (left of IDE) is the same performance switch", async () => {
    const [perf, ideBox] = await Promise.all([page.$eval(".perf-btn", (e) => e.getBoundingClientRect().toJSON()), page.$eval(".ide-btn", (e) => e.getBoundingClientRect().toJSON())]);
    assert.ok(perf.right <= ideBox.left + 1 && ideBox.left - perf.right < 12 && Math.abs(perf.top - ideBox.top) < 2, `⚡ at ${perf.left}, IDE at ${ideBox.left}`);
    assert.equal(await page.$eval(".perf-btn", (e) => e.getAttribute("aria-pressed")), "false");
    await page.click(".perf-btn");
    await waitFor(() => page.$eval("html", (e) => e.dataset.perf === "on"), "performance mode on");
    assert.equal(await page.$eval(".perf-btn", (e) => e.getAttribute("aria-pressed")), "true");
    await waitFor(async () => !(await page.$(".pane.active .cm-image")), "image preview gone");
    await shot("37-perf-button");
    await combo(["Control"], "Comma");
    await page.waitForSelector(".perf-toggle");
    assert.equal(await page.$eval(".perf-toggle", (e) => e.checked), true, "Settings shows it on");
    await page.keyboard.press("Escape");
    await page.click(".perf-btn");
    await waitFor(() => page.$eval("html", (e) => e.dataset.perf === "off"), "off again");
    await page.waitForSelector(".pane.active .cm-image img");
  });

  await step("image viewer add-on: off, a click does nothing and no code is loaded; on, a click opens the picture over the window", async () => {
    await openTasks();
    const viewerLoaded = () => page.evaluate(() => performance.getEntriesByType("resource").some((r) => r.name.includes("chunks/imageviewer-")));
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("notes-app:appearance:v1") ?? "{}").imageViewer ?? false), false, "off by default");
    await page.click(".pane.active .cm-image img");
    await sleep(300);
    assert.equal(await page.$(".image-viewer"), null, "off: nothing opens");
    assert.equal(await viewerLoaded(), false, "off: its code isn't fetched");
    // A second, small picture, to step to.
    await page.click(".pane.active .cm-content");
    await page.keyboard.down("Control");
    await page.keyboard.press("End");
    await page.keyboard.up("Control");
    await page.evaluate(async () => {
      const c = document.createElement("canvas");
      c.width = 600;
      c.height = 300;
      const g = c.getContext("2d");
      g.fillStyle = "#7a3a5a";
      g.fillRect(0, 0, 600, 300);
      const blob = await new Promise((r) => c.toBlob(r, "image/png"));
      const dt = new DataTransfer();
      dt.items.add(new File([blob], "small.png", { type: "image/png" }));
      document.querySelector(".pane.active .cm-content").dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    await waitFor(async () => (await page.$$(".pane.active .cm-image img")).length === 2, "two pictures in the note");
    await waitFor(() => page.$$eval(".pane.active .cm-image img", (els) => els.every((e) => e.complete && e.naturalWidth > 0)), "both shown");
    await waitFor(() => (read(TASKS).match(/!\[\]\(images\//g) ?? []).length === 2, "both saved in the note");
    const before = read(TASKS);
    // On, in Appearance.
    await page.click(".appearance-btn");
    await page.waitForSelector(".ap-image-viewer");
    assert.equal(await page.$eval(".ap-image-viewer", (e) => e.checked), false);
    await page.click(".ap-image-viewer");
    await page.keyboard.press("Escape");
    await waitFor(() => page.$eval("html", (e) => e.dataset.imageViewer === "on"), "switched on");
    await waitFor(viewerLoaded, "its code is fetched once the app is idle");
    // Click the first picture (1600 × 800): it fills the 1280 × 800 window, fitted.
    const box = () => page.$eval(".iv-img", (e) => e.getBoundingClientRect().toJSON());
    await (await page.$$(".pane.active .cm-image img"))[0].click();
    await page.waitForSelector(".image-viewer:not([hidden])");
    const whole = await page.$eval(".image-viewer", (e) => e.getBoundingClientRect().toJSON());
    assert.deepEqual([whole.left, whole.top, whole.width, whole.height], [0, 0, 1280, 800], "over the whole window");
    await waitFor(async () => Math.round((await box()).width) === 1280, "fitted to the window");
    let b = await box();
    assert.deepEqual([b.left, b.top, b.height].map(Math.round), [0, 80, 640], "centred");
    assert.equal(await page.$eval(".iv-count", (e) => e.textContent), "1 / 2");
    assert.equal(await page.$eval(".image-viewer", (e) => e === document.activeElement), true, "the viewer has the keyboard");
    await shot("37b-image-viewer");
    // Hold the left button: zoomed in (2× the fitted size here), the spot under the pointer staying put.
    await page.mouse.move(640, 400);
    await page.mouse.down();
    await waitFor(async () => Math.round((await box()).width) === 2560, "zoomed while held");
    b = await box();
    assert.deepEqual([b.left, b.top].map(Math.round), [-640, -240], "zoomed about the pointer");
    assert.equal(await page.$eval(".iv-close", (e) => getComputedStyle(e).visibility), "hidden", "buttons out of the way while zoomed");
    // Moving the pointer travels across the picture.
    await page.mouse.move(320, 200, { steps: 4 });
    await waitFor(async () => Math.round((await box()).left) === -320, "moved with the pointer");
    assert.equal(Math.round((await box()).top), -40);
    await page.mouse.move(0, 80, { steps: 4 });
    await waitFor(async () => Math.round((await box()).left) === 0 && Math.round((await box()).top) === 0, "the corner of the fitted picture shows the corner of the zoomed one");
    await shot("37c-image-viewer-zoomed");
    // Letting go: back to the fitted view.
    await page.mouse.up();
    await waitFor(async () => Math.round((await box()).width) === 1280 && Math.round((await box()).top) === 80, "fitted again on release");
    // The wheel and the arrow keys step through the note's pictures; a small one keeps its size.
    await page.mouse.move(640, 400);
    await page.mouse.wheel({ deltaY: 120 });
    await waitFor(() => page.$eval(".iv-count", (e) => e.textContent === "2 / 2"), "wheel: next picture");
    await waitFor(async () => Math.round((await box()).width) === 600, "shown at its own size");
    b = await box();
    assert.deepEqual([b.left, b.top].map(Math.round), [340, 250], "centred");
    assert.equal(await page.$eval(".iv-next", (e) => e.disabled), true, "no further");
    await page.keyboard.press("ArrowLeft");
    await waitFor(() => page.$eval(".iv-count", (e) => e.textContent === "1 / 2"), "arrow key: back");
    await waitFor(async () => Math.round((await box()).width) === 1280, "the first picture again");
    await page.click(".iv-next");
    await waitFor(() => page.$eval(".iv-count", (e) => e.textContent === "2 / 2"), "button: next picture");
    // Keys don't reach the note or the app behind.
    await page.keyboard.type("zz");
    await combo(["Control"], "KeyP");
    await sleep(200);
    assert.equal(await page.$eval(".switcher-backdrop", (e) => e.hidden), true, "no app shortcuts behind the viewer");
    // Esc: back to the note, as it was.
    await page.keyboard.press("Escape");
    await waitFor(() => page.$eval(".image-viewer", (e) => e.hidden), "closed by Esc");
    assert.equal(await page.evaluate(() => !!document.activeElement?.closest(".pane.active .cm-editor")), true, "the keyboard is back in the note");
    await sleep(300);
    assert.equal(await page.$eval(".pane.active .cm-content", (e) => e.textContent.includes("zz")), false, "nothing typed into the note");
    assert.equal(read(TASKS), before, "note untouched");
    // Opens on the picture that was clicked; the close button closes too.
    await (await page.$$(".pane.active .cm-image img"))[1].click();
    await page.waitForSelector(".image-viewer:not([hidden])");
    assert.equal(await page.$eval(".iv-count", (e) => e.textContent), "2 / 2", "opens on the one clicked");
    await page.click(".iv-close");
    await waitFor(() => page.$eval(".image-viewer", (e) => e.hidden), "closed by its button");
    // Off again: gone from the page, and a click does nothing.
    await page.click(".appearance-btn");
    await page.waitForSelector(".ap-image-viewer");
    await page.click(".ap-image-viewer");
    await page.keyboard.press("Escape");
    await waitFor(async () => !(await page.$(".image-viewer")), "removed when switched off");
    await page.click(".pane.active .cm-image img");
    await sleep(300);
    assert.equal(await page.$(".image-viewer"), null, "off: nothing opens");
  });

  await step("images in the Linux window: an empty paste asks the window for the clipboard's image; text is pasted as text", async () => {
    // WebKitGTK gives a paste event nothing for an image on the clipboard: no files, not even a type. The page then
    // asks the window, which reads the clipboard itself (desktop/notes-window.py); the window is faked here.
    // (After the image viewer step, which counts this note's pictures.)
    await openTasks();
    await page.click(".pane.active .cm-content");
    await page.keyboard.down("Control");
    await page.keyboard.press("End");
    await page.keyboard.up("Control");
    const images = () => fs.readdirSync(path.join(repo, "Home", "images")).length;
    const inNote = () => (read(TASKS).match(/!\[\]\(images\//g) ?? []).length;
    const [files, pictures, shown] = [images(), inNote(), (await page.$$(".pane.active .cm-image img")).length];
    const asked = await page.evaluate(() => {
      const c = document.createElement("canvas");
      c.width = 300;
      c.height = 200;
      const g = c.getContext("2d");
      g.fillStyle = "#b04a3a";
      g.fillRect(0, 0, 300, 200);
      const png = c.toDataURL("image/png");
      const asked = [];
      window.webkit = {
        messageHandlers: {
          notes: {
            postMessage: (m) => {
              asked.push(m.split(":")[0]);
              if (m.startsWith("clipboardImage:")) setTimeout(() => window.__notesNative.reply(m.split(":")[1], png), 50);
            },
          },
        },
      };
      const ed = document.querySelector(".pane.active .cm-content");
      const paste = (dt) => ed.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      const text = new DataTransfer();
      text.setData("text/plain", "pasted words");
      paste(text);
      const forText = asked.length;
      paste(new DataTransfer());
      return { forText, all: asked };
    });
    assert.equal(asked.forText, 0, "pasting text doesn't ask the window");
    assert.deepEqual(asked.all, ["clipboardImage"], "an empty paste asks the window for the clipboard's image");
    await waitFor(() => images() === files + 1, "the window's image saved");
    await waitFor(() => inNote() === pictures + 1 && read(TASKS).includes("pasted words"), "inserted after the pasted text");
    await page.evaluate(() => delete window.webkit);
    await page.waitForFunction((n) => document.querySelectorAll(".pane.active .cm-image img").length === n, {}, shown + 1);
  });

  await step("Appearance → Smooth scrolling off: a wheel step scrolls at once", async () => {
    await page.click(`.note-item[data-path="${LONG}"]`);
    await waitFor(async () => (await page.$eval(".pane.active .pane-title", (e) => e.textContent)) === "Long", "long note open");
    const box = await (await page.$(".pane.active .cm-scroller")).boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    // Record whether the browser's own (animated) scroll was cancelled.
    await page.evaluate(() => {
      window.__wheelCancelled = [];
      // Read after the event has gone through every listener (ours may be added later).
      window.addEventListener("wheel", (e) => setTimeout(() => window.__wheelCancelled.push(e.defaultPrevented)));
    });
    await page.mouse.wheel({ deltaY: 120 });
    await sleep(200);
    assert.deepEqual(await page.evaluate(() => window.__wheelCancelled), [false], "smooth (browser) scrolling by default");
    // In Appearance (it was in Settings), under Layout.
    await page.click(".appearance-btn");
    await page.waitForSelector(".smooth-toggle");
    assert.equal(await page.$eval(".smooth-toggle", (e) => e.closest(".ap-section")?.getAttribute("aria-label")), "Layout", "in Appearance → Layout");
    assert.equal(await page.$eval(".smooth-toggle", (e) => e.checked), true, "on by default");
    await page.click(".smooth-toggle");
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("notes-app:appearance:v1")).smoothScroll), false, "kept on this device");
    await page.$eval(".pane.active .cm-scroller", (e) => (e.scrollTop = 0));
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.evaluate(() => (window.__wheelCancelled.length = 0));
    await page.mouse.wheel({ deltaY: 120 });
    assert.equal(await page.$eval(".pane.active .cm-scroller", (e) => e.scrollTop), 120, "moved the whole step at once");
    await sleep(50);
    assert.deepEqual(await page.evaluate(() => window.__wheelCancelled), [true]);
    // Ctrl+wheel (zoom) is left to the browser.
    await page.keyboard.down("Control");
    await page.mouse.wheel({ deltaY: 120 });
    await page.keyboard.up("Control");
    assert.deepEqual(await page.evaluate(() => window.__wheelCancelled), [true, false]);
    // Back on: the browser scrolls again.
    await page.click(".appearance-btn");
    await page.waitForSelector(".smooth-toggle");
    await page.click(".smooth-toggle");
    await page.keyboard.press("Escape");
    await page.mouse.wheel({ deltaY: 120 });
    await sleep(50);
    assert.deepEqual(await page.evaluate(() => window.__wheelCancelled), [true, false, false]);
  });

  await step("terminal: opens under the panes in the note's folder, runs commands, pops out and comes back, Ctrl+` hides it", async () => {
    const termText = () => page.$eval(".terminal-host .term-view:not([hidden]) .xterm-rows", (e) => e.textContent ?? "").catch(() => "");
    await openTasks();
    await page.waitForSelector(".terminal-btn:not([hidden])");
    await page.click(".terminal-btn");
    await page.waitForSelector(".terminal-host:not([hidden]) .xterm-rows");
    assert.ok(requests.some((p) => /\/chunks\/terminal-/.test(p)), "terminal code loads on first use");
    assert.equal(await page.$eval(".terminal-btn", (e) => e.getAttribute("aria-pressed")), "true");
    // Under the panes, above the status bar, full width of the main area.
    const [grid, term, bar] = await Promise.all([".pane-grid", ".terminal-host", ".statusbar"].map((q) => page.$eval(q, (e) => e.getBoundingClientRect().toJSON())));
    assert.ok(term.top >= grid.bottom - 1 && term.bottom <= bar.top + 1 && term.height > 100, JSON.stringify({ grid, term, bar }));
    await page.click(".terminal-host .xterm");
    await page.keyboard.type("echo term-ok-123");
    await page.keyboard.press("Enter");
    await waitFor(async () => (await termText()).split("term-ok-123").length >= 3, "the command and its output");
    // Started in the open note's folder (Home), so it can be listed.
    await page.keyboard.type("ls"); // Git Bash on Windows (the first shell when Git for Windows is installed)
    await page.keyboard.press("Enter");
    await waitFor(async () => (await termText()).includes("20261128-100000-tasks.md"), "the note's folder listed");
    const bg = await page.$eval(".terminal-host .xterm-scrollable-element", (e) => getComputedStyle(e).backgroundColor);
    const want = await page.evaluate((v) => { const d = document.createElement("div"); d.style.color = v; document.body.append(d); const c = getComputedStyle(d).color; d.remove(); return c; }, await rootVar("--bg"));
    assert.equal(bg, want, "terminal uses the theme's background");
    await shot("39-terminal");

    // Pop out: the panel shows where it went; closing the window brings it back.
    assert.equal(await page.$eval('.terminal-host [aria-label="Open in its own window"]', (e) => e.disabled), false, "pop-out button enabled");
    await page.click('.terminal-host [aria-label="Open in its own window"]');
    await sleep(1500);
    const popTarget = await browser.waitForTarget((t) => t.url().includes("/terminal.html?id="), { timeout: 10_000 });
    const pop = await popTarget.page();
    await pop.waitForSelector(".xterm-rows");
    await waitFor(() => page.$eval(".terminal-host .term-overlay", (e) => !e.hidden), "panel says it moved");
    await waitFor(async () => (await pop.$eval(".xterm-rows", (e) => e.textContent)).includes("term-ok-123"), "scrollback in the window");
    await pop.close();
    await waitFor(() => page.$eval(".terminal-host .term-overlay", (e) => e.hidden), "back in the panel");

    // Ctrl+` from inside the terminal hides the panel; again shows it with the same terminal.
    await page.click(".terminal-host .xterm");
    await combo(["Control"], "Backquote");
    await waitFor(() => page.$eval(".terminal-host", (e) => e.hidden), "panel hidden");
    await combo(["Control"], "Backquote");
    await waitFor(() => page.$eval(".terminal-host", (e) => !e.hidden), "panel shown");
    assert.equal((await page.$$(".term-tab")).length, 1, "the same terminal, not a new one");
    // Shortcuts that mean something to a shell go to it: Ctrl+K (kill line) doesn't start a chord.
    await page.click(".terminal-host .xterm");
    await combo(["Control"], "KeyK");
    assert.equal(await page.$eval(".key-hint", (e) => e.hidden), true, "no chord hint");

    // Closing the last terminal ends it on the server and hides the panel.
    await page.click('.terminal-host [aria-label="Close this terminal"]');
    await waitFor(() => page.$eval(".terminal-host", (e) => e.hidden), "panel hidden after closing");
    await waitFor(async () => (await page.evaluate(() => fetch("/api/terminal").then((r) => r.json()))).sessions.length === 0, "session ended");
  });

  await step("music: off by default; switched on in Appearance, the bottom-left button opens the library; albums play in order; the bar moves", async () => {
    assert.equal(await page.$eval(".music-btn", (e) => e.hidden), true, "no music button until the add-on is on");
    assert.equal(requests.some((p) => /\/chunks\/music-/.test(p)), false, "music code not loaded while off");
    const put = await page.evaluate((folder) => fetch("/api/settings", { method: "PUT", headers: { "Content-Type": "application/json", "X-Notes-App": "1" }, body: JSON.stringify({ musicFolder: folder }) }).then((r) => r.status), MUSIC);
    assert.equal(put, 200);
    await page.click(".appearance-btn");
    const toggle = await page.waitForSelector("xpath/.//label[contains(., 'Music player (add-on)')]");
    await toggle.click();
    await page.keyboard.press("Escape");
    await page.waitForSelector(".music-btn:not([hidden])");
    assert.ok(requests.some((p) => /\/chunks\/music-/.test(p)), "music code loads once it's switched on");
    const [btn, bar] = await Promise.all([".music-btn", ".statusbar"].map((q) => page.$eval(q, (e) => e.getBoundingClientRect().toJSON())));
    assert.ok(btn.left - bar.left < 20, "the music button is at the bottom left");
    await page.waitForSelector(".sidebar .music-slot-sidebar:not([hidden]) .now-playing");

    await page.click(".music-btn");
    await page.waitForSelector(".music-view:not([hidden]) .music-card");
    assert.deepEqual(await page.$$eval(".music-card .music-card-title", (els) => els.map((e) => e.textContent)), ["Tests", "Night"], "albums sorted by artist (The Owls under O)");
    const [view, grid] = await Promise.all([".music-view", ".pane-grid"].map((q) => page.$eval(q, (e) => e.getBoundingClientRect().toJSON())));
    assert.ok(Math.abs(view.width - grid.width) < 2 && view.bottom >= grid.bottom - 1, "the library covers the panes");
    await shot("40-music-albums");
    // A play button on each cover plays the album straight away.
    await page.hover('.music-card[data-album*="night"]');
    await page.click('.music-card-wrap:has([data-album*="night"]) .music-card-play');
    await waitFor(() => page.$eval(".np-title", (e) => e.textContent === "Hoot"), "cover's play button plays the album");
    await page.click('.music-card[data-album*="tests"]');
    await page.waitForSelector(".music-detail-head");
    assert.deepEqual(await page.$$eval(".music-track .mt-title", (els) => els.map((e) => e.textContent)), ["Beep", "Boop"]);
    await page.click(".music-play-all");
    await waitFor(() => page.$eval(".np-title", (e) => e.textContent === "Beep"), "playing the first song");
    await waitFor(() => page.$eval(".music-track.playing .mt-title", (e) => e.textContent === "Beep").catch(() => false), "row marked as playing");
    await waitFor(() => page.$eval(".np-title", (e) => e.textContent === "Boop"), "moves on to the next song", 10_000);
    await shot("41-music-album");
    // The queue plays to its end; play then starts the whole of it again.
    await waitFor(() => page.$eval(".np-play", (e) => e.title === "Play"), "stops at the end of the queue", 10_000);
    await page.$eval(".np-play", (e) => e.click());
    await waitFor(() => page.$eval(".np-title", (e) => e.textContent === "Beep"), "play at the end starts the queue again");
    await waitFor(() => page.$eval(".np-title", (e) => e.textContent === "Boop"), "and plays through it", 10_000);

    // Appearance can make the playing song stand out more: its whole row, not only the title.
    const rowBg = () => page.$eval(".music-track.playing", (e) => getComputedStyle(e).backgroundColor);
    await page.$eval(".music-play-all", (e) => e.click());
    await page.waitForSelector(".music-track.playing");
    const plain = await rowBg();
    await page.click(".appearance-btn");
    await (await page.waitForSelector("xpath/.//label[contains(., 'Make the playing song stand out more')]")).click();
    await page.keyboard.press("Escape");
    await page.waitForSelector(".music-view.strong-playing");
    assert.notEqual(await rowBg(), plain, "the playing row is filled");
    await shot("41b-music-strong-playing");
    await page.click('.music-tabs [data-view="queue"]');
    await page.waitForSelector(".music-queue .music-track.current");
    await shot("41c-music-strong-queue");

    // The queue follows the player while it is open. Each of these reads the page in one go, straight
    // after the click (nothing is awaited in between), so the songs' length (a second) doesn't matter.
    const queueRows = () =>
      page.evaluate(() => ({
        titles: [...document.querySelectorAll(".music-queue .music-track .mt-title")].map((e) => e.textContent),
        current: [...document.querySelectorAll(".music-queue .music-track.current .mt-title")].map((e) => e.textContent),
        bar: document.querySelector(".np-title").textContent,
      }));
    // Double-click the row that shows `title`, or click its × (`remove`): what the queue and the bar show then.
    const onQueueRow = (title, remove = false) =>
      page.evaluate(
        (title, remove) => {
          const row = [...document.querySelectorAll(".music-queue .music-track")].find((r) => r.querySelector(".mt-title").textContent === title);
          if (remove) {
            row.querySelector(".mt-action").focus();
            row.querySelector(".mt-action").click();
          } else row.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
          return {
            titles: [...document.querySelectorAll(".music-queue .music-track .mt-title")].map((e) => e.textContent),
            current: [...document.querySelectorAll(".music-queue .music-track.current .mt-title")].map((e) => e.textContent),
            bar: document.querySelector(".np-title").textContent,
          };
        },
        title,
        remove,
      );
    assert.deepEqual(await onQueueRow("Beep"), { titles: ["Beep", "Boop"], current: ["Beep"], bar: "Beep" }, "double-click plays that row, and the highlight goes to it");
    // The song moves on (waited for by name): the highlight, and the filled row, go with it.
    let rows;
    await waitFor(async () => (rows = await queueRows()).bar === "Boop", "the song moves on with the queue open", 10_000);
    assert.deepEqual(rows.current, ["Boop"], "the highlight moved to the playing song");
    const fills = await page.$$eval(".music-queue .music-track", (els) => els.map((e) => getComputedStyle(e).backgroundColor));
    assert.notEqual(fills[1], fills[0], "and so did the fill of 'stand out more'");
    assert.equal(await page.$eval(".music-queue .music-track .mt-num", (e) => getComputedStyle(e, "::before").content), "none", "no ▶ left on the song before");
    await shot("41f-music-queue-follows");
    // Shuffle from the bar with the queue open: the playing song (Boop) goes first, and the rows are the
    // new order, so a double-click or the × acts on the song its row shows.
    await page.click(".np-sidebar .np-shuffle");
    assert.deepEqual(await queueRows(), { titles: ["Boop", "Beep"], current: ["Boop"], bar: "Boop" }, "the queue shows the shuffled order");
    assert.deepEqual(await onQueueRow("Beep"), { titles: ["Boop", "Beep"], current: ["Beep"], bar: "Beep" }, "shuffled: double-click plays the song its row shows");
    assert.deepEqual(await onQueueRow("Boop", true), { titles: ["Beep"], current: ["Beep"], bar: "Beep" }, "shuffled: × takes out the song its row shows");
    assert.match(await page.$eval(".music-queue-head", (e) => e.textContent), /^1 song\b/, "the count follows");
    assert.equal(await page.evaluate(() => document.activeElement?.matches(".music-queue .music-track") && document.activeElement.dataset.i), "0", "the focus stays in the list after ×");
    await shot("41g-music-queue-shuffled");
    await page.click(".np-sidebar .np-shuffle");
    assert.deepEqual((await queueRows()).titles, ["Beep"], "shuffle off again");

    // Edit a song's details: written into its file. Renaming an artist changes all their songs.
    await page.click('.music-tabs [data-view="artists"]');
    await page.click('.music-tabs [data-view="albums"]');
    await page.click('.music-card[data-album*="tests"]');
    await page.waitForSelector(".music-detail-head");
    // The album again, both songs (the queue checks above took one out).
    await page.click(".music-play-all");
    await page.$eval(".music-track .mt-edit", (e) => e.click());
    await page.waitForSelector(".music-edit-dialog");
    await shot("41d-music-edit-song");
    await page.click(".music-edit-dialog [name=title]", { count: 3 });
    await page.keyboard.type("Beep (edited)");
    await page.click(".music-edit-save");
    await page.waitForSelector(".music-edit-dialog", { hidden: true });
    await waitFor(() => page.$eval(".music-track .mt-title", (e) => e.textContent === "Beep (edited)"), "the new title in the list");
    await page.$eval(".music-edit-all", (e) => e.click());
    await page.waitForSelector(".music-edit-dialog");
    await page.click(".music-edit-dialog [name=album]", { count: 3 });
    await page.keyboard.type("Trials");
    await page.click(".music-edit-save");
    await waitFor(() => page.$eval(".music-detail-text h3", (e) => e.textContent === "Trials"), "the album page follows its new name");
    const artist = await page.$eval(".music-detail-text p", (e) => e.textContent.split(" · ")[0]);
    await page.click('.music-tabs [data-view="artists"]');
    await page.click(`.music-row[data-artist=${JSON.stringify(artist)}]`);
    await page.$eval(".music-edit-all", (e) => e.click());
    await page.waitForSelector(".music-edit-dialog [name=rename]");
    await page.click(".music-edit-dialog [name=rename]", { count: 3 });
    await page.keyboard.type("Renamed Lab");
    await shot("41e-music-rename-artist");
    await page.keyboard.press("Enter");
    await waitFor(() => page.$eval(".music-detail-text h3", (e) => e.textContent === "Renamed Lab"), "the artist page follows");
    const lib = await page.evaluate(() => fetch("/api/music").then((r) => r.json()));
    assert.deepEqual([...new Set(lib.tracks.filter((t) => t.album === "Trials").map((t) => t.artist))], ["Renamed Lab"]);
    assert.ok(fs.readdirSync(MUSIC, { recursive: true }).some((f) => String(f).endsWith(".wav") && fs.readFileSync(path.join(MUSIC, String(f))).includes("Renamed Lab")), "written into the files");
    // Put the names back for the steps below.
    const put0 = await page.evaluate(
      (edits) => fetch("/api/music/tags", { method: "POST", headers: { "Content-Type": "application/json", "X-Notes-App": "1" }, body: JSON.stringify({ edits }) }).then((r) => r.json()),
      lib.tracks.filter((t) => t.album === "Trials").map((t) => ({ id: t.id, tags: { artist, albumArtist: artist, album: "Tests", ...(t.title === "Beep (edited)" ? { title: "Beep" } : {}) } })),
    );
    assert.equal(put0.failed.length, 0);
    await waitFor(async () => (await page.$$eval(".music-status", (els) => els.length)) > 0 && (await page.evaluate(() => fetch("/api/music").then((r) => r.json()))).tracks.some((t) => t.album === "Tests"), "names back");
    await sleep(800);

    // Genres: given to an artist on their page, kept in the notes folder; each genre is a playlist
    // (Playlists tab) that plays its artists' songs; its page adds artists; Delete has Undo.
    await page.click('.music-tabs [data-view="artists"]');
    await page.click('.music-row[data-artist="The Owls"]');
    await page.waitForSelector(".music-genres:not([hidden]) .music-genre-input");
    await page.click(".music-genre-input");
    await page.keyboard.type("Night music");
    await page.keyboard.press("Enter");
    const chips = (q) => page.$$eval(q, (els) => els.map((e) => e.dataset.name).join());
    await waitFor(async () => (await chips(".music-genres .music-genre-chip")) === "Night music", "the genre's chip on the artist page");
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("music-genre-input")), true, "the cursor stays in the box for another");
    const genreFile = () => (fs.existsSync(path.join(repo, ".music")) ? fs.readdirSync(path.join(repo, ".music")).map((f) => fs.readFileSync(path.join(repo, ".music", f), "utf8")).join() : "");
    await waitFor(() => genreFile().includes("Night music"), "kept in the notes folder (.music/<computer>.json)", 8000);
    await page.click('.music-tabs [data-view="playlists"]');
    await page.waitForSelector('.music-row[data-genre="Night music"]');
    assert.match(await page.$eval('.music-row[data-genre="Night music"] .music-card-sub', (e) => e.textContent), /^1 artist · 1 song · The Owls$/);
    await page.click('.music-row[data-genre="Night music"]');
    await page.waitForSelector(".music-artist-input");
    await page.click(".music-artist-input");
    await page.keyboard.type("lab");
    await page.keyboard.press("Enter");
    await waitFor(async () => (await chips(".music-genre-artists .music-genre-chip")) === "Lab,The Owls", "Lab added (whatever the case typed)");
    await waitFor(async () => (await page.$$eval(".music-track .mt-title", (els) => els.map((e) => e.textContent))).join() === "Beep,Boop,Hoot", "the genre's songs, by artist");
    await shot("41f-music-genre-page");
    await page.keyboard.press("Escape"); // the box is empty: back to the playlists
    await page.waitForSelector('.music-playlist-row .music-row[data-genre="Night music"]');
    assert.match(await page.$eval('.music-row[data-genre="Night music"] .music-card-sub', (e) => e.textContent), /^2 artists · 3 songs/);
    await shot("41g-music-playlists");
    await page.click('.music-row[data-genre="Night music"] + .music-playlist-actions .music-playlist-play');
    await page.click('.music-tabs [data-view="queue"]');
    await waitFor(async () => (await page.$$eval(".music-queue .music-track .mt-title", (els) => els.map((e) => e.textContent))).join() === "Beep,Boop,Hoot", "Play queues the playlist in order");
    // Delete, then Undo.
    await page.click('.music-tabs [data-view="playlists"]');
    await page.click('.music-row[data-genre="Night music"]');
    await page.click(".music-genre-delete");
    await waitFor(async () => (await page.$$('.music-row[data-genre="Night music"]')).length === 0 && (await page.$$(".music-playlists")).length === 1, "deleted: back on the playlists, without it");
    await page.click("xpath/.//div[contains(@class,'toast')][contains(., 'Deleted the Night music playlist')]//button[contains(., 'Undo')]");
    await page.waitForSelector('.music-row[data-genre="Night music"]');
    await waitFor(() => /"Lab":\[\d+,\["Hip-Hop","Night music"\]\]/.test(genreFile()), "the Undo is kept too (with the broad genre Lab's tags gave it)", 8000);

    // The genre box: broad genres from the songs' tags (both kinds of rap are Hip-Hop) and the ones given.
    const titles = () => page.$$eval(".music-track .mt-title", (els) => els.map((e) => e.textContent).join());
    assert.equal(await page.$eval(".music-genre-filter", (e) => e.hidden), true, "not on the Playlists tab");
    await page.click('.music-tabs [data-view="songs"]');
    assert.deepEqual(await page.$$eval(".music-genre-filter option", (els) => els.map((e) => e.textContent)), ["All genres", "Hip-Hop (2)", "Night music (3)"]);
    await page.select(".music-genre-filter", "hip-hop");
    await waitFor(async () => (await titles()) === "Beep,Boop", "only the Hip-Hop songs");
    assert.match(await page.$eval(".music-status", (e) => e.textContent), /2 of 3 songs.*Shuffle Hip-Hop/);
    await shot("41h-music-genre-filter");
    await page.click('.music-tabs [data-view="artists"]');
    const artistRows = () => page.$$eval(".music-row[data-artist]", (els) => els.map((e) => `${e.dataset.artist}: ${e.querySelector(".music-card-sub").textContent}`));
    assert.deepEqual(await artistRows(), ["Lab: 1 album · 2 songs · Hip-Hop, Night music"], "the artists tab too, with their genres");
    // Wrong for this artist: taken off, it stays off whatever the tags say, and nobody's left in it.
    await page.click('.music-row[data-artist="Lab"]');
    await page.click('.music-genres .music-genre-chip[data-name="Hip-Hop"] .music-genre-remove');
    await waitFor(async () => (await chips(".music-genres .music-genre-chip")) === "Night music", "Hip-Hop taken off");
    const middle = (q) => page.$eval(q, (e) => { const r = e.getBoundingClientRect(); return Math.round(r.top + r.height / 2); });
    assert.ok(Math.abs((await middle('.music-head [aria-label="Close the music library"]')) - (await middle(".music-search"))) < 4, "the header stays on one line");
    await shot("41i-music-artist-genres");
    await page.keyboard.press("Escape");
    await waitFor(async () => (await artistRows()).length === 2, "no Hip-Hop left: everything shows again");
    assert.equal(await page.$eval(".music-genre-filter", (e) => e.value), "");
    // And back, from its songs' tags.
    await page.click('.music-row[data-artist="Lab"]');
    await page.click("xpath/.//button[contains(@class,'music-genre-suggest')][contains(., 'Hip-Hop')]");
    await waitFor(async () => (await chips(".music-genres .music-genre-chip")) === "Night music,Hip-Hop", "offered from its songs' tags");
    // Or all the changes undone: only what the tags say.
    await page.click(".music-genre-reset");
    await waitFor(async () => (await chips(".music-genres .music-genre-chip")) === "Hip-Hop", "back to its songs' tags");
    assert.equal(await page.$(".music-genre-reset"), null);
    await waitFor(() => /"Lab":\[\d+,null\]/.test(genreFile()), "kept as not given any", 8000);
    // A search inside a genre that only matches outside it says so, and offers the rest.
    await page.click('.music-tabs [data-view="songs"]');
    await page.select(".music-genre-filter", "hip-hop");
    await page.type(".music-search", "owl");
    await page.waitForSelector(".music-search-all");
    assert.match(await page.$eval(".music-empty", (e) => e.textContent), /Nothing in Hip-Hop matches\./);
    await page.click(".music-search-all");
    await waitFor(async () => (await titles()) === "Hoot", "every genre searched");
    await page.click(".music-search");
    await page.keyboard.press("Escape");
    await waitFor(async () => (await titles()).split(",").length === 3, "everything again");
    // "No genre" lists the artists without any.
    await page.click('.music-tabs [data-view="artists"]');
    await page.click('.music-row[data-artist="The Owls"]');
    await page.click('.music-genres .music-genre-chip[data-name="Night music"] .music-genre-remove');
    await page.keyboard.press("Escape");
    await page.select(".music-genre-filter", " none");
    await waitFor(async () => (await artistRows()).join() === "The Owls: 1 album · 1 song", "the artist with no genre");
    await page.select(".music-genre-filter", "");
    // Several artists at once: ticked, or Shift+click from the last one; a genre to all of them, taken off again, Undo.
    const pickBar = () => page.$eval(".music-pick-bar", (e) => (e.hidden ? "" : e.querySelector(".music-pick-count").textContent));
    const ticked = () => page.$$eval(".music-artist-tick", (els) => els.map((e) => e.checked).join());
    const genreSaved = (re) => waitFor(async () => re.test(JSON.stringify((await page.evaluate(() => fetch("/api/music/genres").then((r) => r.json()))).artists)), `saved: ${re}`);
    assert.equal(await pickBar(), "", "no bar until an artist is ticked");
    await page.click(".music-artist-row:first-child .music-artist-tick");
    assert.equal(await pickBar(), "1 artist Lab");
    await page.keyboard.down("Shift");
    await page.click('.music-row[data-artist="The Owls"]');
    await page.keyboard.up("Shift");
    assert.equal(await pickBar(), "2 artists Lab, The Owls");
    assert.equal(await ticked(), "true,true");
    await page.click(".music-bulk-input");
    await page.keyboard.type("jazz");
    await shot("41j-music-several-artists");
    await page.keyboard.press("Enter");
    await waitFor(async () => (await artistRows()).join() === "Lab: 1 album · 2 songs · Hip-Hop, Jazz,The Owls: 1 album · 1 song · Jazz", "both have it, beside what they had");
    assert.deepEqual([await pickBar(), await ticked()], ["2 artists Lab, The Owls", "true,true"], "still ticked, for another");
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("music-bulk-input")), true);
    assert.equal(await page.$$eval(".music-pick-bar .music-genre-chip", (els) => els.map((e) => e.textContent).join()), "Jazz,Hip-Hop (1)");
    await genreSaved(/"Lab":\["Hip-Hop","Jazz"\],"The Owls":\["Jazz"\]/);
    await page.click('.music-pick-bar .music-genre-chip[data-name="Jazz"] .music-genre-remove');
    await waitFor(async () => (await artistRows()).join() === "Lab: 1 album · 2 songs · Hip-Hop,The Owls: 1 album · 1 song", "taken off both");
    assert.equal(await page.$$eval(".toast button", (els) => els.filter((e) => e.textContent === "Undo").length), 1, "only the last change offers Undo");
    await page.click("xpath/.//div[contains(@class,'toast')][contains(., 'Took Jazz off 2 artists')]//button[contains(., 'Undo')]");
    await waitFor(async () => (await artistRows()).join().includes("The Owls: 1 album · 1 song · Jazz"), "Undo gives it back");
    // Esc unticks them, and only that; a plain click still opens the artist.
    await page.focus(".music-row[data-artist]");
    await page.keyboard.press("Escape");
    assert.deepEqual([await pickBar(), await ticked()], ["", "false,false"]);
    assert.ok(await page.$(".music-view:not([hidden])"), "the library is still open");
    // In a genre's list, an artist taken out of it isn't left ticked out of sight.
    await page.select(".music-genre-filter", "jazz");
    await waitFor(async () => (await artistRows()).length === 2, "both are in Jazz");
    await page.click('.music-row[data-artist="The Owls"] + .music-artist-tick');
    await page.click('.music-pick-bar .music-genre-chip[data-name="Jazz"] .music-genre-remove');
    await waitFor(async () => (await artistRows()).length === 1 && (await pickBar()) === "", "it left the list, and the bar went");
    await page.select(".music-genre-filter", "");
    // Back to the album for the steps below (they expect it in the queue).
    await page.click('.music-tabs [data-view="albums"]');
    await page.click('.music-card-play[title="Play Tests"]');
    await waitFor(() => page.$eval(".np-title", (e) => e.textContent === "Beep" || e.textContent === "Boop"), "the album again");

    // Songs view, sorted by title; search narrows it.
    await page.click('.music-tabs [data-view="songs"]');
    await page.select(".music-sort", "title");
    await waitFor(async () => (await page.$$eval(".music-track .mt-title", (els) => els.map((e) => e.textContent))).join() === "Beep,Boop,Hoot", "sorted by title");
    await page.type(".music-search", "owl");
    await waitFor(async () => (await page.$$eval(".music-track .mt-title", (els) => els.map((e) => e.textContent))).join() === "Hoot", "search");
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("notes-app:appearance:v1")).musicSort), "title", "sort kept on this device");

    // Esc empties the search box, then closes the library; the bar can move to the status bar or a full-width row.
    // The album played above may still be on its first song: the songs are a second long, and each tag
    // edit above reloaded the playing song where it was, so whether Beep has ended by now is a matter of
    // milliseconds. Wait for Boop, so the reload below has one song to remember.
    await waitFor(() => page.$eval(".np-title", (e) => e.textContent === "Boop"), "the album has reached its second song", 10_000);
    await page.keyboard.press("Escape");
    assert.equal(await page.$eval(".music-search", (e) => e.value), "");
    assert.equal(await page.$eval(".music-view", (e) => e.hidden), false, "only the search is cleared");
    await page.keyboard.press("Escape");
    await page.waitForSelector(".music-view[hidden]");
    await page.evaluate(() => {
      const a = JSON.parse(localStorage.getItem("notes-app:appearance:v1"));
      localStorage.setItem("notes-app:appearance:v1", JSON.stringify({ ...a, musicBar: "bottom" }));
    });
    await page.reload();
    await page.waitForSelector(".main > .music-slot-bottom:not([hidden]) .np-bottom");
    await waitFor(() => page.$eval(".np-title", (e) => e.textContent === "Boop"), "the queue is remembered");
    const [row, status] = await Promise.all([".music-slot-bottom", ".statusbar"].map((q) => page.$eval(q, (e) => e.getBoundingClientRect().toJSON())));
    assert.ok(Math.abs(row.bottom - status.top) < 2, "full-width bar sits just above the status bar");
    await shot("42-music-bottom-bar");

    // What is remembered is two values: the queue (written when it changes) and a small one with the
    // place in it (written as it plays). The position comes back after a reload too; and a value from
    // before the queue had its own (everything in one) still loads, then is saved as the two.
    const saved = () =>
      page.evaluate(() => ({ state: JSON.parse(localStorage.getItem("notes-app:music:v1") ?? "null"), queue: JSON.parse(localStorage.getItem("notes-app:music-queue:v1") ?? "null") }));
    const seekTo = (thousandths) =>
      page.$eval(
        ".np-bottom .np-seek",
        (e, v) => {
          e.value = String(v);
          e.dispatchEvent(new Event("change", { bubbles: true }));
        },
        thousandths,
      );
    // Where the reloaded page is: the song, and how far along the seek bar (thousandths of the song).
    const place = () => page.evaluate(() => [document.querySelector(".np-title")?.textContent, Math.round(Number(document.querySelector(".np-bottom .np-seek")?.value) / 50) * 50]);
    let kept;
    await waitFor(
      async () => {
        await seekTo(500); // half-way through Boop, paused (again until the song's length is known)
        kept = await saved();
        return kept.state?.position > 0.4 && kept.state.position < 0.6;
      },
      "the position is saved",
      10_000,
    );
    assert.deepEqual([kept.queue.queue.length, kept.queue.order, kept.state.index, "queue" in kept.state], [2, null, 1, false], "the queue has its own value; the small one has the place");
    await page.reload();
    await waitFor(async () => (await place()).join() === "Boop,500", "the position is remembered");
    const oneValue = await page.evaluateOnNewDocument(
      (old) => {
        localStorage.setItem("notes-app:music:v1", old);
        localStorage.removeItem("notes-app:music-queue:v1");
      },
      JSON.stringify({ queue: kept.queue.queue, order: null, index: 1, position: 0.25, volume: kept.state.volume, muted: false, shuffle: false, repeat: "off", hidden: false, finished: false }),
    );
    await page.reload();
    await page.removeScriptToEvaluateOnNewDocument(oneValue.identifier);
    await waitFor(async () => (await place()).join() === "Boop,250", "a queue saved as one value (before 15 Dec) still loads, with its place");
    await waitFor(async () => (kept = await saved()).queue?.queue.length === 2 && !("queue" in kept.state), "and is saved as the two values from then on");
    await seekTo(0); // Boop from its start, for what follows

    // Clicking the song in the bar opens the queue at that song (it has the focus); "Show album" goes to its album.
    // Space plays and pauses there.
    await page.click(".np-info");
    await page.waitForSelector(".music-view:not([hidden]) .music-queue .music-track.current");
    assert.equal(await page.$eval('.music-tabs [data-view="queue"]', (e) => e.getAttribute("aria-selected")), "true", "the Queue tab");
    assert.deepEqual(await page.$$eval(".music-queue .music-track .mt-title", (els) => els.map((e) => e.textContent)), ["Beep", "Boop"], "the whole queue");
    assert.equal(await page.evaluate(() => document.activeElement?.matches(".music-queue .music-track.current") && document.activeElement.querySelector(".mt-title").textContent), "Boop", "at the playing song");
    await shot("42a-music-queue-from-bar");
    await page.click(".music-queue-album");
    await page.waitForSelector(".music-view:not([hidden]) .music-detail-head");
    assert.equal(await page.$eval(".music-detail-text h3", (e) => e.textContent), "Tests");
    await page.$eval(".music-body", (e) => e.focus());
    await page.keyboard.press("Space");
    await waitFor(() => page.$eval(".np-play", (e) => e.title === "Pause"), "Space plays");
    await page.keyboard.press("Space");
    await waitFor(() => page.$eval(".np-play", (e) => e.title === "Play"), "Space pauses");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await page.waitForSelector(".music-view[hidden]");
    // The × closes the bar (and stops the music); playing something brings it back.
    await page.click(".np-close");
    await page.waitForSelector(".music-slot-bottom[hidden]");
    await page.click(".music-btn");
    await page.waitForSelector(".music-view:not([hidden]) .music-shuffle-all");
    // "Shuffle all" with the queue open: the queue shows the new songs, the playing one marked.
    await page.click('.music-tabs [data-view="queue"]');
    await page.click(".music-shuffle-all");
    await page.waitForSelector(".music-slot-bottom:not([hidden]) .now-playing");
    const all = await queueRows();
    assert.deepEqual([[...all.titles].sort(), all.current], [["Beep", "Boop", "Hoot"], [all.bar]], "Shuffle all: the open queue is the new one");

    // Add folder: a second folder's songs join the library; its × takes them out again.
    await page.click(".music-add-folder");
    const picker = await page.waitForSelector(".dialog-backdrop:not([hidden]) .picker-dialog");
    assert.match(await picker.$eval("h2", (e) => e.textContent), /Add music folders/);
    const input = await picker.$(".picker-bar .text-input");
    await waitFor(() => input.evaluate((e) => e.value !== ""), "the picker starts at the music folder");
    await input.evaluate((e) => (e.value = ""));
    await input.type(MUSIC2);
    await input.press("Enter");
    await sleep(300);
    await picker.$eval(".picker-choose", (e) => e.click());
    await page.click('.music-tabs [data-view="albums"]');
    let albums = "";
    await waitFor(
      async () => (albums = (await page.$$eval(".music-card .music-card-title", (els) => els.map((e) => e.textContent))).join() + " | " + (await page.$$eval(".toast, .picker-error, .music-status", (els) => els.map((e) => e.textContent).join(" / ")))).startsWith("Dawn,Night,Tests |"),
      () => `the added folder's album in the library (showing ${albums})`,
    );
    assert.equal(await page.$$eval(".music-folder-chip", (els) => els.length), 2, "both folders listed");
    assert.equal((await page.evaluate(() => fetch("/api/settings").then((r) => r.json()))).musicFolders.length, 2, "saved");
    await page.click('.music-tabs [data-view="folders"]');
    await waitFor(async () => (await page.$$eval(".music-folder-row .music-card-title", (els) => els.map((e) => e.textContent))).includes("music2/Birds/Dawn"), "folders say which music folder");
    await shot("43-music-two-folders");
    // The tags can be turned off: only the count of folders is left, and it brings them back.
    await page.click(".music-folder-toggle");
    await waitFor(async () => (await page.$$eval(".music-folder-chip", (els) => els.length)) === 0, "folder tags hidden");
    assert.equal(await page.$eval(".music-folder-toggle", (e) => e.textContent), "2 folders");
    await page.click(".music-folder-toggle");
    await waitFor(async () => (await page.$$eval(".music-folder-chip", (els) => els.length)) === 2, "folder tags back");
    await page.click(`.music-folder-chip[title=${JSON.stringify(MUSIC2)}] button`);
    await waitFor(async () => (await page.$$eval(".music-folder-chip", (els) => els.length)) === 0 && (await page.$eval(".music-count", (e) => e.textContent)).includes("3 songs"), "folder taken out");

    // A folder moved away on disk (emoji and brackets in its name): shown as missing on its chip, not an
    // error; Add folder still works next to it, and Find… points it at its new place.
    const putFolders = (folders) =>
      page.evaluate((f) => fetch("/api/settings", { method: "PUT", headers: { "Content-Type": "application/json", "X-Notes-App": "1" }, body: JSON.stringify({ musicFolders: f }) }).then(async (r) => [r.status, await r.text()]), folders);
    const STAR = path.join(root, "Tyler - GLASS (2025) [24Bit-44.1kHz] FLAC [PMEDIA] ⭐️");
    fs.mkdirSync(STAR);
    fs.writeFileSync(path.join(STAR, "01. Big Poe.wav"), wav(1, { title: "Big Poe", artist: "Tyler", album: "Glass", track: 1 }));
    assert.equal((await putFolders([MUSIC, STAR]))[0], 200);
    await waitFor(async () => (await page.$eval(".music-count", (e) => e.textContent)).includes("4 songs"), "the emoji folder's song in the library");
    const MOVED = path.join(root, "moved", path.basename(STAR));
    fs.mkdirSync(path.dirname(MOVED));
    fs.renameSync(STAR, MOVED);
    await page.evaluate(() => fetch("/api/music/rescan", { method: "POST", headers: { "X-Notes-App": "1" } }));
    await waitFor(async () => (await page.$$eval(".music-folder-chip.missing", (els) => els.map((e) => e.dataset.folder))).join() === STAR, "the moved folder's chip says it's missing");
    await waitFor(async () => (await page.$eval(".music-count", (e) => e.textContent)).includes("3 songs"), "the others still play");
    assert.equal(await page.$$eval(".music-status .bad, .toast.error, .toast-error", (els) => els.length), 0, "no error for a missing folder");
    await shot("44-music-missing-folder");
    // Add folder with a missing one in the list.
    await page.click(".music-add-folder");
    const picker2 = await page.waitForSelector(".dialog-backdrop:not([hidden]) .picker-dialog");
    const input2 = await picker2.$(".picker-bar .text-input");
    await waitFor(() => input2.evaluate((e) => e.value !== ""), "the picker's first listing");
    await input2.evaluate((e) => (e.value = ""));
    await input2.type(MUSIC2);
    await input2.press("Enter");
    await sleep(300);
    await picker2.$eval(".picker-choose", (e) => e.click());
    await waitFor(async () => (await page.$$eval(".music-folder-chip", (els) => els.length)) === 3 && (await page.$eval(".music-count", (e) => e.textContent)).includes("4 songs"), "a folder added next to the missing one");
    assert.deepEqual((await page.evaluate(() => fetch("/api/settings").then((r) => r.json()))).musicFolders, [MUSIC, STAR, MUSIC2], "saved, the missing one kept in its place");
    // Find…: where it went.
    await page.click(".music-folder-chip.missing .music-folder-find");
    const finder = await page.waitForSelector(".dialog-backdrop:not([hidden]) .picker-dialog");
    assert.match(await finder.$eval("h2", (e) => e.textContent), /Where is this music folder now/);
    const input3 = await finder.$(".picker-bar .text-input");
    await waitFor(() => input3.evaluate((e) => e.value !== ""), "the picker's first listing");
    await input3.evaluate((e) => (e.value = ""));
    await input3.type(MOVED);
    await input3.press("Enter");
    await sleep(300);
    await finder.$eval(".picker-choose", (e) => e.click());
    await waitFor(async () => (await page.$$eval(".music-folder-chip.missing", (els) => els.length)) === 0 && (await page.$eval(".music-count", (e) => e.textContent)).includes("5 songs"), "found again: its song is back");
    assert.deepEqual((await page.evaluate(() => fetch("/api/settings").then((r) => r.json()))).musicFolders, [MUSIC, MOVED, MUSIC2], "the new place saved where the old one was");
    assert.equal((await putFolders([MUSIC]))[0], 200);
    await waitFor(async () => (await page.$$eval(".music-folder-chip", (els) => els.length)) === 0 && (await page.$eval(".music-count", (e) => e.textContent)).includes("3 songs"), "back to one folder");

    // Several folders at once: tick them in the picker.
    await page.click(".music-add-folder");
    const multi = await page.waitForSelector(".dialog-backdrop:not([hidden]) .picker-dialog");
    const input4 = await multi.$(".picker-bar .text-input");
    await waitFor(() => input4.evaluate((e) => e.value !== ""), "the picker's first listing");
    await input4.evaluate((e) => (e.value = ""));
    await input4.type(root);
    await input4.press("Enter");
    await multi.waitForSelector('.picker-tick-row:has([data-name="music2"]) .picker-tick');
    await multi.$eval('.picker-tick-row:has([data-name="music2"]) .picker-tick', (e) => e.click());
    await multi.$eval('.picker-tick-row:has([data-name="moved"]) .picker-tick', (e) => e.click());
    assert.equal(await multi.$eval(".picker-choose", (e) => e.textContent), "Add 2 folders");
    await multi.$eval(".picker-choose", (e) => e.click());
    await waitFor(async () => (await page.$$eval(".music-folder-chip", (els) => els.length)) === 3 && (await page.$eval(".music-count", (e) => e.textContent)).includes("5 songs"), "both ticked folders added");
    assert.deepEqual((await page.evaluate(() => fetch("/api/settings").then((r) => r.json()))).musicFolders, [MUSIC, MUSIC2, path.dirname(MOVED)], "saved in one go");
    assert.equal((await putFolders([MUSIC]))[0], 200);
    await waitFor(async () => (await page.$$eval(".music-folder-chip", (els) => els.length)) === 0, "back to one folder again");

    // Play next: an album's songs go straight after the current one, ahead of the rest of the queue;
    // the latest "Play next" plays first. An empty queue just plays them; shuffle leaves them in place.
    const pause = () => page.$eval(".np-bottom .np-play", (e) => e.title === "Pause" && e.click());
    const queueNow = async () => {
      await page.click('.music-tabs [data-view="albums"]');
      await page.click('.music-tabs [data-view="queue"]');
      if (await page.$(".music-empty")) return { titles: [], cur: -1 };
      await page.waitForSelector(".music-queue .music-track");
      const rows = await page.$$eval(".music-queue .music-track", (els) => els.map((e) => [e.querySelector(".mt-title").textContent, e.classList.contains("current")]));
      return { titles: rows.map((r) => r[0]), cur: rows.findIndex((r) => r[1]) };
    };
    const playNext = async (album) => {
      await page.click('.music-tabs [data-view="queue"]');
      await page.click('.music-tabs [data-view="albums"]');
      await page.click(`.music-card[data-album*="${album}"]`);
      await page.waitForSelector(".music-detail-head .music-play-next");
      await page.click(".music-play-next");
    };
    await pause();
    await page.click('.music-tabs [data-view="queue"]');
    while (await page.$(".music-queue .music-track")) await page.$eval(".music-queue .music-track .mt-action", (e) => e.click());
    await page.waitForSelector(".music-empty");
    await playNext("tests");
    await waitFor(() => page.$eval(".np-bottom .np-play", (e) => e.title === "Pause"), "Play next on an empty queue plays the album");
    await pause();
    let q = await queueNow();
    assert.deepEqual([...q.titles].sort(), ["Beep", "Boop"], "the album is the queue");
    const after = (q, ...titles) => [...q.titles.slice(0, q.cur + 1), ...titles, ...q.titles.slice(q.cur + 1)];
    const q0 = q;
    await playNext("night");
    await playNext("tests");
    q = await queueNow();
    assert.deepEqual(q, { titles: after(q0, "Beep", "Boop", "Hoot"), cur: q0.cur }, "the latest Play next first, then the earlier one, then the rest");
    assert.equal(await page.$eval(".np-bottom .np-play", (e) => e.title), "Play", "Play next doesn't start a paused player");
    await page.click('.music-tabs [data-view="albums"]');
    await page.click('.music-card[data-album*="tests"]');
    await page.waitForSelector(".music-detail-head .music-play-next");
    const [pn, aq] = await Promise.all([".music-play-next", ".music-add-queue"].map((s) => page.$eval(s, (e) => ({ ...e.getBoundingClientRect().toJSON(), bg: getComputedStyle(e).backgroundColor }))));
    assert.ok(Math.abs(pn.top - aq.top) < 2 && aq.left > pn.right && aq.left - pn.right < 20, "Play next sits just before Add to queue");
    assert.equal(pn.bg, aq.bg, "and looks like it");
    await shot("43a-music-play-next");
    // With shuffle on: still straight after the current song, and still there once shuffle is off.
    await page.click(".np-bottom .np-shuffle");
    q = await queueNow();
    await playNext("night");
    const q1 = await queueNow();
    assert.deepEqual(q1.titles, after(q, "Hoot"), "shuffled: Play next goes after the current song");
    await page.click(".np-bottom .np-shuffle");
    q = await queueNow();
    assert.equal(q.titles[q.cur + 1], "Hoot", "unshuffled again: still next");

    // Drag a song to another place in the queue (a line shows where it goes); Alt+↓ moves the focused one.
    // The playing song stays the current one wherever it ends up.
    const dragInQueue = async (from, to, below, shotName) => {
      const line = await page.evaluate(
        (from, to, below) => {
          const rows = document.querySelectorAll(".music-queue .music-track");
          const dt = (window.__qdt = new DataTransfer());
          const r = rows[to].getBoundingClientRect();
          window.__qat = { clientX: r.left + 30, clientY: below ? r.bottom - 4 : r.top + 4 };
          window.__qrows = [rows[from], rows[to]];
          rows[from].dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));
          rows[to].dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt, ...window.__qat }));
          return rows[to].classList.contains(below ? "drop-after" : "drop-before");
        },
        from,
        to,
        below,
      );
      if (shotName) await shot(shotName);
      await page.evaluate(() => {
        const [src, dst] = window.__qrows;
        dst.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: window.__qdt, ...window.__qat }));
        src.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer: window.__qdt }));
      });
      return line;
    };
    q = await queueNow();
    const playingTitle = q.titles[q.cur];
    const lastI = q.titles.length - 1;
    // The rows as they are on screen (queueNow() has the list made again): a move takes the one row to
    // its new place and renumbers, it doesn't make the list again.
    const queueShown = () =>
      page.$$eval(".music-queue .music-track", (els) => ({
        titles: els.map((e) => e.querySelector(".mt-title").textContent),
        cur: els.findIndex((e) => e.classList.contains("current")),
        numbered: els.every((e, i) => e.dataset.i === String(i) && e.querySelector(".mt-num").textContent === String(i + 1)),
        was: els.map((e) => e.__was),
      }));
    await page.$$eval(".music-queue .music-track", (els) => els.forEach((e, i) => (e.__was = i)));
    assert.equal(await dragInQueue(lastI, 0, false, "43b-music-queue-drag"), true, "a line above the first row while dragging");
    const shown = await queueShown();
    assert.deepEqual(shown.was, [lastI, ...q.titles.slice(0, lastI).map((_, i) => i)], "the dragged row itself was moved; the other rows are the ones that were there");
    assert.equal(shown.numbered, true, "and they are numbered in their new order");
    let moved = await queueNow();
    assert.deepEqual([shown.titles, shown.cur], [moved.titles, moved.cur], "what was on screen is the queue");
    assert.deepEqual(moved.titles, [q.titles[lastI], ...q.titles.slice(0, lastI)], "the last song dragged to the top");
    assert.equal(moved.cur, q.cur === lastI ? 0 : q.cur + 1, "the playing song is still the current one");
    assert.equal(moved.titles[moved.cur], playingTitle);
    assert.equal(await page.$$eval(".music-queue .drop-before, .music-queue .drop-after, .music-queue .dragging", (els) => els.length), 0, "no line left behind");
    // And back down, below the second row.
    q = moved;
    assert.equal(await dragInQueue(0, 1, true), true, "a line below the second row");
    moved = await queueNow();
    assert.deepEqual(moved.titles, [q.titles[1], q.titles[0], ...q.titles.slice(2)], "dropped below the second row");
    // Alt+↓ on the focused row: one place down, and the focus goes with it.
    q = moved;
    await page.focus(".music-queue .music-track");
    await combo(["Alt"], "ArrowDown");
    await waitFor(async () => (await page.$$eval(".music-queue .music-track .mt-title", (els) => els.map((e) => e.textContent))).join() === [q.titles[1], q.titles[0], ...q.titles.slice(2)].join(), "Alt+Down moves the song down");
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.i), "1", "the moved song keeps the focus");
    assert.equal((await queueShown()).numbered, true, "numbered in order after Alt+Down");
    await combo(["Alt"], "ArrowUp");
    await waitFor(async () => (await page.$$eval(".music-queue .music-track .mt-title", (els) => els.map((e) => e.textContent))).join() === q.titles.join(), "Alt+Up moves it back");
    assert.equal(await page.$eval(".music-queue .music-track.current .mt-title", (e) => e.textContent), playingTitle, "still the same song playing");
    await page.click('.music-tabs [data-view="albums"]');

    // Picking a note in the sidebar closes the library and shows the note.
    const tasks = "Home/20261128-100000-tasks.md";
    await page.click(`.note-item[data-path="${tasks}"]`);
    await page.waitForSelector(".music-view[hidden]");
    await waitFor(() => page.$eval(".pane.active .pane-title", (e, p) => e.title === p, tasks).catch(() => false), "the note opens");

    // Ctrl+M opens the library from a note (it was Go to matching bracket there), and leaves it open when it already is.
    await page.click(".pane.active .cm-content");
    await combo(["Control"], "KeyM");
    await page.waitForSelector(".music-view:not([hidden])");
    await combo(["Control"], "KeyM");
    await sleep(200);
    assert.equal(await page.$eval(".music-view", (e) => e.hidden), false, "Ctrl+M again keeps it open");
    await page.click('.music-view [aria-label="Close the music library"]');
    await page.waitForSelector(".music-view[hidden]");

    // Keys: F8 play/pause, F9 next, F7 previous, Ctrl+F9/Ctrl+F7 volume; in a note too
    // (F9 is also Sort lines there, which it stays while the player is off).
    await page.click(".pane.active .cm-content");
    const doc = await page.$eval(".pane.active .cm-content", (e) => e.textContent);
    const playing = () => page.$eval(".np-play", (e) => e.title === "Pause");
    const was = await playing();
    await page.keyboard.press("F8");
    await waitFor(async () => (await playing()) !== was, "F8 plays or pauses");
    const first = await page.$eval(".np-title", (e) => e.textContent);
    await page.keyboard.press("F9");
    await waitFor(() => page.$eval(".np-title", (e, t) => e.textContent !== t, first), "F9: next song");
    await page.keyboard.press("F7");
    await waitFor(() => page.$eval(".np-title", (e, t) => e.textContent === t, first), "F7: previous song");
    assert.equal(await page.$eval(".pane.active .cm-content", (e) => e.textContent), doc, "F9 didn't sort the note's lines");
    const vol = () => page.$eval(".np-bottom .np-volume", (e) => Number(e.value));
    const v0 = await vol();
    await page.keyboard.down("Control");
    await page.keyboard.press("F7");
    await page.keyboard.up("Control");
    await waitFor(async () => (await vol()) === v0 - 2.5, "Ctrl+F7: quieter, by 2.5%");
    assert.match(await page.$eval(".key-hint", (e) => e.textContent), /Volume \d+(\.5)?%/);
    await page.keyboard.down("Control");
    await page.keyboard.press("F9");
    await page.keyboard.up("Control");
    await waitFor(async () => (await vol()) === v0, "Ctrl+F9: louder");

    // Pause when the volume is turned to 0 (on by default): the player's own slider or
    // mute, and the computer's (through the stand-in helper). The test songs are a second
    // long, so they loop here to stay playing.
    await page.evaluate(() => {
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        this.loop = true;
        return play.call(this);
      };
    });
    const playAgain = async (why) => {
      if (await playing()) {
        await page.keyboard.press("F8");
        await waitFor(async () => !(await playing()), "paused, to play afresh");
      }
      await page.keyboard.press("F8");
      await waitFor(playing, why);
    };
    const setVol = (v) =>
      page.$eval(".np-bottom .np-volume", (e, v) => {
        e.value = String(v);
        e.dispatchEvent(new Event("input", { bubbles: true }));
      }, v);
    const volumeLog = () => (fs.existsSync(env.FAKE_VOLUME_LOG) ? fs.readFileSync(env.FAKE_VOLUME_LOG, "utf8").trim().split(/\r?\n/) : []);
    // Watched, and the page has heard the computer's volume is `reading`. The page asks for the watching
    // 300 ms after it starts playing (so the pause and play between songs don't restart it): wait that out,
    // then for the stand-in to have printed `reading` last (a fresh one prints it first; one kept running
    // printed it before), then a moment for the server's event to reach the page. Turning the computer
    // down before the page has a reading wouldn't pause: the first reading is never a turn to silent.
    const heard = async (reading, why) => {
      await sleep(400);
      await waitFor(() => volumeLog().at(-1) === `said ${reading}`, why);
      await sleep(200);
    };
    fs.writeFileSync(env.FAKE_VOLUME, "0.5 0");
    await playAgain("playing (looped)");
    await setVol(0);
    await waitFor(async () => !(await playing()), "the player's volume to 0 pauses it");
    await setVol(v0);
    await sleep(500);
    assert.equal(await playing(), false, "turning it back up doesn't start it");
    await playAgain("playing again");
    await page.click(".np-bottom .np-mute");
    await waitFor(async () => !(await playing()), "muting the player pauses it");
    await page.click(".np-bottom .np-mute"); // unmuted, still paused
    await playAgain("playing again");
    await heard("0.5 0", "playing: the computer's volume is watched");
    fs.writeFileSync(env.FAKE_VOLUME, "0 0");
    await waitFor(async () => !(await playing()), "the computer's volume to 0 pauses it");
    await waitFor(() => volumeLog().at(-1) === "stopped", "paused: no longer watched");
    fs.writeFileSync(env.FAKE_VOLUME, "0.5 0");
    await playAgain("playing again");
    await heard("0.5 0", "watched again");
    fs.writeFileSync(env.FAKE_VOLUME, "0.5 1");
    await waitFor(async () => !(await playing()), "muting the computer pauses it");
    fs.writeFileSync(env.FAKE_VOLUME, "0 1");
    await page.keyboard.press("F8");
    await waitFor(playing, "play pressed with the computer silent: it plays");
    await sleep(600);
    assert.equal(await playing(), true, "and isn't paused again");
    fs.writeFileSync(env.FAKE_VOLUME, "0.5 0");
    // The setting off: neither pauses, and the volume isn't watched.
    await page.click(".appearance-btn");
    const pauseBox = await page.waitForSelector("xpath/.//label[contains(., 'Pause when the volume is turned to 0')]/input");
    assert.equal(await pauseBox.evaluate((e) => e.checked), true, "on by default");
    await (await page.$("xpath/.//label[contains(., 'Pause when the volume is turned to 0')]")).scrollIntoView();
    await shot("45a-music-pause-at-zero");
    await pauseBox.click();
    await page.keyboard.press("Escape");
    await waitFor(() => volumeLog().at(-1) === "stopped", "off: not watched");
    await setVol(0);
    await sleep(500);
    assert.equal(await playing(), true, "off: the slider to 0 doesn't pause");
    await setVol(v0);
    await page.click(".appearance-btn");
    await (await page.waitForSelector("xpath/.//label[contains(., 'Pause when the volume is turned to 0')]/input")).click();
    await page.keyboard.press("Escape");
    await page.click(".pane.active .cm-content");

    // System-wide keys (on by default): the page gave the server its keys; a press made
    // in another program reaches the player; the Appearance tickbox turns them off and on.
    const hotkeysLog = () => (fs.existsSync(env.FAKE_HOTKEYS_LOG) ? fs.readFileSync(env.FAKE_HOTKEYS_LOG, "utf8").trim().split(/\r?\n/) : []);
    await waitFor(() => hotkeysLog().includes("keys 1:0:119,2:0:120,3:0:118,4:2:118:r,5:2:120:r"), "F8, F9, F7, Ctrl+F7, Ctrl+F9 taken system-wide");
    const before = await playing();
    fs.writeFileSync(env.FAKE_HOTKEYS_FIRE, "1"); // F8, pressed elsewhere
    await waitFor(async () => (await playing()) !== before, "a system-wide F8 plays or pauses");
    await page.click(".appearance-btn");
    const globalBox = await page.waitForSelector("xpath/.//label[contains(., 'Music keys work in other programs too')]/input");
    assert.equal(await globalBox.evaluate((e) => e.checked), true, "on by default");
    await (await page.$("xpath/.//label[contains(., 'Music keys work in other programs too')]")).scrollIntoView();
    await shot("45-music-global-keys");
    await globalBox.click();
    await waitFor(() => hotkeysLog().at(-1) === "stopped", "off: the keys are let go");
    await (await page.waitForSelector("xpath/.//label[contains(., 'Music keys work in other programs too')]/input")).click();
    await waitFor(() => hotkeysLog().at(-1)?.startsWith("keys 1:0:119"), "on again");
    await page.keyboard.press("Escape");

    // A volume slider in the sidebar and status bar layouts too.
    for (const bar of ["sidebar", "statusbar"]) {
      await page.evaluate((bar) => {
        const a = JSON.parse(localStorage.getItem("notes-app:appearance:v1"));
        localStorage.setItem("notes-app:appearance:v1", JSON.stringify({ ...a, musicBar: bar }));
      }, bar);
      await page.reload();
      await page.waitForSelector(`.music-slot-${bar}:not([hidden]) .np-${bar} .np-volume`);
      const box = await page.$eval(`.np-${bar} .np-volume`, (e) => e.getBoundingClientRect().toJSON());
      assert.ok(box.width >= 40, `${bar}: the volume slider is usable (${box.width}px)`);
      await shot(`44-music-volume-${bar}`);
    }

    // Switched off: everything goes away.
    await page.click(".appearance-btn");
    await (await page.waitForSelector("xpath/.//label[contains(., 'Music player (add-on)')]")).click();
    await page.keyboard.press("Escape");
    await page.waitForSelector(".music-btn[hidden]");
    assert.equal(await page.$$eval(".now-playing", (els) => els.length), 0);
  });

  await step("podcasts: off by default; switched on under the music player; find, follow, play, playlist, show notes, download, keys", async () => {
    assert.equal(await page.$eval(".podcast-btn", (e) => e.hidden), true, "no podcasts button until the add-on is on");
    assert.equal(requests.some((p) => /\/chunks\/podcasts-/.test(p)), false, "podcast code not loaded while off");
    await page.click(".appearance-btn");
    const toggle = await page.waitForSelector("xpath/.//label[contains(., 'Podcast player (add-on)')]");
    assert.equal(
      await toggle.evaluate((e) => e.previousElementSibling?.textContent),
      "Music player (add-on)",
      "right under the music player's switch",
    );
    await toggle.click();
    await page.keyboard.press("Escape");
    await page.waitForSelector(".podcast-btn:not([hidden])");
    assert.ok(requests.some((p) => /\/chunks\/podcasts-/.test(p)), "podcast code loads once it's switched on");
    await page.waitForSelector(".sidebar .pod-slot-sidebar:not([hidden]) .pod-bar");

    // Nothing followed yet: Updates says how to start.
    await page.click(".podcast-btn");
    await page.waitForSelector(".pod-view:not([hidden]) .pod-empty");
    assert.match(await page.$eval(".pod-empty", (e) => e.textContent), /don't follow any podcasts yet/);

    // Discover: the charts, then one genre; searching the directory.
    await page.click('.pod-tabs [data-tab="discover"]');
    await waitFor(async () => (await page.$$(".pod-card")).length === 3, "the top chart");
    await page.click('.pod-chip[data-genre="1318"]');
    await waitFor(async () => (await page.$$eval(".pod-card-title", (els) => els.map((e) => e.textContent))).join() === "1. Code Talk", "Technology's chart");
    await shot("50-podcasts-discover");
    await page.type(".pod-search", "kiwi");
    await page.keyboard.press("Enter");
    await waitFor(async () => (await page.$$eval(".pod-card-title", (els) => els.map((e) => e.textContent))).join() === "Kiwi Birds Weekly", "search results");

    // A podcast's page, before and after following it.
    await page.click(".pod-card");
    await page.waitForSelector(".pod-detail .pod-ep");
    assert.deepEqual(await page.$$eval(".pod-ep-title", (els) => els.map((e) => e.textContent)), ["The kererū", "The tūī", "The fantail"]);
    await page.click(".pod-follow");
    await page.waitForSelector(".pod-unfollow");
    assert.match(await page.$eval(".pod-count", (e) => e.textContent), /Following 1 podcast/);
    // Kept in the notes too, for sync to take to other computers (sync is off here, so the page doesn't say "synced").
    await waitFor(() => fs.existsSync(path.join(repo, ".podcasts")) && fs.readdirSync(path.join(repo, ".podcasts")).some((f) => f.endsWith(".json")), "the follow is in the notes folder");
    const synced = JSON.parse(fs.readFileSync(path.join(repo, ".podcasts", fs.readdirSync(path.join(repo, ".podcasts"))[0]), "utf8"));
    assert.deepEqual(Object.values(synced.follow).map((f) => f.title), ["Kiwi Birds Weekly"]);
    assert.doesNotMatch(await page.$eval(".pod-status", (e) => e.textContent), /synced with your notes/);
    await shot("51-podcast-page");

    // Searching this podcast's episodes: by title, accents or not; Esc clears it before it goes back.
    const epTitles = () => page.$$eval(".pod-ep-title", (els) => els.map((e) => e.textContent).join());
    await page.click(".pod-ep-search");
    await page.keyboard.type("kereru");
    await waitFor(async () => (await epTitles()) === "The kererū", "the episode searched for");
    assert.equal(await page.$eval(".pod-toolbar h3", (e) => e.textContent), "1 of 3 episodes");
    await shot("51b-podcast-episode-search");
    await page.evaluate(() => fetch("/api/podcasts/refresh", { method: "POST", headers: { "Content-Type": "application/json", "X-Notes-App": "1" }, body: "{}" }));
    await sleep(600);
    assert.deepEqual(await page.evaluate(() => [document.activeElement?.className, document.activeElement?.value]), ["text-input pod-ep-search", "kereru"], "still typing after a redraw");
    await page.click(".pod-ep .pod-ep-main");
    await page.waitForSelector(".pod-notes");
    await page.click(".pod-back");
    await waitFor(async () => (await epTitles()) === "The kererū", "the same results after an episode's page");
    await page.click(".pod-ep-search");
    await page.keyboard.press("Escape");
    await waitFor(async () => (await epTitles()) === "The kererū,The tūī,The fantail", "Esc clears the search");
    await page.type(".pod-ep-search", "zebra");
    await waitFor(async () => /No episode's title matches “zebra”/.test(await page.$eval(".pod-found", (e) => e.textContent)), "says when nothing matches");
    await page.keyboard.press("Escape");
    await page.waitForSelector(".pod-detail .pod-ep");

    // Updates: newest first. The tūī goes in the playlist; the kererū plays, then the tūī follows it.
    await page.click('.pod-tabs [data-tab="updates"]');
    await waitFor(async () => (await page.$$eval(".pod-updates .pod-ep-title", (els) => els.map((e) => e.textContent))).join() === "The kererū,The tūī,The fantail", "updates");
    const row = (title) => `xpath/.//div[contains(@class, 'pod-ep') and .//span[@class='pod-ep-title' and text()='${title}']]`;
    // The rows are drawn again as things change: a click that lands in the middle of that is made again.
    const press = async (title, act) => {
      for (let i = 0; ; i++) {
        try {
          return await (await page.waitForSelector(`${row(title)}//button[@data-act='${act}']`)).click();
        } catch (err) {
          if (i >= 4 || !/detached|not clickable/i.test(String(err))) throw err;
          await sleep(200);
        }
      }
    };
    await press("The tūī", "queue");
    await waitFor(() => page.evaluate(() => fetch("/api/podcasts").then((r) => r.json()).then((l) => l.queue.length === 1)), "in the playlist (on the server)");
    await press("The kererū", "play");
    await waitFor(() => page.$eval(".pod-bar .np-title", (e) => e.textContent === "The kererū"), "the bar shows the episode");
    await waitFor(() => page.$eval(".pod-bar .np-play", (e) => e.title === "Pause"), "playing");
    await shot("52-podcasts-updates");
    // Skip forward goes past the end of this short episode: it's played, and the playlist carries on.
    await page.click(".pod-bar .np-fwd");
    await waitFor(() => page.$eval(".pod-bar .np-title", (e) => e.textContent === "The tūī"), "the playlist's next episode plays");
    await waitFor(() => page.evaluate(() => fetch("/api/podcasts").then((r) => r.json()).then((l) => Object.values(l.state).some((s) => s.played))), "the kererū marked played");
    // F8 works the podcast player (it played last).
    await page.click(".pod-body");
    const podPlaying = () => page.$eval(".pod-bar .np-play", (e) => e.title === "Pause");
    const wasPlaying = await podPlaying();
    await page.keyboard.press("F8");
    await waitFor(async () => (await podPlaying()) !== wasPlaying, "F8 plays or pauses the podcast");

    // An episode's show notes: kept safe (no script), links open outside, times play from there.
    await page.click('.pod-filter button:last-child'); // All (the kererū is played now)
    await (await page.waitForSelector(`${row("The kererū")}//button[contains(@class, 'pod-ep-main')]`)).click();
    await page.waitForSelector(".pod-notes b");
    const notes = await page.$eval(".pod-notes", (e) => ({ html: e.innerHTML, link: e.querySelector("a")?.getAttribute("target"), time: e.querySelector(".pod-time")?.textContent }));
    assert.equal(notes.html.includes("<script"), false, "no script");
    assert.equal(notes.link, "_blank");
    assert.equal(notes.time, "0:02");
    await page.click(".pod-notes .pod-time");
    await waitFor(() => page.$eval(".pod-bar .np-title", (e) => e.textContent === "The kererū"), "a time in the notes plays the episode from there");
    await shot("53-podcast-episode");
    // Esc: back to the list, then closed.
    await page.keyboard.press("Escape");
    await page.waitForSelector(".pod-updates");
    await page.keyboard.press("Escape");
    await page.waitForSelector(".pod-view[hidden]");

    // Download one: it lands on disk and shows under Downloads.
    await page.click(".podcast-btn");
    await (await page.waitForSelector(`${row("The fantail")}//button[@data-act='download']`)).click();
    await waitFor(() => page.evaluate(() => fetch("/api/podcasts").then((r) => r.json()).then((l) => Object.values(l.downloads).some((d) => d.done))), "downloaded");
    await page.click('.pod-tabs [data-tab="downloads"]');
    await waitFor(async () => (await page.$$eval(".pod-ep-title", (els) => els.map((e) => e.textContent))).join() === "The fantail", "in Downloads");
    assert.ok(fs.readdirSync(path.join(env.NOTES_APP_DATA_DIR, "podcasts", "downloads"), { recursive: true }).some((f) => String(f).endsWith(".wav")));

    // Kept across a reload: followed, the episode in the bar.
    await page.reload();
    await page.waitForSelector(".pod-bar .np-title");
    await waitFor(() => page.$eval(".pod-bar .np-title", (e) => e.textContent === "The kererū"), "the bar after a reload");

    // A slow podcast server: the bar says it's loading. Skipping before it has loaded is kept for that
    // episode only: the next one starts at its own place (the browser used to carry the time over).
    fakePods.hold("code-2");
    fakePods.hold("code-1");
    await page.evaluate(() => {
      window.__playing = [];
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        window.__audio = this;
        if (!this.__seen) {
          this.__seen = true;
          this.addEventListener("playing", () => window.__playing.push(this.currentTime));
        }
        return play.call(this);
      };
    });
    await page.click(".podcast-btn");
    await page.click('.pod-tabs [data-tab="discover"]');
    await (await page.waitForSelector("xpath/.//*[contains(@class, 'pod-card') and .//*[contains(text(), 'Code Talk')]]")).click();
    await (await page.waitForSelector(`${row("Git merges")}//button[@data-act='play']`)).click();
    await waitFor(() => page.$eval(".pod-bar .np-title", (e) => e.textContent === "Git merges"), "the slow episode is in the bar");
    await waitFor(() => page.$eval(".pod-bar", (b) => b.querySelector(".np-artist").textContent === "Loading…" && b.querySelector(".np-play").classList.contains("np-loading")), "the bar says it's loading");
    await shot("54-podcast-loading");
    await page.$eval(".pod-bar .np-seek", (r) => {
      r.value = "500";
      r.dispatchEvent(new Event("input", { bubbles: true }));
      r.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitFor(() => page.$eval(".pod-bar .np-time", (e) => e.textContent === "0:01"), "moved to the middle before it loaded");
    assert.equal(await page.evaluate(() => window.__audio.currentTime), 0, "the browser isn't given a time before it has loaded");
    await (await page.waitForSelector(`${row("Plain text")}//button[@data-act='play']`)).click();
    await waitFor(() => page.$eval(".pod-bar .np-title", (e) => e.textContent === "Plain text"), "another episode");
    assert.equal(await page.$eval(".pod-bar .np-time", (e) => e.textContent), "0:00", "it starts at its own place, not the last one's");
    assert.equal(await page.evaluate(() => window.__audio.currentTime), 0);
    const where = (guid) =>
      page.evaluate(
        async (feed, guid) => {
          const { episodes } = await fetch(`/api/podcasts/feed?url=${encodeURIComponent(feed)}`, { headers: { "X-Notes-App": "1" } }).then((r) => r.json());
          const id = episodes.find((e) => e.url.includes(`/${guid}.wav`)).id;
          return (await fetch("/api/podcasts").then((r) => r.json())).state[id]?.pos ?? null;
        },
        fakePods.feedUrl("code"),
        guid,
      );
    await waitFor(async () => (await where("code-2")) === 1.5, "the move was kept for the slow episode");
    assert.equal(await where("code-1"), null, "nothing saved for the new one yet");
    fakePods.release("code-1");
    await waitFor(() => page.evaluate(() => window.__playing.length > 0), "it plays once the server answers");
    assert.ok((await page.evaluate(() => window.__playing[0])) < 1, "from the start");
    await waitFor(() => page.$eval(".pod-bar .np-play", (e) => !e.classList.contains("np-loading")), "no longer loading");
    assert.equal(await page.$eval(".pod-bar .np-artist", (e) => e.textContent), "Code Talk");
    fakePods.release("code-2");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");

    // Switched off: everything goes away.
    await page.click(".appearance-btn");
    await (await page.waitForSelector("xpath/.//label[contains(., 'Podcast player (add-on)')]")).click();
    await page.keyboard.press("Escape");
    await page.waitForSelector(".podcast-btn[hidden]");
    assert.equal(await page.$$eval(".pod-bar, .pod-view", (els) => els.length), 0);
  });

  await step("audiobooks: off by default; switched on under the podcast player, its button is right of the podcast one; a folder's books, chapters, speed, the place kept, sleep timer, finished", async () => {
    assert.equal(await page.$eval(".audiobook-btn", (e) => e.hidden), true, "no audiobooks button until the add-on is on");
    assert.equal(requests.some((p) => /\/chunks\/audiobooks-/.test(p) || p.startsWith("/api/audiobooks")), false, "audiobook code not loaded, and the server not asked, while off");
    await page.click(".appearance-btn");
    const toggle = await page.waitForSelector("xpath/.//label[contains(., 'Audiobook player (add-on)')]");
    assert.equal(await toggle.evaluate((e) => e.previousElementSibling?.textContent), "Podcast player (add-on)", "right under the podcast player's switch");
    await toggle.click();
    // Its own options show under it.
    await page.waitForSelector("xpath/.//*[contains(@class, 'ap-row')][contains(., 'Audiobook bar')]");
    // With the podcast player on too, for a moment: the audiobooks button is just to its right.
    await (await page.waitForSelector("xpath/.//label[contains(., 'Podcast player (add-on)')]")).click();
    await page.keyboard.press("Escape");
    await page.waitForSelector(".audiobook-btn:not([hidden])");
    await page.waitForSelector(".podcast-btn:not([hidden])");
    assert.ok(requests.some((p) => /\/chunks\/audiobooks-/.test(p)), "audiobook code loads once it's switched on");
    const [pod, book] = await Promise.all([".podcast-btn", ".audiobook-btn"].map((q) => page.$eval(q, (e) => e.getBoundingClientRect().toJSON())));
    assert.ok(book.left >= pod.right && book.left - pod.right < 12 && Math.abs(book.top - pod.top) < 2, `the audiobooks button is right of the podcasts button (${pod.right} → ${book.left})`);
    await page.click(".appearance-btn");
    await (await page.waitForSelector("xpath/.//label[contains(., 'Podcast player (add-on)')]")).click();
    await page.keyboard.press("Escape");
    await page.waitForSelector(".podcast-btn[hidden]");
    await page.waitForSelector(".sidebar .book-slot-sidebar:not([hidden]) .book-bar");

    // No folder yet: the view says how to start. The folder is chosen in the player.
    await page.click(".audiobook-btn");
    await page.waitForSelector(".book-view:not([hidden]) .pod-empty");
    assert.match(await page.$eval(".book-view .pod-empty", (e) => e.textContent), /Choose the folder your audiobooks are in/);
    const [view, grid] = await Promise.all([".book-view", ".pane-grid"].map((q) => page.$eval(q, (e) => e.getBoundingClientRect().toJSON())));
    assert.ok(Math.abs(view.width - grid.width) < 2 && view.bottom >= grid.bottom - 1, "the library covers the panes");
    await page.click(".book-view .pod-empty .btn-primary");
    const picker = await page.waitForSelector(".dialog-backdrop:not([hidden]) .picker-dialog");
    assert.match(await picker.$eval("h2", (e) => e.textContent), /Add audiobook folders/);
    const input = await picker.$(".picker-bar .text-input");
    await waitFor(() => input.evaluate((e) => e.value !== ""), "the picker's first listing");
    await input.evaluate((e) => (e.value = ""));
    await input.type(BOOKS);
    await input.press("Enter");
    await sleep(300);
    await picker.$eval(".picker-choose", (e) => e.click());
    // Not started: by author. A folder of files is one book; tags name the others.
    await waitFor(async () => (await page.$$eval(".book-card .pod-card-title", (els) => els.map((e) => e.textContent))).join() === "The Trip,Deep Water,Short Tale", "the books are listed");
    assert.deepEqual(await page.$$eval(".book-card .pod-card-sub", (els) => els.map((e) => e.textContent)), ["Ann Author · 8 sec", "Bea Diver · 9 hr 2 min", "Cy Brief · 2 sec"]);
    assert.match(await page.$eval(".book-status", (e) => e.textContent), /books.*3 books/);
    await shot("55-audiobooks-library");

    // A book's page: its chapters (from the .m4b's own list; a part each for the folder of files).
    await page.click(".book-card-wrap:nth-child(2) .book-card");
    await page.waitForSelector(".book-page .book-chapter");
    assert.equal(await page.$$eval(".book-chapter", (els) => els.length), 12);
    assert.match(await page.$eval(".book-page", (e) => e.textContent), /By Bea Diver · Read by Nora Reader.*9 hr 2 min · 12 chapters · 2019/);
    assert.deepEqual(await page.$eval(".book-chapter:nth-child(2)", (e) => [...e.children].map((c) => c.textContent)), ["2", "Chapter 1: Down", "45:10"]);
    await page.keyboard.press("Escape");
    await page.waitForSelector(".book-view:not([hidden]) .book-card");
    await page.click(".book-card-wrap:nth-child(1) .book-card");
    await page.waitForSelector(".book-page .book-chapter");
    assert.deepEqual(await page.$$eval(".book-chapter .book-chapter-title", (els) => els.map((e) => e.textContent)), ["Start", "Middle", "End"]);

    // Play: the bar shows the book and its chapter, and the time moves.
    await page.evaluate(() => {
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        window.__book = this;
        return play.call(this);
      };
    });
    await page.click(".book-page .book-play");
    await waitFor(() => page.$eval(".book-bar .np-title", (e) => e.textContent === "The Trip"), "the book in the bar");
    await waitFor(() => page.$eval(".book-bar .np-artist", (e) => e.textContent === "Start"), "its first chapter");
    await waitFor(() => page.evaluate(() => window.__book && !window.__book.paused && window.__book.currentTime > 0.2), "playing");
    assert.match(await page.evaluate(() => window.__book.getAttribute("src")), /\/api\/audiobooks\/file\?id=[\w-]+&part=0$/);
    assert.equal(await page.$eval(".book-chapter.current .book-chapter-title", (e) => e.textContent), "Start");
    // Jump to a chapter: the next file plays.
    await page.click('.book-chapter[data-chapter="1"]');
    await waitFor(() => page.$eval(".book-bar .np-artist", (e) => e.textContent === "Middle"), "the chapter that was clicked");
    await waitFor(() => page.evaluate(() => /part=1$/.test(window.__book.getAttribute("src")) && !window.__book.paused && window.__book.currentTime > 0.3), "its file playing");
    assert.equal(await page.$eval(".book-chapter.current .book-chapter-title", (e) => e.textContent), "Middle");
    assert.match(await page.$eval(".book-where", (e) => e.textContent), /sec left · \d+%/);
    await page.waitForSelector(".book-page .book-restart");
    await shot("56-audiobook-playing");
    // F8 (the music key) pauses the player that's playing; where it got to goes to the server.
    await page.keyboard.press("F8");
    await waitFor(() => page.evaluate(() => window.__book.paused), "F8 pauses the book");
    const left = await page.evaluate(() => window.__book.currentTime);
    const saved = () => page.evaluate(() => fetch("/api/audiobooks").then((r) => r.json()).then((l) => l.state[l.books.find((b) => b.title === "The Trip").id] ?? null));
    await waitFor(async () => (await saved())?.part === 1, "the place is saved");
    assert.ok(Math.abs((await saved()).pos - left) < 0.3, "to the moment it was paused at");
    // Speed.
    await page.select(".book-bar .np-speed", "1.5");
    await waitFor(() => page.evaluate(() => window.__book.playbackRate === 1.5), "playback speed");

    // A reload, with the bar set to full width: it remembers the book, the chapter and the speed; nothing is fetched until it's played.
    await page.evaluate(() => {
      const a = JSON.parse(localStorage.getItem("notes-app:appearance:v1"));
      localStorage.setItem("notes-app:appearance:v1", JSON.stringify({ ...a, audiobookBar: "bottom" }));
    });
    const before = requests.length;
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(".main > .book-slot-bottom:not([hidden]) .book-bar.np-bottom");
    const [row, status] = await Promise.all([".book-slot-bottom", ".statusbar"].map((q) => page.$eval(q, (e) => e.getBoundingClientRect().toJSON())));
    assert.ok(Math.abs(row.bottom - status.top) < 2, "the full-width bar sits just above the status bar");
    await waitFor(() => page.$eval(".book-bar .np-title", (e) => e.textContent === "The Trip"), "the book is back in the bar");
    await waitFor(() => page.$eval(".book-bar .np-artist", (e) => e.textContent === "Middle"), "at its chapter");
    assert.equal(await page.$eval(".book-bar .np-speed", (e) => e.value), "1.5");
    await shot("57-audiobook-bar-full-width");
    assert.equal(requests.slice(before).some((p) => p === "/api/audiobooks/file"), false, "the audio isn't asked for until it's played");
    await page.evaluate(() => {
      window.__playing = [];
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        window.__book = this;
        this.addEventListener("playing", () => window.__playing.push(this.currentTime), { once: true });
        return play.call(this);
      };
    });
    await page.click(".book-bar .np-play");
    await waitFor(() => page.evaluate(() => window.__playing.length > 0), "plays again");
    assert.ok(Math.abs((await page.evaluate(() => window.__playing[0])) - left) < 0.5, "from where it was left");
    assert.match(await page.evaluate(() => window.__book.getAttribute("src")), /part=1$/);
    assert.equal(await page.evaluate(() => window.__book.playbackRate), 1.5);
    // Next and previous chapter, from the bar.
    await page.click(".book-bar .book-chapter-next");
    await waitFor(() => page.$eval(".book-bar .np-artist", (e) => e.textContent === "End"), "next chapter");
    await page.click(".book-bar .book-chapter-prev");
    await waitFor(() => page.$eval(".book-bar .np-artist", (e) => e.textContent === "Middle"), "previous chapter (from a chapter's first moments)");
    // The sleep timer, "end of chapter": it stops where the next one starts.
    assert.equal(await page.$eval(".book-bar .np-sleep option:last-child", (e) => e.textContent), "Sleep: end of chapter");
    await page.select(".book-bar .np-sleep", "end");
    await waitFor(() => page.evaluate(() => window.__book.paused) && page.$eval(".book-bar .np-artist", (e) => e.textContent === "End"), "paused at the end of the chapter", 15_000);
    assert.equal(await page.$eval(".book-bar .np-sleep", (e) => e.value), "0", "the timer is off again");
    assert.equal((await saved()).part, 2, "the place is the start of the next chapter");
    // Played on, it runs to the end: the book is finished, and back at its start for next time.
    await page.click(".book-bar .np-play");
    await waitFor(async () => (await saved())?.finished === true, "finished at the end", 15_000);
    await waitFor(() => page.$eval(".book-bar .np-time", (e) => e.textContent === "0:00"), "the bar is back at the start");
    assert.equal(await page.evaluate(() => window.__book.paused), true);

    // The library: finished books last, marked; as a list too. The mark can be taken off.
    await page.click(".audiobook-btn");
    await page.waitForSelector(".book-view:not([hidden]) .book-done .book-card");
    assert.deepEqual(await page.$$eval(".book-done .pod-card-title", (els) => els.map((e) => e.textContent)), ["The Trip"]);
    assert.equal(await page.$$eval(".book-done .pod-badge", (els) => els.length), 1);
    await page.click('.book-view [data-layout="list"]');
    await page.waitForSelector(".book-view .book-row");
    assert.deepEqual(await page.$$eval(".book-row .pod-ep-title", (els) => els.map((e) => e.textContent)), ["Deep Water", "Short Tale", "The Trip"]);
    assert.match(await page.$eval(".book-row.played .pod-ep-meta", (e) => e.textContent), /Ann Author · Finished/);
    await shot("58-audiobooks-list");
    await page.click('.book-row.played [data-act="finished"]');
    await waitFor(async () => (await saved()) === null, "not finished any more: not started");
    await waitFor(() => page.$$eval(".book-done", (els) => els.length === 0), "no finished books");
    await page.click('.book-view [data-layout="grid"]');
    await page.waitForSelector(".book-view .book-card");
    await page.keyboard.press("Escape");
    await page.waitForSelector(".book-view[hidden]");
    assert.equal(await page.$$eval(".book-view .book-card", (els) => els.length), 0, "nothing is kept drawn while it's closed");

    // Switched off: everything goes away.
    await page.click(".appearance-btn");
    await (await page.waitForSelector("xpath/.//label[contains(., 'Audiobook player (add-on)')]")).click();
    await page.keyboard.press("Escape");
    await page.waitForSelector(".audiobook-btn[hidden]");
    assert.equal(await page.$$eval(".book-bar, .book-view", (els) => els.length), 0);
  });

  await step("Ctrl+Shift+F in IDE mode opens find in files (the search box is replaced by the tree there)", async () => {
    await page.click(".ide-btn");
    await page.waitForSelector(".explorer .tree-row");
    await page.click(".pane.active .cm-content");
    await combo(["Control", "Shift"], "KeyF");
    await page.waitForSelector(".find-panel:not([hidden]) .find-query");
    await waitFor(() => page.evaluate(() => document.activeElement?.classList.contains("find-query")), "find box focused");
    await page.keyboard.press("Escape");
    await page.click(".ide-btn");
    await page.waitForSelector(".explorer-slot[hidden]");
  });

  await step("a server that's still starting (503) shows 'Starting Notes…', then the app", async () => {
    // A fresh profile: no service worker from the first page answering /api/info itself.
    const ctx = await browser.createBrowserContext();
    const p2 = await ctx.newPage();
    await p2.setViewport({ width: 1000, height: 700 });
    await p2.setRequestInterception(true);
    let held = 0;
    p2.on("request", (r) => {
      if (new URL(r.url()).pathname === "/api/info" && held < 4) {
        held++;
        return r.respond({ status: 503, headers: { "Retry-After": "1" }, contentType: "application/json", body: JSON.stringify({ error: "Notes is starting…" }) });
      }
      return r.continue();
    });
    await p2.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
    await waitFor(async () => (await p2.evaluate(() => document.body.innerText)).includes("Starting Notes…"), "starting message");
    await p2.waitForSelector(".app .sidebar");
    assert.ok(held >= 4);
    assert.equal((await p2.evaluate(() => document.body.innerText)).includes("Can't reach"), false);
    await ctx.close();
  });

  assert.deepEqual(errors, [], "page errors");
  console.log("\nAll extra checks passed.");
} catch (err) {
  console.log("FAILED");
  console.error(err);
  console.error(log);
  await page.screenshot({ path: path.join(SHOTS, "failure-extras.png") }).catch(() => undefined);
  process.exitCode = 1;
} finally {
  await browser.close();
  server.kill();
  // Let it finish shutting down (it writes its last log line) before removing its folders.
  if (server.exitCode === null && server.signalCode === null) await new Promise((r) => server.once("exit", r));
  await fakeJama.close();
  await fakePods.close();
  await sleep(300);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); // Windows: the browser may still hold files for a moment
}
