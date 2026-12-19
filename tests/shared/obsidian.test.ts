import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { findMentions, linkFirstMention, renameLinks } from "../../shared/links.ts";
import { codeSpans, countWords, fillTemplate, findHeading, findTag, hasTag, INLINE_TAG, inlineTags, isBulletLine, noteHeadings, noteTags, sectionText, spanChecker } from "../../shared/markdown.ts";

describe("Obsidian extras: tags", () => {
  test("inline #tags: not headings, numbers, code or URLs", () => {
    const text = "# Title\n\n#todo and (#idea) and #2024 and #v2 and #a/b/ here\n`#notatag` x#nope http://x.io/#frag\n```\n#incode\n```\n#Todo again";
    assert.deepEqual(inlineTags(text), ["todo", "idea", "v2", "a/b"]);
  });

  test("front matter tags come first, without repeats or #", () => {
    assert.deepEqual(noteTags("---\ntags: [Work, \"#todo\"]\n---\n# T\n#todo #extra"), ["Work", "todo", "extra"]);
    assert.deepEqual(noteTags("plain"), []);
  });

  test("hasTag matches nested tags under a parent", () => {
    assert.ok(hasTag(["project/notes"], "project"));
    assert.ok(hasTag(["Project"], "#project"));
    assert.ok(!hasTag(["projects"], "project"));
    assert.ok(!hasTag(["x"], ""));
  });

  test("findTag: where a tag is first written, for opening a note at it", () => {
    const at = (text: string, tag: string) => {
      const hit = findTag(text, tag);
      return hit && text.slice(hit.from, hit.to);
    };
    const text = "# Title\n\nx#todo `#todo` \n```\n#todo\n```\nthen (#Todo) and #todo again";
    assert.deepEqual(findTag(text, "todo"), { from: text.indexOf("#Todo"), to: text.indexOf("#Todo") + 5 }, "the first one outside code, any case, with its #");
    assert.equal(at(text, "#TODO"), "#Todo");
    assert.equal(at("a #project/alpha/ b #project", "project"), "#project/alpha", "a nested tag counts, as in the search");
    assert.equal(at("a #projects b", "project"), null);
    assert.equal(at("# Heading\n#1 #2024", "2024"), null, "numbers aren't tags");
    assert.equal(at("no tags", "x"), null);
    assert.equal(at("#x", ""), null);

    // Front matter: the entry itself, in each way `tags:` is written; it comes before any inline tag.
    const flow = "---\ntitle: work\ntags: [homework, \"#Work\", play]\n---\n# T\n#work here";
    assert.deepEqual(findTag(flow, "work"), { from: flow.indexOf("Work\""), to: flow.indexOf("Work\"") + 4 });
    assert.equal(at("---\ntags: garden/beds, work\n---\nbody", "garden"), "garden/beds");
    const block = "﻿---\r\ntags:\r\n  - one\r\n  - 'two'\r\n---\r\nbody #two";
    assert.deepEqual(findTag(block, "two"), { from: block.indexOf("two"), to: block.indexOf("two") + 3 });
    // Not in the front matter's tags: the inline one, at its place in the whole text.
    assert.deepEqual(findTag(flow, "t"), null);
    const inline = "---\ntags: [a]\n---\ntext #b";
    assert.deepEqual(findTag(inline, "b"), { from: inline.indexOf("#b"), to: inline.length });
  });

  test("inline tags and code spans are found as the regular expressions they replaced found them", () => {
    // The scanners in shared/markdown.ts go from marker to marker with indexOf (far faster on a long note).
    // These are what they were: the same answers are owed on any text.
    const oldCodeSpans = (text: string): [number, number][] => {
      if (!text.includes("`") && !text.includes("~~~")) return [];
      const fences: [number, number][] = [];
      const fence = /^[ \t]{0,3}(```|~~~)[^\n]*\n[\s\S]*?(?:^[ \t]{0,3}\1[^\n]*$|(?![\s\S]))/gm;
      for (let m = fence.exec(text); m; m = fence.exec(text)) fences.push([m.index, m.index + m[0].length]);
      const ranges: [number, number][] = [];
      let f = 0;
      const inline = /`[^`\n]+`/g;
      for (let m = inline.exec(text); m; m = inline.exec(text)) {
        while (f < fences.length && fences[f][1] <= m.index) ranges.push(fences[f++]);
        if (f < fences.length && fences[f][0] <= m.index) continue;
        ranges.push([m.index, m.index + m[0].length]);
      }
      while (f < fences.length) ranges.push(fences[f++]);
      return ranges.sort((x, y) => x[0] - y[0]);
    };
    const oldInlineTags = (body: string): string[] => {
      const skip = spanChecker(oldCodeSpans(body));
      const out = new Map<string, string>();
      INLINE_TAG.lastIndex = 0;
      for (let m = INLINE_TAG.exec(body); m; m = INLINE_TAG.exec(body)) {
        if (skip(m.index)) continue;
        const tag = m[1].replace(/[/-]+$/, "");
        if (tag && !out.has(tag.toLowerCase())) out.set(tag.toLowerCase(), tag);
      }
      return [...out.values()];
    };
    const bits = ["`", "``", "```", "````", "~~~", "~~", "~", "\n", "\n", "\n", "\r\n", "\r", " ", " ", "  ", "   ", "    ", "\t", "a", "b1", "#", "#tag", "#a/b", "#1", "#x-", "(", "é", " ", "　", "x#y", "[[l]]", "js", "-", "/", "_", "#/", "😀", "#日本"];
    let seed = 20261220;
    const random = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n);
    for (let i = 0; i < 20000; i++) {
      let text = "";
      for (let k = random(24); k >= 0; k--) text += bits[random(bits.length)];
      assert.deepEqual(codeSpans(text), oldCodeSpans(text), JSON.stringify(text));
      assert.deepEqual(inlineTags(text), oldInlineTags(text), JSON.stringify(text));
    }
    const note = "# T\n\n```js\nconst a = `#x`;\n```\nline `code #no` and #yes\n~~~\n#no\n~~~\n   ```\n#no\n   ```` end\n#also\n```\n#unclosed";
    assert.deepEqual(codeSpans(note), oldCodeSpans(note));
    assert.deepEqual(inlineTags(note), ["yes", "also"]);
  });
});

describe("Obsidian extras: headings", () => {
  const text = "---\ntitle: x\n---\n# Top\nintro\n## Seeds\nbeans\n### Deep\nmore\n```\n# not one\n```\n## Next\nend";

  test("lists headings with their lines, skipping fences and front matter", () => {
    assert.deepEqual(
      noteHeadings(text).map((h) => [h.level, h.text, h.line]),
      [
        [1, "Top", 4],
        [2, "Seeds", 6],
        [3, "Deep", 8],
        [2, "Next", 13],
      ],
    );
  });

  test("finds a heading loosely and gives its section", () => {
    const h = findHeading(text, "  seeds ");
    assert.equal(h?.line, 6);
    assert.equal(sectionText(text, h!), "beans\n### Deep\nmore\n```\n# not one\n```");
    assert.equal(findHeading(text, "missing"), null);
  });
});

describe("Obsidian extras: templates and word count", () => {
  const d = new Date(2026, 11, 6, 9, 5);

  test("fills {{title}}, {{date}}, {{time}} and formats", () => {
    assert.equal(fillTemplate("# {{title}}\n{{date}} {{time}} {{date:DD/MM/YYYY HH:mm}}", "Plan", d), "# Plan\n2026-12-06 09:05 06/12/2026 09:05");
  });

  test("the template's own title becomes the new note's", () => {
    assert.equal(fillTemplate("# Meeting\r\nDate: {{date}}\r\n## Actions\r\n", "Team sync", d), "# Team sync\nDate: 2026-12-06\n## Actions\n");
    assert.equal(fillTemplate("# Notes: {{ title }}\n", "Mon", d), "# Notes: Mon\n");
  });

  test("adds a title when the template has none, after front matter", () => {
    assert.equal(fillTemplate("- [ ] one\n", "Mon", d), "# Mon\n\n- [ ] one\n");
    assert.equal(fillTemplate("---\ntags: [daily]\n---\n\nBody", "Mon", d), "---\ntags: [daily]\n---\n# Mon\n\nBody");
  });

  test("counts words", () => {
    assert.equal(countWords("Don't stop — e-mail 3 friends! ## héllo"), 6);
    assert.equal(countWords("  "), 0);
  });
});

describe("Obsidian extras: renaming links and mentions", () => {
  test("renames links to a title, keeping headings and aliases", () => {
    const out = renameLinks("[[Garden Plan]], [[garden plan#Seeds|seeds]], [[Other]], `[[Garden plan]]`", "Garden plan", "Veg plan");
    assert.equal(out.count, 2);
    assert.equal(out.text, "[[Veg plan]], [[Veg plan#Seeds|seeds]], [[Other]], `[[Garden plan]]`");
    assert.equal(renameLinks("[[a]]", "b", "c").count, 0);
    assert.equal(renameLinks("[[a]]", "a", "x]]|y").text, "[[x y]]", "no brackets or bars in the new target");
  });

  test("finds unlinked mentions: whole words, any case, not in links, code, headings or URLs", () => {
    const text = "---\nt: Garden plan\n---\n## Garden plan\nThe garden  plan, [[Garden plan]], `garden plan`, gardenplan, [x](http://garden.plan) Garden plans.\nGARDEN PLAN!";
    const hits = findMentions(text, "Garden plan").map(([a, b]) => text.slice(a, b));
    assert.deepEqual(hits, ["garden  plan", "GARDEN PLAN"]);
    assert.deepEqual(findMentions("an ab", "ab"), [], "titles under 3 letters are ignored");
  });

  test("links the first mention, with an alias when written differently", () => {
    assert.equal(linkFirstMention("see garden plan", "Garden plan"), "see [[Garden plan|garden plan]]");
    assert.equal(linkFirstMention("see Garden plan", "Garden plan"), "see [[Garden plan]]");
    assert.equal(linkFirstMention("[[Garden plan]]", "Garden plan"), null);
  });
});

describe("bullet lines (Tab indents the whole bullet)", () => {
  test("-, ., *, + and numbers, then a space or the end of the line", () => {
    for (const line of ["- item", ". item", "* item", "+ item", "1. item", "12) item", "-", ".", "    - nested", "\t. tabbed", "- [ ] task"]) assert.equal(isBulletLine(line), true, line);
  });
  test("not rules, numbers, file names or plain text", () => {
    for (const line of ["", "---", "-5 degrees", ".gitignore", "...and so on", "text - dash", "1.5 litres", "# - heading", "| - | cell |"]) assert.equal(isBulletLine(line), false, line);
  });
});
