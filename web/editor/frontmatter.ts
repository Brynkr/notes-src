// YAML front matter at the very top of a note (`---` / `key: value` lines /
// `---`), recognised by the Markdown parser so it is drawn as quiet metadata
// (cm.ts styles the tags below) instead of a setext heading. The rule for
// what counts is the server's: `splitFrontMatter` in shared/markdown.ts.
// Only offset 0 is looked at, so a `---` rule or a setext heading further
// down is untouched, and typing elsewhere never reaches this code.

import type { Input } from "@lezer/common";
import { styleTags, Tag } from "@lezer/highlight";
import type { BlockContext, Element, Line, MarkdownConfig } from "@lezer/markdown";
import { splitFrontMatter } from "../../shared/markdown.ts";

/** Highlight tags: the whole block, its `---` lines, and the keys. */
export const frontMatterTags = { block: Tag.define(), mark: Tag.define(), key: Tag.define() };

/** How far into a note to look for the closing `---`: longer front matter is drawn as Markdown. */
const LOOK = 16384;

/**
 * Where front matter at the start of `text` ends: the end of its closing
 * `---` (or `...`) line, line break excluded; -1 when there is none.
 */
export function frontMatterEnd(text: string): number {
  const { yaml, body } = splitFrontMatter(text);
  if (yaml === null) return -1;
  let end = text.length - body.length;
  if (text.charCodeAt(end - 1) === 10) end--;
  if (text.charCodeAt(end - 1) === 13) end--;
  return end;
}

/** A key at the start of a YAML line (`key:`, `- key:`), with what comes before it. */
const KEY = /^(\s*(?:-\s+)?)([^\s:#'"][^:]*?)\s*:(?=\s|$)/;

function parse(cx: BlockContext, line: Line): boolean {
  if (cx.lineStart !== 0) return false;
  const c = line.text.charCodeAt(0);
  if (c !== 45 /* - */ && c !== 0xfeff) return false;
  // The parser's input isn't in its typings; without it, nothing is claimed.
  const input = (cx as unknown as { input?: Input }).input;
  if (!input) return false;
  let head = input.read(0, Math.min(input.length, LOOK));
  if (input.length > LOOK) head = head.slice(0, head.lastIndexOf("\n") + 1);
  const end = frontMatterEnd(head);
  if (end < 0) return false;
  const kids: Element[] = [];
  for (;;) {
    const from = cx.lineStart;
    const to = from + line.text.length;
    if (from === 0 || to >= end) {
      const skip = from === 0 && c === 0xfeff ? 1 : 0;
      kids.push(cx.elt("FrontMatterMark", from + skip, to));
    } else {
      const m = KEY.exec(line.text);
      if (m) kids.push(cx.elt("FrontMatterKey", from + m[1].length, from + m[1].length + m[2].length));
    }
    if (to >= end || !cx.nextLine()) break;
  }
  cx.nextLine();
  cx.addElement(cx.elt("FrontMatter", 0, end, kids));
  return true;
}

/** The Markdown parser extension (cm.ts adds it to every note's language). */
export const frontMatter: MarkdownConfig = {
  defineNodes: [{ name: "FrontMatter", block: true }, "FrontMatterMark", "FrontMatterKey"],
  parseBlock: [{ name: "FrontMatter", parse, before: "HorizontalRule" }],
  props: [
    styleTags({
      "FrontMatter/...": frontMatterTags.block,
      FrontMatterMark: frontMatterTags.mark,
      FrontMatterKey: frontMatterTags.key,
    }),
  ],
};
