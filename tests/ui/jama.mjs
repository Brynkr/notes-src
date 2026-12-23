// The Jama reader (an add-on for Work mode), in a headless browser against a
// fake Jama. First with the server as it runs for real: off by default and
// none of it loaded; switched on, Ctrl+click on an ID opens the item in a
// panel beside the note; its text, fields, pictures, path, links and children;
// following them, back and forward, the keyboard and the mouse's back button;
// find; paging; insert into the note (an ID, or the item's wording as a quote);
// the projects and the way down from them, and the tree of them beside the item;
// the hover card's "Read here"; Alt+J, the
// button and Esc; width, small windows and a phone; Home mode; performance
// mode; fetching ahead; Settings; not set up; switched off again. Then with a
// server whose kept copies always count as old: an old copy shown and then
// replaced, Jama failing in each way the panel has words for, an item deleted
// in Jama, an answer that arrives too late. Also how quickly things draw.
// Run: npm run test:ui  (or: node scripts/build.mjs && node tests/ui/jama.mjs;
// on a PC without Chrome, FIREFOX=<the firefox program> in front).

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";
import { launchOptions } from "./chrome.mjs";
import { CLIENT_ID, CLIENT_SECRET, startFakeJama } from "../fakejama.mjs";

const SHOTS = process.env.SHOTS ?? path.resolve("tests/ui/screenshots");
const PORT = 4791;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "notes-jama-ui-"));
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  NOTES_APP_CONFIG_DIR: path.join(root, "c"),
  NOTES_APP_DATA_DIR: path.join(root, "d"),
  // Secrets in memory, not this PC's credential store.
  NOTES_APP_SECRETS: "memory",
};
fs.writeFileSync(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = T\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n");
const fake = await startFakeJama();
const repo = path.join(root, "notes");
const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
};
fs.mkdirSync(repo);
execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env });
put("Work/20261201-090000-trace.md", "# Trace\n\nTrace PROJ-REQ-123 and GID-4567 here.\n\nSee PROJ-TC-7 too.\n");
put("Home/20261201-080000-shopping.md", "# Shopping\n\nNothing to do with PROJ-REQ-123.\n");
fs.mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BASE = `http://localhost:${PORT}`;

