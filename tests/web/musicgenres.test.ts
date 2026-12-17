import assert from "node:assert/strict";
import { test } from "node:test";
import type { MusicTrackDto } from "../../shared/types.ts";
import {
  genreIndex,
  genreTracks,
  newArtistName,
  removeGenreChanges,
  renameArtistChanges,
  renameGenreChanges,
  spellGenre,
  tagGenres,
  tagIndex,
  withGenre,
  withoutGenre,
} from "../../web/ui/musicgenres.ts";

let n = 0;
function song(artist: string, o: Partial<MusicTrackDto> = {}): MusicTrackDto {
  n++;
  return { id: `t${n}`, root: 0, path: `${n}.mp3`, title: `Song ${n}`, artist, album: "Album", albumArtist: "", track: n, disc: null, year: null, genre: "", duration: 100, cover: false, folder: "", ...o };
}

const tracks = [
  song("Radiohead", { genre: "Alternative; Rock" }),
  song("Radiohead", { genre: "Rock" }),
  song("Bjork", { genre: "Pop, Electronic" }),
  // A compilation: listed under "Various", sung by Bjork.
  song("Bjork", { albumArtist: "Various", album: "Mix" }),
  song("Other", { albumArtist: "Various", album: "Mix" }),
  song("Lorde"),
];

test("genre index: each genre's artists in the order given and its song count; one genre whatever the case", () => {
  const idx = genreIndex({ Radiohead: ["Rock", "Electronic"], Bjork: ["electronic", "Pop"] }, tracks);
  assert.deepEqual([...idx.keys()].sort(), ["electronic", "pop", "rock"]);
  const el = idx.get("electronic")!;
  assert.equal(el.name, "electronic", "the first spelling (artists in sorted order: Bjork first)");
  assert.deepEqual(el.artists, ["Bjork", "Radiohead"]);
  assert.equal(el.songs, 4, "Radiohead's two, Bjork's own and the compilation song she sings");
  assert.equal(idx.get("rock")!.songs, 2);
  assert.equal(genreIndex({}, tracks).size, 0);
});

test("genre songs: listed under the artist or sung by them; none for no artists", () => {
  assert.deepEqual(genreTracks(["Bjork"], tracks).map((t) => t.id), [tracks[2].id, tracks[3].id]);
  assert.deepEqual(genreTracks(["Various"], tracks).length, 2);
  assert.deepEqual(genreTracks([], tracks), []);
});

test("genres in song tags: split on ; , | and NUL, one of each", () => {
  assert.deepEqual(tagGenres("Alternative; Rock"), ["Alternative", "Rock"]);
  assert.deepEqual(tagGenres("Pop,pop|Dance\u0000Electronic"), ["Pop", "Dance", "Electronic"]);
  assert.deepEqual(tagGenres(""), []);
  const t = tagIndex(tracks);
  assert.deepEqual(t.genresOf.get("Radiohead"), ["Alternative", "Rock"]);
  assert.deepEqual([...(t.artistsOf.get("rock") ?? [])], ["Radiohead"]);
  assert.equal(t.genresOf.has("Lorde"), false);
});

test("genre spelling and changes: add, take off, rename (merging), delete, follow a renamed artist", () => {
  const artists = { Radiohead: ["Rock", "Electronic"], Bjork: ["Electronic"], Lorde: ["Pop"] };
  const idx = genreIndex(artists, tracks);
  assert.equal(spellGenre(idx, "  rock "), "Rock", "an existing genre keeps its spelling");
  assert.equal(spellGenre(idx, "Jazz"), "Jazz");
  assert.equal(spellGenre(idx, "   "), "");
  assert.deepEqual(withGenre(["Rock"], "ROCK"), ["Rock"]);
  assert.deepEqual(withGenre(["Rock"], "Pop"), ["Rock", "Pop"]);
  assert.deepEqual(withoutGenre(["Rock", "Pop"], "rock"), ["Pop"]);
  assert.deepEqual(removeGenreChanges(artists, "electronic"), { Radiohead: ["Rock"], Bjork: [] });
  assert.deepEqual(renameGenreChanges(artists, "electronic", "Electronica"), { Radiohead: ["Rock", "Electronica"], Bjork: ["Electronica"] });
  // Renamed into a genre an artist already has: one of it.
  assert.deepEqual(renameGenreChanges(artists, "electronic", "Rock"), { Radiohead: ["Rock"], Bjork: ["Rock"] });
  assert.deepEqual(renameArtistChanges(artists, "Bjork", "Björk"), { Bjork: [], Björk: ["Electronic"] });
  assert.deepEqual(renameArtistChanges({ ...artists, Björk: ["Pop"] }, "Bjork", "Björk"), { Bjork: [], Björk: ["Pop", "Electronic"] });
  assert.deepEqual(renameArtistChanges(artists, "Nobody", "Someone"), {});
  assert.deepEqual(renameArtistChanges(artists, "Lorde", "Lorde"), {});
});

test("after Rename artist…: the new name comes from the field that held the old one, not the first song's album artist", () => {
  // X sings on a compilation (listed under Various) and has an album of their own.
  const before = [song("X", { albumArtist: "Various", album: "Comp" }), song("X", { albumArtist: "X", album: "Own" })];
  const after = [{ ...before[0], artist: "Y" }, { ...before[1], artist: "Y", albumArtist: "Y" }];
  assert.equal(newArtistName(before, after, "X"), "Y");
  assert.equal(newArtistName(before, [{ ...before[0], artist: "Y" }], "X"), "Y", "only the compilation song: its artist field");
  assert.equal(newArtistName(before, after, "Nobody"), null);
});
