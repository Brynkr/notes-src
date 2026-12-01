import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPattern, findInText, replaceInText } from "../../shared/grep.ts";

const re = (q: string, o = {}) => {
  const r = buildPattern(q, o);
  assert.ok(r instanceof RegExp, String(r));
  return r as RegExp;
};

test("plain search is literal and case-insensitive by default", () => {
  const m = findInText("a.b\nA.B and a.b\naxb", re("a.b"));
  assert.deepEqual(m.map((x) => [x.line, x.col]), [[1, 0], [2, 0], [2, 8]]);
});

test("case, whole word and regex options", () => {
  assert.equal(findInText("Pin pin spin", re("pin", { caseSensitive: true })).length, 2);
  assert.deepEqual(findInText("Pin pin spin", re("pin", { wholeWord: true })).map((x) => x.col), [0, 4]);
  assert.deepEqual(findInText("x1 y22 z", re("\\w(\\d+)", { regex: true })).map((x) => x.len), [2, 3]);
  assert.match(String(buildPattern("(", { regex: true })), /Not a valid regular expression/);
  assert.match(String(buildPattern("")), /Type something/);
});

test("empty matches don't loop; long lines are cut around the match", () => {
  assert.equal(findInText("abc\n", re("^", { regex: true })).length, 0);
  const long = "x".repeat(1000) + "needle" + "y".repeat(1000);
  const [m] = findInText(long, re("needle"));
  assert.equal(m.col, 1000);
  assert.ok(m.text.length < 300);
  assert.equal(m.text.slice(m.at, m.at + 6), "needle");
});

test("replace: literal text stays literal, regex can use groups, line endings kept", () => {
  assert.deepEqual(replaceInText("cost $5\r\ncost $6\r\n", re("cost"), "price $&", false), { text: "price $& $5\r\nprice $& $6\r\n", count: 2 });
  assert.deepEqual(replaceInText("read_pin(4)\nread_pin(17)", re("read_pin\\((\\d+)\\)", { regex: true }), "pin[$1]", true), { text: "pin[4]\npin[17]", count: 2 });
  assert.deepEqual(replaceInText("a\nb", re("z"), "q", false), { text: "a\nb", count: 0 });
});