let server = null;
/** Start Notes (again): `extra` adds to its environment. Its Jama secret is in memory, so it's given each time. */
const startServer = async (extra = {}) => {
  if (server) {
    const gone = new Promise((r) => server.once("exit", r));
    server.kill();
    await gone;
  }
  let log = "";
  server = spawn(process.execPath, ["dist/server.js", "--repo", repo, "--port", String(PORT), "--no-sync"], { env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout.on("data", (d) => (log += d));
  server.stderr.on("data", (d) => (log += d));
  for (let i = 0; i < 200 && !log.includes("open:"); i++) await sleep(100);
  await settings({ jamaUrl: fake.url, jamaClientId: CLIENT_ID, jamaClientSecret: CLIENT_SECRET });
};
const settings = async (body) => {
  const r = await fetch(`${BASE}/api/settings`, { method: "PUT", headers: { "Content-Type": "application/json", "X-Notes-App": "1" }, body: JSON.stringify(body) });
  assert.equal(r.status, 200, await r.clone().text());
  return r.json();
};
await startServer();

const browser = await puppeteer.launch(launchOptions());
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 800 });
const errors = [];
/** Every request the page made, and every answer it has had, by path. */
const requests = [];
const answers = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && !m.text().startsWith("Failed to load resource") && errors.push(m.text()));
page.on("request", (r) => requests.push(new URL(r.url()).pathname));
page.on("response", (r) => answers.push(new URL(r.url()).pathname));
/** Requests for items, lists or searches (not pictures: a browser may count one drawn again from its own memory). */
const reads = (from = 0) => requests.slice(from).filter((p) => p === "/api/jama/view" || p === "/api/jama/list" || p === "/api/jama/search");
const step = async (name, fn) => {
  process.stdout.write(`- ${name} … `);
  await fn();
  console.log("ok");
};
const shot = (name) => page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
const waitFor = async (fn, what, ms = 15_000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${typeof what === "function" ? await what() : what}`);
    await sleep(50);
  }
};
const text = (sel) => page.$eval(sel, (e) => e.innerText.trim()).catch(() => null);
const texts = (sel) => page.$$eval(sel, (els) => els.map((e) => e.innerText.replace(/\s+/g, " ").trim()));
/** A thing's own words, however the browser lays its parts out. */
const words = (sel) => page.$eval(sel, (e) => e.textContent.replace(/\s+/g, " ").trim()).catch(() => null);
const named = (name) => waitFor(async () => (await text(".jr-head .jr-name")) === name, async () => `the reader to show “${name}” (it shows “${await text(".jr-head .jr-name")}”)`);
/** The rows of a list, each as "key | suspect | kind | name" (the parts it has). */
const rows = (sel) =>
  page.$$eval(`${sel} .jr-row`, (els) => els.map((e) => [".jr-row-key", ".jr-suspect", ".jr-row-kind", ".jr-row-name"].map((s) => e.querySelector(s)?.textContent).filter(Boolean).join(" | ")));
const rowsAre = (sel, want) => waitFor(async () => JSON.stringify(await rows(sel)) === JSON.stringify(want), async () => `${sel} to be ${JSON.stringify(want)} (it is ${JSON.stringify(await rows(sel))})`);
const crumbs = () => page.$$eval(".jr-path .jr-crumb", (els) => els.map((e) => e.textContent));
const panelShown = () => page.$eval(".jama-reader", (e) => !e.hidden).catch(() => false);
const inNote = () => page.evaluate(() => document.activeElement?.closest(".cm-editor") !== null);
const noteTitle = () => page.$eval(".pane.active .pane-title", (e) => e.textContent);
const width = (sel) => page.$eval(sel, (e) => Math.round(e.getBoundingClientRect().width));
const busy = () => page.$eval(".jama-reader", (e) => e.classList.contains("jr-busy"));
const settled = () => waitFor(async () => !(await busy()), "the reader to finish reading");
/** Ctrl+click (Shift too if asked) on a Jama ID in the note: the editor listens for the mouse going down. */
const ctrlClick = (index = 0, shiftKey = false) =>
  page.evaluate(
    (i, shift) => document.querySelectorAll(".pane.active .cm-jama")[i].dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, ctrlKey: true, shiftKey: shift })),
    index,
    shiftKey,
  );
/** What window.open was asked for while `run` ran. */
const opened = async (run) => {
  await page.evaluate(() => {
    window.__opened = [];
    window.__realOpen ??= window.open;
    window.open = (u) => (window.__opened.push(String(u)), null);
  });
  await run();
  await sleep(60);
  return page.evaluate(() => {
    window.open = window.__realOpen;
    return window.__opened;
  });
};
const find = async (what) => {
  await page.click(".jr-find");
  await page.$eval(".jr-find", (e) => (e.value = ""));
  await page.type(".jr-find", what);
  await page.keyboard.press("Enter");
};
const chord = async (modifier, key) => {
  await page.keyboard.down(modifier);
  await page.keyboard.press(key);
  await page.keyboard.up(modifier);
};
const pref = (name) => page.evaluate((n) => JSON.parse(localStorage.getItem("notes-app:appearance:v1") ?? "{}")[n], name);
const appearanceSwitch = async (cls) => {
  if (!(await page.$(".appearance-panel:not([hidden])"))) await page.click(".appearance-btn");
  await page.waitForSelector(`.appearance-panel:not([hidden]) .${cls}`);
  await page.$eval(`.${cls}`, (e) => e.scrollIntoView({ block: "center" }));
  await page.click(`.${cls}`);
  await page.click(".appearance-btn");
  await page.waitForSelector(".appearance-panel[hidden]");
};
/** The page again, in Work mode with the Work note (three Jama IDs, more once some are inserted) open. */
const reload = async () => {
  await page.evaluate(() => localStorage.setItem("notes-app:mode:v1", "work"));
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".sidebar .note-item");
  await page.click(".sidebar .note-item");
  await waitFor(() => page.$$eval(".pane.active .cm-jama", (els) => els.length >= 3), "the Work note with its Jama IDs");
};
const loadedReader = () => requests.some((p) => /\/chunks\/jamareader-/.test(p));
const loadedTree = (from = 0) => requests.slice(from).some((p) => /\/chunks\/jamatree-/.test(p));
/** The tree's rows as they show: indented by level, "▾" or "▸" before one that opens, "*" after the marked one. */
const tree = () =>
  page.$$eval(".jr-tree .jt-row", (els) =>
    els.map((e) => {
      const open = e.getAttribute("aria-expanded");
      return `${"  ".repeat(Number(e.getAttribute("aria-level")) - 1)}${open === "true" ? "▾ " : open === "false" ? "▸ " : ""}${e.querySelector(".jt-name").textContent}${e.classList.contains("jt-selected") ? " *" : ""}`;
    }),
  );
const treeIs = (want) => waitFor(async () => JSON.stringify(await tree()) === JSON.stringify(want), async () => `the tree to be ${JSON.stringify(want)} (it is ${JSON.stringify(await tree())})`);
/** A row of the tree, by the name on it (or a part of the row). */
const treeRow = async (name, part = "") => {
  const el = await page.evaluateHandle((n, p) => {
    const row = [...document.querySelectorAll(".jr-tree .jt-row")].find((e) => e.querySelector(".jt-name").textContent === n);
    return row && p ? row.querySelector(p) : row;
  }, name, part);
  assert.ok(el.asElement(), `a row of the tree named “${name}”`);
  return el.asElement();
};
/** Where the tree and the item are in the panel: each one's left, top, width and height. */
const treeBox = () => page.evaluate(() => [".jr-tree", ".jr-body"].map((s) => document.querySelector(s).getBoundingClientRect()).map((r) => [r.left, r.top, r.width, r.height].map(Math.round)));

let failed = false;
try {
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".pane .cm-content");
  await reload();

  await step("off by default: none of it is fetched or drawn, and Ctrl+click goes to Jama's site", async () => {
    assert.equal(await pref("jamaReader"), undefined);
    await sleep(3600); // past the point where a switched-on add-on would have been fetched
    assert.equal(loadedReader(), false, "no reader code");
    assert.equal(requests.includes("/jamareader.css"), false, "no reader stylesheet");
    assert.deepEqual(reads(), []);
    assert.equal(await page.$(".jama-reader"), null);
    assert.equal(await page.$(".jama-btn"), null);
    const urls = await opened(() => ctrlClick(0));
    assert.deepEqual(urls, [`${fake.url}/perspective.req#/search?term=PROJ-REQ-123`]);
  });

  await step("switched on in Appearance: its code arrives, a button joins the status bar, nothing opens by itself", async () => {
    await appearanceSwitch("ap-jama-reader");
    assert.equal(await pref("jamaReader"), true);
    await waitFor(loadedReader, "the reader's code");
    await page.waitForSelector(".statusbar .jama-btn:not([hidden])");
    assert.ok(requests.includes("/jamareader.css"));
    assert.equal(await panelShown(), false);
    assert.equal(await page.$eval(".app", (e) => e.classList.contains("jama-open")), false);
    assert.deepEqual(reads(), [], "nothing read from Jama until something is opened");
  });

  await step("Ctrl+click an ID: the item opens beside the note, which keeps the keyboard", async () => {
    const before = await width(".pane-grid");
    await page.click(".pane.active .cm-content");
    assert.deepEqual(await opened(() => ctrlClick(0)), [], "not in the browser any more");
    await named("Brake light turns on within 100 ms");
    assert.equal(await panelShown(), true);
    assert.equal(await text(".jr-head .jr-kicker"), "Requirement · PROJ-REQ-123 · GID-4567");
    assert.equal(await text(".jr-status"), "Approved");
    assert.match(await text(".jr-when"), /^Changed (30 Nov 2026|Nov 30, 2026) by Bo Li$/);
    assert.match(await page.$eval(".jr-when", (e) => e.title), /^Created (1 Oct 2026|Oct 1, 2026) by Ana Ng$/);
    await waitFor(async () => (await crumbs()).join(" › ") === "Brakes › System requirements › Lighting", async () => `the path (${await crumbs()})`);
    // Beside the note, not over it.
    const rect = (sel) => page.$eval(sel, (e) => (({ left, right, width }) => ({ left, right, width }))(e.getBoundingClientRect()));
    const grid = await rect(".pane-grid");
    const panel = await rect(".jama-reader");
    assert.equal(Math.round(panel.width), 440);
    assert.equal(Math.round(panel.right), 1280);
    assert.ok(grid.right <= panel.left + 1 && grid.width < before - 400, `panes ${grid.width} wide, were ${before}`);
    assert.equal(await page.$eval(".app", (e) => e.classList.contains("jama-over")), false);
    assert.equal(await page.$eval(".statusbar .jama-btn", (e) => e.getAttribute("aria-pressed")), "true");
    assert.equal(await inNote(), true, "still typing in the note");
  });

  await step("the item's text, fields and pictures, drawn from a tree (nothing from Jama runs)", async () => {
    assert.equal(await text(".jr-text > .jr-rich"), "The brake light shall turn on within 100\u00a0ms of the pedal.\nSecond & last paragraph.");
    assert.equal(await page.$eval(".jr-text > .jr-rich strong", (e) => e.textContent), "shall");
    const fields = await page.$$eval(".jr-fields dt", (els) => els.map((e) => [e.textContent, e.nextElementSibling.textContent]));
    assert.deepEqual(fields.slice(0, 3), [["Priority", "High"], ["Verification method", "Test, Inspection"], ["Owner", "Ana Ng"]]);
    assert.match(Object.fromEntries(fields).Due, /^(24 Dec 2026|Dec 24, 2026)$/);
    assert.equal(Object.fromEntries(fields)["Safety related"], "Yes");
    assert.equal(await page.$eval(".jr-fields a", (e) => [e.href, e.target, e.rel].join(" ")), "https://example.com/spec.pdf _blank noopener noreferrer");
    assert.deepEqual(await page.$$eval(".jr-field .jr-h", (els) => els.map((e) => e.textContent)), ["Rationale"]);
    assert.deepEqual(await page.$$eval(".jr-field table th", (els) => els.map((e) => e.textContent)), ["Case", "Limit"]);
    // The picture: fetched by the page itself (with the app's header) and shown from memory.
    await waitFor(() => page.$eval(".jr-field img.jr-img", (e) => e.complete && e.naturalWidth === 1).catch(() => false), "the picture from Jama");
    assert.equal(await page.$eval(".jr-field img.jr-img", (e) => [e.src.split(":")[0], e.alt].join(" ")), "blob Timing diagram");
    assert.ok(requests.includes("/api/jama/file"));
    assert.equal(await page.evaluate(() => fetch("/api/jama/file?u=x").then((r) => r.status)), 403, "an <img> (no header) couldn't have fetched it");
    assert.equal(await page.$eval(".jr-field a[href^='https://example.com/std']", (e) => e.target), "_blank");
    assert.equal(await page.$(".jr-body script"), null);
    assert.equal(await page.$(".jr-body [onclick]"), null);
    assert.equal(await page.$(".jr-body a[href^='javascript']"), null);
    assert.equal(await page.evaluate(() => window.__pwned), undefined, "Jama's markup never ran");
    assert.equal(await text(".jr-foot"), "Read from Jama just now");
    assert.equal(await page.$eval(".jr-unchecked", (e) => e.hidden), true);
  });

  await step("what it traces to, and its children, each with its kind; a suspect link says so", async () => {
    await rowsAre(".jr-list-upstream", ["PROJ-SYS-12 | Derived from · Requirement | Stop lamps show braking"]);
    await rowsAre(".jr-list-downstream", ["PROJ-TC-7 | suspect | Verified by · Test Case | Measure the brake light delay"]);
    await rowsAre(".jr-list-children", ["PROJ-REQ-125 | Requirement | Lamp failure is reported"]);
    assert.deepEqual(await Promise.all([".jr-list-upstream .jr-h", ".jr-list-downstream .jr-h", ".jr-list-children .jr-h"].map(words)), ["Upstream 1", "Downstream 1", "Children 1"]);
    await settled();
    await shot("60-jama-reader");
  });

  await step("a linked item opens in the same panel: its heading at once, the rest as it arrives; back and forward", async () => {
    fake.delay = 250;
    const immediately = await page.evaluate(() => {
      document.querySelector(".jr-list-upstream .jr-row").click();
      return [document.querySelector(".jr-head .jr-name").textContent, document.querySelector(".jr-head .jr-kicker").textContent, document.querySelector(".jr-text").textContent];
    });
    assert.deepEqual(immediately, ["Stop lamps show braking", "Requirement · PROJ-SYS-12 · GID-200", "Reading it from Jama…"], "the row's own words head the panel before Jama answers");
    await waitFor(busy, "the busy line");
    await waitFor(async () => (await text(".jr-text > .jr-rich")) === "Stop lamps shall show braking to following traffic.\nRefined by the brake light requirement.", "its text");
    fake.delay = 0;
    await settled();
    await rowsAre(".jr-list-downstream", ["PROJ-REQ-123 | Derived from · Requirement | Brake light turns on within 100 ms"]);
    await waitFor(async () => (await text(".jr-list-upstream .jr-rows")) === "Nothing upstream.", "nothing upstream, said");
    assert.equal(await page.$eval(".jr-list-children", (e) => e.hidden), true, "no heading for children it doesn't have");
    assert.equal(await page.$eval(".jr-back", (e) => e.disabled), false);
    assert.equal(await page.$eval(".jr-forward", (e) => e.disabled), true);
    await page.click(".jr-back");
    await named("Brake light turns on within 100 ms");
    assert.equal(await page.$eval(".jr-forward", (e) => e.disabled), false);
    await page.click(".jr-forward");
    await named("Stop lamps show braking");
  });

  await step("an item already read draws from memory: no request, and in a few milliseconds", async () => {
    await settled();
    const asked = fake.stats.rest;
    const from = requests.length;
    const took = await page.evaluate(() => {
      const t0 = performance.now();
      document.querySelector(".jr-back").click();
      const drawn = document.querySelector(".jr-head .jr-name").textContent === "Brake light turns on within 100 ms" && document.querySelectorAll(".jr-list-downstream .jr-row").length === 1 && document.querySelector(".jr-fields dt") !== null;
      return { ms: performance.now() - t0, drawn };
    });
    assert.equal(took.drawn, true, "all of it, in the same turn as the click");
    assert.ok(took.ms < 50, `drawn in ${took.ms.toFixed(1)} ms`);
    await sleep(200);
    assert.equal(fake.stats.rest, asked, "Jama wasn't asked");
    assert.deepEqual(reads(from), [], "nor was Notes");
    console.log(`    (a kept item drew in ${took.ms.toFixed(1)} ms)`);
  });

  await step("IDs and item addresses inside the text open here too; Ctrl+click as well; Shift+click leaves for Jama", async () => {
    assert.equal(await page.$eval(".jr-field a.jr-id", (e) => e.textContent), "PROJ-SYS-12");
    await page.click(".jr-field a.jr-id");
    await named("Stop lamps show braking");
    // A link in Jama's own text to another item, by its address.
    assert.equal(await page.$eval(".jr-text > .jr-rich a[data-jama-ref]", (e) => [e.textContent, e.dataset.jamaRef].join(" ")), "the brake light requirement 101");
    await page.click(".jr-text > .jr-rich a[data-jama-ref]");
    await named("Brake light turns on within 100 ms");
    const urls = await opened(() => page.evaluate(() => document.querySelector(".jr-list-upstream .jr-row").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, shiftKey: true }))));
    assert.deepEqual(urls, [`${fake.url}/perspective.req#/items/200`]);
    assert.equal(await text(".jr-head .jr-name"), "Brake light turns on within 100 ms", "the panel stayed where it was");
    // Ctrl+click reads here, as it does on an ID in a note.
    assert.deepEqual(await opened(() => page.evaluate(() => document.querySelector(".jr-list-upstream .jr-row").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ctrlKey: true })))), []);
    await named("Stop lamps show braking");
    await page.click(".jr-back");
    await named("Brake light turns on within 100 ms");
  });

  await step("refresh reads it again and redraws what changed", async () => {
    assert.equal(await page.$eval(".jr-updated", (e) => e.hidden), true);
    fake.edit(101, { name: "Brake light turns on within 80 ms" }, "2026-12-18T10:00:00.000+0000");
    await page.click(".jr-refresh");
    await named("Brake light turns on within 80 ms");
    assert.match(await text(".jr-updated"), /^Changed in Jama on (18 Dec 2026|Dec 18, 2026) by Bo Li since it was read here \(just now\)\.$/, "and says it has changed since it was read");
    fake.edit(101, { name: "Brake light turns on within 100 ms" }, "2026-11-30T09:15:00.000+0000");
    await page.click(".jr-refresh");
    await named("Brake light turns on within 100 ms");
    await settled();
  });

  await step("find: an ID (typed any way) or an address pasted from Jama opens the item; a test case's steps are a table", async () => {
    await find("proj-tc-7");
    await named("Measure the brake light delay");
    assert.equal(await text(".jr-head .jr-kicker"), "Test Case · PROJ-TC-7 · GID-300");
    assert.deepEqual(await page.$$eval(".jr-field table tr", (els) => els.map((tr) => [...tr.children].map((c) => c.textContent).join(" | "))), [
      "# | Action | Expected result | Notes",
      "1 | Press the pedal | Light on within 100 ms | ",
      "2 | Release the pedal | Light off | Repeat 10 times",
    ]);
    assert.equal(await page.$eval(".jr-find", (e) => e.value), "", "the box is ready for the next thing");
    await find(`${fake.url}/perspective.req#/items/200?projectId=7`);
    await named("Stop lamps show braking");
  });

  await step("find: words search Jama; a result opens; coming back the results are still there; nothing found, and no such ID, say so", async () => {
    await find("lamp");
    await waitFor(async () => (await rows(".jr-item")).length === 2, "two results");
    assert.equal(await text(".jr-name"), "“lamp” in Jama");
    assert.equal(await text(".jr-found"), "2 found.");
    assert.deepEqual((await rows(".jr-item")).sort(), ["PROJ-REQ-125 | Requirement · Brakes | Lamp failure is reported", "PROJ-SYS-12 | Requirement · Brakes | Stop lamps show braking"]);
    assert.equal(await page.$eval(".jr-find", (e) => e.value), "lamp");
    await settled();
    await shot("61-jama-reader-search");
    await page.click(".jr-rows .jr-row");
    await waitFor(async () => /Lamp failure|Stop lamps/.test((await text(".jr-head .jr-name")) ?? ""), "the result to open");
    const from = requests.length;
    const back = await page.evaluate(() => {
      document.querySelector(".jr-back").click();
      return [document.querySelector(".jr-name").textContent, document.querySelectorAll(".jr-rows .jr-row").length];
    });
    assert.deepEqual(back, ["“lamp” in Jama", 2], "the results, at once");
    assert.deepEqual(reads(from), []);
    await find("bulk");
    await waitFor(async () => (await text(".jr-found")) === "The first 25 of 61.", async () => `the count (${await text(".jr-found")})`);
    assert.equal((await rows(".jr-item")).length, 25);
    await find("PROJ-REQ-999");
    await waitFor(async () => (await text(".jr-text .jr-bad")) === "Jama has no item PROJ-REQ-999.", "the not-found message");
    assert.equal(await text(".jr-retry"), "Try again");
    await find("zzzz nothing");
    await waitFor(async () => (await text(".jr-found")) === "Jama found nothing for that.", "no results");
  });

  await step("a folder shows what's in it first, 50 at a time; coming back to it, all that was shown and the place in it", async () => {
    await find("PROJ-FLD-2");
    await named("Bulk");
    await waitFor(async () => (await rows(".jr-list-children")).length === 50, "the first 50");
    assert.equal(await page.evaluate(() => !!(document.querySelector(".jr-list-children").compareDocumentPosition(document.querySelector(".jr-text")) & Node.DOCUMENT_POSITION_FOLLOWING)), true, "children come first for a folder");
    assert.equal(await words(".jr-list-children .jr-h"), "Children 60");
    assert.equal(await text(".jr-more-btn"), "Show more (50 of 60)");
    assert.deepEqual(await crumbs(), ["Brakes", "System requirements"]);
    await page.$eval(".jr-more-btn", (e) => e.click());
    await waitFor(async () => (await rows(".jr-list-children")).length === 60, "all 60");
    assert.equal(await page.$(".jr-more-btn"), null);
    assert.equal((await rows(".jr-list-children")).at(-1), "PROJ-REQ-1059 | Requirement | Bulk requirement 60");
    // Into the 56th and back: all 60 again, where it was left.
    await page.$eval(".jr-list-children .jr-row:nth-child(56)", (e) => e.scrollIntoView({ block: "center" }));
    const was = await page.$eval(".jr-body", (e) => e.scrollTop);
    assert.ok(was > 1500, `scrolled to ${was}`);
    await page.click(".jr-list-children .jr-row:nth-child(56)");
    await named("Bulk requirement 56");
    const back = await page.evaluate(() => {
      document.querySelector(".jr-back").click();
      return [document.querySelectorAll(".jr-list-children .jr-row").length, Math.round(document.querySelector(".jr-body").scrollTop)];
    });
    assert.deepEqual(back, [60, Math.round(was)]);
    // Up the path: a click on a step of it.
    await page.$eval(".jr-body", (e) => (e.scrollTop = 0));
    await page.click(".jr-path .jr-crumb-link:not(.jr-project)");
    await named("System requirements");
  });

  await step("Insert ID puts it into the note at the cursor; Copy ID copies it", async () => {
    await find("PROJ-SYS-12");
    await named("Stop lamps show braking");
    await page.click(".pane.active .cm-content");
    await chord("Control", "End");
    await page.click(".jr-insert");
    await waitFor(() => page.$eval(".pane.active .cm-content", (e) => e.innerText.trimEnd().endsWith("PROJ-SYS-12")), "the ID in the note");
    assert.equal(await inNote(), true, "and the keyboard back in the note");
    await page.click(".jr-insert-name");
    await waitFor(() => page.$eval(".pane.active .cm-content", (e) => e.innerText.trimEnd().endsWith("PROJ-SYS-12 PROJ-SYS-12 Stop lamps show braking")), "the ID and name in the note, a space after the word before");
    await waitFor(() => page.$$eval(".pane.active .cm-jama", (els) => els.length === 5), "the new IDs linked like the others");
    // The item's wording as a quote: a block of its own, headed by its ID and name.
    await page.click(".jr-quote");
    const note = () => page.$eval(".pane.active .cm-content", (e) => e.innerText.replace(/\u00a0/g, " "));
    await waitFor(async () => /> Refined by \[the brake light requirement\]\(/.test(await note()), async () => `the quote in the note (${await note()})`);
    const quoted = (await note()).split("\n").map((l) => l.trimEnd()).filter((l) => l.startsWith(">"));
    assert.match(quoted[0], /^> \*\*PROJ-SYS-12 Stop lamps show braking\*\* \(Approved, changed (3 Nov 2026|Nov 3, 2026)\)$/);
    assert.deepEqual(quoted.slice(1, 4), [">", "> Stop lamps *shall* show braking to following traffic.", ">"]);
    assert.match(await page.$eval(".jr-quote", (e) => e.title), /part of your notes, and is synced with them/);
    await waitFor(() => page.$$eval(".pane.active .cm-jama", (els) => els.length === 6), "the ID in the quote linked too");
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t) => void (window.__copied = t) } }));
    await page.click(".jr-copy");
    await waitFor(() => page.evaluate(() => window.__copied === "PROJ-SYS-12"), "the ID to be copied");
  });

  await step("the hover card offers Read here; what it already looked up heads the panel while the item is read", async () => {
    await reload(); // nothing in the page's memory
    await waitFor(panelShown, "the panel to come back");
    await named("Stop lamps show braking");
    await settled();
    await page.click(".pane.active .cm-content");
    await page.mouse.move(5, 5);
    const box = await (await page.$(".pane.active .cm-jama")).boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForSelector(".cm-jama-tip .cm-jama-tip-read", { timeout: 10_000 });
    assert.deepEqual(await texts(".cm-jama-tip-actions > *"), ["Read here", "Open in Jama ↗"]);
    await shot("62-jama-hover-read-here");
    // Pressing the button doesn't take the cursor out of the note.
    assert.equal(await page.$eval(".cm-jama-tip-read", (e) => e.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))), false, "the press is kept from moving the keyboard");
    // What's drawn in the same turn as the click (the whole item follows within milliseconds: the server
    // already has what the card looked up, so the two are read from the page in one go).
    assert.deepEqual(
      await page.evaluate(() => {
        document.querySelector(".cm-jama-tip-read").click();
        return [document.querySelector(".jr-head .jr-name").textContent, document.querySelector(".jr-head .jr-kicker").textContent, document.querySelector(".jr-waiting")?.textContent.slice(0, 31)];
      }),
      ["Brake light turns on within 100 ms", "Requirement · PROJ-REQ-123 · GID-4567", "The brake light shall turn on w"],
      "the card's own answer, until the whole item arrives",
    );
    assert.equal(await inNote(), true, "the note kept its cursor");
    await waitFor(async () => (await page.$(".jr-fields dt")) !== null, "the whole item");
    await settled();
    await page.mouse.move(5, 5);
  });

  await step("Alt+J goes to its find box, again closes it; the button opens and closes it; Esc clears the box, then closes", async () => {
    await page.click(".pane.active .cm-content");
    await chord("Alt", "j");
    await waitFor(() => page.evaluate(() => document.activeElement?.classList.contains("jr-find")), "the find box to have the keyboard");
    await chord("Alt", "j");
    await waitFor(async () => !(await panelShown()), "the panel to close");
    assert.equal(await page.$eval(".app", (e) => e.classList.contains("jama-open")), false);
    assert.equal(await page.$eval(".statusbar .jama-btn", (e) => e.getAttribute("aria-pressed")), "false");
    assert.equal(await inNote(), true);
    await page.click(".statusbar .jama-btn");
    await waitFor(panelShown, "the panel to open from its button");
    await named("Brake light turns on within 100 ms");
    await page.click(".statusbar .jama-btn");
    await waitFor(async () => !(await panelShown()), "the same button to close it");
    await page.click(".statusbar .jama-btn");
    await waitFor(panelShown, "the panel");
    await page.keyboard.type("abc"); // into the find box
    await page.keyboard.press("Escape");
    assert.equal(await page.$eval(".jr-find", (e) => e.value), "", "the first Esc clears what was typed");
    assert.equal(await panelShown(), true);
    await page.keyboard.press("Escape");
    await waitFor(async () => !(await panelShown()), "Esc to close it");
    assert.equal(await inNote(), true);
  });

  await step("after a click in the panel the keyboard stays with it: Back, Esc, and the mouse's back button", async () => {
    await page.click(".statusbar .jama-btn");
    await waitFor(panelShown, "the panel");
    await rowsAre(".jr-list-upstream", ["PROJ-SYS-12 | Derived from · Requirement | Stop lamps show braking"]);
    const note = await noteTitle();
    await page.click(".jr-list-upstream .jr-row");
    await named("Stop lamps show braking");
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("jr-body")), true, "the panel has the keyboard, not the page");
    await chord("Alt", "ArrowLeft");
    await named("Brake light turns on within 100 ms");
    assert.equal(await noteTitle(), note, "the note behind didn't go back");
    await chord("Alt", "ArrowRight");
    await named("Stop lamps show braking");
    // The mouse's back button, with the pointer over the panel.
    await page.$eval(".jr-body", (e) => e.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 3 })));
    await named("Brake light turns on within 100 ms");
    assert.equal(await noteTitle(), note);
    // Arrows from the find box walk the rows, across lists.
    await page.click(".jr-find");
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("jr-row")), true);
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.evaluate(() => document.activeElement?.closest(".jr-list-downstream") !== null), true, "on to the next list");
    await page.keyboard.press("Enter");
    await named("Measure the brake light delay");
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("jr-body")), true);
    await page.keyboard.press("Escape");
    await waitFor(async () => !(await panelShown()), "Esc to close it from there");
    assert.equal(await inNote(), true);
    await page.click(".statusbar .jama-btn");
    await waitFor(panelShown, "the panel");
  });

  await step("Back leads all the way to its first page, with what was read recently", async () => {
    for (let i = 0; i < 80 && !(await page.$eval(".jr-back", (e) => e.disabled)); i++) await page.click(".jr-back");
    assert.equal(await words(".jr-empty .jr-h"), "Recently read");
    const recent = await rows(".jr-recent");
    assert.equal(recent[0], "PROJ-TC-7 | Test Case | Measure the brake light delay");
    assert.ok(recent.includes("PROJ-REQ-123 | Requirement | Brake light turns on within 100 ms"));
    assert.equal(await page.$eval(".jr-open", (e) => e.hidden), true);
    await page.click(".jr-recent .jr-row");
    await named("Measure the brake light delay");
  });

  await step("from the first page: the projects, a project's top level, and the way down from there; an item's project leads back up", async () => {
    for (let i = 0; i < 80 && !(await page.$eval(".jr-back", (e) => e.disabled)); i++) await page.click(".jr-back");
    await rowsAre(".jr-projects", ["OLD | Project | Archive", "PROJ | Project · Vehicle | Brakes", "STR | Project · Vehicle | Steering"]);
    assert.equal(await words(".jr-projects .jr-h"), "Projects 3");
    await settled();
    await shot("67-jama-reader-projects");
    await page.click(".jr-projects .jr-row:nth-child(2)");
    await waitFor(async () => (await text(".jr-head .jr-name")) === "Brakes" && (await text(".jr-head .jr-kicker")) === "Project", "the project's page");
    await rowsAre(".jr-list-roots", ["PROJ-SET-1 | Set | System requirements", "PROJ-SYN-1 | Requirement | Synchronised, the first copy", "PROJ-SYN-2 | Requirement | Synchronised, the second copy", "PROJ-SPEC-1 | Requirement | A very long specification"]);
    assert.equal(await words(".jr-list-roots .jr-h"), "Top level 4");
    await page.click(".jr-list-roots .jr-row");
    await named("System requirements");
    await rowsAre(".jr-list-children", ["PROJ-FLD-1 | Folder | Lighting", "PROJ-FLD-2 | Folder | Bulk", "PROJ-SYS-12 | Requirement | Stop lamps show braking", "PROJ-TC-7 | Test Case | Measure the brake light delay"]);
    // Its project, at the head of the way down to it, is the way back up.
    assert.deepEqual(await crumbs(), ["Brakes"]);
    await page.click(".jr-path .jr-project");
    await waitFor(async () => (await text(".jr-head .jr-kicker")) === "Project", "the project again");
    const from = requests.length;
    await page.click(".jr-back"); // …and Back is the set, from memory
    await named("System requirements");
    assert.deepEqual(reads(from), []);
    // An empty project says so.
    for (let i = 0; i < 80 && !(await page.$eval(".jr-back", (e) => e.disabled)); i++) await page.click(".jr-back");
    await page.click(".jr-projects .jr-row:nth-child(3)");
    await waitFor(async () => (await text(".jr-list-roots .jr-rows")) === "Nothing at the top of this project that this API client can read.", "an empty project to say so");
    await find("PROJ-TC-7");
    await named("Measure the brake light delay");
  });

  await step("the tree: fetched when first shown, beside the item; it opens the way down to what's being read, and marks it", async () => {
    assert.equal(loadedTree(), false, "the tree's code isn't fetched until the tree is shown");
    assert.deepEqual(await page.$eval(".jr-tree-btn", (e) => [e.getAttribute("aria-pressed"), document.querySelector(".jr-tree").hidden]), ["false", true]);
    await page.setViewport({ width: 1600, height: 800 });
    await page.click(".jr-tree-btn");
    await waitFor(loadedTree, "the tree's code");
    await treeIs([
      "▸ Archive",
      "▾ Brakes",
      "  ▾ System requirements",
      "    ▸ Lighting",
      "    ▸ Bulk",
      "    Stop lamps show braking",
      "    Measure the brake light delay *",
      "  Synchronised, the first copy",
      "  Synchronised, the second copy",
      "  A very long specification",
      "▸ Steering",
    ]);
    // The panel is wider by the tree's column, and the item beside it is as wide as it was.
    assert.equal(await width(".jama-reader"), 700);
    let [treeAt, itemAt] = await treeBox();
    assert.deepEqual([treeAt[2], itemAt[0] - treeAt[0], itemAt[1] - treeAt[1], itemAt[2]], [260, 260, 0, 439]);
    assert.equal(await page.$eval(".jr-tree-btn", (e) => e.getAttribute("aria-pressed")), "true");
    assert.deepEqual(await page.$eval(".jr-tree .jt-selected", (e) => [e.getAttribute("role"), e.getAttribute("aria-selected"), e.getAttribute("aria-level"), e.querySelector(".jt-key").textContent, e.title]), ["treeitem", "true", "3", "PROJ-TC-7", "Test Case · PROJ-TC-7"]);
    assert.equal(await text(".jr-head .jr-name"), "Measure the brake light delay", "the item stayed as it was");
    await settled();
    await shot("68-jama-reader-tree");
  });

  await step("the tree: a click reads the item; a level opens when asked for, 50 at a time, from what has been read already", async () => {
    // A click on a row reads that item; the keyboard stays in the tree; Back moves the mark with it.
    await (await treeRow("Stop lamps show braking")).click();
    await named("Stop lamps show braking");
    await waitFor(async () => (await tree()).includes("    Stop lamps show braking *"), "its row to be marked");
    assert.equal(await page.evaluate(() => document.activeElement?.querySelector(".jt-name")?.textContent), "Stop lamps show braking");
    await page.click(".jr-back");
    await named("Measure the brake light delay");
    await waitFor(async () => (await tree()).includes("    Measure the brake light delay *"), "the mark to go back with it");
    // A level opens by its arrow, 50 at a time, without leaving the item.
    const inBulk = async () => (await tree()).filter((r) => r.startsWith("      Bulk requirement")).length;
    await (await treeRow("Bulk", ".jt-caret")).click();
    await waitFor(async () => (await inBulk()) === 50, "the first 50 in Bulk");
    assert.equal(await text('.jr-tree [data-act="more"]'), "Show more (50 of 60)");
    await page.$eval('.jr-tree [data-act="more"]', (e) => e.click());
    await waitFor(async () => (await inBulk()) === 60, "all 60");
    assert.equal(await page.$('.jr-tree [data-act="more"]'), null);
    assert.equal(await text(".jr-head .jr-name"), "Measure the brake light delay");
    // What the tree has read, the item's page has too: the folder's own page lists all 60 in the same
    // turn as the click, not after an answer from Jama.
    const listed = await page.evaluate(() => {
      [...document.querySelectorAll(".jr-tree .jt-row")].find((e) => e.querySelector(".jt-name").textContent === "Bulk").click();
      return document.querySelectorAll(".jr-list-children .jr-row").length;
    });
    assert.equal(listed, 60);
    await named("Bulk");
    await waitFor(async () => (await tree()).includes("    ▾ Bulk *"), "the folder's row to be marked");
    await page.click(".jr-back");
    await named("Measure the brake light delay");
    // Closed and opened again, it is as it was, and nothing is asked for.
    await (await treeRow("Bulk", ".jt-caret")).click();
    await waitFor(async () => (await inBulk()) === 0, "Bulk to close");
    const again = await page.evaluate(() => {
      [...document.querySelectorAll(".jr-tree .jt-row")].find((e) => e.querySelector(".jt-name").textContent === "Bulk").querySelector(".jt-caret").click();
      return document.querySelectorAll('.jr-tree .jt-row[aria-level="4"]').length;
    });
    assert.equal(again, 60);
    await (await treeRow("Bulk", ".jt-caret")).click();
    await waitFor(async () => !(await tree()).some((r) => r.includes("Bulk requirement")), "Bulk to close");
    // Shift+click: the item in Jama itself, as everywhere in the reader.
    const urls = await opened(() => page.evaluate(() => [...document.querySelectorAll(".jr-tree .jt-row")].find((e) => e.textContent.includes("Stop lamps")).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, shiftKey: true }))));
    assert.deepEqual(urls, [`${fake.url}/perspective.req#/items/200`]);
    assert.equal(await text(".jr-head .jr-name"), "Measure the brake light delay", "the panel stayed where it was");
  });

  await step("the tree by keyboard: arrows move and open, Enter reads; an item known to have something under it has an arrow", async () => {
    await (await treeRow("Lighting")).focus();
    const at = () => page.evaluate(() => document.activeElement?.querySelector(".jt-name")?.textContent ?? null);
    await page.keyboard.press("ArrowRight"); // opens it
    await waitFor(async () => (await tree()).includes("      ▸ Brake light turns on within 100 ms"), "Lighting to open, and the requirement in it to have its arrow (its page listed a child earlier)");
    assert.ok((await tree()).includes("      Mentions GID-4567 in its text"));
    await page.keyboard.press("ArrowRight"); // open already: on to the first thing in it
    assert.equal(await at(), "Brake light turns on within 100 ms");
    assert.equal(await text(".jr-head .jr-name"), "Measure the brake light delay", "moving about the tree reads nothing");
    await page.keyboard.press("Enter");
    await named("Brake light turns on within 100 ms");
    await waitFor(async () => (await tree()).includes("      ▸ Brake light turns on within 100 ms *"), "its row to be marked");
    assert.equal(await at(), "Brake light turns on within 100 ms", "the keyboard stays in the tree");
    await page.keyboard.press("ArrowRight");
    await waitFor(async () => (await tree()).includes("        Lamp failure is reported"), "what's under it");
    await page.keyboard.press("ArrowDown");
    assert.equal(await at(), "Lamp failure is reported");
    await page.keyboard.press("ArrowLeft"); // nothing to close: up to what it's in
    assert.equal(await at(), "Brake light turns on within 100 ms");
    await page.keyboard.press("ArrowLeft"); // closes it
    await waitFor(async () => !(await tree()).includes("        Lamp failure is reported"), "it to close");
    await page.keyboard.press("ArrowUp");
    assert.equal(await at(), "Lighting");
    await page.keyboard.press("End");
    assert.equal(await at(), "Steering");
    await page.keyboard.press("Home");
    assert.equal(await at(), "Archive");
    // One row takes Tab, wherever the arrows left off.
    assert.deepEqual(await page.$$eval('.jr-tree .jt-row[tabindex="0"]', (els) => els.map((e) => e.querySelector(".jt-name").textContent)), ["Archive"]);
    // Esc closes the panel from the tree too, and gives the keyboard back to the note.
    await page.keyboard.press("Escape");
    await waitFor(async () => !(await panelShown()) && (await inNote()), "Esc to close the panel");
    await page.click(".statusbar .jama-btn");
    await waitFor(panelShown, "the panel");
  });

  await step("the tree follows what's read from anywhere: a closed branch opens to it; a project's page, the first page and a search", async () => {
    await (await treeRow("System requirements", ".jt-caret")).click();
    await waitFor(async () => !(await tree()).includes("    ▸ Bulk"), "the set to close");
    await find("PROJ-REQ-125");
    await named("Lamp failure is reported");
    await treeIs([
      "▸ Archive",
      "▾ Brakes",
      "  ▾ System requirements",
      "    ▾ Lighting",
      "      ▾ Brake light turns on within 100 ms",
      "        Lamp failure is reported *",
      "      Mentions GID-4567 in its text",
      "    ▸ Bulk",
      "    Stop lamps show braking",
      "    Measure the brake light delay",
      "  Synchronised, the first copy",
      "  Synchronised, the second copy",
      "  A very long specification",
      "▸ Steering",
    ]);
    assert.equal(await page.evaluate(() => {
      const row = document.querySelector(".jr-tree .jt-selected").getBoundingClientRect();
      const box = document.querySelector(".jr-tree").getBoundingClientRect();
      return row.top >= box.top && row.bottom <= box.bottom;
    }), true, "the marked row is in view");
    // From the note too.
    await ctrlClick(0);
    await named("Brake light turns on within 100 ms");
    await waitFor(async () => (await tree()).includes("      ▾ Brake light turns on within 100 ms *"), "the tree to follow the note");
    // A branch closed by hand stays closed while the same item is read again.
    await (await treeRow("Lighting", ".jt-caret")).click();
    await waitFor(async () => (await tree()).includes("    ▸ Lighting"), "Lighting to close");
    await page.click(".jr-refresh");
    await settled();
    await sleep(150);
    assert.ok((await tree()).includes("    ▸ Lighting"), "still closed after a refresh");
    // A project's row is its page: its top level, and the project opened in the tree.
    await (await treeRow("Steering")).click();
    await waitFor(async () => (await text(".jr-head .jr-name")) === "Steering" && (await text(".jr-head .jr-kicker")) === "Project", "the project's page");
    await waitFor(async () => (await tree()).includes("▾ Steering *") && (await text(".jr-tree .jt-note")) === "Nothing in it.", "the project marked, open and empty");
    // The first page and a search are nowhere in the tree: nothing is marked.
    await find("lamp");
    await waitFor(async () => (await text(".jr-found")) !== "Searching Jama…" && (await rows(".jr-body")).length > 0, "what was found");
    assert.equal(await page.$(".jr-tree .jt-selected"), null);
    await page.click(".jr-back");
    await waitFor(async () => (await tree()).includes("▾ Steering *"), "Back to mark the project again");
  });

  await step("the tree in a narrower panel goes above the item; its width is its own; it's remembered, and switches off", async () => {
    // A window where the panel can't have its 700: still side by side while there are 620.
    await page.setViewport({ width: 1280, height: 800 });
    await waitFor(async () => (await width(".jama-reader")) === 635, async () => `the panel to give way (it is ${await width(".jama-reader")} wide)`);
    let [treeAt, itemAt] = await treeBox();
    assert.deepEqual([treeAt[2], itemAt[0] - treeAt[0], itemAt[2]], [260, 260, 374]);
    // Too narrow for both: the tree above, the item below, each the panel's whole width.
    await page.setViewport({ width: 1000, height: 800 });
    await waitFor(async () => (await width(".jama-reader")) === 355, async () => `the panel to give way (it is ${await width(".jama-reader")} wide)`);
    await find("PROJ-TC-7");
    await named("Measure the brake light delay");
    await waitFor(async () => (await tree()).includes("    Measure the brake light delay *"), "its row to be marked");
    [treeAt, itemAt] = await treeBox();
    assert.equal(treeAt[0], itemAt[0]);
    assert.equal(treeAt[2], itemAt[2]);
    assert.equal(treeAt[1] + treeAt[3], itemAt[1], "the item starts where the tree ends");
    assert.ok(treeAt[3] >= 96 && itemAt[3] > treeAt[3], `the tree is ${treeAt[3]} high, the item ${itemAt[3]}`);
    assert.equal(await page.evaluate(() => {
      const row = document.querySelector(".jr-tree .jt-selected").getBoundingClientRect();
      const box = document.querySelector(".jr-tree").getBoundingClientRect();
      return row.top >= box.top && row.bottom <= box.bottom;
    }), true, "the marked row is in view");
    await settled();
    await shot("69-jama-reader-tree-above");
    // With the tree, the panel's width is chosen separately from its width without.
    await page.setViewport({ width: 1600, height: 800 });
    await waitFor(async () => (await width(".jama-reader")) === 700, "its 700 again");
    await page.focus(".jr-grip");
    await page.keyboard.press("ArrowLeft");
    assert.equal(await width(".jama-reader"), 724);
    let saved = await page.evaluate(() => JSON.parse(localStorage.getItem("notes-app:jama-reader:v1")));
    assert.deepEqual([saved.tree, saved.width, saved.wide], [true, 440, 724]);
    // Remembered: after a reload it is there again, on the item that was being read.
    const from = requests.length;
    await reload();
    await waitFor(panelShown, "the panel to come back");
    await named("Measure the brake light delay");
    await waitFor(() => loadedTree(from), "the tree's code again");
    await waitFor(async () => (await tree()).includes("    Measure the brake light delay *"), "the tree, on the item");
    assert.equal(await width(".jama-reader"), 724);
    await page.$eval(".jr-grip", (e) => e.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    assert.equal(await width(".jama-reader"), 700);
    // Switched off: the panel is as wide as it was without it.
    await page.click(".jr-tree-btn");
    assert.deepEqual(await page.$eval(".jr-tree-btn", (e) => [e.getAttribute("aria-pressed"), document.querySelector(".jr-tree").hidden]), ["false", true]);
    assert.equal(await width(".jama-reader"), 440);
    assert.equal(await width(".jr-body"), 439);
    saved = await page.evaluate(() => JSON.parse(localStorage.getItem("notes-app:jama-reader:v1")));
    assert.deepEqual([saved.tree, saved.width, saved.wide], [false, 440, 0]);
    await page.setViewport({ width: 1280, height: 800 });
    await waitFor(async () => (await width(".jama-reader")) === 440, "the usual window");
  });

  await step("its width is dragged, or moved with the arrow keys, and remembered; open, and where it was, come back after a reload", async () => {
    const grip = await (await page.$(".jr-grip")).boundingBox();
    await page.mouse.move(grip.x + 2, 300);
    await page.mouse.down();
    await page.mouse.move(700, 300, { steps: 4 });
    await page.mouse.up();
    await waitFor(async () => (await width(".jama-reader")) === 580, async () => `580 wide (it is ${await width(".jama-reader")})`);
    await page.focus(".jr-grip");
    await page.keyboard.press("ArrowLeft");
    assert.equal(await width(".jama-reader"), 604);
    assert.deepEqual(await page.$eval(".jr-grip", (e) => [e.getAttribute("aria-valuenow"), e.getAttribute("aria-valuemin")]), ["604", "300"]);
    await page.keyboard.press("ArrowRight");
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("notes-app:jama-reader:v1")));
    assert.deepEqual([saved.open, saved.width, saved.at.kind], [true, 580, "item"]);
    await reload();
    await waitFor(panelShown, "the panel to come back");
    await named("Measure the brake light delay");
    assert.equal(await width(".jama-reader"), 580);
    await settled();
    await shot("63-jama-reader-wide");
    await page.$eval(".jr-grip", (e) => e.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    assert.equal(await width(".jama-reader"), 440);
  });

  await step("a smaller window: the panel gives way to the notes, and in one too small for both it lies over them", async () => {
    await page.setViewport({ width: 1000, height: 800 });
    await waitFor(async () => (await width(".jama-reader")) === 355, async () => `the panel to give way (it is ${await width(".jama-reader")} wide)`);
    assert.ok((await width(".main")) >= 360, `the notes keep ${await width(".main")}`);
    await page.setViewport({ width: 800, height: 800 });
    await waitFor(() => page.$eval(".app", (e) => e.classList.contains("jama-over")), "the panel to lie over the notes");
    const over = await page.$eval(".jama-reader", (e) => [getComputedStyle(e).position, Math.round(e.getBoundingClientRect().right), Math.round(e.getBoundingClientRect().width)]);
    assert.deepEqual(over, ["fixed", 800, 440]);
    assert.ok((await width(".main")) >= 500, `the notes keep their width (${await width(".main")})`);
    assert.equal(await page.evaluate(() => document.elementFromPoint(780, 20)?.closest(".jr-close") !== null), true, "its close button is in reach");
    await page.setViewport({ width: 1280, height: 800 });
    await waitFor(async () => (await width(".jama-reader")) === 440 && !(await page.$eval(".app", (e) => e.classList.contains("jama-over"))), "the usual layout");
  });

  await step("Home mode: put away, and Ctrl+click is the browser's again; back in Work it returns", async () => {
    const switchMode = async () => {
      await page.click(".pane.active .cm-content");
      await chord("Alt", "m");
    };
    await switchMode();
    await waitFor(async () => (await page.evaluate(() => localStorage.getItem("notes-app:mode:v1"))) === "home", "Home mode");
    await waitFor(async () => !(await panelShown()), "the panel to be put away");
    assert.equal(await page.$eval(".statusbar .jama-btn", (e) => e.hidden), true);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("notes-app:jama-reader:v1")).open), true, "still open as far as Work mode goes");
    assert.deepEqual(await opened(() => ctrlClick(0)), [`${fake.url}/perspective.req#/search?term=PROJ-REQ-123`]);
    assert.equal(await panelShown(), false);
    await switchMode();
    await waitFor(async () => (await page.evaluate(() => localStorage.getItem("notes-app:mode:v1"))) === "work", "Work mode");
    await waitFor(panelShown, "the panel to return with Work mode");
    assert.equal(await page.$eval(".statusbar .jama-btn", (e) => e.hidden), false);
    await named("Measure the brake light delay");
  });

  await step("performance mode: pictures only when asked for, and nothing fetched ahead", async () => {
    await page.click(".perf-btn");
    await waitFor(() => page.evaluate(() => document.documentElement.dataset.perf === "on"), "performance mode");
    await find("PROJ-REQ-123");
    await named("Brake light turns on within 100 ms");
    assert.equal(await page.$(".jr-field img.jr-img"), null);
    assert.equal(await text(".jr-show-img"), "Show picture: Timing diagram");
    await page.click(".jr-show-img");
    await waitFor(() => page.$eval(".jr-field img.jr-img", (e) => e.complete && e.naturalWidth === 1).catch(() => false), "the picture, once asked for");
    await find("PROJ-FLD-1");
    await named("Lighting");
    await rowsAre(".jr-list-children", ["PROJ-REQ-123 | Requirement | Brake light turns on within 100 ms", "PROJ-REQ-124 | Requirement | Mentions GID-4567 in its text"]);
    await settled();
    const from = requests.length;
    const row = await (await page.$(".jr-list-children .jr-row:nth-child(2)")).boundingBox();
    await page.mouse.move(row.x + 40, row.y + row.height / 2);
    await sleep(700);
    assert.deepEqual(reads(from), [], "the pointer resting on a row fetched nothing");
    await page.mouse.move(5, 5);
    await page.click(".perf-btn");
    await waitFor(() => page.evaluate(() => document.documentElement.dataset.perf !== "on"), "performance mode off");
  });

  await step("resting the pointer on a row fetches that item ahead, so the click has nothing to wait for", async () => {
    const from = requests.length;
    const had = answers.filter((p) => p === "/api/jama/view").length;
    const row = await (await page.$(".jr-list-children .jr-row:nth-child(2)")).boundingBox();
    await page.mouse.move(row.x + 40, row.y + row.height / 2);
    await waitFor(() => answers.filter((p) => p === "/api/jama/view").length === had + 1, "the item to arrive ahead of the click");
    assert.deepEqual(reads(from), ["/api/jama/view"], "one request, for that item");
    await sleep(50);
    const before = requests.length;
    const drawn = await page.evaluate(() => {
      document.querySelector(".jr-list-children .jr-row:nth-child(2)").click();
      return [document.querySelector(".jr-head .jr-kicker").textContent, document.querySelector(".jr-text > .jr-muted")?.textContent, document.querySelector(".jr-locked")?.textContent].join(" | ");
    });
    assert.equal(drawn, "Requirement · PROJ-REQ-124 · GID-9999 | No description. | Locked", "whole, in the same turn as the click");
    assert.deepEqual(await page.$$eval(".jr-fields dt", (els) => els.map((e) => [e.textContent, e.nextElementSibling.textContent])), [["Priority", "Urgent (old)"]], "an option no longer in its list is still named");
    await settled();
    assert.equal(reads(before).includes("/api/jama/view"), false, "the item wasn't asked for again: only its lists");
    await page.mouse.move(5, 5);
  });

  await step("a very long item: read and drawn without holding things up; coming back to it is quick", async () => {
    await find("PROJ-SPEC-1");
    await named("A very long specification");
    await waitFor(() => page.$$eval(".jr-text > .jr-rich > .jr-p", (els) => els.length === 2000), "its 2,000 paragraphs");
    assert.equal(await page.$$eval(".jr-text .jr-table tr", (els) => els.length), 200);
    await settled();
    await page.$eval(".jr-body", (e) => (e.scrollTop = 20_000));
    await page.click(".jr-refresh");
    await sleep(300);
    await settled();
    assert.ok(Math.abs((await page.$eval(".jr-body", (e) => e.scrollTop)) - 20_000) < 50, "refresh keeps the place");
    await find("PROJ-REQ-125");
    await named("Lamp failure is reported");
    const took = await page.evaluate(async () => {
      const t0 = performance.now();
      document.querySelector(".jr-back").click();
      void document.querySelector(".jr-body").offsetHeight; // laid out
      const built = performance.now() - t0;
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
      return { built, painted: performance.now() - t0, name: document.querySelector(".jr-head .jr-name").textContent, top: Math.round(document.querySelector(".jr-body").scrollTop) };
    });
    assert.equal(took.name, "A very long specification");
    assert.ok(Math.abs(took.top - 20_000) < 50, `back where it was (${took.top})`);
    assert.ok(took.painted < 600, `2,000 paragraphs and a 200-row table drawn again in ${took.painted.toFixed(0)} ms`);
    console.log(`    (the very long item: built and laid out in ${took.built.toFixed(0)} ms, on screen in ${took.painted.toFixed(0)} ms)`);
  });

  await step("Settings → Links has the reader's switch and where read items are kept; unticking deletes them, for good", async () => {
    const cache = path.join(env.NOTES_APP_DATA_DIR, "jama-cache");
    await waitFor(() => fs.existsSync(cache) && fs.readdirSync(cache).length === 1 && fs.readdirSync(path.join(cache, fs.readdirSync(cache)[0])).length > 3, "items kept on disk");
    assert.equal(fs.readFileSync(path.join(env.NOTES_APP_CONFIG_DIR, "config.json"), "utf8").includes(CLIENT_SECRET), false);
    assert.equal(execFileSync("git", ["status", "--porcelain", "--ignored"], { cwd: repo, env }).toString().includes("jama"), false, "nothing of Jama's in the notes folder");
    await page.click(".pane.active .cm-content");
    await chord("Control", ",");
    await page.waitForSelector(".jama-cache-toggle");
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined)))); // the dialog has finished arriving
    assert.equal(await page.$eval(".jama-cache-toggle", (e) => e.checked), true);
    assert.equal(await page.$eval(".jama-reader-toggle", (e) => e.checked), true);
    await page.$eval(".jama-cache-row", (e) => e.scrollIntoView({ block: "center" }));
    await sleep(100);
    await shot("64-jama-settings");
    // Something read a moment before the switch, and something being read as it's thrown.
    await page.evaluate(() => fetch("/api/jama/view?id=PROJ-SYN-1", { headers: { "X-Notes-App": "1" } }).then((r) => r.status));
    fake.delay = 300;
    void page.evaluate(() => fetch("/api/jama/view?id=PROJ-SYN-2", { headers: { "X-Notes-App": "1" } }).then((r) => r.status));
    await page.click(".jama-cache-toggle");
    await page.evaluate(() => [...document.querySelectorAll(".dialog button")].find((b) => b.textContent === "Save").click());
    await waitFor(() => !fs.existsSync(cache), "what was kept to be deleted");
    fake.delay = 0;
    await page.keyboard.press("Escape");
    await waitFor(async () => !(await page.$(".jama-cache-toggle")) || !(await page.$eval(".jama-cache-toggle", (e) => e.offsetParent !== null)), "Settings to close");
    await find("PROJ-REQ-125");
    await named("Lamp failure is reported");
    await sleep(900);
    assert.equal(fs.existsSync(cache), false, "and nothing more is written there, by what was being read or by what's read next");
  });

  await step("a phone-sized window: the reader covers the note, with bigger things to press", async () => {
    await page.setViewport({ width: 390, height: 780 });
    await waitFor(() => page.$eval(".app", (e) => e.classList.contains("narrow")), "the narrow layout");
    const panel = await page.$eval(".jama-reader", (e) => {
      const r = e.getBoundingClientRect();
      return [Math.round(r.left), Math.round(r.width), getComputedStyle(e).position];
    });
    assert.deepEqual(panel, [0, 390, "fixed"]);
    assert.equal(await page.evaluate(() => document.elementFromPoint(195, 24)?.classList.contains("jr-find")), true, "its own bar is on top, not under the app's");
    assert.equal(await page.$eval(".jr-body", (e) => e.scrollWidth <= e.clientWidth), true, "nothing in it wider than the screen");
    assert.ok((await page.$eval(".jr-close", (e) => e.getBoundingClientRect().height)) >= 40, "a close button big enough for a finger");
    await shot("65-jama-reader-phone");
    await page.setViewport({ width: 1280, height: 800 });
    await waitFor(() => page.$eval(".app", (e) => !e.classList.contains("narrow")), "the wide layout");
  });

  // --- a server whose kept copies always count as old: what a real one is like a minute after anything was read ---
  await startServer({ NOTES_JAMA_FRESH_MS: "1" });
  await reload();
  await waitFor(panelShown, "the panel to come back");
  await named("Lamp failure is reported");
  await settled();

  await step("part of an item that Jama won't give is left out, and said under it", async () => {
    // (First in this half: nothing has been read by this server yet, so the test case's field names have to be asked for.)
    fake.refuse("itemtypes/26");
    await find("PROJ-TC-7");
    await named("Measure the brake light delay");
    await waitFor(async () => /field names/.test((await text(".jr-problems")) ?? ""), "what Jama wouldn't give, said under the item");
    assert.equal(await text(".jr-text > .jr-rich"), "Bench test.", "the rest of it is there");
    assert.equal(await page.$(".jr-field table"), null, "its steps need the field's name, which Jama wouldn't give");
    fake.refuse();
    await find("PROJ-REQ-125");
    await named("Lamp failure is reported");
    await settled();
  });

  await step("an old copy is shown at once, then what Jama has now takes its place", async () => {
    fake.edit(103, { name: "Lamp failure is reported within 1 s" });
    fake.delay = 1200;
    await reload();
    await waitFor(panelShown, "the panel");
    await named("Lamp failure is reported"); // the server's copy, at once
    assert.equal(await busy(), true, "and Jama is being asked meanwhile");
    await named("Lamp failure is reported within 1 s");
    fake.delay = 0;
    await settled();
    assert.equal(await page.$eval(".jr-unchecked", (e) => e.hidden), true);
    fake.edit(103, { name: "Lamp failure is reported" }, "2026-11-02T09:15:00.000+0000");
    await page.click(".jr-refresh");
    await named("Lamp failure is reported");
    await settled();
  });

  await step("Jama can't be read: what was read stays showing, and says it couldn't be checked; Try again clears it", async () => {
    await find("PROJ-REQ-123");
    await named("Brake light turns on within 100 ms");
    await rowsAre(".jr-list-upstream", ["PROJ-SYS-12 | Derived from · Requirement | Stop lamps show braking"]);
    await settled();
    fake.refuse("abstractitems", "items");
    await reload(); // nothing in the page's memory: only the server's copy
    await waitFor(panelShown, "the panel");
    await waitFor(async () => /^Couldn't check Jama just now: Jama won't let this API client read that/.test((await text(".jr-unchecked")) ?? ""), async () => `the remark (${await text(".jr-unchecked")})`);
    assert.equal(await text(".jr-head .jr-name"), "Brake light turns on within 100 ms", "the item is still there");
    assert.equal(await page.$eval(".jr-text > .jr-rich strong", (e) => e.textContent), "shall");
    assert.equal(await page.$(".jr-text .jr-bad"), null);
    await rowsAre(".jr-list-upstream", ["PROJ-SYS-12 | Derived from · Requirement | Stop lamps show braking"]);
    await waitFor(async () => (await words(".jr-list-upstream .jr-remark")) === "· not checked just now", "the list to say it wasn't checked");
    await settled();
    await shot("66-jama-reader-unchecked");
    await page.click(".jr-unchecked .jr-link");
    await settled();
    assert.equal(await page.$eval(".jr-unchecked", (e) => e.hidden), false, "still can't");
    fake.refuse();
    await page.click(".jr-unchecked .jr-link");
    await waitFor(() => page.$eval(".jr-unchecked", (e) => e.hidden), "the remark to go once Jama answers");
    assert.equal(await text(".jr-head .jr-name"), "Brake light turns on within 100 ms");
  });

  await step("a first read that fails says why, and Try again reads it", async () => {
    fake.refuse("abstractitems");
    await find("PROJ-SYN-1");
    await waitFor(async () => /won't let this API client read that/.test((await text(".jr-text .jr-bad")) ?? ""), "why it couldn't be read");
    assert.equal(await text(".jr-head .jr-kicker"), "PROJ-SYN-1");
    assert.equal(await page.$eval(".jr-open", (e) => e.hidden), true);
    fake.refuse();
    await page.click(".jr-retry");
    await named("Synchronised, the first copy");
    await settled();
  });

  await step("an item deleted in Jama: shown once from what was kept, then said to be gone, and not shown again", async () => {
    await find("PROJ-SYN-2");
    await named("Synchronised, the second copy");
    await settled();
    const gone = fake.remove(111);
    try {
      await reload();
      await waitFor(panelShown, "the panel");
      await waitFor(async () => /^Jama has no item PROJ-SYN-2\./.test((await text(".jr-text .jr-bad")) ?? ""), async () => `it to say the item is gone (${await text(".jr-text")})`);
      assert.equal(await page.$eval(".jr-list-upstream", (e) => e.hidden), true);
      assert.equal(await page.$eval(".jr-open", (e) => e.hidden), true);
      await reload();
      await waitFor(panelShown, "the panel");
      await waitFor(async () => /^Jama has no item/.test((await text(".jr-text .jr-bad")) ?? ""), "the same, without the item flashing up first");
      assert.notEqual(await text(".jr-head .jr-name"), "Synchronised, the second copy");
    } finally {
      fake.restore(gone);
    }
  });

  await step("an answer that arrives for an item already left isn't drawn over the one being read", async () => {
    await find("PROJ-FLD-1");
    await named("Lighting");
    await rowsAre(".jr-list-children", ["PROJ-REQ-123 | Requirement | Brake light turns on within 100 ms", "PROJ-REQ-124 | Requirement | Mentions GID-4567 in its text"]);
    await settled();
    fake.delay = 300;
    await page.evaluate(() => {
      document.querySelectorAll(".jr-list-children .jr-row")[0].click(); // off to the first…
      document.querySelector(".jr-back").click(); // …back…
      document.querySelectorAll(".jr-list-children .jr-row")[1].click(); // …and to the second, before the first has answered
    });
    await named("Mentions GID-4567 in its text");
    await waitFor(async () => (await text(".jr-text > .jr-muted")) === "No description.", "the second item, whole");
    fake.delay = 0;
    await settled();
    await sleep(500);
    assert.equal(await text(".jr-head .jr-name"), "Mentions GID-4567 in its text");
    assert.equal(await text(".jr-head .jr-kicker"), "Requirement · PROJ-REQ-124 · GID-9999");
    assert.equal(await page.$(".jr-text > .jr-rich strong"), null, "none of the first item's text");
  });

  await step("the tree when Jama changes or can't be read: a level keeps its pages, a failed page is tried again from its own line, an item made since is found", async () => {
    await page.setViewport({ width: 1600, height: 800 });
    await page.click(".jr-tree-btn");
    await waitFor(async () => (await tree()).includes("      Mentions GID-4567 in its text *"), "the tree, on the item being read");
    const inBulk = async () => (await tree()).filter((r) => r.startsWith("      Bulk requirement")).length;
    const onLine = () => page.evaluate(() => document.activeElement?.dataset.act ?? null);
    const made = [];
    try {
      // A later page that can't be read: the rows read so far stay, and the line under them says so and tries again.
      await (await treeRow("Bulk", ".jt-caret")).click();
      await waitFor(async () => (await inBulk()) === 50, "the first 50 in Bulk");
      fake.refuse("items/92/children");
      await page.focus('.jr-tree [data-act="more"]');
      await page.keyboard.press("Enter");
      await waitFor(async () => /^Couldn't read more: .+\. Try again$/.test((await words('.jr-tree [data-act="more"]')) ?? ""), async () => `the failure, on the line under the rows (it says “${await words('.jr-tree [data-act="more"]')}”)`);
      assert.equal(await inBulk(), 50, "what was read stays");
      assert.equal(await onLine(), "more", "the keyboard is still on the line");
      assert.equal(await page.$eval('.jr-tree [data-act="more"]', (e) => e.getAttribute("role")), "treeitem");
      fake.refuse();
      await page.keyboard.press("Enter");
      await waitFor(async () => (await inBulk()) === 60, "all 60");
      await waitFor(async () => (await page.evaluate(() => document.activeElement?.querySelector(".jt-name")?.textContent)) === "Bulk requirement 51", "the keyboard to go on to the first row it brought");
      // The first page changes in Jama, and is read again (the reader's refresh): the ten after it are still there.
      fake.edit(1000, { name: "Bulk requirement 1, renamed" });
      await (await treeRow("Bulk")).click();
      await named("Bulk");
      await settled();
      await page.click(".jr-refresh");
      await waitFor(async () => (await tree()).includes("      Bulk requirement 1, renamed"), "the new name in the tree");
      await settled();
      await sleep(300);
      assert.equal(await inBulk(), 60, "a first page read again doesn't cost the pages after it");
      assert.equal(await page.$('.jr-tree [data-act="more"]'), null);
      // An item made in Jama after its level was read. The tree read what's under PROJ-SYS-12 (nothing)…
      await (await treeRow("Stop lamps show braking")).focus();
      await page.keyboard.press("ArrowRight");
      await waitFor(() => fake.stats.paths.some((p) => p.startsWith("items/200/children")), "what's under it to be asked for");
      await sleep(300);
      assert.ok((await tree()).includes("    Stop lamps show braking"), "nothing under it: no arrow");
      // …then two are made there, one under the other, and the lower one is read.
      const like = fake.remove(103);
      fake.restore(like);
      const add = (id, name, parent) => {
        fake.restore({ ...like, id, documentKey: `PROJ-REQ-${id}`, globalId: `GID-${id}`, fields: { ...like.fields, name }, location: { sortOrder: 0, parent: { item: parent } } });
        made.push(id);
      };
      add(500, "Made since", 200);
      add(501, "Made since, and under it", 500);
      // What's under the upper one can't be read just now: the tree gets as far as it can, and says why there.
      fake.refuse("items/500/children");
      await find("PROJ-REQ-501");
      await named("Made since, and under it");
      await waitFor(async () => (await tree()).includes("      Made since"), "the level to be read again from Jama, and the item made since found in it");
      const lines = () => page.$$eval(".jr-tree .jt-extra", (els) => els.map((e) => e.textContent));
      await waitFor(async () => /\. Try again$/.test((await words('.jr-tree [data-act="again"]')) ?? ""), async () => `why the next level couldn't be read (the lines are ${JSON.stringify(await lines())}; the tree ends ${JSON.stringify((await tree()).filter((r) => !r.includes("Bulk requirement")))})`);
      assert.equal(await page.$(".jr-tree .jt-selected"), null, "nothing is marked: the item hasn't been found yet");
      // Try again reads it, and what was being looked for is found without being asked for again.
      fake.refuse();
      await page.click('.jr-tree [data-act="again"]');
      await waitFor(async () => (await tree()).includes("        Made since, and under it *"), async () => `the item to be found once the level reads (the tree is ${JSON.stringify(await tree())})`);
      assert.ok((await tree()).includes("      ▾ Made since"));
      // Settings closes with nothing about Jama changed: the tree stays as it was opened.
      await page.click(".pane.active .cm-content");
      await chord("Control", ",");
      await page.waitForSelector(".jama-cache-toggle");
      await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))));
      const from = requests.length;
      await page.keyboard.press("Escape");
      await waitFor(async () => !(await page.$(".jama-cache-toggle")) || !(await page.$eval(".jama-cache-toggle", (e) => e.offsetParent !== null)), "Settings to close");
      await waitFor(() => reads(from).length > 0, "the item to be read again");
      await settled();
      await sleep(300);
      assert.equal(await inBulk(), 60, "its open levels are as they were");
      assert.ok((await tree()).includes("        Made since, and under it *"), `and the item is still marked (the tree is ${JSON.stringify(await tree())})`);
    } finally {
      fake.refuse();
      for (const id of made) fake.remove(id);
      fake.edit(1000, { name: "Bulk requirement 1" });
    }
    await page.click(".jr-tree-btn");
    assert.equal(await page.$eval(".jr-tree", (e) => e.hidden), true);
    await page.setViewport({ width: 1280, height: 800 });
    await waitFor(async () => (await width(".jama-reader")) === 440, "the usual window");
  });

  await step("without an API client it says what it needs, with a way to Settings, and Ctrl+click still reaches Jama", async () => {
    await settings({ jamaClientSecret: null });
    await reload();
    await waitFor(panelShown, "the panel");
    await waitFor(async () => /needs an API client/.test((await text(".jr-empty")) ?? ""), "the set-up message");
    assert.equal(await text(".jr-empty .btn"), "Open Settings");
    assert.deepEqual(await opened(() => ctrlClick(0)), [`${fake.url}/perspective.req#/search?term=PROJ-REQ-123`], "an ID opens on Jama's site, as it did before the reader");
    await settings({ jamaClientSecret: CLIENT_SECRET });
  });

  await step("switched off: the panel, the button and the Ctrl+click behaviour all go", async () => {
    await reload();
    await waitFor(panelShown, "the panel");
    await appearanceSwitch("ap-jama-reader");
    assert.equal(await pref("jamaReader"), false);
    await waitFor(async () => (await page.$(".jama-reader")) === null, "the panel to be removed");
    assert.equal(await page.$(".jama-btn"), null);
    assert.equal(await page.$eval(".app", (e) => e.classList.contains("jama-open") || e.classList.contains("jama-over") || e.style.getPropertyValue("--jama-w") !== ""), false);
    assert.equal(Math.round(await page.$eval(".pane-grid", (e) => e.getBoundingClientRect().right)), 1280, "the notes have the whole width again");
    assert.deepEqual(await opened(() => ctrlClick(0)), [`${fake.url}/perspective.req#/search?term=PROJ-REQ-123`]);
    // And a later start doesn't fetch it.
    requests.length = 0;
    await reload();
    await sleep(3600);
    assert.equal(loadedReader(), false);
    assert.deepEqual(reads(), []);
  });

  assert.deepEqual(errors, [], "no errors in the page");
  console.log("All Jama reader steps passed.");
} catch (err) {
  failed = true;
  console.error("\nFAILED:", err);
  await shot("jama-failure").catch(() => undefined);
  if (errors.length) console.error("page errors:", errors);
} finally {
  await browser.close();
  server?.kill();
  await fake.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(failed ? 1 : 0);
