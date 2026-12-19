// Editor commands for the key table (web/keys/keys.ts), with Sublime Text 3's
// default keys. CodeMirror provides most of them; the rest are below.

import {
  copyLineDown,
  cursorMatchingBracket,
  deleteLine,
  deleteToLineEnd,
  deleteToLineStart,
  indentLess,
  indentMore,
  insertBlankLine,
  moveLineDown,
  moveLineUp,
  redo,
  redoSelection,
  selectAll,
  selectLine,
  selectParentSyntax,
  toggleBlockComment,
  toggleComment,
  undo,
  undoSelection,
  addCursorAbove,
  addCursorBelow,
  transposeChars,
} from "@codemirror/commands";
import { foldAll, foldCode, unfoldAll, unfoldCode } from "@codemirror/language";
import { findNext, findPrevious, gotoLine, openSearchPanel, selectNextOccurrence, selectSelectionMatches } from "@codemirror/search";
import { EditorSelection, type SelectionRange } from "@codemirror/state";
import type { Command, EditorView } from "@codemirror/view";
import type { KeyCommand } from "../keys/keys.ts";
import { loadTableEdit, noteTables } from "./tables.ts";
import { runPro } from "./prohooks.ts";

/** Ctrl+Shift+L: each selected line gets its own cursor at its end. */
export const splitSelectionByLine: Command = (view) => {
  const { state } = view;
  const ranges: SelectionRange[] = [];
  for (const r of state.selection.ranges) {
    if (r.empty) {
      ranges.push(r);
      continue;
    }
    const first = state.doc.lineAt(r.from).number;
    const last = state.doc.lineAt(r.to).number;
    for (let n = first; n <= last; n++) {
      const line = state.doc.line(n);
      const from = Math.max(line.from, r.from);
      const to = Math.min(line.to, r.to);
      if (n === last && to === line.from && n !== first) continue; // selection ending at a line start
      ranges.push(EditorSelection.range(from, to));
    }
  }
  if (ranges.length <= state.selection.ranges.length) return false;
  view.dispatch({ selection: EditorSelection.create(ranges, ranges.length - 1), userEvent: "select" });
  return true;
};

/** Ctrl+Shift+D: duplicate the selection, or the line when nothing is selected. */
export const duplicate: Command = (view) => {
  const { state } = view;
  if (state.selection.ranges.every((r) => r.empty)) return copyLineDown(view);
  view.dispatch(
    state.changeByRange((r) => {
      const text = state.sliceDoc(r.from, r.to);
      return { changes: { from: r.to, insert: text }, range: EditorSelection.range(r.to, r.to + text.length) };
    }),
    { userEvent: "input.copyline" },
  );
  return true;
};

/** Ctrl+Shift+Enter: a new, indented line above the cursor. */
export const insertLineBefore: Command = (view) => {
  const { state } = view;
  view.dispatch(
    state.changeByRange((r) => {
      const line = state.doc.lineAt(r.head);
      const indent = /^\s*/.exec(line.text)![0];
      return { changes: { from: line.from, insert: indent + state.lineBreak }, range: EditorSelection.cursor(line.from + indent.length) };
    }),
    { scrollIntoView: true, userEvent: "input" },
  );
  return true;
};

/** Ctrl+J: join the selected lines (or this line and the next) with single spaces. */
export const joinLines: Command = (view) => {
  const { state } = view;
  const changes: { from: number; to: number; insert: string }[] = [];
  const seen = new Set<number>();
  for (const r of state.selection.ranges) {
    const first = state.doc.lineAt(r.from).number;
    let last = state.doc.lineAt(r.to).number;
    if (last === first) last = Math.min(first + 1, state.doc.lines);
    for (let n = first; n < last; n++) {
      if (seen.has(n)) continue;
      seen.add(n);
      const line = state.doc.line(n);
      const next = state.doc.line(n + 1);
      const lead = /^\s*/.exec(next.text)![0].length;
      const trail = line.text.length - line.text.trimEnd().length;
      changes.push({ from: line.to - trail, to: next.from + lead, insert: line.text.trim() && next.text.trim() ? " " : "" });
    }
  }
  if (!changes.length) return false;
  view.dispatch({ changes, userEvent: "delete" });
  return true;
};

