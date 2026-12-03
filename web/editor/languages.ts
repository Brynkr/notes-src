// The language parsers (most of the editor's size). Loaded on demand by
// lazylang.ts: never for notes without code blocks, and not until IDE mode or
// a code fence needs one, and then only that language's parser. Highlighting only: no linters, nothing runs.

import { indentUnit, LanguageSupport, StreamLanguage, type StreamParser } from "@codemirror/language";
import type { Extension } from "@codemirror/state";

type Support = LanguageSupport | StreamLanguage<unknown>;

const stream = (p: StreamParser<unknown>) => StreamLanguage.define(p);

/**
 * Language support by a short key. Each parser is its own on-demand chunk, so a
 * ```python block downloads the Python parser only, not all of them (that was
 * 530 KB for one code block).
 */
const makers: Record<string, () => Promise<Support>> = {
  python: async () => (await import("@codemirror/lang-python")).python(),
  c: async () => (await import("@codemirror/lang-cpp")).cpp(),
  cpp: async () => (await import("@codemirror/lang-cpp")).cpp(),
  js: async () => (await import("@codemirror/lang-javascript")).javascript(),
  jsx: async () => (await import("@codemirror/lang-javascript")).javascript({ jsx: true }),
  ts: async () => (await import("@codemirror/lang-javascript")).javascript({ typescript: true }),
  tsx: async () => (await import("@codemirror/lang-javascript")).javascript({ typescript: true, jsx: true }),
  json: async () => (await import("@codemirror/lang-json")).json(),
  rust: async () => (await import("@codemirror/lang-rust")).rust(),
  java: async () => (await import("@codemirror/lang-java")).java(),
  go: async () => (await import("@codemirror/lang-go")).go(),
  sql: async () => (await import("@codemirror/lang-sql")).sql(),
  yaml: async () => (await import("@codemirror/lang-yaml")).yaml(),
  html: async () => (await import("@codemirror/lang-html")).html(),
  css: async () => (await import("@codemirror/lang-css")).css(),
  shell: async () => stream((await import("@codemirror/legacy-modes/mode/shell")).shell),
  powershell: async () => stream((await import("@codemirror/legacy-modes/mode/powershell")).powerShell),
  toml: async () => stream((await import("@codemirror/legacy-modes/mode/toml")).toml),
  lua: async () => stream((await import("@codemirror/legacy-modes/mode/lua")).lua),
  dockerfile: async () => stream((await import("@codemirror/legacy-modes/mode/dockerfile")).dockerFile),
  properties: async () => stream((await import("@codemirror/legacy-modes/mode/properties")).properties),
  cmake: async () => stream((await import("@codemirror/legacy-modes/mode/cmake")).cmake),
};
const cache = new Map<string, Promise<Support>>();
function support(key: string): Promise<Support> | null {
  if (!makers[key]) return null;
  let s = cache.get(key);
  if (!s) {
    s = makers[key]();
    s.catch(() => cache.delete(key)); // offline before it was ever loaded: try again later
    cache.set(key, s);
  }
  return s;
}

/** Highlighting (and indent width) for a language key ("python"), or nothing if unknown. */
export async function extensionFor(key: string): Promise<Extension> {
  const s = await support(key);
  if (!s) return [];
  return [s, key === "python" ? indentUnit.of("    ") : []];
}

/** The same, as LanguageSupport (what Markdown's code fences load). */
export async function languageSupportFor(key: string): Promise<LanguageSupport | null> {
  const s = await support(key);
  if (!s) return null;
  return s instanceof StreamLanguage ? new LanguageSupport(s) : s;
}
