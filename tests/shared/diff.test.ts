import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { changedLines, lineDiff } from "../../shared/diff.ts";

const show = (a: string, b: string) => lineDiff(a, b).map((o) => ({ same: " ", add: "+", del: "-" })[o.kind] + o.line);

test("lineDiff marks additions and removals with shared context", () => {
  assert.deepEqual(show("a\nb\nc", "a\nB\nc\nd"), [" a", "-b", "+B", " c", "+d"]);
  assert.deepEqual(show("same", "same"), [" same"]);
  assert.deepEqual(show("", "x"), ["-", "+x"]);
});

test("lineDiff applied to `from` yields `to`", () => {
  const from = "# T\n\none\ntwo\nthree\nfour\n";
  const to = "# T\n\nzero\none\nthree\nfour and more\n";
  const ops = lineDiff(from, to);
  assert.equal(ops.filter((o) => o.kind !== "del").map((o) => o.line).join("\n"), to);
  assert.equal(ops.filter((o) => o.kind !== "add").map((o) => o.line).join("\n"), from);
});

describe("changedLines (the editor's change gutter)", () => {
  const marks = (a: string, b: string) => Object.fromEntries(changedLines(a, b));

  test("nothing changed", () => {
    assert.deepEqual(marks("a\nb\nc", "a\nb\nc"), {});
  });

  test("added, modified and removed lines", () => {
    assert.deepEqual(marks("a\nb\nc", "a\nx\nb\nc"), { 2: "add" });
    assert.deepEqual(marks("a\nb\nc", "a\nB\nc"), { 2: "mod" });
    assert.deepEqual(marks("a\nb\nc\nd", "a\nd"), { 2: "del" });
    assert.deepEqual(marks("a\nb", "a"), { 1: "del" });
  });

  test("scattered edits in a long file stay separate", () => {
    const lines = Array.from({ length: 8000 }, (_, i) => `line ${i}`);
    const edited = lines.slice();
    edited[10] = "changed";
    edited[7990] = "changed too";
    edited.splice(4000, 0, "new");
    const m = changedLines(lines.join("\n"), edited.join("\n"));
    assert.deepEqual(Object.fromEntries(m), { 11: "mod", 4001: "add", 7992: "mod" });
  });

  test("past the edit limit: the changed region is marked modified", () => {
    const a = Array.from({ length: 50 }, (_, i) => `a${i}`).join("\n");
    const b = Array.from({ length: 50 }, (_, i) => `b${i}`).join("\n");
    const m = changedLines(a, b, 10);
    assert.equal(m.size, 50);
    assert.ok([...m.values()].every((v) => v === "mod"));
  });
});
