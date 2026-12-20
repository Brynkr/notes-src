import assert from "node:assert/strict";
import { test } from "node:test";
import { canonical, confluenceLinkOf, markdownToStorage, MAX_XML_DEPTH, pageToNote, parseXml, setConfluenceLink, splitNote, storageToMarkdown } from "../../shared/confluence.ts";

const roundTrip = (md: string) => storageToMarkdown(markdownToStorage(md));

test("confluence: Markdown survives a trip through storage format", () => {
  const md = [
    "Intro with **bold**, *italic*, ~~gone~~, `code` and a [link](https://example.com/a).",
    "",
    "## Section",
    "",
    "- one",
    "- two",
    "  - nested",
    "- three",
    "",
    "1. first",
    "2. second",
    "",
    "- [ ] todo",
    "- [x] done",
    "",
    "> quoted text",
    "",
    "> [!warning] Careful",
    "> body of the panel",
    "",
    "```ts",
    "const x = a < b && c;",
    "```",
    "",
    "| Name | Value |",
    "| --- | --- |",
    "| a \\| b | 2 |",
    "",
    "---",
    "",
    "See [[Other page]] and [[Other page#Part|shown]].",
    "",
    "Line one\\",
    "line two",
    "",
  ].join("\n");
  assert.equal(roundTrip(md), md);
  // And again: stable.
  assert.equal(roundTrip(roundTrip(md)), md);
});

test("confluence: what Markdown can't show is kept verbatim", () => {
  const storage =
    '<p>Hi <ac:link><ri:user ri:account-id="abc" /></ac:link>, status <ac:structured-macro ac:name="status"><ac:parameter ac:name="title">DONE</ac:parameter></ac:structured-macro> and <span style="color: red;">red</span>.</p>' +
    '<ac:structured-macro ac:name="toc" ac:schema-version="1" />' +
    '<table><tbody><tr><td rowspan="2"><p>x</p></td></tr></tbody></table>';
  const md = storageToMarkdown(storage);
  assert.match(md, /```confluence\n<ac:structured-macro ac:name="toc"/);
  assert.match(md, /<span style="color: red;">red<\/span>/);
  const back = markdownToStorage(md);
  assert.ok(back.includes('<ac:link><ri:user ri:account-id="abc" /></ac:link>'));
  assert.ok(back.includes('<ac:structured-macro ac:name="toc" ac:schema-version="1" />'));
  assert.ok(back.includes('<td rowspan="2">'));
  assert.ok(back.includes('<ac:parameter ac:name="title">DONE</ac:parameter>'));
  assert.equal(storageToMarkdown(back), md);
});

test("confluence: Cloud's storage (layouts, <p> in list items, ids on tables and tasks) reads cleanly", () => {
  const storage =
    '<ac:layout><ac:layout-section ac:type="single"><ac:layout-cell>' +
    "<h2>Plan</h2><ul><li><p>Alpha</p><ul><li><p>beta</p></li></ul></li></ul>" +
    '<table data-layout="default" ac:local-id="t1"><colgroup><col style="width: 340px;" /></colgroup><tbody><tr><th><p><strong>H</strong></p></th></tr><tr><td><p>v&nbsp;1 &amp; 2</p></td></tr></tbody></table>' +
    '<ac:task-list ac:task-list-id="x"><ac:task><ac:task-id>7</ac:task-id><ac:task-uuid>u</ac:task-uuid><ac:task-status>complete</ac:task-status><ac:task-body><span class="placeholder-inline-tasks">Ship it</span></ac:task-body></ac:task></ac:task-list>' +
    '<ac:structured-macro ac:name="code" ac:schema-version="1" ac:macro-id="m"><ac:parameter ac:name="language">python</ac:parameter><ac:parameter ac:name="breakoutMode">wide</ac:parameter><ac:plain-text-body><![CDATA[print("]]]]><![CDATA[>")]]></ac:plain-text-body></ac:structured-macro>' +
    "</ac:layout-cell></ac:layout-section></ac:layout>";
  const md = storageToMarkdown(storage);
  assert.equal(
    md,
    [
      "## Plan",
      "",
      "- Alpha",
      "  - beta",
      "",
      "| **H** |",
      "| --- |",
      "| v 1 & 2 |",
      "",
      '- [x] <span class="placeholder-inline-tasks">Ship it</span>',
      "",
      "```python",
      'print("]]>")',
      "```",
      "",
    ].join("\n"),
  );
  assert.ok(markdownToStorage(md).includes('<![CDATA[print("]]]]><![CDATA[>")]]>'));
});

