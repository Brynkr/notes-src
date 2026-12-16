// End-to-end checks for first-run setup, quick switcher, wiki links and
// settings, in headless Chrome against throwaway repos. Run: npm run test:ui

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";
import { CHROME } from "./chrome.mjs";
import { noteFiles } from "./files.mjs";

const SHOTS = process.env.SHOTS ?? path.resolve("tests/ui/screenshots");
const PORT = 4797;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "notes-ui2-"));
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  NOTES_APP_CONFIG_DIR: path.join(root, "cfg"),
  NOTES_APP_DATA_DIR: path.join(root, "data"),
};
fs.writeFileSync(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = T\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n");
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const remote = path.join(root, "remote.git");
git(root, "init", "-q", "--bare", "-b", "main", remote);
const notesDir = path.join(root, "MyNotes");
fs.mkdirSync(SHOTS, { recursive: true });

// No --repo: the server starts unconfigured, as after a fresh install.
const server = spawn(process.execPath, ["dist/server.js", "--port", String(PORT), "--sync-idle", "60", "--sync-interval", "0"], {
  env,
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (d) => (serverLog += d));
server.stderr.on("data", (d) => (serverLog += d));
for (let i = 0; i < 50 && !serverLog.includes("open:"); i++) await sleep(100);

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox", "--disable-gpu", "--no-proxy-server"] });
const errors = [];
let page;
const step = async (name, fn) => {
  process.stdout.write(`- ${name} … `);
  await fn();
  console.log("ok");
};
const shot = (name) => page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
// Generous: a busy PC makes saves and syncs slow. Passing checks return at once.
const waitFor = async (fn, what, ms = 20_000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
};
const files = () => noteFiles(notesDir);
const read = (f) => fs.readFileSync(path.join(notesDir, f), "utf8");
const combo = async (mods, key) => {
  for (const m of mods) await page.keyboard.down(m);
  await page.keyboard.press(key);
  for (const m of [...mods].reverse()) await page.keyboard.up(m);
};
const activeText = () => page.$eval(".pane.active .cm-content", (e) => e.innerText);
const activeTitle = () => page.$eval(".pane.active .pane-title", (e) => e.textContent);

try {
  page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 820 });
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("response", (r) => r.status() >= 400 && errors.push(`${r.status()} ${r.request().method()} ${r.url()}`));
  await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });

  await step("first run shows the setup screen", async () => {
    await page.waitForSelector(".setup-card");
    await shot("10-setup");
  });

  await step("setup refuses a folder full of other files", async () => {
    const docs = path.join(root, "Documents");
    fs.mkdirSync(docs);
    fs.writeFileSync(path.join(docs, "budget.xlsx"), "x");
    await page.$eval('input[aria-label="Notes folder"]', (e) => (e.value = ""));
    await page.type('input[aria-label="Notes folder"]', docs);
    await page.click(".setup-card .btn-primary");
    await waitFor(async () => (await page.$eval(".setup-result", (e) => e.textContent)).includes("other files"), "refusal");
    assert.equal(fs.existsSync(path.join(docs, ".git")), false);
  });

  await step("Test connection checks the repository", async () => {
    await page.type('input[aria-label="Repository URL"]', remote);
    await page.click(".setup-card .inline .btn");
    await waitFor(async () => (await page.$eval(".setup-card .test-result", (e) => e.textContent)).includes("empty"), "test result");
  });

  await step("setup with an empty GitHub-style repo opens the app", async () => {
    await page.$eval('input[aria-label="Notes folder"]', (e) => (e.value = ""));
    await page.type('input[aria-label="Notes folder"]', notesDir);
    await page.$eval('input[aria-label="Machine name"]', (e) => (e.value = ""));
    await page.type('input[aria-label="Machine name"]', "desk");
    await page.click(".setup-card .btn-primary");
    await page.waitForSelector(".app .sidebar", { timeout: 15000 });
    assert.equal(git(notesDir, "config", "--get", "remote.origin.url").trim(), remote);
    const cfg = JSON.parse(fs.readFileSync(path.join(env.NOTES_APP_CONFIG_DIR, "config.json"), "utf8"));
    assert.equal(cfg.repoPath, notesDir);
    assert.equal(cfg.machineName, "desk");
  });

  await step("quick switcher creates and finds notes", async () => {
    await combo(["Control"], "KeyP");
    await page.waitForSelector(".switcher-backdrop:not([hidden]) .switcher-input");
    await page.type(".switcher-input", "Garden plans");
    await page.waitForSelector(".switcher-row.create");
    await page.keyboard.press("Enter");
    await waitFor(async () => (await activeTitle()) === "Garden plans", "created note");
    await page.keyboard.type("Tomatoes and basil. See also [[Shop");
    // Completion offers nothing yet (no "Shopping" note); create it via the switcher.
    await page.keyboard.press("Escape");
    await page.keyboard.type("ping list]].");
    await sleep(900);
    await combo(["Control"], "KeyP");
    await page.type(".switcher-input", "Weekly review");
    await page.keyboard.press("Enter");
    await waitFor(async () => (await activeTitle()) === "Weekly review", "second note");
    await combo(["Control"], "KeyP");
    await page.type(".switcher-input", "gdpl");
    await page.waitForSelector(".switcher-row.cursor b");
    assert.match(await page.$eval(".switcher-row.cursor .switcher-title", (e) => e.textContent), /Garden plans/);
    await shot("11-switcher");
    await page.keyboard.press("Enter");
    await waitFor(async () => (await activeTitle()) === "Garden plans", "switch back");
  });

  await step("a missing wiki link is dashed; Ctrl+click creates and opens it", async () => {
    await page.waitForSelector(".cm-wikilink-missing");
    await page.keyboard.down("Control");
    await page.click(".cm-wikilink-missing");
    await page.keyboard.up("Control");
    await waitFor(async () => (await activeTitle()) === "Shopping list", "followed link");
    await waitFor(() => files().some((f) => f.endsWith("-shopping-list.md")), "file created");
  });

  await step("backlinks list the linking note and open it", async () => {
    await page.waitForSelector(".pane.active .backlinks:not([hidden]) .backlink");
    assert.match(await page.$eval(".pane.active .backlink-context", (e) => e.textContent), /See also \[\[Shopping list\]\]/);
    await shot("12-backlinks");
    // The list re-renders when the index catches up; retry if the row was replaced mid-click.
    for (let i = 0; ; i++) {
      try {
        await page.click(".pane.active .backlink");
        break;
      } catch (err) {
        if (i >= 4 || !/detached|not clickable/i.test(String(err))) throw err;
        await sleep(200);
      }
    }
    await waitFor(async () => (await activeTitle()) === "Garden plans", "back to source");
    await page.waitForSelector(".cm-wikilink:not(.cm-wikilink-missing)");
  });

  await step("[[ completion inserts a link to an existing note", async () => {
    // Its code (and bracket closing) isn't in the start-up JavaScript: it is fetched once the app is idle.
    await waitFor(() => page.evaluate(() => performance.getEntriesByType("resource").some((r) => /\/chunks\/typingaids-/.test(r.name))), "typing aids loaded by themselves");
    await page.click(".pane.active .cm-content");
    await combo(["Control"], "End");
    await page.keyboard.type("\nAlso [[week");
    await page.waitForSelector(".cm-tooltip-autocomplete li");
    await shot("13-autocomplete");
    await sleep(300); // CodeMirror ignores Enter for a moment after the list changes
    await page.keyboard.press("Enter");
    await waitFor(async () => (await activeText()).includes("[[Weekly review]]"), "completion applied");
    await page.keyboard.type(" done");
    await waitFor(() => files().some((f) => f.endsWith("garden-plans.md") && read(f).includes("[[Weekly review]] done")), "saved");
  });

  await step("Alt+Enter follows the link under the cursor", async () => {
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    await combo(["Alt"], "Enter");
    await waitFor(async () => (await activeTitle()) === "Weekly review", "followed with keyboard");
  });

  await step("settings: change machine name and sync interval, applied live", async () => {
    await combo(["Control"], "Comma");
    await page.waitForSelector(".dialog-backdrop:not([hidden]) .dialog-body input");
    await shot("14-settings");
    const machine = await page.$$eval(".dialog-body .field", (els) => els.findIndex((e) => e.textContent.startsWith("Name")));
    assert.ok(machine >= 0);
    const inputs = await page.$$(".dialog-body .field");
    const nameInput = await inputs[machine].$("input");
    await nameInput.evaluate((e) => (e.value = ""));
    await nameInput.type("study-pc");
    await page.click(".dialog-backdrop:not([hidden]) .dialog-foot .btn-primary");
    // Settings that change the runtime reload the page.
    await page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 10000 }).catch(() => undefined);
    await page.waitForSelector(".machine");
    await waitFor(async () => (await page.$eval(".machine", (e) => e.textContent)) === "study-pc", "new machine name");
    const cfg = JSON.parse(fs.readFileSync(path.join(env.NOTES_APP_CONFIG_DIR, "config.json"), "utf8"));
    assert.equal(cfg.machineName, "study-pc");
  });

  await step("settings: invalid input is explained, not saved", async () => {
    await combo(["Control"], "Comma");
    await page.waitForSelector(".dialog-backdrop:not([hidden]) .dialog-body input");
    const idx = await page.$$eval(".dialog-body .field", (els) => els.findIndex((e) => e.textContent.startsWith("Repository URL")));
    const field = (await page.$$(".dialog-body .field"))[idx];
    const urlInput = await field.$("input");
    await urlInput.evaluate((e) => (e.value = ""));
    await urlInput.type("ext::sh -c reboot");
    await page.click(".dialog-backdrop:not([hidden]) .dialog-foot .btn-primary");
    await waitFor(async () => (await page.$eval(".dialog-status", (e) => e.className)).includes("bad"), "error shown");
    assert.equal(git(notesDir, "config", "--get", "remote.origin.url").trim(), remote);
    await page.keyboard.press("Escape");
  });

  await step("sync pushes everything to the remote, under the new machine name", async () => {
    // Switching settings synced pending edits under the old name; make a new one.
    await page.click(".pane.active .cm-content");
    await combo(["Control"], "End");
    await page.keyboard.type("\nEdited after renaming the machine.");
    await waitFor(() => files().some((f) => read(f).includes("after renaming")), "saved");
    // The button is off while a sync is already running (a click then does nothing).
    await page.waitForSelector(".sync .icon-btn:not([disabled])");
    await page.click(".sync .icon-btn");
    await waitFor(() => /study-pc/.test(git(remote, "log", "-1", "--format=%s", "main")), "pushed under new name", 45_000).catch(async (err) => {
      // Say what the app thought was happening, so a slow PC can be told apart from a real fault.
      const label = await page.$eval(".sync-label", (e) => e.textContent).catch(() => "?");
      const detail = await page.$eval(".sync-detail", (e) => e.textContent).catch(() => "");
      throw new Error(`${err.message}; status bar: "${label}" ${detail}; remote head: ${git(remote, "log", "-1", "--format=%s", "main").trim()}`);
    });
    assert.match(git(remote, "ls-tree", "-r", "--name-only", "main"), /^Home\/\d{8}-\d{6}-garden-plans\.md$/m);
  });

  await step("today's note (Alt+D) with a clickable checkbox", async () => {
    const d = new Date();
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    await combo(["Alt"], "KeyD");
    await waitFor(async () => (await activeTitle()) === today, "daily note");
    await page.keyboard.type("- [ ] buy milk");
    const file = await waitFor(() => files().find((f) => f.endsWith(`-${today}.md`) && read(f).includes("- [ ] buy milk")), "saved");
    await page.waitForSelector(".pane.active .cm-task-box");
    await page.click(".pane.active .cm-task-box");
    await waitFor(() => read(file).includes("- [x] buy milk"), "ticked on disk");
    assert.equal(await page.$eval(".pane.active .cm-task-box", (e) => e.checked), true);
    await combo(["Alt"], "KeyD");
    await sleep(300);
    assert.equal(files().filter((f) => f.endsWith(`-${today}.md`)).length, 1, "Alt+D again reuses today's note");
    await shot("15-checkboxes");
  });

  await step("tables: monospaced and lined up; Tab, Enter and the palette edit them", async () => {
    await combo(["Control"], "KeyP");
    await page.type(".switcher-input", "Table practice");
    await page.waitForSelector(".switcher-row.create");
    await page.keyboard.press("Enter");
    await waitFor(async () => (await activeTitle()) === "Table practice", "created note");
    await page.keyboard.type("| Name | Qty |\n|---|---|");
    await page.waitForSelector(".pane.active .cm-line.cm-table-head");
    // The editing code loads once a table shows (until then Tab and Enter act as usual).
    await waitFor(() => page.evaluate(() => performance.getEntriesByType("resource").some((r) => /\/chunks\/tableedit-/.test(r.name))), "table editing loaded");
    await sleep(100);
    await page.keyboard.press("Enter"); // a new row, lined up
    await page.keyboard.type("Apple");
    await page.keyboard.press("Tab");
    await page.keyboard.type("3");
    await page.keyboard.press("Tab"); // past the last cell: another row
    await page.keyboard.type("Kiwi");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter"); // on an empty last row: out of the table
    await page.keyboard.type("after");
    const table = "| Name  | Qty |\n| ----- | --- |\n| Apple | 3   |\n| Kiwi  |     |\n\nafter";
    const file = await waitFor(() => files().find((f) => f.endsWith("-table-practice.md") && read(f).includes(table)), "table saved, lined up");
    const font = await page.$eval(".pane.active .cm-line.cm-table", (e) => getComputedStyle(e).fontFamily);
    const body = await page.$eval(".pane.active .cm-line:not(.cm-table)", (e) => getComputedStyle(e).fontFamily);
    assert.notEqual(font, body, "table lines are monospaced");
    // Shift+Tab goes back a cell.
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Home");
    await combo(["Shift"], "Tab");
    await page.keyboard.type("!");
    await waitFor(() => read(file).includes("| Apple | 3!   |"), "Shift+Tab to the cell before");
    // The palette: Insert table at the end, then Format table after a messy edit.
    await combo(["Control"], "End");
    await page.keyboard.type("\n");
    await combo(["Control", "Shift"], "KeyP");
    await page.waitForSelector('.switcher-backdrop[data-kind="commands"]:not([hidden])');
    await page.type(".switcher-backdrop[data-kind]:not([hidden]) .switcher-input", "insert table");
    await waitFor(async () => (await page.$eval(".switcher-backdrop[data-kind]:not([hidden]) .switcher-row.cursor .switcher-title", (e) => e.textContent)).startsWith("Insert table"), "Insert table first");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Fruit");
    await waitFor(() => read(file).includes("after\n\n| Fruit | Column 2 | Column 3 |\n"), "inserted with Column 1 selected");
    await combo(["Control", "Shift"], "KeyP");
    await page.waitForSelector('.switcher-backdrop[data-kind="commands"]:not([hidden])');
    await page.type(".switcher-backdrop[data-kind]:not([hidden]) .switcher-input", "format table");
    await waitFor(async () => (await page.$eval(".switcher-backdrop[data-kind]:not([hidden]) .switcher-row.cursor .switcher-title", (e) => e.textContent)).startsWith("Format table"), "Format table first");
    await page.keyboard.press("Enter");
    await waitFor(() => read(file).includes("| Fruit | Column 2 | Column 3 |\n| ----- | -------- |"), "lined up again");
    await shot("15b-tables");
    await page.keyboard.press("Escape");
  });

  await step("wiki links are styled on the lines in view, not inside `code` or a fence", async () => {
    fs.writeFileSync(path.join(notesDir, "Home", "20261201-000000-link-styles.md"), "# Link styles\n\n[[Garden plans]] and `[[In code]]`\n\n```\n[[In fence]]\n```\n\n~~~\n[[In tildes]]\n~~~\n[[No such note]]\n" + "\nfiller\n".repeat(400) + "[[Far below]]\n");
    await waitFor(() => page.$('.note-item[data-path="Home/20261201-000000-link-styles.md"]'), "listed");
    await page.click('.note-item[data-path="Home/20261201-000000-link-styles.md"]');
    await waitFor(async () => (await activeTitle()) === "Link styles", "opened");
    const styled = () => page.$$eval(".pane.active .cm-wikilink", (els) => els.map((e) => `${e.dataset.target}${e.classList.contains("cm-wikilink-missing") ? " (missing)" : ""}`));
    await waitFor(async () => (await styled()).length === 2, "two links styled");
    assert.deepEqual(await styled(), ["Garden plans", "No such note (missing)"]);
    // The link 800 lines down is styled once it scrolls into view.
    await page.click(".pane.active .cm-content");
    await combo(["Control"], "End");
    await waitFor(async () => (await styled()).includes("Far below (missing)"), "styled after scrolling to it");
    await combo(["Control"], "Home");
  });

  await step("front matter is drawn as quiet metadata, not a heading; --- and setext headings below still work", async () => {
    const file = "Home/20261201-000001-front-matter.md";
    fs.writeFileSync(path.join(notesDir, file), "---\nconfluence: https://example.atlassian.net/wiki/spaces/X/pages/1\nproject-log: true\ntags: [a]\n---\n# Project log\n\nAbove the rule.\n\n---\n\nSetext heading\n---\n");
    await waitFor(() => page.$(`.note-item[data-path="${file}"]`), "listed");
    await page.click(`.note-item[data-path="${file}"]`);
    await waitFor(async () => (await activeTitle()) === "Project log", "opened");
    // Font size and family of the text on the line that starts with `start`.
    const look = (start) => page.$$eval(".pane.active .cm-line", (lines, start) => {
      const line = lines.find((l) => l.textContent.startsWith(start));
      if (!line) return null;
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      const text = walker.nextNode();
      const s = getComputedStyle(text ? text.parentElement : line);
      return { size: parseFloat(s.fontSize), family: s.fontFamily, body: parseFloat(getComputedStyle(line).fontSize) };
    }, start);
    await waitFor(async () => (await look("confluence:"))?.size < (await look("Above the rule."))?.size, "front matter drawn small");
    const key = await look("confluence:");
    const body = await look("Above the rule.");
    assert.ok(key.family !== body.family, `front matter in another font (${key.family})`);
    for (const l of ["project-log:", "tags:"]) assert.ok((await look(l)).size < body.size, `${l} small`);
    assert.ok((await look("Setext heading")).size > body.size, "the setext heading below is still a heading");
    assert.ok((await look("# Project log")).size > body.size, "the H1 after the front matter is a heading");
    assert.equal(await page.$$eval(".pane.active .cm-line", (ls) => ls.filter((l) => l.textContent === "---").length), 4, "all four --- lines shown");
    assert.equal(read(file).startsWith("---\nconfluence:"), true, "the file is untouched");
    await shot("15c-front-matter");
  });

  await step("Tab: four spaces at the cursor, a bullet line indents whole; Settings (top bar) changes both", async () => {
    await combo(["Control"], "KeyP");
    await page.type(".switcher-input", "Indent drill");
    await page.waitForSelector(".switcher-row.create");
    await page.keyboard.press("Enter");
    await waitFor(async () => (await activeTitle()) === "Indent drill", "created note");
    await page.keyboard.type("ab");
    await page.keyboard.press("Tab");
    await page.keyboard.type("cd\n. dot");
    await page.keyboard.press("Tab"); // the cursor is at the end: the bullet moves, not the cursor's spot
    await page.keyboard.type("!");
    const file = await waitFor(() => files().find((f) => f.endsWith("-indent-drill.md") && read(f).includes("ab    cd\n    . dot!")), "four spaces at the cursor; the bullet indented");
    await combo(["Shift"], "Tab");
    await waitFor(() => read(file).includes("ab    cd\n. dot!"), "Shift+Tab takes the indent off");
    // Settings is in the top bar, right of Appearance (it was in the status bar).
    assert.equal(await page.$('.statusbar [aria-label="Settings"]'), null);
    const [ax, sx] = await page.evaluate(() => [".topbar .appearance-btn", '.topbar [aria-label="Settings"]'].map((q) => document.querySelector(q).getBoundingClientRect().left));
    assert.ok(sx > ax, "Settings sits to the right of Appearance");
    await page.click('.topbar [aria-label="Settings"]');
    await page.waitForSelector(".tab-size");
    assert.equal(await page.$eval(".tab-size", (e) => e.value), "4");
    assert.equal(await page.$eval(".bullet-tab-toggle", (e) => e.checked), true);
    await page.select(".tab-size", "2");
    await page.click(".bullet-tab-toggle");
    await page.$eval(".tab-size", (e) => e.scrollIntoView({ block: "center" }));
    await shot("11b-settings-editor");
    await page.keyboard.press("Escape");
    await page.waitForSelector(".tab-size", { hidden: true });
    await page.keyboard.press("Tab"); // bullets off, two spaces: at the cursor
    await page.keyboard.type("?");
    await waitFor(() => read(file).includes("ab    cd\n. dot!  ?"), "two spaces at the cursor on a bullet line");
    await page.click('.topbar [aria-label="Settings"]');
    await page.waitForSelector(".tab-size");
    await page.select(".tab-size", "4");
    await page.click(".bullet-tab-toggle");
    await page.keyboard.press("Escape");
    await page.waitForSelector(".tab-size", { hidden: true });
    // A paragraph indented by one Tab stays a paragraph (not drawn as a code block).
    await page.keyboard.type("\n\n");
    await page.keyboard.press("Tab");
    await page.keyboard.type("plain");
    await waitFor(() => read(file).includes("?\n\n    plain"), "indented paragraph saved");
    const fonts = await page.$$eval(".pane.active .cm-line", (lines) =>
      ["ab    cd", "    plain"].map((text) => {
        const line = lines.find((l) => l.textContent === text);
        return getComputedStyle(line.lastElementChild ?? line).fontFamily;
      }),
    );
    assert.equal(fonts[1], fonts[0], "the indented paragraph keeps the note's font");
    // Selected lines: Tab indents them all.
    await combo(["Control"], "KeyA");
    await page.keyboard.press("Tab");
    await waitFor(() => read(file).includes("    ab    cd\n    . dot!  ?\n    \n        plain"), "Tab indents the selected lines");
    await combo(["Shift"], "Tab");
    await waitFor(() => read(file).includes("\nab    cd\n. dot!  ?\n\n    plain"), "Shift+Tab takes it off again");
    await page.keyboard.press("ArrowRight");
  });

  await step("history shows earlier versions and restores one (undoable)", async () => {
    await combo(["Control"], "KeyP");
    await page.type(".switcher-input", "Weekly review");
    await page.keyboard.press("Enter");
    await waitFor(async () => (await activeTitle()) === "Weekly review", "open note");
    await page.click('.pane.active [aria-label="History"]');
    await page.waitForSelector(".dialog-backdrop:not([hidden]) .history-row");
    const rows = await page.$$(".history-row");
    assert.ok(rows.length >= 2, `versions: ${rows.length}`);
    await page.$$eval(".history-row", (els) => els[els.length - 1].click());
    await page.waitForSelector(".diff .diff-del");
    await shot("16-history");
    await page.click(".dialog-backdrop:not([hidden]) .dialog-foot .btn-primary");
    await waitFor(async () => !(await activeText()).includes("after renaming"), "restored in editor");
    const file = files().find((f) => f.endsWith("weekly-review.md"));
    await waitFor(() => !read(file).includes("after renaming"), "restored on disk");
    await combo(["Control"], "KeyZ");
    await waitFor(async () => (await activeText()).includes("after renaming"), "undo brings it back");
  });

  await step("Trash dialog: preview, restore, delete forever", async () => {
    await combo(["Alt"], "KeyD");
    await sleep(300);
    const victim = files().find((f) => /-\d{4}-\d{2}-\d{2}\.md$/.test(f));
    await page.click(".pane.active .pane-delete");
    await waitFor(() => !files().includes(victim), "moved to Trash");
    await page.click('.sidebar [aria-label="Trash"]');
    await page.waitForSelector(".dialog-backdrop:not([hidden]) .trash-row");
    await page.click(".trash-row .trash-title");
    await waitFor(async () => (await page.$eval(".trash-preview:not([hidden])", (e) => e.textContent)).includes("buy milk"), "preview");
    await shot("17-trash");
    await page.click(".trash-row .trash-actions .btn");
    await waitFor(() => files().includes(victim), "restored");
    await page.waitForSelector(".pane.active .pane-delete:not([hidden])");
    await page.waitForSelector(".pane.active .cm-content");
    await page.click(".pane.active .pane-delete");
    await waitFor(() => !files().includes(victim), "moved again");
    await page.click('.sidebar [aria-label="Trash"]');
    await page.waitForSelector(".dialog-backdrop:not([hidden]) .trash-row");
    const forever = (await page.$$(".trash-row .trash-actions .btn"))[1];
    await forever.click();
    await forever.click();
    await waitFor(() => !fs.existsSync(path.join(notesDir, ".trash", victim)), "deleted forever");
    await page.keyboard.press("Escape");
  });

  await step("conflict copy: banner names it; 'Done' moves the copy to the Trash", async () => {
    const original = files().find((f) => f.endsWith("garden-plans.md"));
    const copy = original.replace(/\.md$/, " (conflict 2026-11-27 laptop).md");
    fs.writeFileSync(path.join(notesDir, copy), "# Garden plans\n\nThe laptop's version.\n");
    await page.waitForSelector(".banner:not([hidden]) .chip");
    assert.match(await page.$eval(".banner .chip", (e) => e.textContent), /Garden plans \(from laptop\)/);
    await page.click(".banner .chip");
    await page.waitForSelector(".pane .conflict-strip:not([hidden])");
    await shot("18-conflict-strip");
    await page.click(".conflict-strip .btn-primary");
    await waitFor(() => !files().includes(copy), "copy moved");
    assert.ok(fs.existsSync(path.join(notesDir, ".trash", copy)));
    await page.waitForSelector(".banner[hidden]");
    // The list too, before the next step counts its rows (a guess at why "Home list back" timed out once).
    await waitFor(() => page.$$eval(".note-list .note-item", (els) => !els.some((e) => /conflict/i.test(e.textContent))), "copy gone from the list");
  });

  await step("Home | Work switch: Work has its own notes and search", async () => {
    const homeCount = await page.$$eval(".note-list .note-item", (els) => els.length);
    assert.ok(homeCount > 0);
    await page.click('.mode-switch [data-mode="work"]');
    await waitFor(async () => (await page.$$(".note-list .note-item")).length === 0, "Work list empty");
    assert.equal(await page.$eval('.mode-switch [data-mode="work"]', (e) => e.getAttribute("aria-pressed")), "true");
    await combo(["Control"], "KeyP");
    await page.type(".switcher-input", "Standup");
    await page.waitForSelector(".switcher-row.create");
    await page.keyboard.press("Enter");
    await waitFor(async () => (await activeTitle()) === "Standup", "work note created");
    await page.keyboard.type("Garden of tasks");
    await waitFor(() => files().some((f) => /^Work\/\d{8}-\d{6}-standup\.md$/.test(f) && read(f).includes("Garden of tasks")), "saved in Work/");
    await waitFor(async () => (await page.$$(".note-list .note-item")).length === 1, "one Work note listed");
    // Search only finds Work notes ("Garden plans" is in Home).
    await page.type(".search-input", "garden");
    await waitFor(async () => {
      const titles = await page.$$eval(".note-list .note-item .note-title", (els) => els.map((e) => e.textContent));
      return titles.length === 1 && titles[0] === "Standup";
    }, "Work-only search");
    await shot("19-work-mode");
    await page.keyboard.press("Escape");
    // Alt+M switches back; the Work note isn't in Home's list.
    await page.click(".pane.active .cm-content");
    await combo(["Alt"], "KeyM");
    await waitFor(async () => (await page.$$eval(".note-list .note-item", (els) => els.length)) === homeCount, "Home list back");
    const homeTitles = await page.$$eval(".note-list .note-item .note-title", (els) => els.map((e) => e.textContent));
    assert.ok(!homeTitles.includes("Standup"));
  });

  // Real drag events, dispatched in the page (headless Chrome has no mouse-driven drag).
  const drag = (srcSel, dstSel) =>
    page.evaluate(
      (s, d) => {
        const src = document.querySelector(s);
        const dst = document.querySelector(d);
        const dt = new DataTransfer();
        const fire = (el, type) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
        fire(src, "dragstart");
        fire(dst, "dragenter");
        const accepted = !fire(dst, "dragover"); // preventDefault() = "you can drop here"
        fire(dst, "drop");
        fire(src, "dragend");
        return accepted;
      },
      srcSel,
      dstSel,
    );
  /** Pane titles in layout order (grid area a, b, c, d). */
  const paneOrder = () =>
    page.$$eval(".pane", (els) =>
      els
        .map((el) => [el.style.gridArea, el.querySelector(".pane-title").textContent])
        .sort((x, y) => (x[0] < y[0] ? -1 : 1))
        .map((x) => x[1]),
    );

  await step("drag a note from the sidebar onto a pane; drag panes by their title bars to swap them", async () => {
    await page.click('.layouts [aria-label="Two side by side"]');
    await waitFor(async () => (await page.$$(".pane")).length === 2, "two panes");
    // Show "Garden plans" on the left so we know what's where.
    await page.click('.pane[style*="grid-area: a"] .pane-title');
    const garden = await page.$eval('.note-item[data-path$="garden-plans.md"]', (e) => e.dataset.path);
    await page.click(`.note-item[data-path="${garden}"]`);
    const left = () => page.$eval('.pane[style*="grid-area: a"] .pane-title', (e) => e.textContent);
    await waitFor(async () => (await left()) === "Garden plans", "Garden plans on the left");
    const textBefore = await page.$eval('.pane[style*="grid-area: a"] .cm-content', (e) => e.innerText);

    // Drop "Weekly review" right onto the left pane's text: it opens there, nothing is pasted.
    const weekly = await page.$eval('.note-item[data-path$="weekly-review.md"]', (e) => e.dataset.path);
    assert.equal(await drag(`.note-item[data-path="${weekly}"]`, '.pane[style*="grid-area: a"] .cm-content'), true, "pane accepts the note");
    await waitFor(async () => (await left()) === "Weekly review", "dropped note opens in that pane");
    const garderText = await page.$eval('.pane[style*="grid-area: a"] .cm-content', (e) => e.innerText);
    assert.ok(!garderText.includes(weekly), "the path wasn't typed into the note");
    assert.notEqual(garderText, textBefore);

    // Put Garden plans in the right pane, then swap the panes by dragging the right title bar onto the left pane.
    assert.equal(await drag(`.note-item[data-path="${garden}"]`, '.pane[style*="grid-area: b"]'), true);
    await waitFor(async () => (await paneOrder()).join("|") === "Weekly review|Garden plans", "right pane shows Garden plans");
    await shot("25-before-swap");
    assert.equal(await drag('.pane[style*="grid-area: b"] .pane-head', '.pane[style*="grid-area: a"]'), true, "pane accepts a pane");
    await waitFor(async () => (await paneOrder()).join("|") === "Garden plans|Weekly review", "panes swapped");
    assert.equal(await page.$(".pane.drop-target"), null, "highlight cleared");
    // A pane can't be dropped on itself.
    assert.equal(await drag('.pane[style*="grid-area: a"] .pane-head', '.pane[style*="grid-area: a"]'), false);
    // Nothing was written into either note by the drops.
    for (const f of [garden, weekly]) assert.ok(!read(f).includes("Home/"), `${f} untouched`);
    await shot("26-after-swap");
    await page.click('.layouts [aria-label="One pane"]');
  });

  await step("drag a note onto the red trash square in a pane: it goes to the Trash (Undo brings it back)", async () => {
    const weekly = await page.$eval('.note-item[data-path$="weekly-review.md"]', (e) => e.dataset.path);
    const r = await page.evaluate((src) => {
      const s = document.querySelector(`.note-item[data-path="${src}"]`);
      const pane = document.querySelector(".pane .pane-body");
      const dt = new DataTransfer();
      const fire = (el, type, at = {}) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, ...at }));
      const pr = pane.getBoundingClientRect();
      const mid = { clientX: pr.left + pr.width / 2, clientY: pr.top + pr.height / 2 };
      fire(s, "dragstart");
      fire(pane, "dragover", mid);
      const zone = document.querySelector(".pane-trash-zone");
      const shown = !zone.hidden;
      const zr = zone.getBoundingClientRect();
      const onZone = { clientX: zr.left + zr.width / 2, clientY: zr.top + zr.height / 2 };
      // Crossing elements inside the pane: dragleave with no relatedTarget (as WebKitGTK and WebView2 send it),
      // then a dragover. The square must not flicker away (it used to hide on every such dragleave).
      fire(pane, "dragleave", mid);
      fire(zone, "dragover", onZone);
      const steady = !zone.hidden && zone.classList.contains("over") && !document.querySelector(".pane.drop-target");
      const accepted = !fire(zone, "dragover", onZone);
      // The browser refuses the drop (the "no" cursor) unless dropEffect is allowed by effectAllowed.
      const allowed = dt.effectAllowed === "all" || dt.effectAllowed.toLowerCase().includes(dt.dropEffect);
      fire(zone, "drop", onZone);
      fire(s, "dragend");
      return { shown, steady, accepted, allowed };
    }, weekly);
    assert.deepEqual(r, { shown: true, steady: true, accepted: true, allowed: true }, "trash square shows, stays steady, and accepts the drop");
    await waitFor(() => !fs.existsSync(path.join(notesDir, weekly)), "note moved out of the notes folder");
    assert.equal(await page.$(".pane-trash-zone:not([hidden])"), null, "trash square hidden after the drop");
    await shot("26b-dropped-in-trash");
    await page.$$eval(".toast-action", (els) => els[els.length - 1].click());
    await waitFor(() => fs.existsSync(path.join(notesDir, weekly)), "Undo restored the note");
  });

  await step("pin notes and drag them into your own order; the order file syncs", async () => {
    const rows = () => page.$$eval(".note-list > *", (els) => els.map((e) => (e.classList.contains("list-label") ? `[${e.firstChild.textContent}]` : e.querySelector(".note-title").firstChild.textContent)));
    const pathOf = (title) => page.$$eval(".note-item", (els, t) => els.find((e) => e.querySelector(".note-title").firstChild.textContent === t)?.dataset.path, title);
    const orderFile = () => (fs.existsSync(path.join(notesDir, "Home/.notes-order")) ? read("Home/.notes-order") : "");
    const shopping = await pathOf("Shopping list");
    await page.$eval(`.note-item[data-path="${shopping}"] .note-pin`, (e) => e.click());
    await waitFor(async () => (await rows()).slice(0, 2).join("|") === "[Pinned]|Shopping list", "pinned at the top");
    await waitFor(() => orderFile().includes(`[pinned]\n${shopping.slice(5)}\n`), "order file written");
    // Drag the last note above the first unpinned one.
    const before = (await rows()).filter((r) => !r.startsWith("[") && r !== "Shopping list");
    const last = before[before.length - 1];
    const lastPath = await pathOf(last);
    const firstPath = await pathOf(before[0]);
    await page.evaluate(
      (s, d) => {
        const src = document.querySelector(s);
        const dst = document.querySelector(d);
        const dt = new DataTransfer();
        const y = dst.getBoundingClientRect().top + 2; // top half: drop before it
        const fire = (el, type) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientY: y }));
        fire(src, "dragstart");
        fire(dst, "dragover");
        fire(dst, "drop");
        fire(src, "dragend");
      },
      `.note-item[data-path="${lastPath}"]`,
      `.note-item[data-path="${firstPath}"]`,
    );
    const expected = [last, ...before.slice(0, -1)];
    await waitFor(async () => (await rows()).filter((r) => !r.startsWith("[") && r !== "Shopping list").join("|") === expected.join("|"), "moved to the top");
    await waitFor(() => orderFile().includes(`[order]\n${lastPath.slice(5)}\n`), "order saved");
    assert.ok((await rows()).includes("[Notes]"), "label for the hand-ordered list");
    await shot("28-pinned-and-ordered");
    // Alt+P pins the open note; "Newest first" forgets the dragged order.
    await page.click(`.note-item[data-path="${lastPath}"]`);
    await waitFor(async () => (await activeTitle()) === last, "opened");
    await combo(["Alt"], "KeyP");
    await waitFor(async () => (await rows()).slice(0, 3).join("|") === `[Pinned]|Shopping list|${last}`, "Alt+P pinned it");
    await page.click(".list-sort");
    await waitFor(() => /\[order\]\n$/.test(orderFile()), "order cleared, pins kept");
    assert.match(orderFile(), /\[pinned\]\n.+\n.+\n\[order\]/);
    // Unpin both again so later steps see the plain list.
    for (const p of [shopping, lastPath]) await page.$eval(`.note-item[data-path="${p}"] .note-pin`, (e) => e.click());
    await waitFor(async () => !(await rows()).includes("[Pinned]"), "unpinned");
  });

  await step("Sublime keys: duplicate, add cursors, chords, auto-closed brackets; rebinding moves a command", async () => {
    await combo(["Control"], "KeyP");
    await page.type(".switcher-input", "Key practice");
    await page.waitForSelector(".switcher-row.create");
    await page.keyboard.press("Enter");
    await waitFor(async () => (await activeTitle()) === "Key practice", "created note");
    await page.keyboard.type("alpha\nbeta");
    await combo(["Control", "Shift"], "KeyD"); // duplicate line
    await waitFor(async () => (await activeText()).includes("beta\nbeta"), "line duplicated");
    await combo(["Control"], "End");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Home");
    await combo(["Control", "Alt"], "ArrowDown"); // a second cursor on the line below
    await combo(["Control", "Alt"], "ArrowDown");
    await page.keyboard.type("- ");
    await waitFor(async () => (await activeText()).includes("- alpha\n- beta\n- beta"), "typed with three cursors");
    await sleep(300); // let the [[link]] completion finish looking (Esc would close it first)
    await page.keyboard.press("Escape");
    await waitFor(() => page.$$eval(".pane.active .cm-cursor", (c) => c.length === 1), "Esc: back to one cursor", 3000);
    // Ctrl+K, Ctrl+U: upper-case the word under the cursor (a chord).
    await combo(["Control"], "KeyK");
    await waitFor(() => page.$eval(".key-hint", (e) => !e.hidden), "chord hint shown");
    await combo(["Control"], "KeyU");
    await waitFor(async () => (await activeText()).includes("- alpha\n- beta\n- BETA"), "chord ran on the remaining cursor's word");
    assert.equal(await page.$eval(".key-hint", (e) => e.hidden), true, "hint cleared");
    // Brackets close themselves.
    await combo(["Control"], "End");
    await page.keyboard.type("\nsee (");
    await waitFor(async () => (await activeText()).endsWith("see ()"), "bracket closed");
    // Rebinding in Settings → Keyboard shortcuts (Ctrl+K, Ctrl+S): move "duplicate" to Alt+J.
    await combo(["Control"], "KeyK");
    await combo(["Control"], "KeyS");
    await page.waitForSelector(".keys-dialog");
    await page.type(".keys-dialog input[type=search]", "duplicate");
    const row = '.key-row[data-command="editor.duplicate"]';
    await page.waitForSelector(row);
    await shot("27-keys-dialog");
    // Clicked in the page: earlier toasts can sit over these buttons.
    await page.$eval(`${row} .key-remove`, (e) => e.click());
    await page.$eval(`${row} .key-add`, (e) => e.click());
    await combo(["Alt"], "KeyJ");
    // One key, then a moment with no second key: recorded as a single-key shortcut.
    await waitFor(() => page.$eval(row, (e) => !e.querySelector(".recording") && e.textContent.includes("Alt+J") && !e.textContent.includes("Ctrl+Shift+D")), "recorded");
    await page.keyboard.press("Escape");
    await waitFor(async () => (await page.$(".keys-dialog")) && page.$eval(".keys-dialog", (e) => e.closest(".dialog-backdrop").hidden), "dialog closed");
    await page.click(".pane.active .cm-content");
    await combo(["Control"], "End");
    const before = await activeText();
    await combo(["Control", "Shift"], "KeyD");
    await sleep(200);
    assert.equal(await activeText(), before, "old key unbound");
    await combo(["Alt"], "KeyJ");
    await waitFor(async () => (await activeText()) !== before, "new key duplicates");
    const stored = await page.evaluate(() => localStorage.getItem("notes-app:keys:v1"));
    assert.match(stored, /"editor.duplicate":\["Alt-j"\]/);
    await page.evaluate(() => localStorage.removeItem("notes-app:keys:v1"));
    await shot("27-keys");
  });

  await step("split-view divider drags; calculator shows bases and inserts; Ctrl+F panel follows the theme", async () => {
    await page.click('.layouts [aria-label="Two side by side"]');
    await waitFor(async () => (await page.$$(".pane")).length === 2, "two panes");
    const div = await waitFor(async () => {
      const b = await page.$eval(".pane-split-col", (e) => (e.offsetParent ? e.getBoundingClientRect().toJSON() : null));
      return b && b.width > 0 ? b : null;
    }, "column divider placed");
    const leftBefore = await page.$eval('.pane[style*="grid-area: a"]', (e) => e.getBoundingClientRect().width);
    await page.mouse.move(div.x + div.width / 2, div.y + 40);
    await page.mouse.down();
    await page.mouse.move(div.x - 120, div.y + 40, { steps: 6 });
    await page.mouse.up();
    const leftAfter = await page.$eval('.pane[style*="grid-area: a"]', (e) => e.getBoundingClientRect().width);
    assert.ok(leftAfter < leftBefore - 80, `left pane narrower (${leftBefore} → ${leftAfter})`);
    await waitFor(async () => /"split":\{"col":0\.[0-4]/.test(await page.evaluate(() => localStorage.getItem("notes-app:workspace:v1") ?? "")), "divider position saved");
    await shot("28-split-resized");
    await page.click(".pane-split-col", { count: 2 });
    await waitFor(async () => Math.abs((await page.$eval('.pane[style*="grid-area: a"]', (e) => e.getBoundingClientRect().width)) - leftBefore) < 3, "double-click evens the panes");
    await page.click('.layouts [aria-label="One pane"]');

    // Calculator: hex in, every base out; Enter puts the decimal answer at the cursor.
    await page.click(".pane.active .cm-content");
    await combo(["Control"], "End");
    await page.keyboard.press("Enter");
    const before = await activeText();
    await page.click(".pane.active .pane-calc");
    await page.waitForSelector(".calc-pop:not([hidden]) .calc-input");
    await page.type(".calc-input", "0x10 + 1");
    await waitFor(async () => (await page.$eval(".calc-rows", (e) => e.innerText)).includes("0x11"), "hex row");
    const rows = await page.$eval(".calc-rows", (e) => e.innerText);
    assert.match(rows, /17/);
    assert.match(rows, /0b1\s?0001/);
    await shot("29-calculator");
    await page.keyboard.press("Enter");
    await waitFor(async () => (await activeText()).length > before.length && (await activeText()).includes("17"), "answer inserted");
    assert.ok(await page.$(".calc-pop[hidden]") || !(await page.$(".calc-pop")), "calculator closed");
    await combo(["Control"], "KeyZ");

    // Ctrl+F: the search panel uses the theme's colours, not CodeMirror's light defaults.
    await combo(["Control"], "KeyF");
    await page.waitForSelector(".pane.active .cm-search");
    const colours = await page.$eval(".pane.active .cm-search", (e) => {
      const field = e.querySelector(".cm-textfield");
      const probe = document.createElement("span");
      probe.style.cssText = "background: var(--bg); color: var(--ink)";
      e.append(probe);
      const want = { bg: getComputedStyle(probe).backgroundColor, ink: getComputedStyle(probe).color };
      probe.remove();
      return { field: getComputedStyle(field).backgroundColor, ink: getComputedStyle(field).color, want };
    });
    assert.equal(colours.field, colours.want.bg, "search field uses the theme's background");
    assert.equal(colours.ink, colours.want.ink, "and its text colour");
    await shot("30-find-panel");
    await page.keyboard.press("Escape");
  });

  // The setup refusal above is an expected 400. While Settings restarts the
  // notes runtime, reads get 409 ("not set up") for a moment; the UI retries.
  const unexpected = errors.filter(
    (e) => !/400 (POST|PUT) .*\/api\/(setup|settings)|status of 400|409 GET .*\/api\/notes?(\?|$)|status of 409/.test(e),
  );
  assert.deepEqual(unexpected, [], "browser console errors");
  console.log(`\nAll feature checks passed. Screenshots in ${SHOTS}`);
} catch (err) {
  console.log("FAILED");
  console.error(err);
  console.error("browser errors:", errors);
  console.error("server log:\n" + serverLog);
  if (page) await shot("failure-features").catch(() => undefined);
  process.exitCode = 1;
} finally {
  await browser.close();
  server.kill("SIGTERM");
  // Let it finish shutting down (final sync, last log line) before removing its folders.
  if (server.exitCode === null && server.signalCode === null) await new Promise((r) => server.once("exit", r));
  await sleep(300);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); // Windows: the browser may still hold files for a moment
}
