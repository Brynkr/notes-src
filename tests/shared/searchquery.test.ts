import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { findWords, queryWords, splitQuery, searchTitles, splitSnippet, wordsPattern } from "../../shared/searchquery.ts";
import { MARK_END, MARK_START } from "../../shared/types.ts";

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

  test("searchTitles: offline, by the words in the title and the tags", () => {
    const notes = [
      { title: "Garden plans", tags: ["home/garden"] },
      { title: "Café list", tags: [] },
      { title: "Plans for the garden shed", tags: ["shed"] },
    ];
    const found = (q: string, limit?: number) => searchTitles(q, notes, limit).map((n) => n.title);
    assert.deepEqual(found("PLAN gard"), ["Garden plans", "Plans for the garden shed"]);
    assert.deepEqual(found("cafe"), ["Café list"], "accents don't matter, as in the index");
    assert.deepEqual(found("tag:home"), ["Garden plans"], "a tag under it counts");
    assert.deepEqual(found("plans tag:shed"), ["Plans for the garden shed"]);
    assert.deepEqual([found("  "), found("zebra"), found("plans", 1)], [[], [], ["Garden plans"]]);
  });

  test("splitSnippet: the title a snippet starts with is taken off, and given back when a match is in it", () => {
    const m = (s: string) => s.replace(/<([^>]*)>/g, `${MARK_START}$1${MARK_END}`);
    assert.deepEqual(splitSnippet(m("Welcome This note <came> from"), "Welcome"), { title: null, rest: m("This note <came> from") });
    assert.deepEqual(splitSnippet(m("Shopping <list> eggs, <list>s"), "Shopping list"), { title: m("Shopping <list>"), rest: m("eggs, <list>s") });
    assert.deepEqual(splitSnippet(m("<Plan>"), "Plan"), { title: m("<Plan>"), rest: "" });
    for (const [snippet, title] of [["Planning the week", "Plan"], [m("<Planning> the week"), "Plan"], ["…later in the note", "Plan"], ["Pla", "Plan"], ["anything", ""]]) {
      assert.deepEqual(splitSnippet(snippet, title), { title: null, rest: snippet }, title);
    }
  });
});
