// Builds the Windows app window into dist/window/: Notes.exe, the three
// WebView2 files it needs, notes-pty.exe (the terminal's helper) and notes-hotkeys.exe (the music keys' system-wide helper), notes-volume.exe (reads the volume for "pause at 0"). Uses the C# compiler that is part of Windows, and
// Microsoft's WebView2 SDK package (pinned and checksummed), taken from the
// NuGet cache if it's there, otherwise downloaded once into node_modules/.cache.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildLabel } from "./buildinfo.mjs";

const SDK = "1.0.3719.77";
const SHA512 = "Cpq7EGgijiCN0lg1RlTZuZcRkzyo/USU9cEJMSPh6FG4PLjmTEpJ5NKuJqQ06ONnVVARCcTLf31IjjhFJUrApw==";
const NAME = `microsoft.web.webview2.${SDK}.nupkg`;
const URL = `https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/${SDK}/${NAME}`;
const FILES = [
  "lib/net462/Microsoft.Web.WebView2.Core.dll",
  "lib/net462/Microsoft.Web.WebView2.WinForms.dll",
  "runtimes/win-x64/native/WebView2Loader.dll",
];

const matches = (file) => fs.existsSync(file) && createHash("sha512").update(fs.readFileSync(file)).digest("base64") === SHA512;

async function sdkPackage() {
  const cache = path.join("node_modules", ".cache", "notes-window", NAME);
  const nuget = path.join(process.env.NUGET_PACKAGES ?? path.join(os.homedir(), ".nuget", "packages"), "microsoft.web.webview2", SDK, NAME);
  const found = [cache, nuget].find(matches);
  if (found) return found;
  console.log(`  downloading the WebView2 SDK ${SDK} from nuget.org (about 9 MB, once)`);
  const res = await fetch(URL, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`${URL} answered ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (createHash("sha512").update(bytes).digest("base64") !== SHA512) throw new Error("the downloaded WebView2 SDK doesn't match its checksum");
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  fs.writeFileSync(cache, bytes);
  return cache;
}

export async function buildWindow(out = path.join("dist", "window")) {
  const windows = process.env.SystemRoot ?? "C:\\Windows";
  const csc = path.join(windows, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  if (!fs.existsSync(csc)) throw new Error(`the C# compiler isn't at ${csc}`);
  const nupkg = path.resolve(await sdkPackage());
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "notes-window-"));
  try {
    // Windows' own tar reads zip files (a .nupkg is one).
    execFileSync(path.join(windows, "System32", "tar.exe"), ["-xf", nupkg, "-C", work, ...FILES]);
    fs.mkdirSync(out, { recursive: true });
    for (const f of FILES) fs.copyFileSync(path.join(work, f), path.join(out, path.basename(f)));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  const { version } = JSON.parse(fs.readFileSync("package.json", "utf8"));
  const info = path.join(out, "version.cs");
  fs.writeFileSync(info, `[assembly: System.Reflection.AssemblyVersion("${version}.0")]\n[assembly: System.Reflection.AssemblyFileVersion("${version}.0")]\n[assembly: System.Reflection.AssemblyInformationalVersion("${buildLabel(version)}")]\n`);
  try {
    execFileSync(
      csc,
      [
        "/nologo",
        "/target:winexe",
        "/platform:x64",
        "/optimize+",
        `/out:${path.join(out, "Notes.exe")}`,
        `/win32icon:${path.join("installer", "assets", "icon.ico")}`,
        `/win32manifest:${path.join("desktop", "windows", "app.manifest")}`,
        "/r:System.dll",
        "/r:System.Drawing.dll",
        "/r:System.Windows.Forms.dll",
        `/r:${path.join(out, "Microsoft.Web.WebView2.Core.dll")}`,
        `/r:${path.join(out, "Microsoft.Web.WebView2.WinForms.dll")}`,
        path.join("desktop", "windows", "NotesWindow.cs"),
        info,
      ],
      { stdio: "inherit" },
    );
    // The terminal panel's pseudo-console helper (a console program, no window).
    execFileSync(
      csc,
      ["/nologo", "/target:exe", "/platform:x64", "/optimize+", `/out:${path.join(out, "notes-pty.exe")}`, "/r:System.dll", path.join("desktop", "windows", "NotesPty.cs"), info],
      { stdio: "inherit" },
    );
    // The music player's system-wide keys (no window; a winexe so no console flashes up).
    execFileSync(
      csc,
      ["/nologo", "/target:winexe", "/platform:x64", "/optimize+", `/out:${path.join(out, "notes-hotkeys.exe")}`, "/r:System.dll", path.join("desktop", "windows", "NotesHotkeys.cs"), info],
      { stdio: "inherit" },
    );
    // The players' "pause at volume 0": reads the Windows volume (no window, no console).
    execFileSync(
      csc,
      ["/nologo", "/target:winexe", "/platform:x64", "/optimize+", `/out:${path.join(out, "notes-volume.exe")}`, "/r:System.dll", path.join("desktop", "windows", "NotesVolume.cs"), info],
      { stdio: "inherit" },
    );
  } finally {
    fs.rmSync(info, { force: true });
  }
}
