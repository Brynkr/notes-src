import assert from "node:assert/strict";
import { test } from "node:test";
import { extractTitle } from "../../shared/markdown.ts";
import { copyOf } from "../../shared/notecopy.ts";

test("copyOf: the title line says it's a copy, the rest is as it was", () => {
  assert.deepEqual(copyOf("# Plan\n\n- [ ] a\n# Plan\n", "Home/x.md"), { title: "Plan (copy)", text: "# Plan (copy)\n\n- [ ] a\n# Plan\n" });
  assert.equal(copyOf("---\r\ntags: [a]\r\n---\r\n# Plan\r\ntext\r\n", "x.md").text, "---\r\ntags: [a]\r\n---\r\n# Plan (copy)\r\ntext\r\n");
  assert.equal(copyOf("```\n# not a title\n```\n# Real\n", "x.md").text, "```\n# not a title\n```\n# Real (copy)\n");
});

test("copyOf: a note without a title line gets one", () => {
  const { title, text } = copyOf("milk, eggs\n", "x.md");
  assert.deepEqual([title, text], ["milk, eggs (copy)", "# milk, eggs (copy)\n\nmilk, eggs\n"]);
  assert.equal(extractTitle(text, "x.md"), title);
});

test("copyOf: the copy isn't linked to the note's Confluence page", () => {
  const linked = "---\ntags: [a]\nconfluence: https://example.test/wiki/pages/1\n---\n# Plan\n";
  assert.equal(copyOf(linked, "x.md").text, "---\ntags: [a]\n---\n# Plan (copy)\n");
  assert.equal(copyOf("---\nconfluence: \"https://example.test/1\"\n---\n# Plan\n", "x.md").text, "# Plan (copy)\n", "no empty front matter left");
});
