import assert from "node:assert/strict";
import { test } from "node:test";
import { findHighlights, type HighlightMarkers } from "../../web/editor/highlights.ts";
import { HIGHLIGHT_MARKERS } from "../../web/appearance/prefs.ts";

const ALL: HighlightMarkers = Object.fromEntries(Object.values(HIGHLIGHT_MARKERS).map((c) => [c, "red" as const]));
/** The highlighted stretches of a line, as text. */
const found = (text: string, markers = ALL, skip?: (at: number) => boolean) => findHighlights(text, markers, skip).map((s) => text.slice(s.from, s.to));

test("each marker highlights the text it surrounds", () => {
  for (const c of ["!!", "??", "@@", "$$", ".."]) {
    assert.deepEqual(found(`${c}text${c}`), [`${c}text${c}`]);
    assert.deepEqual(found(`Before ${c}some words${c}, after (${c}x${c}).`), [`${c}some words${c}`, `${c}x${c}`]);
  }
  assert.deepEqual(found("$$a$$ then !!b!! and ??c??"), ["$$a$$", "!!b!!", "??c??"]);
  assert.deepEqual(found("**!!bold!!** _??slanted??_"), ["!!bold!!", "??slanted??"], "inside other Markdown");
  assert.deepEqual(found("!!**bold**!! ??`code`??"), ["!!**bold**!!", "??`code`??"], "around other Markdown");
});

test("the last two of a longer closing run close it", () => {
  assert.deepEqual(found("!!Stop!!! now"), ["!!Stop!!!"]);
  assert.deepEqual(found("??Is it??? !!yes!!"), ["??Is it???", "!!yes!!"]);
});

test("ordinary writing is left alone", () => {
  for (const s of [
    "What?? Really?? Yes!! Wow!!", "Wait.. what.. no", "one... two... three", "...and so on...", "!!! Warning !!!", "!!!loud!!!",
    "a ?? b ?? c", "?? spaced ??", "!! spaced !!", "1..10 and 2..20", "../notes and ../other", "../a/..", "cd ..\\x ..\\y", "from ..a import b, ..c",
    "(..) and (..)", "kill $$; echo $$", "me@@here and you@@there", "!!!!", "????", "$$$$", "!!a", "a!!", "!!", "", "one ! two !",
    "\\!!not this!!", "!!nor this\\!!",
  ]) assert.deepEqual(found(s), [], s);
});

test("one highlight at a time: another marker inside it is part of its text", () => {
  assert.deepEqual(found("!!red ??and blue?? text!!"), ["!!red ??and blue?? text!!"]);
  assert.deepEqual(found("!!never closed ??but this is??"), ["??but this is??"]);
});

test("markers that are off, and places that can't hold one, are skipped", () => {
  assert.deepEqual(found("!!a!! ??b??", { "?": "blue" }), ["??b??"]);
  assert.deepEqual(found("!!a!! ??b??", {}), []);
  const line = "`!!a!!` !!b `c!!` d!!";
  const inCode = (at: number) => at < 7 || (at >= 12 && at < 17);
  assert.deepEqual(found(line, ALL, inCode), ["!!b `c!!` d!!"]);
});

test("a very long line with markers that never close stays quick", () => {
  const start = performance.now();
  assert.deepEqual(found("!!a ??b $$c ".repeat(50_000)), []);
  assert.ok(performance.now() - start < 1000);
});
