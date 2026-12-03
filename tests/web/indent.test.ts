import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Text } from "@codemirror/state";
import { detectIndent } from "../../web/editor/codeextras.ts";

const doc = (s: string) => Text.of(s.split("\n"));

describe("indent detection", () => {
  test("four spaces (with deeper jumps too)", () => {
    const src = "class A:\n    def f(self):\n        if x:\n            pass\n    def g(self):\n        return [\n                1]\n";
    assert.deepEqual(detectIndent(doc(src)), { style: "space", size: 4, tabWidth: 4 });
  });

  test("two spaces, ignoring block comment stars", () => {
    const src = "/**\n * doc\n */\nfunction f() {\n  if (a) {\n    b();\n  }\n  c();\n}\n";
    assert.deepEqual(detectIndent(doc(src)), { style: "space", size: 2, tabWidth: 2 });
  });

  test("tabs", () => {
    const src = "func main() {\n\tif x {\n\t\ty()\n\t}\n\tz()\n}\n";
    assert.deepEqual(detectIndent(doc(src)), { style: "tab", size: 4, tabWidth: 4 });
  });

  test("too little to go by", () => {
    assert.equal(detectIndent(doc("a = 1\nb = 2\n")), null);
    assert.equal(detectIndent(doc("")), null);
  });
});
