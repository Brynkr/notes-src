// Between the editor's world (offsets into a CodeMirror document, the app's
// paths) and the Language Server Protocol's (line and character positions,
// file: addresses, snippets, Markdown). Pure functions, unit-tested in
// tests/web/lspconvert.test.ts; nothing here touches the page.

import type { ChangeSet, Text } from "@codemirror/state";
import type { LspKind, LspRootDto } from "../../../shared/types.ts";
import type { ContentChange, Markup, Position, Range, TextEdit } from "./protocol.ts";

// --- which files ---------------------------------------------------------------------

const LANGUAGES: Record<string, { kind: LspKind; languageId: string }> = {
  c: { kind: "cpp", languageId: "c" },
  h: { kind: "cpp", languageId: "c" },
  cpp: { kind: "cpp", languageId: "cpp" },
  cc: { kind: "cpp", languageId: "cpp" },
  cxx: { kind: "cpp", languageId: "cpp" },
  hpp: { kind: "cpp", languageId: "cpp" },
  hh: { kind: "cpp", languageId: "cpp" },
  hxx: { kind: "cpp", languageId: "cpp" },
  ino: { kind: "cpp", languageId: "cpp" },
  py: { kind: "python", languageId: "python" },
  pyw: { kind: "python", languageId: "python" },
  pyi: { kind: "python", languageId: "python" },
};

/** The language server kind and protocol language name for a file, or null when no server covers it. */
export function languageOf(path: string): { kind: LspKind; languageId: string } | null {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return null;
  return LANGUAGES[name.slice(dot + 1).toLowerCase()] ?? null;
}

// --- positions -----------------------------------------------------------------------

/** A protocol position as an offset into `doc`, kept inside the document and the line. */
export function posToOffset(doc: Text, pos: Position): number {
  if (pos.line < 0) return 0;
  if (pos.line >= doc.lines) return doc.length;
  const line = doc.line(pos.line + 1);
  return Math.min(line.from + Math.max(0, pos.character), line.to);
}

export function offsetToPos(doc: Text, offset: number): Position {
  const line = doc.lineAt(Math.max(0, Math.min(offset, doc.length)));
  return { line: line.number - 1, character: Math.max(0, Math.min(offset, doc.length)) - line.from };
}

export function rangeToOffsets(doc: Text, range: Range): { from: number; to: number } {
  const from = posToOffset(doc, range.start);
  return { from, to: Math.max(from, posToOffset(doc, range.end)) };
}

export function offsetsToRange(doc: Text, from: number, to: number): Range {
  return { start: offsetToPos(doc, from), end: offsetToPos(doc, to) };
}

/**
 * An edit as the protocol's incremental changes. A server applies them one after
 * another, each to the result of the one before, so they go last-in-the-document
 * first: then every range can be given in the document as it was before the edit.
 */
export function contentChanges(before: Text, changes: ChangeSet): ContentChange[] {
  const out: ContentChange[] = [];
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    out.push({ range: offsetsToRange(before, fromA, toA), text: inserted.toString() });
  });
  return out.reverse();
}

// --- text edits ----------------------------------------------------------------------

function lineStartsOf(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
}

/** Apply a server's edits to a file that isn't open in an editor (rename across files). */
export function applyTextEdits(text: string, edits: TextEdit[]): string {
  const starts = lineStartsOf(text);
  const offset = (p: Position): number => {
    if (p.line >= starts.length) return text.length;
    const start = starts[Math.max(0, p.line)];
    const end = p.line + 1 < starts.length ? starts[p.line + 1] - 1 : text.length;
    // A line ending in \r\n: the \r is not part of the line's characters.
    const lineEnd = end > start && text.charCodeAt(end - 1) === 13 ? end - 1 : end;
    return Math.min(start + Math.max(0, p.character), lineEnd);
  };
  // Last first, so earlier offsets stay right. Edits at one place keep their order: the later one goes in first.
  const placed = edits.map((e, i) => ({ from: offset(e.range.start), to: offset(e.range.end), text: e.newText, i })).sort((a, b) => b.from - a.from || b.i - a.i);
  let out = text;
  for (const e of placed) out = out.slice(0, e.from) + e.text + out.slice(Math.max(e.from, e.to));
  return out;
}

