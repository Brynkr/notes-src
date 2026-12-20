import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { EditorState, Text } from "@codemirror/state";
import {
  applyTextEdits,
  blocksText,
  completionType,
  contentChanges,
  convertSnippet,
  headerOrSource,
  languageOf,
  markupBlocks,
  normUri,
  offsetToPos,
  pathToUri,
  posToOffset,
  rangeToOffsets,
  rootOfPath,
  uriToPath,
} from "../../web/pro/lsp/convert.ts";
import type { ContentChange } from "../../web/pro/lsp/protocol.ts";

const doc = (s: string) => Text.of(s.split("\n"));

/** What a server does with incremental changes: each one applied to the result of the one before. */
function serverApply(text: string, changes: ContentChange[]): string {
  let out = text;
  for (const c of changes) out = c.range ? applyTextEdits(out, [{ range: c.range, newText: c.text }]) : c.text;
  return out;
}

describe("language client: conversions", () => {
  test("languageOf: C and C++ share a server, Python has its own, the rest have none", () => {
    assert.deepEqual(languageOf("src/main.c"), { kind: "cpp", languageId: "c" });
    assert.deepEqual(languageOf("@ab12/inc/Driver.HPP"), { kind: "cpp", languageId: "cpp" });
    assert.deepEqual(languageOf("sketch.ino"), { kind: "cpp", languageId: "cpp" });
    assert.deepEqual(languageOf("tools/flash.py"), { kind: "python", languageId: "python" });
    for (const p of ["notes.md", "Makefile", "a/b/.gitignore", "main.rs", "py"]) assert.equal(languageOf(p), null, p);
  });

  test("positions: there and back, clamped to the line and the document", () => {
    const d = doc("ab\n\npīwakawaka = 1");
    assert.equal(posToOffset(d, { line: 0, character: 1 }), 1);
    assert.equal(posToOffset(d, { line: 2, character: 3 }), 7);
    assert.equal(posToOffset(d, { line: 0, character: 99 }), 2, "past the line's end: its end");
    assert.equal(posToOffset(d, { line: 99, character: 0 }), d.length, "past the last line: the end");
    assert.equal(posToOffset(d, { line: -1, character: 5 }), 0);
    assert.deepEqual(offsetToPos(d, 7), { line: 2, character: 3 });
    assert.deepEqual(offsetToPos(d, 3), { line: 1, character: 0 });
    assert.deepEqual(rangeToOffsets(d, { start: { line: 2, character: 0 }, end: { line: 2, character: 10 } }), { from: 4, to: 14 });
  });

  test("contentChanges: a server replaying them gets the same text, for one edit or many at once", () => {
    const cases: { text: string; changes: { from: number; to?: number; insert?: string }[] }[] = [
      { text: "x = 1\ny = 2\n", changes: [{ from: 4, to: 5, insert: "10" }] },
      { text: "x = 1\ny = 2\n", changes: [{ from: 0, insert: "import os\n" }] },
      { text: "a\nb\nc\n", changes: [{ from: 1, to: 4 }] }, // deletes across lines
      // Three cursors typing at once (ranges are given in the text as it was).
      { text: "foo()\nfoo()\nfoo()\n", changes: [{ from: 3, insert: "_bar" }, { from: 9, insert: "_bar" }, { from: 15, insert: "_bar" }] },
      { text: "one two three", changes: [{ from: 0, to: 3, insert: "1" }, { from: 4, to: 7, insert: "" }, { from: 8, to: 13, insert: "three\n3" }] },
      { text: "", changes: [{ from: 0, insert: "first\nlines\n" }] },
    ];
    for (const c of cases) {
      const state = EditorState.create({ doc: c.text });
      const tr = state.update({ changes: c.changes });
      const sent = contentChanges(state.doc, tr.changes);
      assert.equal(serverApply(c.text, sent), tr.state.doc.toString(), JSON.stringify(c));
    }
  });

  test("applyTextEdits: any order in, edits at one place keep their order, \\r\\n lines", () => {
    const text = "def old(a):\n    return old(a) + 1\n";
    const r = (l: number, a: number, b: number) => ({ start: { line: l, character: a }, end: { line: l, character: b } });
    assert.equal(applyTextEdits(text, [{ range: r(0, 4, 7), newText: "renamed" }, { range: r(1, 11, 14), newText: "renamed" }]), "def renamed(a):\n    return renamed(a) + 1\n");
    assert.equal(applyTextEdits(text, [{ range: r(1, 11, 14), newText: "x" }, { range: r(0, 4, 7), newText: "x" }]), "def x(a):\n    return x(a) + 1\n");
    assert.equal(applyTextEdits("b\n", [{ range: r(0, 0, 0), newText: "import a\n" }, { range: r(0, 0, 0), newText: "import z\n" }]), "import a\nimport z\nb\n");
    assert.equal(applyTextEdits("a = 1  \r\nb = 2\r\n", [{ range: r(0, 5, 99), newText: "" }]), "a = 1\r\nb = 2\r\n", "the \\r stays");
    assert.equal(applyTextEdits("x", [{ range: r(5, 0, 0), newText: "\n" }]), "x\n", "past the end: at the end");
  });

  test("file addresses: paths to addresses and back, whatever the server's spelling", () => {
    const roots = [
      { prefix: "", uri: "file:///home/me/notes" },
      { prefix: "@ab12cd34/", uri: "file:///home/me/fw" },
      { prefix: "@ffff0000/", uri: "file:///home/me/fw/vendor/lib" },
    ];
    assert.equal(pathToUri(roots[0], "Work/my file.py"), "file:///home/me/notes/Work/my%20file.py");
    assert.equal(pathToUri(roots[1], "@ab12cd34/src/main.c"), "file:///home/me/fw/src/main.c");
    assert.equal(uriToPath(roots, "file:///home/me/notes/Work/my%20file.py"), "Work/my file.py");
    assert.equal(uriToPath(roots, "file:///home/me/fw/src/main.c"), "@ab12cd34/src/main.c");
    assert.equal(uriToPath(roots, "file:///home/me/fw/vendor/lib/x.h"), "@ffff0000/x.h", "the innermost folder wins");
    assert.equal(uriToPath(roots, "file:///usr/include/stdio.h"), null);
    assert.equal(uriToPath(roots, "file:///home/me/notes-other/a.py"), null, "a folder whose name only starts the same");
    assert.equal(rootOfPath(roots, "@ab12cd34/src/main.c"), roots[1]);
    assert.equal(rootOfPath(roots, "Work/a.py"), roots[0]);
    assert.equal(rootOfPath(roots, "@nope/a.py"), null);
    // Windows: clangd and VS Code spell the drive differently.
    assert.equal(normUri("file:///C%3A/Users/me/a.c"), normUri("file:///c:/Users/me/a.c"));
    assert.equal(uriToPath([{ prefix: "", uri: "file:///C:/notes" }], "file:///c%3A/notes/a%2Bb.py"), "a+b.py");
  });

  test("convertSnippet: tab stops, defaults, choices, variables, escapes", () => {
    assert.equal(convertSnippet("printf(${1:format}, $2)$0"), "printf(${1:format}, ${2})${}");
    assert.equal(convertSnippet("alpha_function(${1:a}, ${2:b})$0"), "alpha_function(${1:a}, ${2:b})${}");
    assert.equal(convertSnippet("for ${1|i,j,k|} in ${2:range(${3:n})}:"), "for ${1:i} in ${2:range(n)}:");
    assert.equal(convertSnippet("${TM_FILENAME:untitled}.${1:ext} $TM_LINE_INDEX"), "untitled.${1:ext} ");
    assert.equal(convertSnippet("cost \\$5 \\} \\\\"), "cost $5 \\} \\");
    assert.equal(convertSnippet("struct ${1:name} {\n\t$0\n};"), "struct ${1:name} \\{\n\t${}\n\\};", "braces in the text are escaped for CodeMirror");
    assert.equal(convertSnippet("${1:std::map<${2:K}, ${3:V}>}"), "${1:std::map<K, V>}");
    assert.equal(convertSnippet("plain text"), "plain text");
    assert.equal(convertSnippet("$"), "$");
  });

  test("markupBlocks: Markdown, plain text and the older marked strings", () => {
    const md = markupBlocks({ kind: "markdown", value: "**parse**(text)\n\n```python\ndef parse(text: str) -> Node\n```\nReads `text` and returns a *tree*.\n\n---\n### Raises\n- ValueError\n- KeyError" });
    assert.deepEqual(md, [
      { kind: "text", inlines: [{ text: "parse", bold: true }, { text: "(text)" }] },
      { kind: "code", lang: "python", text: "def parse(text: str) -> Node" },
      { kind: "text", inlines: [{ text: "Reads " }, { text: "text", code: true }, { text: " and returns a " }, { text: "tree", italic: true }, { text: "." }] },
      { kind: "rule" },
      { kind: "text", inlines: [{ text: "Raises", bold: true }] },
      { kind: "text", inlines: [{ text: "• ValueError\n• KeyError" }] },
    ]);
    // Pyright escapes underscores; snake_case in plain Markdown is not emphasis.
    assert.equal(blocksText(markupBlocks({ kind: "markdown", value: "\\_\\_init\\_\\_ and my_var_name &lt;T&gt;&nbsp;[docs](https://x.example)" })), "__init__ and my_var_name <T> docs");
    assert.deepEqual(markupBlocks({ kind: "plaintext", value: "a *b*\n\nc" }), [{ kind: "text", inlines: [{ text: "a *b*" }] }, { kind: "text", inlines: [{ text: "c" }] }]);
    assert.deepEqual(markupBlocks([{ language: "c", value: "int main(void)" }, "Entry point."]), [{ kind: "code", lang: "c", text: "int main(void)" }, { kind: "text", inlines: [{ text: "Entry point." }] }]);
    assert.deepEqual(markupBlocks(null), []);
    assert.deepEqual(markupBlocks(""), []);
    assert.deepEqual(markupBlocks("```\nunclosed fence"), [{ kind: "code", lang: "", text: "unclosed fence" }]);
  });

  test("completionType names kinds as CodeMirror does", () => {
    assert.deepEqual([3, 2, 7, 22, 6, 14, 21, 9, 999, undefined].map(completionType), ["function", "method", "class", "class", "variable", "keyword", "constant", "namespace", "text", "text"]);
  });

  test("headerOrSource: beside the file first, else the nearest of that name, in the same folder tree", () => {
    const files = ["src/uart.c", "src/uart.h", "include/uart.h", "src/spi.cpp", "include/spi.hpp", "include/spi.h", "lib/x/gpio.c", "lib/y/gpio.h", "lib/x/inc/gpio.h", "@p1/a.c", "@p2/a.h", "README.md"];
    assert.equal(headerOrSource("src/uart.c", files), "src/uart.h");
    assert.equal(headerOrSource("include/uart.h", files), "src/uart.c");
    assert.equal(headerOrSource("src/spi.cpp", files), "include/spi.hpp", ".hpp before .h for a .cpp");
    assert.equal(headerOrSource("lib/x/gpio.c", files), "lib/x/inc/gpio.h", "the one sharing more of the path");
    assert.equal(headerOrSource("@p1/a.c", files), null, "never into another outside folder");
    assert.equal(headerOrSource("README.md", files), null);
    assert.equal(headerOrSource("src/missing.c", files), null);
  });
});
