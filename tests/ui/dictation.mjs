// Dictation end to end in a real browser: a stand-in microphone (sound made up
// faster than real time) and a stand-in Whisper that can be slow, or fail. What
// matters most: words that trail behind the speaker land in the right place, in
// order, whatever happens to the window meanwhile. Part of npm run test:ui
// (on a PC without Chrome, FIREFOX=<the firefox program> in front). Not on
// Windows: the stand-in Whisper is a script.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";
import { launchOptions } from "./chrome.mjs";

if (process.platform === "win32") {
  console.log("dictation: skipped on Windows (its stand-in Whisper is a shell script)");
  process.exit(0);
}

const SHOTS = process.env.SHOTS ?? path.resolve("tests/ui/screenshots");
const PORT = 4789;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "notes-ui-dict-"));
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  NOTES_APP_CONFIG_DIR: path.join(root, "cfg"),
  NOTES_APP_DATA_DIR: path.join(root, "data"),
};
fs.writeFileSync(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = T\n\temail = t@example.com\n");
const repo = path.join(root, "notes");
const git = (...args) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const PLAN = "Home/20261223-090000-plan.md";
const OTHER = "Home/20261223-080000-other.md";
const THIRD = "Home/20261223-070000-third.md";
const PLAN_TEXT = "# Plan\n\nFirst part.\n\nLast part.\n";
fs.mkdirSync(path.join(repo, "Home"), { recursive: true });
fs.writeFileSync(path.join(repo, OTHER), "# Other\n\nNothing to do with it.\n");
fs.writeFileSync(path.join(repo, THIRD), "# Third\n\nAs it was.\n");
fs.writeFileSync(path.join(repo, PLAN), PLAN_TEXT);
git("init", "-q", "-b", "main");
git("add", "-A");
git("commit", "-q", "-m", "start");
fs.mkdirSync(SHOTS, { recursive: true });

// The stand-in: says which piece it heard (how loud it is), after `delay` seconds; fails while `fail` exists.
const whisper = path.join(root, "whisper-cli");
const runs = path.join(root, "runs");
const slow = (sec) => fs.writeFileSync(path.join(root, "delay"), String(sec));
slow(0);
fs.writeFileSync(runs, "");
fs.writeFileSync(
  path.join(root, "whisper.mjs"),
  `import fs from "node:fs";
const root = ${JSON.stringify(root)};
const wav = fs.readFileSync(process.argv[process.argv.indexOf("-f") + 1]);
let peak = 0;
for (let i = 44; i + 1 < wav.length; i += 2) peak = Math.max(peak, Math.abs(wav.readInt16LE(i)));
const n = Math.round((peak / 32768 - 0.2) / 0.05);
fs.appendFileSync(root + "/runs", n + "\\n");
await new Promise((r) => setTimeout(r, Number(fs.readFileSync(root + "/delay", "utf8")) * 1000));
if (fs.existsSync(root + "/fail")) { console.error("error: out of memory"); process.exit(1); }
console.log("[00:00:00.000 --> 00:00:16.000]   Piece " + n + ".");
`,
);
fs.writeFileSync(whisper, `#!/bin/sh\nexec "${process.execPath}" "${path.join(root, "whisper.mjs")}" "$@"\n`, { mode: 0o755 });
fs.writeFileSync(path.join(root, "ggml-test.bin"), "model");
const heard = () => fs.readFileSync(runs, "utf8").split("\n").filter(Boolean);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const server = spawn(process.execPath, ["dist/server.js", "--repo", repo, "--port", String(PORT), "--no-sync"], { env, stdio: ["ignore", "pipe", "pipe"] });
let log = "";
server.stdout.on("data", (d) => (log += d));
server.stderr.on("data", (d) => (log += d));
for (let i = 0; i < 200 && !log.includes("open:"); i++) await sleep(100);
const base = `http://localhost:${PORT}`;
const config = await fetch(`${base}/api/dictation/config`, {
  method: "PUT",
  headers: { "Content-Type": "application/json", "X-Notes-App": "1" },
  body: JSON.stringify({ whisperPath: whisper, whisperModel: path.join(root, "ggml-test.bin"), language: "en" }),
}).then((r) => r.json());
assert.equal(config.problem, null);

const browser = await puppeteer.launch(launchOptions());
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 800 });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));

