import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { plainMarkdown, quoteMarkdown, richMarkdown } from "../../shared/jamamd.ts";
import { parseRich } from "../../shared/jamarich.ts";

const md = (html: string) => richMarkdown(parseRich(html, "https://acme.jamacloud.com"));

describe("Jama rich text as Markdown (Insert as quote)", () => {
  test("paragraphs, emphasis, code and links", () => {
    assert.equal(md("<p>The light <b>shall</b> turn on within <i>100&nbsp;ms</i>.</p><p>See <a href='https://example.com/a(b)'>the standard</a> and <code>x = 1</code>.</p>"), "The light **shall** turn on within *100 ms*.\n\nSee [the standard](https://example.com/a%28b%29) and `x = 1`.");
    assert.equal(md("<p><b> spaced </b>words and <s>gone</s></p>"), "**spaced** words and ~~gone~~");
    assert.equal(md("loose words <b>without</b> a paragraph"), "loose words **without** a paragraph");
    assert.equal(md(""), "");
    assert.equal(md("<p>&nbsp;</p>"), "");
  });

  test("Markdown's own marks in the text are just characters; nothing becomes a wiki link, a tag or a heading", () => {
    assert.equal(md("<p>a*b_c [[link]] #tag `tick` 2 < 3 | pipe ~x~ \\</p>"), "a\\*b\\_c \\[\\[link\\]\\] \\#tag \\`tick\\` 2 \\< 3 \\| pipe \\~x\\~ \\\\");
    assert.equal(plainMarkdown("  Lamp [A] *on*\n within 1 s "), "Lamp \\[A\\] \\*on\\* within 1 s");
  });

  test("line breaks, headings, rules and code blocks", () => {
    assert.equal(md("<p>one<br>two</p>"), "one  \ntwo");
    assert.equal(md("<h2>Scope</h2><p>text</p><hr><pre>a\n  b</pre>"), "**Scope**\n\ntext\n\n---\n\n```\na\n  b\n```");
  });

  test("lists, numbered and nested", () => {
    assert.equal(md("<ul><li>one</li><li>two <b>bold</b></li></ul>"), "- one\n- two **bold**");
    assert.equal(md("<ol><li>first</li><li>second<ul><li>inner</li></ul></li></ol>"), "1. first\n2. second\n\n   - inner");
  });

  test("tables: a header row when the first row is headings, an empty one when it isn't; spans, breaks and pipes kept in line", () => {
    assert.equal(md("<table><tr><th>Case</th><th>Limit</th></tr><tr><td>Cold</td><td>120&nbsp;ms</td></tr></table>"), "| Case | Limit |\n| --- | --- |\n| Cold | 120 ms |");
    assert.equal(md("<table><tr><td>a</td><td>b</td></tr></table>"), "|   |   |\n| --- | --- |\n| a | b |");
    assert.equal(md("<table><tr><th colspan='2'>Both</th></tr><tr><td><p>one</p><p>two|three</p></td><td>x<br>y</td></tr><tr><td>short</td></tr></table>"), "| Both |   |\n| --- | --- |\n| one two\\|three | x y |\n| short |   |");
  });

  test("a picture is said, not shown (it lives in Jama); a quote within the text is a quote", () => {
    assert.equal(md('<p>See <img src="/attachment/1/a.png" alt="Timing diagram"> and <img src="/attachment/2/b.png"></p>'), "See \\[picture: Timing diagram\\] and \\[picture\\]");
    assert.equal(md("<blockquote><p>said</p><p>twice</p></blockquote>"), "> said\n>\n> twice");
  });

  test("quoteMarkdown: a heading line, then the text, every line behind a mark", () => {
    assert.equal(quoteMarkdown("**PROJ-REQ-123 Brake light**", "The light **shall** turn on.\n\n- one\n- two"), "> **PROJ-REQ-123 Brake light**\n>\n> The light **shall** turn on.\n>\n> - one\n> - two");
    assert.equal(quoteMarkdown("**PROJ-FLD-1 Lighting**", ""), "> **PROJ-FLD-1 Lighting**");
  });
});
