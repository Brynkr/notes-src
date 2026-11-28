// Version numbers for releases: the one version lives in package.json,
// package-lock.json and shared/version.ts (what the app reports), kept equal.

import fs from "node:fs";
import path from "node:path";

/** "0.4.0" + "patch" → "0.4.1"; "minor" → "0.5.0"; "major" → "1.0.0". */
export function nextVersion(version, kind = "patch") {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!m) throw new Error(`Not a plain x.y.z version: ${version}`);
  const [maj, min, pat] = m.slice(1).map(Number);
  if (kind === "major") return `${maj + 1}.0.0`;
  if (kind === "minor") return `${maj}.${min + 1}.0`;
  if (kind === "patch") return `${maj}.${min}.${pat + 1}`;
  throw new Error(`Unknown bump "${kind}" (use patch, minor or major)`);
}

export const VERSION_FILES = ["package.json", "package-lock.json", path.join("shared", "version.ts")];

export function readVersion(root = ".") {
  return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
}

/** Write `version` into all three files, keeping each file's line endings and formatting. */
export function writeVersion(version, root = ".") {
  const edit = (rel, fn) => {
    const p = path.join(root, rel);
    if (!fs.existsSync(p)) return;
    const before = fs.readFileSync(p, "utf8");
    const after = fn(before);
    if (after === before) throw new Error(`Couldn't find the version in ${rel}`);
    fs.writeFileSync(p, after);
  };
  // package.json: the top-level "version" (the first one in the file).
  edit("package.json", (s) => s.replace(/("version"\s*:\s*")[^"]*(")/, `$1${version}$2`));
  // package-lock.json: the top-level "version" and packages[""].version, both near the top.
  edit("package-lock.json", (s) => {
    let n = 0;
    return s.replace(/("version"\s*:\s*")[^"]*(")/g, (all, a, b) => (n++ < 2 ? `${a}${version}${b}` : all));
  });
  edit(path.join("shared", "version.ts"), (s) => s.replace(/VERSION = "[^"]*"/, `VERSION = "${version}"`));
}
