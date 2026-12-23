// The image viewer and PDF viewer modes in headless Chrome: the switch in the
// top bar, folders and thumbnails, one picture over the window (step, zoom,
// hold), a PDF's pages, bookmarks, links, find, zoom, tabs and the start page,
// and both modes coming back as they were left.
// Run: npm run test:ui (or: node scripts/build.mjs && node tests/ui/viewers.mjs)

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";
import { launchOptions } from "./chrome.mjs";
import { pdf, png, svg } from "../viewerfiles.mjs";

const SHOTS = process.env.SHOTS ?? path.resolve("tests/ui/screenshots");
const PORT = 4792;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "notes-viewers-"));
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  NOTES_APP_CONFIG_DIR: path.join(root, "c"),
  NOTES_APP_DATA_DIR: path.join(root, "d"),
};
fs.writeFileSync(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = T\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n");
const repo = path.join(root, "notes");
fs.mkdirSync(path.join(repo, "Home"), { recursive: true });
const git = (...args) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" });
git("init", "-q", "-b", "main");
fs.writeFileSync(path.join(repo, "Home", "20261219-090000-welcome.md"), "# Welcome\n\nA note.\n");
git("add", "-A");
git("commit", "-q", "-m", "auto: 2026-12-19T09:00:00Z laptop");

// Pictures and PDFs outside the notes folder: the viewers browse this computer's folders.
const pics = path.join(root, "pictures");
const many = path.join(root, "many");
const docs = path.join(root, "documents");
for (const d of [path.join(pics, "day two"), many, docs]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(pics, "img2.png"), png(640, 400, [200, 60, 60]));
fs.writeFileSync(path.join(pics, "img10.png"), png(300, 500, [60, 160, 90]));
fs.writeFileSync(path.join(pics, "big.png"), png(4000, 3000, [60, 90, 200]));
fs.writeFileSync(path.join(pics, "logo.svg"), svg());
fs.writeFileSync(path.join(pics, "broken.jpg"), "not a picture");
fs.writeFileSync(path.join(pics, "notes.txt"), "not listed");
fs.writeFileSync(path.join(pics, "day two", "beach.png"), png(320, 200, [40, 120, 200]));
const tiny = png(40, 30, [150, 80, 180]);
for (let i = 1; i <= 400; i++) fs.writeFileSync(path.join(many, `p${i}.png`), tiny);
const pages = [];
for (let i = 1; i <= 12; i++) pages.push([`Chapter ${i}`, `This is page ${i} of the handbook.`, i === 7 ? "The quick brown fox jumps over the lazy dog." : "Nothing to see on this line.", i === 1 ? "Go to the last page" : "Sensors are read every two seconds."]);
const handbook = path.join(docs, "handbook.pdf");
fs.writeFileSync(handbook, pdf(pages, [["Chapter 1", 0], ["Chapter 5", 4], ["Chapter 12", 11]]));
fs.writeFileSync(path.join(docs, "short.pdf"), pdf([["Short", "One page only."]]));
fs.writeFileSync(path.join(docs, "not-a.pdf"), "this is not a PDF");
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
const step = async (name, fn) => {
  process.stdout.write(`- ${name} … `);
  await fn();
  console.log("ok");
};
const shot = (name) => page.screenshot({ path: path.join(SHOTS, `viewers-${name}.png`) });
const waitFor = async (fn, what, ms = 20_000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
};
const $text = (sel) => page.$eval(sel, (e) => e.textContent ?? "").catch(() => "");
const $value = (sel) => page.$eval(sel, (e) => e.value).catch(() => "");
const view = () => page.evaluate(() => document.documentElement.dataset.view);
/** Type a path into the sidebar's box and go there. */
const goTo = async (p) => {
  // The path box's text is selected in the page: a triple click doesn't select it in every browser (headless Firefox).
  await page.click(".viewer-side .vt-path");
  await page.$eval(".viewer-side .vt-path", (e) => e.select());
  await page.keyboard.type(p);
  await page.keyboard.press("Enter");
};
const tiles = () => page.$$eval(".ivm-tile", (els) => els.map((e) => e.title));
const picture = () =>
  page.evaluate(() => {
    const v = document.querySelector(".ivm-view");
    const img = v?.querySelector(".ivm-img");
    return { open: !!v && !v.hidden, caption: v?.querySelector(".ivm-caption")?.textContent ?? "", zoom: v?.querySelector(".ivm-zoom")?.textContent ?? "", width: img ? parseFloat(img.style.width) : 0, natural: img?.naturalWidth ?? 0, missing: v ? !v.querySelector(".ivm-missing").hidden : false };
  });
const pdfPage = () => $value(".pdf-page-input");

try {
  await page.goto(`http://localhost:${PORT}/`);
  await page.waitForSelector(".note-item");

  // --- image viewer mode ---------------------------------------------------------
  await step("the top bar has the two viewer modes beside IDE mode; none is on", async () => {
    await page.waitForSelector(".images-btn:not([hidden])");
    await page.waitForSelector(".pdf-btn:not([hidden])");
    assert.equal(await view(), "editor");
    assert.deepEqual(await page.$$eval(".ide-btn, .images-btn, .pdf-btn", (b) => b.map((x) => x.getAttribute("aria-pressed"))), ["false", "false", "false"]);
  });

  await step("image viewer mode: folders in the sidebar instead of notes", async () => {
    await page.click(".images-btn");
    await page.waitForSelector(".viewer-side .vt-tree .vt-row");
    assert.equal(await view(), "images");
    assert.equal(await $text(".sidebar .brand"), "Pictures");
    assert.equal(await page.$eval(".note-list, .sidebar .search-wrap", (e) => getComputedStyle(e).display), "none", "the note list is away");
    assert.equal(await page.$eval(".pane-grid", (e) => getComputedStyle(e).display), "none");
    assert.equal(await page.$eval(".images-btn", (b) => b.getAttribute("aria-pressed")), "true");
  });

  await step("a folder shows its sub-folders first, then its pictures in file-manager order, with thumbnails", async () => {
    await goTo(pics);
    await waitFor(async () => (await tiles()).length === 6, "the folder's tiles");
    assert.deepEqual(await tiles(), ["day two", "big.png", "broken.jpg", "img2.png", "img10.png", "logo.svg"], "no notes.txt; img2 before img10");
    await waitFor(() => page.$$eval(".ivm-thumb img", (imgs) => imgs.length === 4 && imgs.every((i) => i.complete && i.naturalWidth > 0)), "thumbnails");
    assert.equal(await page.$$eval(".ivm-thumb.broken", (e) => e.length), 1, "a file that isn't a picture inside says so");
    assert.match(await $text(".viewer-crumbs"), /pictures$/);
    assert.match(await $text(".ivm-info-left"), /big\.png.*4000 × 3000/, "the first picture is selected; its size shows once its thumbnail is in");
    assert.equal(await $text(".ivm-info-right"), "1 of 5");
    await shot("1-thumbnails");
  });

  await step("a folder of 400 pictures only makes the tiles near the view", async () => {
    await goTo(many);
    await waitFor(async () => (await tiles()).includes("p1.png"), "the big folder");
    const made = (await tiles()).length;
    assert.ok(made > 10 && made < 150, `${made} tiles for 400 pictures`);
    assert.equal(await $text(".ivm-info-right"), "1 of 400");
    await page.keyboard.press("End");
    await waitFor(async () => (await tiles()).includes("p400.png"), "the last picture after End");
    assert.ok(!(await tiles()).includes("p1.png"), "the first tiles were let go");
    assert.equal(await $text(".ivm-info-right"), "400 of 400");
    // Back and up: Alt+Left returns to the folder before.
    await page.keyboard.down("Alt");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.up("Alt");
    await waitFor(async () => (await tiles()).includes("big.png"), "back to the first folder");
  });

  await step("Enter opens the picture over the window, fitted; arrows step; * is actual size; / fits again", async () => {
    await page.focus(".ivm-grid");
    await page.keyboard.press("Enter"); // big.png is selected
    await waitFor(async () => (await picture()).natural === 4000, "the picture");
    let p = await picture();
    assert.match(p.caption, /^big\.png\s+1 \/ 5$/);
    assert.ok(p.width <= 1280 && p.width > 900, `fitted to the window (${p.width}px)`);
    await shot("2-picture");
    await page.keyboard.press("*");
    await waitFor(async () => (await picture()).zoom === "100%", "actual size");
    assert.equal((await picture()).width, 4000);
    await page.keyboard.press("/");
    await waitFor(async () => (await picture()).width <= 1280, "fitted again");
    await page.keyboard.press("ArrowRight");
    await waitFor(async () => (await picture()).missing, "the file that isn't a picture");
    assert.match((await picture()).caption, /^broken\.jpg\s+2 \/ 5$/);
    await page.keyboard.press("ArrowRight");
    await waitFor(async () => (await picture()).natural === 640, "the next picture");
    assert.equal((await picture()).zoom, "100%", "a small picture is shown at its own size, not blown up");
  });

  await step("holding the mouse button zooms in where the pointer is; letting go fits again", async () => {
    await page.keyboard.press("Home");
    await waitFor(async () => (await picture()).natural === 4000, "the big picture");
    const fitted = (await picture()).width;
    await page.mouse.move(640, 400);
    await page.mouse.down();
    await waitFor(async () => (await picture()).width === 4000, "zoomed while held");
    assert.equal(await page.$eval(".ivm-view", (v) => v.classList.contains("held")), true);
    await page.mouse.up();
    await waitFor(async () => (await picture()).width === fitted, "fitted after release");
  });

  await step("Esc returns to the thumbnails with the picture last looked at selected", async () => {
    await page.keyboard.press("End");
    await waitFor(async () => /^logo\.svg/.test((await picture()).caption), "the last picture");
    await page.keyboard.press("Escape");
    await waitFor(async () => !(await picture()).open, "the picture closed");
    assert.equal(await page.$eval(".ivm-tile.selected", (t) => t.title), "logo.svg");
  });

  await step("the mode and its folder come back after a reload", async () => {
    await page.reload();
    await waitFor(async () => (await tiles()).includes("big.png"), "the folder after a reload");
    assert.equal(await view(), "images");
  });

  // --- PDF viewer mode -----------------------------------------------------------
  await step("PDF viewer mode: a start page, and a pasted path opens the document in a tab", async () => {
    await page.click(".pdf-btn");
    await page.waitForSelector(".pdf-welcome");
    assert.equal(await view(), "pdf");
    assert.equal(await $text(".sidebar .brand"), "PDF");
    await goTo(handbook);
    await waitFor(async () => (await $text(".pdf-page-count")) === "/ 12", "the document");
    assert.deepEqual(await page.$$eval(".pdf-tab", (t) => t.map((x) => x.textContent)), ["handbook"]);
    assert.equal(await pdfPage(), "1");
    // The first page is drawn (dark pixels on white), with its text as a layer over it.
    await waitFor(
      () =>
        page.evaluate(() => {
          const c = document.querySelector('.pdf-page[data-page="1"] canvas');
          if (!c || !c.width) return false;
          const d = c.getContext("2d").getImageData(0, 0, c.width, Math.min(c.height, 400)).data;
          for (let i = 0; i < d.length; i += 4) if (d[i] < 80 && d[i + 1] < 80 && d[i + 2] < 80 && d[i + 3] > 200) return true;
          return false;
        }),
      "page 1 drawn",
    );
    await waitFor(() => page.$$eval('.pdf-page[data-page="1"] .textLayer span', (s) => s.some((x) => x.textContent === "Chapter 1")), "the text layer");
    assert.ok((await page.$$eval(".pdf-page canvas", (c) => c.length)) <= 3, "only the pages near the view are drawn");
    await shot("3-pdf");
  });

  await step("bookmarks go to their pages; a link in the page goes to its target; Alt+Left goes back", async () => {
    await page.click(".pdf-side-tabs button:first-child");
    await waitFor(() => page.$$eval(".pdf-ol-row", (r) => r.length === 3), "the bookmarks");
    await page.evaluate(() => [...document.querySelectorAll(".pdf-ol-row .vt-name")].find((r) => r.textContent === "Chapter 5").click());
    await waitFor(async () => (await pdfPage()) === "5", "page 5 from its bookmark");
    await page.keyboard.press("Home");
    await waitFor(async () => (await pdfPage()) === "1", "the first page");
    await page.waitForSelector('.pdf-page[data-page="1"] .pdf-link');
    await page.click('.pdf-page[data-page="1"] .pdf-link');
    await waitFor(async () => (await pdfPage()) === "12", "the link's page");
    await page.keyboard.down("Alt");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.up("Alt");
    await waitFor(async () => (await pdfPage()) === "1", "back to where the link was");
    assert.equal(await view(), "pdf", "Alt+Left stayed in the document (it didn't go back through notes)");
  });

  await step("find: across pages, whatever the case, with the match marked", async () => {
    await page.keyboard.down("Control");
    await page.keyboard.press("f");
    await page.keyboard.up("Control");
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("pdf-find")), true);
    await page.keyboard.type("quick BROWN");
    await page.keyboard.press("Enter");
    await waitFor(async () => (await $text(".pdf-find-status")) === "1 of 1", "the match count");
    await waitFor(async () => (await pdfPage()) === "7", "the match's page");
    await page.waitForSelector('.pdf-page[data-page="7"] .pdf-hit.current');
    await shot("4-pdf-find");
    await page.$eval(".pdf-find", (e) => (e.focus(), e.select())); // a triple click doesn't select it in every browser
    await page.keyboard.type("handbook");
    await page.keyboard.press("Enter");
    await waitFor(async () => /of 12$/.test(await $text(".pdf-find-status")), "a match on every page");
    await page.$eval(".pdf-find", (e) => (e.focus(), e.select())); // a triple click doesn't select it in every browser
    await page.keyboard.type("no such words");
    await page.keyboard.press("Enter");
    await waitFor(async () => (await $text(".pdf-find-status")) === "No matches", "no matches");
    await page.keyboard.press("Escape"); // out of the box
    await page.keyboard.press("Escape"); // and the search is cleared
    await waitFor(async () => (await $text(".pdf-find-status")) === "", "find cleared");
  });

  await step("zoom: fit page, fit width, steps; page keys", async () => {
    const zoom = () => $value(".pdf-zoom");
    const pageWidth = () => page.$eval('.pdf-page[data-page="7"]', (p) => p.getBoundingClientRect().width);
    await page.focus(".pdf-scroll");
    await page.keyboard.down("Control");
    await page.keyboard.press("0");
    await page.keyboard.up("Control");
    await waitFor(async () => (await zoom()) === "page", "fit page");
    const whole = await pageWidth();
    await page.keyboard.down("Control");
    await page.keyboard.press("2");
    await page.keyboard.up("Control");
    await waitFor(async () => (await zoom()) === "width", "fit width");
    assert.ok((await pageWidth()) > whole, "fit width is wider than fit page here");
    await page.keyboard.press("+");
    await waitFor(async () => /^\d+%$/.test(await page.$eval(".pdf-zoom", (s) => s.selectedOptions[0].textContent)), "a step up shows its percentage");
    const at = Number(await pdfPage());
    await page.keyboard.press("n");
    await waitFor(async () => Number(await pdfPage()) === at + 1, "n: the next page");
    await page.keyboard.press("p");
    await waitFor(async () => Number(await pdfPage()) === at, "p: back a page");
  });

  await step("a file that isn't a PDF says so in its tab; Ctrl+W closes tabs; the start page lists what was read", async () => {
    await page.click(".pdf-side-tabs button:last-child");
    await goTo(path.join(docs, "not-a.pdf"));
    await page.waitForSelector(".pdf-doc:not([hidden]) .pdf-failed");
    assert.match(await $text(".pdf-doc:not([hidden]) .pdf-failed"), /isn't a PDF Notes can read/);
    const close = async () => {
      await page.keyboard.down("Control");
      await page.keyboard.press("w");
      await page.keyboard.up("Control");
    };
    await page.focus(".pdf-doc:not([hidden]) .btn");
    await close();
    await waitFor(() => page.$$eval(".pdf-tab", (t) => t.length === 1), "the bad tab closed");
    await page.focus(".pdf-scroll");
    await close();
    await page.waitForSelector(".pdf-home:not([hidden]) .pdf-card");
    assert.deepEqual(await page.$$eval(".pdf-card-name", (n) => n.map((x) => x.textContent)), ["handbook"]);
    await waitFor(() => page.$eval(".pdf-card-thumb", (t) => !!t.querySelector("img")), "its first page as a picture");
    await shot("5-pdf-start");
  });

  await step("a document opens where it was left, and the mode comes back after a reload", async () => {
    await page.click(".pdf-card");
    await waitFor(async () => (await $text(".pdf-page-count")) === "/ 12", "the document again");
    const at = await pdfPage();
    assert.notEqual(at, "1", "not back at the first page");
    await sleep(700); // its place is saved a moment after it stops moving
    await page.reload();
    await waitFor(async () => (await $text(".pdf-page-count")) === "/ 12", "the document after a reload");
    assert.equal(await view(), "pdf");
    assert.equal(await pdfPage(), at);
  });

  await step("opening a note from Go to returns to the notes", async () => {
    await page.keyboard.down("Control");
    await page.keyboard.press("p");
    await page.keyboard.up("Control");
    await page.waitForSelector(".switcher-backdrop:not([hidden]) .switcher-input");
    await page.keyboard.type("Welcome");
    await page.keyboard.press("Enter");
    await waitFor(async () => (await view()) === "editor", "the editor");
    await waitFor(() => page.$eval(".pane.active .pane-title", (e) => e.textContent === "Welcome").catch(() => false), "the note");
    assert.equal(await $text(".sidebar .brand"), "Notes");
    assert.equal(await page.$eval(".pane-grid", (e) => getComputedStyle(e).display), "grid");
  });

  assert.deepEqual(errors, [], "page errors");
  console.log("\nAll viewer checks passed.");
} catch (err) {
  console.log("FAILED");
  console.error(err);
  console.error(log);
  await page.screenshot({ path: path.join(SHOTS, "failure-viewers.png") }).catch(() => undefined);
  process.exitCode = 1;
} finally {
  await browser.close();
  server.kill();
  if (server.exitCode === null && server.signalCode === null) await new Promise((r) => server.once("exit", r));
  await sleep(300);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
