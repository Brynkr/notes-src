// Opening the app's window. Each desktop has its own (desktop/: WebView2 on
// Windows, an app bundle on macOS, GTK + WebKitGTK on Linux); the fallback is a
// chromeless browser app window or the default browser.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface WindowSystem {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** Where server.js runs from (the portable exe: its data folder). */
  appDir: string;
  home: string;
  exists(file: string): boolean;
  /** Does `program args... --check` succeed, i.e. are the window's libraries there? */
  check(program: string, args: string[]): boolean;
}

export type NativeWindow = { command: [string, string[]] } | { problem: string } | null;

export const WINDOW_PACKAGES = "python3-gi gir1.2-gtk-3.0 gir1.2-webkit2-4.1";

/** This system's own window, why it can't run, or null if it wasn't built or installed. */
export function nativeWindow(url: string, sys: WindowSystem): NativeWindow {
  if (sys.platform === "win32") {
    const exe = path.join(sys.appDir, "window", "Notes.exe");
    if (!sys.exists(exe)) return null;
    if (!sys.check(exe, [])) return { problem: "the Microsoft Edge WebView2 Runtime isn't installed" };
    return { command: [exe, [url]] };
  }
  if (sys.platform === "darwin") {
    // Made by the installer; an app already running is just brought forward.
    const app = path.join(sys.home, "Applications", "Notes.app");
    if (!sys.exists(path.join(app, "Contents", "MacOS", "NotesWindow"))) return null;
    return { command: ["/usr/bin/open", [app, "--args", url]] };
  }
  if (sys.platform !== "linux") return null;
  const script = path.join(sys.appDir, "notes-window.py");
  if (!sys.exists(script)) return null;
  if (!sys.env.DISPLAY && !sys.env.WAYLAND_DISPLAY) return { problem: "there's no desktop session" };
  // The system Python first: others (conda, pyenv) usually can't see the GTK bindings.
  const python = ["/usr/bin/python3", "python3"].find((p) => sys.check(p, [script]));
  if (!python) return { problem: `GTK/WebKitGTK for Python isn't installed (sudo apt install ${WINDOW_PACKAGES})` };
  return { command: [python, [script, url]] };
}

export function openAppWindow(url: string, appDir: string): void {
  const native = nativeWindow(url, {
    platform: process.platform,
    env: process.env,
    appDir,
    home: os.homedir(),
    exists: (file) => fs.existsSync(file),
    check: (program, args) => spawnSync(program, [...args, "--check"], { stdio: "ignore", timeout: 15_000 }).status === 0,
  });
  if (native && "command" in native) return run(...native.command);
  if (native) console.error(`Opening in a browser instead of the Notes window: ${native.problem}.`);
  openInBrowser(url);
}

export const WINDOW_FILES = ["Notes.exe", "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll", "WebView2Loader.dll", "notes-pty.exe", "notes-hotkeys.exe", "notes-volume.exe"];

/**
 * The portable exe carries the window inside it: write it to <dataDir>/window,
 * with a window.cfg that lets a pinned copy start Notes again. Paths in it are
 * relative, so the whole folder can move.
 */
export function unpackWindow(dataDir: string, execPath: string, asset: (name: string) => Buffer | null): void {
  const dir = path.join(dataDir, "window");
  const files = WINDOW_FILES.map((name) => [name, asset(name)] as const);
  if (files.some(([, bytes]) => !bytes)) return; // built without the window
  const cfg = [`program=${path.relative(dir, execPath)}`, "arguments=launch --no-window", `data=${path.join("..", "webview")}`, ""].join("\r\n");
  try {
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, bytes] of [...files, ["window.cfg", Buffer.from(cfg)] as const]) {
      const file = path.join(dir, name);
      if (fs.existsSync(file) && fs.readFileSync(file).equals(bytes!)) continue;
      fs.writeFileSync(file, bytes!);
    }
  } catch (err) {
    // An open window holds its files; it gets the new ones next time.
    console.error(`Couldn't update the Notes window: ${(err as Error).message}`);
  }
}

function run(cmd: string, args: string[]): void {
  try {
    spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: false }).on("error", () => undefined).unref();
  } catch {
    /* the URL is printed */
  }
}

/** Prefer a chromeless app window (Edge/Chrome/Chromium --app); fall back to the default browser. */
function openInBrowser(url: string): void {
  const candidates: string[] = [];
  if (process.platform === "win32") {
    const pf = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean) as string[];
    for (const base of pf) {
      candidates.push(path.join(base, "Microsoft", "Edge", "Application", "msedge.exe"));
      candidates.push(path.join(base, "Google", "Chrome", "Application", "chrome.exe"));
      candidates.push(path.join(base, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"));
    }
  } else if (process.platform === "darwin") {
    for (const app of ["Google Chrome", "Microsoft Edge", "Brave Browser", "Chromium"]) {
      candidates.push(`/Applications/${app}.app/Contents/MacOS/${app}`, path.join(os.homedir(), `Applications/${app}.app/Contents/MacOS/${app}`));
    }
  } else {
    for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
      for (const bin of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"]) {
        candidates.push(path.join(dir, bin));
      }
    }
  }
  const browser = candidates.find((c) => {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
  if (browser) return run(browser, [`--app=${url}`, "--window-size=1280,860"]);
  if (process.platform === "win32") run("cmd", ["/c", "start", "", url]);
  else run(process.platform === "darwin" ? "open" : "xdg-open", [url]);
}
