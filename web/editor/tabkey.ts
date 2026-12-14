// The Tab key (Settings → Editor).
// - Notes: Tab puts one indent of spaces at the cursor. With a selection it
//   indents the selected lines. With "enhanced bullet points" on, Tab on a
//   bullet line indents the whole bullet a level, wherever the cursor is.
// - Code files: Tab indents the line, as before.
// - Shift+Tab takes one indent off the line everywhere.
// The width comes from the indent unit: the Tab width setting, unless a code
// file's .editorconfig or its own text says otherwise.

import { indentLess, indentMore } from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";
import { EditorSelection, Facet, type Extension } from "@codemirror/state";
import type { EditorView, KeyBinding } from "@codemirror/view";
import { isBulletLine } from "../../shared/markdown.ts";

export interface TabPrefs {
  /** Notes: spaces at the cursor (code files indent the line instead). */
  atCursor: boolean;
  /** Notes: Tab on a bullet line indents the bullet. */
  bullets: boolean;
}

const tabPrefs = Facet.define<TabPrefs, TabPrefs>({ combine: (v) => v[0] ?? { atCursor: false, bullets: false } });

export function tabOptions(p: TabPrefs): Extension {
  return tabPrefs.of(p);
}

function tab(view: EditorView): boolean {
  const { state } = view;
  const prefs = state.facet(tabPrefs);
  if (!prefs.atCursor || state.selection.ranges.some((r) => !r.empty)) return indentMore(view);
  if (state.readOnly) return false;
  const unit = state.facet(indentUnit);
  const indented = new Set<number>(); // two cursors on one bullet indent it once
  view.dispatch(
    state.changeByRange((range) => {
      const line = state.doc.lineAt(range.head);
      const bullet = prefs.bullets && isBulletLine(line.text);
      if (bullet && indented.has(line.from)) return { range };
      if (bullet) indented.add(line.from);
      return { changes: { from: bullet ? line.from : range.head, insert: unit }, range: EditorSelection.cursor(range.head + unit.length) };
    }),
    { scrollIntoView: true, userEvent: "input.indent" },
  );
  return true;
}

export const tabKey: KeyBinding = { key: "Tab", run: tab, shift: indentLess };
