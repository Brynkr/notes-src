// The calculator's sums (web/ui/calculator.ts shows them). A small parser, no
// eval: numbers in decimal, hex (0x1F), binary (0b1010) or octal (0o17), with
// + - * / % ^ (power), bitwise & | xor ~ << >>, brackets, a few functions and
// `ans` (the last answer). Integers stay exact up to any size (BigInt).

export type CalcValue = number | bigint;

export class CalcError extends Error {}

type Tok = { t: "num"; v: CalcValue } | { t: "id"; v: string } | { t: "op"; v: string };

const OPS = ["**", "<<", ">>", "+", "-", "*", "×", "÷", "/", "%", "^", "&", "|", "~", "(", ")", ",", "!"];

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const rest = src.slice(i);
    const based = /^0([xX][0-9a-fA-F_]+|[bB][01_]+|[oO][0-7_]+)/.exec(rest);
    if (based) {
      const digits = based[0].replace(/_/g, "");
      out.push({ t: "num", v: BigInt(digits.slice(0, 2).toLowerCase() + digits.slice(2)) });
      i += based[0].length;
      continue;
    }
    const dec = /^(?:\d[\d_,]*(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest);
    if (dec) {
      // Thousands separators: "1,000" is a thousand, but "max(1,2)" is two numbers.
      let text = dec[0];
      if (text.includes(",") && !/^\d{1,3}(,\d{3})+(\.\d*)?([eE][+-]?\d+)?$/.test(text)) text = text.slice(0, text.indexOf(","));
      const clean = text.replace(/[_,]/g, "");
      out.push({ t: "num", v: /^\d+$/.test(clean) ? BigInt(clean) : Number(clean) });
      i += text.length;
      continue;
    }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
    if (id) {
      out.push({ t: "id", v: id[0].toLowerCase() });
      i += id[0].length;
      continue;
    }
    const op = OPS.find((o) => rest.startsWith(o));
    if (!op) throw new CalcError(`Unexpected "${c}"`);
    out.push({ t: "op", v: op === "×" ? "*" : op === "÷" ? "/" : op === "**" ? "^" : op });
    i += op.length;
  }
  return out;
}

