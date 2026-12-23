// Everything that needs CodeMirror's search package (20 KB): the Ctrl+F panel, find
// next and previous, Ctrl+D and its relatives, go to line, and the highlights on other
// copies of a selected word. A chunk of its own, loaded by ./searchlazy.ts.

import {
  closeSearchPanel,
  findNext,
  findPrevious,
  gotoLine,
  highlightSelectionMatches,
  openSearchPanel,
  search,
  selectNextOccurrence,
  selectSelectionMatches,
} from "@codemirror/search";
import { EditorSelection, type Extension } from "@codemirror/state";
import { keymap, type Command } from "@codemirror/view";

/** What an editor gets once this has loaded. `matches`: highlight other copies of the selected word (not in performance mode). */
export function searchExtension(matches: boolean): Extension {
  return [
    search({ top: true }),
    matches ? highlightSelectionMatches() : [],
    // The panel's other keys are commands of the key table (web/editor/commands.ts).
    keymap.of([{ key: "Escape", run: closeSearchPanel, scope: "editor search-panel" }]),
  ];
}

/** Ctrl+K, Ctrl+D: skip this match and select the next one instead. */
const skipAndSelectNext: Command = (view) => {
  const before = view.state.selection;
  if (before.ranges.length < 1 || before.main.empty) return selectNextOccurrence(view);
  if (!selectNextOccurrence(view)) return false;
  const after = view.state.selection;
  const keep = after.ranges.filter((r) => !(r.from === before.main.from && r.to === before.main.to));
  if (keep.length === after.ranges.length) return true;
  view.dispatch({ selection: EditorSelection.create(keep, keep.length - 1), scrollIntoView: true });
  return true;
};

export const searchCommands = { findNext, findPrevious, gotoLine, openSearchPanel, selectNextOccurrence, selectSelectionMatches, skipAndSelectNext } satisfies Record<string, Command>;
