// Markdown helpers shared by server and web UI (no Node APIs here).

export const NOTE_EXT = /\.(md|markdown)$/i;

const FRONT_MATTER_RE = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

/** Split off YAML front matter. Returns the raw YAML (without fences) and the body. */
export function splitFrontMatter(text: string): { yaml: string | null; body: string } {
  const m = FRONT_MATTER_RE.exec(text);
  if (!m) return { yaml: null, body: text };
  return { yaml: m[1], body: text.slice(m[0].length) };
}

/** Minimal reader for `tags:` in front matter: flow list, comma string, or block list. */
export function parseTags(yaml: string | null): string[] {
  if (!yaml) return [];
  const lines = yaml.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^tags\s*:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const rest = m[1].trim();
    const clean = (t: string) => t.trim().replace(/^["']|["']$/g, "").trim();
    if (rest.startsWith("[")) {
      return rest.replace(/^\[|\]$/g, "").split(",").map(clean).filter(Boolean);
    }
    if (rest) return rest.split(",").map(clean).filter(Boolean);
    const tags: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const item = /^\s*-\s+(.*)$/.exec(lines[j]);
      if (!item) break;
      tags.push(clean(item[1]));
    }
    return tags.filter(Boolean);
  }
  return [];
}

/** Title: first H1, else first non-empty line, else a name derived from the filename. */
export function extractTitle(text: string, filename: string): string {
  const { body } = splitFrontMatter(text);
  let inFence = false;
  let firstLine: string | null = null;
  // Line by line without splitting the whole text: the heading is nearly always in the first few
  // lines, and this runs on every save (1 ms for an 800 KB note when it split all of it).
  for (let from = 0; from <= body.length; ) {
    let to = body.indexOf("\n", from);
    if (to < 0) to = body.length;
    const line = body.slice(from, to > from && body.charCodeAt(to - 1) === 13 ? to - 1 : to).trimEnd();
    from = to + 1;
    if (/^\s{0,3}(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const h1 = /^\s{0,3}#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (h1) return h1[1].trim();
    if (firstLine === null && line.trim()) {
      firstLine = line.trim().replace(/^(#{1,6}|[-*+>]|\d+\.)\s+/, "").trim();
    }
  }
  if (firstLine) return firstLine.length > 80 ? firstLine.slice(0, 79) + "…" : firstLine;
  const stem = filename.slice(filename.lastIndexOf("/") + 1).replace(NOTE_EXT, "");
  const named = stem.replace(/^\d{8}-\d{6}-?/, "").replace(/[-_]+/g, " ").trim();
  return named || stem;
}


// --- Obsidian extras (tags, headings, templates, word count) ---------------------

/** True where a line starts: the start of the text, or after a line end (as "^" has it with the "m" flag). */
function lineStartsAt(text: string, at: number): boolean {
  if (at === 0) return true;
  const c = text.charCodeAt(at - 1);
  return c === 10 || c === 13 || c === 0x2028 || c === 0x2029;
}

/** The start of the line a fence marker at `at` opens or closes (at most three spaces or tabs before it), else -1. */
function fenceLine(text: string, at: number): number {
  let from = at;
  for (let n = 0; n < 3 && from > 0; n++) {
    const c = text.charCodeAt(from - 1);
    if (c !== 32 && c !== 9) break;
    from--;
  }
  return lineStartsAt(text, from) ? from : -1;
}

/**
 * Fenced code blocks: from the line that opens one (``` or ~~~, and a line after it) to the end of
 * the next line starting with the same marker, or to the end of the text.
 */
function fenceSpans(text: string): [number, number][] {
  const out: [number, number][] = [];
  // The next of each marker at or after `pos` (-1: no more), looked for again only once passed.
  let ticks = -2;
  let tildes = -2;
  for (let pos = 0; ; ) {
    if (ticks !== -1 && ticks < pos) ticks = text.indexOf("```", pos);
    if (tildes !== -1 && tildes < pos) tildes = text.indexOf("~~~", pos);
    const at = ticks < 0 ? tildes : tildes < 0 ? ticks : Math.min(ticks, tildes);
    if (at < 0) return out;
    const start = fenceLine(text, at);
    const firstEnd = start < 0 ? -1 : text.indexOf("\n", at + 3);
    if (firstEnd < 0) {
      pos = at + 1;
      continue;
    }
    const marker = at === ticks ? "```" : "~~~";
    let close = text.indexOf(marker, firstEnd + 1);
    while (close >= 0 && fenceLine(text, close) < 0) close = text.indexOf(marker, close + 1);
    if (close < 0) {
      out.push([start, text.length]);
      return out;
    }
    const lastEnd = text.indexOf("\n", close + 3);
    pos = lastEnd < 0 ? text.length : lastEnd;
    out.push([start, pos]);
  }
}

/**
 * Fenced code blocks and `inline code`, as [from, to) offsets in rising order: no tags, links or mentions in there.
 * Found by going from marker to marker with indexOf: the two regular expressions this was
 * (one for fences, one for `…`) took 1 to 2.5 ms on an 850 KB note with code in it, on each save.
 */
export function codeSpans(text: string): [number, number][] {
  const tick = text.indexOf("`");
  if (tick < 0 && !text.includes("~~~")) return [];
  const fences = fenceSpans(text);
  // Fences and inline code both come in rising order, so one walk merges them (inline code inside a fence is the fence's).
  const ranges: [number, number][] = [];
  let f = 0;
  let lineEnd = -2; // the first "\n" after `p` (-1: none), looked for again only once passed
  for (let p = tick; p >= 0; ) {
    while (f < fences.length && fences[f][1] <= p) ranges.push(fences[f++]);
    if (f < fences.length && fences[f][0] <= p) {
      p = text.indexOf("`", fences[f][1]);
      continue;
    }
    // `…`: something between the two, and no line end.
    const q = text.indexOf("`", p + 1);
    if (q < 0) break;
    if (q > p + 1) {
      if (lineEnd !== -1 && lineEnd <= p) lineEnd = text.indexOf("\n", p + 1);
      if (lineEnd === -1 || lineEnd > q) {
        ranges.push([p, q + 1]);
        p = text.indexOf("`", q + 1);
        continue;
      }
    }
    p = q;
  }
  while (f < fences.length) ranges.push(fences[f++]);
  return ranges.sort((x, y) => x[0] - y[0]);
}

/**
 * Answers "does [from, to) touch any of these ranges?" for questions asked in
 * rising order of `from` (as regex matches come): one walk over the ranges in
 * all, where asking each match against every range was quadratic in a long note.
 */
export function spanChecker(ranges: readonly (readonly [number, number])[]): (from: number, to?: number) => boolean {
  // Rising and apart already, as codeSpans gives them: used as they are (sorting 8,000 of them again was 0.8 ms).
  let merged = ranges;
  for (let k = 1; k < ranges.length; k++) {
    if (ranges[k][0] < ranges[k - 1][1]) {
      merged = mergedSpans(ranges);
      break;
    }
  }
  let i = 0;
  return (from, to = from + 1) => {
    while (i < merged.length && merged[i][1] <= from) i++;
    return i < merged.length && merged[i][0] < to;
  };
}

function mergedSpans(ranges: readonly (readonly [number, number])[]): [number, number][] {
  const sorted = ranges.map(([a, b]): [number, number] => [a, b]).sort((x, y) => x[0] - y[0]);
  const merged: [number, number][] = [];
  for (const r of sorted) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push(r);
  }
  return merged;
}

/**
 * An inline #tag: after the start of a line, a space or "(", letters, digits,
 * "_", "-" and "/" (nested tags), with at least one non-digit (so "#1" isn't one).
 * (For a line at a time, as the editor asks; a whole note goes through eachInlineTag.)
 */
export const INLINE_TAG = /(?<=^|[\s(])#([\p{L}\p{N}_/-]*[\p{L}_/-][\p{L}\p{N}_/-]*)/gu;

/** INLINE_TAG's name part, tried only where a "#" is (sticky). */
const TAG_NAME = /[\p{L}\p{N}_/-]*[\p{L}_/-][\p{L}\p{N}_/-]*/uy;
const WHITE_SPACE = /\s/;
/** What INLINE_TAG's look-behind takes before the "#": white space or "(". */
function tagMayFollow(code: number): boolean {
  return code === 32 || code === 10 || code === 40 || (code >= 9 && code <= 13) || (code > 127 && WHITE_SPACE.test(String.fromCharCode(code)));
}

/**
 * Every inline #tag of `body` outside code, in order: `fn(tag, at)` gets the tag as
 * written (no "#", no "/" or "-" at its end) and where its "#" is; returning true stops.
 * It goes from "#" to "#" with indexOf, where INLINE_TAG tried its look-behind at every
 * character: that was 0.7 ms on each save of an 850 KB note, tags or none; this is 0.03 ms.
 */
function eachInlineTag(body: string, fn: (tag: string, at: number) => boolean | void): void {
  // Code spans are only looked for once there's a candidate (most "#"s are headings).
  let skip: ((from: number) => boolean) | null = null;
  for (let at = body.indexOf("#"); at >= 0; at = body.indexOf("#", at + 1)) {
    if (at > 0 && !tagMayFollow(body.charCodeAt(at - 1))) continue;
    TAG_NAME.lastIndex = at + 1;
    const m = TAG_NAME.exec(body);
    if (!m) continue;
    skip ??= spanChecker(codeSpans(body));
    if (skip(at)) continue;
    const tag = m[0].replace(/[/-]+$/, "");
    if (tag && fn(tag, at)) return;
  }
}

/** The #tags written in a note's text (outside code), first spelling kept, no duplicates. */
export function inlineTags(body: string): string[] {
  const out = new Map<string, string>();
  eachInlineTag(body, (tag) => {
    const key = tag.toLowerCase();
    if (!out.has(key)) out.set(key, tag);
  });
  return [...out.values()];
}

/** Front-matter tags and inline #tags together (front matter first; "#" dropped; no duplicates). */
export function noteTags(text: string): string[] {
  const { yaml, body } = splitFrontMatter(text);
  const out = new Map<string, string>();
  for (const t of [...parseTags(yaml).map((t) => t.replace(/^#/, "")), ...inlineTags(body)]) {
    if (t && !out.has(t.toLowerCase())) out.set(t.toLowerCase(), t);
  }
  return [...out.values()];
}

/** A test for one tag: it is `want`, or nested under it ("project" takes "project/notes"). Null for no tag at all. */
function tagTest(want: string): ((tag: string) => boolean) | null {
  const w = want.replace(/^#/, "").toLowerCase();
  if (!w) return null;
  return (t) => {
    const l = t.toLowerCase();
    return l === w || l.startsWith(`${w}/`);
  };
}

/** True if a note's tags include `want`, or a nested tag under it ("project" matches "project/notes"). */
export function hasTag(tags: string[], want: string): boolean {
  const is = tagTest(want);
  return !!is && tags.some(is);
}

const TAG_CHAR = /[\p{L}\p{N}_/-]/u;

/**
 * Where a tag (or one nested under it, as hasTag has it) is first written in a note:
 * its entry in the front matter's `tags:`, else the first inline #tag outside code.
 * Offsets into `text`; an inline tag's take in its "#". Null: the note hasn't the tag.
 */
export function findTag(text: string, want: string): { from: number; to: number } | null {
  const is = tagTest(want);
  if (!is) return null;
  const fm = FRONT_MATTER_RE.exec(text);
  const bodyAt = fm ? fm[0].length : 0;
  const named = fm && parseTags(fm[1]).map((t) => t.replace(/^#/, "")).find(is);
  if (fm && named) {
    // The entry is in the lines from "tags:" on, as it was read: the first place it stands as a whole tag.
    const yamlAt = fm[0].indexOf("\n") + 1;
    const key = /^tags\s*:/m.exec(fm[1]);
    for (let i = fm[1].indexOf(named, key ? key.index + key[0].length : 0); i >= 0; i = fm[1].indexOf(named, i + 1)) {
      const before = fm[1][i - 1];
      const after = fm[1][i + named.length];
      if ((before && TAG_CHAR.test(before)) || (after && TAG_CHAR.test(after))) continue;
      return { from: yamlAt + i, to: yamlAt + i + named.length };
    }
  }
  let hit: { from: number; to: number } | null = null;
  eachInlineTag(bodyAt ? text.slice(bodyAt) : text, (tag, at) => {
    if (!is(tag)) return false;
    hit = { from: bodyAt + at, to: bodyAt + at + 1 + tag.length };
    return true;
  });
  return hit;
}

export interface Heading {
  level: number;
  text: string;
  /** 1-based line number. */
  line: number;
}

/** ATX headings (# …) outside code fences and front matter. */
export function noteHeadings(text: string): Heading[] {
  const out: Heading[] = [];
  const fm = FRONT_MATTER_RE.exec(text);
  const lines = text.split(/\r?\n/);
  let i = fm ? fm[0].split(/\r?\n/).length - 1 : 0;
  let inFence = false;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s{0,3}(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^\s{0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (m) out.push({ level: m[1].length, text: m[2].trim(), line: i + 1 });
  }
  return out;
}

/** The heading a [[Note#Heading]] link means: exact text first, then ignoring case and spacing. */
export function findHeading(text: string, heading: string): Heading | null {
  const all = noteHeadings(text);
  const norm = (s: string) => s.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
  return all.find((h) => h.text === heading) ?? all.find((h) => norm(h.text) === norm(heading)) ?? null;
}

/** The text under a heading, up to the next heading of the same or a higher level. */
export function sectionText(text: string, heading: Heading): string {
  const lines = text.split(/\r?\n/);
  const next = noteHeadings(text).find((h) => h.line > heading.line && h.level <= heading.level);
  return lines.slice(heading.line, next ? next.line - 1 : lines.length).join("\n");
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** YYYY-MM-DD in local time (the daily note's title). */
export function localDate(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/**
 * Fill a template: {{title}}, {{date}}, {{time}} (and {{date:YYYY-MM-DD HH:mm}}
 * style formats with YYYY, MM, DD, HH, mm). The new note is titled as asked:
 * the template's own H1 (its name) becomes "# title" unless it uses
 * {{title}}, and a template with no H1 gets one on top.
 */
export function fillTemplate(template: string, title: string, d: Date = new Date()): string {
  const fmt = (f: string) =>
    f.replace(/YYYY|MM|DD|HH|mm/g, (k) =>
      k === "YYYY" ? String(d.getFullYear()) : k === "MM" ? pad2(d.getMonth() + 1) : k === "DD" ? pad2(d.getDate()) : k === "HH" ? pad2(d.getHours()) : pad2(d.getMinutes()),
    );
  template = template.replace(/\r\n/g, "\n");
  const h1 = noteHeadings(template).find((h) => h.level === 1);
  if (h1 && !/\{\{\s*title\s*\}\}/i.test(h1.text)) {
    const lines = template.split("\n");
    lines[h1.line - 1] = "# {{title}}";
    template = lines.join("\n");
  }
  let out = template.replace(/\{\{\s*(title|date|time)(?::([^}]*))?\s*\}\}/gi, (_m, key: string, f?: string) => {
    const k = key.toLowerCase();
    if (k === "title") return title;
    if (f) return fmt(f.trim());
    return k === "date" ? fmt("YYYY-MM-DD") : fmt("HH:mm");
  });
  if (!noteHeadings(out).some((h) => h.level === 1)) {
    const { yaml } = splitFrontMatter(out);
    const fm = yaml !== null ? FRONT_MATTER_RE.exec(out)![0] : "";
    const rest = out.slice(fm.length).replace(/^\s*\n/, "");
    out = `${fm}# ${title}\n\n${rest}`;
  }
  return out;
}

/** Words in a piece of text (letters or digits in a row; "don't" and "e-mail" count once). */
export function countWords(text: string): number {
  const m = text.match(/[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu);
  return m ? m.length : 0;
}

const BULLET_LINE = /^[ \t]*(?:[-*+.]|\d{1,9}[.)])(?:[ \t]|$)/;
/**
 * A line that starts a bullet: "-", "*", "+" or "." (the owner's own), or a
 * number ("1." / "1)"), then a space or the end of the line. So "- [ ] task" is
 * one; "---", "-5" and ".gitignore" aren't.
 */
export function isBulletLine(line: string): boolean {
  return BULLET_LINE.test(line);
}
