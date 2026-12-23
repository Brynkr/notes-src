// IDE mode in headless Chrome: the toggle, file tree, code highlighting, new
// files, the Changes view with diffs, and highlighted code fences in notes.
// Run: npm run test:ui

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";
import { launchOptions } from "./chrome.mjs";

const SHOTS = process.env.SHOTS ?? path.resolve("tests/ui/screenshots");
const PORT = 4794;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "notes-ide-"));
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  NOTES_APP_CONFIG_DIR: path.join(root, "c"),
  NOTES_APP_DATA_DIR: path.join(root, "d"),
};
fs.writeFileSync(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = T\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n");
const repo = path.join(root, "notes");
const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
};
const git = (...args) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" });
fs.mkdirSync(repo);
git("init", "-q", "-b", "main");
put("Home/20261128-090000-snippets.md", "# Snippets\n\nA loop:\n\n```python\ndef greet(name):\n    return f\"hi {name}\"\n```\n");
put("Work/20261128-091000-standup.md", "# Standup\n\nShip the sensor script.\n");
put("Work/sensor/read.py", 'import time\n\n\ndef read_sensor(pin: int) -> float:\n    """Read one value."""\n    return 0.0  # TODO\n');
put("Work/sensor/driver.c", "#include <stdio.h>\n\nint main(void) {\n    printf(\"ok\\n\");\n    return 0;\n}\n");
put("Work/sensor/config.json", '{ "pin": 4, "interval": 2.5 }\n');
put("Work/photo.png", "not really a png");
git("add", "-A");
git("commit", "-q", "-m", "auto: 2026-11-28T09:00:00Z laptop");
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
const posts = [];
/** A request's body, where the browser gives it (Firefox doesn't: its requests are still listed). */
const bodyOf = (r) => {
  try {
    return r.postData() ?? "";
  } catch {
    return "";
  }
};
page.on("request", (r) => r.method() === "POST" && posts.push(`${new URL(r.url()).pathname} ${bodyOf(r)}`));
page.on("console", (m) => m.type() === "error" && !m.text().startsWith("Failed to load resource") && errors.push(m.text()));
const step = async (name, fn) => {
  process.stdout.write(`- ${name} … `);
  await fn();
  console.log("ok");
};
const shot = (name) => page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
// Generous: a busy PC makes saves and tree refreshes slow. Passing checks return at once.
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
/** The file tree redraws when folder contents arrive; retry a click whose row was replaced mid-click. */
const clickSafe = async (selector) => {
  for (let i = 0; ; i++) {
    try {
      await page.waitForSelector(selector);
      return await page.click(selector);
    } catch (err) {
      if (i >= 4 || !/detached|not clickable/i.test(String(err))) throw err;
      await sleep(200);
    }
  }
};
/** The folder picker is open and its first listing is in (the picker is reused: the box is cleared on opening). */
const pickerReady = () =>
  page.waitForFunction(() => {
    const box = document.querySelector(".dialog-backdrop:not([hidden]) .picker-dialog .picker-bar .text-input");
    return box && box.value !== "" && document.querySelector(".picker-dialog .picker-row");
  });
const treeNames = () => page.$$eval(".tree .tree-row .tree-name", (els) => els.map((e) => e.textContent));
/** Colour of the first editor token with this exact text, and of plain editor text. */
const tokenColor = (text) =>
  page.evaluate((t) => {
    const content = document.querySelector(".pane.active .cm-content");
    const span = [...content.querySelectorAll("span")].find((s) => s.textContent === t);
    return span ? { token: getComputedStyle(span).color, plain: getComputedStyle(content).color } : null;
  }, text);