// --- file addresses ------------------------------------------------------------------

/** A file: address in one spelling, so two for the same file compare equal (escapes decoded, a lower-case drive letter). */
export function normUri(uri: string): string {
  let u = uri;
  try {
    u = decodeURIComponent(uri);
  } catch {
    /* a stray %: compare as written */
  }
  return u.replace(/^file:\/\/\/([A-Za-z]):/, (_m, d: string) => `file:///${d.toLowerCase()}:`);
}

/** The address of one of the app's paths ("Work/a.py", "@ab12/src/a.c") inside its folder. */
export function pathToUri(root: LspRootDto, path: string): string {
  const rel = path.slice(root.prefix.length);
  return `${root.uri}/${rel.split("/").map(encodeURIComponent).join("/")}`;
}

/** The folder a path lives in: an outside folder by its "@<id>/" prefix, else the notes folder. */
export function rootOfPath(roots: LspRootDto[], path: string): LspRootDto | null {
  if (path.startsWith("@")) return roots.find((r) => r.prefix && path.startsWith(r.prefix)) ?? null;
  return roots.find((r) => r.prefix === "") ?? null;
}

/** The app's path for a file: address, or null when it is in none of the open folders. */
export function uriToPath(roots: LspRootDto[], uri: string): string | null {
  const n = normUri(uri);
  let best: { root: LspRootDto; base: string } | null = null;
  for (const root of roots) {
    const base = normUri(root.uri);
    if (n.startsWith(base + "/") && (!best || base.length > best.base.length)) best = { root, base };
  }
  return best ? best.root.prefix + n.slice(best.base.length + 1) : null;
}

/** A short name for a file: address, for lists ("…/include/stdio.h"). */
export function uriLabel(uri: string): string {
  const parts = normUri(uri).replace(/^file:\/\//, "").split("/");
  return parts.length > 3 ? `…/${parts.slice(-2).join("/")}` : parts.join("/");
}

// --- snippets ------------------------------------------------------------------------

/**
 * A protocol snippet ("printf(${1:format}, $2)$0") as CodeMirror's template
 * ("printf(${1:format}, ${2})${}"). Tab stops and their default text carry over;
 * a choice becomes its first option; variables become their default or nothing.
 */
export function convertSnippet(src: string): string {
  let i = 0;
  const esc = (s: string) => s.replace(/[{}]/g, "\\$&");

  /** Reads up to an unescaped "}" (when `nested`) or the end; placeholders inside become their default text. */
  function plain(nested: boolean): string {
    let out = "";
    while (i < src.length) {
      const ch = src[i];
      if (ch === "\\" && i + 1 < src.length) {
        out += src[i + 1];
        i += 2;
      } else if (ch === "}" && nested) {
        break;
      } else if (ch === "$") {
        out += field(true);
      } else {
        out += ch;
        i++;
      }
    }
    return out;
  }

  /** At a "$": a tab stop or variable. `flat` returns just its default text (inside another placeholder). */
  function field(flat: boolean): string {
    i++; // the $
    let m = /^\d+/.exec(src.slice(i));
    if (m) {
      i += m[0].length;
      return flat ? "" : m[0] === "0" ? "${}" : `\${${m[0]}}`;
    }
    m = /^[A-Za-z_]\w*/.exec(src.slice(i));
    if (m) {
      i += m[0].length; // a variable ($TM_FILENAME): nothing to offer
      return "";
    }
    if (src[i] !== "{") return "$";
    i++; // the {
    const num = /^\d+/.exec(src.slice(i));
    const name = num ? null : /^[A-Za-z_]\w*/.exec(src.slice(i));
    i += (num ?? name)?.[0].length ?? 0;
    let text = "";
    if (src[i] === ":") {
      i++;
      text = plain(true);
    } else if (src[i] === "|") {
      const end = src.indexOf("|}", i);
      const choices = src.slice(i + 1, end < 0 ? src.length : end);
      text = choices.split(",")[0] ?? "";
      i = end < 0 ? src.length : end + 1;
    } else if (src[i] === "/") {
      // A transform (${1/regex/format/}): skip it.
      while (i < src.length && src[i] !== "}") i += src[i] === "\\" ? 2 : 1;
    }
    if (src[i] === "}") i++;
    if (!num) return text; // a variable: its default
    if (flat) return text;
    if (num[0] === "0") return text ? `\${${esc(text)}}` : "${}";
    return text ? `\${${num[0]}:${esc(text)}}` : `\${${num[0]}}`;
  }

  let out = "";
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\" && i + 1 < src.length) {
      out += esc(src[i + 1]);
      i += 2;
    } else if (ch === "$") {
      out += field(false);
    } else {
      out += esc(ch);
      i++;
    }
  }
  return out;
}

