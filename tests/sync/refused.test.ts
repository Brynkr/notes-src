// When git refuses: the note stays on disk, sync says why, and nothing is
// repaired or removed behind the owner's back.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { NoteStore } from "../../server/notes.ts";
import { explainGitProblem } from "../../shared/gitproblems.ts";
import { makeWorld, sh, type World } from "../helpers.ts";

let world: World;
beforeEach(async () => {
  world = await makeWorld();
});
afterEach(async () => {
  await world.cleanup();
});

async function machine() {
  const A = world.machine("A");
  A.write("Home/a.md", "# A\n");
  assert.equal((await A.sync()).state, "synced");
  const store = new NoteStore({ root: A.dir, worktreeLock: A.lock, machineName: "A" });
  return { A, store };
}

describe("git refuses a new note", () => {
  test("leftover index.lock: the note is made, sync says why, and it syncs once the lock is gone", async () => {
    const { A, store } = await machine();
    const lock = path.join(A.dir, ".git", "index.lock");
    fs.writeFileSync(lock, "");
    const note = await store.create("Locked out", "home");
    assert.equal(A.read(note.path), "# Locked out\n\n");
    const st = await A.sync();
    assert.equal(st.state, "error");
    assert.match(st.message!, /^git refused to commit: .*index\.lock/s);
    assert.match(explainGitProblem(st.message)!, /leftover lock file.*delete .*index\.lock/);
    assert.ok(fs.existsSync(lock), "Notes doesn't delete the lock itself");
    assert.equal(A.read(note.path), "# Locked out\n\n");
    fs.rmSync(lock);
    assert.equal((await A.sync()).state, "synced");
    assert.match(sh(world.remote, "ls-tree", "-r", "--name-only", "main"), /locked-out\.md/);
  });

  test("a commit hook says no: an error state with the hook's words, note kept", async () => {
    const { A, store } = await machine();
    const hook = path.join(A.dir, ".git", "hooks", "pre-commit");
    fs.writeFileSync(hook, "#!/bin/sh\necho 'unable to access the policy server' >&2\nexit 1\n", { mode: 0o755 });
    const note = await store.create("Hooked", "home");
    const st = await A.sync();
    assert.equal(st.state, "error", "not mistaken for being offline");
    assert.match(st.message!, /git refused to commit: .*policy server/s);
    assert.match(explainGitProblem(st.message)!, /commit hook or git setting/);
    assert.ok(A.exists(note.path));
  });

  test("an ignored note is reported as not synced, and others still sync", async () => {
    const { A, store } = await machine();
    A.write(".gitignore", "*secret*\n");
    const hidden = await store.create("Secret plans", "home");
    const other = await store.create("Shopping", "home");
    const st = await A.sync();
    assert.equal(st.state, "synced");
    assert.deepEqual(st.skipped, [{ path: hidden.path, size: 0, reason: "ignored" }]);
    const pushed = sh(world.remote, "ls-tree", "-r", "--name-only", "main");
    assert.ok(pushed.includes(other.path) && !pushed.includes(hidden.path));
    // With nothing else to commit it's still reported, and clears once allowed.
    assert.equal((await A.sync()).skipped.length, 1);
    A.write(".gitignore", "");
    assert.deepEqual((await A.sync()).skipped, []);
  });

  test("ignored notes are looked for once per sync, also when a note is saved while it fetches", async () => {
    const ran: string[][] = [];
    let duringFetch: (() => void) | null = null;
    const A = world.machine("A", {}, { onSpawn: (args) => (ran.push(args), args[0] === "fetch" && duringFetch?.()) });
    A.write("Home/a.md", "# A\n");
    A.write(".gitignore", "*secret*\n");
    A.write("Home/secret.md", "# Secret\n");
    assert.equal((await A.sync()).state, "synced");
    const looks = () => ran.filter((a) => a[0] === "ls-files" && a.includes("--ignored")).length;
    const ignored = [{ path: "Home/secret.md", size: 0, reason: "ignored" }];

    ran.length = 0;
    let st = await A.sync();
    assert.equal(looks(), 1, "one walk of the folder for ignored notes, not one per phase");
    assert.deepEqual(st.skipped, ignored);

    // Saved between the commit and the merge: the merge phase commits it; the ignored note is still reported.
    ran.length = 0;
    duringFetch = () => A.write("Home/b.md", "# B\n");
    st = await A.sync();
    duringFetch = null;
    assert.equal(st.state, "synced");
    assert.equal(looks(), 1);
    assert.deepEqual(st.skipped, ignored);
    assert.ok(sh(world.remote, "ls-tree", "-r", "--name-only", "main").includes("Home/b.md"), "the note saved during the fetch was pushed");

    // The next sync looks again: a note allowed since then stops being reported.
    A.write(".gitignore", "");
    assert.deepEqual((await A.sync()).skipped, []);
  });

  test("a wholly ignored mode folder is reported once", async () => {
    const { A, store } = await machine();
    A.write(".gitignore", "Work/\nbuild/\n");
    await store.create("One", "work");
    await store.create("Two", "work");
    A.write("build/readme.md", "x\n");
    assert.deepEqual((await A.sync()).skipped.map((f) => f.path), ["Work/"]);
  });

  test("explanations: known refusals only", () => {
    assert.match(explainGitProblem("fatal: detected dubious ownership in repository")!, /safe\.directory/);
    assert.match(explainGitProblem("git refused to commit: error: gpg failed to sign the data")!, /signing/);
    assert.match(explainGitProblem("! [remote rejected] main -> main (pre-receive hook declined)")!, /GitHub refused/);
    assert.match(explainGitProblem("Authentication failed. git said: git@github.com: Permission denied (publickey).")!, /sign-in/);
    assert.equal(explainGitProblem('The notes repo is on branch "x" but sync is set to "main".'), null);
    assert.equal(explainGitProblem(null), null);
  });
});
