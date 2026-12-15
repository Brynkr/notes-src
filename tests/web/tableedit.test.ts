import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { formatTableAt, newRow, nextCell, previousCell } from "../../web/editor/tableedit.ts";
import { noteTables } from "../../web/editor/tables.ts";

/** Runs a table command on `doc` with the cursor at `cursor`; the text and cursor after it. */
function run(doc: string, cursor: number, cmd: (v: EditorView) => boolean): { text: string; head: number; handled: boolean } {
  let state = EditorState.create({ doc, selection: { anchor: cursor }, extensions: [markdown({ base: markdownLanguage }), noteTables.of(true)] });
  ensureSyntaxTree(state, doc.length, 1000);
  const view = {
    get state() {
      return state;
    },
    dispatch(spec: TransactionSpec) {
      state = state.update(spec).state;
    },
  } as unknown as EditorView;
  const handled = cmd(view);
  return { text: state.doc.toString(), head: state.selection.main.head, handled };
}

describe("table editing keeps what is around the table", () => {
  test("a table that starts on a bullet's line: Tab keeps the marker and the rows' indent", () => {
    const doc = "- | a | b |\n  |---|---|\n  | 1 | 2 |\n";
    const r = run(doc, doc.indexOf("1"), nextCell);
    assert.equal(r.handled, true);
    assert.equal(r.text, "- | a   | b   |\n  | --- | --- |\n  | 1   | 2   |\n");
    assert.equal(r.text[r.head - 1], "2", "the cursor is at the end of the next cell");
  });
  test("…from the header row, and Shift+Tab back", () => {
    const doc = "- | a | b |\n  |---|---|\n  | 1 | 2 |\n";
    const r = run(doc, doc.indexOf("a"), nextCell);
    assert.equal(r.text, "- | a   | b   |\n  | --- | --- |\n  | 1   | 2   |\n");
    assert.equal(r.text[r.head - 1], "b");
    const back = run(doc, doc.indexOf("b"), previousCell);
    assert.equal(back.text[back.head - 1], "a");
  });
  test("a numbered item: Enter adds a row under the number's text column", () => {
    const doc = "1. | a | b |\n   |---|---|\n   | 1 | 2 |\n";
    const r = run(doc, doc.indexOf("2 |") + 1, newRow);
    assert.equal(r.text, "1. | a   | b   |\n   | --- | --- |\n   | 1   | 2   |\n   |     |     |\n");
  });
  test("a bullet inside a quote", () => {
    const doc = "> - | a | b |\n>   |---|---|\n>   | 1 | 2 |\n";
    const r = run(doc, doc.indexOf("1"), formatTableAt);
    assert.equal(r.text, "> - | a   | b   |\n>   | --- | --- |\n>   | 1   | 2   |\n");
  });
  test("plain, indented and quoted tables are as before", () => {
    const plain = "| a | b |\n|---|---|\n| 1 | 2 |\n";
    assert.equal(run(plain, plain.indexOf("1"), nextCell).text, "| a   | b   |\n| --- | --- |\n| 1   | 2   |\n");
    const inItem = "- item\n\n  | a | b |\n  |---|---|\n  | 1 | 2 |\n";
    assert.equal(run(inItem, inItem.indexOf("1"), nextCell).text, "- item\n\n  | a   | b   |\n  | --- | --- |\n  | 1   | 2   |\n");
    const quote = "> | a | b |\n> |---|---|\n> | 1 | 2 |\n";
    assert.equal(run(quote, quote.indexOf("1"), nextCell).text, "> | a   | b   |\n> | --- | --- |\n> | 1   | 2   |\n");
  });
});