// --- Markdown ------------------------------------------------------------------------

export interface Inline {
  text: string;
  code?: boolean;
  bold?: boolean;
  italic?: boolean;
}

export type Block = { kind: "code"; lang: string; text: string } | { kind: "text"; inlines: Inline[] } | { kind: "rule" };

const INLINE = /\\([\\`*_{}[\]()#+\-.!|<>~&])|`([^`\n]+)`|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\s][^*\n]*)\*|\[([^\]\n]+)\]\([^)\n]*\)|&(nbsp|lt|gt|amp|quot|#39);/g;
const ENTITIES: Record<string, string> = { nbsp: " ", lt: "<", gt: ">", amp: "&", quot: '"', "#39": "'" };

function inlines(text: string, bold = false): Inline[] {
  const out: Inline[] = [];
  const push = (t: string, style: Partial<Inline> = {}) => {
    if (!t) return;
    const last = out[out.length - 1];
    const next: Inline = { text: t, ...(bold ? { bold: true } : {}), ...style };
    if (last && !!last.code === !!next.code && !!last.bold === !!next.bold && !!last.italic === !!next.italic) last.text += t;
    else out.push(next);
  };
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    push(text.slice(at, m.index));
    at = m.index + m[0].length;
    if (m[1] !== undefined) push(m[1]);
    else if (m[2] !== undefined) push(m[2], { code: true });
    else if (m[3] !== undefined || m[4] !== undefined) push(m[3] ?? m[4], { bold: true });
    else if (m[5] !== undefined) push(m[5], { italic: true });
    else if (m[6] !== undefined) push(m[6]);
    else if (m[7] !== undefined) push(ENTITIES[m[7]] ?? "");
  }
  push(text.slice(at));
  return out;
}

