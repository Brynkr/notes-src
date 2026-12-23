// Offline: with the server stopped, the app still opens (service worker),
// shows cached notes, keeps typing safe across reloads, and saves once the
// server is back. Run: npm run test:ui

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";
import { launchOptions } from "./chrome.mjs";

const SHOTS = process.env.SHOTS ?? path.resolve("tests/ui/screenshots");
const PORT = 4796;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "notes-offline-"));
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  NOTES_APP_CONFIG_DIR: path.join(root, "cfg"),
  NOTES_APP_DATA_DIR: path.join(root, "data"),
};
fs.writeFileSync(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = T\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n");
const repo = path.join(root, "notes");
fs.mkdirSync(repo);
execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env });
fs.writeFileSync(path.join(repo, "20261127-100000-first.md"), "# First\n\nOpened online.\n");
fs.writeFileSync(path.join(repo, "20261127-090000-second.md"), "# Second\n\nNever opened before going offline.\n");
fs.mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let server = null;
async function startServer() {
  server = spawn(process.execPath, ["dist/server.js", "--repo", repo, "--port", String(PORT), "--no-sync"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  server.stdout.on("data", (d) => (log += d));
  for (let i = 0; i < 200 && !log.includes("open:"); i++) await sleep(100);
}
async function stopServer() {
  const s = server;
  server = null;
  s.kill("SIGTERM");
  await new Promise((r) => s.once("exit", r));
}

await startServer();
const browser = await puppeteer.launch(launchOptions());
const page = await browser.newPage();
await page.setViewport({ width: 1100, height: 760 });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
const waitFor = async (fn, what, ms = 10000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
};
const step = async (name, fn) => {
  process.stdout.write(`- ${name} … `);
  await fn();
  console.log("ok");
};
const activeText = () => page.$eval(".pane.active .cm-content", (e) => e.innerText);
const second = path.join(repo, "Home", "20261127-090000-second.md"); // moved into Home/ at startup

try {
  await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });

  await step("service worker installs and caches every note", async () => {
    await page.waitForSelector(".pane .cm-content");
    await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller, { timeout: 10000 }).catch(async () => {
      await page.reload({ waitUntil: "domcontentloaded" }); // first load may finish before the worker takes control
      await page.waitForFunction(() => navigator.serviceWorker.controller, { timeout: 10000 });
    });
    await waitFor(
      () => page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem("notes-app:offline-warm:v1") ?? "{}")).length === 2),
      "cache warmed",
    );
  });

  await step("with the server stopped, the app opens and shows a never-opened note", async () => {
    await stopServer();
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(".note-item");
    // No connection is expected, not an error: quiet "offline" state.
    await page.waitForSelector(".sync-dot.offline");
    assert.match(await page.$eval(".sync-label", (e) => e.textContent), /Offline · saved on this device/);
    const items = await page.$$eval(".note-item .note-title", (els) => els.map((e) => e.textContent));
    assert.deepEqual(items.sort(), ["First", "Second"]);
    await page.click('.note-item[data-path="Home/20261127-090000-second.md"]');
    await waitFor(async () => (await activeText()).includes("Never opened before going offline"), "cached note");
    await page.screenshot({ path: path.join(SHOTS, "19-offline.png") });
  });

  await step("searching offline finds notes by title", async () => {
    await page.click(".search-input");
    await page.keyboard.type("secon");
    await waitFor(async () => (await page.$$eval(".note-item .note-name", (e) => e.map((x) => x.textContent))).join() === "Second", "the one with that title");
    assert.match(await page.$eval(".note-item .note-sub", (e) => e.textContent), /Offline: found by its title/);
    await page.keyboard.press("Escape");
    await waitFor(async () => (await page.$$(".note-item")).length === 2, "every note again");
  });

  await step("typing offline survives a reload", async () => {
    await page.click(".pane.active .cm-content");
    await page.keyboard.down("Control");
    await page.keyboard.press("End");
    await page.keyboard.up("Control");
    await page.keyboard.type("Written offline.");
    // Ctrl+S offline: the copy in this browser is written at once; no prompt, no error toast.
    await page.keyboard.down("Control");
    await page.keyboard.press("KeyS");
    await page.keyboard.up("Control");
    const stash = await page.evaluate(() => localStorage.getItem("notes-app:unsaved:v1") ?? "");
    assert.ok(stash.includes("Written offline."), "stashed immediately on Ctrl+S");
    await page.waitForSelector(".pane.active .dirty-dot.offline");
    await sleep(1200); // the save attempt fails quietly and will be retried
    assert.equal(await page.$(".toast"), null, "no toast while offline");
    assert.equal(await page.$(".sync-dot.error"), null, "not shown as an error");
    await page.screenshot({ path: path.join(SHOTS, "24-offline-saved.png") });
    assert.equal(fs.readFileSync(second, "utf8").includes("Written offline"), false);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.click('.note-item[data-path="Home/20261127-090000-second.md"]').catch(() => undefined);
    await waitFor(async () => (await activeText().catch(() => "")).includes("Written offline."), "stashed text shown after reload");
  });

  await step("when the server is back, the offline text is saved", async () => {
    await startServer();
    await waitFor(() => fs.readFileSync(second, "utf8").includes("Written offline."), "saved to disk", 30000);
    assert.equal(fs.readFileSync(second, "utf8"), "# Second\n\nNever opened before going offline.\nWritten offline.");
    await waitFor(() => page.evaluate(() => !localStorage.getItem("notes-app:unsaved:v1")), "stash cleared");
  });

  await step("a second window leaves this window's unsaved text for it to save (no conflict copy)", async () => {
    // Hold this window's saves, as on a slow connection.
    const held = [];
    const hold = (req) => (req.method() === "PUT" && req.url().endsWith("/api/note") ? held.push(req) : req.continue().catch(() => undefined));
    await page.setRequestInterception(true);
    page.on("request", hold);
    await page.click(".pane.active .cm-content");
    await page.keyboard.down("Control");
    await page.keyboard.press("End");
    await page.keyboard.up("Control");
    await page.keyboard.type(" Window one.");
    await page.keyboard.down("Control");
    await page.keyboard.press("KeyS");
    await page.keyboard.up("Control");
    await waitFor(() => held.length > 0, "the save is on its way");
    const stashed = () => page.evaluate(() => JSON.parse(localStorage.getItem("notes-app:unsaved:v1") ?? "[]"));
    assert.ok((await stashed()).some((e) => e.text.includes("Window one.") && e.owner), "stashed under this window's name");
    // Another window of the same browser starts up meanwhile.
    const other = await browser.newPage();
    await other.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
    await other.waitForSelector(".pane .cm-content");
    await sleep(1500);
    assert.equal(fs.readFileSync(second, "utf8").includes("Window one."), false, "the other window didn't push it");
    assert.equal(await other.$(".toast"), null, "nothing 'recovered' there");
    assert.ok((await stashed()).some((e) => e.text.includes("Window one.")), "still stashed");
    await other.close();
    page.off("request", hold);
    await page.setRequestInterception(false);
    for (const req of held) await req.continue().catch(() => undefined);
    await waitFor(() => fs.readFileSync(second, "utf8").includes("Window one."), "saved by its own window", 30000);
    assert.deepEqual(fs.readdirSync(path.dirname(second)).filter((f) => f.includes("conflict")), [], "no conflict copy");
    await waitFor(() => page.evaluate(() => !localStorage.getItem("notes-app:unsaved:v1")), "stash cleared");
  });

  assert.deepEqual(errors, [], "page errors");
  console.log("\nAll offline checks passed.");
} catch (err) {
  console.log("FAILED");
  console.error(err);
  await page.screenshot({ path: path.join(SHOTS, "failure-offline.png") }).catch(() => undefined);
  process.exitCode = 1;
} finally {
  await browser.close();
  if (server) await stopServer();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); // Windows: the browser may still hold files for a moment
}
