// .editorconfig support (https://editorconfig.org): the indent settings for a
// file, from the .editorconfig files in its folder and the ones above it, up
// to the notes or outside folder's root (or one marked root = true). Only the
// indent properties are used: indent_style, indent_size and tab_width.

import { promises as fs } from "node:fs";
import path from "node:path";
import type { IndentStyle } from "../shared/types.ts";

interface Section {
  re: RegExp;
  props: Record<string, string>;
}

interface Parsed {
  root: boolean;
  sections: Section[];
}

/** Parsed files by absolute path, re-read when their mtime or size changes. */
const cache = new Map<string, { mtimeMs: number; size: number; parsed: Parsed | null }>();
const CACHE_MAX = 500;

/** The indent settings for `rel` (a path inside `root`), or undefined when no .editorconfig says. */
export async function indentFor(root: string, rel: string): Promise<IndentStyle | undefined> {
  const parts = rel.split("/");
  parts.pop();
  // Folders from the file's own up to the root; read nearest first, so we can stop at root = true.
  const dirs: string[] = [];
  for (let i = parts.length; i >= 0; i--) dirs.push(parts.slice(0, i).join("/"));
  const found: { dir: string; parsed: Parsed }[] = [];
  for (const dir of dirs) {
    const parsed = await load(path.join(root, dir, ".editorconfig"));
    if (!parsed) continue;
    found.push({ dir, parsed });
    if (parsed.root) break;
  }
  if (!found.length) return undefined;
  const props: Record<string, string> = {};
  // Furthest first; nearer files and later sections override.
  for (const { dir, parsed } of found.reverse()) {
    const relToDir = dir ? rel.slice(dir.length + 1) : rel;
    for (const s of parsed.sections) if (s.re.test(relToDir)) Object.assign(props, s.props);
  }
  return resolve(props);
}

function resolve(p: Record<string, string>): IndentStyle | undefined {
  const style = p.indent_style === "tab" ? "tab" : p.indent_style === "space" ? "space" : undefined;
  const sizeRaw = p.indent_size;
  const num = (v: string | undefined) => {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 && n <= 16 ? n : undefined;
  };
  let size = sizeRaw === "tab" ? undefined : num(sizeRaw);
  let tabWidth = num(p.tab_width);
  if (!style && size === undefined && tabWidth === undefined && sizeRaw !== "tab") return undefined;
  // The spec's defaults: indent_size = tab means tab_width; tab_width defaults to indent_size.
  if (sizeRaw === "tab" || (style === "tab" && size === undefined)) size = tabWidth;
  tabWidth ??= size;
  return { style: style ?? "space", size: size ?? tabWidth ?? 4, tabWidth: tabWidth ?? size ?? 4 };
}

async function load(file: string): Promise<Parsed | null> {
  let st;
  try {
    st = await fs.stat(file);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size > 256 * 1024) return null;
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.parsed;
  let parsed: Parsed | null = null;
  try {
    parsed = parseEditorConfig(await fs.readFile(file, "utf8"));
  } catch {
    parsed = null;
  }
  cache.delete(file);
  cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, parsed });
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return parsed;
}

/** Exported for tests. Property names and values are lower-cased (values of the ones we use are case-insensitive). */
export function parseEditorConfig(text: string): Parsed {
  const out: Parsed = { root: false, sections: [] };
  let current: Section | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const sec = /^\[(.*)\]$/.exec(line);
    if (sec) {
      current = { re: globToRegExp(sec[1]), props: {} };
      out.sections.push(current);
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const value = line.slice(eq + 1).trim().replace(/\s[#;].*$/, "").toLowerCase();
    if (!current) {
      if (key === "root") out.root = value === "true";
    } else current.props[key] = value;
  }
  return out;
}

/** An EditorConfig glob as a regular expression over a path relative to the .editorconfig's folder. */
export function globToRegExp(glob: string): RegExp {
  let g = glob;
  if (g.startsWith("/")) g = g.slice(1);
  else if (!g.includes("/")) g = `**/${g}`; // no slash: matches the file name in any folder
  let re = "";
  let braces = 0;
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "\\" && i + 1 < g.length) {
      re += escape(g[++i]);
    } else if (c === "*") {
      if (g[i + 1] === "*") {
        i++;
        if (g[i + 1] === "/") {
          i++;
          re += "(?:.*/)?"; // **/ : any folders, or none
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "[") {
      const end = g.indexOf("]", i + 1);
      if (end < 0) re += "\\[";
      else {
        let body = g.slice(i + 1, end);
        const neg = body.startsWith("!");
        if (neg) body = body.slice(1);
        re += `[${neg ? "^" : ""}${body.replace(/[\\\]^]/g, (m) => `\\${m}`)}]`;
        i = end;
      }
    } else if (c === "{") {
      const end = g.indexOf("}", i + 1);
      const inner = end < 0 ? "" : g.slice(i + 1, end);
      const range = /^(-?\d+)\.\.(-?\d+)$/.exec(inner);
      if (range) {
        const [a, b] = [Number(range[1]), Number(range[2])].sort((x, y) => x - y);
        const nums: string[] = [];
        for (let n = a; n <= b && nums.length < 1000; n++) nums.push(String(n));
        re += `(?:${nums.join("|")})`;
        i = end;
      } else if (end >= 0 && inner.includes(",")) {
        re += "(?:";
        braces++;
      } else re += "\\{";
    } else if (c === "," && braces) re += "|";
    else if (c === "}" && braces) {
      re += ")";
      braces--;
    } else re += escape(c);
  }
  while (braces-- > 0) re += ")";
  try {
    return new RegExp(`^${re}$`);
  } catch {
    return /^(?!)$/; // a glob we can't read matches nothing
  }
}

function escape(c: string): string {
  return /[.*+?^${}()|[\]\\/]/.test(c) ? `\\${c}` : c;
}
