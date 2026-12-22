// Coloured highlighting in notes (Appearance → Coloured highlights): text
// between a pair of markers, "!!like this!!", is drawn on that marker's colour.
// Each marker has its own colour, or is off. The markers stay visible, as the
// rest of the Markdown does. Only the visible lines are looked at, and a line
// without a pair costs one regex test.

import { syntaxTree } from "@codemirror/language";
import { Facet, RangeSetBuilder, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import type { HighlightColor } from "../appearance/themes.ts";

/** The colour of each marker that is on, by the character it is a pair of ("!" for "!!"). */
export type HighlightMarkers = Readonly<Record<string, HighlightColor>>;

export interface HighlightSpan {
  /** Where the opening marker starts and the closing one ends. */
  from: number;
  to: number;
  char: string;
}

const PAIR = /!!|\?\?|@@|\$\$|\.\./;
const WORD = /[\p{L}\p{N}]/u;
/** What can't come just inside a marker: spaces, and brackets or punctuation facing the wrong way. */
const NOT_FIRST = /[\s)\]},;:]/;
const NOT_LAST = /[\s([{]/;
/** Two dots beside a slash are a folder ("../notes"), not a marker. */
const SLASH = /[\\/]/;

/**
 * The highlighted stretches of one line, left to right, never overlapping.
 * As in Markdown's own emphasis, a marker hugs its text and stands outside
 * words, so "What?? Really??", "a ?? b ?? c", "1..10" and "..." are left
 * alone. `skip` says that a place can't hold a marker (code, a web address).
 */
export function findHighlights(text: string, markers: HighlightMarkers, skip: (at: number) => boolean = () => false): HighlightSpan[] {
  const out: HighlightSpan[] = [];
  if (!PAIR.test(text)) return out;
  /** Markers with no closing one further on: not looked for again, so a long line stays quick. */
  const unclosed = new Set<string>();
  for (let i = 0; i < text.length - 4; ) {
    const c = text[i];
    if (text[i + 1] !== c || !Object.hasOwn(markers, c)) {
      i++;
      continue;
    }
    let end = i + 2;
    while (text[end] === c) end++;
    const close = end - i === 2 && !unclosed.has(c) && opens(text, i, c) && !skip(i) ? closing(text, end, c, skip) : 0;
    if (close > 0) out.push({ from: i, to: close, char: c });
    else if (close < 0) unclosed.add(c);
    i = close > 0 ? close : end;
  }
  return out;
}

function opens(text: string, at: number, c: string): boolean {
  const before = text[at - 1] ?? " ";
  const after = text[at + 2] ?? " ";
  return before !== "\\" && !WORD.test(before) && !NOT_FIRST.test(after) && !(c === "." && (SLASH.test(before) || SLASH.test(after)));
}

/** The end of the closing marker at or after `from`, or -1. "!!Stop!!!" closes with its last two. */
function closing(text: string, from: number, c: string, skip: (at: number) => boolean): number {
  for (let at = text.indexOf(c + c, from); at >= 0; ) {
    let end = at + 2;
    while (text[end] === c) end++;
    const before = text[at - 1];
    const after = text[end] ?? " ";
    const dots = c !== "." || (end - at === 2 && !SLASH.test(before) && !SLASH.test(after));
    if (dots && before !== "\\" && !NOT_LAST.test(before) && !WORD.test(after) && !skip(at)) return end;
    at = text.indexOf(c + c, end);
  }
  return -1;
}

const markersFacet = Facet.define<HighlightMarkers, HighlightMarkers>({ combine: (v) => v[0] ?? {} });

/** Places where a pair of characters is just that: code, addresses, HTML and front matter. */
const LITERAL = /Code|URL|HTML|Comment|FrontMatter/;

/** A decoration per colour in use; the colours themselves are in style.css (".cm-hl-red"). */
const colored = new Map<HighlightColor, Decoration>();
function decorationFor(color: HighlightColor): Decoration {
  let d = colored.get(color);
  if (!d) colored.set(color, (d = Decoration.mark({ class: `cm-hl cm-hl-${color}` })));
  return d;
}
const mark = Decoration.mark({ class: "cm-hl-mark" });

function build(view: EditorView): DecorationSet {
  const b = new RangeSetBuilder<Decoration>();
  const markers = view.state.facet(markersFacet);
  const { doc } = view.state;
  let tree: ReturnType<typeof syntaxTree> | null = null;
  let next = 0;
  for (const { from, to } of view.visibleRanges) {
    // A line with a folded or skipped middle is in two visible ranges: it is done once.
    for (let pos = Math.max(from, next); pos <= to; pos = next) {
      const line = doc.lineAt(pos);
      next = line.to + 1;
      const literal = (at: number): boolean => {
        tree ??= syntaxTree(view.state);
        for (let n: { name: string; parent: unknown } | null = tree.resolveInner(line.from + at, 1); n; n = n.parent as typeof n) {
          if (LITERAL.test(n.name)) return true;
        }
        return false;
      };
      for (const s of findHighlights(line.text, markers, literal)) {
        const start = line.from + s.from;
        const end = line.from + s.to;
        b.add(start, end, decorationFor(markers[s.char]));
        b.add(start, start + 2, mark);
        b.add(end - 2, end, mark);
      }
    }
  }
  return b.finish();
}

const highlightsPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = build(view);
    }
    update(u: ViewUpdate): void {
      if (u.docChanged || u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state) || u.startState.facet(markersFacet) !== u.state.facet(markersFacet)) {
        this.decorations = build(u.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

const highlightsTheme = EditorView.baseTheme({
  ".cm-hl": { borderRadius: "3px", padding: "0.08em 0", WebkitBoxDecorationBreak: "clone", boxDecorationBreak: "clone" },
  ".cm-hl-mark, .cm-hl-mark *": { color: "var(--muted) !important" },
});

/** Highlighting for the markers that are on; nothing at all when none is. */
export function colouredHighlights(markers: HighlightMarkers | null): Extension {
  return markers && Object.keys(markers).length ? [markersFacet.of(markers), highlightsPlugin, highlightsTheme] : [];
}