test("confluence: plain text isn't mistaken for Markdown either way", () => {
  const storage = "<p># not a heading, 1. not a list, a*b*c, snake_case_name, [x] and &lt;tag&gt;</p>";
  const md = storageToMarkdown(storage);
  assert.equal(markdownToStorage(md), "<p># not a heading, 1. not a list, a*b*c, snake_case_name, [x] and &lt;tag&gt;</p>");
});

test("confluence: the parser copes with broken markup", () => {
  assert.doesNotThrow(() => parseXml("<p>open <b>never closed</p></i> <x"));
  assert.equal(storageToMarkdown("<p>a <b>b</p><p>c</p>"), "a **b**\n\nc\n");
});

test("confluence: notes, front matter and canonical form", () => {
  const note = "---\ntags: [x]\nconfluence: https://acme.atlassian.net/wiki/spaces/ENG/pages/123/Plan\n---\n# Plan\n\nBody *here*\n";
  assert.equal(confluenceLinkOf(note), "https://acme.atlassian.net/wiki/spaces/ENG/pages/123/Plan");
  const s = splitNote(note);
  assert.equal(s.title, "Plan");
  assert.equal(s.body, "Body *here*\n");
  assert.equal(pageToNote(s.frontMatter, "Plan", "<p>Body <em>here</em></p>"), note);
  assert.equal(canonical("Plan", "Body _here_"), canonical("Plan", "Body *here*\n\n"));
  assert.notEqual(canonical("Plan", "Body"), canonical("Plan 2", "Body"));
  const unlinked = setConfluenceLink(note, null);
  assert.equal(confluenceLinkOf(unlinked), null);
  assert.match(unlinked, /^---\ntags: \[x\]\n---\n# Plan/);
  assert.equal(setConfluenceLink("# A\n", "https://x/pages/1"), "---\nconfluence: https://x/pages/1\n---\n# A\n");
  assert.equal(setConfluenceLink(setConfluenceLink("# A\n", "https://x/pages/1"), null), "# A\n");
});

test("confluence storage: crafted or very deep pages convert quickly and never throw", () => {
  const quick = (label: string, fn: () => unknown, ms = 500) => {
    const t = performance.now();
    fn();
    const took = performance.now() - t;
    assert.ok(took < ms, `${label}: ${took.toFixed(0)} ms`);
  };
  // 195 KB of unclosed tags then stray end tags took 26 s (each end tag searched every open one).
  quick("unclosed and stray", () => storageToMarkdown("<span>".repeat(20000) + "</b>".repeat(20000)));
  // Thousands deep: past MAX_XML_DEPTH the tags are left out and their text kept (it overflowed the stack).
  quick("deep divs", () => assert.match(storageToMarkdown("<div>".repeat(5000) + "deep text" + "</div>".repeat(5000)), /deep text/));
  quick("deep lists", () => assert.match(storageToMarkdown("<ul><li>".repeat(25000) + "x" + "</li></ul>".repeat(25000)), /x/));
  const depth = (nodes: ReturnType<typeof parseXml>): number => Math.max(0, ...nodes.map((n) => (n.kind === "el" ? 1 + depth(n.children) : 0)));
  assert.equal(depth(parseXml("<div>".repeat(1000))), MAX_XML_DEPTH);
  // Ordinary pages are unchanged.
  assert.equal(storageToMarkdown("<p>Hello <strong>world</strong></p><ul><li>a</li><li>b<ul><li>c</li></ul></li></ul>"), "Hello **world**\n\n- a\n- b\n  - c\n");
  assert.equal(storageToMarkdown("<p>a</b>b</p>"), "ab\n", "a stray end tag is ignored");
});
