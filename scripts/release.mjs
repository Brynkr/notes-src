// npm run release [-- patch|minor|major|--no-bump]
//
// 1. Refuses if there are uncommitted changes (a release is always a commit).
// 2. Bumps the version (patch by default) in package.json, package-lock.json
//    and shared/version.ts.
// 3. Builds release/: the zip and tar.gz (installers) and the portable exe
//    (Notes.exe on Windows), then smoke-tests the exe.
// 4. If all of that passes: commits "Release vX.Y.Z" and tags vX.Y.Z,
//    locally only (push with: git push --follow-tags). If anything fails,
//    the version files are put back, so nothing is left half-bumped.

import { execFileSync } from "node:child_process";
import { nextVersion, readVersion, VERSION_FILES, writeVersion } from "./bump.mjs";

const args = process.argv.slice(2);
const noBump = args.includes("--no-bump");
const kind = args.find((a) => ["patch", "minor", "major"].includes(a)) ?? "patch";
const run = (file, a) => execFileSync(file, a, { stdio: "inherit" });
const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();

if (git("status", "--porcelain")) {
  console.error("Commit or set aside your changes first: a release is built from a commit.\n" + git("status", "--short"));
  process.exit(1);
}

const from = readVersion();
const version = noBump ? from : nextVersion(from, kind);
if (!noBump && git("tag", "--list", `v${version}`)) {
  console.error(`Tag v${version} already exists. Bump further (npm run release -- minor) or delete the tag.`);
  process.exit(1);
}
if (!noBump) {
  writeVersion(version);
  console.log(`Version ${from} → ${version}`);
}

try {
  run(process.execPath, ["scripts/package.mjs"]);
  run(process.execPath, ["scripts/build-exe.mjs"]);
  run(process.execPath, ["scripts/test-exe.mjs"]);
} catch {
  if (!noBump) {
    git("checkout", "--", ...VERSION_FILES);
    console.error(`\nRelease failed; the version is back to ${from}.`);
  }
  process.exit(1);
}

if (!noBump) {
  git("add", "--", ...VERSION_FILES);
  git("commit", "-q", "-m", `Release v${version}`);
  git("tag", "-a", `v${version}`, "-m", `Notes ${version}`);
  console.log(`\nReleased ${version}: committed and tagged v${version} (not pushed). Files are in release/.`);
  console.log(`Push with:  git push --follow-tags`);
} else {
  console.log(`\nRebuilt ${version} (no version change). Files are in release/.`);
}
