// Performance budgets, in headless Chrome against a big notes folder: start-up,
// opening notes, typing, scrolling, search, server timings. Each number has a
// budget well above what it measures today (Dec 2026, see HANDOVER), so normal
// noise passes but a real regression fails. Prints a table either way.
// Run: npm run test:perf. PROFILE=1 saves a CPU profile of typing in the big note,
// TRACE=1 a Chrome trace of it, SERVER_PROF=1 a CPU profile of the server (all in SHOTS).

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";
import { CHROME } from "./chrome.mjs";

const SHOTS = process.env.SHOTS ?? path.resolve("tests/ui/screenshots");
const PORT = 4794;
const NOTES = Number(process.env.PERF_NOTES ?? 2000);
const BIG_LINES = 8000;

/** Budgets (ms unless noted). Measured values on the owner's Windows PC are in HANDOVER. */
const BUDGET = {
  startJsKB: 610, // 591 since searching in a note loads once the page is up (it was 603)
  listShown: 2500,
  listRows: 120, // note rows in the page at start-up (80 are made; it was every note)
  openBig: 1200,
  openSmall: 250,
  keyMainThread: 25, // main-thread time per typed character, small note (mostly the browser itself)
  keyBigExtra: 12, // how much more each character costs in an 8,000-line note
  keySlowShare: 0.05, // share of key presses that took ≥ 50 ms to paint
  scrollLongestFrame: 120,
  search: 600,
  serverList: 60,
  serverSave: 60,
  saveElsewhere: 40, // this window's main thread after a save elsewhere: 22-25 ms (29-35 ms plus a 420 KB list fetch before the list was patched)
  musicScan: 8_000, // first read of MUSIC_TRACKS files (was 9.8 s before the parallel scan)
  musicRescan: 2_500, // nothing changed: from the cache
  musicOpenSongs: 400, // was 2.4 s before rows were made as they scroll near
  musicOpenAlbums: 400,
  musicSearch: 400,
  musicServerList: 30,
  ideTreeShown: 2500, // IDE mode on: the tree drawn after a reload (2,000 notes too)
  ideOpenProject: 600, // open a 3,000-file outside folder in the tree (first time: the server lists it)
  ideFindInFiles: 900, // a word in one file of 3,000 (250 ms of it is the typing pause)
  ideFindAgain: 600, // another word: file text is in memory now
  ideQuickOpen: 300, // Ctrl+P, type a file name from the outside folder
  ideSaveElsewhere: 40, // this window's main thread after a file in the project is saved elsewhere
};
const PROJECT_FILES = Number(process.env.PERF_PROJECT ?? 3_000);
const MUSIC_TRACKS = Number(process.env.PERF_TRACKS ?? 10_000);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "notes-perf-"));
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  NOTES_APP_CONFIG_DIR: path.join(root, "c"),
  NOTES_APP_DATA_DIR: path.join(root, "d"),
  NOTES_HOTKEYS_HELPER: "off", // never take the music keys from the rest of the PC
  NOTES_VOLUME_HELPER: "off", // nor read its volume
};
fs.writeFileSync(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = T\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n");
const repo = path.join(root, "notes");
fs.mkdirSync(path.join(repo, "Home"), { recursive: true });
execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env });