const num = (v: CalcValue) => (typeof v === "bigint" ? Number(v) : v);
const isInt = (v: CalcValue): v is bigint => typeof v === "bigint";
/** A whole number as BigInt for bitwise work; refuses fractions. */
function whole(v: CalcValue, what: string): bigint {
  if (typeof v === "bigint") return v;
  if (Number.isInteger(v)) return BigInt(v);
  throw new CalcError(`${what} needs whole numbers`);
}
/** Back to BigInt when a float result is a safe whole number (so 6/2 shows as hex 0x3). */
function tidy(v: CalcValue): CalcValue {
  if (typeof v === "number" && Number.isInteger(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER) return BigInt(v);
  return v;
}

const CONSTS: Record<string, number> = { pi: Math.PI, e: Math.E, tau: Math.PI * 2 };
const FUNCS: Record<string, (...a: number[]) => number> = {
  sqrt: Math.sqrt, cbrt: Math.cbrt, abs: Math.abs, round: Math.round, floor: Math.floor, ceil: Math.ceil, trunc: Math.trunc,
  sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos, atan: Math.atan,
  ln: Math.log, log: Math.log10, log10: Math.log10, log2: Math.log2, exp: Math.exp,
  min: Math.min, max: Math.max, pow: Math.pow, hypot: Math.hypot,
};

export function evaluate(src: string, ans: CalcValue = 0n): CalcValue {
  const toks = tokenize(src);
  let p = 0;
  const peek = () => toks[p];
  const isOp = (v: string) => peek()?.t === "op" && (peek() as { v: string }).v === v;
  const isWord = (v: string) => peek()?.t === "id" && (peek() as { v: string }).v === v;
  const expect = (v: string) => {
    if (!isOp(v)) throw new CalcError(`Expected "${v}"`);
    p++;
  };

  // Precedence, loosest first: |, xor, &, << >>, + -, * / %, unary, ^, postfix !
  const or = (): CalcValue => {
    let a = xor();
    while (isOp("|")) {
      p++;
      a = whole(a, "|") | whole(xor(), "|");
    }
    return a;
  };
  const xor = (): CalcValue => {
    let a = and();
    while (isWord("xor")) {
      p++;
      a = whole(a, "xor") ^ whole(and(), "xor");
    }
    return a;
  };
  const and = (): CalcValue => {
    let a = shift();
    while (isOp("&")) {
      p++;
      a = whole(a, "&") & whole(shift(), "&");
    }
    return a;
  };
  const shift = (): CalcValue => {
    let a = add();
    while (isOp("<<") || isOp(">>")) {
      const op = String(toks[p++].v);
      const b = whole(add(), op);
      a = op === "<<" ? whole(a, op) << b : whole(a, op) >> b;
    }
    return a;
  };
  const add = (): CalcValue => {
    let a = mul();
    while (isOp("+") || isOp("-")) {
      const op = String(toks[p++].v);
      const b = mul();
      if (isInt(a) && isInt(b)) a = op === "+" ? a + b : a - b;
      else a = tidy(op === "+" ? num(a) + num(b) : num(a) - num(b));
    }
    return a;
  };
  const mul = (): CalcValue => {
    let a = unary();
    for (;;) {
      if (isOp("*") || isOp("/") || isOp("%")) {
        const op = String(toks[p++].v);
        const b = unary();
        if (op === "*") a = isInt(a) && isInt(b) ? a * b : tidy(num(a) * num(b));
        else if (op === "%") {
          if (num(b) === 0) throw new CalcError("Division by zero");
          a = isInt(a) && isInt(b) ? a % b : tidy(num(a) % num(b));
        } else {
          if (num(b) === 0) throw new CalcError("Division by zero");
          a = isInt(a) && isInt(b) && a % b === 0n ? a / b : tidy(num(a) / num(b));
        }
      } else if (peek() && (peek()!.t === "num" || peek()!.t === "id" && (peek() as { v: string }).v !== "xor" || isOp("("))) {
        // Implied multiplication: 2pi, 3(4+1)
        const b = unary();
        a = isInt(a) && isInt(b) ? a * b : tidy(num(a) * num(b));
      } else return a;
    }
  };
  const unary = (): CalcValue => {
    if (isOp("-")) {
      p++;
      const v = unary();
      return isInt(v) ? -v : -v;
    }
    if (isOp("+")) {
      p++;
      return unary();
    }
    if (isOp("~")) {
      p++;
      return ~whole(unary(), "~");
    }
    return power();
  };
  const power = (): CalcValue => {
    const base = postfix();
    if (isOp("^")) {
      p++;
      const exp = unary(); // right-associative: 2^3^2 = 2^9
      if (isInt(base) && isInt(exp) && exp >= 0n) {
        if (exp > 100_000n) throw new CalcError("That power is too big");
        return base ** exp;
      }
      return tidy(Math.pow(num(base), num(exp)));
    }
    return base;
  };
  const postfix = (): CalcValue => {
    let v = atom();
    while (isOp("!")) {
      p++;
      const n = whole(v, "!");
      if (n < 0n || n > 5000n) throw new CalcError("Factorial needs 0 to 5000");
      let f = 1n;
      for (let k = 2n; k <= n; k++) f *= k;
      v = f;
    }
    return v;
  };
  const atom = (): CalcValue => {
    const t = peek();
    if (!t) throw new CalcError("Unfinished sum");
    if (t.t === "num") {
      p++;
      return t.v;
    }
    if (t.t === "op" && t.v === "(") {
      p++;
      const v = or();
      if (peek()) expect(")"); // a missing ")" at the end is forgiven
      return v;
    }
    if (t.t === "id") {
      p++;
      if (t.v === "ans") return ans;
      if (t.v in CONSTS) return CONSTS[t.v];
      const fn = FUNCS[t.v];
      if (fn) {
        const args: CalcValue[] = [];
        if (isOp("(")) {
          p++;
          if (!isOp(")")) {
            args.push(or());
            while (isOp(",")) {
              p++;
              args.push(or());
            }
          }
          if (peek()) expect(")");
        } else args.push(unary()); // sqrt 2
        if (t.v === "abs" && args.length === 1 && isInt(args[0])) return args[0] < 0n ? -args[0] : args[0];
        return tidy(fn(...args.map(num)));
      }
      throw new CalcError(`Unknown name "${t.v}"`);
    }
    throw new CalcError(`Unexpected "${t.v}"`);
  };

  if (!toks.length) throw new CalcError("");
  const v = or();
  if (p < toks.length) throw new CalcError(`Unexpected "${toks[p].v}"`);
  if (typeof v === "number" && !Number.isFinite(v)) throw new CalcError(Number.isNaN(v) ? "Not a number" : "Too big");
  return v;
}

function group(s: string, every: number, sep: string): string {
  let out = "";
  for (let i = s.length; i > 0; i -= every) out = s.slice(Math.max(0, i - every), i) + (out ? sep + out : "");
  return out;
}

export interface CalcFormats {
  dec: string;
  /** Null for fractions (hex and binary are for whole numbers). */
  hex: string | null;
  bin: string | null;
  oct: string | null;
}

/** The answer in each base. Binary is grouped in fours, decimal in thousands. */
export function formats(v: CalcValue): CalcFormats {
  if (typeof v === "number") {
    const dec = Math.abs(v) >= 1e21 || (Math.abs(v) < 1e-6 && v !== 0) ? v.toExponential(12).replace(/\.?0+e/, "e") : String(Number(v.toPrecision(15)));
    return { dec, hex: null, bin: null, oct: null };
  }
  const neg = v < 0n;
  const a = neg ? -v : v;
  const sign = neg ? "-" : "";
  return {
    dec: sign + group(a.toString(10), 3, ","),
    hex: `${sign}0x${a.toString(16).toUpperCase()}`,
    bin: `${sign}0b${group(a.toString(2), 4, " ")}`,
    oct: `${sign}0o${a.toString(8)}`,
  };
}

/** What gets typed into the note for a format (no grouping, so it reads back as the same number). */
export function plain(f: string): string {
  return f.replace(/[ ,]/g, "");
}