// The microphone: window.__speak(n) is 16 s of speech as loud as n, then a pause, all at once.
await page.evaluateOnNewDocument(() => {
  localStorage.setItem("notes-app:appearance:v1", JSON.stringify({ ...JSON.parse(localStorage.getItem("notes-app:appearance:v1") ?? "{}"), dictation: true }));
  let node = null;
  const part = () => ({ connect() {}, disconnect() {}, gain: { value: 1 } });
  window.AudioContext = class {
    sampleRate = 16000;
    destination = part();
    createMediaStreamSource = part;
    createGain = part;
    createScriptProcessor = () => (node = { ...part(), onaudioprocess: null });
    close = async () => undefined;
  };
  window.__mic = 0;
  const media = { getUserMedia: async () => (window.__mic++, { getTracks: () => [{ stop: () => window.__mic-- }] }) };
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, get: () => media });
  window.__speak = (n) => {
    const block = (level) => {
      const d = new Float32Array(4000).map((_, i) => (i % 2 ? level : -level));
      node.onaudioprocess({ inputBuffer: { getChannelData: () => d } });
    };
    for (let i = 0; i < 64; i++) block(i % 8 === 7 ? 0.003 : 0.2 + n * 0.05); // a breath every 2 s
    for (let i = 0; i < 4; i++) block(0.003);
  };
});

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
    await sleep(60);
  }
};
const plan = () => fs.readFileSync(path.join(repo, PLAN), "utf8");
const bar = () =>
  page.$eval(".dict-bar", (b) => ({
    hidden: b.hidden,
    state: b.querySelector(".dict-state").textContent,
    text: b.querySelector(".dict-text").textContent,
    buttons: [...b.querySelectorAll("button")].filter((x) => !x.hidden).map((x) => x.textContent),
  })).catch(() => ({ hidden: true, state: "", text: "", buttons: [] }));
const press = (label) => page.evaluate((l) => [...document.querySelectorAll(".dict-bar button")].find((b) => !b.hidden && b.textContent === l).click(), label);
const title = () => page.$eval(".pane.active .pane-title", (e) => e.textContent);
const show = async (name) => {
  await page.evaluate((n) => [...document.querySelectorAll(".note-list .note-item")].find((e) => e.textContent.includes(n)).click(), name);
  await waitFor(async () => (await title()) === name, `${name} open`);
};
/** The cursor at the end of the line holding `text`. */
const cursorAfter = async (text) => {
  const at = await page.evaluate((t) => {
    const line = [...document.querySelectorAll(".pane.active .cm-line")].find((l) => l.textContent.includes(t));
    const r = line.getBoundingClientRect();
    return { x: r.left + 4, y: r.top + r.height / 2 };
  }, text);
  await page.mouse.click(at.x, at.y);
  await page.keyboard.press("End");
};
const mic = async (on) => {
  await page.click('.pane.active button[aria-label="Dictate"]');
  await waitFor(() => page.evaluate((v) => window.__mic === v, on ? 1 : 0), on ? "the microphone on" : "the microphone off");
  if (on) await waitFor(async () => (await bar()).state === "Listening", "listening");
};
const speak = (...pieces) => page.evaluate((ps) => ps.forEach((n) => window.__speak(n)), pieces);
/** Nothing left waiting, on the screen or on the disk. */
const settled = async () => {
  await waitFor(async () => (await bar()).hidden, async () => `the bar to go (${JSON.stringify(await bar())})`);
  await waitFor(
    () =>
      page.evaluate(async () => {
        if (localStorage.getItem("notes-app:dictation-waiting:v1")) return false;
        const db = await new Promise((r) => (indexedDB.open("notes-app-dictation", 1).onsuccess = (e) => r(e.target.result)));
        const n = await new Promise((r) => (db.transaction("audio").objectStore("audio").count().onsuccess = (e) => r(e.target.result)));
        db.close();
        return n === 0;
      }),
    "the recording deleted",
  );
};
const load = async () => {
  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('.pane.active button[aria-label="Dictate"]:not([hidden])');
};

