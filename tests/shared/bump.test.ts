import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
// @ts-expect-error: a plain .mjs script, no types
import { nextVersion, readVersion, writeVersion } from "../../scripts/bump.mjs";
import { tempDir } from "../helpers.ts";

test("release versions: patch by default, minor and major reset the lower numbers", () => {
  assert.equal(nextVersion("0.4.0"), "0.4.1");
  assert.equal(nextVersion("0.4.9", "patch"), "0.4.10");
  assert.equal(nextVersion("0.4.3", "minor"), "0.5.0");
  assert.equal(nextVersion("0.4.3", "major"), "1.0.0");
  assert.throws(() => nextVersion("0.4", "patch"), /x\.y\.z/);
  assert.throws(() => nextVersion("1.0.0", "huge"), /Unknown bump/);
});

test("writeVersion keeps package.json, package-lock.json and shared/version.ts in step", async () => {
  const d = await tempDir("notes-bump-");
  fs.mkdirSync(path.join(d, "shared"));
  // Copies of the real files, so the test follows their actual format.
  for (const f of ["package.json", "package-lock.json", "shared/version.ts"]) fs.copyFileSync(f, path.join(d, f));
  const before = readVersion(d);
  writeVersion("9.8.7", d);
  assert.equal(readVersion(d), "9.8.7");
  const lock = JSON.parse(fs.readFileSync(path.join(d, "package-lock.json"), "utf8"));
  assert.equal(lock.version, "9.8.7");
  assert.equal(lock.packages[""].version, "9.8.7");
  assert.notEqual(lock.packages["node_modules/esbuild"].version, "9.8.7", "dependency versions untouched");
  assert.match(fs.readFileSync(path.join(d, "shared/version.ts"), "utf8"), /VERSION = "9\.8\.7"/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(d, "package.json"), "utf8")).devDependencies.esbuild, JSON.parse(fs.readFileSync("package.json", "utf8")).devDependencies.esbuild);
  assert.notEqual(before, "9.8.7");
  fs.rmSync(d, { recursive: true, force: true });
});
