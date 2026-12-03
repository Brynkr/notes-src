// Extras for code files in IDE mode, loaded with the first code file:
// indentation (from .editorconfig, else detected from the file), a fold
// gutter, and completions (the language's own, plus words from this file and
// the other open files). Performance mode keeps the indentation only.

import { autocompletion, completeAnyWord, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { foldGutter, indentUnit } from "@codemirror/language";
import { EditorState, Prec, RangeSet, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import { gutter, GutterMarker, ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { changedLines, type LineMark } from "../../shared/diff.ts";
import type { IndentStyle } from "../../shared/types.ts";

/** How the file is indented: two or more spaces per level, or tabs. Null when the file doesn't say. */
export function detectIndent(doc: Text): IndentStyle | null {
  let tabs = 0;
  let spaces = 0;
  const deltas = new Map<number, number>();
  let prev = 0;
  const lines = Math.min(doc.lines, 4000);
  for (let i = 1; i <= lines; i++) {
    const text = doc.line(i).text;
    const m = /^([ \t]*)\S/.exec(text);
    if (!m) continue; // blank: keeps the previous indent
    const ws = m[1];
    if (ws.startsWith("\t")) {
      tabs++;
      prev = -1;
      continue;
    }
    if (ws.length) spaces++;
    const width = ws.length;
    // A line starting " *" continues a block comment; it says nothing about the indent.
    if (prev >= 0 && width > prev && !/^\s*\*/.test(text)) {
      const d = width - prev;
      if (d <= 8) deltas.set(d, (deltas.get(d) ?? 0) + 1);
    }
    prev = width;
  }
  if (tabs + spaces < 3) return null;
  if (tabs > spaces) return { style: "tab", size: 4, tabWidth: 4 };
  let best = 0;
  let bestCount = 0;
  for (const [d, n] of deltas) {
    // Ties go to the smaller step (4-space files also have 8-space jumps).
    if (n > bestCount || (n === bestCount && d < best)) [best, bestCount] = [d, n];
  }
  if (best < 2) return null;
  return { style: "space", size: best, tabWidth: best };
}

/** The indent setting as editor extensions: above the language's own (Python's four spaces). */
export function indentExtension(indent: IndentStyle | null): Extension {
  if (!indent) return [];
  return Prec.high([indentUnit.of(indent.style === "tab" ? "\t" : " ".repeat(indent.size)), EditorState.tabSize.of(indent.tabWidth)]);
}

// --- completions --------------------------------------------------------------------

const WORD = /[\p{L}_$][\p{L}\p{N}_$]*/u;
const WORDS = /[\p{L}_$][\p{L}\p{N}_$]{2,}/gu;
/** Words per document text (a Text is immutable, so this never goes stale). */
const wordCache = new WeakMap<Text, string[]>();

function wordsOf(doc: Text): string[] {
  let words = wordCache.get(doc);
  if (!words) {
    const seen = new Set<string>();
    // A huge file: its first 400,000 characters are plenty.
    const text = doc.length > 400_000 ? doc.sliceString(0, 400_000) : doc.toString();
    for (const m of text.matchAll(WORDS)) {
      seen.add(m[0]);
      if (seen.size >= 20_000) break;
    }
    words = [...seen];
    wordCache.set(doc, words);
  }
  return words;
}

/** Completions from the words of the other open files. */
function otherFilesWords(others: () => Text[]) {
  return (ctx: CompletionContext): CompletionResult | null => {
    const word = ctx.matchBefore(WORD);
    if (!word || (word.text.length < 2 && !ctx.explicit)) return null;
    const docs = others().filter((d) => d !== ctx.state.doc);
    if (!docs.length) return null;
    const first = word.text[0]?.toLowerCase() ?? "";
    const seen = new Set<string>();
    const options = [];
    for (const doc of docs) {
      for (const w of wordsOf(doc)) {
        if (seen.has(w) || w === word.text || (first && w[0].toLowerCase() !== first)) continue;
        seen.add(w);
        options.push({ label: w, type: "text", boost: -10 });
        if (options.length >= 3000) break;
      }
    }
    return { from: word.from, options, validFor: /^[\p{L}\p{N}_$]*$/u };
  };
}

// --- git change marks ----------------------------------------------------------------

class ChangeMarker extends GutterMarker {
  readonly mark: LineMark;
  constructor(mark: LineMark) {
    super();
    this.mark = mark;
    this.elementClass = `cm-change-${mark}`;
  }
  eq(other: GutterMarker): boolean {
    return other instanceof ChangeMarker && other.mark === this.mark;
  }
}
const MARKERS: Record<LineMark, ChangeMarker> = { add: new ChangeMarker("add"), mod: new ChangeMarker("mod"), del: new ChangeMarker("del") };
const setMarks = StateEffect.define<RangeSet<GutterMarker>>();
const marksField = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(marks, tr) {
    for (const e of tr.effects) if (e.is(setMarks)) return e.value;
    return tr.docChanged ? marks.map(tr.changes) : marks;
  },
});

/** Every editor's change-mark plugin, so a commit or sync can re-read HEAD for all of them. */
const gitPlugins = new Set<{ refetch(): void }>();
/** HEAD changed (a commit, a pull, a sync): compare open files with it again. */
export function refreshGitBases(): void {
  for (const p of gitPlugins) p.refetch();
}

/**
 * Marks in the gutter for lines changed since the last commit (the file in HEAD):
 * added, modified, and where lines were removed. Files outside a repository, or
 * not committed yet, get none. Recomputed a moment after typing stops.
 */
function gitMarks(headText: () => Promise<string | null>): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      base: string | null = null;
      timer: ReturnType<typeof setTimeout> | null = null;
      fetchedAt = 0;
      seq = 0;
      readonly view: EditorView;
      constructor(view: EditorView) {
        this.view = view;
        gitPlugins.add(this);
        this.refetch();
      }
      update(u: ViewUpdate): void {
        if (u.docChanged && this.base !== null) this.schedule(400);
        // Back to this file after a while: HEAD may have moved (a commit elsewhere).
        if (u.focusChanged && u.view.hasFocus && Date.now() - this.fetchedAt > 15_000) this.refetch();
      }
      refetch(): void {
        const seq = ++this.seq;
        this.fetchedAt = Date.now();
        void headText().then((text) => {
          if (seq !== this.seq) return;
          this.base = text;
          this.schedule(0);
        });
      }
      schedule(ms: number): void {
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          this.timer = null;
          this.compute();
        }, ms);
      }
      compute(): void {
        if (!this.view.dom.isConnected) return;
        const doc = this.view.state.doc;
        let marks: RangeSet<GutterMarker> = RangeSet.empty;
        if (this.base !== null) {
          const lines = changedLines(this.base.replace(/\r\n?/g, "\n"), doc.toString());
          const ranges = [...lines].sort((x, y) => x[0] - y[0]).filter(([n]) => n <= doc.lines).map(([n, m]) => MARKERS[m].range(doc.line(n).from));
          marks = RangeSet.of(ranges);
        }
        this.view.dispatch({ effects: setMarks.of(marks) });
      }
      destroy(): void {
        if (this.timer) clearTimeout(this.timer);
        gitPlugins.delete(this);
      }
    },
  );
  return [
    marksField,
    plugin,
    gutter({ class: "cm-changeGutter", markers: (v) => v.state.field(marksField) }),
  ];
}

/** Fold gutter, completions and change marks: the parts performance mode leaves out. */
export function editingExtras(otherDocs: () => Text[], headText: () => Promise<string | null>): Extension {
  return [
    gitMarks(headText),
    foldGutter({ openText: "▾", closedText: "▸" }),
    autocompletion({ activateOnTypingDelay: 120, maxRenderedOptions: 60, icons: false }),
    EditorState.languageData.of(() => [{ autocomplete: completeAnyWord }, { autocomplete: otherFilesWords(otherDocs) }]),
  ];
}