// --- a big folder: NOTES ordinary notes and one very long one -------------------
const words = "alpha beta gamma delta sync merge branch pane buffer cursor editor theme folder note title link search index".split(" ");
let seed = 7;
const rand = (n) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
const sentence = (n) => Array.from({ length: n }, () => words[rand(words.length)]).join(" ");
const pad = (n) => String(n).padStart(4, "0");
for (let i = 0; i < NOTES; i++) {
  const body = [`# Note ${i} ${sentence(3)}`, "", sentence(30), "", `- [ ] ${sentence(5)}`, `- see [[Note ${(i * 7) % NOTES} x]]`, "", sentence(60)].join("\n");
  const name = `Home/20261101-${pad(Math.floor(i / 60))}${pad(i % 60).slice(2)}-note-${i}.md`;
  fs.writeFileSync(path.join(repo, name), body + "\n");
}
const BIG = "Home/20261201-120000-big.md";
{
  const lines = ["# Big note", ""];
  for (let i = 0; lines.length < BIG_LINES; i++) {
    if (i % 40 === 0) lines.push(`## Section ${i / 40}`, "");
    else if (i % 97 === 0) lines.push("```python", "def f(x):", "    return x * 2", "```");
    else if (i % 13 === 0) lines.push(`- [x] done ${sentence(6)} [[Note ${i % NOTES} y]] PROJ-REQ-${i}`);
    else lines.push(`${sentence(14)} **${words[i % words.length]}** _${words[(i + 3) % words.length]}_ \`code\``);
  }
  fs.writeFileSync(path.join(repo, BIG), lines.join("\n") + "\n");
}
// --- a big music library: MUSIC_TRACKS tiny tagged WAVs (artist/album/song) -----
const MUSIC = path.join(root, "music");
{
  const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const chunk = (id, body) => Buffer.concat([Buffer.from(id, "latin1"), u32(body.length), body, body.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0)]);
  const wav = (tags) => {
    const info = Object.entries(tags).map(([k, v]) => chunk(k, Buffer.from(v + "\0")));
    const body = Buffer.concat([Buffer.from("WAVE"), chunk("fmt ", Buffer.concat([u16(1), u16(1), u32(8000), u32(16000), u16(2), u16(16)])), chunk("LIST", Buffer.concat([Buffer.from("INFO"), ...info])), chunk("data", Buffer.alloc(320))]);
    return Buffer.concat([Buffer.from("RIFF"), u32(body.length), body]);
  };
  for (let i = 0; i < MUSIC_TRACKS; i++) {
    const artist = `Artist ${Math.floor(i / 50)} ${words[Math.floor(i / 50) % words.length]}`;
    const album = `Album ${Math.floor(i / 10)} ${words[Math.floor(i / 10) % words.length]}`;
    const dir = path.join(MUSIC, artist, album);
    if (i % 10 === 0) fs.mkdirSync(dir, { recursive: true });
    const title = `Song ${i} ${sentence(2)}`;
    fs.writeFileSync(path.join(dir, `${String((i % 10) + 1).padStart(2, "0")} - ${title}.wav`), wav({ INAM: title, IART: artist, IPRD: album, ITRK: String((i % 10) + 1) }));
  }
}
// --- a big code project outside the notes (IDE mode): PROJECT_FILES files in folders of 20 ---
const PROJECT = path.join(root, "project");
for (let i = 0; i < PROJECT_FILES; i++) {
  const dir = path.join(PROJECT, `pkg${Math.floor(i / 400)}`, `mod${Math.floor(i / 20)}`);
  if (i % 20 === 0) fs.mkdirSync(dir, { recursive: true });
  const lines = [`// file ${i}`, `export function f${i}(x: number): number {`];
  for (let j = 0; j < 40; j++) lines.push(`  // ${sentence(8)}`);
  if (i === Math.floor(PROJECT_FILES * 0.77)) lines.push("  // zebracorn marks the spot");
  if (i === Math.floor(PROJECT_FILES * 0.31)) lines.push("  // quokkaline too");
  lines.push("  return x;", "}");
  fs.writeFileSync(path.join(dir, `unit${i}.ts`), lines.join("\n") + "\n");
}
fs.mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn(process.execPath, [...(process.env.SERVER_PROF ? ["--cpu-prof", "--cpu-prof-dir=" + SHOTS] : []), "dist/server.js", "--repo", repo, "--port", String(PORT), "--no-sync"], { env, stdio: ["ignore", "pipe", "pipe"] });
let log = "";
server.stdout.on("data", (d) => (log += d));
server.stderr.on("data", (d) => (log += d));
for (let i = 0; i < 300 && !log.includes("open:"); i++) await sleep(100);

const profileDir = path.join(root, "profile");
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  userDataDir: profileDir,
  args: ["--no-sandbox", "--no-proxy-server", "--window-size=1280,800"],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 800 });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
const cdp = await page.createCDPSession();
await cdp.send("Performance.enable");
const taskMs = async () => (await cdp.send("Performance.getMetrics")).metrics.find((m) => m.name === "TaskDuration").value * 1000;

