// Obsidian extras for notes' editors (Appearance → Obsidian extras), loaded
// the first time they're turned on: a preview of a [[link]]'s note on hover,
// headings completed after "[[Note#", #tags highlighted (Ctrl/Cmd+click
// searches for the tag), "> [!note]" callouts drawn as boxes, a fold arrow
// beside headings, and the selection/note changes the word count needs.
// Decorations look only at the visible lines, so long notes cost nothing extra.

import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { foldGutter, foldKeymap, syntaxTree } from "@codemirror/language";
import { RangeSetBuilder, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, hoverTooltip, keymap, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { parseWikiLinks } from "../../shared/links.ts";
import { findHeading, INLINE_TAG, noteHeadings, sectionText, splitFrontMatter } from "../../shared/markdown.ts";
import type { NoteMeta } from "../../shared/types.ts";
import { isMac } from "../ui/dom.ts";
import { setHeadingCompleter } from "./wikilinks.ts";

export interface ObsidianEditorOpts {
  hover: boolean;
  headings: boolean;
  tags: boolean;
  /** #tags hidden, except on lines with the cursor or a selection (so they can still be edited). */
  hideTags: boolean;
  callouts: boolean;
  folding: boolean;
  wordCount: boolean;
}

export interface ObsidianHost {
  /** The note a [[link]] target means (same mode first), or null. */
  resolve(target: string): NoteMeta | null;
  /** A note's text (an open buffer's, or the server's). */
  read(path: string): Promise<string>;
  /** Ctrl/Cmd+click on a #tag. */
  searchTag(tag: string): void;
  /** The text or selection changed, or the editor got the focus (word count). */
  stats(view: EditorView): void;
}

/** The extensions for the switches that are on. */
export function obsidianExtension(o: ObsidianEditorOpts, host: ObsidianHost): Extension {
  setHeadingCompleter(o.headings ? completeHeadings(host) : null);
  return [
    o.hover ? linkHover(host) : [],
    o.tags ? [o.hideTags ? hiddenTagMarks : tagMarks, tagClicks(host)] : [],
    o.callouts ? callouts : [],
    o.folding ? [foldGutter({ markerDOM: foldMarker }), keymap.of(foldKeymap)] : [],
    o.wordCount
      ? [
          EditorView.updateListener.of((u) => {
            if (u.docChanged || u.selectionSet || (u.focusChanged && u.view.hasFocus)) host.stats(u.view);
          }),
        ]
      : [],
    theme,
  ];
}

// --- fold arrows -----------------------------------------------------------------

/** A chevron sized to the text (CodeMirror's default "⌄" is tiny): pointing down when open, right when folded. */
function foldMarker(open: boolean): HTMLElement {
  const el = document.createElement("span");
  el.className = open ? "cm-fold-marker" : "cm-fold-marker cm-fold-marker-closed";
  el.title = open ? "Fold" : "Unfold";
  el.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>';
  return el;
}

// --- reading other notes (hover and heading completion), cached briefly ---------

const texts = new Map<string, { at: number; p: Promise<string> }>();
const TEXT_MS = 20_000;
function readNote(host: ObsidianHost, path: string): Promise<string> {
  const hit = texts.get(path);
  if (hit && Date.now() - hit.at < TEXT_MS) return hit.p;
  const p = host.read(path);
  texts.set(path, { at: Date.now(), p });
  p.catch(() => texts.delete(path));
  if (texts.size > 50) texts.delete(texts.keys().next().value!);
  return p;
}

// --- hover preview ---------------------------------------------------------------

const PREVIEW_CHARS = 900;

function linkHover(host: ObsidianHost): Extension {
  return hoverTooltip(
    (view, pos) => {
      const line = view.state.doc.lineAt(pos);
      for (const l of parseWikiLinks(line.text)) {
        const from = line.from + l.from;
        const to = line.from + l.to;
        if (pos < from || pos > to) continue;
        const meta = host.resolve(l.target);
        if (!meta) return null;
        return { pos: from, end: to, above: true, create: () => ({ dom: previewCard(host, meta, l.heading) }) };
      }
      return null;
    },
    { hoverTime: 350 },
  );
}

function previewCard(host: ObsidianHost, meta: NoteMeta, heading: string | null): HTMLElement {
  const dom = document.createElement("div");
  dom.className = "cm-note-tip";
  dom.setAttribute("role", "tooltip");
  const title = document.createElement("div");
  title.className = "cm-note-tip-title";
  title.textContent = heading ? `${meta.title} › ${heading}` : meta.title;
  const body = document.createElement("div");
  body.className = "cm-note-tip-body";
  body.textContent = "Loading…";
  dom.append(title, body);
  readNote(host, meta.path).then(
    (text) => {
      body.textContent = previewText(text, meta.title, heading) || "(empty)";
    },
    () => {
      body.textContent = "Couldn't load this note.";
    },
  );
  return dom;
}

/** The start of a note (or of one section), without front matter or its title line. */
export function previewText(text: string, title: string, heading: string | null): string {
  let body = splitFrontMatter(text).body;
  if (heading) {
    const h = findHeading(text, heading);
    if (h) body = sectionText(text, h);
  } else {
    body = body.replace(/^\s*#[ \t]+(.+)\r?\n/, (m, t: string) => (t.trim() === title ? "" : m));
  }
  body = body.replace(/\n{3,}/g, "\n\n").trim();
  return body.length > PREVIEW_CHARS ? `${body.slice(0, PREVIEW_CHARS).trimEnd()}…` : body;
}

// --- heading completion ----------------------------------------------------------

function completeHeadings(host: ObsidianHost) {
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    const m = ctx.matchBefore(/\[\[[^\[\]\n|#]+#[^\[\]\n|]*$/);
    if (!m) return null;
    const hash = m.text.indexOf("#");
    const meta = host.resolve(m.text.slice(2, hash));
    if (!meta) return null;
    const text = await readNote(host, meta.path).catch(() => null);
    if (text === null) return null;
    const closed = ctx.state.sliceDoc(ctx.pos, ctx.pos + 2) === "]]";
    return {
      from: m.from + hash + 1,
      options: noteHeadings(text).map((h) => ({ label: h.text, detail: "#".repeat(h.level), apply: closed ? h.text : `${h.text}]]` })),
      validFor: /^[^\[\]\n|]*$/,
    };
  };
}

// --- #tags -----------------------------------------------------------------------

/** Inside code, a link's address or HTML: "#" there isn't a tag. */
function inCode(state: EditorState, pos: number): boolean {
  for (let n: { name: string; parent: unknown } | null = syntaxTree(state).resolveInner(pos, 1); n; n = n.parent as typeof n) {
    if (/Code|URL|HTML|Comment/.test(n.name)) return true;
  }
  return false;
}

const hiddenTag = Decoration.replace({});

/** `hide`: tags are replaced by nothing, except on lines a selection touches. */
function buildTags(view: EditorView, hide = false): DecorationSet {
  const b = new RangeSetBuilder<Decoration>();
  const { doc } = view.state;
  const editing = hide ? view.state.selection.ranges.map((r) => [doc.lineAt(r.from).from, doc.lineAt(r.to).to]) : [];
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos <= to; ) {
      const line = doc.lineAt(pos);
      if (line.text.includes("#")) {
        INLINE_TAG.lastIndex = 0;
        for (let m = INLINE_TAG.exec(line.text); m; m = INLINE_TAG.exec(line.text)) {
          const start = line.from + m.index;
          if (inCode(view.state, start)) continue;
          const tag = m[1].replace(/[/-]+$/, "");
          if (hide && !editing.some(([f, t]) => start >= f && start <= t)) {
            // The space before it goes too ("text #tag more" reads "text more", not "text  more").
            const from = start > line.from && line.text[m.index - 1] === " " ? start - 1 : start;
            b.add(from, start + 1 + tag.length, hiddenTag);
            continue;
          }
          b.add(start, start + 1 + tag.length, Decoration.mark({ class: "cm-tag", attributes: { "data-tag": tag, title: `${isMac ? "⌘" : "Ctrl"}+click to find #${tag}` } }));
        }
      }
      pos = line.to + 1;
    }
  }
  return b.finish();
}

const tagMarks = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildTags(view);
    }
    update(u: ViewUpdate): void {
      if (u.docChanged || u.viewportChanged) this.decorations = buildTags(u.view);
    }
  },
  { decorations: (v) => v.decorations },
);