function markdownBlocks(md: string): Block[] {
  const out: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push({ kind: "text", inlines: inlines(para.join("\n")) });
    para = [];
  };
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    const fence = /^\s*(```+|~~~+)\s*([\w+#.-]*)/.exec(line);
    if (fence) {
      flush();
      const body: string[] = [];
      for (n++; n < lines.length && !lines[n].trimStart().startsWith(fence[1]); n++) body.push(lines[n]);
      out.push({ kind: "code", lang: fence[2], text: body.join("\n") });
    } else if (!line.trim()) flush();
    else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      out.push({ kind: "rule" });
    } else {
      const heading = /^\s*#{1,6}\s+(.*)$/.exec(line);
      if (heading) {
        flush();
        out.push({ kind: "text", inlines: inlines(heading[1], true) });
      } else para.push(line.replace(/^(\s*)[-*+]\s+/, "$1• "));
    }
  }
  flush();
  return out;
}

/** What a server sent as documentation (Markdown, plain text, or the older "marked strings") as blocks to draw. */
export function markupBlocks(m: Markup | null | undefined): Block[] {
  if (m === null || m === undefined) return [];
  if (Array.isArray(m)) return m.flatMap((x) => markupBlocks(x));
  if (typeof m === "string") return markdownBlocks(m);
  if ("language" in m) return m.value ? [{ kind: "code", lang: m.language, text: m.value }] : [];
  if (m.kind === "markdown") return markdownBlocks(m.value);
  return m.value
    .split(/\n{2,}/)
    .filter((p) => p.trim())
    .map((p) => ({ kind: "text", inlines: [{ text: p }] }) as Block);
}

/** The blocks as plain text (a one-line summary, a tooltip's title). */
export function blocksText(blocks: Block[]): string {
  return blocks.map((b) => (b.kind === "code" ? b.text : b.kind === "text" ? b.inlines.map((i) => i.text).join("") : "")).filter(Boolean).join("\n");
}

// --- kinds ---------------------------------------------------------------------------

const COMPLETION_KINDS: Record<number, string> = {
  1: "text", 2: "method", 3: "function", 4: "function", 5: "property", 6: "variable", 7: "class", 8: "interface", 9: "namespace", 10: "property",
  11: "constant", 12: "constant", 13: "enum", 14: "keyword", 15: "text", 16: "constant", 17: "text", 18: "variable", 19: "text", 20: "constant",
  21: "constant", 22: "class", 23: "property", 24: "keyword", 25: "type",
};

/** A completion item's kind as CodeMirror names it. */
export function completionType(kind: number | undefined): string {
  return COMPLETION_KINDS[kind ?? 0] ?? "text";
}

const SYMBOL_MARKS: Record<number, string> = {
  2: "M", 3: "M", 4: "M", 5: "C", 6: "f", 7: "v", 8: "v", 9: "f", 10: "E", 11: "I", 12: "f", 13: "v", 14: "c", 22: "c", 23: "C", 26: "T",
};

/** A one-letter mark for a symbol's kind in pick lists. */
export function symbolMark(kind: number): string {
  return SYMBOL_MARKS[kind] ?? "·";
}

export const SEVERITY_NAMES = ["error", "error", "warning", "info", "hint"] as const;
export type SeverityName = (typeof SEVERITY_NAMES)[number];
export function severityName(s: number | undefined): SeverityName {
  return SEVERITY_NAMES[s ?? 1] ?? "error";
}

// --- header and source ---------------------------------------------------------------

const COUNTERPARTS: Record<string, string[]> = {
  c: ["h"],
  cpp: ["hpp", "h", "hh", "hxx"],
  cc: ["h", "hh", "hpp"],
  cxx: ["hxx", "hpp", "h"],
  ino: ["h"],
  h: ["c", "cpp", "cc", "cxx"],
  hpp: ["cpp", "cc", "cxx"],
  hh: ["cc", "cpp"],
  hxx: ["cxx", "cpp"],
};

/**
 * A C or C++ file's other half (driver.c ↔ driver.h), from the names of the files
 * in the same folder tree: beside it first, else the nearest file of that name
 * (src/driver.c ↔ include/driver.h). For when clangd can't say.
 */
export function headerOrSource(path: string, files: Iterable<string>): string | null {
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const exts = COUNTERPARTS[name.slice(dot + 1).toLowerCase()];
  if (dot <= 0 || !exts) return null;
  const stem = name.slice(0, dot);
  const tree = path.startsWith("@") ? path.slice(0, path.indexOf("/") + 1) : "";
  let best: { path: string; score: number } | null = null;
  for (const f of files) {
    if (f === path || !f.startsWith(tree)) continue;
    const s = f.lastIndexOf("/");
    const n = f.slice(s + 1);
    const d = n.lastIndexOf(".");
    if (d <= 0 || n.slice(0, d) !== stem) continue;
    const rank = exts.indexOf(n.slice(d + 1).toLowerCase());
    if (rank < 0) continue;
    // Beside it wins; else the more of the path they share, the better; then the likelier extension.
    const fdir = f.slice(0, s + 1);
    let shared = 0;
    while (shared < dir.length && shared < fdir.length && dir[shared] === fdir[shared]) shared++;
    const score = (fdir === dir ? 1e6 : 0) + shared * 10 - rank;
    if (!best || score > best.score) best = { path: f, score };
  }
  return best?.path ?? null;
}
