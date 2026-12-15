// What typing brings up, loaded on demand by ./wikilinks.ts (once the app is
// idle, or at the first key): completion of note titles after "[[" (and, with
// Obsidian extras, headings after "[[Note#"), and closing brackets and quotes.
// Both come from @codemirror/autocomplete, 36 KB that start-up doesn't need.

import { autocompletion, closeBrackets, closeBracketsKeymap, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import type { Extension } from "@codemirror/state";
import { keymap, type EditorView } from "@codemirror/view";
import type { LinkHost } from "./wikilinks.ts";

/** Typing ( [ { " ' adds the closing one (Appearance → Editor). */
export function brackets(): Extension {
  return [closeBrackets(), keymap.of(closeBracketsKeymap)];
}

type Completer = (ctx: CompletionContext) => CompletionResult | null | Promise<CompletionResult | null>;

export function linkCompletion(host: LinkHost, headings: () => Completer | null): Extension {
  return autocompletion({ override: [completeTitles(host), (ctx) => headings()?.(ctx) ?? null], activateOnTyping: true, icons: false });
}

function completeTitles(host: LinkHost) {
  return (ctx: CompletionContext): CompletionResult | null => {
    const before = ctx.matchBefore(/\[\[[^\[\]\n|#]*$/);
    if (!before) return null;
    const from = before.from + 2;
    const after = ctx.state.sliceDoc(ctx.pos, ctx.pos + 2);
    const seen = new Set<string>();
    const options = host
      .notes()
      .filter((n) => !n.conflict && !seen.has(n.title.toLowerCase()) && (seen.add(n.title.toLowerCase()), true))
      .map((n) => ({
        label: n.title,
        detail: n.path.includes("/") ? n.path.slice(0, n.path.lastIndexOf("/")) : undefined,
        apply: (view: EditorView, _c: unknown, f: number, t: number) => {
          const insert = after === "]]" ? n.title : `${n.title}]]`;
          view.dispatch({
            changes: { from: f, to: t, insert },
            selection: { anchor: f + n.title.length + 2 },
          });
        },
      }));
    return { from, options, validFor: /^[^\[\]\n|#]*$/ };
  };
}
