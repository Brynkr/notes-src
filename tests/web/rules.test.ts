import assert from "node:assert/strict";
import { test } from "node:test";
import { UNDERSCORE_RULE } from "../../web/editor/rules.ts";

test("a line of three or more underscores is a rule; other lines aren't", () => {
  for (const s of ["___", "_____", "_ _ _", "   ___", "___  ", "__ _"]) assert.ok(UNDERSCORE_RULE.test(s), s);
  for (const s of ["__", "    ___", "___a", "a___", "---", "***", "_a_b_", "__init__"]) assert.ok(!UNDERSCORE_RULE.test(s), s);
});
