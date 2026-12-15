import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluate, formats, plain } from "../../shared/calc.ts";

const dec = (s: string, ans?: bigint) => formats(evaluate(s, ans)).dec;

test("calc: arithmetic, precedence, functions", () => {
  assert.equal(dec("1 + 2 * 3"), "7");
  assert.equal(dec("(1 + 2) * 3"), "9");
  assert.equal(dec("2^3^2"), "512");
  assert.equal(dec("-2^2"), "-4");
  assert.equal(dec("7 / 2"), "3.5");
  assert.equal(dec("6 / 2"), "3");
  assert.equal(dec("10 % 4"), "2");
  assert.equal(dec("sqrt(16) + abs(-3)"), "7");
  assert.equal(dec("max(1, 9, 4)"), "9");
  assert.equal(dec("2pi"), formats(Math.PI * 2).dec);
  assert.equal(dec("5!"), "120");
  assert.equal(dec("1,000 * 3"), "3,000");
  assert.equal(dec("0.1 + 0.2"), "0.3");
  assert.equal(dec("ans * 2", 21n), "42");
  assert.equal(dec("(1 + 2"), "3"); // a missing ")" at the end is fine
  assert.equal(dec("2^100"), "1,267,650,600,228,229,401,496,703,205,376");
});

test("calc: hex, binary, octal in and out; bitwise", () => {
  const f = formats(evaluate("0xFF + 0b1"));
  assert.deepEqual(f, { dec: "256", hex: "0x100", bin: "0b1 0000 0000", oct: "0o400" });
  assert.equal(plain(f.bin!), "0b100000000");
  assert.equal(dec("0xF0 | 0x0F"), "255");
  assert.equal(dec("0xFF & 0b1010"), "10");
  assert.equal(dec("6 xor 3"), "5");
  assert.equal(dec("1 << 10"), "1,024");
  assert.equal(dec("~0"), "-1");
  assert.equal(formats(evaluate("-255")).hex, "-0xFF");
  assert.equal(formats(evaluate("1.5")).hex, null);
  assert.equal(dec("0o17"), "15");
});

test("calc: mistakes are errors, not crashes", () => {
  for (const s of ["1 +", "2 $ 3", "1 / 0", "foo(2)", "1.5 & 2", ")"]) assert.throws(() => evaluate(s), Error, s);
});
