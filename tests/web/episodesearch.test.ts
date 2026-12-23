import assert from "node:assert/strict";
import { test } from "node:test";
import { foldTitle, matchEpisodes } from "../../web/ui/episodesearch.ts";

const eps = ["#12: The kererū", "COVID-19, a year on", "Don’t panic", "Kererū, again"].map((title) => ({ title }));
const found = (q: string) => matchEpisodes(eps, q).map((e) => e.title);

test("episode titles: any case, accents, apostrophes and punctuation", () => {
  assert.equal(foldTitle("  Don’t – PANIC! "), "dont panic");
  assert.deepEqual(found("kereru"), ["#12: The kererū", "Kererū, again"], "in the order given");
  assert.deepEqual(found("covid 19"), ["COVID-19, a year on"]);
  assert.deepEqual(found("covid-19"), ["COVID-19, a year on"]);
  assert.deepEqual(found("don't"), ["Don’t panic"]);
  assert.deepEqual(found("#12"), ["#12: The kererū"]);
});

test("episode titles: every word, in any order; nothing typed is everything", () => {
  assert.deepEqual(found("again kere"), ["Kererū, again"]);
  assert.deepEqual(found("kereru panic"), []);
  assert.equal(found("").length, 4);
  assert.equal(found("  - ").length, 4);
});
