// A connection that swallows everything (no answer, no reset): git's transport
// (ssh, git-remote-https) hangs, and it, not git, holds the output pipes. The
// timeout must end the wait anyway, take the transport down with git, and let
// the next git command run.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { GitError, readsOnly } from "../../server/git.ts";
import { SyncEngine, SyncScheduler } from "../../server/sync.ts";
import { makeWorld, sh, type World } from "../helpers.ts";

let world: World;
const SSH_ENV = ["GIT_SSH_COMMAND", "GIT_SSH_VARIANT"] as const;
let sshBefore: (string | undefined)[] = [];
beforeEach(async () => {
  world = await makeWorld();
  sshBefore = SSH_ENV.map((k) => process.env[k]);
});
afterEach(async () => {
  SSH_ENV.forEach((k, i) => {
    if (sshBefore[i] === undefined) delete process.env[k];
    else process.env[k] = sshBefore[i];
  });
  await world.cleanup();
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A stand-in for ssh that never answers: it says who it is, then sleeps `seconds` holding git's pipes. */
function hungTransport(seconds: number): { pidFile: string } {
  const script = path.join(world.root, "hung-ssh.sh");
  const pidFile = path.join(world.root, "hung-ssh.pid");
  fs.writeFileSync(script, `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep ${seconds}\n`, { mode: 0o755 });
  process.env.GIT_SSH_COMMAND = `'${script}'`;
  // Named, so git doesn't first run it with "-G" to see what kind of ssh it is (that run has no pipes to hold).
  process.env.GIT_SSH_VARIANT = "ssh";
  return { pidFile };
}

// The stand-in is a shell script; the Windows side (taskkill /T) has to be tried on Windows by hand.
const posix = process.platform !== "win32";

describe("a hung connection", () => {
  test("git's timeout ends the call near the timeout, kills the transport, and the queue moves on", { skip: !posix }, async () => {
    const A = world.machine("A");
    A.write("a.md", "# A\n");
    assert.equal((await A.sync()).state, "synced");
    const { pidFile } = hungTransport(8);
    sh(A.dir, "remote", "set-url", "origin", "ssh://git@notes.invalid/notes.git");

    const t0 = performance.now();
    const since = () => performance.now() - t0;
    let fetchTook = 0;
    let err: unknown = null;
    const fetch = A.git.run(["fetch", "--quiet", "origin"], { timeoutMs: 500 }).then(
      () => assert.fail("the fetch can't succeed"),
      (e: unknown) => ((err = e), (fetchTook = since())),
    );
    // A local command queued behind it, as GET /api/history or the next sync phase would be.
    let behindTook = 0;
    const behind = A.git.run(["rev-parse", "HEAD"]).then(() => (behindTook = since()));
    await Promise.all([fetch, behind]);

    assert.ok(err instanceof GitError, "a GitError");
    assert.equal((err as GitError).kind, "network", "a timeout counts as the network, so sync says offline and retries");
    assert.match((err as GitError).message, /git fetch timed out after 500 ms/);
    assert.ok(fetchTook >= 450 && fetchTook < 3000, `rejected near the 500 ms timeout, took ${Math.round(fetchTook)} ms`);
    assert.ok(behindTook < 4000, `the command queued behind it ran straight after, at ${Math.round(behindTook)} ms`);

    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    assert.ok(pid > 0, "the stand-in transport was started");
    for (let i = 0; i < 20 && alive(pid); i++) await wait(50);
    assert.equal(alive(pid), false, "the transport was killed with git, not left running");
  });

  test("sync: offline soon after the network timeout, the note committed, and saves aren't held up", { skip: !posix }, async () => {
    const A = world.machine("A");
    A.write("a.md", "# A\n");
    assert.equal((await A.sync()).state, "synced");
    hungTransport(8);
    sh(A.dir, "remote", "set-url", "origin", "ssh://git@notes.invalid/notes.git");
    const engine = new SyncEngine({ git: A.git, remote: "origin", branch: "main", machineName: "A", worktreeLock: A.lock, networkTimeoutMs: 500 });
    A.write("a.md", "# A\n\nwritten with a dead connection\n");
    const t0 = performance.now();
    const st = await engine.request();
    const took = performance.now() - t0;
    assert.equal(st.state, "offline");
    assert.match(st.message ?? "", /timed out after 500 ms/);
    assert.equal(st.ahead, 1, "committed here, waiting to be pushed");
    assert.ok(took < 4000, `the sync gave up near the timeout, took ${Math.round(took)} ms`);
  });

  test("history (log, cat-file) doesn't wait behind a fetch; commands that touch the working tree or the index still do", { skip: !posix }, async () => {
    const A = world.machine("A");
    A.write("a.md", "# A\n\nfirst\n");
    assert.equal((await A.sync()).state, "synced");
    hungTransport(8);
    sh(A.dir, "remote", "set-url", "origin", "ssh://git@notes.invalid/notes.git");

    const t0 = performance.now();
    const since = () => performance.now() - t0;
    const took: Record<string, number> = {};
    const fetch = A.git.run(["fetch", "--quiet", "origin"], { timeoutMs: 2500 }).catch(() => (took.fetch = since()));
    const log = A.git.run(["log", "-1", "--format=%s", "--", "a.md"]).then((r) => ((took.log = since()), r.stdout.trim()));
    const blob = A.git.run(["cat-file", "blob", "HEAD:a.md"], { binary: true }).then((r) => ((took.blob = since()), r.stdout));
    const status = A.git.run(["status", "--porcelain"]).then(() => (took.status = since()));
    assert.match(await log, /^auto: /);
    assert.equal(await blob, "# A\n\nfirst\n");
    await Promise.all([fetch, status]);
    assert.ok(took.log < 1500 && took.blob < 1500, `read while the fetch hung: log at ${Math.round(took.log)} ms, cat-file at ${Math.round(took.blob)} ms`);
    assert.ok(took.fetch >= 2400, `the fetch ran to its timeout (${Math.round(took.fetch)} ms)`);
    assert.ok(took.status >= took.fetch, "status (it may write the index) waited its turn");
  });

  test("which commands may run beside a fetch: only ones that read commits and files from git's store", () => {
    for (const args of [["log", "-n5", "--", "a.md"], ["-c", "core.quotepath=false", "log", "--name-status"], ["show", "HEAD:a.md"], ["cat-file", "blob", "abc123:a.md"], ["ls-tree", "-r", "HEAD"]]) {
      assert.equal(readsOnly(args), true, args.join(" "));
    }
    for (const args of [
      ["status", "--porcelain"],
      ["diff", "HEAD~1", "HEAD"],
      ["fetch", "origin"],
      ["commit", "-m", "x"],
      ["rev-parse", "HEAD"],
      ["ls-files", "-z"],
      ["log", "--output=/tmp/x"],
      ["show", "--output", "/tmp/x", "HEAD"],
      ["-c", "log"],
      [],
    ]) {
      assert.equal(readsOnly(args), false, args.join(" "));
    }
  });

  test("a command that finishes in time is unchanged: all of its output, no timeout", async () => {
    const A = world.machine("A");
    // Big enough that the output arrives in many pieces after git has started exiting.
    A.write("big.md", "line of a note\n".repeat(200_000));
    assert.equal((await A.sync()).state, "synced");
    const r = await A.git.run(["cat-file", "blob", "HEAD:big.md"], { timeoutMs: 20_000 });
    assert.equal(r.code, 0);
    assert.equal(r.stdout.length, 15 * 200_000);
    const bad = await A.git.run(["rev-parse", "--verify", "-q", "refs/heads/nope"], { allowFail: true });
    assert.equal(bad.code, 1, "exit codes come through as before");
    await assert.rejects(A.git.run(["cat-file", "blob", "HEAD:missing.md"]), (e: unknown) => e instanceof GitError && e.kind === "other");
  });
});

describe("the scheduler after it's stopped (a late request after Settings changed the notes folder)", () => {
  test("noteSaved(), focus() and now() ask for nothing", async () => {
    const A = world.machine("A");
    A.write("a.md", "# A\n");
    assert.equal((await A.sync()).state, "synced");
    const sched = new SyncScheduler(A.engine, { intervalMs: 0, idleMs: 20, focusMinGapMs: 0 });
    sched.start();
    await sched.shutdown(10_000);
    let asked = 0;
    const request = A.engine.request.bind(A.engine);
    A.engine.request = (o) => (asked++, request(o));
    A.write("a.md", "# A\n\nsaved through a request that was still on its way\n");
    sched.noteSaved();
    sched.focus();
    const st = await sched.now(); // "Sync now" from a page that hasn't heard yet
    assert.equal(st, A.engine.status, "answers with the status as it is");
    await wait(200);
    assert.equal(asked, 0, "no sync on the old folder");
    assert.equal(sh(A.dir, "status", "--porcelain").trim(), "M a.md", "left as it was: not committed by a stopped scheduler");
  });
});