let failed = false;
try {
  await load();

  await step("words go in where the cursor was, as they're said", async () => {
    await show("Plan");
    await cursorAfter("First part.");
    await mic(true);
    await speak(1, 2);
    await waitFor(() => plan().includes("First part. Piece 1. Piece 2.\n\nLast part."), () => `the words in place (${plan()})`);
    assert.equal((await bar()).text, "Words appear after each pause.");
    await mic(false);
    await settled();
  });

  await step("a note only opened, not clicked in: words go to its end, not before its title", async () => {
    await show("Third");
    await mic(true);
    await speak(1);
    await mic(false);
    await settled();
    await waitFor(() => fs.readFileSync(path.join(repo, THIRD), "utf8") === "# Third\n\nAs it was.\nPiece 1.", () => fs.readFileSync(path.join(repo, THIRD), "utf8"));
    await show("Plan");
  });

  await step("slower than speech: says how far behind, and catches up after Stop with another note open", async () => {
    slow(0.7);
    await cursorAfter("First part.");
    await mic(true);
    await speak(3, 4, 5, 6);
    await waitFor(async () => /^Words are 1 min behind/.test((await bar()).text), async () => `how far behind (${(await bar()).text})`);
    await shot("dictation-behind");
    await mic(false);
    await show("Other");
    const b = await bar();
    assert.deepEqual([b.state, b.buttons], ["Catching up", ["Pause"]]);
    assert.match(b.text, /of speech left$/);
    await shot("dictation-catching-up");
    await settled();
    await waitFor(() => plan().includes("First part. Piece 1. Piece 2. Piece 3. Piece 4. Piece 5. Piece 6.\n\nLast part."), () => `every piece, in place (${plan()})`);
    assert.equal(fs.readFileSync(path.join(repo, OTHER), "utf8"), "# Other\n\nNothing to do with it.\n");
  });

  await step("the window closed while catching up: the next one carries on, nothing lost or said twice", async () => {
    await show("Plan");
    await cursorAfter("Last part.");
    await mic(true);
    await speak(1, 2, 3);
    await mic(false);
    await waitFor(() => plan().includes("Last part. Piece 1."), "the first piece");
    await load();
    await waitFor(async () => (await bar()).state === "Catching up", "it to carry on by itself");
    await settled();
    await waitFor(() => plan().includes("Last part. Piece 1. Piece 2. Piece 3.\n"), () => `the rest (${plan()})`);
    assert.equal(plan().split("Last part.")[1].match(/Piece/g).length, 3);
  });

  await step("the window closed while recording: what was said is kept", async () => {
    await show("Plan");
    await cursorAfter("Last part.");
    await mic(true);
    await speak(7, 8);
    await waitFor(() => page.evaluate(() => localStorage.getItem("notes-app:dictation-waiting:v1") === "1"), "it on the disk");
    await load();
    await settled();
    await waitFor(() => plan().includes("Piece 3. Piece 7. Piece 8."), () => `both pieces (${plan()})`);
  });

  await step("a second recording started while the first catches up: each in its own place", async () => {
    await show("Plan");
    await cursorAfter("First part.");
    await mic(true);
    await speak(1, 2);
    await mic(false);
    await cursorAfter("Plan");
    await page.keyboard.press("ArrowDown");
    await mic(true);
    await speak(9);
    await mic(false);
    await settled();
    await waitFor(() => /^# Plan\nPiece 9\.\nFirst part\. .*Piece 6\. Piece 1\. Piece 2\.\n/.test(plan()), () => `both in place (${plan()})`);
  });

  await step("Transcribe after I stop: nothing runs while recording", async () => {
    slow(0);
    await page.keyboard.down("Control");
    await page.keyboard.down("Shift");
    await page.keyboard.press("KeyP");
    await page.keyboard.up("Shift");
    await page.keyboard.up("Control");
    await page.keyboard.type("Dictation: set up");
    await sleep(200);
    await page.keyboard.press("Enter");
    await page.waitForSelector(".dict-setup .dict-after");
    await waitFor(() => page.$eval(".dict-setup .dialog-status", (e) => e.textContent === "Whisper is ready."), "the dialog filled in");
    await page.click(".dict-setup .dict-after");
    await shot("dictation-setup");
    await page.click('.dict-setup button[type="submit"]');
    await waitFor(async () => !(await page.$(".dict-setup")), "saved");
    const before = heard().length;
    await cursorAfter("Last part.");
    await mic(true);
    await speak(4, 5);
    await sleep(600);
    assert.equal(heard().length, before, "Whisper left alone while recording");
    assert.equal((await bar()).text, "Words come after you stop.");
    await mic(false);
    await settled();
    await waitFor(() => plan().includes("Piece 8. Piece 4. Piece 5."), () => `its words (${plan()})`);
  });

  await step("Whisper failing: it stops, keeps the sound, and Try again finishes it", async () => {
    fs.writeFileSync(path.join(root, "fail"), "");
    await cursorAfter("Last part.");
    await mic(true);
    await speak(6);
    await mic(false);
    await waitFor(async () => (await bar()).state === "Transcribing stopped", "it to stop");
    const b = await bar();
    assert.match(b.text, /out of memory.*of speech is kept/);
    assert.deepEqual(b.buttons, ["Try again", "Discard"]);
    await shot("dictation-stopped");
    fs.rmSync(path.join(root, "fail"));
    await press("Try again");
    await settled();
    await waitFor(() => plan().includes("Piece 5. Piece 6."), () => `its words (${plan()})`);
  });

  await step("Pause and Discard: the rest is thrown away only when asked twice", async () => {
    slow(0.5);
    const before = plan();
    await cursorAfter("Last part.");
    await mic(true);
    await speak(1, 2, 3);
    await mic(false);
    await press("Pause");
    await waitFor(() => plan() !== before, "the piece in hand");
    await sleep(700);
    assert.equal(plan().length - before.length, " Piece 1.".length, "no more while paused");
    await press("Discard");
    assert.equal((await bar()).hidden, false, "not yet");
    await page.evaluate(() => [...document.querySelectorAll(".toast-action")].find((b) => b.textContent === "Throw it away").click());
    await settled();
    assert.equal(plan().length - before.length, " Piece 1.".length);
  });

  await step("the note deleted meanwhile: its words go to a new one", async () => {
    await show("Other");
    await cursorAfter("Nothing");
    await mic(true);
    await speak(1, 2);
    await mic(false);
    await show("Plan");
    fs.rmSync(path.join(repo, OTHER));
    await settled();
    const made = await waitFor(() => fs.readdirSync(path.join(repo, "Home")).find((f) => /-dictation\.md$/.test(f)), "the new note");
    await waitFor(() => fs.readFileSync(path.join(repo, "Home", made), "utf8").includes("Piece 2."), "the words in it");
  });

  assert.deepEqual(errors, []);
  console.log("dictation: all steps passed");
} catch (err) {
  failed = true;
  console.error(`\nFAILED: ${err.stack}`);
  await shot("dictation-failed").catch(() => undefined);
  console.error(log.slice(-1500));
} finally {
  await browser.close().catch(() => undefined);
  server.kill();
  await sleep(200);
  fs.rmSync(root, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}
