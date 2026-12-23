import assert from "node:assert/strict";
import { test } from "node:test";
import { linkFor } from "../../web/editor/pastelink.ts";
import { taskEdits } from "../../web/editor/tasks.ts";

const press = (lines: string[]) => {
  const edits = taskEdits(lines);
  return lines.map((l, i) => (edits[i] ? l.slice(0, edits[i].at) + edits[i].insert + l.slice(edits[i].at + edits[i].del) : l));
};

test("task key: a line becomes a task, is ticked, is unticked", () => {
  for (const [a, b] of [
    ["milk", "- [ ] milk"],
    ["", "- [ ] "],
    ["- milk", "- [ ] milk"],
    ["  * milk", "  * [ ] milk"],
    ["3. milk", "3. [ ] milk"],
    ["> milk", "> - [ ] milk"],
    ["- [ ] milk", "- [x] milk"],
    ["- [x] milk", "- [ ] milk"],
    ["- [X] milk", "- [ ] milk"],
    ["1) [ ]", "1) [x]"],
    ["- [link](a)", "- [ ] [link](a)"],
    ["# Title", "# Title"],
  ]) assert.deepEqual(press([a]), [b], a);
});

test("task key: several lines go together, blank lines and headings left alone", () => {
  const plain = ["# Shop", "- milk", "", "- [x] eggs", "bread"];
  const tasks = ["# Shop", "- [ ] milk", "", "- [x] eggs", "- [ ] bread"];
  const ticked = ["# Shop", "- [x] milk", "", "- [x] eggs", "- [x] bread"];
  assert.deepEqual(press(plain), tasks);
  assert.deepEqual(press(tasks), ticked);
  assert.deepEqual(press(ticked), ["# Shop", "- [ ] milk", "", "- [ ] eggs", "- [ ] bread"]);
});

test("a web address pasted over words links them; anything else is an ordinary paste", () => {
  const url = "https://example.test/a?b=c";
  assert.equal(linkFor("the words", url), `[the words](${url})`);
  assert.equal(linkFor("words ", ` ${url}\n`), `[words](${url}) `, "a double-click's space stays outside");
  assert.equal(linkFor("film", "https://example.test/Film_(1982)"), "[film](<https://example.test/Film_(1982)>)");
  for (const [words, pasted] of [["words", "not an address"], ["words", `${url} and more`], ["", url], ["  ", url], ["two\nlines", url], ["a [link]", url], ["https://old.example.test", url], ["words", "javascript:alert(1)"]]) {
    assert.equal(linkFor(words, pasted), null, `${words} / ${pasted}`);
  }
});