/** Tags hidden: rebuilt when the cursor moves too, so the line being edited shows its tags. */
const hiddenTagMarks = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildTags(view, true);
    }
    update(u: ViewUpdate): void {
      if (u.docChanged || u.viewportChanged || u.selectionSet) this.decorations = buildTags(u.view, true);
    }
  },
  { decorations: (v) => v.decorations },
);

function tagClicks(host: ObsidianHost): Extension {
  return EditorView.domEventHandlers({
    mousedown(e) {
      if (!(isMac ? e.metaKey : e.ctrlKey) || e.button !== 0) return false;
      const el = (e.target as HTMLElement).closest<HTMLElement>(".cm-tag");
      if (!el?.dataset.tag) return false;
      e.preventDefault();
      host.searchTag(el.dataset.tag);
      return true;
    },
  });
}

// --- callouts --------------------------------------------------------------------

const CALLOUT_HEAD = /^\s{0,3}>\s*\[!([A-Za-z-]+)\][+-]?/;
const QUOTE = /^\s{0,3}>/;
/** Obsidian's callout types, by the colour they get. */
const KINDS: Record<string, string> = {
  note: "info", info: "info", todo: "info", abstract: "info", summary: "info", tldr: "info",
  tip: "ok", hint: "ok", important: "ok", success: "ok", check: "ok", done: "ok",
  question: "warn", help: "warn", faq: "warn", warning: "warn", caution: "warn", attention: "warn",
  danger: "bad", error: "bad", bug: "bad", failure: "bad", fail: "bad", missing: "bad",
  example: "plain", quote: "plain", cite: "plain",
};
/** How far up a callout's first line is looked for (a quote longer than this above the screen shows plain). */
const MAX_BACK = 300;

