import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluate, formats, MAX_BITS, plain, shorten } from "../../shared/calc.ts";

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

test("calc: answers too big to show are refused before they're worked out, and big ones show at once", () => {
  const quick = (s: string, fn: () => void, ms = 300) => {
    const t = performance.now();
    fn();
    const took = performance.now() - t;
    assert.ok(took < ms, `${s}: ${took.toFixed(0)} ms`);
  };
  // Each took seconds (1<<50000000: 38 s), worked out on every key.
  for (const s of ["1<<50000000", "1<<10000000", "(2^100000)^100", "2^200000", "3^100000", "(2^70000)*(2^70000)", "1 >> -200000"]) {
    quick(s, () => assert.throws(() => evaluate(s), /Too big/, s));
  }
  // Up to the limit they work, and showing every base is quick now (grouping was quadratic).
  for (const s of ["2^100000", "5000!", `1 << ${MAX_BITS - 1}`, "10^30000"]) quick(s, () => formats(evaluate(s)));
  assert.equal(formats(evaluate("2^100000")).dec.replace(/,/g, "").length, 30103);
  // Shifts both ways, and small bases to huge powers, as before.
  assert.equal(dec("8 >> 1"), "4");
  assert.equal(dec("1 >> -3"), "8");
  assert.equal(dec("-1 >> 3"), "-1");
  assert.equal(dec("1 << 0"), "1");
  assert.equal(dec("0 << 999999999"), "0");
  assert.equal(dec("1^1000000000"), "1");
  assert.equal(dec("(-1)^1000001"), "-1");
  assert.equal(dec("0^1000000"), "0");
});

test("calc: a very long answer is shown shortened (inserting or copying it gives all of it)", () => {
  assert.equal(shorten("12,345"), "12,345");
  const long = formats(evaluate("2^10000")).dec;
  const shown = shorten(long);
  assert.ok(shown.length < 450, String(shown.length));
  assert.ok(shown.startsWith(long.slice(0, 100)) && shown.includes(long.slice(-100)));
  assert.match(shown, /\(3,011 characters\)$/);
});
