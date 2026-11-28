// Opening the app's window. Linux has its own window (desktop/notes-window.py,
// GTK + WebKitGTK); elsewhere, and as the fallback, a chromeless browser app
// window or the default browser.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface WindowSystem {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** Folder holding notes-window.py: the folder server.js runs from. */
  appDir: string;
  exists(file: string): boolean;
  /** Does this Python have GTK and WebKitGTK? */
  check(python: string, script: string): boolean;
}

export type NativeWindow = { command: [string, string[]] } | { problem: string } | null;

export const WINDOW_PACKAGES = "python3-gi gir1.2-gtk-3.0 gir1.2-webkit2-4.1";

/** The Linux window to run, why it can't run, or null where there isn't one. */
export function nativeWindow(url: string, sys: WindowSystem): NativeWindow {
  if (sys.platform !== "linux") return null;
  const script = path.join(sys.appDir, "notes-window.py");
  if (!sys.exists(script)) return null;
  if (!sys.env.DISPLAY && !sys.env.WAYLAND_DISPLAY) return { problem: "there's no desktop session" };
  // The system Python first: others (conda, pyenv) usually can't see the GTK bindings.
  const python = ["/usr/bin/python3", "python3"].find((p) => sys.check(p, script));
  if (!python) return { problem: `GTK/WebKitGTK for Python isn't installed (sudo apt install ${WINDOW_PACKAGES})` };
  return { command: [python, [script, url]] };
}

export function openAppWindow(url: string, appDir: string): void {
  const native = nativeWindow(url, {
    platform: process.platform,
    env: process.env,
    appDir,
    exists: (file) => fs.existsSync(file),
    check: (python, script) => spawnSync(python, [script, "--check"], { stdio: "ignore", timeout: 15_000 }).status === 0,
  });
  if (native && "command" in native) return run(...native.command);
  if (native) console.error(`Opening in a browser instead of the Notes window: ${native.problem}.`);
  openInBrowser(url);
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
