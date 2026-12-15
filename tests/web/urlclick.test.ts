import assert from "node:assert/strict";
import { test } from "node:test";
import { urlAt } from "../../web/editor/urlclick.ts";

test("urlAt: Markdown links, <addresses> and bare addresses under the pointer", () => {
  const line = "See [the docs](https://example.com/a_b) or <https://x.org/y>, and https://en.wikipedia.org/wiki/Heat_(film). Also www.acme.com.";
  assert.equal(urlAt(line, 6), "https://example.com/a_b"); // on the link text
  assert.equal(urlAt(line, 30), "https://example.com/a_b"); // on the address
  assert.equal(urlAt(line, 46), "https://x.org/y");
  assert.equal(urlAt(line, line.indexOf("wikipedia")), "https://en.wikipedia.org/wiki/Heat_(film)");
  assert.equal(urlAt(line, line.indexOf("acme")), "https://www.acme.com");
  assert.equal(urlAt(line, 0), null);
  assert.equal(urlAt("[x](javascript:alert(1))", 2), null);
  assert.equal(urlAt("[x](notes/other.md)", 2), null);
});
