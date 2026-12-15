// Table editing (loaded on demand by ./tables.ts): move between cells, add
// rows, line a table up, insert a new one. Each edit is one transaction, so
// one undo takes it back.

import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorSelection, type EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { cellIndexAt, cellRange, emptyRow, formatTable, newTable, splitRow } from "../../shared/tables.ts";
import { inTable, noteTables, tableProbe } from "./tables.ts";

interface Found {
  /** Start of the table's first line, end of its last. */
  from: number;
  to: number;
  lines: string[];
  /** The cursor's row (0 header, 1 delimiter, 2… data) and cell. */
  row: number;
  cell: number;
  /**
   * What sits before the table on its first line when that's more than indent
   * or "> ": a list marker ("- | a | b |"). `lines[0]` has spaces in its place
   * (the indent the rows below have), and it is put back when the table is written.
   */
  lead: string;
}

function findTable(state: EditorState): Found | null {
  if (!inTable(state)) return null;
  const head = state.selection.main.head;
  const line = state.doc.lineAt(head);
  const tree = ensureSyntaxTree(state, line.to, 50) ?? syntaxTree(state);
  for (let n: { name: string; from: number; to: number; parent: unknown } | null = tree.resolveInner(tableProbe(line.from, line.text.indexOf("|")), -1); n; n = n.parent as typeof n) {
    if (n.name !== "Table") continue;
    const first = state.doc.lineAt(n.from);
    const last = state.doc.lineAt(n.to);
    const lines: string[] = [];
    for (let i = first.number; i <= last.number; i++) lines.push(state.doc.line(i).text);
    if (lines.length < 2) return null;
    let lead = state.sliceDoc(first.from, n.from);
    if (/[^ \t>]/.test(lead)) lines[0] = lead.replace(/[^ \t>]/g, " ") + lines[0].slice(lead.length);
    else lead = "";
    const row = line.number - first.number;
    return { from: first.from, to: last.to, lines, row, cell: cellIndexAt(lines[row], head - line.from), lead };
  }
  return null;
}

/** Replaces the table with `lines`, the cursor at the end of the text in cell (row, cell). */
function apply(view: EditorView, t: Found, lines: string[], row: number, cell: number): boolean {
  const text = t.lead + lines.join(view.state.lineBreak).slice(t.lead.length);
  let at = t.from;
  for (let i = 0; i < row; i++) at += lines[i].length + view.state.lineBreak.length;
  const r = cellRange(lines[row], cell);
  const changes = text === view.state.sliceDoc(t.from, t.to) ? [] : [{ from: t.from, to: t.to, insert: text }];
  view.dispatch({ changes, selection: EditorSelection.cursor(at + r.to), scrollIntoView: true, userEvent: "input.table" });
  return true;
}

/** Tab: the next cell (a new row after the last cell), lining the table up. */
export function nextCell(view: EditorView): boolean {
  const t = findTable(view.state);
  if (!t) return false;
  let lines = formatTable(t.lines);
  const cols = splitRow(lines[0]).cells.length;
  // On the delimiter row: as if at the end of the header.
  let row = t.row === 1 ? 0 : t.row;
  let cell = t.row === 1 ? cols - 1 : t.cell;
  if (cell + 1 < cols) cell++;
  else {
    row = row === 0 ? 2 : row + 1;
    cell = 0;
    if (row >= lines.length) lines = formatTable([...t.lines, emptyRow(splitRow(t.lines[0]).prefix, cols)]);
  }
  return apply(view, t, lines, row, cell);
}

/** Shift+Tab: the previous cell, lining the table up. */
export function previousCell(view: EditorView): boolean {
  const t = findTable(view.state);
  if (!t) return false;
  const lines = formatTable(t.lines);
  const cols = splitRow(lines[0]).cells.length;
  let row = t.row === 1 ? 0 : t.row;
  let cell = t.row === 1 ? cols : t.cell;
  if (cell > 0) cell--;
  else if (row > 0) {
    row = row === 2 ? 0 : row - 1;
    cell = cols - 1;
  }
  return apply(view, t, lines, row, cell);
}

/**
 * Enter: a new row below this one (below the delimiter on the header), the
 * cursor in its first cell. On an empty last row: that row goes, and the
 * cursor is on a plain line after the table (with a blank line between).
 */
export function newRow(view: EditorView): boolean {
  const t = findTable(view.state);
  if (!t) return false;
  const last = t.lines.length - 1;
  if (t.row === last && t.row >= 2 && splitRow(t.lines[last]).cells.every((c) => c === "")) {
    const line = view.state.doc.lineAt(view.state.selection.main.head);
    // A blank line ends the table: a plain line right below it would be another row.
    const prefix = splitRow(line.text).prefix.replace(/[ \t]+$/, "");
    const insert = prefix + view.state.lineBreak + prefix;
    view.dispatch({ changes: { from: line.from, to: line.to, insert }, selection: EditorSelection.cursor(line.from + insert.length), userEvent: "input.table" });
    return true;
  }
  const at = t.row <= 1 ? 2 : t.row + 1;
  const cols = Math.max(...t.lines.map((l) => splitRow(l).cells.length));
  const rows = [...t.lines];
  rows.splice(at, 0, emptyRow(splitRow(t.lines[0]).prefix, cols));
  return apply(view, t, formatTable(rows), at, 0);
}

/** Format table (palette): lines the table at the cursor up, the cursor staying in its cell. */
export function formatTableAt(view: EditorView): boolean {
  const t = findTable(view.state);
  if (!t) return false;
  return apply(view, t, formatTable(t.lines), t.row, t.cell);
}

/** Insert table (palette): a 3×2 table below the cursor's line, "Column 1" selected. */
export function insertTable(view: EditorView): boolean {
  if (!view.state.facet(noteTables)) return false;
  const { state } = view;
  const line = state.doc.lineAt(state.selection.main.head);
  const nl = state.lineBreak;
  const table = newTable().join(nl);
  const blank = line.text.trim() === "";
  const before = blank ? (line.number > 1 && state.doc.line(line.number - 1).text.trim() !== "" ? nl : "") : nl + nl;
  const after = line.number < state.doc.lines && state.doc.line(line.number + 1).text.trim() !== "" ? nl : "";
  const from = blank ? line.from : line.to;
  const start = from + before.length + 2; // past "| "
  view.dispatch({
    changes: { from, to: line.to, insert: before + table + after },
    selection: EditorSelection.range(start, start + "Column 1".length),
    scrollIntoView: true,
    userEvent: "input.table",
  });
  return true;
}
