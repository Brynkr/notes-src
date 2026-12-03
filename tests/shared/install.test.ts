// The one way in to installing Notes: the installers hand a source checkout to the
// updater, refuse to replace a newer installed copy, and the updater only installs
// main from the main checkout. Every case here stops before anything is installed:
// nothing touches the real installed copy, its service or the desktop.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { sh, tempDir } from "../helpers.ts";

const root = path.resolve(import.meta.dirname, "..", "..");
const unix = process.platform !== "win32";
const PATH = `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`;

function run(file: string, args: string[], env: Record<string, string | undefined>, cwd?: string) {
  const clean: Record<string, string | undefined> = { ...process.env, ...env, PATH };
  for (const k of Object.keys(clean)) if (clean[k] === undefined) delete clean[k];
  const r = spawnSync(file, args, { cwd, env: clean, encoding: "utf8" });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

test("install.sh in a source checkout hands over to update.sh (pull, build, install), passing its options", { skip: !unix }, async () => {
  const repo = await tempDir("notes-install-src-");
  fs.mkdirSync(path.join(repo, "installer"));
  fs.mkdirSync(path.join(repo, "scripts"));
  fs.copyFileSync(path.join(root, "installer", "install.sh"), path.join(repo, "installer", "install.sh"));
  fs.writeFileSync(path.join(repo, "scripts", "update.mjs"), "");
  // A stand-in updater that only says what it was asked.
  fs.writeFileSync(path.join(repo, "update.sh"), '#!/usr/bin/env bash\necho "updater got: $*"\n');
  const r = run("bash", [path.join(repo, "installer", "install.sh"), "--server", "--force"], { NOTES_UPDATING: undefined });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /same as update\.sh/);
  assert.match(r.out, /updater got: --server --force/);
  // Run by the updater itself, it installs (here: stops at the unbuilt dist/ instead of handing over again).
  const again = run("bash", [path.join(repo, "installer", "install.sh"), "--yes"], { NOTES_UPDATING: "1" });
  assert.notEqual(again.status, 0);
  assert.doesNotMatch(again.out, /updater got/);
  fs.rmSync(repo, { recursive: true, force: true });
});

