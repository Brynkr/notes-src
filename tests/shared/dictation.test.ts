import assert from "node:assert/strict";
import { test } from "node:test";
import { findPlace, placeAt, roughly } from "../../shared/dictation.ts";

const NOTE = "# Site visit\n\nThe pump was running when we arrived. Next we looked at the filter.\n\n## Later\n\nOrder parts.\n";
const AT = NOTE.indexOf(" Next we");

test("dictation: the place words go is found again after edits before and after it", () => {
  const place = placeAt(NOTE, AT);
  assert.equal(findPlace(NOTE, place), AT);
  const before = `Rain all morning.\n\n${NOTE}`;
  assert.equal(findPlace(before, place), before.indexOf(" Next we"));
  assert.equal(findPlace(`${NOTE}More at the end.\n`, place), AT);
});

test("dictation: the title edited, the words just before the place still find it", () => {
  const place = placeAt(NOTE, AT);
  const edited = NOTE.replace("# Site visit", "# Visit to the river site");
  assert.equal(findPlace(edited, place), edited.indexOf(" Next we"));
});

test("dictation: of several copies of the text, the nearest to where it was", () => {
  const line = "- the same line every time\n";
  const doc = line.repeat(40);
  const pos = line.length * 20;
  const moved = `x\n${doc}`;
  assert.equal(findPlace(moved, placeAt(doc, pos)), pos + 2);
});

test("dictation: a place that's gone is the end of the note; an empty note starts at its start", () => {
  assert.equal(findPlace("Something else entirely.\n", placeAt(NOTE, AT)), 25);
  assert.equal(findPlace("", placeAt(NOTE, AT)), 0);
  assert.equal(findPlace("", placeAt("", 0)), 0);
  assert.equal(findPlace("typed since", placeAt("", 0)), 0);
  // Too little left to go by: not a guess from a couple of letters.
  assert.equal(findPlace("arrived.", placeAt(NOTE, AT)), 8);
});

test("dictation: lengths of speech in words", () => {
  assert.deepEqual([0.2, 44, 75, 3540, 3600, 3900].map(roughly), ["1 s", "44 s", "1 min", "59 min", "1 h", "1 h 5 min"]);
});
