// RemoteVnV test runs (IDE mode, Work mode): which lines of a Python testware
// file are tests, whether a file is in a testware repository, and the command
// line a run uses. Pure, so the page and the server agree and it's unit-tested.
//
// A test is a function or method whose name starts with one of the prefixes
// ("test_", "manual_"): `rv <product> <test> <flags>` takes that name.

/** What Settings → IDE mode starts with. */
export const TESTRUN_DEFAULTS = {
  /** Folder names that mark a testware repository (anywhere in a file's path). */
  repos: "pyIntegrationTestFramework",
  prefixes: "test_, manual_",
  /** The script looked for by name when no location is set (any letter case). */
  scriptName: "RemoteVnV.sh",
} as const;

/** "test_, manual_" → ["test_", "manual_"] (commas, semicolons or spaces between). */
export function listSetting(s: string): string[] {
  return s
    .split(/[,;\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

export interface PyTest {
  /** The function's name ("test_PCMResumeLastWaypointPosition"). */
  name: string;
  /** The class it's a method of, if any. */
  cls: string | null;
  /** The line of its `def`, from 1. */
  line: number;
}

/** A document by line (from 1), so an 8,000-line file isn't split to look at a few of its lines. */
export interface Lines {
  count: number;
  line(n: number): string;
}

export function linesOf(text: string): Lines {
  const all = text.split(/\r?\n/);
  return { count: all.length, line: (n) => all[n - 1] ?? "" };
}

const DEF = /^[ \t]*(?:async[ \t]+)?def[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*\(/;
const CLASS = /^[ \t]*class[ \t]+([A-Za-z_][A-Za-z0-9_]*)/;

/** A line's indentation in columns (a tab goes to the next multiple of 8, as Python counts it). */
function indentOf(line: string): number {
  let n = 0;
  for (const ch of line) {
    if (ch === " ") n++;
    else if (ch === "\t") n += 8 - (n % 8);
    else break;
  }
  return n;
}

/** Nothing to go by: an empty line or a comment. */
function isBlank(line: string): boolean {
  const t = line.trimStart();
  return t === "" || t.startsWith("#");
}

function isTestName(name: string, prefixes: readonly string[]): boolean {
  return prefixes.some((p) => p && name.startsWith(p) && name.length > p.length);
}

/** The class a `def` on line `n` is a method of. */
function classOf(doc: Lines, n: number): string | null {
  let limit = indentOf(doc.line(n));
  for (let i = n - 1; i >= 1 && limit > 0; i--) {
    const line = doc.line(i);
    if (isBlank(line)) continue;
    const ind = indentOf(line);
    if (ind >= limit) continue;
    const c = CLASS.exec(line);
    if (c) return c[1];
    limit = ind; // a function it's nested in, or a block: keep looking further out
  }
  return null;
}

/** The test whose `def` is on line `n` (from 1), or null when that line isn't one. */
export function testOnLine(doc: Lines, n: number, prefixes: readonly string[]): PyTest | null {
  if (n < 1 || n > doc.count) return null;
  const m = DEF.exec(doc.line(n));
  if (!m || !isTestName(m[1], prefixes)) return null;
  return { name: m[1], cls: classOf(doc, n), line: n };
}

/**
 * The test line `n` is part of: its `def` line, a decorator above it, or anywhere
 * in its body (a helper function nested in a test counts as the test).
 */
export function testAround(doc: Lines, n: number, prefixes: readonly string[]): PyTest | null {
  if (n < 1 || n > doc.count) return null;
  const here = testOnLine(doc, n, prefixes);
  if (here) return here;
  // On a decorator: the def it belongs to is a few lines down, at the same indentation.
  if (doc.line(n).trimStart().startsWith("@")) {
    const ind = indentOf(doc.line(n));
    for (let i = n + 1; i <= Math.min(doc.count, n + 30); i++) {
      const line = doc.line(i);
      if (isBlank(line)) continue;
      if (indentOf(line) !== ind) break;
      if (line.trimStart().startsWith("@")) continue;
      return testOnLine(doc, i, prefixes);
    }
    return null;
  }
  // In a body: walk up to the nearest def that is less indented than where we are.
  let limit = -1;
  for (let i = n; i >= 1; i--) {
    const line = doc.line(i);
    // The ")" that ends a signature written over several lines sits at the def's own indentation: not a step out.
    if (isBlank(line) || /^[)\]}]/.test(line.trimStart())) continue;
    const ind = indentOf(line);
    if (limit < 0) limit = ind; // the first real line at or above the cursor says how deep we are
    else if (ind < limit) {
      const t = testOnLine(doc, i, prefixes);
      if (t) return t;
      if (CLASS.test(line)) return null; // straight in a class body, not in a method
      limit = ind; // a helper function inside a test, or a block: keep looking further out
    }
    if (limit === 0) return null;
  }
  return null;
}

/** Every test in a file, in order (the run dialog's list when a file is picked in the tree). */
export function testsIn(text: string, prefixes: readonly string[]): PyTest[] {
  const doc = linesOf(text);
  const out: PyTest[] = [];
  for (let n = 1; n <= doc.count; n++) {
    const t = testOnLine(doc, n, prefixes);
    if (t) out.push(t);
  }
  return out;
}

/** Is this file in a testware repository: does a folder on its path have one of the names? Either separator, any letter case. */
export function inTestware(path: string, repos: readonly string[]): boolean {
  if (!/\.py$/i.test(path) || !repos.length) return false;
  const want = new Set(repos.map((r) => r.toLowerCase()));
  const parts = path.split(/[\\/]+/);
  for (let i = 0; i < parts.length - 1; i++) if (want.has(parts[i].toLowerCase())) return true;
  return false;
}

/** One word for a POSIX shell: as it is when it's plain, else in single quotes. */
export function shellWord(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

export interface TestRun {
  product: string;
  test: string;
  /** Typed as it would be in a shell ("-l -i0", or with a pipe after it): passed on as written. */
  flags: string;
}

/** "REMAL test_X -l -i0": what follows the script (or `rv`) on the command line. */
export function runArgs(run: TestRun): string {
  return [shellWord(run.product.trim()), shellWord(run.test.trim()), run.flags.trim()].filter(Boolean).join(" ");
}

/** Why a run can't be started, or null when it can. */
export function runProblem(run: TestRun): string | null {
  if (!run.product.trim()) return "Say which product to test.";
  if (!run.test.trim()) return "Say which test to run.";
  if (/[\r\n\0]/.test(run.product + run.test + run.flags)) return "The product, test and flags must each be on one line.";
  if (run.product.length > 200 || run.test.length > 400 || run.flags.length > 2000) return "That is too long to be a product, a test or flags.";
  return null;
}

/**
 * Where a script named by the setting could be, given the files of a folder (paths
 * with "/"): the file whose path ends with `wanted` (whole folder names, any letter
 * case), the shortest such path first. `wanted` "" looks for the default script name.
 */
export function pickScript(files: readonly string[], wanted: string): string | null {
  const want = (wanted.trim() || TESTRUN_DEFAULTS.scriptName).replace(/\\/g, "/").replace(/^\.?\/+/, "").toLowerCase();
  let best: string | null = null;
  for (const f of files) {
    const low = f.toLowerCase();
    if (low !== want && !low.endsWith(`/${want}`)) continue;
    if (best === null || f.split("/").length < best.split("/").length || (f.split("/").length === best.split("/").length && f < best)) best = f;
  }
  return best;
}
