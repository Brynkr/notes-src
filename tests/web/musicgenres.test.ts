import assert from "node:assert/strict";
import { test } from "node:test";
import type { MusicTrackDto } from "../../shared/types.ts";
import {
  addGenreChanges,
  allGenres,
  autoGenres,
  filterGenres,
  genreFilter,
  genreIndex,
  genreTracks,
  isOwnGenre,
  isVarious,
  newArtistName,
  NO_GENRE,
  outOfGenre,
  removeGenreChanges,
  renameArtistChanges,
  renameGenreChanges,
  sharedGenres,
  spellGenre,
  suggestGenres,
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
  assert.equal(el.name, "Electronic", "a broad genre has its own spelling");
  assert.equal(genreIndex({ A: ["night music"], B: ["Night Music"] }, tracks).get("night music")!.name, "night music", "others the first one given");
  assert.deepEqual(el.artists, ["Bjork", "Radiohead"]);
  assert.equal(el.songs, 4, "Radiohead's two, Bjork's own and the compilation song she sings");
  assert.equal(idx.get("rock")!.songs, 2);
  assert.equal(genreIndex({}, tracks).size, 0);
});

test("automatic genres: broad ones from the songs' tags, the most common first, without one-offs; a compilation's go to its singers", () => {
  const rap = ["Rap/Hip Hop", "Rap", "Hip-Hop/Rap", "Alternative Rap", "Hip Hop Rap", "Rap, Hip-Hop"].map((genre) => song("Nas", { genre }));
  const lib = [
    ...rap,
    song("Nas", { genre: "Blues" }),
    song("Eno", { genre: "Ambient" }),
    song("Eno", { genre: "Ambient / Electronic" }),
    song("Etta", { genre: "Soul", albumArtist: "Various Artists" }),
    song("Quiet"),
    song("Odd", { genre: "Unknown" }),
  ];
  const auto = autoGenres(lib);
  assert.deepEqual({ ...auto }, { Nas: ["Hip-Hop"], Eno: ["Ambient", "Electronic"], Etta: ["R&B"] });
  // What the owner gave is all an artist has; none given is none.
  const all = allGenres({ Eno: ["Ambient"], Etta: [], Quiet: ["Night music", "Rap"] }, auto);
  assert.deepEqual({ ...all }, { Nas: ["Hip-Hop"], Eno: ["Ambient"], Etta: [], Quiet: ["Night music", "Rap"] });

  // The filter: broad genres and the owner's own; "Rap" is inside Hip-Hop.
  const idx = genreIndex(all, lib);
  assert.deepEqual(filterGenres(idx).map((g) => `${g.name} ${g.songs}`), ["Ambient 2", "Hip-Hop 8", "Night music 1"]);
  assert.deepEqual(idx.get("rap")!.artists, ["Quiet"], "still a playlist of its own");
  const hip = genreFilter("hip-hop", idx, all);
  assert.deepEqual([...new Set(lib.filter(hip.song).map((t) => t.artist))], ["Nas", "Quiet"]);
  assert.equal(hip.artist("Eno"), false);
  const none = genreFilter(NO_GENRE, idx, all);
  assert.deepEqual(lib.filter(none.song).map((t) => t.artist), ["Etta", "Odd"]);
});

test("a genre filter counts the same songs it lets through, singers on others' albums too, but lists only its artists", () => {
  const lib = [song("X", { genre: "Rap" }), song("Y", { genre: "Jazz" }), song("Y", { albumArtist: "X" }), song("Y", { albumArtist: "Various Artists" })];
  const all = allGenres({}, autoGenres(lib));
  const idx = genreIndex(all, lib);
  const jazz = genreFilter("jazz", idx, all);
  assert.equal(lib.filter(jazz.song).length, 3);
  assert.equal(idx.get("jazz")!.songs, 3);
  assert.deepEqual(["X", "Y", "Various Artists"].filter(jazz.artist), ["Y", "Various Artists"]);
  for (const v of ["Various", "various artist", "VA", "V.A.", "Verschiedene Interpreten", "Artistes divers"]) assert.equal(isVarious(v), true, v);
  for (const a of ["Varius", "Diversion", "Vada"]) assert.equal(isVarious(a), false, a);
});

test("changing broad genres: out of one is out of its narrower ones; only the owner's own can be renamed or deleted", () => {
  assert.deepEqual(outOfGenre(["Rap", "Hip-Hop", "Jazz"], "hip-hop"), ["Jazz"]);
  assert.deepEqual(outOfGenre(["Rap", "Hip-Hop"], "rap"), ["Hip-Hop"]);
  const given = { A: ["Hip-Hop", "Night music"], B: ["Rap", "Night music"] };
  const idx = genreIndex(allGenres(given, { C: ["Jazz"] }), tracks);
  assert.equal(isOwnGenre(idx.get("night music")!, given), true);
  assert.equal(isOwnGenre(idx.get("hip-hop")!, given), false, "B is in it by Rap");
  assert.equal(isOwnGenre(idx.get("jazz")!, given), false, "from tags");
  assert.equal(spellGenre(idx, "hip hop"), "Hip-Hop");
  assert.deepEqual(suggestGenres(["Alternative Rap", "Rap", "Jazz", "Seggae"], ["Jazz"]), ["Hip-Hop", "Seggae"]);
});

test("several artists at once: the genres they share, and giving one to those without it", () => {
  const all: Record<string, string[]> = { A: ["Hip-Hop", "Jazz"], B: ["hip hop"], C: [] };
  const of = (a: string) => all[a];
  assert.deepEqual(sharedGenres(["A", "B", "C"], of), [{ name: "Hip-Hop", artists: 2 }, { name: "Jazz", artists: 1 }]);
  assert.deepEqual(addGenreChanges(["A", "B", "C"], of, "Jazz"), { B: ["hip hop", "Jazz"], C: ["Jazz"] });
  assert.deepEqual(addGenreChanges(["A", "B"], of, "Hip-Hop"), {}, "they have it already");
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
  assert.deepEqual(removeGenreChanges(artists, "electronic"), { Radiohead: ["Rock"], Bjork: null }, "left with none: back to the songs' tags");
  assert.deepEqual(renameGenreChanges(artists, "electronic", "Electronica"), { Radiohead: ["Rock", "Electronica"], Bjork: ["Electronica"] });
  // Renamed into a genre an artist already has: one of it.
  assert.deepEqual(renameGenreChanges(artists, "electronic", "Rock"), { Radiohead: ["Rock"], Bjork: ["Rock"] });
  assert.deepEqual(renameArtistChanges(artists, "Bjork", "Björk"), { Bjork: null, Björk: ["Electronic"] });
  assert.deepEqual(renameArtistChanges({ ...artists, Björk: ["Pop"] }, "Bjork", "Björk"), { Bjork: null, Björk: ["Pop", "Electronic"] });
  assert.deepEqual(renameArtistChanges({ Bjork: ["Art pop"] }, "Bjork", "Björk", { Björk: ["Ambient"] }), { Bjork: null, Björk: ["Ambient", "Art pop"] }, "the new name keeps the ones its own songs' tags say");
  assert.deepEqual(renameArtistChanges({ Bjork: [] }, "Bjork", "Björk", { Björk: ["Ambient"] }), { Bjork: null }, "none doesn't wipe them");
  assert.deepEqual(renameArtistChanges({ Bjork: [] }, "Bjork", "Björk"), { Bjork: null, Björk: [] }, "none stays none");
  assert.deepEqual(renameArtistChanges({ Bjork: [], Björk: ["Pop"] }, "Bjork", "Björk"), { Bjork: null });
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