function buildCallouts(view: EditorView): DecorationSet {
  const b = new RangeSetBuilder<Decoration>();
  const { doc } = view.state;
  let kind: string | null = null;
  let lastEnd = -1;
  for (const { from, to } of view.visibleRanges) {
    let n = doc.lineAt(from).number;
    if (doc.lineAt(from).from <= lastEnd) n = doc.lineAt(lastEnd).number + 1;
    else {
      // Find the start of a quote that began above the visible part.
      kind = null;
      let s = n;
      while (s > 1 && n - s < MAX_BACK && QUOTE.test(doc.line(s - 1).text)) s--;
      if (s < n && QUOTE.test(doc.line(n).text)) {
        const head = CALLOUT_HEAD.exec(doc.line(s).text);
        kind = head ? (KINDS[head[1].toLowerCase()] ?? "info") : null;
      }
    }
    const last = doc.lineAt(to).number;
    for (; n <= last; n++) {
      const line = doc.line(n);
      if (!QUOTE.test(line.text)) {
        kind = null;
        continue;
      }
      const prevQuote = n > 1 && QUOTE.test(doc.line(n - 1).text);
      let first = false;
      if (!prevQuote) {
        const head = CALLOUT_HEAD.exec(line.text);
        kind = head ? (KINDS[head[1].toLowerCase()] ?? "info") : null;
        first = !!head;
      }
      if (!kind) continue;
      const lastLine = n === doc.lines || !QUOTE.test(doc.line(n + 1).text);
      b.add(line.from, line.from, Decoration.line({ class: `cm-callout cm-callout-${kind}${first ? " cm-callout-first" : ""}${lastLine ? " cm-callout-last" : ""}` }));
      lastEnd = line.to;
    }
  }
  return b.finish();
}

const callouts = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildCallouts(view);
    }
    update(u: ViewUpdate): void {
      if (u.docChanged || u.viewportChanged) this.decorations = buildCallouts(u.view);
    }
  },
  { decorations: (v) => v.decorations },
);

// --- looks (theme colours only) --------------------------------------------------

const theme = EditorView.baseTheme({
  ".cm-note-tip": { display: "grid", gap: "6px", padding: "10px 12px", maxWidth: "min(460px, 80vw)", fontFamily: "var(--ui-font)", fontSize: "13px" },
  ".cm-note-tip-title": { fontWeight: "600", color: "var(--ink)" },
  ".cm-note-tip-body": { color: "var(--muted)", whiteSpace: "pre-line", maxHeight: "16em", overflow: "hidden", lineHeight: "1.45" },
  // The gutter's font is small (12px), so sizes follow the text zoom instead: about 16px at 100%.
  ".cm-foldGutter .cm-gutterElement:has(.cm-fold-marker)": { padding: "0 4px", opacity: "0.85", color: "var(--muted)" },
  ".cm-fold-marker": { display: "inline-flex", alignItems: "center", justifyContent: "center", width: "calc(22px * var(--zoom, 1))", height: "100%", minHeight: "calc(22px * var(--zoom, 1))", cursor: "pointer", borderRadius: "var(--r-sm)" },
  ".cm-fold-marker:hover": { background: "var(--panel-2)" },
  ".cm-fold-marker svg": { width: "calc(16px * var(--zoom, 1))", height: "calc(16px * var(--zoom, 1))", transition: "transform 0.12s" },
  ".cm-fold-marker-closed svg": { transform: "rotate(-90deg)" },
  ".cm-tag": { color: "var(--accent)", background: "var(--accent-soft)", borderRadius: "var(--r-sm)", padding: "0 2px" },
  ".cm-line.cm-callout": { "--callout": "var(--accent)", borderLeft: "3px solid var(--callout)", background: "color-mix(in srgb, var(--callout) 9%, transparent)", paddingLeft: "10px !important" },
  ".cm-line.cm-callout-ok": { "--callout": "var(--ok)" },
  ".cm-line.cm-callout-warn": { "--callout": "var(--warn)" },
  ".cm-line.cm-callout-bad": { "--callout": "var(--bad)" },
  ".cm-line.cm-callout-plain": { "--callout": "var(--faint)" },
  ".cm-line.cm-callout-first": { fontWeight: "600", color: "var(--callout)", fontStyle: "normal", borderTopRightRadius: "var(--r-sm)", paddingTop: "4px" },
  ".cm-line.cm-callout-last": { borderBottomRightRadius: "var(--r-sm)", paddingBottom: "4px" },
});
