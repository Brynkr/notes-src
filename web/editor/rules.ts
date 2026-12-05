// A line of three or more underscores ("___", "_ _ _") drawn as a rule across
// the text column (Appearance → Text styling → "Draw ___ as a line"). Notes
// only. The underscores show again while the cursor is on that line, so it
// can still be edited. Only the visible lines are looked at.

import { RangeSetBuilder } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";

/** A Markdown thematic break made of underscores (up to three spaces in front). */
export const UNDERSCORE_RULE = /^ {0,3}_[ \t]*_[ \t]*_[_ \t]*$/;

const rule = Decoration.line({ class: "cm-hr" });
const ruleEditing = Decoration.line({ class: "cm-hr cm-hr-editing" });

function build(view: EditorView): DecorationSet {
  const b = new RangeSetBuilder<Decoration>();
  const { doc, selection } = view.state;
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos <= to; ) {
      const line = doc.lineAt(pos);
      // Quick test before the regex: most lines don't start with "_" or a space.
      const c = line.text.charCodeAt(0);
      if ((c === 95 || c === 32) && line.length >= 3 && UNDERSCORE_RULE.test(line.text)) {
        const editing = selection.ranges.some((r) => r.from <= line.to && r.to >= line.from);
        b.add(line.from, line.from, editing ? ruleEditing : rule);
      }
      pos = line.to + 1;
    }
  }
  return b.finish();
}

const rulesPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = build(view);
    }
    update(u: ViewUpdate): void {
      if (u.docChanged || u.viewportChanged || u.selectionSet) this.decorations = build(u.view);
    }
  },
  { decorations: (v) => v.decorations },
);

const rulesTheme = EditorView.baseTheme({
  ".cm-line.cm-hr:not(.cm-hr-editing)": {
    color: "transparent",
    caretColor: "var(--ink)",
    backgroundImage: "linear-gradient(var(--faint), var(--faint))",
    backgroundSize: "100% 1px",
    backgroundPosition: "center",
    backgroundRepeat: "no-repeat",
  },
  // The Markdown highlighting colours the underscores in a span of their own.
  ".cm-line.cm-hr:not(.cm-hr-editing) *": { color: "transparent !important" },
});

export const underscoreRules = [rulesPlugin, rulesTheme];
