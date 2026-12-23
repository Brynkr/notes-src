// Pasting a web address over selected words in a note links them: [the words](address).
// An address pasted over an address, or into code, just replaces it.

import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

const ADDRESS = /^https?:\/\/[^\s<>]+$/i;

/** The link for `words` pasted over with `pasted`, or null when it should be pasted as it is. */
export function linkFor(words: string, pasted: string): string | null {
  const url = pasted.trim();
  if (!ADDRESS.test(url) || !words.trim() || /[\n[\]]/.test(words) || /^(?:https?:\/\/|www\.)\S+$/i.test(words.trim())) return null;
  // The spaces a double-click may have picked up stay outside the link; brackets would end the address early.
  const [, before, text, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(words)!;
  return `${before}[${text}](${/[()]/.test(url) ? `<${url}>` : url})${after}`;
}

export const pasteLinks = EditorView.domEventHandlers({
  paste(e, view) {
    const { state } = view;
    const pasted = e.clipboardData?.getData("text/plain") ?? "";
    if (state.readOnly || !ADDRESS.test(pasted.trim())) return false;
    const links = state.selection.ranges.map((r) => {
      // Already the address part of a link, or inside code: the address is wanted as it is.
      const line = state.doc.lineAt(r.from);
      const before = line.text.slice(0, r.from - line.from);
      if (/\]\(<?$/.test(before) || (before.split("`").length - 1) % 2) return null;
      return linkFor(state.sliceDoc(r.from, r.to), pasted);
    });
    if (links.some((l) => l === null)) return false;
    let i = 0;
    view.dispatch(
      state.changeByRange((r) => {
        const insert = links[i++]!;
        return { changes: { from: r.from, to: r.to, insert }, range: EditorSelection.cursor(r.from + insert.length) };
      }),
      { userEvent: "input.paste", scrollIntoView: true },
    );
    e.preventDefault();
    return true;
  },
});
