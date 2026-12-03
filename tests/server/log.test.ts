import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { log, openLog, PageErrorLimiter, stamp, tail } from "../../server/log.ts";
import { tempDir } from "../helpers.ts";

test("stamp: local time with milliseconds and the UTC offset", () => {
  const s = stamp(new Date(2026, 11, 4, 9, 5, 7, 42));
  assert.match(s, /^2026-12-04T09:05:07\.042[+-]\d\d:\d\d$/);
});

test("log: one line per entry, later lines indented; tail reads them back; rotates when big", async () => {
  const dir = await tempDir("notes-log-");
  const file = openLog(dir);
  assert.equal(file, path.join(dir, "logs", "notes.log"));
  log("server", "start");
  log("page", "error: x\nat f (app.js:1:2)");
  const lines = fs.readFileSync(file, "utf8").split("\n");
  assert.match(lines[0], / \[server\] start$/);
  assert.match(lines[1], / \[page\] error: x$/);
  assert.equal(lines[2], "    at f (app.js:1:2)");
  assert.deepEqual(tail(2), [lines[1], lines[2]]);
  assert.equal(tail(50).length, 3);

  // Past about 2 MB the file moves to notes.log.1 and a new one starts.
  fs.appendFileSync(file, "x".repeat(2_100_000) + "\n");
  log("server", "after rotation");
  assert.ok(fs.existsSync(`${file}.1`));
  assert.match(fs.readFileSync(file, "utf8"), /^\S+ \[server\] after rotation\n$/);
  // tail on a big file reads only its end, and drops the partial first line.
  fs.renameSync(`${file}.1`, file);
  log("server", "end");
  const t = tail(2);
  assert.equal(t.length, 1, "the 2 MB line was cut by the 64 KB read, so it's left out");
  assert.match(t[0], /\[server\] end$/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("PageErrorLimiter: at most N a minute", () => {
  let now = 0;
  const limit = new PageErrorLimiter(3, () => now);
  assert.deepEqual([limit.allow(), limit.allow(), limit.allow(), limit.allow()], [true, true, true, false]);
  now = 59_000;
  assert.equal(limit.allow(), false);
  now = 60_001;
  assert.equal(limit.allow(), true);
});
