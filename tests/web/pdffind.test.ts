import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { cleanQuery, findInPage, joinPage, type PageText } from "../../web/viewer/pdffind.ts";

const page = (...lines: string[][]): PageText => {
  const items: string[] = [];
  const eol: boolean[] = [];
  for (const line of lines) line.forEach((s, i) => (items.push(s), eol.push(i === line.length - 1)));
  return { items, eol };
};

describe("PDF find", () => {
  test("a page's items join into one string; a line end counts as a space", () => {
    const p = page(["The quick ", "brown"], ["fox"], ["jumps "], ["over"]);
    assert.deepEqual(joinPage(p), { text: "The quick brown fox jumps over ", starts: [0, 10, 16, 20, 26] });
    assert.equal(joinPage({ items: [], eol: [] }).text, "");
  });

  test("matches are found whatever the case, inside one item or across several and across lines", () => {
    const p = page(["The quick ", "brown"], ["fox jumps"], ["over the lazy dog. The end."]);
    assert.deepEqual(findInPage(p, "quick", false), [{ from: { item: 0, offset: 4 }, to: { item: 0, offset: 9 } }]);
    assert.deepEqual(findInPage(p, "QUICK BROWN FOX", false), [{ from: { item: 0, offset: 4 }, to: { item: 2, offset: 3 } }]);
    assert.equal(findInPage(p, "the", false).length, 3);
    assert.deepEqual(findInPage(p, "the", true).map((m) => m.from), [{ item: 3, offset: 5 }]);
    assert.deepEqual(findInPage(p, "The", true).map((m) => m.from), [{ item: 0, offset: 0 }, { item: 3, offset: 19 }]);
    assert.deepEqual(findInPage(p, "cat", false), []);
    assert.deepEqual(findInPage(p, "   ", false), []);
  });

  test("a match that ends where an item ends stays in that item; one that starts an item starts in it", () => {
    const p = page(["alpha", "beta"], ["gamma"]);
    assert.deepEqual(findInPage(p, "alpha", false), [{ from: { item: 0, offset: 0 }, to: { item: 0, offset: 5 } }]);
    assert.deepEqual(findInPage(p, "beta", false), [{ from: { item: 1, offset: 0 }, to: { item: 1, offset: 4 } }]);
    assert.deepEqual(findInPage(p, "beta gamma", false), [{ from: { item: 1, offset: 0 }, to: { item: 2, offset: 5 } }]);
    assert.deepEqual(findInPage(p, "aa", false), [], "no match made of two neighbours' ends unless the text says so");
    assert.deepEqual(findInPage(page(["aaaa"]), "aa", false).map((m) => m.from.offset), [0, 2], "matches don't overlap");
  });

  test("the query's own spacing doesn't matter; odd letters keep positions right", () => {
    assert.equal(cleanQuery("  quick \n  brown "), "quick brown");
    const p = page(["İstanbul and istanbul"]);
    assert.deepEqual(findInPage(p, "istanbul", false).map((m) => m.from.offset), [13]);
    assert.deepEqual(findInPage(p, "and", false), [{ from: { item: 0, offset: 9 }, to: { item: 0, offset: 12 } }]);
  });
});
