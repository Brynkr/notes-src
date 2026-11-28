// Builds release archives: release/notes-app-<version>.zip and .tar.gz.
// Each contains the app (no source maps), the installers and the icons.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { writeTarGz, writeZip } from "./archive.mjs";

const { version } = JSON.parse(fs.readFileSync("package.json", "utf8"));
execFileSync(process.execPath, ["scripts/build.mjs"], { stdio: "inherit" });

const name = `notes-app-${version}`;
const out = path.join("release", name);
// Replace only this script's own output, so a Notes.exe built by `npm run exe` survives.
for (const p of [out, `${out}.zip`, `${out}.tar.gz`]) fs.rmSync(p, { recursive: true, force: true });
fs.mkdirSync(path.join(out, "installer"), { recursive: true });

fs.cpSync("dist", path.join(out, "app"), { recursive: true, filter: (src) => !src.endsWith(".map") });
// Shell scripts with Linux line endings whatever the checkout did (bash can't read CRLF);
// the Windows launcher with Windows line endings.
const CR = String.fromCharCode(13);
const LF = String.fromCharCode(10);
const toLf = (s) => s.split(CR + LF).join(LF);
const toCrlf = (s) => toLf(s).split(LF).join(CR + LF);
for (const f of ["install.sh", "uninstall.sh"]) fs.writeFileSync(path.join(out, f), toLf(fs.readFileSync(path.join("installer", f), "utf8")));
fs.writeFileSync(path.join(out, "Install Notes (Windows).cmd"), toCrlf(fs.readFileSync(path.join("installer", "Install Notes (Windows).cmd"), "utf8")));
for (const f of ["install.ps1", "uninstall.ps1"]) fs.copyFileSync(path.join("installer", f), path.join(out, "installer", f));
fs.cpSync("installer/assets", path.join(out, "installer", "assets"), { recursive: true });
fs.chmodSync(path.join(out, "install.sh"), 0o755);
fs.chmodSync(path.join(out, "uninstall.sh"), 0o755);
fs.writeFileSync(
  path.join(out, "README-INSTALL.txt"),
  `Notes ${version}

Windows:  double-click "Install Notes (Windows).cmd".
          (If Windows warns about an unknown publisher, choose More info > Run anyway.)
macOS:    open Terminal in this folder and run:  bash install.sh
Linux:    bash install.sh
Raspberry Pi / home server:
          bash install.sh --server               (home network)
          bash install.sh --server --tailscale   (also reachable away from home)
          (Not as root and not with sudo: it asks for sudo itself where needed.)

Needs git, and Node.js 22.13+ (the installers offer to install Node if it's missing).
The first time Notes opens, it asks where to keep your notes and for your
GitHub repository URL. Full guide: README.md in the source repository.
`,
);

const cwd = "release";
// Our own tar writer, so install.sh is runnable even when the release is built on Windows.
writeTarGz(out, name, path.join(cwd, `${name}.tar.gz`));
// And the zip the same way (Windows has no `zip`, and Git Bash's tar can't write one).
writeZip(out, name, path.join(cwd, `${name}.zip`));
for (const f of fs.readdirSync(cwd).filter((f) => !fs.statSync(path.join(cwd, f)).isDirectory())) {
  console.log(`release/${f}  ${(fs.statSync(path.join(cwd, f)).size / 1024).toFixed(0)} KB`);
}