function transformCase(fn: (s: string) => string): Command {
  return (view) => {
    const { state } = view;
    view.dispatch(
      state.changeByRange((r) => {
        const range = r.empty ? (state.wordAt(r.head) ?? r) : r;
        const text = state.sliceDoc(range.from, range.to);
        return { changes: { from: range.from, to: range.to, insert: fn(text) }, range: EditorSelection.range(range.from, range.to) };
      }),
      { userEvent: "input" },
    );
    return true;
  };
}
export const upperCase = transformCase((s) => s.toUpperCase());
export const lowerCase = transformCase((s) => s.toLowerCase());
export const titleCase = transformCase((s) => s.toLowerCase().replace(/(^|[\s\-_(["'])(\p{L})/gu, (_, a: string, b: string) => a + b.toUpperCase()));

/** F9: sort the selected lines (the whole file with nothing selected), case-insensitively. */
function sortLinesBy(caseSensitive: boolean): Command {
  return (view) => {
    const { state } = view;
    const sel = state.selection.ranges.filter((r) => !r.empty);
    const blocks = sel.length ? sel.map((r) => [state.doc.lineAt(r.from), state.doc.lineAt(r.to)] as const) : [[state.doc.line(1), state.doc.line(state.doc.lines)] as const];
    const collator = new Intl.Collator(undefined, { sensitivity: caseSensitive ? "variant" : "base", numeric: true });
    const changes = blocks.map(([a, b]) => {
      const lines = state.sliceDoc(a.from, b.to).split(state.lineBreak);
      return { from: a.from, to: b.to, insert: lines.sort(collator.compare).join(state.lineBreak) };
    });
    view.dispatch({ changes, userEvent: "input" });
    return true;
  };
}

/** Ctrl+K, Ctrl+D: skip this match and select the next one instead. */
export const skipAndSelectNext: Command = (view) => {
  const before = view.state.selection;
  if (before.ranges.length < 1 || before.main.empty) return selectNextOccurrence(view);
  if (!selectNextOccurrence(view)) return false;
  const after = view.state.selection;
  const keep = after.ranges.filter((r) => !(r.from === before.main.from && r.to === before.main.to));
  if (keep.length === after.ranges.length) return true;
  view.dispatch({ selection: EditorSelection.create(keep, keep.length - 1), scrollIntoView: true });
  return true;
};

/** Wrap the selection (or word) in a Markdown marker, or unwrap it if it is already wrapped. */
function toggleWrap(mark: string): Command {
  return (view) => {
    const { state } = view;
    const n = mark.length;
    view.dispatch(
      state.changeByRange((r) => {
        const range = r.empty ? (state.wordAt(r.head) ?? r) : r;
        const before = state.sliceDoc(range.from - n, range.from);
        const after = state.sliceDoc(range.to, range.to + n);
        if (before === mark && after === mark) {
          return {
            changes: [{ from: range.from - n, to: range.from }, { from: range.to, to: range.to + n }],
            range: EditorSelection.range(range.from - n, range.to - n),
          };
        }
        return {
          changes: [{ from: range.from, insert: mark }, { from: range.to, insert: mark }],
          range: range.empty ? EditorSelection.cursor(range.from + n) : EditorSelection.range(range.from + n, range.to + n),
        };
      }),
      { userEvent: "input" },
    );
    return true;
  };
}

/** A table command from ./tableedit.ts (loaded on first use); notes only. */
function tableCommand(name: "insertTable" | "formatTableAt"): Command {
  return (view) => {
    if (!view.state.facet(noteTables)) return false;
    void loadTableEdit().then(
      (m) => view.dom.isConnected && m[name](view),
      () => undefined,
    );
    return true;
  };
}

const ed = (id: string, label: string, group: string, keys: string[], run: Command, extra: Partial<KeyCommand> = {}): KeyCommand => ({
  id: `editor.${id}`,
  label,
  group,
  scope: "editor",
  keys,
  run: (v) => run(v as EditorView),
  ...extra,
});

/** Sublime Text 3 defaults (Windows/Linux; macOS where it differs). */
export const editorCommands: KeyCommand[] = [
  // Selection and multiple cursors
  ed("selectNextOccurrence", "Add next match to selection", "Selection and cursors", ["Mod-d"], selectNextOccurrence),
  ed("skipAndSelectNext", "Skip this match, select the next", "Selection and cursors", ["Mod-k Mod-d"], skipAndSelectNext),
  ed("selectAllOccurrences", "Select all matches", "Selection and cursors", ["Alt-F3"], selectSelectionMatches, { mac: ["Ctrl-Meta-g"] }),
  ed("splitSelectionByLine", "Split selection into lines", "Selection and cursors", ["Mod-Shift-l"], splitSelectionByLine),
  ed("addCursorAbove", "Add cursor on the line above", "Selection and cursors", ["Ctrl-Alt-ArrowUp", "Alt-Shift-ArrowUp"], addCursorAbove, { mac: ["Ctrl-Shift-ArrowUp"] }),
  ed("addCursorBelow", "Add cursor on the line below", "Selection and cursors", ["Ctrl-Alt-ArrowDown", "Alt-Shift-ArrowDown"], addCursorBelow, { mac: ["Ctrl-Shift-ArrowDown"] }),
  ed("selectLine", "Select line", "Selection and cursors", ["Mod-l"], selectLine),
  ed("expandSelection", "Expand selection to enclosing block", "Selection and cursors", ["Mod-Shift-Space"], selectParentSyntax),
  ed("selectAll", "Select all", "Selection and cursors", ["Mod-a"], selectAll),
  ed("softUndo", "Undo last selection change", "Selection and cursors", ["Mod-u"], undoSelection),
  ed("softRedo", "Redo selection change", "Selection and cursors", ["Mod-Shift-u"], redoSelection),
  ed("matchingBracket", "Go to matching bracket", "Selection and cursors", ["Mod-Shift-\\"], cursorMatchingBracket), // Ctrl+M is the music library (main.ts)

  // Lines
  ed("duplicate", "Duplicate line or selection", "Lines", ["Mod-Shift-d"], duplicate),
  ed("deleteLine", "Delete line", "Lines", ["Mod-Shift-k"], deleteLine, { mac: ["Ctrl-Shift-k"] }),
  ed("moveLineUp", "Move line up", "Lines", ["Mod-Shift-ArrowUp"], moveLineUp, { mac: ["Ctrl-Meta-ArrowUp"] }),
  ed("moveLineDown", "Move line down", "Lines", ["Mod-Shift-ArrowDown"], moveLineDown, { mac: ["Ctrl-Meta-ArrowDown"] }),
  ed("insertLineAfter", "Insert line below", "Lines", ["Mod-Enter"], insertBlankLine),
  ed("insertLineBefore", "Insert line above", "Lines", ["Mod-Shift-Enter"], insertLineBefore),
  ed("joinLines", "Join lines", "Lines", ["Mod-j"], joinLines),
  ed("indent", "Indent", "Lines", ["Mod-]"], indentMore),
  ed("outdent", "Outdent", "Lines", ["Mod-["], indentLess),
  ed("deleteToLineEnd", "Delete to end of line", "Lines", ["Mod-k Mod-k"], deleteToLineEnd),
  ed("deleteToLineStart", "Delete to start of line", "Lines", ["Mod-k Mod-Backspace"], deleteToLineStart),
  ed("sortLines", "Sort lines", "Lines", ["F9"], sortLinesBy(false), { mac: ["F5"] }),
  ed("sortLinesCase", "Sort lines (case sensitive)", "Lines", ["Mod-F9"], sortLinesBy(true), { mac: ["Ctrl-F5"] }),

  // Text
  ed("toggleComment", "Toggle comment", "Text", ["Mod-/"], toggleComment),
  ed("toggleBlockComment", "Toggle block comment", "Text", ["Mod-Shift-/"], toggleBlockComment, { mac: ["Meta-Alt-/"] }),
  ed("upperCase", "Upper case", "Text", ["Mod-k Mod-u"], upperCase),
  ed("lowerCase", "Lower case", "Text", ["Mod-k Mod-l"], lowerCase),
  ed("titleCase", "Title case", "Text", [], titleCase),
  ed("transpose", "Swap characters", "Text", ["Ctrl-t"], transposeChars),
  ed("bold", "Bold (Markdown)", "Text", ["Mod-b"], toggleWrap("**")),
  ed("italic", "Italic (Markdown)", "Text", ["Mod-i"], toggleWrap("*")),
  ed("inlineCode", "Inline code (Markdown)", "Text", ["Mod-Shift-`"], toggleWrap("`")),
  ed("insertTable", "Insert table (Markdown)", "Text", [], tableCommand("insertTable")),
  ed("formatTable", "Format table (line up the columns)", "Text", [], tableCommand("formatTableAt")),
  ed("undo", "Undo", "Text", ["Mod-z"], undo),
  ed("redo", "Redo", "Text", ["Mod-y", "Mod-Shift-z"], redo, { mac: ["Meta-Shift-z", "Meta-y"] }),

  // Find and navigation
  ed("find", "Find / replace in this file", "Find and go to", ["Mod-f", "Mod-h"], openSearchPanel, { mac: ["Meta-f", "Meta-Alt-f"] }),
  ed("findNext", "Find next", "Find and go to", ["F3"], findNext, { inPanel: true, mac: ["Meta-g"] }),
  ed("findPrevious", "Find previous", "Find and go to", ["Shift-F3"], findPrevious, { inPanel: true, mac: ["Meta-Shift-g"] }),
  ed("goToLine", "Go to line", "Find and go to", ["Ctrl-g"], gotoLine),
  ed("goToSymbol", "Go to symbol in file (functions, classes, headings)", "Find and go to", ["Mod-r", "Mod-Shift-o"], (view) => {
    void import("../ui/palette.ts").then((m) => m.showSymbols(view));
    return true;
  }),

  // Code intelligence: IDE mode's Comprehensive level (a language server for the file).
  // Anywhere else these do nothing and the keys pass through.
  ed("goToDefinition", "Go to definition", "Code (IDE Comprehensive)", ["F12"], runPro("definition")),
  ed("goToDeclaration", "Go to declaration", "Code (IDE Comprehensive)", [], runPro("declaration")),
  ed("goToTypeDefinition", "Go to type definition", "Code (IDE Comprehensive)", [], runPro("typeDefinition")),
  ed("goToImplementation", "Go to implementation", "Code (IDE Comprehensive)", ["Mod-F12"], runPro("implementation")),
  ed("findReferences", "Find all references", "Code (IDE Comprehensive)", ["Shift-F12"], runPro("references")),
  ed("renameSymbol", "Rename symbol", "Code (IDE Comprehensive)", ["F2"], runPro("rename")),
  ed("formatCode", "Format file or selection", "Code (IDE Comprehensive)", ["Shift-Alt-f"], runPro("format")),
  ed("quickFix", "Quick fixes and refactorings", "Code (IDE Comprehensive)", ["Mod-."], runPro("codeActions")),
  ed("switchHeaderSource", "Switch between header and source (C, C++)", "Code (IDE Comprehensive)", ["Alt-o"], runPro("switchHeader")),
  ed("nextProblem", "Next problem in file", "Code (IDE Comprehensive)", ["F4", "Alt-F8"], runPro("nextProblem")),
  ed("previousProblem", "Previous problem in file", "Code (IDE Comprehensive)", ["Shift-F4", "Shift-Alt-F8"], runPro("prevProblem")),

  // Folding
  ed("fold", "Fold", "Folding", ["Mod-Shift-["], foldCode, { mac: ["Meta-Alt-["] }),
  ed("unfold", "Unfold", "Folding", ["Mod-Shift-]"], unfoldCode, { mac: ["Meta-Alt-]"] }),
  ed("foldAll", "Fold all", "Folding", ["Mod-k Mod-1"], foldAll),
  ed("unfoldAll", "Unfold all", "Folding", ["Mod-k Mod-j", "Mod-k Mod-0"], unfoldAll),
];

/** CodeMirror functions the table owns: their built-in keys are dropped so a rebind really moves them. */
export const ownedRuns = new Set<unknown>([
  selectNextOccurrence, selectSelectionMatches, addCursorAbove, addCursorBelow, selectLine, selectParentSyntax, selectAll,
  undoSelection, redoSelection, cursorMatchingBracket, copyLineDown, deleteLine, moveLineUp, moveLineDown, insertBlankLine,
  indentMore, indentLess, deleteToLineEnd, deleteToLineStart, toggleComment, toggleBlockComment, transposeChars, undo, redo,
  openSearchPanel, findNext, findPrevious, gotoLine, foldCode, unfoldCode, foldAll, unfoldAll,
]);
