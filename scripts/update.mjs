// Install and launch the newest Notes from this source folder:
//
//   Windows:        double-click "Update Notes" on the desktop, or  .\update.cmd
//   macOS / Linux:  double-click "Update Notes", or  ./update.sh
//   anywhere:       npm run update
//
// 1. git pull (fast-forward only; skipped if files here have been edited)
// 2. npm ci, only when the dependencies changed
// 3. build
// 4. run this OS's installer, which stops the old copy, installs and launches
//
// --no-pull      build what's here
// --no-install   stop after building
// Anything else goes to the installer (e.g. --server, -NoStartup, -NoLaunch).

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(import.meta.url);
const root = path.dirname(path.dirname(script));
const args = process.argv.slice(2);
const noPull = args.includes("--no-pull");
const noInstall = args.includes("--no-install");
const passOn = args.filter((a) => a !== "--no-pull" && a !== "--no-install");
const windows = process.platform === "win32";

const say = (msg) => console.log(`  ${msg}`);
const step = (msg) => console.log(`\n${msg}`);
function fail(msg) {
  console.error(`\nError: ${msg}`);
  process.exit(1);
}

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 13)) fail(`Node.js 22.13 or newer is needed (this is ${process.versions.node}). Install it from https://nodejs.org, then run this again.`);

// npm ships beside node; make sure both are found, however this was started.
const env = { ...process.env };
env.NOTES_UPDATING = "1"; // the post-merge hook must not start a second update from our own pull
const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
env[pathKey] = `${path.dirname(process.execPath)}${path.delimiter}${env[pathKey] ?? ""}`;

function run(file, a, what, options = {}) {
  const r = spawnSync(file, a, { cwd: root, env, stdio: "inherit", ...options });
  if (r.error) fail(`${what} couldn't start: ${r.error.message}`);
  if (r.status !== 0) fail(`${what} failed (see above). The installed copy of Notes wasn't changed by this step.`);
}
const git = (...a) => spawnSync("git", a, { cwd: root, env, encoding: "utf8" });

// --- 1. newest source ----------------------------------------------------------

let notUpdated = "";
if (!noPull) {
  step("Getting the latest version");
  if (git("rev-parse", "--show-toplevel").status !== 0) notUpdated = "this folder isn't a git checkout (or git isn't installed)";
  else if (git("rev-parse", "--abbrev-ref", "@{upstream}").status !== 0) notUpdated = "this branch doesn't follow a branch on GitHub";
  else if (git("status", "--porcelain", "--untracked-files=no").stdout.trim()) notUpdated = "files in the source folder have been edited";
  else {
    const before = git("rev-parse", "HEAD").stdout.trim();
    // Fast-forward only: never merges, rebases or discards anything here.
    const pulled = spawnSync("git", ["pull", "--ff-only"], { cwd: root, env, stdio: "inherit" });
    if (pulled.status !== 0) notUpdated = "git pull didn't work (offline, or this branch has commits of its own)";
    else if (git("rev-parse", "HEAD").stdout.trim() !== before) {
      // Carry on with the updater that was just pulled.
      const again = spawnSync(process.execPath, [script, "--no-pull", ...args], { cwd: root, env, stdio: "inherit" });
      process.exit(again.status ?? 1);
    } else say("Already up to date.");
  }
  if (notUpdated) say(`Not pulling: ${notUpdated}. Building what's here.`);
}

// --- 2. build tools ------------------------------------------------------------

const lock = fs.readFileSync(path.join(root, "package-lock.json"));
const lockHash = createHash("sha256").update(lock).digest("hex");
const stamp = path.join(root, "node_modules", ".notes-update-lock");
const installedHash = fs.existsSync(stamp) ? fs.readFileSync(stamp, "utf8").trim() : "";
if (installedHash !== lockHash || !fs.existsSync(path.join(root, "node_modules", "esbuild"))) {
  step("Installing build tools (only when they change)");
  // A fixed command line (no user input), through the shell because npm is npm.cmd on Windows.
  run("npm ci --include=dev --no-audit --no-fund", [], "npm ci", { shell: true });
  fs.writeFileSync(stamp, `${lockHash}\n`);
}

// --- 3. build ------------------------------------------------------------------

step("Building");
run(process.execPath, [path.join(root, "scripts", "build.mjs")], "The build");

// --- 4. install and launch -----------------------------------------------------

const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
if (noInstall) {
  say(`Built Notes ${version}; not installing (--no-install).`);
  process.exit(0);
}

const readText = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

if (windows) {
  const installed = path.join(process.env.LOCALAPPDATA ?? "", "Programs", "notes-app", "server.js");
  const startup = path.join(process.env.APPDATA ?? "", "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "Notes (background).lnk");
  const options = [...passOn];
  // Keep an earlier choice not to start Notes at login.
  if (fs.existsSync(installed) && !fs.existsSync(startup) && !options.some((o) => /^-nostartup$/i.test(o))) options.push("-NoStartup");
  run("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(root, "installer", "install.ps1"), "-Yes", ...options], "The installer");
} else {
  const home = os.homedir();
  const mac = process.platform === "darwin";
  const dataHome = mac ? path.join(home, "Library", "Application Support") : (process.env.XDG_DATA_HOME ?? path.join(home, ".local", "share"));
  const prefix = process.env.NOTES_APP_PREFIX ?? path.join(dataHome, "notes-app", "program");
  const configDir =
    process.env.NOTES_APP_CONFIG_DIR ?? (mac ? path.join(dataHome, "notes-app") : path.join(process.env.XDG_CONFIG_HOME ?? path.join(home, ".config"), "notes-app"));
  // A home server stays a home server: what the installer recorded, or (older
  // installs) a copy that listens to the network.
  const mode = readText(path.join(prefix, "install-mode")).trim();
  let server = mode === "server";
  if (!mode && fs.existsSync(path.join(prefix, "server.js"))) {
    try {
      server = ["0.0.0.0", "::"].includes(JSON.parse(readText(path.join(configDir, "config.json"))).host);
    } catch {
      server = false;
    }
  }
  const options = [...passOn];
  if (server && !options.includes("--server")) options.push("--server");
  run("bash", [path.join(root, "installer", "install.sh"), "--yes", ...options], "The installer");
}

console.log(`\nNotes ${version} is installed.${notUpdated ? ` Note: the source wasn't updated first (${notUpdated}).` : ""}`);