try {
  await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".app .sidebar");
  // Keep every toast's text: printed if a step fails (a failed push or commit says why there).
  await page.evaluate(() => {
    window.__toasts = [];
    new MutationObserver((ms) => {
      for (const m of ms) for (const n of m.addedNodes) if (n instanceof HTMLElement && n.querySelector?.(".toast-msg")) window.__toasts.push(n.querySelector(".toast-msg").textContent);
    }).observe(document.body, { childList: true, subtree: true });
  });

  await step("notes mode is unchanged: code files aren't in the note list", async () => {
    assert.equal(await page.$eval(".ide-btn", (e) => e.getAttribute("aria-pressed")), "false");
    await page.click('.mode-switch [data-mode="work"]');
    await waitFor(async () => (await page.$$eval(".note-list .note-title", (els) => els.map((e) => e.textContent))).join() === "Standup", "Work notes only");
    assert.equal(await page.$(".explorer:not([hidden])"), null);
  });

  await step("IDE toggle shows the file tree of the current mode", async () => {
    await page.click(".ide-btn");
    await page.waitForSelector(".explorer:not([hidden]) .tree-row");
    assert.equal(await page.$eval(".ide-btn", (e) => e.getAttribute("aria-pressed")), "true");
    assert.deepEqual(await treeNames(), ["sensor", "20261128-091000-standup.md"]);
    await page.click(".tree-dir");
    await waitFor(async () => (await treeNames()).length === 5, "folder opened");
    assert.deepEqual(await treeNames(), ["sensor", "config.json", "driver.c", "read.py", "20261128-091000-standup.md"], "photo.png isn't listed");
  });

  await step("a Python file opens with highlighting, line numbers and its language", async () => {
    await page.click('.tree-file[data-path="Work/sensor/read.py"]');
    await waitFor(async () => (await activeTitle()) === "read.py", "read.py open");
    assert.equal(await page.$eval(".pane.active .pane-lang", (e) => e.textContent), "Python");
    assert.ok(await page.$(".pane.active .cm-lineNumbers"), "line numbers");
    const c = await waitFor(() => tokenColor("def"), "def token");
    assert.notEqual(c.token, c.plain, "keyword coloured");
    assert.equal(await page.$eval(".pane.active .cm-content", (e) => e.getAttribute("spellcheck")), "false");
    assert.equal(await page.$eval(".tree-file.active", (e) => e.dataset.path), "Work/sensor/read.py");
    await shot("20-ide-python");
  });

  await step("editing saves to disk; Changes lists it and shows a diff", async () => {
    await page.click(".pane.active .cm-content");
    await page.keyboard.down("Control");
    await page.keyboard.press("End");
    await page.keyboard.up("Control");
    await page.keyboard.type("\n\nprint(read_sensor(4))");
    await waitFor(() => fs.readFileSync(path.join(repo, "Work/sensor/read.py"), "utf8").includes("print(read_sensor(4))"), "saved");
    await page.click('.explorer-tabs [data-tab="changes"]');
    await page.waitForSelector('.change-row[data-path="Work/sensor/read.py"]');
    assert.equal(await page.$eval('.change-row[data-path="Work/sensor/read.py"] .change-status', (e) => e.textContent), "M");
    await page.click('.change-row[data-path="Work/sensor/read.py"]');
    await page.waitForSelector(".dialog-backdrop:not([hidden]) .diff-line.diff-add");
    const added = await page.$$eval(".dialog-backdrop:not([hidden]) .diff-line.diff-add", (els) => els.map((e) => e.textContent));
    assert.ok(added.some((l) => l.includes("print(read_sensor(4))")), added.join("|"));
    await shot("21-ide-diff");
    await page.keyboard.press("Escape");
    await page.waitForSelector(".dialog-backdrop:not([hidden])", { hidden: true });
  });

  await step("recent commits list their files; a file opens as a diff", async () => {
    await page.click(".commit-row");
    await page.waitForSelector('.change-row[data-path="Work/sensor/driver.c"]');
    assert.match(await page.$eval(".commit-row .commit-label", (e) => e.textContent), /laptop/);
    await page.click('.change-row[data-path="Work/sensor/driver.c"]');
    await page.waitForSelector(".dialog-backdrop:not([hidden]) .diff-line.diff-add");
    assert.match(await page.$eval(".dialog-backdrop:not([hidden]) .diff-sub", (e) => e.textContent), /^Added/);
    await shot("22-ide-changes");
    await page.click(".dialog-backdrop:not([hidden]) .dialog-foot .btn-primary");
  });

  await step("+ makes a new file in the mode's folder; refused types are explained", async () => {
    await page.click('.explorer-tabs [data-tab="files"]');
    await page.click('.sidebar [aria-label="New file"]');
    await page.waitForSelector(".new-input", { visible: true });
    assert.match(await page.$eval(".new-input", (e) => e.placeholder), /New file/);
    await page.type(".new-input", "sensor/plot.ts");
    await page.keyboard.press("Enter");
    await waitFor(async () => (await activeTitle()) === "plot.ts", "new file open");
    assert.equal(fs.existsSync(path.join(repo, "Work/sensor/plot.ts")), true);
    assert.equal(await page.$eval(".pane.active .pane-lang", (e) => e.textContent), "TypeScript");
    await page.keyboard.type("const n: number = 1;");
    await waitFor(() => fs.readFileSync(path.join(repo, "Work/sensor/plot.ts"), "utf8") === "const n: number = 1;", "saved");
    await page.click('.sidebar [aria-label="New file"]');
    await page.type(".new-input", "chart.png");
    await page.keyboard.press("Enter");
    await page.waitForSelector(".toast");
    assert.match(await page.$eval(".toast", (e) => e.textContent), /Couldn't create the file: Only notes and text or code files/);
    assert.equal(fs.existsSync(path.join(repo, "Work/chart.png")), false);
  });

  await step("Ctrl+P finds code files in IDE mode", async () => {
    await page.keyboard.down("Control");
    await page.keyboard.press("KeyP");
    await page.keyboard.up("Control");
    await page.waitForSelector(".switcher-backdrop:not([hidden]) .switcher-input");
    await page.type(".switcher-input", "driver");
    await page.waitForSelector(".switcher-row.cursor");
    await page.keyboard.press("Enter");
    await waitFor(async () => (await activeTitle()) === "driver.c", "driver.c via switcher");
    assert.equal(await page.$eval(".pane.active .pane-lang", (e) => e.textContent), "C");
  });

  await step("new folders: from the explorer bar and inside a folder; a file inside a folder", async () => {
    await page.click(".explorer-newfolder");
    await page.waitForSelector(".new-input", { visible: true });
    assert.match(await page.$eval(".new-input", (e) => e.placeholder), /New folder in Work\//);
    await page.type(".new-input", "drivers");
    await page.keyboard.press("Enter");
    await page.waitForSelector('.tree-dir[data-key="m:drivers"]');
    assert.equal(fs.existsSync(path.join(repo, "Work/drivers/.gitkeep")), true, "empty folder kept for git");
    // The folder's own "+" makes a file inside it.
    await page.hover('.tree-dir[data-key="m:drivers"]').catch(() => undefined);
    await clickSafe('.tree-line:has([data-key="m:drivers"]) [aria-label="New file in drivers"]');
    await page.waitForSelector(".new-input", { visible: true });
    assert.match(await page.$eval(".new-input", (e) => e.placeholder), /New file in Work\/drivers\//);
    await page.type(".new-input", "spi.c");
    const typed = await page.evaluate(() => ({ value: document.querySelector(".new-input").value, focused: document.activeElement?.className, visible: !document.querySelector(".new-form").hidden }));
    await page.keyboard.press("Enter");
    await waitFor(async () => (await activeTitle()) === "spi.c", "spi.c open").catch(async (err) => {
      const after = await page.evaluate(() => ({ toasts: [...document.querySelectorAll(".toast")].map((t) => t.textContent), formHidden: document.querySelector(".new-form").hidden }));
      throw new Error(`${err.message}; before Enter: ${JSON.stringify(typed)}; after: ${JSON.stringify(after)}; posts: ${JSON.stringify(posts)}`);
    });
    assert.equal(fs.existsSync(path.join(repo, "Work/drivers/spi.c")), true);
    await page.waitForSelector('.tree-file[data-path="Work/drivers/spi.c"]');
    await shot("28-ide-folders");
  });

  await step("tree actions: rename (F2 and menu), drag a file into a folder, collapse all, reveal, breadcrumbs", async () => {
    // spi.c is open (previous step). Breadcrumbs show its folders in IDE mode.
    await waitFor(() => page.$$eval(".pane.active .pane-crumbs .crumb", (els) => els.map((e) => e.textContent).join("/") === "Work/drivers"), "breadcrumbs");
    // F2 on the tree row renames in place; the open editor follows.
    await page.focus('.tree-file[data-path="Work/drivers/spi.c"]');
    await page.keyboard.press("F2");
    await page.waitForSelector(".tree-rename");
    assert.equal(await page.evaluate(() => document.activeElement.value.slice(document.activeElement.selectionStart, document.activeElement.selectionEnd)), "spi", "name selected without its extension");
    await page.keyboard.type("bus");
    await page.keyboard.press("Enter");
    await page.waitForSelector('.tree-file[data-path="Work/drivers/bus.c"]');
    assert.ok(fs.existsSync(path.join(repo, "Work/drivers/bus.c")) && !fs.existsSync(path.join(repo, "Work/drivers/spi.c")));
    await waitFor(async () => (await activeTitle()) === "bus.c", "open pane follows the rename");
    // Right-click a folder: rename from the menu.
    await page.click('.tree-dir[data-key="m:drivers"]', { button: "right" });
    await page.waitForSelector(".context-menu");
    await shot("29-ide-context-menu");
    await page.$$eval(".context-menu button", (els) => els.find((b) => b.textContent === "Rename…").click());
    await page.waitForSelector(".tree-rename");
    await page.evaluate(() => {
      document.activeElement.value = "hw";
    });
    await page.keyboard.press("Enter");
    await page.waitForSelector('.tree-file[data-path="Work/hw/bus.c"]');
    await waitFor(async () => (await page.$eval(".pane.active .pane-title", (e) => e.title)) === "Work/hw/bus.c", "pane follows the folder");
    // Drag config.json onto the hw folder.
    if ((await page.$eval('.tree-dir[data-key="m:sensor"]', (e) => e.getAttribute("aria-expanded"))) !== "true") await clickSafe('.tree-dir[data-key="m:sensor"]');
    await page.waitForSelector('.tree-file[data-path="Work/sensor/config.json"]');
    const moved = await page.evaluate(() => {
      const src = document.querySelector('.tree-file[data-path="Work/sensor/config.json"]');
      const dst = document.querySelector('.tree-dir[data-key="m:hw"]');
      const dt = new DataTransfer();
      const fire = (el, type) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
      fire(src, "dragstart");
      const accepted = !fire(dst, "dragover");
      fire(dst, "drop");
      fire(src, "dragend");
      return accepted;
    });
    assert.equal(moved, true, "a folder accepts a file");
    await waitFor(() => fs.existsSync(path.join(repo, "Work/hw/config.json")), "moved on disk");
    await page.waitForSelector('.tree-file[data-path="Work/hw/config.json"]');
    // Collapse all, then reveal the open file.
    await page.click(".explorer-collapse");
    await waitFor(async () => !(await page.$('.tree-file[data-path="Work/hw/bus.c"]')), "collapsed");
    await page.click(".explorer-reveal");
    await page.waitForSelector('.tree-file.active[data-path="Work/hw/bus.c"]');
    // A breadcrumb shows its folder in the tree.
    await page.click(".explorer-collapse");
    await page.$$eval(".pane.active .pane-crumbs .crumb", (els) => els.find((b) => b.textContent === "hw").click());
    await page.waitForSelector('.tree-dir[data-key="m:hw"][aria-expanded="true"]');
    // Renaming onto an existing name is refused and nothing changes.
    await page.focus('.tree-file[data-path="Work/hw/config.json"]');
    await page.keyboard.press("F2");
    await page.waitForSelector(".tree-rename");
    await page.evaluate(() => {
      document.activeElement.value = "bus.c";
    });
    await page.keyboard.press("Enter");
    await page.waitForSelector(".toast-error");
    assert.ok(fs.existsSync(path.join(repo, "Work/hw/config.json")), "not overwritten");
    assert.equal(fs.readFileSync(path.join(repo, "Work/hw/bus.c"), "utf8"), "", "bus.c untouched");
    await page.waitForSelector('.tree-file[data-path="Work/hw/config.json"] .tree-name');
  });

  await step("a rename in the tree survives the folder changing while the name is typed", async () => {
    // A sync, a save or another program can change the folder at any moment: the tree's redraw used to take the text box away.
    put("Work/keep.txt", "one\n");
    await page.waitForSelector('.tree-file[data-path="Work/keep.txt"]');
    await page.focus('.tree-file[data-path="Work/keep.txt"]');
    await page.keyboard.press("F2");
    await page.waitForSelector(".tree-rename");
    await page.keyboard.type("kept");
    put("Work/arrived.txt", "two\n"); // the watcher sees it, the page asks for the list again
    await sleep(2500);
    assert.equal(await page.evaluate(() => document.querySelector(".tree-rename")?.value ?? null), "kept.txt", "the text box is still there, with what was typed");
    await page.keyboard.press("Enter");
    await page.waitForSelector('.tree-file[data-path="Work/kept.txt"]');
    await page.waitForSelector('.tree-file[data-path="Work/arrived.txt"]'); // the redraw that waited
    assert.ok(fs.existsSync(path.join(repo, "Work/kept.txt")) && !fs.existsSync(path.join(repo, "Work/keep.txt")));
    // Tidy up, so later steps see the files they expect.
    fs.rmSync(path.join(repo, "Work/kept.txt"));
    fs.rmSync(path.join(repo, "Work/arrived.txt"));
    await waitFor(async () => !(await page.$('.tree-file[data-path="Work/kept.txt"]')) && !(await page.$('.tree-file[data-path="Work/arrived.txt"]')), "the test's files gone from the tree");
  });

  await step("find in files: results by file, a click opens the match, replace all (after a confirm)", async () => {
    await page.click('.explorer-tabs [data-tab="search"]');
    await page.waitForSelector(".find-panel:not([hidden]) .find-query");
    await page.type(".find-query", "todo");
    await page.waitForSelector('.find-file[data-path="Work/sensor/read.py"]');
    assert.match(await page.$eval(".find-status", (e) => e.textContent), /^1 result in 1 file/);
    assert.equal(await page.$eval(".find-match mark", (e) => e.textContent), "TODO");
    await page.click(".find-match");
    await waitFor(async () => (await activeTitle()) === "read.py", "match opened");
    await waitFor(() => page.evaluate(() => getSelection().toString() === "TODO" || document.querySelector(".pane.active .cm-selectionBackground") !== null), "match selected");
    // Case-sensitive "todo" finds nothing; turning it off again finds it.
    await page.click('.find-opt[data-opt="case"]');
    await waitFor(async () => (await page.$eval(".find-status", (e) => e.textContent)) === "No results.", "case-sensitive");
    await page.click('.find-opt[data-opt="case"]');
    await page.waitForSelector(".find-match");
    // Regex replace across files, with a group.
    await page.click('.find-opt[data-opt="regex"]');
    await page.$eval(".find-query", (e) => {
      e.value = "#\\s*(TODO)";
      e.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // Wait for the regex search itself (it marks "# TODO"): a search arriving later resets the confirm.
    await waitFor(() => page.$eval(".find-match mark", (e) => e.textContent === "# TODO").catch(() => false), "regex results");
    await page.type(".find-replace", "# DONE (was $1)");
    await page.click(".find-replace-all");
    assert.match(await page.$eval(".find-replace-all", (e) => e.textContent), /Replace 1 in 1 file\?/);
    await shot("30-find-in-files");
    await page.click(".find-replace-all");
    await waitFor(() => fs.readFileSync(path.join(repo, "Work/sensor/read.py"), "utf8").includes("return 0.0  # DONE (was TODO)"), "replaced on disk");
    await waitFor(async () => (await page.$eval(".pane.active .cm-content", (e) => e.innerText)).includes("# DONE (was TODO)"), "open editor shows it");
    await waitFor(async () => (await page.$eval(".find-status", (e) => e.textContent)) === "No results.", "searched again");
    await page.click('.find-opt[data-opt="regex"]');
    await page.click('.explorer-tabs [data-tab="files"]');
  });

  await step("tabs: each file opens in a tab; switch, cycle, close; cursor kept per tab", async () => {
    const tabs = () => page.$$eval(".pane.active .pane-tab", (els) => els.map((e) => (e.classList.contains("active") ? "*" : "") + e.querySelector(".pane-tab-name").textContent));
    await clickSafe('.explorer-tabs [data-tab="files"]');
    if ((await page.$eval('.tree-dir[data-key="m:sensor"]', (e) => e.getAttribute("aria-expanded"))) !== "true") await clickSafe('.tree-dir[data-key="m:sensor"]');
    await clickSafe('.tree-file[data-path="Work/sensor/driver.c"]');
    await waitFor(async () => (await activeTitle()) === "driver.c", "driver.c");
    await clickSafe('.tree-file[data-path="Work/sensor/plot.ts"]');
    await waitFor(async () => (await activeTitle()) === "plot.ts", "plot.ts");
    const now = await tabs();
    assert.ok(now.includes("driver.c") && now.includes("*plot.ts"), now.join(" "));
    // Put the cursor somewhere in plot.ts, switch away and back: it's still there.
    await page.click(".pane.active .cm-content");
    await page.keyboard.down("Control");
    await page.keyboard.press("End");
    await page.keyboard.up("Control");
    await sleep(300);
    await page.$$eval(".pane.active .pane-tab-name", (els) => els.find((e) => e.textContent === "driver.c").click());
    await waitFor(async () => (await activeTitle()) === "driver.c", "switched by tab");
    const order = (await tabs()).map((t) => t.replace(/^\*/, ""));
    const next = order[(order.indexOf("driver.c") + 1) % order.length];
    await page.keyboard.down("Control");
    await page.keyboard.press("PageDown"); // next tab
    await page.keyboard.up("Control");
    await waitFor(async () => (await activeTitle()) === next, `Ctrl+PageDown shows ${next}`);
    await page.$$eval(".pane.active .pane-tab-name", (els) => els.find((e) => e.textContent === "plot.ts").click());
    await waitFor(async () => (await activeTitle()) === "plot.ts", "back to plot.ts");
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("notes-app:workspace:v1")).panes[0]);
    assert.ok(saved.tabs.includes("Work/sensor/driver.c") && saved.tabs.includes("Work/sensor/plot.ts"), "tabs remembered");
    assert.ok(saved.cursor.head > 0, "cursor restored from the tab's saved view");
    await shot("31-ide-tabs");
    // Close the active tab: its neighbour shows.
    await page.$eval(".pane.active .pane-tab.active .pane-tab-close", (e) => e.click());
    await waitFor(async () => !(await tabs()).some((t) => t.endsWith("plot.ts")), "closed");
    // The header follows the tab strip a moment later (checked at once, this failed about 1 run in 3).
    await waitFor(async () => (await activeTitle()) !== "plot.ts", "the neighbour shows");
  });

  await step("outside folders: add one from this computer, open and edit a file there, remove it from the list", async () => {
    const proj = path.join(root, "my-project");
    fs.mkdirSync(path.join(proj, "src"), { recursive: true });
    fs.writeFileSync(path.join(proj, "src", "app.py"), "def main():\n    pass\n");
    // A plain browser tab has no OS chooser: Notes' own folder browser opens.
    await page.click(".outside-add");
    await pickerReady();
    await page.screenshot({ path: path.join(SHOTS, "picker-home.png") });
    // Type the parent folder, then click into the project and add it.
    await page.$eval(".picker-bar .text-input", (e, v) => {
      e.value = v;
    }, root);
    await page.focus(".picker-bar .text-input");
    await page.keyboard.press("Enter");
    await page.waitForSelector('.picker-row[data-name="my-project"]');
    await page.click('.picker-row[data-name="my-project"]');
    await waitFor(() => page.$eval(".picker-bar .text-input", (e) => e.value.endsWith("my-project")), "inside my-project");
    assert.ok(await page.$('.picker-row[data-name="src"]'), "lists sub-folders");
    await page.$eval(".picker-choose", (e) => e.click()); // toasts from earlier steps can sit over it
    await page.waitForSelector(".tree-outside");
    assert.equal(await page.$eval(".tree-outside .tree-name", (e) => e.textContent), "my-project");
    await clickSafe(".tree-outside");
    await clickSafe('.tree-dir[data-key$=":src"]');
    await page.waitForSelector('.tree-file[data-path$="/src/app.py"]');
    const outsidePath = await page.$eval('.tree-file[data-path$="/src/app.py"]', (e) => e.dataset.path);
    assert.match(outsidePath, /^@[0-9a-f]{8}\/src\/app\.py$/);
    await clickSafe('.tree-file[data-path$="/src/app.py"]');
    await waitFor(async () => (await activeTitle()) === "app.py", "outside file open");
    assert.equal(await page.$eval(".pane.active .pane-lang", (e) => e.textContent), "Python");
    await page.click(".pane.active .cm-content");
    await page.keyboard.down("Control");
    await page.keyboard.press("End");
    await page.keyboard.up("Control");
    await page.keyboard.type("\nmain()");
    await waitFor(() => fs.readFileSync(path.join(proj, "src", "app.py"), "utf8").includes("main()\n") || fs.readFileSync(path.join(proj, "src", "app.py"), "utf8").endsWith("main()"), "saved in the outside folder");
    assert.equal(git("status", "--porcelain").includes("app.py"), false, "nothing written into the notes repo");
    await shot("29-ide-outside-folder");
    await page.hover(".tree-outside").catch(() => undefined);
    await clickSafe('.tree-line:has(.tree-outside) [aria-label="Remove my-project from the list"]');
    await waitFor(async () => !(await page.$(".tree-outside")), "removed from the list");
    assert.equal(fs.existsSync(path.join(proj, "src", "app.py")), true, "files stay on disk");
  });

  await step("git for a project folder: changes, tick files, commit, push", async () => {
    const gadget = path.join(root, "gadget");
    const origin = path.join(root, "gadget-origin.git");
    const pg = (...args) => execFileSync("git", args, { cwd: gadget, env, encoding: "utf8" });
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env });
    fs.mkdirSync(path.join(gadget, "src"), { recursive: true });
    pg("init", "-q", "-b", "main");
    pg("remote", "add", "origin", origin);
    fs.writeFileSync(path.join(gadget, "src", "led.c"), "int led = 0;\n");
    pg("add", "-A");
    pg("commit", "-q", "-m", "start");
    pg("push", "-q", "-u", "origin", "main");
    // Two changes: one we'll commit, one we'll leave out.
    fs.writeFileSync(path.join(gadget, "src", "led.c"), "int led = 1;\n");
    fs.writeFileSync(path.join(gadget, "TODO.txt"), "not yet\n");

    await clickSafe('.explorer-tabs [data-tab="files"]');
    await clickSafe(".outside-add");
    await pickerReady();
    await page.$eval(".picker-bar .text-input", (e, v) => {
      e.value = v;
    }, gadget);
    await page.focus(".picker-bar .text-input");
    await page.keyboard.press("Enter");
    await page.waitForSelector('.picker-row[data-name="src"]'); // gadget's own listing
    await page.$eval(".picker-choose", (e) => e.click()); // toasts from earlier steps can sit over it
    await page.waitForSelector(".tree-outside");
    await clickSafe('.explorer-tabs [data-tab="changes"]');
    await page.waitForSelector(".project-head");
    assert.match(await page.$eval(".project-title", (e) => e.textContent), /gadget · main/);
    const rows = await page.$$eval(".change-line .change-path", (els) => els.map((e) => e.textContent));
    assert.deepEqual(rows, ["TODO.txt", "src/led.c"]);
    // Diff of the edited file against the last commit.
    await clickSafe('.change-line .change-row[data-path$="/src/led.c"]');
    await page.waitForSelector(".dialog-backdrop:not([hidden]) .diff-line.diff-add");
    assert.match(await page.$eval(".dialog-backdrop:not([hidden]) .diff-line.diff-add", (e) => e.textContent), /int led = 1;/);
    await page.keyboard.press("Escape");
    await page.waitForSelector(".dialog-backdrop:not([hidden])", { hidden: true });
    // Leave TODO.txt out, write a message, commit.
    await clickSafe('.change-line:has([data-path$="/TODO.txt"]) .commit-pick');
    await page.type(".commit-msg", "Turn the LED on");
    await shot("30-ide-project-git");
    await clickSafe(".project-commit");
    await waitFor(() => pg("log", "-1", "--format=%s").trim() === "Turn the LED on", "committed");
    assert.deepEqual(pg("show", "--name-only", "--format=", "HEAD").trim().split("\n"), ["src/led.c"], "only the ticked file");
    await waitFor(async () => (await page.$$eval(".change-line .change-path", (els) => els.map((e) => e.textContent))).join() === "TODO.txt", "list updated");
    // ↑1 can show while the commit is still busy (another status answer can land first) and a
    // click on the disabled Push does nothing: wait for both.
    await waitFor(async () => /↑1/.test(await page.$eval(".project-title", (e) => e.textContent)) && !(await page.$eval(".project-push", (e) => e.disabled)), "1 commit to push, Push enabled");
    await clickSafe(".project-push");
    await waitFor(() => execFileSync("git", ["log", "-1", "--format=%s", "main"], { cwd: origin, env, encoding: "utf8" }).trim() === "Turn the LED on", "pushed");
    await waitFor(async () => !/↑/.test(await page.$eval(".project-title", (e) => e.textContent)), "nothing left to push");
    await clickSafe('.explorer-tabs [data-tab="files"]');
  });

  // --- Sublime tier: palette, symbols, outline, editor extras -----------------------
  const keys = async (mods, key) => {
    for (const m of mods) await page.keyboard.down(m);
    await page.keyboard.press(key);
    for (const m of [...mods].reverse()) await page.keyboard.up(m);
  };
  const quickOpen = async (query, title) => {
    await keys(["Control"], "KeyP");
    await page.waitForSelector(".switcher-backdrop:not([hidden]) .switcher-input");
    await page.type(".switcher-input", query);
    await waitFor(async () => (await page.$eval(".switcher-row.cursor", (e) => e.textContent).catch(() => "")).includes(title), `${title} first for ${query}`);
    await page.keyboard.press("Enter");
    await waitFor(async () => (await activeTitle()) === title, `${title} open`);
  };
  const editorText = () => page.$eval(".pane.active .cm-content", (e) => e.innerText);
  const model = [
    "import math",
    "",
    "",
    "class Sensor:",
    "    def __init__(self, pin):",
    "        self.pin = pin",
    "",
    "    def calibrate(self, offset):",
    "        if offset:",
    "            self.offset = offset",
    "        return self",
    "",
    "",
    "def main():",
    "    s = Sensor(4)",
    "    return s",
    "",
  ].join("\n");

  await step("quick open matches folders in the path", async () => {
    await clickSafe('.explorer-tabs [data-tab="files"]');
    fs.writeFileSync(path.join(repo, "Work", "sensor", "model.py"), model);
    await quickOpen("sens/drv", "driver.c");
    // The file's folder shows after its name.
    await keys(["Control"], "KeyP");
    await page.type(".switcher-input", "model");
    await waitFor(async () => (await page.$eval(".switcher-row.cursor", (e) => e.textContent).catch(() => "")).includes("sensor"), "model.py with its folder");
    await shot("32-ide-quick-open");
    await page.keyboard.press("Enter");
    await waitFor(async () => (await activeTitle()) === "model.py", "model.py open");
  });

  await step("editor extras: indentation detected, fold gutter, completions, undo kept across a tab switch", async () => {
    await waitFor(async () => (await page.$eval(".pane.active .pane-lang", (e) => e.textContent)) === "Python · 4 spaces", "indent detected");
    assert.match(await page.$eval(".pane.active .pane-lang", (e) => e.title), /detected/);
    await page.waitForSelector(".pane.active .cm-foldGutter");
    // Fold the class from the gutter, then unfold.
    await waitFor(() => page.$$eval(".pane.active .cm-foldGutter .cm-gutterElement", (els) => els.some((e) => e.textContent === "▾")), "fold markers");
    await page.$$eval(".pane.active .cm-foldGutter .cm-gutterElement", (els) => els.find((e) => e.textContent === "▾").click());
    await page.waitForSelector(".pane.active .cm-foldPlaceholder");
    await page.click(".pane.active .cm-foldPlaceholder");
    await waitFor(async () => !(await page.$(".pane.active .cm-foldPlaceholder")), "unfolded");
    // Completion from words in the file.
    await page.click(".pane.active .cm-content");
    await keys(["Control"], "End");
    await page.keyboard.type("cal");
    await page.waitForSelector(".cm-tooltip-autocomplete");
    const options = await page.$$eval(".cm-tooltip-autocomplete li", (els) => els.map((e) => e.textContent));
    assert.ok(options.some((o) => o.includes("calibrate")), options.join(", "));
    await shot("33-ide-completion");
    await page.keyboard.press("Escape");
    await waitFor(() => fs.readFileSync(path.join(repo, "Work", "sensor", "model.py"), "utf8").endsWith("cal"), "typed text saved");
    // Switch tabs and back: Ctrl+Z still undoes the typing.
    await page.$$eval(".pane.active .pane-tab-name", (els) => els.find((e) => e.textContent === "driver.c").click());
    await waitFor(async () => (await activeTitle()) === "driver.c", "switched away");
    await page.$$eval(".pane.active .pane-tab-name", (els) => els.find((e) => e.textContent === "model.py").click());
    await waitFor(async () => (await activeTitle()) === "model.py", "back");
    await page.click(".pane.active .cm-content");
    await keys(["Control"], "KeyZ");
    await waitFor(async () => !(await editorText()).trimEnd().endsWith("cal"), "undone after the tab switch");
  });

  await step("go to symbol (Ctrl+R): previews while moving, Esc goes back, Enter jumps", async () => {
    await page.click(".pane.active .cm-content");
    await keys(["Control"], "Home");
    await keys(["Control"], "KeyR");
    await page.waitForSelector('.switcher-backdrop[data-kind="symbols"]:not([hidden])');
    const names = await page.$$eval(".switcher-backdrop[data-kind]:not([hidden]) .switcher-row .switcher-title", (els) => els.map((e) => e.firstChild.textContent));
    assert.deepEqual(names, ["Sensor", "__init__", "calibrate", "main"]);
    await shot("34-ide-go-to-symbol");
    await page.keyboard.press("Escape");
    await page.waitForSelector('.switcher-backdrop[data-kind="symbols"]', { hidden: true });
    await keys(["Control", "Shift"], "KeyO"); // VS Code's key does the same
    await page.waitForSelector('.switcher-backdrop[data-kind="symbols"]:not([hidden])');
    await page.type(".switcher-backdrop[data-kind]:not([hidden]) .switcher-input", "cali");
    await page.keyboard.press("Enter");
    await waitFor(() => page.evaluate(() => getSelection().toString() === "calibrate"), "calibrate selected");
  });

  await step("Outline tab: the file's symbols, the current one marked, a click jumps", async () => {
    await clickSafe('.explorer-tabs [data-tab="outline"]');
    await waitFor(async () => (await page.$$eval(".outline-row .outline-name", (els) => els.map((e) => e.textContent))).join() === "Sensor,__init__,calibrate,main", "outline rows");
    await waitFor(() => page.$eval(".outline-row.current .outline-name", (e) => e.textContent === "calibrate").catch(() => false), "current symbol marked");
    await page.$$eval(".outline-row .outline-name", (els) => els.find((e) => e.textContent === "main").click());
    await waitFor(() => page.evaluate(() => getSelection().toString() === "main"), "jumped to main");
    // Edits show up.
    await keys(["Control"], "End");
    await page.keyboard.type("\ndef helper():\n    pass\n");
    await waitFor(async () => (await page.$$eval(".outline-row .outline-name", (els) => els.map((e) => e.textContent))).includes("helper"), "new function listed");
    await shot("35-ide-outline");
    await clickSafe('.explorer-tabs [data-tab="files"]');
  });

  await step("command palette (Ctrl+Shift+P): commands with their keys; runs editor commands in the editor", async () => {
    await page.click(".pane.active .cm-content");
    await keys(["Control"], "Home");
    await keys(["Control", "Shift"], "KeyP");
    await page.waitForSelector('.switcher-backdrop[data-kind="commands"]:not([hidden])');
    const rows = await page.$$eval(".switcher-backdrop[data-kind]:not([hidden]) .switcher-row", (els) => els.map((e) => e.textContent));
    assert.ok(rows.some((r) => r.includes("Go to note or file") && r.includes("Ctrl+P")), "shortcuts shown");
    await page.type(".switcher-backdrop[data-kind]:not([hidden]) .switcher-input", "toggle comment");
    await waitFor(async () => (await page.$eval(".switcher-backdrop[data-kind]:not([hidden]) .switcher-row.cursor .switcher-title", (e) => e.textContent)).startsWith("Toggle comment"), "Toggle comment first");
    await shot("36-ide-command-palette");
    await page.keyboard.press("Enter");
    await waitFor(async () => (await editorText()).startsWith("# import math"), "first line commented");
    // Used last: first in the list next time.
    await keys(["Control", "Shift"], "KeyP");
    await page.waitForSelector('.switcher-backdrop[data-kind="commands"]:not([hidden])');
    assert.match(await page.$eval(".switcher-backdrop[data-kind]:not([hidden]) .switcher-row .switcher-title", (e) => e.textContent), /^Toggle comment/);
    await page.keyboard.press("Escape");
    await keys(["Control"], "KeyZ");
  });

  await step(".editorconfig sets the indentation; change marks against the last commit; Makefile and .gitignore open", async () => {
    fs.writeFileSync(path.join(repo, "Work", ".editorconfig"), "root = true\n[*.c]\nindent_style = tab\n");
    fs.writeFileSync(path.join(repo, "Work", "sensor", "blink.c"), "int main(void) {\n  return 0;\n}\n");
    fs.writeFileSync(path.join(repo, "Work", "sensor", "Makefile"), "all: blink\n\nblink: blink.c\n\tcc -o blink blink.c\n");
    // Quick open lists what the page has: wait for the watcher to report the new files.
    await waitFor(async () => {
      const names = await treeNames();
      return ["blink.c", "Makefile", ".editorconfig"].every((n) => names.includes(n));
    }, "new files listed");
    await quickOpen("blink.c", "blink.c");
    await waitFor(async () => (await page.$eval(".pane.active .pane-lang", (e) => e.textContent)) === "C · Tabs", "tabs from .editorconfig");
    assert.match(await page.$eval(".pane.active .pane-lang", (e) => e.title), /editorconfig/);
    await quickOpen("Makefile", "Makefile");
    assert.match(await page.$eval(".pane.active .pane-lang", (e) => e.textContent), /^Makefile/);
    await keys(["Control"], "KeyR");
    await page.waitForSelector('.switcher-backdrop[data-kind="symbols"]:not([hidden])');
    assert.deepEqual(await page.$$eval(".switcher-backdrop[data-kind]:not([hidden]) .switcher-row .switcher-title", (els) => els.map((e) => e.firstChild.textContent)), ["all", "blink"]);
    await page.keyboard.press("Escape");
    // The .editorconfig itself is in the tree (other hidden files aren't).
    await waitFor(async () => (await treeNames()).includes(".editorconfig"), ".editorconfig listed");
    // read.py was edited earlier and isn't committed: its changed line is marked.
    await quickOpen("read.py", "read.py");
    await page.waitForSelector(".pane.active .cm-changeGutter .cm-change-mod, .pane.active .cm-changeGutter .cm-change-add");
    await shot("37-ide-change-marks");
  });

  await step("tabs: right-click closes the others and copies nothing it shouldn't; same-named tabs say their folder", async () => {
    put("Work/sensor/sub/read.py", "x = 1\n");
    await waitFor(async () => (await page.$$('.tree-dir[data-key$="sensor/sub"]')).length > 0, "sub folder listed");
    await quickOpen("sub/read", "read.py");
    await quickOpen("blink.c", "blink.c");
    const labels = () => page.$$eval(".pane.active .pane-tab .pane-tab-name", (els) => els.map((e) => e.textContent));
    const both = (await labels()).filter((l) => l.startsWith("read.py"));
    assert.deepEqual(both.sort(), ["read.py · sensor", "read.py · sub"], "two read.py tabs name their folders");
    // The menu: on blink.c's tab, close every other tab.
    const tab = await page.$(".pane.active .pane-tab.active");
    await tab.click({ button: "right" });
    await page.waitForSelector(".context-menu");
    const items = await page.$$eval(".context-menu [role=menuitem]", (els) => els.map((e) => e.textContent));
    assert.deepEqual(items.slice(0, 2), ["Close", "Close the others"], items.join(" | "));
    assert.ok(items.includes("Show in the file tree") && items.includes("Copy path"), items.join(" | "));
    await shot("38-ide-tab-menu");
    await page.evaluate(() => [...document.querySelectorAll(".context-menu [role=menuitem]")].find((e) => e.textContent === "Close the others").click());
    await waitFor(async () => (await labels()).join() === "blink.c", "only blink.c left");
    assert.equal(await page.evaluate(() => document.activeElement?.closest(".pane.active .cm-content") !== null), true, "typing is back in the editor");
  });

  await step("RemoteVnV: right-click a test in a testware folder, choose the product and flags, the run shows in the terminal", async () => {
    // A stand-in for the real script: says what it was given and where it ran; one test fails.
    put("Work/pyIntegrationTestFramework/tools/RemoteVnV.sh", '#!/bin/bash\necho "rv-args: $*"\necho "rv-cwd: $(pwd -W 2>/dev/null || pwd)"\ncase "$2" in manual_*) exit 3;; esac\n');
    put("Work/pyIntegrationTestFramework/tests/pm/test_pcm.py", "import unittest\n\n\nclass PcmTests(unittest.TestCase):\n    def setUp(self):\n        pass\n\n    def test_resume(self):\n        self.assertTrue(True)\n\n    def manual_check(self):\n        pass\n");
    git("add", "Work/pyIntegrationTestFramework");
    await waitFor(async () => (await treeNames()).includes("pyIntegrationTestFramework"), "testware listed");
    await quickOpen("test_pcm", "test_pcm.py");
    const lineAt = (text) =>
      page.evaluate((t) => {
        const line = [...document.querySelectorAll(".pane.active .cm-line")].find((l) => l.textContent.includes(t));
        const r = line.getBoundingClientRect();
        return { x: r.left + 60, y: r.top + r.height / 2 };
      }, text);
    const rightClick = async (text) => {
      const at = await lineAt(text);
      await page.mouse.click(at.x, at.y, { button: "right" });
    };
    const menu = () => page.$$eval(".context-menu [role=menuitem]", (els) => els.map((e) => e.textContent));
    // Not a test: the browser's own menu, none of ours.
    await rightClick("def setUp");
    await sleep(300);
    assert.equal(await page.$(".context-menu"), null, "no menu on a method that isn't a test");
    await rightClick("def test_resume");
    await page.waitForSelector(".context-menu");
    assert.match((await menu())[0], /^rv … test_resume/, (await menu()).join(" | "));
    await page.$eval(".context-menu [role=menuitem]", (e) => e.click());
    await page.waitForSelector(".testrun-dialog");
    await waitFor(() => page.$eval(".testrun-where", (e) => /^From /.test(e.textContent)), "the script found");
    assert.equal(await page.$eval(".testrun-dialog [name=test]", (e) => e.value), "test_resume");
    assert.equal(await page.$eval(".testrun-command", (e) => e.textContent), "bash ./Work/pyIntegrationTestFramework/tools/RemoteVnV.sh <product> test_resume");
    await page.type(".testrun-dialog [name=product]", "REMAL");
    await page.type(".testrun-dialog [name=flags]", "-l -i0");
    assert.equal(await page.$eval(".testrun-command", (e) => e.textContent), "bash ./Work/pyIntegrationTestFramework/tools/RemoteVnV.sh REMAL test_resume -l -i0");
    await shot("39-ide-testrun-dialog");
    await page.click(".testrun-run");
    const termText = () => page.$eval(".terminal-host .term-view:not([hidden]) .xterm-rows", (e) => e.textContent ?? "").catch(() => "");
    await waitFor(async () => (await termText()).includes("rv-args: REMAL test_resume -l -i0"), "the run's output");
    // It ran from the top of the repository, whatever folder the test is in.
    // (Git Bash on Windows says it with "/".)
    assert.ok((await termText()).replace(/\s/g, "").includes(`rv-cwd:${fs.realpathSync.native(repo).replaceAll("\\", "/")}`.replace(/\s/g, "")), await termText());
    await page.waitForSelector(".term-tab.run-ok");
    assert.equal(await page.evaluate(() => document.activeElement?.closest(".pane.active .cm-content") !== null), true, "typing stays in the editor");
    await shot("40-ide-testrun");
    // The product and flags are remembered: the next right-click runs with them in one go, and a failing run says so.
    await rightClick("def manual_check");
    await page.waitForSelector(".context-menu");
    assert.equal((await menu())[0], "rv REMAL manual_check -l -i0", (await menu()).join(" | "));
    await page.$eval(".context-menu [role=menuitem]", (e) => e.click());
    await page.waitForSelector(".term-tab.run-failed");
    await waitFor(async () => (await termText()).includes("exit code 3"), "how the run ended");
    // Home mode has no such menu.
    assert.equal(await page.$$eval(".term-tab", (els) => els.length), 1, "the finished run made way for the next");
    await page.click('.terminal-host [aria-label^="Close rv"]');
    await waitFor(async () => (await page.$$(".term-tab")).length === 0, "run tab closed");
  });

  await step("turning IDE mode off brings the note list back; code fences in notes are highlighted", async () => {
    await page.click(".ide-btn");
    await page.waitForSelector(".explorer-slot[hidden]");
    await page.click('.mode-switch [data-mode="home"]');
    await page.waitForSelector('.note-item[data-path="Home/20261128-090000-snippets.md"]');
    await page.click('.note-item[data-path="Home/20261128-090000-snippets.md"]');
    await waitFor(async () => (await activeTitle()) === "Snippets", "note open");
    assert.equal(await page.$eval(".pane.active .pane-lang", (e) => e.hidden), true);
    assert.equal(await page.$eval(".pane.active .pane-tabs", (e) => getComputedStyle(e).display), "none", "no tab row in notes mode");
    assert.equal(await page.$eval(".pane.active .pane-crumbs", (e) => getComputedStyle(e).display), "none", "no breadcrumbs in notes mode");
    const c = await waitFor(() => tokenColor("def"), "def in the code fence");
    assert.notEqual(c.token, c.plain, "fenced Python is coloured");
    await shot("23-note-code-fence");
  });

  assert.deepEqual(errors, [], "page errors");
  console.log("\nAll IDE checks passed.");
} catch (err) {
  console.log("FAILED");
  console.error(err);
  console.error(log);
  await page.screenshot({ path: path.join(SHOTS, "failure-ide.png") }).catch(() => undefined);
  console.error("toasts:", await page.evaluate(() => window.__toasts).catch(() => "?"));
  process.exitCode = 1;
} finally {
  await browser.close();
  server.kill();
  // Let it finish shutting down (it writes its last log line) before removing its folders.
  if (server.exitCode === null && server.signalCode === null) await new Promise((r) => server.once("exit", r));
  await sleep(300);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); // Windows: the browser may still hold files for a moment
}
