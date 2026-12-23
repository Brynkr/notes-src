// Appearance panel, themes, fonts, layout options and text zoom, in headless
// Chrome. Also writes one screenshot per theme (tests/ui/screenshots/themes/).
// Run: npm run test:ui

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";
import { launchOptions } from "./chrome.mjs";

const SHOTS = process.env.SHOTS ?? path.resolve("tests/ui/screenshots");
const PORT = 4795;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "notes-look-"));
const env = { ...process.env, NOTES_APP_CONFIG_DIR: path.join(root, "c"), NOTES_APP_DATA_DIR: path.join(root, "d") };
const repo = path.join(root, "notes");
fs.mkdirSync(repo);
execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
fs.writeFileSync(
  path.join(repo, "20261127-091500-weekend-plan.md"),
  "# Weekend plan\n\n## Saturday\n\n- [x] Farmers market, early\n- [ ] Fix the **bike chain**\n- [ ] Call Mum\n\nWalk the *Tāwharanui* loop, then the [[Pi setup]] to-dos.\n\n> Low tide is around 2 pm.\n\n`tide --today`\n\n___\n\nSunday: nothing planned.\n\nPack !!sunscreen!!, ??a hat??, @@lunch@@, $$20 dollars$$ and ..a book.. Not `!!code!!`, or this?? Or that??\n",
);
fs.writeFileSync(path.join(repo, "20261126-203000-pi-setup.md"), "# Pi setup\n\nNotes server runs as a user service.\n");
// With nothing remembered, the page opens the most recently modified note. The
// steps expect the weekend plan, so date the other note an hour back.
const earlier = new Date(Date.now() - 3_600_000);
fs.utimesSync(path.join(repo, "20261126-203000-pi-setup.md"), earlier, earlier);
fs.mkdirSync(path.join(SHOTS, "themes"), { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn(process.execPath, ["dist/server.js", "--repo", repo, "--port", String(PORT), "--no-sync"], { env, stdio: ["ignore", "pipe", "pipe"] });
let log = "";
server.stdout.on("data", (d) => (log += d));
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
const css = (sel, prop) => page.$eval(sel, (e, p) => getComputedStyle(e).getPropertyValue(p), prop);
const rootVar = (v) => page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), v);
const waitFor = async (fn, what, ms = 10_000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};
const openPanel = async () => {
  if (!(await page.$(".appearance-panel:not([hidden])"))) await page.click(".appearance-btn");
  await page.waitForSelector(".appearance-panel:not([hidden])");
};

