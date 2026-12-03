import assert from "node:assert/strict";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { globToRegExp, indentFor, parseEditorConfig } from "../../server/editorconfig.ts";
import { tempDir } from "../helpers.ts";

describe(".editorconfig", () => {
  test("globs", () => {
    const m = (glob: string, p: string) => globToRegExp(glob).test(p);
    assert.ok(m("*", "a.py"));
    assert.ok(m("*", "src/deep/a.py")); // no slash: the name, in any folder
    assert.ok(m("*.{js,ts}", "web/main.ts"));
    assert.ok(!m("*.{js,ts}", "web/main.py"));
    assert.ok(m("Makefile", "sub/Makefile"));
    assert.ok(m("/src/*.c", "src/a.c"));
    assert.ok(!m("/src/*.c", "src/x/a.c"));
    assert.ok(m("src/**.c", "src/x/y/a.c"));
    assert.ok(m("lib/**/*.go", "lib/a.go"));
    assert.ok(m("file{1..3}.txt", "file2.txt"));
    assert.ok(!m("file{1..3}.txt", "file4.txt"));
    assert.ok(m("[abc].md", "b.md"));
    assert.ok(!m("[!abc].md", "b.md"));
    assert.ok(m("a?c", "abc"));
    assert.ok(!m("a?c", "a/c"));
  });

  test("parsing: root, sections, comments, case", () => {
    const p = parseEditorConfig("root = true\n# comment\n[*]\nIndent_Style = Space\nindent_size = 2 ; trailing\n\n[*.py]\nindent_size=4\n");
    assert.equal(p.root, true);
    assert.equal(p.sections.length, 2);
    assert.deepEqual(p.sections[0].props, { indent_style: "space", indent_size: "2" });
    assert.deepEqual(p.sections[1].props, { indent_size: "4" });
  });

  test("nearest file wins, later sections win, root = true stops the climb", async () => {
    const dir = await tempDir("editorconfig-");
    mkdirSync(path.join(dir, "proj", "src", "go"), { recursive: true });
    mkdirSync(path.join(dir, "proj", "vendor"), { recursive: true });
    writeFileSync(path.join(dir, ".editorconfig"), "[*]\nindent_style = tab\n");
    writeFileSync(path.join(dir, "proj", ".editorconfig"), "root = true\n[*]\nindent_style = space\nindent_size = 2\n[*.py]\nindent_size = 4\n[Makefile]\nindent_style = tab\n");
    writeFileSync(path.join(dir, "proj", "src", "go", ".editorconfig"), "[*.go]\nindent_style = tab\ntab_width = 8\n");

    assert.deepEqual(await indentFor(dir, "proj/a.ts"), { style: "space", size: 2, tabWidth: 2 });
    assert.deepEqual(await indentFor(dir, "proj/src/b.py"), { style: "space", size: 4, tabWidth: 4 });
    assert.deepEqual(await indentFor(dir, "proj/Makefile"), { style: "tab", size: 2, tabWidth: 2 });
    // indent_size = 2 still applies from proj/.editorconfig (it only matters for spaces).
    assert.deepEqual(await indentFor(dir, "proj/src/go/main.go"), { style: "tab", size: 2, tabWidth: 8 });
    // Outside proj (no root = true below): only the top file.
    assert.deepEqual(await indentFor(dir, "other.c"), { style: "tab", size: 4, tabWidth: 4 });

    // Edited: read again.
    const f = path.join(dir, "proj", ".editorconfig");
    writeFileSync(f, "root = true\n[*]\nindent_size = 3\n");
    const later = new Date(Date.now() + 5000);
    utimesSync(f, later, later);
    assert.deepEqual(await indentFor(dir, "proj/a.ts"), { style: "space", size: 3, tabWidth: 3 });
  });

  test("no .editorconfig, or none that sets indentation: nothing", async () => {
    const dir = await tempDir("editorconfig-none-");
    assert.equal(await indentFor(dir, "a.py"), undefined);
    writeFileSync(path.join(dir, ".editorconfig"), "[*]\ncharset = utf-8\n");
    assert.equal(await indentFor(dir, "a.py"), undefined);
  });
});
