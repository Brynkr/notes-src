import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanGenre, cleanGenres, formatGenres, isMusicSyncPath, laterGenres, MAX_GENRES_PER_ARTIST, mergeGenres, parseGenres, type GenreMap } from "../../shared/musicgenres.ts";

test("music genres file: one line, the same text for the same genres, read back as written", () => {
  const m: GenreMap = { Radiohead: { genres: ["Alt rock", "Electronic"], at: 20 }, "Aldous Harding": { genres: ["Folk"], at: 10 }, Gone: { genres: [], at: 30 } };
  const text = formatGenres(m);
  assert.equal(text.split("\n").length, 2, "one line (and a newline)");
  assert.deepEqual(parseGenres(text), m, "an artist with none is kept, with its time");
  const reordered: GenreMap = { Gone: m.Gone, Radiohead: m.Radiohead, "Aldous Harding": m["Aldous Harding"] };
  assert.equal(formatGenres(reordered), text, "artist order doesn't change the text");
});

test("music genres file: anything broken reads as nothing, bad entries are skipped", () => {
  for (const bad of ["", "not json", "[1]", "null", "{}", '{"artists":[]}', "<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> x\n"]) assert.deepEqual(parseGenres(bad), {}, bad);
  const m = parseGenres(
    JSON.stringify({
      artists: {
        Good: [5, ["Rock", " rock ", "", 7, "Indie\npop"]],
        " Padded ": [5, ["Rock"]],
        NoTime: [0, ["Rock"]],
        Nope: "Rock",
        [`x${"y".repeat(400)}`]: [5, ["Rock"]],
      },
    }),
  );
  assert.deepEqual(m, { Good: { at: 5, genres: ["Rock", "Indie pop"] } });
});

test("music genres: names are tidied, one of each whatever the case, and kept short", () => {
  assert.equal(cleanGenre("  Drum   &\tBass "), "Drum & Bass");
  assert.equal(cleanGenre(42), "");
  assert.equal(cleanGenre("x".repeat(100)).length, 60);
  assert.deepEqual(cleanGenres(["Rock", "ROCK", "Pop", "", null, "pop"]), ["Rock", "Pop"]);
  assert.deepEqual(cleanGenres("Rock"), []);
  assert.equal(cleanGenres(Array.from({ length: 50 }, (_, i) => `G${i}`)).length, MAX_GENRES_PER_ARTIST);
});

test("music genres: merging keeps each artist's latest setting, the same either way round", () => {
  const a: GenreMap = { Radiohead: { genres: ["Rock"], at: 10 }, Bjork: { genres: ["Pop"], at: 50 } };
  const b: GenreMap = { Radiohead: { genres: ["Rock", "Electronic"], at: 20 }, Bjork: { genres: [], at: 40 }, Lorde: { genres: ["Pop"], at: 5 } };
  const want: GenreMap = { Radiohead: { genres: ["Rock", "Electronic"], at: 20 }, Bjork: { genres: ["Pop"], at: 50 }, Lorde: { genres: ["Pop"], at: 5 } };
  assert.deepEqual(mergeGenres(a, b), want);
  assert.deepEqual(mergeGenres(b, a), want);
  // Taking them all off later wins over an older setting elsewhere.
  assert.deepEqual(mergeGenres({ X: { genres: ["Jazz"], at: 1 } }, { X: { genres: [], at: 2 } }), { X: { genres: [], at: 2 } });
  // Put back to "not given any" (null): kept as that, through the file too, and wins over an older setting.
  const back: GenreMap = { X: { genres: null, at: 2 } };
  assert.deepEqual(mergeGenres({ X: { genres: [], at: 1 } }, back), back);
  assert.deepEqual(parseGenres(formatGenres(back)), back);
  // A tie is settled the same way whichever comes first.
  const t1 = { genres: ["A"], at: 3 };
  const t2 = { genres: ["B"], at: 3 };
  assert.equal(laterGenres(t1, t2), laterGenres(t2, t1));
  // Merging doesn't share arrays with its inputs.
  const merged = mergeGenres(a);
  merged.Radiohead.genres!.push("Changed");
  assert.deepEqual(a.Radiohead.genres, ["Rock"]);
});

test("music genres: which repo paths are these files", () => {
  assert.ok(isMusicSyncPath(".music/laptop.json"));
  assert.ok(isMusicSyncPath("notes/.music/laptop.json"));
  assert.ok(!isMusicSyncPath(".music/readme.md"));
  assert.ok(!isMusicSyncPath("music/laptop.json"));
  assert.ok(!isMusicSyncPath(".podcasts/laptop.json"));
});
