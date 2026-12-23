import assert from "node:assert/strict";
import { test } from "node:test";
import { EditorSelection, EditorState, type TransactionSpec } from "@codemirror/state";
import { formatSequence, normalizeSequence, normalizeStroke, strokeOf } from "../../web/keys/keys.ts";
import { duplicate, editorCommands, insertLineBefore, joinLines, splitSelectionByLine, upperCase } from "../../web/editor/commands.ts";
import { searchCommands } from "../../web/editor/searchkit.ts";

test("strokes normalise: Mod per platform, fixed modifier order, lower-case letters", () => {
  assert.equal(normalizeStroke("Mod-Shift-D", false), "Ctrl-Shift-d");
  assert.equal(normalizeStroke("Shift-Mod-d", true), "Shift-Meta-d");
  assert.equal(normalizeStroke("Alt-Ctrl-ArrowUp", false), "Ctrl-Alt-ArrowUp");
  assert.equal(normalizeStroke("Mod--", false), "Ctrl--");
  assert.equal(normalizeStroke("Mod-]", false), "Ctrl-]");
  assert.equal(normalizeSequence("Mod-k  Mod-b", false), "Ctrl-k Ctrl-b");
});

test("formatting for Settings and tooltips", () => {
  assert.equal(formatSequence("Mod-Shift-d", false), "Ctrl+Shift+D");
  assert.equal(formatSequence("Mod-k Mod-b", false), "Ctrl+K, Ctrl+B");
  assert.equal(formatSequence("Ctrl-Alt-ArrowUp", false), "Ctrl+Alt+↑");
  assert.equal(formatSequence("Mod-Shift-d", true), "⇧⌘D");
});

test("key events map to strokes by position for punctuation, so Shift doesn't change the key", () => {
  const ev = (o: Partial<KeyboardEvent>) => ({ ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, code: "", key: "", ...o }) as KeyboardEvent;
  assert.equal(strokeOf(ev({ ctrlKey: true, shiftKey: true, key: "D", code: "KeyD" })), "Ctrl-Shift-d");
  assert.equal(strokeOf(ev({ ctrlKey: true, shiftKey: true, key: "?", code: "Slash" })), "Ctrl-Shift-/");
  assert.equal(strokeOf(ev({ altKey: true, key: "∂", code: "KeyD" })), "Alt-d");
  assert.equal(strokeOf(ev({ ctrlKey: true, key: "Control", code: "ControlLeft" })), null);
  assert.equal(strokeOf(ev({ key: "F3", code: "F3" })), "F3");
  assert.equal(strokeOf(ev({ ctrlKey: true, shiftKey: true, key: " ", code: "Space" })), "Ctrl-Shift-Space");
});

test("every default key sequence parses and no two editor commands share one", () => {
  const seen = new Map<string, string>();
  for (const c of editorCommands) {
    for (const k of c.keys) {
      const n = normalizeSequence(k, false);
      assert.ok(!seen.has(n), `${n} used by ${seen.get(n)} and ${c.id}`);
      seen.set(n, c.id);
    }
  }
});

/** Just enough of an EditorView for commands: state + dispatch. */
function fakeView(doc: string, sel: EditorSelection) {
  const v = {
    state: EditorState.create({ doc, selection: sel, extensions: EditorState.allowMultipleSelections.of(true) }),
    dispatch(...specs: TransactionSpec[]) {
      v.state = v.state.update(...specs).state;
    },
  };
  return v;
}
const run = (cmd: (v: any) => boolean, v: ReturnType<typeof fakeView>) => cmd(v);

test("split selection into lines gives one cursor per line", () => {
  const v = fakeView("one\ntwo\nthree\n", EditorSelection.create([EditorSelection.range(0, 13)]));
  assert.equal(run(splitSelectionByLine, v), true);
  assert.deepEqual(v.state.selection.ranges.map((r) => v.state.sliceDoc(r.from, r.to)), ["one", "two", "three"]);
});

test("duplicate copies the selection, or the line when nothing is selected", () => {
  let v = fakeView("abc\n", EditorSelection.create([EditorSelection.range(0, 2)]));
  run(duplicate, v);
  assert.equal(v.state.doc.toString(), "ababc\n");
  v = fakeView("abc\nx", EditorSelection.create([EditorSelection.cursor(1)]));
  run(duplicate, v);
  assert.equal(v.state.doc.toString(), "abc\nabc\nx");
});

test("insert line above keeps indentation", () => {
  const v = fakeView("  a\n", EditorSelection.create([EditorSelection.cursor(3)]));
  run(insertLineBefore, v);
  assert.equal(v.state.doc.toString(), "  \n  a\n");
  assert.equal(v.state.selection.main.head, 2);
});

test("join lines collapses the break and leading space", () => {
  const v = fakeView("a  \n   b\nc", EditorSelection.create([EditorSelection.cursor(0)]));
  run(joinLines, v);
  assert.equal(v.state.doc.toString(), "a b\nc");
});

test("upper case works on the word under the cursor", () => {
  const v = fakeView("hello world", EditorSelection.create([EditorSelection.cursor(7)]));
  run(upperCase, v);
  assert.equal(v.state.doc.toString(), "hello WORLD");
});

test("skip and select next drops the current match", () => {
  const v = fakeView("foo foo foo", EditorSelection.create([EditorSelection.range(0, 3)]));
  run(searchCommands.skipAndSelectNext, v);
  assert.deepEqual(v.state.selection.ranges.map((r) => [r.from, r.to]), [[4, 7]]);
});

test("bold wraps and unwraps", () => {
  const bold = editorCommands.find((c) => c.id === "editor.bold")!;
  const v = fakeView("make this bold", EditorSelection.create([EditorSelection.range(5, 9)]));
  bold.run(v);
  assert.equal(v.state.doc.toString(), "make **this** bold");
  bold.run(v);
  assert.equal(v.state.doc.toString(), "make this bold");
});