test("install.sh won't replace a newer installed copy with an older one (unless --force)", { skip: !unix }, async () => {
  const dir = await tempDir("notes-install-old-");
  const rel = path.join(dir, "notes-app-0.4.1");
  const prefix = path.join(dir, "program");
  fs.mkdirSync(path.join(rel, "app"), { recursive: true });
  fs.mkdirSync(prefix);
  fs.copyFileSync(path.join(root, "installer", "install.sh"), path.join(rel, "install.sh"));
  fs.writeFileSync(path.join(rel, "app", "server.js"), "");
  fs.writeFileSync(path.join(rel, "app", "build.json"), JSON.stringify({ version: "0.4.1", commit: "unknown", ahead: 0, dirty: false }));
  fs.writeFileSync(path.join(prefix, "build.json"), JSON.stringify({ version: "0.4.2", commit: "abc1234", ahead: 3, dirty: false }));
  fs.writeFileSync(path.join(prefix, "server.js"), "marker");
  const r = run("bash", [path.join(rel, "install.sh"), "--yes"], { NOTES_APP_PREFIX: prefix, HOME: dir, NOTES_UPDATING: undefined });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /Notes 0\.4\.2\+3 abc1234 is installed, which is newer than this one \(0\.4\.1\)/);
  assert.match(r.out, /--force/);
  assert.equal(fs.readFileSync(path.join(prefix, "server.js"), "utf8"), "marker", "installed copy untouched");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the version comparison: a later commit on the same release is newer; a later release beats commits", { skip: !unix }, async () => {
  // Same check as above, but only up to the point of refusing, for several pairs.
  const cases: [installed: object, next: object, refused: boolean][] = [
    [{ version: "0.4.2", ahead: 3 }, { version: "0.4.2", ahead: 2 }, true],
    [{ version: "0.4.2", ahead: 3 }, { version: "0.4.2", ahead: 3 }, false],
    [{ version: "0.4.2", ahead: 3 }, { version: "0.4.2", ahead: 4 }, false],
    [{ version: "0.4.2", ahead: 30 }, { version: "0.4.3", ahead: 0 }, false],
    [{ version: "0.10.0", ahead: 0 }, { version: "0.9.9", ahead: 50 }, true],
  ];
  for (const [have, next, refused] of cases) {
    const dir = await tempDir("notes-install-cmp-");
    const rel = path.join(dir, "rel");
    const prefix = path.join(dir, "program");
    fs.mkdirSync(path.join(rel, "app"), { recursive: true });
    fs.mkdirSync(prefix);
    fs.copyFileSync(path.join(root, "installer", "install.sh"), path.join(rel, "install.sh"));
    // A server.js the stop step can run harmlessly: it isn't reached when refused,
    // and when not refused the test stops the installer right after the check (see below).
    fs.writeFileSync(path.join(rel, "app", "server.js"), "");
    fs.writeFileSync(path.join(rel, "app", "build.json"), JSON.stringify(next));
    fs.writeFileSync(path.join(prefix, "build.json"), JSON.stringify(have));
    // Cut the installer off just after the check, so nothing is ever installed.
    const script = fs.readFileSync(path.join(rel, "install.sh"), "utf8");
    const cut = script.indexOf("# --- Copy the app");
    assert.ok(cut > 0);
    fs.writeFileSync(path.join(rel, "install.sh"), `${script.slice(0, cut)}echo PASSED-CHECK\nexit 0\n`);
    const r = run("bash", [path.join(rel, "install.sh"), "--yes"], { NOTES_APP_PREFIX: prefix, HOME: dir, NOTES_UPDATING: undefined });
    assert.equal(r.status === 1 && /is installed, which is newer/.test(r.out), refused, `${JSON.stringify(have)} → ${JSON.stringify(next)}: ${r.out}`);
    if (!refused) assert.match(r.out, /PASSED-CHECK/);
    // --force always gets past it.
    const forced = run("bash", [path.join(rel, "install.sh"), "--yes", "--force"], { NOTES_APP_PREFIX: prefix, HOME: dir, NOTES_UPDATING: undefined });
    assert.match(forced.out, /PASSED-CHECK/);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function updaterRepo(): Promise<string> {
  const repo = await tempDir("notes-update-guard-");
  fs.mkdirSync(path.join(repo, "scripts"));
  fs.copyFileSync(path.join(root, "scripts", "update.mjs"), path.join(repo, "scripts", "update.mjs"));
  sh(repo, "init", "-q", "-b", "main");
  sh(repo, "add", "-A");
  sh(repo, "commit", "-q", "-m", "init");
  return repo;
}

test("the updater installs main only: a side branch is refused (unless --this-branch)", async () => {
  const repo = await updaterRepo();
  sh(repo, "switch", "-q", "-c", "old-idea");
  const r = run(process.execPath, [path.join(repo, "scripts", "update.mjs"), "--no-pull"], {}, repo);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /on "old-idea", not main/);
  assert.match(r.out, /--this-branch/);
  // Allowed past the guard, it goes on to the build steps (which fail here: there's no package-lock.json).
  const anyway = run(process.execPath, [path.join(repo, "scripts", "update.mjs"), "--no-pull", "--this-branch"], {}, repo);
  assert.doesNotMatch(anyway.out, /not main/);
  fs.rmSync(repo, { recursive: true, force: true });
});

test("the updater refuses to install from a worktree, and names the main folder's updater", async () => {
  const repo = await updaterRepo();
  const wt = `${repo}-wt`;
  sh(repo, "worktree", "add", "-q", "-b", "feature", wt);
  const r = run(process.execPath, [path.join(wt, "scripts", "update.mjs"), "--no-pull"], {}, wt);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /This is a worktree \(on feature\)/);
  assert.ok(r.out.includes(path.join(fs.realpathSync(repo), process.platform === "win32" ? "update.cmd" : "update.sh")), r.out);
  // On main in the main folder, the guard lets it through.
  const ok = run(process.execPath, [path.join(repo, "scripts", "update.mjs"), "--no-pull"], {}, repo);
  assert.doesNotMatch(ok.out, /worktree|not main/);
  fs.rmSync(wt, { recursive: true, force: true });
  fs.rmSync(repo, { recursive: true, force: true });
});
