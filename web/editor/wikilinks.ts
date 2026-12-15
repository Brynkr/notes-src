// [[Wiki link]] support for the editor: highlighting (missing targets look
// different), Ctrl/Cmd+click or Alt+Enter to follow, and completion of note
// titles after typing "[[".

import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import { Compartment, RangeSetBuilder, StateEffect, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { parseWikiLinks } from "../../shared/links.ts";
import type { NoteMeta } from "../../shared/types.ts";
import { isMac } from "../ui/dom.ts";

export interface LinkHost {
  notes(): NoteMeta[];
  exists(target: string): boolean;
  /** `heading`: a [[Note#Heading]] link's heading (used when Obsidian extras' heading links are on). */
  follow(target: string, toSide: boolean, heading?: string | null): void;
}

type Completer = (ctx: CompletionContext) => CompletionResult | null | Promise<CompletionResult | null>;
/** Obsidian extras: headings after "[[Note#" (web/editor/obsidian.ts); null when off. */
let headingCompleter: Completer | null = null;
export function setHeadingCompleter(f: Completer | null): void {
  headingCompleter = f;
}

/** Dispatch to redraw link styling after the set of notes changes. */
export const refreshLinks = StateEffect.define<null>();

// Completion of titles after "[[" and bracket closing (./typingaids.ts) bring
// in CodeMirror's completion code, 36 KB. It loads once the app is idle, or at
// the first key pressed in an editor, and is then switched on in every editor:
// not part of start-up.
const completeSlot = new Compartment();
let hurry: (() => void) | null = null;
let aidsCode: Promise<typeof import("./typingaids.ts")> | null = null;
export function loadTypingAids(): Promise<typeof import("./typingaids.ts")> {
  return (aidsCode ??= new Promise<void>((go) => {
    hurry = go;
    if (typeof requestIdleCallback === "function") requestIdleCallback(() => go(), { timeout: 2000 });
    else setTimeout(go, 600);
  })
    .then(() => import("./typingaids.ts"))
    .catch((err) => {
      aidsCode = null; // offline before it was ever loaded: the next editor tries again
      throw err;
    }));
}
/** A key was pressed in an editor: don't wait for an idle moment. */
export const hurryOnKey = EditorView.domEventHandlers({
  keydown() {
    hurry?.();
    hurry = null;
    return false;
  },
});

export function wikiLinks(host: LinkHost): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      private gone = false;
      constructor(view: EditorView) {
        this.decorations = build(view, host);
        loadTypingAids().then(
          (m) => {
            if (!this.gone) view.dispatch({ effects: completeSlot.reconfigure(m.linkCompletion(host, () => headingCompleter)) });
          },
          () => undefined,
        );
      }
      destroy() {
        this.gone = true;
      }
      update(u: ViewUpdate) {
        // Only what's on screen is styled, so scrolling and a further-parsed tree (fences) count too.
        if (u.docChanged || u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state) || u.transactions.some((tr) => tr.effects.some((e) => e.is(refreshLinks)))) {
          this.decorations = build(u.view, host);
        }
      }
    },
    { decorations: (v) => v.decorations },
  );

  const clicks = EditorView.domEventHandlers({
    mousedown(e, view) {
      const mod = isMac ? e.metaKey : e.ctrlKey;
      if (!mod || e.button !== 0) return false;
      const el = (e.target as HTMLElement).closest<HTMLElement>(".cm-wikilink");
      if (!el?.dataset.target) return false;
      e.preventDefault();
      host.follow(el.dataset.target, e.shiftKey || e.altKey, el.dataset.heading ?? null);
      view.focus();
      return true;
    },
  });

  return [plugin, clicks, completeSlot.of([])];
}

/**
 * Styles the links on the lines in view. (It used to parse the whole note on
 * every key: 1.8 ms each in a 340 KB note, and none at all past 400,000
 * characters.) Inline code is found on the line itself; whether the line is
 * inside a ``` fence comes from the syntax tree.
 */
function build(view: EditorView, host: LinkHost): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const { doc } = view.state;
  const mod = isMac ? "⌘" : "Ctrl";
  let tree: ReturnType<typeof syntaxTree> | null = null;
  let next = 0; // lines before this are done (ranges can share a line)
  for (const { from, to } of view.visibleRanges) {
    for (let pos = Math.max(from, next); pos <= to; pos = next) {
      const line = doc.lineAt(pos);
      next = line.to + 1;
      if (!line.text.includes("[[")) continue;
      const links = parseWikiLinks(line.text);
      if (!links.length || inFence((tree ??= syntaxTree(view.state)), line.from + links[0].from)) continue;
      for (const link of links) {
        const ok = host.exists(link.target);
        builder.add(
          line.from + link.from,
          line.from + link.to,
          Decoration.mark({
            class: ok ? "cm-wikilink" : "cm-wikilink cm-wikilink-missing",
            attributes: { "data-target": link.target, ...(link.heading ? { "data-heading": link.heading } : {}), title: ok ? `${mod}+click to open` : `${mod}+click to create “${link.target}”` },
          }),
        );
      }
    }
  }
  return builder.finish();
}

function inFence(tree: ReturnType<typeof syntaxTree>, pos: number): boolean {
  for (let n: { name: string; parent: unknown } | null = tree.resolveInner(pos, 1); n; n = n.parent as typeof n) {
    if (n.name === "FencedCode") return true;
  }
  return false;
}

/** The wiki link under the cursor, if any. */
export function linkAtCursor(view: EditorView): { target: string; heading: string | null } | null {
  const pos = view.state.selection.main.head;
  const line = view.state.doc.lineAt(pos);
  for (const link of parseWikiLinks(line.text)) {
    if (pos >= line.from + link.from && pos <= line.from + link.to) return { target: link.target, heading: link.heading };
  }
  return null;
}
