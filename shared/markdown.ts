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
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trimEnd();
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

/** Fenced code blocks and `inline code`, as [from, to) offsets: no tags or mentions in there. */
export function codeSpans(text: string): [number, number][] {
  const ranges: [number, number][] = [];
  const fence = /^[ \t]{0,3}(```|~~~)[^\n]*\n[\s\S]*?(?:^[ \t]{0,3}\1[^\n]*$|(?![\s\S]))/gm;
  for (let m = fence.exec(text); m; m = fence.exec(text)) ranges.push([m.index, m.index + m[0].length]);
  const inline = /`[^`\n]+`/g;
  for (let m = inline.exec(text); m; m = inline.exec(text)) {
    if (!ranges.some(([a, b]) => m!.index >= a && m!.index < b)) ranges.push([m.index, m.index + m[0].length]);
  }
  return ranges;
}

/**
 * An inline #tag: after the start of a line, a space or "(", letters, digits,
 * "_", "-" and "/" (nested tags), with at least one non-digit (so "#1" isn't one).
 */
export const INLINE_TAG = /(?<=^|[\s(])#([\p{L}\p{N}_/-]*[\p{L}_/-][\p{L}\p{N}_/-]*)/gu;

/** The #tags written in a note's text (outside code), first spelling kept, no duplicates. */
export function inlineTags(body: string): string[] {
  if (!body.includes("#")) return [];
  // Code spans are only looked for once there's a candidate (most "#"s are headings).
  let skip: [number, number][] | null = null;
  const out = new Map<string, string>();
  INLINE_TAG.lastIndex = 0;
  for (let m = INLINE_TAG.exec(body); m; m = INLINE_TAG.exec(body)) {
    const at = m.index;
    skip ??= codeSpans(body);
    if (skip.some(([a, b]) => at >= a && at < b)) continue;
    const tag = m[1].replace(/[/-]+$/, "");
    if (tag && !out.has(tag.toLowerCase())) out.set(tag.toLowerCase(), tag);
  }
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

/** True if a note's tags include `want`, or a nested tag under it ("project" matches "project/notes"). */
export function hasTag(tags: string[], want: string): boolean {
  const w = want.replace(/^#/, "").toLowerCase();
  return !!w && tags.some((t) => {
    const l = t.toLowerCase();
    return l === w || l.startsWith(`${w}/`);
  });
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
