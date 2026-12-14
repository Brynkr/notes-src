import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { findMentions, linkFirstMention, renameLinks } from "../../shared/links.ts";
import { countWords, fillTemplate, findHeading, hasTag, inlineTags, isBulletLine, noteHeadings, noteTags, sectionText } from "../../shared/markdown.ts";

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
