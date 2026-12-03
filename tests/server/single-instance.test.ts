// A second copy of the server started while one is running must fail on the
// port having changed nothing: not the notes folder (no sync, no moves into
// Home/) and not the control token that `notes-app stop` relies on.

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { sh, tempDir } from "../helpers.ts";

const PORT = 4788;
const MAIN = path.resolve("server/main.ts");
// Run the .ts entry point the same way this test runs (type stripping flags included).
const nodeArgs = process.execArgv.filter((a) => !a.startsWith("--test"));

function start(env: NodeJS.ProcessEnv, args: string[]): { child: ChildProcess; out: () => string; exited: Promise<number | null> } {
  const child = spawn(process.execPath, [...nodeArgs, MAIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout!.on("data", (d) => (out += d));
  child.stderr!.on("data", (d) => (out += d));
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  return { child, out: () => out, exited };
}

async function until(ok: () => boolean, what: string, ms = 20_000): Promise<void> {
  const t0 = Date.now();
  while (!ok()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test("a second copy on the same port fails without touching the notes or the stop token", async () => {
  const root = await tempDir("notes-single-");
  const repo = path.join(root, "notes");
  const env = { ...process.env, NOTES_APP_CONFIG_DIR: path.join(root, "c"), NOTES_APP_DATA_DIR: path.join(root, "d") };
  const args = ["--repo", repo, "--no-sync", "--port", String(PORT)];
  const tokenFile = path.join(root, "d", `control-${PORT}.token`);

  const a = start(env, args);
  try {
    await until(() => a.out().includes("open:"), "first copy listening");
    const token = fs.readFileSync(tokenFile, "utf8");
    // A note at the root: the first copy has already done its startup move, a second copy would move this.
    fs.writeFileSync(path.join(repo, "late.md"), "# Late\n");

    const b = start(env, args);
    const code = await Promise.race([b.exited, new Promise<null>((r) => setTimeout(() => r(null), 15_000))]);
    // 3, not 1: the systemd unit doesn't retry it (RestartPreventExitStatus=3).
    assert.equal(code, 3, `second copy should fail with status 3; output:\n${b.out()}`);
    assert.match(b.out(), /already in use by another copy of Notes\. Nothing was changed/);
    assert.equal(fs.existsSync(path.join(repo, "late.md")), true, "the root note wasn't moved");
    assert.equal(fs.existsSync(path.join(repo, "Home", "late.md")), false);
    assert.equal(fs.readFileSync(tokenFile, "utf8"), token, "the running copy's stop token is untouched");

    // So `stop` still works.
    const stop = start(env, ["stop", "--port", String(PORT)]);
    await stop.exited;
    assert.match(stop.out(), /Stopping the notes server/);
    assert.equal(await Promise.race([a.exited, new Promise<string>((r) => setTimeout(() => r("still running"), 15_000))]), 0);

    // The event log tells the story: two starts, the second one turned away, a clean stop.
    const log = fs.readFileSync(path.join(root, "d", "logs", "notes.log"), "utf8");
    const lines = log.trimEnd().split("\n");
    for (const line of lines) if (!line.startsWith("    ")) assert.match(line, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}[+-]\d\d:\d\d \[server\] /, line);
    assert.equal(lines.filter((l) => / \[server\] start: Notes .*, pid \d+, Node v/.test(l)).length, 2, log);
    assert.match(log, /\[server\] didn't start: port \d+ is already in use by another copy of Notes/);
    assert.match(log, /\[server\] exit 3 after/);
    assert.match(log, /\[server\] stopping: asked to stop/);
    assert.match(log, /\[server\] exit 0 after \d+ s \(memory \d+ MB\)/);
  } finally {
    if (a.child.exitCode === null) a.child.kill();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// A crash (here: an exception thrown from a timer, by a preloaded module) is written
// down with its stack before the process ends with status 1, as Node would.
test("a crash goes into the event log with its stack", async () => {
  const root = await tempDir("notes-crash-");
  const env = { ...process.env, NOTES_APP_CONFIG_DIR: path.join(root, "c"), NOTES_APP_DATA_DIR: path.join(root, "d") };
  const boom = `data:text/javascript,setTimeout(function crashForTheTest(){ throw new Error("test crash 123") }, 2500)`;
  const child = spawn(process.execPath, [...nodeArgs, "--import", boom, MAIN, "--repo", path.join(root, "notes"), "--no-sync", "--port", String(PORT + 2)], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout!.on("data", (d) => (out += d));
  child.stderr!.on("data", (d) => (out += d));
  try {
    const code = await Promise.race([new Promise<number | null>((r) => child.on("exit", (c) => r(c))), new Promise<string>((r) => setTimeout(() => r("still running"), 20_000))]);
    assert.equal(code, 1, out);
    const log = fs.readFileSync(path.join(root, "d", "logs", "notes.log"), "utf8");
    assert.match(log, /\[server\] start: /);
    assert.match(log, /\[server\] CRASH \(uncaught exception\): Error: test crash 123\n {4}.*crashForTheTest/, log);
    assert.match(log, /\[server\] exit 1 after/);
  } finally {
    if (child.exitCode === null) child.kill();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// The old copy used to free the port first and delete the token last, so a new
// copy started in between lost its token and couldn't be stopped any more.
test("while shutting down it keeps the port; a launch waits, and the new copy can be stopped", async () => {
  const root = await tempDir("notes-restart-");
  const repo = path.join(root, "notes");
  const env = { ...process.env, NOTES_APP_CONFIG_DIR: path.join(root, "c"), NOTES_APP_DATA_DIR: path.join(root, "d") };
  const port = String(PORT + 1);
  const args = ["--repo", repo, "--port", port, "--sync-idle", "600", "--sync-interval", "0"];
  const tokenFile = path.join(root, "d", `control-${port}.token`);
  const command = async (...a: string[]) => {
    const p = start(env, [...a, "--port", port]);
    return { code: await p.exited, out: p.out() };
  };

  const a = start(env, args);
  try {
    await until(() => a.out().includes("open:"), "first copy listening");
    await new Promise((r) => setTimeout(r, 2000)); // the startup sync
    // Make the final sync slow.
    fs.writeFileSync(path.join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\nsleep 5\n", { mode: 0o755 });
    fs.writeFileSync(path.join(repo, "last.md"), "# Last\n");
    const oldToken = fs.readFileSync(tokenFile, "utf8");

    assert.match((await command("stop")).out, /Stopping the notes server/);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(a.child.exitCode, null, "still doing its final sync");
    const res = await fetch(`http://127.0.0.1:${port}/api/info`);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("x-notes-stopping"), "1");
    assert.equal((await command("running")).code, 0, "installers wait for it");
    assert.match((await command("stop")).out, /Stopping the notes server/);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(a.child.exitCode, null, "asking twice doesn't cut the final sync short");

    // Launching now waits for the old copy, then starts a new one.
    const launched = start(env, ["launch", "--no-window", ...args]);
    assert.equal(await launched.exited, 0, launched.out());
    assert.equal(await a.exited, 0);
    assert.match(sh(repo, "log", "--name-only", "--format=%s"), /last\.md/, "the final sync finished");
    assert.notEqual(fs.readFileSync(tokenFile, "utf8"), oldToken, "the new copy's token is in place");

    fs.rmSync(path.join(repo, ".git", "hooks", "pre-commit"));
    assert.match((await command("stop")).out, /Stopping the notes server/);
    await until(() => !fs.existsSync(tokenFile), "new copy exited");
  } finally {
    if (a.child.exitCode === null) a.child.kill();
    await command("stop");
    await new Promise((r) => setTimeout(r, 1000));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});
