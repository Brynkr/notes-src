import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { findWords, queryWords, splitQuery, wordsPattern } from "../../shared/searchquery.ts";

describe("search queries", () => {
  test("splitQuery: tag: and # words apart from the plain ones", () => {
    assert.deepEqual(splitQuery("tag:garden"), { tags: ["garden"], words: "" });
    const mixed = splitQuery("  beans TAG:garden/beds #veg  soup ");
    assert.deepEqual([mixed.tags, mixed.words.split(/\s+/)], [["garden/beds", "veg"], ["beans", "soup"]]);
    assert.deepEqual(splitQuery("C# and x#y"), { tags: [], words: "C# and x#y" });
    assert.deepEqual(splitQuery(""), { tags: [], words: "" });
  });

  test("queryWords: letters, digits and _, twelve at most", () => {
    assert.deepEqual(queryWords('a" OR NEAR(b_c) é1'), ["a", "OR", "NEAR", "b_c", "é1"]);
    assert.equal(queryWords("a b c d e f g h i j k l m n").length, 12);
    assert.deepEqual(queryWords("  ***  "), []);
  });

  test("findWords: the first of the words, whole, the last one as a prefix", () => {
    const text = "Emerged first.\nThen a Merge of the branches, merged.";
    assert.deepEqual(findWords(text, ["merge", "bran"]), { from: text.indexOf("Merge"), to: text.indexOf("Merge") + 5 }, "not inside 'Emerged'; any case");
    assert.deepEqual(findWords(text, ["bran"]), { from: text.indexOf("branches"), to: text.indexOf("branches") + 8 }, "the last word takes the rest of the word it starts");
    assert.deepEqual(findWords(text, ["bran", "merge"]), { from: text.indexOf("Merge"), to: text.indexOf("Merge") + 5 }, "'bran' whole isn't there");
    assert.equal(findWords(text, ["zebra"]), null);
    assert.equal(findWords(text, []), null);
    assert.equal(wordsPattern([]), null);
  });
});
