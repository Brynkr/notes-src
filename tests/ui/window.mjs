// End-to-end test of the Windows app window (dist/window/Notes.exe). Windows
// only; it opens a real window for a few seconds.
//
//   npm run test:window
//
// Starts it the way a pinned taskbar icon does (no arguments), drives the page
// through WebView2's debugging port, and uses port 4798 with temporary
// settings and notes, so it doesn't touch a running or installed Notes.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";

if (process.platform !== "win32") {
  console.log("The window test only runs on Windows.");
  process.exit(0);
}
const PORT = 4798;
const DEBUG = 9338;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "notes-window-test-"));
const app = path.join(tmp, "app");
const notes = path.join(tmp, "notes");
const shots = path.resolve("tests", "ui", "screenshots");
fs.cpSync("dist", app, { recursive: true });
fs.mkdirSync(path.join(tmp, "config"));
fs.mkdirSync(path.join(notes, "Home"), { recursive: true });
fs.writeFileSync(path.join(tmp, "config", "config.json"), JSON.stringify({ port: PORT, repoPath: notes, sync: false }));
const exe = path.join(app, "window", "Notes.exe");
fs.writeFileSync(path.join(app, "window", "window.cfg"), `program=${process.execPath}\r\narguments="${path.join(app, "server.js")}" launch --no-window\r\n`);
const env = {
  ...process.env,
  NOTES_APP_CONFIG_DIR: path.join(tmp, "config"),
  NOTES_APP_DATA_DIR: path.join(tmp, "data"),
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${DEBUG}`,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, what) => {
  if (!ok) throw new Error(`FAILED: ${what}`);
  console.log(`ok  ${what}`);
};
async function waitFor(fn, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
  }
  return null;
}
function start() {
  const child = spawn(exe, [], { env, stdio: "ignore" });
  child.done = new Promise((r) => child.on("exit", r));
  return child;
}
async function page() {
  const browser = await waitFor(() => puppeteer.connect({ browserURL: `http://127.0.0.1:${DEBUG}`, defaultViewport: null }));
  check(browser, "the window's page can be reached");
  const found = await waitFor(async () => (await browser.pages()).find((p) => p.url().startsWith(`http://localhost:${PORT}/`)));
  check(found, "the window shows the app");
  await found.waitForSelector(".cm-content, .note-list, #app > *", { timeout: 20_000 });
  return { browser, page: found };
}
const closeWindow = (child) => execFileSync("powershell", ["-NoProfile", "-Command", `[void](Get-Process -Id ${child.pid}).CloseMainWindow()`]);
// A hash of the window's own icon (WM_GETICON, ICON_BIG), to see it change.
const windowIcon = (child) =>
  execFileSync("powershell", [
    "-NoProfile",
    "-Command",
    `Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class W { [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, int m, IntPtr w, IntPtr l); }'
$h = [W]::SendMessage((Get-Process -Id ${child.pid}).MainWindowHandle, 0x7F, [IntPtr]1, [IntPtr]0)
if ($h -eq [IntPtr]::Zero) { 'none'; exit }
$ms = New-Object IO.MemoryStream
[System.Drawing.Icon]::FromHandle($h).ToBitmap().Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
[Convert]::ToBase64String([Security.Cryptography.MD5]::Create().ComputeHash($ms.ToArray()))`,
  ], { encoding: "utf8" }).trim();
const allNotes = () => fs.readdirSync(path.join(notes, "Home")).map((f) => fs.readFileSync(path.join(notes, "Home", f), "utf8")).join("\n");

let child;
try {
  check(await fetch(`http://127.0.0.1:${PORT}/`).then(() => false, () => true), `port ${PORT} is free`);
  child = start();
  let w = await page();
  check(true, "started with no arguments: the server was started for it");

  const second = start();
  check((await Promise.race([second.done, sleep(20_000).then(() => "running")])) === 0, "a second launch hands over to the open window");

  // Appearance → App icon: the window's icon follows.
  const initial = windowIcon(child);
  await w.page.click(".appearance-btn");
  await w.page.click('.ap-icon-choice[data-icon="fantail"]');
  const fantail = await waitFor(() => (windowIcon(child) !== initial ? windowIcon(child) : null), 10_000);
  check(fantail && fantail !== "none", "choosing the fantail icon changes the window's icon");
  // A recoloured drawing reaches the window too.
  await w.page.click('.ap-icon-choice[data-icon="violet"]');
  const violet = await waitFor(() => (windowIcon(child) !== fantail ? windowIcon(child) : null), 10_000);
  await w.page.$eval('[aria-label="Icon colour"]', (e) => {
    e.value = "120";
    e.dispatchEvent(new Event("change", { bubbles: true }));
  });
  check(await waitFor(() => ![violet, fantail].includes(windowIcon(child)), 10_000), "changing the icon's colour changes the window's icon");
  await w.page.click('.ap-icon-choice[data-icon="fantail"]');
  await waitFor(() => windowIcon(child) === fantail, 10_000);
  await w.page.keyboard.press("Escape");
  await w.page.keyboard.down("Control");
  await w.page.keyboard.press("n");
  await w.page.keyboard.up("Control");
  await sleep(500); // Ctrl+N asks for a title
  await w.page.keyboard.type("Window note");
  await w.page.keyboard.press("Enter");
  await w.page.waitForSelector(".cm-content", { timeout: 10_000 });
  await sleep(1000);
  await w.page.click(".cm-content");
  await w.page.keyboard.down("Control");
  await w.page.keyboard.press("End");
  await w.page.keyboard.up("Control");
  await w.page.evaluate(() => localStorage.setItem("window-test", "kept"));
  fs.mkdirSync(shots, { recursive: true });
  await w.page.screenshot({ path: path.join(shots, "window.png") });
  await w.page.keyboard.type("\ntyped just before closing");
  w.browser.disconnect();
  closeWindow(child);
  check((await Promise.race([child.done, sleep(15_000).then(() => "running")])) === 0, "closing the window ends it");
  check(await waitFor(() => allNotes().includes("typed just before closing"), 5000), "text typed just before closing was saved");

  child = start();
  w = await page();
  check((await w.page.evaluate(() => localStorage.getItem("window-test"))) === "kept", "the window's settings survive a restart");
  check(await waitFor(() => windowIcon(child) === fantail, 10_000), "the chosen icon comes back after a restart");
  w.browser.disconnect();
  closeWindow(child);
  await child.done;
  console.log("\nAll good: Notes window");
} catch (err) {
  console.error(err.message);
  const log = path.join(tmp, "data", "notes-app.log");
  if (fs.existsSync(log)) console.error(fs.readFileSync(log, "utf8"));
  process.exitCode = 1;
} finally {
  if (child && child.exitCode === null) child.kill();
  try {
    execFileSync(process.execPath, [path.join(app, "server.js"), "stop"], { env, stdio: "ignore" });
    await sleep(2000);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  } catch {
    /* Windows may still hold a file briefly */
  }
}
