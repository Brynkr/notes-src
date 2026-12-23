// Everyday use, end to end: finding notes by typing and by keyboard, the note
// list's menu, going back and forth between notes, find in a note (its code comes
// late), the checkbox key, pasting links, closed tabs, a phone's top bar.
// In headless Chrome against a throwaway repo. Run: npm run test:ui

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";
import { launchOptions } from "./chrome.mjs";

const SHOTS = process.env.SHOTS ?? path.resolve("tests/ui/screenshots");
const PORT = 4790;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "notes-ui-day-"));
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

const LONG = "A very long title that goes on well past the edge of the list and then some more";
const repo = path.join(root, "notes");
const home = path.join(repo, "Home");
fs.mkdirSync(home, { recursive: true });
const notes = {
  "alpha.md": "# Alpha\n\nzebra crossing\nzebra again\n",
  "beta.md": "# Beta\n\nbread\nmilk\n",
  "gamma.md": "# Gamma\n\nA walrus sings.\n",
  "delta.md": "---\ntags: [ideas]\n---\n# Delta\n\nDelta wing.\n",
  "long.md": `# ${LONG}\n\nShort body.\n`,
};
let minute = 0;
for (const [name, text] of Object.entries(notes)) {
  const f = path.join(home, `20261201-0900${String(minute).padStart(2, "0")}-${name}`);
  fs.writeFileSync(f, text);
  fs.utimesSync(f, new Date(2026, 11, 1, 9, minute), new Date(2026, 11, 1, 9, minute++)); // alpha is the oldest, long the newest
}
git(repo, "init", "-q", "-b", "main");
git(repo, "add", "-A");
git(repo, "commit", "-qm", "seed");

fs.mkdirSync(SHOTS, { recursive: true });
const server = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "dist/server.js", "--repo", repo, "--port", String(PORT), "--no-sync"], { env, stdio: ["ignore", "pipe", "pipe"] });
let serverLog = "";
server.stdout.on("data", (d) => (serverLog += d));
server.stderr.on("data", (d) => (serverLog += d));
for (let i = 0; i < 200 && !serverLog.includes("open:"); i++) await sleep(100);

const browser = await puppeteer.launch(launchOptions());
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 800 });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && !m.text().startsWith("Failed to load resource") && errors.push(m.text()));
const step = async (name, fn) => {
  process.stdout.write(`- ${name} … `);
  await fn();
  console.log("ok");
};
const shot = (name) => page.screenshot({ path: path.join(SHOTS, `everyday-${name}.png`) });
const waitFor = async (fn, what, ms = 20_000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
};
const combo = async (mods, key) => {
  for (const m of mods) await page.keyboard.down(m);
  await page.keyboard.press(key);
  for (const m of [...mods].reverse()) await page.keyboard.up(m);
};
const title = () => page.$eval(".pane.active .pane-title", (e) => e.textContent).catch(() => "");
const text = () => page.$eval(".pane.active .cm-content", (e) => e.innerText).catch(() => "");
const lines = () => page.$$eval(".pane.active .cm-line", (els) => els.map((e) => e.textContent));
const showing = (t) => waitFor(async () => (await title()) === t, `“${t}” to show`);
const names = () => page.$$eval(".note-item .note-name", (els) => els.map((e) => e.textContent));
const focusOn = (sel) => page.evaluate((s) => document.activeElement?.matches(s) ?? false, sel);
const row = (t) => page.evaluateHandle((t) => [...document.querySelectorAll(".note-item")].find((r) => r.querySelector(".note-name").textContent === t), t);
const open = async (t) => {
  await waitFor(async () => (await names()).includes(t), `“${t}” in the list`);
  await (await row(t)).asElement().click();
  await showing(t);
};
/** Replace the search box's text. */
const search = async (q) => {
  await page.click(".search-input");
  await page.$eval(".search-input", (e) => e.select());
  if (q) await page.keyboard.type(q);
  else await page.keyboard.press("Backspace");
};
/** Put the cursor at the end of the open note's line n (1-based), by keyboard. */
const toLine = async (n) => {
  await page.click(".pane.active .cm-content");
  await combo(["Control"], "Home");
  for (let i = 1; i < n; i++) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
};

