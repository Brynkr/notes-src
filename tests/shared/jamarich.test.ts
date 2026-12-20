import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseRich, richEmpty, richText, safeUrl, type JamaRich, type JamaRichEl } from "../../shared/jamarich.ts";

const BASE = "https://acme.jamacloud.com";
/** Every element in a tree, flat. */
function els(nodes: JamaRich[]): JamaRichEl[] {
  return nodes.flatMap((n) => (typeof n === "string" ? [] : [n, ...els(n.c ?? [])]));
}
const tags = (nodes: JamaRich[]) => els(nodes).map((e) => e.t);

describe("Jama rich text", () => {
  test("paragraphs, emphasis and entities become a small tree", () => {
    assert.deepEqual(parseRich("<p>The light <b>shall</b> turn on within 100&nbsp;ms.</p><p>A &amp; B &lt; C</p>"), [
      { t: "p", c: ["The light ", { t: "b", c: ["shall"] }, " turn on within 100\u00a0ms."] },
      { t: "p", c: ["A & B < C"] },
    ]);
  });

  test("tags are mapped to the reader's few: strong, em, strike, headings, div, blockquote", () => {
    const tree = parseRich("<div><strong>a</strong><em>b</em><strike>c</strike><h3>d</h3><blockquote>e</blockquote><tt>f</tt></div>");
    assert.deepEqual(tags(tree), ["p", "b", "i", "s", "h", "quote", "code"]);
    assert.equal(els(tree).find((e) => e.t === "h")?.l, 3);
  });

  test("scripts, styles and anything else that isn't text are left out with their content", () => {
    const tree = parseRich('<p>a</p><script>alert("<p>x</p>")</script><style>p{color:red}</style><iframe src="https://x"></iframe><svg><text>s</text></svg><object>o</object><p>b</p>');
    assert.equal(richText(tree), "a\nb");
    assert.deepEqual(tags(tree), ["p", "p"]);
  });

  test("no attribute survives but a checked href, src, alt and spans", () => {
    const tree = parseRich('<p onclick="x()" style="color:red" class="c" id="i"><a href="https://example.com/a?b=1&amp;c=2" onmouseover="x()" target="_top">link</a></p>', BASE);
    assert.deepEqual(tree, [{ t: "p", c: [{ t: "a", href: "https://example.com/a?b=1&c=2", c: ["link"] }] }]);
  });

  test("script addresses are not links: javascript:, data:, vbscript:, however they're dressed up", () => {
    for (const href of ["javascript:alert(1)", " JaVaScRiPt:alert(1)", "java\nscript:alert(1)", "java&#x09;script:alert(1)", "&#106;avascript:alert(1)", "data:text/html,<b>x</b>", "vbscript:x", "file:///etc/passwd", "#top"]) {
      const tree = parseRich(`<p><a href="${href}">t</a></p>`, BASE);
      assert.deepEqual(tree, [{ t: "p", c: ["t"] }], href);
    }
    assert.equal(safeUrl("mailto:a@b.co", BASE), "mailto:a@b.co");
    assert.equal(safeUrl("//evil.example/x", BASE), "https://evil.example/x", "a web address is a web address: the page opens links in a new window");
  });

  test("relative links and pictures are read against the Jama site", () => {
    const tree = parseRich('<p><a href="/perspective.req#/items/5?projectId=2">item</a><img src="attachment/65/a.png" alt="A"></p>', `${BASE}/`);
    assert.equal(els(tree).find((e) => e.t === "a")?.href, `${BASE}/perspective.req#/items/5?projectId=2`);
    assert.deepEqual(els(tree).find((e) => e.t === "img"), { t: "img", src: `${BASE}/attachment/65/a.png`, alt: "A" });
    // Without a site to read them against, relative addresses are dropped.
    assert.deepEqual(parseRich('<a href="/x">t</a><img src="/y.png" alt="Y">'), ["t[Y]"]);
  });

  test("pictures: http(s) or a small data: picture; never a script, an SVG data address, or a huge one", () => {
    const png = "data:image/png;base64,iVBORw0KGgo=";
    assert.equal(els(parseRich(`<img src="${png}">`))[0].src, png);
    assert.deepEqual(parseRich('<img src="javascript:alert(1)" alt="x">'), ["[x]"]);
    assert.deepEqual(parseRich('<img src="data:image/svg+xml;base64,PHN2Zz4=">'), []);
    assert.deepEqual(parseRich('<img src="data:text/html;base64,PGI+">'), []);
    assert.deepEqual(parseRich(`<img src="data:image/png;base64,${"A".repeat(500_000)}">`), []);
  });

  test("tables keep their rows, header cells and spans; tbody and colgroup vanish", () => {
    const tree = parseRich('<table border="1"><colgroup><col></colgroup><thead><tr><th colspan="2">H</th></tr></thead><tbody>\n<tr><td rowspan="3">a</td><td>b</td></tr>\n</tbody></table>');
    assert.deepEqual(tree, [
      {
        t: "table",
        c: [
          { t: "tr", c: [{ t: "th", cs: 2, c: ["H"] }] },
          { t: "tr", c: [{ t: "td", rs: 3, c: ["a"] }, { t: "td", c: ["b"] }] },
        ],
      },
    ]);
  });

  test("forgiving, like a browser: unclosed paragraphs, list items and cells; stray closers; a bare <", () => {
    assert.deepEqual(parseRich("<p>one<p>two"), [{ t: "p", c: ["one"] }, { t: "p", c: ["two"] }]);
    assert.deepEqual(parseRich("<ul><li>a<li>b</ul>"), [{ t: "ul", c: [{ t: "li", c: ["a"] }, { t: "li", c: ["b"] }] }]);
    assert.deepEqual(parseRich("<table><tr><td>a<td>b<tr><td>c</table>"), [
      { t: "table", c: [{ t: "tr", c: [{ t: "td", c: ["a"] }, { t: "td", c: ["b"] }] }, { t: "tr", c: [{ t: "td", c: ["c"] }] }] },
    ]);
    assert.deepEqual(parseRich("a</b></div> b"), ["a b"]);
    assert.deepEqual(parseRich("if a < b and c > d"), ["if a < b and c > d"]);
    assert.deepEqual(parseRich("<b>bold <i>both</b> tail</i>"), [{ t: "b", c: ["bold ", { t: "i", c: ["both"] }] }, " tail"]);
    assert.deepEqual(parseRich("<p>cut <b>off"), [{ t: "p", c: ["cut ", { t: "b", c: ["off"] }] }]);
    assert.deepEqual(parseRich("<p>never ends <a href='x"), [{ t: "p", c: ["never ends "] }]);
    assert.deepEqual(parseRich(""), []);
  });

  test("a > inside a quoted attribute doesn't end the tag; an apostrophe in a tag isn't a quote", () => {
    assert.deepEqual(parseRich('<a href="https://e.com/?a>b" title="x > y">t</a>'), [{ t: "a", href: "https://e.com/?a%3Eb", c: ["t"] }]);
    assert.deepEqual(parseRich("<p don't>x</p><p>y</p>"), [{ t: "p", c: ["x"] }, { t: "p", c: ["y"] }]);
  });

  test("comments, doctypes and spacer paragraphs are dropped; white space is collapsed except in pre", () => {
    assert.deepEqual(parseRich("<!DOCTYPE html><!-- note --><p>a\n   b</p><p>&nbsp;</p><p><br></p><p></p>"), [{ t: "p", c: ["a b"] }]);
    assert.deepEqual(parseRich("<pre>a\n  b</pre>"), [{ t: "pre", c: ["a\n  b"] }]);
  });

  test("very deep or very long markup is cut off rather than followed", () => {
    const deep = parseRich("<div>".repeat(500) + "x" + "</div>".repeat(500));
    assert.equal(richText(deep), "x");
    const depth = (n: JamaRich[]): number => 1 + Math.max(0, ...n.map((c) => (typeof c === "string" ? 0 : depth(c.c ?? []))));
    assert.ok(depth(deep) <= 45, `depth ${depth(deep)}`);
    const long = parseRich("<p>x</p>".repeat(30_000));
    assert.ok(els(long).length <= 20_001);
    assert.match(richText(long).slice(-80), /too long to show in full/);
  });

  test("markup made to be slow isn't: each of these megabytes is read in well under a second", () => {
    // Each of these once took minutes (work growing with the square of the length); the server runs this parser.
    const hostile: [string, string][] = [
      ["a megabyte of <", "<".repeat(1_000_000)],
      ["unclosed tags, then closers that match nothing", "<b>".repeat(150_000) + "</i>".repeat(150_000)],
      ["style after style", "<style></style>".repeat(60_000)],
      ["nested svg", "<svg>".repeat(200_000) + "text"],
      ["text and spans", "x <span>".repeat(250_000)],
      ["a megabyte of spaces in pre", "<pre>" + " ".repeat(1_000_000) + "x</pre>"],
      ["spaces and line breaks in a cell", "<table><tr><td>" + " \n".repeat(500_000) + "x</td></tr></table>"],
      ["list in list", "<ul><li>".repeat(150_000)],
    ];
    for (const [name, html] of hostile) {
      const t0 = performance.now();
      const tree = parseRich(html, BASE);
      richText(tree, 300);
      richText(tree);
      richEmpty(tree);
      const ms = performance.now() - t0;
      assert.ok(ms < 3000, `${name}: ${ms.toFixed(0)} ms`);
    }
    assert.equal(richText(parseRich("<svg>".repeat(5) + "hidden" + "</svg>".repeat(5) + "shown")), "shown", "what's left out is left out to its own end");
    assert.equal(richText(parseRich("<script>if (a < b) alert('</p>')</script>after")), "after");
  });

  test("nothing is lost after a style or an unclosed tag; odd tag names are just tags that aren't kept", () => {
    // "İ" is the one letter whose lower case is longer: where a style ends used to be found in a lower-cased copy.
    assert.equal(richText(parseRich("<p>\u0130stanbul</p><STYLE>p{margin:0}</Style><p>kept</p>")), "\u0130stanbul\nkept");
    // Left open, something that's left out whole would take the rest of the field with it: then only the tag goes.
    assert.equal(richText(parseRich("<p>before</p><video controls><p>after</p>")), "before\nafter");
    assert.equal(richText(parseRich("<p>a</p><select><option>hidden</option></select><p>b</p><object><p>c</p>")), "a\nb\nc");
    assert.equal(richText(parseRich("<p>a</p><script>never closed <p>b</p>")), "a", "but what's in a script is never shown");
    const odd = parseRich("<constructor>x</constructor><valueOf>y</valueOf><hasOwnProperty>z</hasOwnProperty><toString><b>w</b></toString>");
    assert.deepEqual(odd, ["xyz", { t: "b", c: ["w"] }]);
    assert.equal(els(odd).every((e) => typeof e.t === "string"), true);
    assert.equal(els(parseRich('<img src="DATA:image/PNG;base64,iVBORw0K Ggo=">'))[0].src, "data:image/png;base64,iVBORw0KGgo=", "written out afresh, in lower case");
  });

  test("like a browser, /> only means something on tags that never have content", () => {
    assert.deepEqual(parseRich("<p/>text</p><br/>more"), [{ t: "p", c: ["text"] }, { t: "br" }, "more"]);
    assert.deepEqual(parseRich("<a href=https://e.com/x/>link</a>"), [{ t: "a", href: "https://e.com/x/", c: ["link"] }]);
    assert.deepEqual(parseRich("<svg/>shown"), ["shown"]);
  });

  test("richText: a line per block, cells apart by tabs, shortened on request; richEmpty", () => {
    const tree = parseRich("<h2>Title</h2><p>one<br>two</p><ul><li>a</li><li>b</li></ul><table><tr><td>x</td><td>y</td></tr></table>");
    assert.equal(richText(tree), "Title\none\ntwo\na\nb\nx\ty");
    assert.equal(richText(parseRich("<p>" + "word ".repeat(100) + "</p>"), 20), "word word word word…");
    assert.equal(richEmpty(parseRich("<p> &nbsp; </p><div><br></div>")), true);
    assert.equal(richEmpty(parseRich('<p><img src="https://e.com/a.png"></p>')), false);
    assert.equal(richEmpty(parseRich("<p>x</p>")), false);
  });
});
