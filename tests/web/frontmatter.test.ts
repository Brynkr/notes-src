import assert from "node:assert/strict";
import { test } from "node:test";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { frontMatter, frontMatterEnd } from "../../web/editor/frontmatter.ts";

/** The top-level blocks of `doc` as "Name text" lines, and every node name in the tree. */
function blocks(doc: string): { top: string[]; names: Set<string>; keys: string[] } {
  const state = EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage, extensions: [{ remove: ["IndentedCode"] }, frontMatter] })] });
  const tree = ensureSyntaxTree(state, doc.length, 5000);
  assert.ok(tree);
  const top: string[] = [];
  const names = new Set<string>();
  const keys: string[] = [];
  const c = tree.cursor();
  if (c.firstChild()) do top.push(`${c.name} ${doc.slice(c.from, c.to)}`); while (c.nextSibling());
  tree.iterate({
    enter: (n) => {
      names.add(n.name);
      if (n.name === "FrontMatterKey") keys.push(doc.slice(n.from, n.to));
    },
  });
  return { top, names, keys };
}

const fm = "---\nconfluence: https://example.atlassian.net/wiki/x\nproject-log: true\ntags: [a]\n---";

test("front matter at the top is one FrontMatter block, not a heading", () => {
  const doc = `${fm}\n# Title\n\nText.\n`;
  const { top, names, keys } = blocks(doc);
  assert.equal(top[0], `FrontMatter ${fm}`);
  assert.equal(top[1], "ATXHeading1 # Title");
  assert.ok(!names.has("SetextHeading2") && !names.has("HorizontalRule") && !names.has("URL"));
  assert.deepEqual(keys, ["confluence", "project-log", "tags"]);
});

test("a later --- is still a rule, and a setext heading elsewhere still works", () => {
  const doc = `${fm}\n\nAbove\n\n---\n\nHeading\n---\n`;
  const { top } = blocks(doc);
  assert.deepEqual(top.slice(1), ["Paragraph Above", "HorizontalRule ---", "SetextHeading2 Heading\n---"]);
});

test("without front matter, --- at the top is Markdown as before", () => {
  assert.deepEqual(blocks("---\n\nText\n").top, ["HorizontalRule ---", "Paragraph Text"]);
  assert.deepEqual(blocks("a: b\n---\n").top, ["SetextHeading2 a: b\n---"]);
  // Not closed: not front matter.
  assert.equal(blocks("---\nkey: value\nmore\n").top[0], "HorizontalRule ---");
});

test("the closing line may be ... and the block can be the whole note", () => {
  assert.deepEqual(blocks("---\nmeeting: x\n...").top, ["FrontMatter ---\nmeeting: x\n..."]);
  assert.deepEqual(blocks("---\nmeeting: x\n---\n").top, ["FrontMatter ---\nmeeting: x\n---"]);
});

test("frontMatterEnd follows the server's rule", () => {
  assert.equal(frontMatterEnd(`${fm}\nbody`), fm.length);
  assert.equal(frontMatterEnd("---\r\na: 1\r\n---\r\nbody"), "---\r\na: 1\r\n---".length);
  assert.equal(frontMatterEnd("text\n---\na: 1\n---\n"), -1);
  assert.equal(frontMatterEnd("---\na: 1\n"), -1);
});
