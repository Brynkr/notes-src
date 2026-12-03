import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { patternsForPath, patternSymbols, treeSymbols } from "../../web/editor/symbols.ts";

async function symbolsOf(lang: { parser: { parse(s: string): import("@lezer/common").Tree } }, src: string) {
  const tree = lang.parser.parse(src);
  return treeSymbols(tree, (a, b) => src.slice(a, b)).map((s) => `${"  ".repeat(s.depth)}${s.kind} ${s.name}`);
}

describe("go to symbol: definitions from the syntax tree", () => {
  test("TypeScript", async () => {
    const { javascript } = await import("@codemirror/lang-javascript");
    const src = [
      "export function foo(a: number) { const inner = 1; return a }",
      "class Bar { baz() {} qux = 1 }",
      "interface Iface { a: string }",
      "type T = string;",
      "enum E { A }",
      "const arrow = () => 1;",
      "let y = 2;",
      "export const MAX_SIZE = 3;",
    ].join("\n");
    assert.deepEqual(await symbolsOf(javascript({ typescript: true }).language, src), [
      "function foo",
      "class Bar",
      "  method baz",
      "  property qux",
      "interface Iface",
      "type T",
      "enum E",
      "function arrow",
      "variable y",
      "constant MAX_SIZE",
    ]);
  });

  test("Python", async () => {
    const { python } = await import("@codemirror/lang-python");
    const src = "def foo(a):\n    x = 1\n\nclass Bar:\n    def baz(self):\n        pass\nX = 1\n";
    assert.deepEqual(await symbolsOf(python().language, src), ["function foo", "class Bar", "  method baz", "variable X"]);
  });

  test("Rust", async () => {
    const { rust } = await import("@codemirror/lang-rust");
    const src = "fn foo() {}\nstruct S { a: i32 }\nimpl S { fn bar(&self) {} }\nenum E { A }\ntrait T { fn t(&self); }\nmod m {}\nconst C: i32 = 1;\n";
    assert.deepEqual(await symbolsOf(rust().language, src), [
      "function foo",
      "class S",
      "class impl S",
      "  method bar",
      "enum E",
      "interface T",
      "  method t",
      "module m",
      "constant C",
    ]);
  });

  test("Go", async () => {
    const { go } = await import("@codemirror/lang-go");
    const src = "package main\nfunc foo() {}\nfunc (s *S) Bar() {}\ntype S struct { a int }\nconst C = 1\nvar v = 2\n";
    assert.deepEqual(await symbolsOf(go().language, src), ["function foo", "method Bar", "type S", "constant C", "variable v"]);
  });

  test("Java", async () => {
    const { java } = await import("@codemirror/lang-java");
    const src = "class A { int f; void m() {} A() {} }\ninterface I { void x(); }\nenum E { X }\n";
    assert.deepEqual(await symbolsOf(java().language, src), ["class A", "  method m", "  method A", "interface I", "  method x", "enum E"]);
  });

  test("C++", async () => {
    const { cpp } = await import("@codemirror/lang-cpp");
    const src = "int foo(int a) { return a; }\nstruct S { int a; };\nstruct S *make();\nclass C { public: void n() {} };\nvoid C::q() {}\nnamespace ns { int z() { return 0; } }\n";
    assert.deepEqual(await symbolsOf(cpp().language, src), ["function foo", "class S", "class C", "  method n", "function C::q", "module ns", "  function z"]);
  });

  test("CSS", async () => {
    const { css } = await import("@codemirror/lang-css");
    const src = ".a, #b > c { color: red }\n@media (max-width: 600px) { .d { } }\n";
    assert.deepEqual(await symbolsOf(css().language, src), ["rule .a, #b > c", "rule @media (max-width: 600px)", "  rule .d"]);
  });
});

describe("go to symbol: line patterns", () => {
  const of = (path: string, src: string) => patternSymbols(src, patternsForPath(path)!).map((s) => `${s.kind} ${s.name}`);

  test("shell, PowerShell, Lua, TOML, YAML", () => {
    assert.deepEqual(of("a.sh", "#!/bin/sh\nfunction build {\n}\ntest() {\n  echo\n}\n"), ["function build", "function test"]);
    assert.deepEqual(of("a.ps1", "function Get-Thing {\n}\nclass Box {}\n"), ["function Get-Thing", "class Box"]);
    assert.deepEqual(of("a.lua", "local function f()\nend\nfunction M.g()\nend\n"), ["function f", "function M.g"]);
    assert.deepEqual(of("a.toml", "x = 1\n[server]\nport = 1\n[[bin]]\n"), ["module server", "module bin"]);
    assert.deepEqual(of("a.yml", "name: x\nservices:\n  web: {}\n# c: d\n"), ["key name", "key services"]);
  });

  test("positions point at the name", () => {
    const src = "x\nfunction hello {\n}\n";
    const [s] = patternSymbols(src, patternsForPath("a.ps1")!);
    assert.equal(src.slice(s.nameFrom, s.nameTo), "hello");
    assert.equal(s.from, 2);
  });
});

describe("go to symbol: build files", () => {
  test("Makefile targets and Dockerfile stages", () => {
    const of = (path: string, src: string) => patternSymbols(src, patternsForPath(path)!).map((s) => s.name);
    assert.deepEqual(of("Makefile", "CC := gcc\nall: build\nbuild: main.o\n\t$(CC) -o app main.o\n.PHONY: all\n%.o: %.c\n"), ["all", "build", ".PHONY", "%.o"]);
    assert.deepEqual(of("Dockerfile", "FROM node:22 AS deps\nRUN npm ci\nFROM deps AS build\n"), ["deps", "build"]);
  });
});
