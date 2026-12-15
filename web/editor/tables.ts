// Markdown tables in notes. Always on, and cheap:
// - Table lines get classes (monospaced so lined-up pipes stay lined up, a
//   bold header, a faint delimiter row). Only the visible lines are looked at,
//   and only block nodes of the syntax tree are walked (never inline ones).
// - Tab / Shift+Tab move between cells, Enter adds a row (on an empty last row
//   it leaves the table). Each lines the table up. That code is in
//   ./tableedit.ts, loaded on demand: as soon as a table is on screen, so it's
//   there before the first key, and never for notes without tables.
//   Until it has loaded, those keys do what they do elsewhere.

import { syntaxTree } from "@codemirror/language";
import { Facet, Prec, RangeSetBuilder, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, keymap, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";

type TableEdit = typeof import("./tableedit.ts");
let code: Promise<TableEdit> | null = null;
let loaded: TableEdit | null = null;
export function loadTableEdit(): Promise<TableEdit> {
  return (code ??= import("./tableedit.ts").then(
    (m) => (loaded = m),
    (e: unknown) => {
      code = null; // offline before it was ever loaded: try again next time
      throw e;
    },
  ));
}

/** True in editors that show a note (table commands do nothing in code files). */
export const noteTables = Facet.define<boolean, boolean>({ combine: (v) => v.some(Boolean) });

/** Blocks a table can sit inside; everything else is skipped without looking in. */
const CONTAINERS = new Set(["Document", "Blockquote", "BulletList", "OrderedList", "ListItem"]);

const tableLine = Decoration.line({ class: "cm-table" });
const headLine = Decoration.line({ class: "cm-table cm-table-head" });
const delimLine = Decoration.line({ class: "cm-table cm-table-delim" });

function build(view: EditorView): DecorationSet {
  const b = new RangeSetBuilder<Decoration>();
  const { doc } = view.state;
  const tree = syntaxTree(view.state);
  let seen = false;
  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter: (node) => {
        if (node.name === "Table") {
          seen = true;
          const first = doc.lineAt(node.from).number;
          const last = doc.lineAt(node.to).number;
          for (let n = Math.max(first, doc.lineAt(from).number); n <= Math.min(last, doc.lineAt(to).number); n++) {
            const line = doc.line(n);
            b.add(line.from, line.from, n === first ? headLine : n === first + 1 ? delimLine : tableLine);
          }
          return false;
        }
        return CONTAINERS.has(node.name);
      },
    });
  }
  if (seen && !loaded) void loadTableEdit().catch(() => undefined);
  return b.finish();
}

const tablePlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = build(view);
    }
    update(u: ViewUpdate): void {
      if (u.docChanged || u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) this.decorations = build(u.view);
    }
  },
  { decorations: (v) => v.decorations },
);

/**
 * Where to ask the syntax tree whether a line is in a table: just past its
 * first pipe. The start of the line isn't in the table when the table begins
 * after a list marker ("- | a | b |").
 */
export function tableProbe(lineFrom: number, firstPipe: number): number {
  return lineFrom + firstPipe + 1;
}

/** True when the (only) cursor is on a line of a table. */
export function inTable(state: EditorState): boolean {
  if (state.selection.ranges.length !== 1) return false;
  const { head } = state.selection.main;
  const line = state.doc.lineAt(head);
  const pipe = line.text.indexOf("|");
  if (pipe < 0) return false; // nearly every line: no tree lookup
  for (let n: { name: string; parent: unknown } | null = syntaxTree(state).resolveInner(tableProbe(line.from, pipe), -1); n; n = n.parent as typeof n) {
    if (n.name === "Table") return true;
  }
  return false;
}

/**
 * Runs a table command if its code is loaded. Until then (a moment after the
 * first table shows, or offline before it ever loaded) the key does what it
 * does elsewhere: running it later would apply it after keys typed since.
 */
function tableKey(name: "nextCell" | "previousCell" | "newRow") {
  return (view: EditorView): boolean => {
    if (!inTable(view.state)) return false;
    if (loaded) return loaded[name](view);
    void loadTableEdit().catch(() => undefined);
    return false;
  };
}

const tableTheme = EditorView.baseTheme({
  ".cm-line.cm-table": { fontFamily: "var(--mono)", fontSize: "calc(1em * var(--code-scale, 0.9))" },
  ".cm-line.cm-table-head": { fontWeight: "var(--h-weight, 700)" },
  ".cm-line.cm-table-delim": { color: "var(--faint)" },
});

export function markdownTables(): Extension {
  return [
    noteTables.of(true),
    tablePlugin,
    tableTheme,
    // Ahead of Tab (indent) and the Markdown Enter (continue a list).
    Prec.high(
      keymap.of([
        { key: "Tab", run: tableKey("nextCell"), shift: tableKey("previousCell") },
        { key: "Enter", run: tableKey("newRow") },
      ]),
    ),
  ];
}