const results = [];
const record = (name, value, budget, unit = "ms") => {
  results.push({ name, value, budget, unit, ok: value <= budget });
  console.log(`- ${name.padEnd(42)} ${String(Math.round(value * 100) / 100).padStart(8)} ${unit.padEnd(3)} (budget ${budget})`);
};
const waitFor = async (fn, what, ms = 30_000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
};
/** Time from running `act` in the page until `done` is true, measured in the page (rAF after done). */
const timeInPage = (act, done) =>
  page.evaluate(
    (actSrc, doneSrc) =>
      new Promise((resolve) => {
        const act = new Function(actSrc);
        const done = new Function(doneSrc);
        const t0 = performance.now();
        act();
        const tick = () => (done() ? requestAnimationFrame(() => resolve(performance.now() - t0)) : requestAnimationFrame(tick));
        tick();
      }),
    act,
    done,
  );

let failed = false;
try {
  // Start-up: a fresh profile, so nothing comes from the service worker's cache.
  await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
  await waitFor(() => page.evaluate(() => performance.getEntriesByName("notes:list-shown").length > 0), "note list");
  await page.waitForSelector(".note-item");
  record("note list shown after load (2,000 notes)", await page.evaluate(() => performance.getEntriesByName("notes:list-shown")[0].startTime), BUDGET.listShown);
  // What loaded before the list showed (opening the restored note may fetch a code-block parser after that).
  const jsBytes = await page.evaluate(() => {
    const shown = performance.getEntriesByName("notes:list-shown")[0].startTime;
    return performance.getEntriesByType("resource").filter((r) => r.name.endsWith(".js") && r.startTime <= shown).reduce((a, r) => a + r.decodedBodySize, 0);
  });
  record("start-up JavaScript", jsBytes / 1024, BUDGET.startJsKB, "KB");
  if (jsBytes / 1024 > BUDGET.startJsKB) console.log(await page.evaluate(() => performance.getEntriesByType("resource").filter((r) => r.name.endsWith(".js")).map((r) => `${r.name} ${r.initiatorType} ${r.decodedBodySize}`).join(" | ")));

  // The list has rows only for the notes near the view; the rest are made as it is scrolled.
  const listRows = () => page.$$eval(".note-list .note-item", (els) => els.length);
  record("note rows made at start-up", await listRows(), BUDGET.listRows, "");
  assert.equal(await page.$eval(".note-count", (e) => e.textContent), String(NOTES + 1), "the count is of every note");
  const tall = await page.$eval(".note-list", (e) => e.scrollHeight / e.clientHeight);
  assert.ok(tall > 20, `the scrollbar stands for the whole list (${tall.toFixed(1)} screens)`);
  // Drag the scrollbar to the end: the last notes are there, and every row in between.
  await page.$eval(".note-list", (e) => (e.scrollTop = e.scrollHeight));
  await waitFor(async () => (await listRows()) === NOTES + 1, "every row made after scrolling to the end");
  assert.equal(await page.$(".note-list-more"), null, "no spacer once every row is made");
  // Back at the top, the next redraw lets the far rows go again.
  await page.$eval(".note-list", (e) => (e.scrollTop = 0));
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".note-item");
  assert.equal(await listRows(), 80);
  // Arrow keys from the search box walk past the last row made: the next ones are made as the cursor reaches them.
  await page.focus(".search-input");
  for (let i = 0; i < 85; i++) await page.keyboard.press("ArrowDown");
  const cursorAt = await page.$$eval(".note-list .note-item", (els) => els.findIndex((e) => e.classList.contains("cursor")));
  assert.equal(cursorAt, 84, "the cursor went on past the 80th row");
  assert.ok((await listRows()) > 80);
  // Up from the first row goes round to the very last note.
  for (let i = 0; i < 85; i++) await page.keyboard.press("ArrowUp");
  assert.equal(await page.$$eval(".note-list .note-item", (els) => [els.length, els.findIndex((e) => e.classList.contains("cursor"))].join()), `${NOTES + 1},${NOTES}`, "round to the last note");
  await page.$eval(".note-list", (e) => (e.scrollTop = 0));
  await page.$eval(".search-input", (e) => e.blur());

  // Opening notes. The first open also warms up the editor code paths.
  await page.waitForSelector(`.note-item[data-path="${BIG}"]`);
  const small = await page.$$eval(".note-item", (els) => els.slice(3, 13).map((e) => e.dataset.path));
  await page.click(`.note-item[data-path="${small[0]}"]`);
  await page.waitForSelector(".pane.active .cm-content");
  const smallTimes = [];
  for (const p of small.slice(1)) {
    smallTimes.push(
      await timeInPage(
        `document.querySelector('.note-item[data-path="${p}"]').click()`,
        `return document.querySelector('.pane.active .pane-title').title === ${JSON.stringify(p)} && document.querySelector('.pane.active .cm-line')`,
      ),
    );
  }
  smallTimes.sort((a, b) => a - b);
  record("open a note (median of 9)", smallTimes[4], BUDGET.openSmall);
  record("open an 8,000-line note", await timeInPage(
    `document.querySelector('.note-item[data-path="${BIG}"]').click()`,
    `return document.querySelector('.pane.active .pane-title').textContent === "Big note" && document.querySelectorAll('.pane.active .cm-line').length > 10`,
  ), BUDGET.openBig);

  // Typing: the same text into a small note and into the middle of the big one.
  // Main-thread time per character includes the browser's own work for each key
  // (in headless Chrome that's most of it), so the small note is the reference and
  // the big note's extra cost is what the app adds for a long document.
  const typeHere = async (label) => {
    await page.evaluate(() => {
      const sc = document.querySelector(".pane.active .cm-scroller");
      sc.scrollTop = sc.scrollHeight / 2;
    });
    await sleep(300);
    const mid = await page.evaluateHandle(() => {
      const sc = document.querySelector(".pane.active .cm-scroller").getBoundingClientRect();
      const lines = [...document.querySelectorAll(".pane.active .cm-line")];
      return lines.find((l) => l.getBoundingClientRect().top > sc.top + sc.height / 2) ?? lines[lines.length - 1];
    });
    const mb = await mid.boundingBox();
    await page.mouse.click(mb.x + mb.width - 2, mb.y + 4);
    await page.keyboard.press("End");
    await sleep(300);
    await page.evaluate(() => {
      window.__keys = [];
      new PerformanceObserver((l) => {
        for (const e of l.getEntries()) if (e.name === "keydown") window.__keys.push(e.duration);
      }).observe({ type: "event", durationThreshold: 16 });
    });
    const profiling = process.env.PROFILE && label === "big";
    if (profiling) {
      await cdp.send("Profiler.enable");
      await cdp.send("Profiler.start");
    }
    if (process.env.TRACE && label === "big") await page.tracing.start({ path: path.join(SHOTS, "perf-typing.trace.json"), categories: ["devtools.timeline", "disabled-by-default-devtools.timeline"] });
    const text = " the quick brown fox jumps over the lazy dog [[Note 5 x]] and **bold** text".repeat(3);
    const before = await taskMs();
    await page.keyboard.type(text, { delay: 8 });
    await sleep(900); // autosave fires 0.6 s after the last key: count it too
    const spent = (await taskMs()) - before;
    if (process.env.TRACE && label === "big") await page.tracing.stop();
    if (profiling) {
      const { profile } = await cdp.send("Profiler.stop");
      const out = path.join(SHOTS, "perf-typing.cpuprofile");
      fs.writeFileSync(out, JSON.stringify(profile));
      console.log(`  CPU profile: ${out}`);
    }
    const slow = await page.evaluate(() => window.__keys.filter((d) => d >= 50).length);
    await waitFor(() => page.evaluate(() => document.querySelector(".pane.active .dirty-dot")?.classList.contains("clean")), "saved", 10_000);
    return { perChar: spent / text.length, slowShare: slow / text.length };
  };
  await page.click(`.note-item[data-path="${small[1]}"]`);
  await waitFor(() => page.evaluate((p) => document.querySelector(".pane.active .pane-title").title === p, small[1]), "small note");
  const smallType = await typeHere("small");
  record("main thread per typed character (small note)", smallType.perChar, BUDGET.keyMainThread);
  await page.click(`.note-item[data-path="${BIG}"]`);
  await waitFor(() => page.evaluate(() => document.querySelector(".pane.active .pane-title").textContent === "Big note"), "big note");
  const bigType = await typeHere("big");
  record("  extra per character in an 8,000-line note", Math.max(0, bigType.perChar - smallType.perChar), BUDGET.keyBigExtra);
  record("key presses ≥ 50 ms to paint (share)", Math.max(smallType.slowShare, bigType.slowShare), BUDGET.keySlowShare, "");

  // Scrolling the big note with the wheel: the longest gap between frames.
  const box = await (await page.$(".pane.active .cm-scroller")).boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.evaluate(() => {
    window.__frames = [];
    const loop = (t) => {
      window.__frames.push(t);
      if (window.__frames.length < 2000) requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  });
  for (let i = 0; i < 60; i++) {
    await page.mouse.wheel({ deltaY: i < 40 ? 400 : -600 });
    await sleep(16);
  }
  await sleep(300);
  const gap = await page.evaluate(() => {
    const f = window.__frames.slice();
    window.__frames.length = 2000; // stop the loop
    let max = 0;
    for (let i = 1; i < f.length; i++) max = Math.max(max, f[i] - f[i - 1]);
    return max;
  });
  record("longest frame while wheel-scrolling", gap, BUDGET.scrollLongestFrame);

  // Search box: type a word, wait for results.
  await page.click(".search-input");
  record("search results after typing", await timeInPage(
    `const i = document.querySelector('.search-input'); i.value = 'merge branch'; i.dispatchEvent(new Event('input', { bubbles: true }))`,
    `return document.querySelector('.note-list mark, .note-item mark')`,
  ), BUDGET.search);

  // Server timings, from its own diagnostics (median per route).
  for (let i = 0; i < 10; i++) await page.evaluate(() => fetch("/api/notes").then((r) => r.json()));
  const diag = await page.evaluate(() => fetch("/api/diagnostics").then((r) => r.json()));
  const avg = (route) => diag.timings.find((t) => t.name === route)?.avgMs ?? NaN;
  record("server: list notes (average)", avg("GET /api/notes"), BUDGET.serverList);
  record("server: save a note (average)", avg("PUT /api/note"), BUDGET.serverSave);

  // A save from somewhere else (another window, the phone): what it costs this window's
  // main thread, beyond what the same time costs when idle. Median of 5.
  await page.evaluate(() => {
    const i = document.querySelector(".search-input"); // back to the plain list
    i.value = "";
    i.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await sleep(300);
  const base = `http://localhost:${PORT}`;
  const headers = { "Content-Type": "application/json", "X-Notes-App": "1" };
  const other = small[6];
  const quiet = async () => {
    const t = await taskMs();
    await sleep(1000);
    return (await taskMs()) - t;
  };
  const listFetches = () => page.evaluate(() => performance.getEntriesByType("resource").filter((r) => new URL(r.name).pathname === "/api/notes").length);
  const fetchedBefore = await listFetches();
  const saveCosts = [];
  if (process.env.PROFILE) { await cdp.send("Profiler.enable"); await cdp.send("Profiler.start"); }
  for (let i = 0; i < 5; i++) {
    const note = await (await fetch(`${base}/api/note?path=${encodeURIComponent(other)}`)).json();
    const idle = await quiet();
    const before = await taskMs();
    const res = await fetch(`${base}/api/note`, { method: "PUT", headers, body: JSON.stringify({ path: other, text: `${note.text}\nsaved elsewhere ${i}`, baseHash: note.hash }) });
    assert.equal(res.status, 200);
    await sleep(1000);
    saveCosts.push(Math.max(0, (await taskMs()) - before - idle));
  }
  if (process.env.PROFILE) {
    const { profile } = await cdp.send("Profiler.stop");
    const out = path.join(SHOTS, "perf-save-elsewhere.cpuprofile");
    fs.writeFileSync(out, JSON.stringify(profile));
    console.log(`  CPU profile: ${out}`);
  }
  // The event carries the saved note: the list is patched, not fetched again, and shows it first.
  assert.equal(await listFetches(), fetchedBefore, "no list refetch after a save elsewhere");
  assert.equal(await page.$eval(".note-item", (e) => e.dataset.path), other, "saved note first");
  saveCosts.sort((a, b) => a - b);
  record("main thread after a save elsewhere", saveCosts[2], BUDGET.saveElsewhere);

  // Music: the server reads a big library, then the library view opens on it.
  const musicIdle = () => waitFor(() => page.evaluate(() => fetch("/api/music").then((r) => r.json()).then((l) => !l.scanning && l.tracks.length)), "music scan", 120_000);
  let t0 = Date.now();
  const put = await page.evaluate((folder) => fetch("/api/settings", { method: "PUT", headers: { "Content-Type": "application/json", "X-Notes-App": "1" }, body: JSON.stringify({ musicFolders: [folder] }) }).then((r) => r.status), MUSIC);
  assert.equal(put, 200);
  assert.equal(await musicIdle(), MUSIC_TRACKS, "every song found");
  record(`music: first scan (${MUSIC_TRACKS.toLocaleString("en")} songs)`, Date.now() - t0, BUDGET.musicScan);
  t0 = Date.now();
  await page.evaluate(() => fetch("/api/music/rescan", { method: "POST", headers: { "Content-Type": "application/json", "X-Notes-App": "1" }, body: "{}" }));
  await musicIdle();
  record("music: rescan, nothing changed", Date.now() - t0, BUDGET.musicRescan);
  for (let i = 0; i < 10; i++) await page.evaluate(() => fetch("/api/music").then((r) => r.json()));
  const diag2 = await page.evaluate(() => fetch("/api/diagnostics").then((r) => r.json()));
  record("server: music library (average)", diag2.timings.find((t) => t.name === "GET /api/music")?.avgMs ?? NaN, BUDGET.musicServerList);

  await page.evaluate(() => {
    const a = JSON.parse(localStorage.getItem("notes-app:appearance:v1") ?? "{}");
    localStorage.setItem("notes-app:appearance:v1", JSON.stringify({ ...a, music: true, musicView: "songs", musicSort: "title" }));
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".music-btn:not([hidden])");
  await waitFor(() => page.$eval(".now-playing .np-title", (e) => e.textContent === "Nothing playing").catch(() => false), "music library loaded");
  await sleep(500);
  record("music: open the library on Songs", await timeInPage(`document.querySelector('.music-btn').click()`, `return document.querySelector('.music-view:not([hidden]) .music-track')`), BUDGET.musicOpenSongs);
  record("music: switch to Albums", await timeInPage(`document.querySelector('.music-tabs [data-view="albums"]').click()`, `return document.querySelector('.music-view .music-card')`), BUDGET.musicOpenAlbums);
  await page.click('.music-tabs [data-view="songs"]');
  await page.waitForSelector(".music-track");
  await sleep(300);
  const song = Math.floor(MUSIC_TRACKS * 0.4321); // a song that exists at any PERF_TRACKS
  record("music: search songs", await timeInPage(
    `const i = document.querySelector('.music-search'); i.value = 'song ${song}'; i.dispatchEvent(new Event('input', { bubbles: true }))`,
    `const r = document.querySelector('.music-track .mt-title'); return r && r.textContent.startsWith('Song ${song} ')`,
  ), BUDGET.musicSearch);
  const nodes = await page.evaluate(() => document.querySelectorAll(".music-view *").length);
  console.log(`  (music view: ${nodes} elements after the search)`);

  // IDE mode: a 3,000-file project folder outside the notes.
  const H = { "Content-Type": "application/json", "X-Notes-App": "1" };
  const proj = await (await fetch(`http://localhost:${PORT}/api/outside`, { method: "POST", headers: H, body: JSON.stringify({ path: PROJECT }) })).json();
  await page.evaluate(() => {
    const a = JSON.parse(localStorage.getItem("notes-app:appearance:v1") ?? "{}");
    localStorage.setItem("notes-app:appearance:v1", JSON.stringify({ ...a, music: false }));
    localStorage.setItem("notes-app:ide:v1", "1");
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".tree .tree-outside");
  record("IDE: tree shown after load", await page.evaluate(() => performance.now()), BUDGET.ideTreeShown);
  await sleep(500);
  record(`IDE: open a ${PROJECT_FILES.toLocaleString("en")}-file outside folder`, await timeInPage(
    `document.querySelector('.tree-outside').click()`,
    `return document.querySelector('.tree-dir[data-key="o:${proj.id}:pkg0"]')`,
  ), BUDGET.ideOpenProject);
  await page.click('.explorer-tabs [data-tab="search"]');
  await page.waitForSelector(".find-panel:not([hidden]) .find-query");
  record("IDE: find in files (first search)", await timeInPage(
    `const i = document.querySelector('.find-query'); i.value = 'zebracorn'; i.dispatchEvent(new Event('input', { bubbles: true }))`,
    `return document.querySelector('.find-file[data-path*="unit${Math.floor(PROJECT_FILES * 0.77)}.ts"]')`,
  ), BUDGET.ideFindInFiles);
  record("IDE: find in files again", await timeInPage(
    `const i = document.querySelector('.find-query'); i.value = 'quokkaline'; i.dispatchEvent(new Event('input', { bubbles: true }))`,
    `return document.querySelector('.find-file[data-path*="unit${Math.floor(PROJECT_FILES * 0.31)}.ts"]')`,
  ), BUDGET.ideFindAgain);
  await page.click('.explorer-tabs [data-tab="files"]');
  const qname = `unit${Math.floor(PROJECT_FILES * 0.55)}.ts`;
  await page.keyboard.down("Control");
  await page.keyboard.press("p");
  await page.keyboard.up("Control");
  await page.waitForSelector(".switcher-backdrop:not([hidden]) .switcher-input");
  record("IDE: quick open a project file", await timeInPage(
    `const i = document.querySelector('.switcher-input'); i.value = '${qname}'; i.dispatchEvent(new Event('input', { bubbles: true }))`,
    `const r = document.querySelector('.switcher-row.cursor'); return r && r.textContent.includes('${qname}')`,
  ), BUDGET.ideQuickOpen);
  await page.keyboard.press("Escape");
  // A file in the project saved elsewhere (another window): patched in, nothing refetched.
  const projFetches = () => page.evaluate(() => performance.getEntriesByType("resource").filter((r) => ["/api/outside/files", "/api/outside/folders", "/api/files", "/api/folders", "/api/notes"].includes(new URL(r.name).pathname)).length);
  const ideFetchedBefore = await projFetches();
  const target = `@${proj.id}/pkg0/mod0/unit3.ts`;
  const ideCosts = [];
  for (let i = 0; i < 5; i++) {
    const note = await (await fetch(`http://localhost:${PORT}/api/note?path=${encodeURIComponent(target)}`)).json();
    const t = await taskMs();
    await sleep(1000);
    const idle = (await taskMs()) - t;
    const before = await taskMs();
    const res = await fetch(`http://localhost:${PORT}/api/note`, { method: "PUT", headers: H, body: JSON.stringify({ path: target, text: `${note.text}// saved elsewhere ${i}\n`, baseHash: note.hash }) });
    assert.equal(res.status, 200);
    await sleep(1000);
    ideCosts.push(Math.max(0, (await taskMs()) - before - idle));
  }
  assert.equal(await projFetches(), ideFetchedBefore, "no list or tree refetch after a save in IDE mode");
  ideCosts.sort((a, b) => a - b);
  record("IDE: main thread after a project file is saved elsewhere", ideCosts[2], BUDGET.ideSaveElsewhere);
  await page.screenshot({ path: path.join(SHOTS, "perf-ide.png") });

  assert.deepEqual(errors, [], "page errors");
} catch (e) {
  failed = true;
  console.error(e);
  console.error(log.slice(-2000));
} finally {
  await browser.close();
  if (process.env.SERVER_PROF) { await fetch(`http://localhost:${PORT}/api/shutdown`, { method: "POST", headers: { "X-Notes-App": "1", "X-Notes-Control": fs.readFileSync(path.join(env.NOTES_APP_DATA_DIR, `control-${PORT}.token`), "utf8").trim() } }).catch(() => undefined); await sleep(3000); }
  server.kill();
  // Let it finish shutting down (it writes its last log line) before removing its folders.
  if (server.exitCode === null && server.signalCode === null) await new Promise((r) => server.once("exit", r));
  await sleep(300);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
fs.writeFileSync(path.join(SHOTS, "perf.json"), JSON.stringify(results, null, 2));
const over = results.filter((r) => !r.ok);
if (over.length) {
  console.error(`\nOver budget: ${over.map((r) => `${r.name} ${Math.round(r.value)} > ${r.budget}`).join("; ")}`);
  process.exit(1);
}
if (failed) process.exit(1);
console.log("\nperf: all within budget");