try {
  await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".pane .cm-content");

  await step("top bar has go-to, zoom and the Appearance button", async () => {
    assert.ok(await page.$(".topbar .goto"));
    assert.equal(await page.$eval(".zoom-value", (e) => e.textContent), "100%");
    await openPanel();
    const sections = await page.$$eval(".ap-section h3", (els) => els.map((e) => e.textContent));
    assert.deepEqual(sections, ["Theme", "Font", "Syntax colours", "Text", "Text styling", "Coloured highlights", "Layout", "App icon", "Look", "Editor", "Obsidian extras", "Image viewer", "Jama reader", "Dictation", "Music, podcasts and audiobooks"], "themes first, fonts next");
    assert.equal((await page.$$(".ap-theme")).length, 32);
    await page.screenshot({ path: path.join(SHOTS, "20-appearance-panel.png") });
  });

  await step("every theme applies its colours (one screenshot each)", async () => {
    const ids = await page.$$eval(".ap-theme", (els) => els.map((e) => e.dataset.themeId));
    for (const id of ids) {
      await openPanel();
      await page.click(`.ap-theme[data-theme-id="${id}"]`);
      assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), id);
      await page.click(".appearance-btn"); // close
      await page.waitForSelector(".appearance-panel[hidden]");
      await sleep(80);
      await page.screenshot({ path: path.join(SHOTS, "themes", `${id}.png`) });
    }
  });

  await step("the choice is remembered after a reload", async () => {
    await openPanel();
    await page.click('.ap-theme[data-theme-id="midnight"]');
    const bg = await rootVar("--bg");
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(".pane .cm-content");
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "midnight");
    assert.equal(await rootVar("--bg"), bg);
  });

  await step("text zoom: buttons, shortcuts, reset", async () => {
    const before = parseFloat(await css(".pane-body", "font-size"));
    await page.click('.zoom [aria-label="Larger text"]');
    await page.click('.zoom [aria-label="Larger text"]');
    assert.equal(await page.$eval(".zoom-value", (e) => e.textContent), "120%");
    assert.ok(Math.abs(parseFloat(await css(".pane-body", "font-size")) - before * 1.2) < 0.2);
    await page.click(".pane .cm-content");
    await page.keyboard.down("Control");
    await page.keyboard.press("Minus");
    await page.keyboard.up("Control");
    assert.equal(await page.$eval(".zoom-value", (e) => e.textContent), "110%");
    await page.click(".zoom-value");
    assert.equal(await page.$eval(".zoom-value", (e) => e.textContent), "100%");
  });

  await step("fonts, spacing, width", async () => {
    await openPanel();
    await page.$$eval(".ap-font", (els) => els.find((e) => e.textContent.includes("Typewriter")).click());
    assert.match(await css(".cm-scroller", "font-family"), /monospace/);
    await page.$$eval(".segmented button", (els) => els.find((e) => e.textContent === "Airy").click());
    assert.equal(await rootVar("--editor-lh"), "1.9");
    await page.$$eval(".segmented button", (els) => els.find((e) => e.textContent === "Wide").click());
    assert.equal(await rootVar("--editor-width"), "96ch");
  });

  await step("borders, corners, spacing and editor options", async () => {
    for (const label of ["Cards", "Round", "Spacious"]) {
      await page.$$eval(".segmented button", (els, l) => els.find((e) => e.textContent === l).click(), label);
    }
    const attrs = await page.evaluate(() => ({ ...document.documentElement.dataset }));
    assert.equal(attrs.borders, "cards");
    assert.equal(attrs.density, "spacious");
    assert.equal(await rootVar("--r-lg"), "22px");
    assert.equal(await page.$(".cm-lineNumbers"), null);
    await page.$$eval(".ap-toggle", (els) => els.find((e) => e.textContent.includes("Line numbers")).click());
    await page.waitForSelector(".cm-lineNumbers");
    await page.$$eval(".ap-toggle", (els) => els.find((e) => e.textContent.includes("Spell check")).click());
    assert.equal(await page.$eval(".cm-content", (e) => e.getAttribute("spellcheck")), "false");
    await page.keyboard.press("Escape");
    await page.waitForSelector(".appearance-panel[hidden]");
    await page.screenshot({ path: path.join(SHOTS, "21-cards-round-mono.png") });
  });

  await step("colour-blind colours: blue / vermillion / purple instead of green / red / amber", async () => {
    await openPanel();
    await page.click('.ap-theme[data-theme-id="paper"]');
    const hue = (name) =>
      page.evaluate((v) => {
        const hex = getComputedStyle(document.documentElement).getPropertyValue(v).trim();
        const n = parseInt(hex.slice(1), 16);
        const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((x) => x / 255);
        const max = Math.max(r, g, b);
        const d = max - Math.min(r, g, b);
        if (!d) return 0;
        const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
        return Math.round((h * 60 + 360) % 360);
      }, name);
    const okBefore = await hue("--ok");
    assert.ok(okBefore > 90 && okBefore < 170, `ok starts green (${okBefore})`);
    await page.$$eval(".ap-toggle", (els) => els.find((e) => e.textContent.includes("Colour-blind")).click());
    assert.equal(await page.evaluate(() => document.documentElement.dataset.colorblind), "on");
    const [ok, bad, warn] = [await hue("--ok"), await hue("--bad"), await hue("--warn")];
    assert.ok(ok > 190 && ok < 220, `ok is blue (${ok})`);
    assert.ok(bad > 10 && bad < 35, `bad is vermillion (${bad})`);
    assert.ok(warn > 300 && warn < 340, `warn is purple (${warn})`);
    // Survives a theme change and a reload.
    await page.click('.ap-theme[data-theme-id="aurora"]');
    assert.ok((await hue("--ok")) > 190, "still blue on a dark theme");
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(".pane .cm-content");
    assert.equal(await page.evaluate(() => document.documentElement.dataset.colorblind), "on");
    await openPanel();
    await page.screenshot({ path: path.join(SHOTS, "31-colorblind-panel.png") });
    await page.$$eval(".ap-toggle", (els) => els.find((e) => e.textContent.includes("Colour-blind")).click());
    assert.equal(await page.evaluate(() => document.documentElement.dataset.colorblind), "off");
    await page.click('.ap-theme[data-theme-id="paper"]');
    await page.keyboard.press("Escape");
  });

  await step("cursor: blinking can be turned off, and the shape changed", async () => {
    await page.click(".pane .cm-content");
    await page.waitForSelector(".cm-cursor");
    const layerAnim = () => css(".cm-cursorLayer", "animation-name");
    const cursorBox = () => page.$eval(".cm-cursor", (e) => ({ w: e.getBoundingClientRect().width, left: getComputedStyle(e).borderLeftWidth, bottom: getComputedStyle(e).borderBottomWidth }));
    assert.notEqual(await layerAnim(), "none", "blinks by default");
    assert.equal(await page.evaluate(() => document.documentElement.dataset.cursor), "line");
    await openPanel();
    await page.$$eval(".ap-toggle", (els) => els.find((e) => e.textContent.includes("Blinking cursor")).click());
    assert.equal(await page.evaluate(() => document.documentElement.dataset.cursorBlink), "off");
    assert.equal(await layerAnim(), "none", "no blinking");
    for (const [label, ok] of [
      ["Block", (b) => b.w > 5 && b.left === "0px"],
      ["Underline", (b) => b.w > 5 && b.bottom === "2px"],
      ["Bold line", (b) => b.left === "3px"],
      ["Line", (b) => b.left === "2px"],
    ]) {
      await page.$$eval(".segmented button", (els, l) => els.find((e) => e.textContent === l).click(), label);
      await page.click(".pane .cm-content"); // closes the panel; the cursor is redrawn
      await page.waitForSelector(".cm-cursor");
      const box = await cursorBox();
      assert.ok(ok(box), `${label}: ${JSON.stringify(box)}`);
      if (label === "Block") await page.screenshot({ path: path.join(SHOTS, "27-block-cursor.png") });
      await openPanel();
    }
    // Remembered across a reload.
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(".pane .cm-content");
    assert.equal(await page.evaluate(() => document.documentElement.dataset.cursorBlink), "off");
    await openPanel();
    await page.$$eval(".ap-toggle", (els) => els.find((e) => e.textContent.includes("Blinking cursor")).click());
    assert.equal(await page.evaluate(() => document.documentElement.dataset.cursorBlink), "on");
    await page.keyboard.press("Escape");
  });

  await step("syntax colours: separate from the theme, applied to Markdown, remembered", async () => {
    await openPanel();
    await page.click('.ap-theme[data-theme-id="paper"]');
    assert.equal(await rootVar("--syn-heading"), "", "Match theme by default");
    // The colour of the heading text in the note.
    const headingColour = () =>
      page.$eval(".cm-content .cm-line", (line) => {
        const leaf = [...line.querySelectorAll("span")].filter((s) => !s.children.length).at(-1); // after the "#"
        return getComputedStyle(leaf).color;
      });
    const plain = await headingColour();
    const seen = new Set([plain]);
    for (const id of ["vivid", "ocean", "sunset"]) {
      await page.click(`.ap-syn[data-syntax-id="${id}"]`);
      seen.add(await headingColour());
    }
    assert.equal(seen.size, 4, `each palette colours the heading differently: ${[...seen]}`);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "paper", "theme unchanged");
    await page.screenshot({ path: path.join(SHOTS, "32-syntax-panel.png") });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(".pane .cm-content");
    assert.equal(await page.evaluate(() => document.documentElement.dataset.syntax), "sunset");
    await page.screenshot({ path: path.join(SHOTS, "33-syntax-sunset.png") });
    await openPanel();
    await page.click('.ap-syn[data-syntax-id="theme"]');
    assert.equal(await headingColour(), plain);
    assert.equal(await rootVar("--syn-heading"), "");
    await page.keyboard.press("Escape");
  });

  await step("text styling: heading size and weight, text weight, letter spacing, links, own font", async () => {
    await openPanel();
    const headingLeaf = (prop) =>
      page.$eval(".cm-content .cm-line", (line, p) => {
        const leaf = [...line.querySelectorAll("span")].filter((s) => !s.children.length).at(-1);
        return getComputedStyle(leaf).getPropertyValue(p);
      }, prop);
    const bodySize = parseFloat(await css(".cm-content", "font-size"));
    const before = parseFloat(await headingLeaf("font-size"));
    // Drag the heading-size slider to the left end (as big as the text), then release.
    const setSlider = (label, value) =>
      page.$eval(`.ap-slider[aria-label="${label}"]`, (e, v) => {
        e.value = String(v);
        e.dispatchEvent(new Event("input", { bubbles: true }));
        e.dispatchEvent(new Event("change", { bubbles: true }));
      }, value);
    await setSlider("Heading size", 0);
    await waitFor(async () => Math.abs(parseFloat(await headingLeaf("font-size")) - bodySize) < 0.5, "heading as big as the text");
    assert.ok(before > bodySize * 1.3, `heading was bigger (${before} vs ${bodySize})`);
    const clickSeg = (label, text) =>
      page.$$eval(`.segmented[aria-label="${label}"] button`, (els, t) => els.find((b) => b.textContent === t).click(), text);
    await clickSeg("Heading weight", "Heavy");
    await waitFor(async () => (await headingLeaf("font-weight")) === "800", "heavy heading");
    await clickSeg("Text weight", "Light");
    await waitFor(async () => (await css(".cm-scroller", "font-weight")) === "300", "light text");
    await setSlider("Letter spacing", 0.05);
    await waitFor(async () => (await rootVar("--letter-spacing")) === "0.05em", "letter spacing");
    await page.$$eval(".ap-toggle", (els) => els.find((l) => l.textContent.includes("Underline links")).querySelector("input").click());
    await waitFor(async () => (await rootVar("--link-deco")) === "none", "links not underlined");
    await page.$eval('.ap-font-input[aria-label="Your own note font"]', (e) => {
      e.value = "DejaVu Sans";
      e.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitFor(async () => (await rootVar("--editor-font")).startsWith('"DejaVu Sans"'), "own font first in the list");
    await page.$eval('.ap-font-input[aria-label="Your own note font"]', (e) => {
      e.value = "x; } body { display: none";
      e.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitFor(async () => !(await rootVar("--editor-font")).includes("display"), "unsafe font name ignored");
    await page.screenshot({ path: path.join(SHOTS, "48-text-styling.png") });
    // Back to defaults for the following steps.
    await page.evaluate(() => {
      const a = JSON.parse(localStorage.getItem("notes-app:appearance:v1"));
      for (const k of ["headingScale", "headingWeight", "textWeight", "letterSpacing", "linkUnderline", "customFont"]) delete a[k];
      localStorage.setItem("notes-app:appearance:v1", JSON.stringify(a));
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(".pane .cm-content");
  });

  await step("___ is drawn as a line (on by default), and can be switched off", async () => {
    const rules = () => page.$$eval(".cm-content .cm-line.cm-hr", (els) => els.map((e) => ({ text: e.textContent, color: getComputedStyle(e).color, bg: getComputedStyle(e).backgroundImage })));
    await waitFor(async () => (await rules()).length === 1, "one rule line");
    const [r] = await rules();
    assert.equal(r.text, "___");
    assert.equal(r.color, "rgba(0, 0, 0, 0)", "the underscores are hidden while the cursor is elsewhere");
    assert.match(r.bg, /linear-gradient/);
    await openPanel();
    await page.$$eval(".ap-toggle", (els) => els.find((l) => l.textContent.includes("Draw ___ as a line")).querySelector("input").click());
    await waitFor(async () => (await rules()).length === 0, "no rule lines when switched off");
    await page.$$eval(".ap-toggle", (els) => els.find((l) => l.textContent.includes("Draw ___ as a line")).querySelector("input").click());
    await waitFor(async () => (await rules()).length === 1, "back on");
    await page.keyboard.press("Escape");
  });

  await step("coloured highlights: a colour for each marker, changed or switched off in the panel, remembered", async () => {
    const marks = () => page.$$eval(".pane .cm-hl", (els) => els.map((e) => [e.textContent, [...e.classList].find((c) => c.startsWith("cm-hl-")).slice(6)]));
    const texts = ["!!sunscreen!!", "??a hat??", "@@lunch@@", "$$20 dollars$$", "..a book.."];
    const expect = (...colors) => texts.map((t, i) => [t, colors[i]]).filter(([, c]) => c);
    assert.deepEqual(await marks(), expect("red", "blue", "yellow", "green", "purple"), "the defaults; code and ordinary ?? are left alone");
    const drawn = await page.$$eval(".pane .cm-hl", (els) => els.map((e) => getComputedStyle(e).backgroundColor));
    assert.equal(new Set(drawn).size, 5, `five colours: ${drawn}`);
    assert.ok(!drawn.includes("rgba(0, 0, 0, 0)"), "all of them drawn");
    await openPanel();
    const row = '.ap-row[data-highlight="hlBang"]';
    await page.$eval(row, (e) => e.scrollIntoView({ block: "center" }));
    await page.screenshot({ path: path.join(SHOTS, "37b-highlights.png") });
    await page.click(`${row} .ap-hl-orange`);
    await page.click('.ap-row[data-highlight="hlDots"] .ap-hl-off');
    await waitFor(async () => JSON.stringify(await marks()) === JSON.stringify(expect("orange", "blue", "yellow", "green", null)), "!! in orange, dots off");
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("notes-app:appearance:v1")));
    assert.deepEqual([saved.hlBang, saved.hlDots], ["orange", "off"], "remembered on this device");
    await page.click("input.ap-highlights");
    await waitFor(async () => (await marks()).length === 0, "all off");
    assert.equal(await page.$(row), null, "their rows go too");
    await page.click("input.ap-highlights");
    await waitFor(async () => (await marks()).length === 4, "back on, as they were");
    await page.click(`${row} .ap-hl-red`);
    await page.click('.ap-row[data-highlight="hlDots"] .ap-hl-purple');
    await waitFor(async () => (await marks()).length === 5, "the defaults again");
    await page.keyboard.press("Escape");
  });

  await step("Obsidian extras: off by default; on shows their switches, word count and fold arrows", async () => {
    const state = () =>
      page.evaluate(() => ({
        switches: document.querySelectorAll('.ap-section[aria-label="Obsidian extras"] .ap-toggle').length,
        words: document.querySelector(".word-count:not([hidden])")?.textContent ?? null,
        folds: document.querySelectorAll(".pane .cm-foldGutter").length,
        mentions: !!document.querySelector(".mentions-toggle"),
      }));
    await openPanel();
    assert.deepEqual(await state(), { switches: 1, words: null, folds: 0, mentions: false }, "only the main switch while off");
    await page.click("input.ap-obsidian");
    await waitFor(async () => {
      const s = await state();
      return s.switches === 11 && s.folds > 0 && s.mentions && /\d+ words/.test(s.words ?? "");
    }, "the extras on (their code loads on demand)");
    await page.screenshot({ path: path.join(SHOTS, "38-obsidian-extras.png") });
    // The eye at the start of the tag chips collapses them to itself (remembered), and shows them again.
    await page.keyboard.press("Escape");
    fs.writeFileSync(path.join(repo, "20261208-120000-tagged.md"), `# Tagged\n\n${"A line of words.\n\n".repeat(150)}One zebra, then some #alpha and #beta here, and #beta again.\n`);
    const chips = () => page.$$eval(".tag-chips:not([hidden]) .tag-chip:not(.tag-eye)", (els) => els.map((e) => e.textContent));
    await waitFor(async () => (await chips()).join() === "#alpha,#beta", "tag chips shown");
    await page.click(".tag-eye");
    await waitFor(async () => (await chips()).length === 0, "eye hides the tag buttons");
    assert.match(await page.$eval(".tag-eye", (e) => e.textContent), /Tags 2/);
    await page.screenshot({ path: path.join(SHOTS, "38b-tag-chips-hidden.png") });
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("notes-app:appearance:v1")).obsTagChipsHidden), true, "remembered on this device");
    await page.click(".tag-eye");
    await waitFor(async () => (await chips()).length === 2, "and shows them again");
    // A tag button lists the notes with the tag. Picking one opens it at the tag (the first one, selected and in view), not at its top.
    const was = await page.evaluate(() => document.querySelector(".note-item.active")?.dataset.path ?? null);
    // What the editor shows selected: the text under CodeMirror's drawn selection (the browser's own
    // selection isn't kept in step with it in every browser when the note was already showing).
    const found = () =>
      page.evaluate(() => {
        const pane = document.querySelector(".pane.active");
        const box = pane?.querySelector(".cm-scroller")?.getBoundingClientRect();
        const drawn = pane?.querySelector(".cm-selectionBackground")?.getBoundingClientRect();
        let selected = "";
        const walker = document.createTreeWalker(pane?.querySelector(".cm-content") ?? document.createElement("div"), NodeFilter.SHOW_TEXT);
        for (let n = drawn && walker.nextNode(); n; n = walker.nextNode()) {
          for (let i = 0; i < n.length; i++) {
            const r = document.createRange();
            r.setStart(n, i);
            r.setEnd(n, i + 1);
            const c = r.getBoundingClientRect();
            const mid = c.top + c.height / 2;
            if (c.width && c.left >= drawn.left - 1 && c.right <= drawn.right + 1 && mid > drawn.top && mid < drawn.bottom) selected += n.data[i];
          }
        }
        return { title: pane?.querySelector(".pane-title")?.textContent, selected, inView: !!box && !!drawn && drawn.top >= box.top && drawn.bottom <= box.bottom, scrolled: (pane?.querySelector(".cm-scroller")?.scrollTop ?? 0) > 0 };
      });
    const results = () => page.$$eval(".note-list .note-item", (els) => els.map((e) => e.querySelector(".note-title").firstChild.textContent));
    await page.$$eval(".tag-chip", (els) => els.find((e) => e.textContent === "#beta").click());
    await waitFor(async () => (await results()).join() === "Tagged", "the tag's notes listed");
    await page.click(".note-list .note-item");
    await waitFor(async () => JSON.stringify(await found()) === JSON.stringify({ title: "Tagged", selected: "#beta", inView: true, scrolled: true }), "the note opens at the tag");
    await page.screenshot({ path: path.join(SHOTS, "38c-tag-opens-at-tag.png") });
    // The same from a search for words: the first of them, with Enter in the search box (the note is showing already).
    await page.click(".search-input");
    await page.keyboard.press("Escape");
    await page.type(".search-input", "zebra");
    await waitFor(async () => (await results()).join() === "Tagged" && (await page.$(".note-sub mark")) !== null, "found by a word");
    await page.keyboard.press("Enter");
    await waitFor(async () => JSON.stringify(await found()) === JSON.stringify({ title: "Tagged", selected: "zebra", inView: true, scrolled: true }), "the note opens at the word");
    await page.click(".search-input");
    await page.keyboard.press("Escape");
    if (was) {
      await page.click(`.note-item[data-path="${was}"]`);
      await waitFor(() => page.evaluate((p) => document.querySelector(".note-item.active")?.dataset.path === p, was), "back to the note that was open");
    }
    fs.rmSync(path.join(repo, "20261208-120000-tagged.md"));
    await openPanel();
    await page.click("input.ap-obsidian");
    await waitFor(async () => JSON.stringify(await state()) === JSON.stringify({ switches: 1, words: null, folds: 0, mentions: false }), "all gone when off");
    await page.keyboard.press("Escape");
  });

  await step("hover highlight: off by default; mild, normal and strong", async () => {
    await page.click('.layout-btn[aria-label="Two side by side"]');
    await page.waitForFunction(() => document.querySelectorAll(".pane").length === 2);
    await sleep(200);
    const other = ".pane:not(.active)";
    const look = () => page.$eval(`${other} .pane-head .icon-btn:last-child`, (e) => ({ opacity: Number(getComputedStyle(e).opacity), color: getComputedStyle(e).color }));
    const hover = async () => {
      const box = await (await page.$(`${other} .pane-body`)).boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await sleep(250);
    };
    await page.mouse.move(2, 2);
    await sleep(100);
    const resting = await look();
    await hover();
    assert.deepEqual(await look(), resting, "no change under the pointer by default");
    for (const [label, check] of [
      ["Mild", (v) => v.opacity > resting.opacity && v.opacity < 1],
      ["Normal", (v) => v.opacity === 1 && v.color === resting.color],
      ["Strong", (v) => v.opacity === 1 && v.color !== resting.color],
      ["Off", (v) => v.opacity === resting.opacity && v.color === resting.color],
    ]) {
      await openPanel();
      await page.$$eval('.segmented[aria-label="Hover highlight"] button', (els, l) => els.find((e) => e.textContent === l).click(), label);
      if (label === "Strong") await page.screenshot({ path: path.join(SHOTS, "34-hover-panel.png") });
      await page.keyboard.press("Escape");
      await page.waitForSelector(".appearance-panel[hidden]");
      await hover();
      assert.ok(check(await look()), `${label}: ${JSON.stringify(await look())} (resting ${JSON.stringify(resting)})`);
    }
    assert.equal(await page.$eval(".pane.active .pane-head .icon-btn:last-child", (e) => getComputedStyle(e).opacity), "1", "the selected pane stays lit");
    await page.click('.layout-btn[aria-label="One pane"]');
    await page.waitForFunction(() => document.querySelectorAll(".pane").length === 1);
  });

  await step("Look: Plain look (no accent colour, flat panels, outlined buttons, no hints…), then Default look; icon weight, note dates, thin scroll bars", async () => {
    await openPanel();
    await page.click(".ap-plain");
    const ink = await rootVar("--ink");
    await waitFor(async () => (await rootVar("--accent")) === ink, "accent is the text colour");
    assert.equal(await rootVar("--on-accent"), await rootVar("--bg"));
    const d = await page.evaluate(() => ({ ...document.documentElement.dataset }));
    assert.deepEqual([d.panels, d.buttons, d.hints, d.shadows, d.tints, d.labels, d.corners], ["flat", "outline", "off", "off", "off", "plain", "square"]);
    const [sidebarBg, bodyBg] = await page.evaluate(() => [getComputedStyle(document.querySelector(".sidebar")).backgroundColor, getComputedStyle(document.querySelector(".pane")).backgroundColor]);
    assert.equal(sidebarBg, bodyBg, "flat: the sidebar on the notes' background");
    assert.equal(await page.$eval(".sidebar-foot", (e) => getComputedStyle(e).display), "none", "no hint line");
    await page.click(".appearance-btn");
    await page.waitForSelector(".appearance-panel[hidden]");
    await page.screenshot({ path: path.join(SHOTS, "49-plain-look.png") });
    await openPanel();
    // Icon lines, dates under notes, scroll bars.
    await page.click('.ap-section[aria-label="Look"] [aria-label="Icon lines"] button:first-child');
    assert.equal(await page.$eval(".appearance-btn svg", (e) => getComputedStyle(e).strokeWidth), "1.1px");
    await page.$$eval(".ap-toggle", (ls) => ls.find((l) => l.textContent === "Dates under note titles").querySelector("input").click());
    assert.equal(await page.$eval(".note-sub", (e) => getComputedStyle(e).display), "none");
    await page.click('[aria-label="Scroll bars"] button:last-child');
    assert.equal(await page.$eval(".note-list", (e) => getComputedStyle(e).scrollbarWidth), "thin");
    // Default look puts back only what Plain look changed.
    await page.click(".ap-default-look");
    const back = await page.evaluate(() => ({ ...document.documentElement.dataset }));
    assert.deepEqual([back.panels, back.buttons, back.hints, back.accent, back.corners], ["shaded", "filled", "on", "theme", "soft"]);
    assert.equal(back.icons, "thin", "icon lines aren't part of Plain look");
    await page.click('.ap-section[aria-label="Look"] [aria-label="Icon lines"] button:nth-child(2)');
    await page.$$eval(".ap-toggle", (ls) => ls.find((l) => l.textContent === "Dates under note titles").querySelector("input").click());
    await page.click('[aria-label="Scroll bars"] button:first-child');
  });

  await step("app icon: the violet kererū by default; the fantail changes the tab's icon and is remembered", async () => {
    await openPanel();
    const favicon = () => page.$eval('link[rel="icon"]', (e) => new URL(e.href).pathname);
    assert.equal(await favicon(), "/icon-32.png");
    assert.equal(await page.$eval('.ap-icon-choice[aria-pressed="true"]', (e) => e.dataset.icon), "violet");
    assert.equal((await fetch(`http://localhost:${PORT}/icons/fantail.ico`)).headers.get("content-type"), "image/x-icon", "the windows' .ico is served");
    await page.click('.ap-icon-choice[data-icon="fantail"]');
    await waitFor(async () => (await favicon()) === "/icons/fantail-32.png", "the tab's icon");
    await page.$eval('.ap-section[aria-label="App icon"]', (e) => e.scrollIntoView());
    await page.screenshot({ path: path.join(SHOTS, "29-appearance-app-icon.png") });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(".pane .cm-content");
    assert.equal(await favicon(), "/icons/fantail-32.png", "remembered after a reload");
    await openPanel();
    await page.click('.ap-icon-choice[data-icon="violet"]');
    await waitFor(async () => (await favicon()) === "/icon-32.png", "back to the default");
    // The drawings can be recoloured; the photos have no slider.
    await page.$eval('[aria-label="Icon colour"]', (e) => {
      e.value = "120";
      e.dispatchEvent(new Event("input", { bubbles: true }));
      e.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitFor(async () => (await favicon()) === "/icons/violet-hue120-32.png", "the recoloured tab icon");
    await page.waitForFunction(() => [...document.querySelectorAll(".ap-icon-choice img")].every((i) => i.complete && i.naturalWidth > 0));
    await page.$eval('.ap-section[aria-label="App icon"]', (e) => e.scrollIntoView());
    await page.screenshot({ path: path.join(SHOTS, "29b-appearance-icon-colour.png") });
    await page.click('.ap-icon-choice[data-icon="fantail"]');
    await waitFor(async () => (await favicon()) === "/icons/fantail-32.png", "a photo keeps its colours");
    assert.equal(await page.$('[aria-label="Icon colour"]'), null);
    await page.click('.ap-icon-choice[data-icon="violet"]');
    await page.$eval('[aria-label="Icon colour"]', (e) => {
      e.value = "0";
      e.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitFor(async () => (await favicon()) === "/icon-32.png", "as drawn again");
  });

  await step("clicking outside closes the panel; Reset restores defaults", async () => {
    await openPanel();
    await page.mouse.click(400, 400);
    await page.waitForSelector(".appearance-panel[hidden]");
    await openPanel();
    await page.$$eval(".ap-foot .btn", (els) => els[0].click());
    const attrs = await page.evaluate(() => ({ ...document.documentElement.dataset }));
    assert.equal(attrs.borders, "subtle");
    assert.equal(await page.$(".cm-lineNumbers"), null);
  });

  await step("phone layout: panel fits the screen", async () => {
    await page.setViewport({ width: 390, height: 780, deviceScaleFactor: 2 });
    await sleep(200);
    await openPanel();
    const box = await page.$eval(".appearance-panel", (e) => e.getBoundingClientRect().toJSON());
    assert.ok(box.left >= 0 && box.right <= 390, JSON.stringify(box));
    await page.screenshot({ path: path.join(SHOTS, "22-appearance-phone.png") });
  });

  assert.deepEqual(errors, [], "page errors");
  console.log("\nAll appearance checks passed.");
} catch (err) {
  console.log("FAILED");
  console.error(err);
  await page.screenshot({ path: path.join(SHOTS, "failure-appearance.png") }).catch(() => undefined);
  process.exitCode = 1;
} finally {
  await browser.close();
  server.kill();
  // Let it finish shutting down (it writes its last log line) before removing its folders.
  if (server.exitCode === null && server.signalCode === null) await new Promise((r) => server.once("exit", r));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); // Windows: the browser may still hold files for a moment
}
