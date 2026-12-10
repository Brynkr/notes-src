import assert from "node:assert/strict";
import { test } from "node:test";
import { cellIndexAt, cellRange, formatTable, isDelimiterRow, newTable, splitRow, textWidth } from "../../shared/tables.ts";

test("splitRow: outer pipes optional, escaped pipes stay in their cell", () => {
  assert.deepEqual(splitRow("| a | b |"), { prefix: "", cells: ["a", "b"] });
  assert.deepEqual(splitRow("a | b"), { prefix: "", cells: ["a", "b"] });
  assert.deepEqual(splitRow("| a |  |"), { prefix: "", cells: ["a", ""] });
  assert.deepEqual(splitRow("| x \\| y | `c` |"), { prefix: "", cells: ["x \\| y", "`c`"] });
  assert.deepEqual(splitRow("> | a | b |"), { prefix: "> ", cells: ["a", "b"] });
  assert.deepEqual(splitRow("  |a|"), { prefix: "  ", cells: ["a"] });
});

test("isDelimiterRow", () => {
  assert.ok(isDelimiterRow("|---|:--:|--:|"));
  assert.ok(isDelimiterRow("--- | ---"));
  assert.ok(!isDelimiterRow("| a | --- |"));
});

test("formatTable lines up columns, keeps alignment, fills short rows", () => {
  const out = formatTable(["| Name | Qty |", "|:-|-:|", "| Apple | 3 |", "| Kiwi |", "| Fig | 12 | extra |"]);
  assert.deepEqual(out, [
    "| Name  | Qty |       |",
    "| :---- | --: | ----- |",
    "| Apple |   3 |       |",
    "| Kiwi  |     |       |",
    "| Fig   |  12 | extra |",
  ]);
  // Already lined up: unchanged.
  assert.deepEqual(formatTable(out), out);
  // Centred columns and a blockquote prefix.
  assert.deepEqual(formatTable(["> |a|b|", "> |:-:|---|", "> |long text|x|"]), [
    "> |     a     | b   |",
    "> | :-------: | --- |",
    "> | long text | x   |",
  ]);
});

test("formatTable counts wide characters twice", () => {
  assert.equal(textWidth("日本"), 4);
  assert.equal(textWidth("é"), 1);
  assert.deepEqual(formatTable(["| 日本 | a |", "|---|---|", "| x | b |"]), ["| 日本 | a   |", "| ---- | --- |", "| x    | b   |"]);
});

test("cellIndexAt and cellRange find cells in a row", () => {
  const row = "| Apple |   3 |   |";
  assert.equal(cellIndexAt(row, 0), 0);
  assert.equal(cellIndexAt(row, 4), 0);
  assert.equal(cellIndexAt(row, 9), 1);
  assert.equal(cellIndexAt(row, row.length), 2);
  assert.deepEqual(cellRange(row, 0), { from: 2, to: 7 });
  assert.deepEqual(cellRange(row, 1), { from: 12, to: 13 });
  assert.deepEqual(cellRange(row, 2), { from: 16, to: 16 }); // empty: just after "| "
  assert.equal(cellIndexAt("| a \\| b | c |", 6), 0, "an escaped pipe isn't a cell boundary");
});

test("newTable", () => {
  assert.deepEqual(newTable(2, 1), ["| Column 1 | Column 2 |", "| -------- | -------- |", "|          |          |"]);
});
