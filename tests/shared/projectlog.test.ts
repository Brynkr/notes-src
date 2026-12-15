import assert from "node:assert/strict";
import { test } from "node:test";
import { applyLog, frontMatterField, isProjectLog, LOG_END, LOG_START, meetingNote, meetingOf, parseMeeting, renderLog, setProjectLog, transcriptPos } from "../../shared/projectlog.ts";

test("project log: front matter flag on and off, other fields kept", () => {
  const note = "---\ntags: [a]\n---\n# Apollo\n";
  const on = setProjectLog(note, true);
  assert.ok(isProjectLog(on));
  assert.equal(frontMatterField(on, "tags"), "[a]");
  assert.equal(setProjectLog(on, false), note);
  assert.ok(isProjectLog(setProjectLog("# Bare\n", true)));
  assert.equal(setProjectLog(setProjectLog("# Bare\n", true), false), "# Bare\n");
});

test("project log: a meeting note, where its transcript goes, and what's read back from it", () => {
  const when = new Date(2026, 11, 15, 9, 5);
  const m = meetingNote("Apollo", "Work/apollo.md", when);
  assert.equal(m.title, "Apollo — Meeting 2026-12-15 09:05");
  assert.equal(meetingOf(m.text), "Work/apollo.md");
  const at = transcriptPos(m.text);
  const filled = m.text.slice(0, at) + "We talked.\n\n**Decision:** Ship on Friday\n" + m.text.slice(at);
  assert.match(filled, /## Transcript\n\nWe talked\./);
  const withMore = filled.replace("## Decisions\n\n- \n", "## Decisions\n\n- Use Postgres\n- [x] Keep the API\n").replace("- [ ] \n", "- [ ] Alice: draft schema\n- [x] Bob: book room\n");
  const info = parseMeeting("Work/m1.md", m.title, withMore);
  assert.equal(info.when, "2026-12-15 09:05");
  assert.deepEqual(info.decisions, ["Use Postgres", "Keep the API", "Ship on Friday"]);
  assert.deepEqual(info.actions, [
    { text: "Alice: draft schema", done: false },
    { text: "Bob: book room", done: true },
  ]);
});

test("project log: the log's own part is rewritten in place", () => {
  const a = { path: "a.md", title: "Apollo — Meeting 2026-12-01 10:00", when: "2026-12-01 10:00", decisions: ["Use Postgres"], actions: [{ text: "Draft schema", done: false }] };
  const b = { path: "b.md", title: "Apollo — Meeting 2026-12-08 10:00", when: "2026-12-08 10:00", decisions: [], actions: [] };
  const r = renderLog([b, a], new Date(2026, 11, 15, 12, 0));
  assert.ok(r.indexOf("Meeting 2026-12-08") < r.indexOf("Meeting 2026-12-01")); // newest meeting first
  assert.match(r, /- 2026-12-01: Use Postgres \(\[\[Apollo — Meeting 2026-12-01 10:00\]\]\)/);
  assert.match(r, /- \[ \] Draft schema/);
  const log = "---\nproject-log: true\n---\n# Apollo\n\nGoals here.\n";
  const once = applyLog(log, r);
  assert.ok(once.startsWith(log.trimEnd()));
  const twice = applyLog(once.replace("Goals here.", "Goals changed."), renderLog([a], new Date(2026, 11, 16)));
  assert.equal(twice.split(LOG_START).length, 2);
  assert.equal(twice.split(LOG_END).length, 2);
  assert.match(twice, /Goals changed\./);
  assert.match(twice, /Meetings \(1\)/);
});
