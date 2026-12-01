// Find in files (IDE mode): matching and replacing inside one file's text.
// Used by the server for /api/grep and /api/replace; pure, so it's unit-tested.

export interface GrepOptions {
  regex?: boolean;
  caseSensitive?: boolean;
  wholeWord?: boolean;
}

export interface LineMatch {
  /** 1-based line number. */
  line: number;
  /** 0-based column (UTF-16) of the match in the line. */
  col: number;
  /** Length of the match. */
  len: number;
  /** The line's text (cut down around the match if very long). */
  text: string;
  /** Where the match starts in `text` (differs from col when the line was cut). */
  at: number;
}

/** Long lines are cut to this around the match, so results stay small. */
const SHOW = 240;
/** Regexes only look at lines up to this long (a runaway pattern can't stall the server for long). */
const REGEX_LINE_LIMIT = 4000;

/** The RegExp for a query (global), or an error message for a bad regex. */
export function buildPattern(query: string, opts: GrepOptions = {}): RegExp | string {
  if (!query) return "Type something to find.";
  let src = opts.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (opts.wholeWord) src = `(?<![\\p{L}\\p{N}_])(?:${src})(?![\\p{L}\\p{N}_])`;
  try {
    return new RegExp(src, `gu${opts.caseSensitive ? "" : "i"}`);
  } catch (err) {
    return `Not a valid regular expression: ${(err as Error).message.replace(/^Invalid regular expression: /, "")}`;
  }
}

/** Matches in a text, line by line, up to `max`. */
export function findInText(text: string, re: RegExp, max = 200): LineMatch[] {
  const out: LineMatch[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length && out.length < max; i++) {
    const line = lines[i];
    if (line.length > REGEX_LINE_LIMIT) continue;
    re.lastIndex = 0;
    for (let m = re.exec(line); m && out.length < max; m = re.exec(line)) {
      if (m[0].length === 0) {
        re.lastIndex++; // an empty match (e.g. ^): skip it, don't loop
        continue;
      }
      let shown = line;
      let at = m.index;
      if (line.length > SHOW) {
        const start = Math.max(0, m.index - 60);
        shown = (start > 0 ? "…" : "") + line.slice(start, start + SHOW) + (start + SHOW < line.length ? "…" : "");
        at = m.index - start + (start > 0 ? 1 : 0);
      }
      out.push({ line: i + 1, col: m.index, len: m[0].length, text: shown, at });
    }
  }
  return out;
}

/** Replace every match in a text. Regex replacements may use $1, $&…; plain ones are taken literally. */
export function replaceInText(text: string, re: RegExp, replacement: string, regex: boolean): { text: string; count: number } {
  let count = 0;
  const lines = text.split(/(\r?\n)/); // keep the line breaks as they are
  for (let i = 0; i < lines.length; i += 2) {
    if (lines[i].length > REGEX_LINE_LIMIT) continue;
    re.lastIndex = 0;
    lines[i] = lines[i].replace(re, (...args: unknown[]) => {
      const whole = args[0] as string;
      if (!whole) return whole;
      count++;
      if (!regex) return replacement;
      // Expand $1, $&, $$ … against this match.
      const groups = args.slice(1, -2).filter((a) => typeof a === "string" || a === undefined) as (string | undefined)[];
      return replacement.replace(/\$(\$|&|\d{1,2})/g, (_, k: string) => (k === "$" ? "$" : k === "&" ? whole : (groups[Number(k) - 1] ?? "")));
    });
  }
  return { text: lines.join(""), count };
}
