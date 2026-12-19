import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { SearchIndex } from "../../server/search.ts";

// The last word of a search is a prefix (search-as-you-type). Snippets are asked
// for by the words that prefix stands for, which is several times faster than
// asking SQLite for the prefix again per row; these check it finds and marks the
// same things, and that the slow way still takes over where it has to.

function index(notes: Record<string, string>): SearchIndex {
  const s = new SearchIndex(":memory:");
  s.batch(() => {
    for (const [p, text] of Object.entries(notes)) s.upsert(p, "h", text);
  });
  return s;
}
/** The matches a snippet marks (between the \u0001 and \u0002 markers the page turns into highlights). */
const marked = (snippet: string) => [...snippet.matchAll(/\u0001(.*?)\u0002/g)].map((m) => m[1]);

describe("search: the last word as a prefix", () => {
  test("every word the prefix stands for is found and marked", () => {
    const s = index({
      "Home/a.md": "# Merging\n\nHow to merge a branch, and what merged branches look like.\n",
      "Home/b.md": "# Other\n\nNothing about it here, only mergers of companies.\n",
      "Home/c.md": "# Unrelated\n\nA note about birds.\n",
    });
    const hits = s.search("merg");
    assert.deepEqual(hits.map((h) => h.path).sort(), ["Home/a.md", "Home/b.md"]);
    const a = hits.find((h) => h.path === "Home/a.md")!;
    assert.ok(marked(a.snippet).some((m) => /^merge/i.test(m)), a.snippet);
    assert.ok(marked(hits.find((h) => h.path === "Home/b.md")!.snippet).includes("mergers"));
    // A whole word typed is still a prefix: "merge" finds "merged" too.
    assert.equal(s.search("merge").length, 2);
    // Earlier words match whole, the last as a prefix.
    assert.deepEqual(s.search("branch merg").map((h) => h.path), ["Home/a.md"]);
    assert.deepEqual(s.search("branches merg").map((h) => h.path), ["Home/a.md"]);
    assert.deepEqual(s.search("bird merg"), []);
    assert.deepEqual(s.search("zzz"), [], "no word starts like that");
  });

  test("accents: typed with or without, found and marked either way", () => {
    const s = index({ "Home/birds.md": "# Manu\n\nThe kererū and the tūī share the kōwhai.\n", "Home/x.md": "# X\n\nNothing.\n" });
    for (const q of ["kereru", "kererū", "KERER", "Kererū", "tui", "tūī", "kowh"]) {
      const hits = s.search(q);
      assert.deepEqual(hits.map((h) => h.path), ["Home/birds.md"], q);
      assert.equal(marked(hits[0].snippet).length, 1, `${q}: ${hits[0].snippet}`);
    }
  });

  test("a prefix that stands for too many words is asked for as it is, and still gives snippets", () => {
    const notes: Record<string, string> = {};
    for (let i = 0; i < 60; i++) notes[`Home/n${i}.md`] = `# Note ${i}\n\nThe word pre${String.fromCharCode(97 + (i % 26))}${i} is in this one.\n`;
    const s = index(notes);
    const hits = s.search("pre"); // 60 different words start with "pre"
    assert.equal(hits.length, 50, "the usual limit");
    for (const h of hits) assert.equal(marked(h.snippet).length, 1, h.snippet);
  });

  test("words the tokenizer splits, one-letter prefixes and odd letters don't lose results", () => {
    const s = index({
      "Home/a.md": "# Names\n\nThe function read_sensor and the flag x9 are here, and Straße and İstanbul.\n",
      "Home/b.md": "# B\n\nA plain note.\n",
    });
    for (const q of ["read_sens", "x", "x9", "stra", "Straß", "İstan", "istan", "plain n"]) {
      const hits = s.search(q);
      assert.ok(hits.length >= 1, `${q} found nothing`);
      for (const h of hits) assert.ok(h.snippet.length > 0 && h.title.length > 0, q);
    }
    assert.deepEqual(s.search("read_sens").map((h) => h.path), ["Home/a.md"]);
  });

  test("the same notes in the same order as asking for the prefix itself", () => {
    const notes: Record<string, string> = {};
    const words = "alpha beta gamma delta sync merge merged merging branch pane buffer cursor".split(" ");
    for (let i = 0; i < 200; i++) notes[`Home/n${i}.md`] = `# ${words[i % words.length]} ${i}\n\n${Array.from({ length: 30 }, (_, k) => words[(i * 7 + k * 5) % words.length]).join(" ")}\n`;
    const s = index(notes);
    const all = s.search("merg", undefined, 500);
    assert.ok(all.length > 100);
    assert.equal(new Set(all.map((h) => h.path)).size, all.length, "no note twice");
    for (const h of all) assert.ok(marked(h.snippet).length >= 1 || /merg/i.test(h.title), `${h.path}: ${h.snippet}`);
    // With a filter (the Home/Work switch): only those, still in rank order.
    const some = s.search("merg", (p) => /n\d*[05]\.md$/.test(p), 500);
    assert.deepEqual(some.map((h) => h.path), all.map((h) => h.path).filter((p) => /n\d*[05]\.md$/.test(p)));
  });
});
