// Where to find Chrome/Chromium/Edge for the browser tests. CHROME=... wins.
// On a PC without Chrome, FIREFOX=<path to the firefox program> runs a suite in
// headless Firefox instead (suites that use launchOptions() below; Ubuntu's snap:
// FIREFOX=/snap/firefox/current/usr/lib/firefox/firefox, the program itself, not
// the /usr/bin/firefox wrapper).
import fs from "node:fs";
import path from "node:path";

const win = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]
  .filter(Boolean)
  .flatMap((d) => [path.join(d, "Google/Chrome/Application/chrome.exe"), path.join(d, "Microsoft/Edge/Application/msedge.exe")]);

export const CHROME =
  process.env.CHROME ??
  [
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ...win,
  ].find((p) => fs.existsSync(p));

/** What to give puppeteer.launch(): Chrome as always, or Firefox when FIREFOX names one. */
export const launchOptions = () =>
  process.env.FIREFOX
    ? { browser: "firefox", executablePath: process.env.FIREFOX, headless: true }
    : { executablePath: CHROME, headless: true, args: ["--no-sandbox", "--disable-gpu", "--no-proxy-server"] };
