import assert from "node:assert/strict";
import { test } from "node:test";
import { findDuplicates, keepScore } from "../../shared/musicdupes.ts";
import type { MusicTrackDto } from "../../shared/types.ts";

let n = 0;
function t(path: string, o: Partial<MusicTrackDto> = {}): MusicTrackDto {
  return { id: `t${n++}`, root: 0, path, title: "Hunter", artist: "Blu Mar Ten", album: "Famous Lost Words", albumArtist: "Blu Mar Ten", track: 2, disc: null, year: 2013, genre: "", duration: 300, cover: false, folder: path.split("/").slice(0, -1).join("/"), ...o };
}

test("a copied folder: the copy goes, the original stays", () => {
  const copy = t("Famous Lost Words - Copy/02. Hunter.flac");
  const orig = t("Famous Lost Words/02. Hunter.flac");
  const other = t("Famous Lost Words/03. Other.flac", { title: "Other", track: 3 });
  const g = findDuplicates([copy, orig, other]);
  assert.equal(g.length, 1);
  assert.equal(g[0].keep, orig);
  assert.deepEqual(g[0].extra, [copy]);
});

test("FLAC kept over MP3; case, accents and punctuation don't matter", () => {
  const mp3 = t("A/05-rabbit_island.mp3", { title: "Rabbit Island (prod. Pops & Lambo)" });
  const flac = t("B/05-rabbit_island.flac", { title: "rabbit island prod pops lambo", artist: "BLU MAR TÉN", albumArtist: "" });
  const g = findDuplicates([mp3, flac]);
  assert.equal(g.length, 1);
  assert.equal(g[0].keep, flac);
  assert.deepEqual(g[0].extra, [mp3]);
});

test("not duplicates: other track number, other album, other disc, clearly different lengths", () => {
  assert.deepEqual(
    findDuplicates([
      t("x/1.flac"),
      t("x/2.flac", { track: 3 }),
      t("y/1.flac", { album: "Black Water" }),
      t("z/1.flac", { disc: 2 }),
      t("w/1.flac", { duration: 420 }), // a live version
    ]),
    [],
  );
});

test("lengths within 2 seconds count; unknown lengths count; three copies make one group", () => {
  const a = t("a/1.flac", { duration: 300 });
  const b = t("b/1.flac", { duration: 301.5 });
  const c = t("c/1.flac", { duration: null });
  const g = findDuplicates([a, b, c]);
  assert.equal(g.length, 1);
  assert.equal(g[0].extra.length, 2);
});

test("keepScore: copy names, lossy files and later music folders score worse", () => {
  assert.ok(keepScore(t("Album - Copy/1.flac")) > keepScore(t("Album/1.flac")));
  assert.ok(keepScore(t("Copy of Album/1.flac")) > keepScore(t("Album/1.flac")));
  assert.ok(keepScore(t("Album/1 (1).flac")) > keepScore(t("Album/1.flac")));
  assert.ok(keepScore(t("Album/1.mp3")) > keepScore(t("Album/1.flac")));
  assert.ok(keepScore(t("Album/1.flac", { root: 1 })) > keepScore(t("Album/1.flac")));
  assert.equal(keepScore(t("Copycat/1.flac")) < 1000, true, "a name that merely starts with copy isn't a copy");
});