try {
  await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
  await waitFor(async () => (await names()).length === 5, "the list");
  await page.waitForSelector(".pane .cm-content");

  await step("Enter right after typing a search opens what was typed, not what the list showed before", async () => {
    await search("walrus");
    await page.keyboard.press("Enter");
    await showing("Gamma");
  });

  await step("a search says how many it found; a match in a title is marked there", async () => {
    await search("delta");
    await waitFor(async () => (await names()).join() === "Delta", "the result");
    assert.equal(await page.$eval(".note-count", (e) => e.textContent), "1 found");
    assert.deepEqual(await page.$$eval(".note-item .note-name mark", (m) => m.map((e) => e.textContent.toLowerCase())), ["delta"]);
    await search("");
    await waitFor(async () => (await names()).length === 5, "the whole list again");
    assert.equal(await page.$eval(".note-count", (e) => e.textContent), "5");
  });

  await step("a search that finds nothing offers a note with that name", async () => {
    await search("Holiday plans");
    const btn = await page.waitForSelector(".list-empty .btn");
    assert.match(await btn.evaluate((e) => e.textContent), /New note “Holiday plans”/);
    await shot("no-match");
    await btn.click();
    await showing("Holiday plans");
    assert.match(await text(), /^# Holiday plans/);
    if (await page.$eval(".search-input", (e) => e.value)) await search("");
    await waitFor(async () => (await names()).length === 6, "the new note in the list");
  });

  await step("arrow keys walk the note list; it is one Tab stop; Up from the first goes to the search box", async () => {
    await page.focus('.note-item[tabindex="0"]');
    await page.keyboard.press("Home");
    const at = () => page.evaluate(() => [...document.querySelectorAll(".note-item")].indexOf(document.activeElement));
    const first = await at();
    await page.keyboard.press("ArrowDown");
    assert.equal(await at(), first + 1);
    assert.equal(await page.$$eval('.note-item[tabindex="0"]', (e) => e.length), 1);
    await page.keyboard.press("End");
    assert.equal(await at(), 5);
    await page.keyboard.press("Home");
    assert.equal(await at(), 0);
    await page.keyboard.press("ArrowUp");
    assert.ok(await focusOn(".search-input"));
  });

  await step("a long title is cut with an ellipsis inside its row, beside the pin", async () => {
    const r = (await row(LONG)).asElement();
    await r.hover();
    const box = await r.evaluate((el) => {
      const [n, i] = [el.querySelector(".note-name"), el.getBoundingClientRect()];
      const pin = el.querySelector(".pin-btn, .note-pin, [aria-label*='in']")?.getBoundingClientRect();
      return { cut: n.scrollWidth > n.clientWidth, right: n.getBoundingClientRect().right, row: i.right, pin: pin?.right ?? null, pinLeft: pin?.left ?? null };
    });
    assert.ok(box.cut && box.right <= box.row, JSON.stringify(box));
    assert.ok(box.pin === null || (box.pin <= box.row && box.right <= box.pinLeft + 1), `the pin isn't covered: ${JSON.stringify(box)}`);
    await shot("list");
  });

  const menu = async (t, item) => {
    await (await row(t)).asElement().click({ button: "right" });
    await page.waitForSelector(".context-menu");
    if (!item) return;
    const b = await page.evaluateHandle((i) => [...document.querySelectorAll(".context-menu button")].find((b) => b.textContent === i), item);
    assert.ok(b.asElement(), `the menu has “${item}”`);
    await b.asElement().click();
  };
  await step("the note menu: open to the side, pin, copy link, duplicate, Trash", async () => {
    await menu("Alpha");
    const items = await page.$$eval(".context-menu button", (b) => b.map((e) => e.textContent));
    assert.deepEqual(items.slice(0, 4), ["Open to the side", "Pin to the top", "Copy link", "Duplicate"]);
    assert.equal(items.at(-1), "Move to Trash");
    await shot("note-menu");
    await page.keyboard.press("Escape");
    await menu("Alpha", "Pin to the top");
    await waitFor(async () => (await names())[0] === "Alpha", "Alpha at the top");
    await menu("Alpha", "Unpin");
    await waitFor(async () => (await names())[0] !== "Alpha", "Alpha back in its place");
    await menu("Delta", "Duplicate");
    await showing("Delta (copy)");
    assert.match(await text(), /tags: \[ideas\][\s\S]*# Delta \(copy\)[\s\S]*Delta wing\./);
    await waitFor(async () => (await names()).includes("Delta (copy)"), "the copy in the list");
    await menu("Delta (copy)", "Move to Trash");
    await waitFor(async () => !(await names()).includes("Delta (copy)"), "the copy gone");
    assert.ok((await names()).includes("Delta"));
  });

  await step("a message stays while the pointer is on it", async () => {
    await page.waitForSelector(".toast");
    await page.hover(".toast");
    await sleep(9000);
    assert.ok(await page.$(".toast"), "still there");
    await page.mouse.move(700, 500);
    await waitFor(async () => !(await page.$(".toast")), "gone once the pointer has left", 8000);
  });

  await step("Go to note: the ones seen lately first; the shortcut and Enter go back and forth", async () => {
    await open("Alpha");
    await open("Gamma");
    await open("Beta");
    const go = async () => {
      await page.click(".pane.active .cm-content");
      await combo(["Control"], "KeyP");
      await page.waitForSelector(".switcher-backdrop:not([hidden]) .switcher-list > *");
    };
    await go();
    const rows = await page.$$eval(".switcher-title", (e) => e.map((x) => x.textContent));
    assert.deepEqual(rows.slice(0, 2), ["Gamma", "Alpha"]);
    await shot("switcher");
    await page.keyboard.press("Enter");
    await showing("Gamma");
    await go();
    await page.keyboard.press("Enter");
    await showing("Beta");
  });

  await step("the checkbox key: a task, ticked, unticked; several lines together; not in a heading", async () => {
    await toLine(3);
    await combo(["Alt"], "KeyX");
    await waitFor(async () => (await lines())[2].includes("bread") && (await page.$$(".pane.active .cm-line input[type=checkbox], .pane.active .cm-task, .pane.active .task-box")).length > 0, "a checkbox");
    await page.keyboard.type("!");
    const saved = () => fs.readFileSync(path.join(home, "20261201-090001-beta.md"), "utf8");
    await waitFor(() => saved().includes("- [ ] bread!\nmilk"), "a task, the cursor still at the line's end");
    await combo(["Alt"], "KeyX");
    await waitFor(() => saved().includes("- [x] bread!"), "ticked");
    await combo(["Control"], "KeyA");
    await combo(["Alt"], "KeyX");
    await waitFor(() => saved() === "# Beta\n\n- [x] bread!\n- [ ] milk\n", "the other line too; the heading left alone");
    await combo(["Control"], "KeyZ");
    await waitFor(() => saved() === "# Beta\n\n- [x] bread!\nmilk\n", "one undo");
    await shot("tasks");
  });

  const paste = (t) =>
    page.evaluate((t) => {
      const data = new DataTransfer();
      data.setData("text/plain", t);
      document.querySelector(".pane.active .cm-content").dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    }, t);
  await step("a web address pasted over a word links it; over nothing it is just pasted", async () => {
    await toLine(4);
    await combo(["Shift"], "Home");
    await paste("https://example.test/milk");
    const saved = () => fs.readFileSync(path.join(home, "20261201-090001-beta.md"), "utf8");
    await waitFor(() => saved().includes("\n[milk](https://example.test/milk)\n"), "a link");
    await page.keyboard.press("End");
    await page.keyboard.type(" ");
    await paste("https://example.test/more");
    await waitFor(() => saved().includes("(https://example.test/milk) https://example.test/more"), "the plain address");
  });

  await step("find in a note works on the first press, though its code comes late", async () => {
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(".pane .cm-content");
    await open("Alpha");
    await page.click(".pane.active .cm-content");
    await combo(["Control"], "KeyF");
    await page.waitForSelector(".cm-search input[name=search]");
    await waitFor(() => focusOn(".cm-search input[name=search]"), "the find box has the cursor");
    await page.keyboard.type("zebra");
    await waitFor(async () => (await page.$$(".cm-searchMatch")).length === 2, "both matches marked");
    const top = (sel) => page.$eval(`.cm-search ${sel}`, (e) => Math.round(e.getBoundingClientRect().top));
    const [find, next, field, all] = [await top("input[name=search]"), await top("button[name=next]"), await top("input[name=replace]"), await top("button[name=replaceAll]")];
    assert.ok(Math.abs(next - find) < 8 && field > find + 15 && Math.abs(all - field) < 8, `find on one line, replace on the next: ${[find, next, field, all]}`);
    await shot("find");
    await page.keyboard.press("Escape");
    await toLine(3);
    await combo(["Control"], "ArrowLeft");
    await combo(["Control"], "ArrowLeft");
    await combo(["Control"], "KeyD");
    await waitFor(async () => (await page.$$(".cm-selectionMatch")).length > 0, "the word's other copy is marked");
    await combo(["Control"], "KeyD");
    await page.keyboard.type("lion");
    await waitFor(async () => (await lines()).slice(2, 4).join("|") === "lion crossing|lion again", "both copies changed at once");
    await combo(["Control"], "KeyZ");
  });

  await step("IDE mode: a closed tab comes back where it was", async () => {
    await page.click(".ide-btn");
    await page.waitForFunction(() => document.querySelector(".pane-tab"));
    const tabs = () => page.$$eval(".pane.active .pane-tab", (e) => e.map((x) => x.textContent.trim()));
    const go = async (q) => {
      await combo(["Control"], "KeyP");
      await page.waitForSelector(".switcher-backdrop:not([hidden]) .switcher-input");
      await page.keyboard.type(q);
      await waitFor(() => page.$eval(".switcher-list", (l, q) => l.textContent.includes(q), q), `${q} listed`);
      await page.keyboard.press("Enter");
      await waitFor(async () => (await tabs()).some((t) => t.toLowerCase().includes(q)), `${q}'s tab`);
    };
    await go("gamma");
    await go("beta");
    const before = await tabs();
    assert.ok(before.length >= 2, before.join());
    await page.click(".pane.active .cm-content");
    await combo(["Control"], "F4");
    await waitFor(async () => (await tabs()).length === before.length - 1, "the tab closed");
    await combo(["Control", "Shift"], "KeyT");
    await waitFor(async () => (await tabs()).length === before.length && (await text()).includes("Beta"), "the tab back, showing");
    await page.click(".ide-btn");
  });

  await step("a phone's top bar keeps Settings in view with the viewers' buttons there", async () => {
    for (const width of [390, 360]) {
      await page.setViewport({ width, height: 780, hasTouch: true, isMobile: true });
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector(".pane .cm-content");
      await page.waitForSelector(".images-btn:not([hidden])");
      const box = await page.evaluate(() => {
        const bar = document.querySelector(".topbar");
        const shown = [...bar.querySelectorAll("button")].map((b) => ({ n: b.getAttribute("aria-label") ?? b.title, r: b.getBoundingClientRect() })).filter((b) => b.r.width > 0);
        return { settings: shown.some((b) => /settings/i.test(b.n)), out: shown.filter((b) => b.r.right > innerWidth + 0.5 || b.r.left < 0).map((b) => b.n), wide: document.documentElement.scrollWidth - innerWidth };
      });
      assert.deepEqual(box, { settings: true, out: [], wide: 0 }, `${width} px wide`);
      await shot(`phone-${width}`);
    }
  });

  assert.deepEqual(errors, [], "page errors");
  console.log("\nAll everyday checks passed.");
} catch (err) {
  console.log("FAILED");
  console.error(err);
  console.error(errors.join("\n"));
  await shot("failure").catch(() => undefined);
  process.exitCode = 1;
} finally {
  await browser.close();
  server.kill();
  await new Promise((r) => (server.exitCode !== null ? r() : server.once("exit", r)));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); // Windows: the browser may still hold files for a moment
}
