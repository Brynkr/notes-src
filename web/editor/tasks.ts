// Task lists: show "- [ ]" / "- [x]" as real checkboxes that toggle on click
// or tap. Uses the Markdown parser (GFM task markers), so brackets inside
// code blocks are left alone.

import { syntaxTree } from "@codemirror/language";
import { RangeSetBuilder, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type Command, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { noteTables } from "./tables.ts";

class CheckboxWidget extends WidgetType {
  readonly checked: boolean;
  constructor(checked: boolean) {
    super();
    this.checked = checked;
  }
  eq(other: CheckboxWidget): boolean {
    return other.checked === this.checked;
  }
  toDOM(): HTMLElement {
    const wrap = document.createElement("span");
    wrap.className = "cm-task";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = this.checked;
    box.className = "cm-task-box";
    box.setAttribute("aria-label", this.checked ? "Done; click to mark not done" : "Not done; click to mark done");
    wrap.append(box);
    return wrap;
  }
  ignoreEvent(): boolean {
    return false;
  }
}

function build(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from,
      to,
      enter: (node) => {
        if (node.name !== "TaskMarker") return;
        const text = view.state.sliceDoc(node.from, node.to); // "[ ]" or "[x]"
        builder.add(node.from, node.to, Decoration.replace({ widget: new CheckboxWidget(/x/i.test(text)) }));
      },
    });
  }
  return builder.finish();
}

function toggleAt(view: EditorView, pos: number): boolean {
  const text = view.state.sliceDoc(pos, pos + 3);
  if (!/^\[[ xX]\]$/.test(text)) return false;
  view.dispatch({ changes: { from: pos + 1, to: pos + 2, insert: text[1] === " " ? "x" : " " }, userEvent: "input.toggle" });
  return true;
}

/** A line's indent and list mark, its checkbox if it has one, and the rest. */
const LINE = /^(\s*(?:>\s?)*)([-*+]\s+|\d+[.)]\s+)?(?:\[([ xX])\](?=\s|$)\s?)?/;

/**
 * The task key on these lines: ones that aren't tasks become tasks; when they all are,
 * they are ticked, or unticked once every one is. Each edit is an offset in its line,
 * what to take out, and what to put in; null leaves the line as it is.
 */
export function taskEdits(lines: readonly string[]): ({ at: number; del: number; insert: string } | null)[] {
  const parsed = lines.map((text) => {
    const m = LINE.exec(text)!;
    const skip = /^\s{0,3}#{1,6}\s/.test(text) || (lines.length > 1 && !text.trim());
    return skip ? null : { lead: m[1].length, bullet: m[2] ?? "", box: m[3] ?? null };
  });
  const tasks = parsed.filter((p) => p !== null);
  const make = tasks.some((p) => p.box === null);
  const tick = tasks.some((p) => p.box === " ");
  return parsed.map((p) => {
    if (!p) return null;
    const at = p.lead + p.bullet.length;
    if (make) return p.box !== null ? null : { at, del: 0, insert: p.bullet ? "[ ] " : "- [ ] " };
    const to = tick ? "x" : " ";
    return p.box === to || (tick && p.box === "X") ? null : { at: at + 1, del: 1, insert: to };
  });
}

/** Alt+X: make the line (or each selected line) a task, tick it, untick it. Notes only. */
export const toggleTask: Command = (view) => {
  const { state } = view;
  if (!state.facet(noteTables)) return false;
  const from = new Set<number>();
  for (const r of state.selection.ranges) {
    const last = state.doc.lineAt(r.to);
    // A selection that ends at the start of a line doesn't take that line in.
    const end = !r.empty && last.from === r.to ? last.number - 1 : last.number;
    for (let n = state.doc.lineAt(r.from).number; n <= end; n++) from.add(n);
  }
  const lines = [...from].sort((a, b) => a - b).map((n) => state.doc.line(n));
  const changes = taskEdits(lines.map((l) => l.text)).flatMap((e, i) => (e ? [{ from: lines[i].from + e.at, to: lines[i].from + e.at + e.del, insert: e.insert }] : []));
  if (!changes.length) return true;
  const set = state.changes(changes);
  // The cursor stays with the words it was in, after a mark put in where it stood.
  view.dispatch({ changes: set, selection: state.selection.map(set, 1), userEvent: "input.toggle", scrollIntoView: true });
  return true;
};

export function taskCheckboxes(): Extension {
  return [
    ViewPlugin.fromClass(
      class {
        decorations: DecorationSet;
        constructor(view: EditorView) {
          this.decorations = build(view);
        }
        update(u: ViewUpdate) {
          if (u.docChanged || u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) this.decorations = build(u.view);
        }
      },
      {
        decorations: (v) => v.decorations,
        eventHandlers: {
          mousedown(e, view) {
            const t = e.target as HTMLElement;
            if (!t.classList.contains("cm-task-box")) return false;
            e.preventDefault(); // keep the editor's cursor where it was
            return toggleAt(view, view.posAtDOM(t.parentElement ?? t));
          },
        },
      },
    ),
  ];
}
