import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { albumKey, Audiobooks, groupBooks, readInfo, type BookFileInfo, type FoundFile } from "../../server/audiobooks.ts";
import { readBookExtras } from "../../server/audiobooktags.ts";
import type { AudiobookStateDto } from "../../shared/types.ts";
import { m4b, mp3Book } from "../audiobookfiles.ts";
import { tempDir } from "../helpers.ts";
import { PNG, wav } from "../musicfiles.ts";

async function withFiles(files: Record<string, Buffer>, fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await tempDir("notes-audiobooks-");
  try {
    for (const [rel, data] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), data);
    }
    await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("audiobook chapters and narrator", () => {
  test("M4B: Nero chapters (chpl) and the narrator tag", async () => {
    await withFiles({ "a.m4b": m4b(600, { title: "A", narrator: "Nora Reader", composer: "Not her", nero: [[0, "Opening"], [125.5, "The Storm"], [400, "Café"]] }) }, async (dir) => {
      const x = await readBookExtras(path.join(dir, "a.m4b"));
      assert.deepEqual(x.chapters, [{ title: "Opening", start: 0 }, { title: "The Storm", start: 125.5 }, { title: "Café", start: 400 }]);
      assert.equal(x.narrator, "Nora Reader");
    });
  });

  test("M4B: QuickTime chapter track (samples in two chunks; UTF-8 and UTF-16), the composer as narrator", async () => {
    await withFiles(
      {
        "a.m4b": m4b(900, { composer: "Sam Voice", track: [[0, "One"], [300, "Two — второй"], [601.25, "Three"]] }),
        "wide.m4b": m4b(100, { track: [[0, "Début"], [50, "Fin"]], wide: true }),
        // Both: the Nero list is used (it's cheap to read).
        "both.m4b": m4b(100, { nero: [[0, "N1"], [10, "N2"]], track: [[0, "T1"], [20, "T2"]] }),
      },
      async (dir) => {
        const x = await readBookExtras(path.join(dir, "a.m4b"));
        assert.deepEqual(x.chapters, [{ title: "One", start: 0 }, { title: "Two — второй", start: 300 }, { title: "Three", start: 601.25 }]);
        assert.equal(x.narrator, "Sam Voice");
        assert.deepEqual((await readBookExtras(path.join(dir, "wide.m4b"))).chapters, [{ title: "Début", start: 0 }, { title: "Fin", start: 50 }]);
        assert.deepEqual((await readBookExtras(path.join(dir, "both.m4b"))).chapters?.map((c) => c.title), ["N1", "N2"]);
      },
    );
  });

  test("MP3: ID3v2.3 and 2.4 CHAP frames, in order of their times, unnamed ones numbered; TCOM as narrator", async () => {
    await withFiles(
      {
        "v3.mp3": mp3Book([["TIT2", "Book"], ["TCOM", "Rae Narrator"]], [[60, "Second"], [0, "First"], [120, ""]], 38 * 3),
        "v4.mp3": mp3Book([["TALB", "Book"]], [[0, "Ⅰ"], [30.5, "Ⅱ"]], 38, 4),
      },
      async (dir) => {
        const x = await readBookExtras(path.join(dir, "v3.mp3"));
        assert.deepEqual(x.chapters, [{ title: "First", start: 0 }, { title: "Second", start: 60 }, { title: "Chapter 3", start: 120 }]);
        assert.equal(x.narrator, "Rae Narrator");
        assert.deepEqual((await readBookExtras(path.join(dir, "v4.mp3"))).chapters, [{ title: "Ⅰ", start: 0 }, { title: "Ⅱ", start: 30.5 }]);
      },
    );
  });

  test("MP3: chapters after a big frame in a 2.4 tag with plain sizes (old iTunes), and in a proper one", async () => {
    const big: [string, string][] = [["TXXX", "x".repeat(600)]]; // over 127 bytes: the two size readings differ
    await withFiles(
      {
        "plain.mp3": mp3Book([...big, ["TCOM", "Old iTunes"]], [[0, "One"], [42, "Two"]], 38, "4plain"),
        "proper.mp3": mp3Book([...big, ["TCOM", "New tagger"]], [[0, "One"], [42, "Two"]], 38, 4),
      },
      async (dir) => {
        for (const [f, narrator] of [["plain.mp3", "Old iTunes"], ["proper.mp3", "New tagger"]]) {
          const x = await readBookExtras(path.join(dir, f));
          assert.deepEqual(x.chapters, [{ title: "One", start: 0 }, { title: "Two", start: 42 }], f);
          assert.equal(x.narrator, narrator, f);
        }
      },
    );
  });

  test("files with no chapters, other formats, cut-short and missing files: nothing, and no error", async () => {
    const whole = m4b(600, { nero: [[0, "A"], [10, "B"]], track: [[0, "A"], [10, "B"]] });
    await withFiles(
      {
        "plain.m4b": m4b(60, { title: "Plain" }),
        "plain.mp3": mp3Book([["TIT2", "Plain"]], []),
        "a.wav": wav(1, { title: "W" }),
        "cut.m4b": whole.subarray(0, whole.length - 40),
        "cut.mp3": mp3Book([], [[0, "A"], [5, "B"]]).subarray(0, 40),
        "junk.m4b": Buffer.from("not audio at all"),
      },
      async (dir) => {
        for (const f of ["plain.m4b", "plain.mp3", "a.wav", "cut.m4b", "cut.mp3", "junk.m4b", "missing.m4b"]) {
          const x = await readBookExtras(path.join(dir, f));
          if (!f.startsWith("cut")) assert.deepEqual(x, {}, f); // the cut-short ones give what they still have
        }
        // What a book takes from a file: the music tags too.
        const info = await readInfo(path.join(dir, "plain.m4b"));
        assert.deepEqual(info, { title: "Plain", duration: 60 });
        assert.deepEqual(await readInfo(path.join(dir, "notes.txt")), {});
      },
    );
  });
});

describe("grouping files into books", () => {
  const f = (rel: string, info: BookFileInfo = {}, mtime = 1000): FoundFile => ({ rel, mtime, info });
  const group = (files: FoundFile[], images: string[] = []) => groupBooks(0, "/lib", "lib", files, images);
  const titles = (files: FoundFile[]) => group(files).map((b) => b.dto.title).sort();

  test("a folder of untagged files is one book: parts in natural order, each a chapter", () => {
    const [b, ...rest] = group([f("Ann Author/The Trip/10 - End.mp3", { duration: 30 }), f("Ann Author/The Trip/2 - Middle.mp3", { duration: 20 }), f("Ann Author/The Trip/1 - Start.mp3", { duration: 10.04 })]);
    assert.equal(rest.length, 0);
    assert.equal(b.dto.title, "The Trip");
    assert.equal(b.dto.author, "Ann Author", "the folder above");
    assert.deepEqual(b.rels, ["Ann Author/The Trip/1 - Start.mp3", "Ann Author/The Trip/2 - Middle.mp3", "Ann Author/The Trip/10 - End.mp3"]);
    assert.deepEqual(b.dto.parts, [10, 20, 30]);
    assert.equal(b.dto.duration, 60);
    assert.deepEqual(b.dto.chapters, [{ title: "Start", part: 0, start: 0 }, { title: "Middle", part: 1, start: 0 }, { title: "End", part: 2, start: 0 }]);
    assert.equal(b.dto.path, "Ann Author/The Trip");
  });

  test("names stand in for tags: 'Author - Title', bare numbers as 'Part N', a length that isn't known", () => {
    const [b] = group([f("Bo Writer - Night Roads/01.mp3", { duration: 5 }), f("Bo Writer - Night Roads/02.mp3")]);
    assert.equal(b.dto.title, "Night Roads");
    assert.equal(b.dto.author, "Bo Writer");
    assert.deepEqual(b.dto.chapters.map((c) => c.title), ["Part 1", "Part 2"]);
    assert.deepEqual(b.dto.parts, [5, null]);
    assert.equal(b.dto.duration, null);
    // Title tags name the parts when they tell them apart; not when every part says the same.
    assert.deepEqual(group([f("B/1.mp3", { title: "Dawn" }), f("B/2.mp3", { title: "Dusk" })])[0].dto.chapters.map((c) => c.title), ["Dawn", "Dusk"]);
    assert.deepEqual(group([f("B/1.mp3", { title: "Book" }), f("B/2.mp3", { title: "Book" })])[0].dto.chapters.map((c) => c.title), ["Part 1", "Part 2"]);
  });

  test("album tags: one book per album in a folder (disc numbers aside); tags give title, author, narrator, year", () => {
    const books = group([
      f("Mixed/a1.mp3", { album: "Alpha (Disc 1)", artist: "A. One", narrator: "N. One", year: 2001 }),
      f("Mixed/a2.mp3", { album: "Alpha (Disc 2)", artist: "A. One" }),
      f("Mixed/b1.mp3", { album: "Beta", albumArtist: "B. Two", artist: "Someone" }),
      f("Mixed/b2.mp3", { album: "beta" }),
    ]);
    assert.equal(books.length, 2);
    const [a, b] = books.sort((x, y) => x.dto.title.localeCompare(y.dto.title));
    assert.deepEqual([a.dto.title, a.dto.author, a.dto.narrator, a.dto.year, a.rels.length], ["Alpha (Disc 1)", "A. One", "N. One", 2001, 2]);
    assert.deepEqual([b.dto.title, b.dto.author, b.rels.length], ["Beta", "B. Two", 2]);
    assert.notEqual(a.dto.id, b.dto.id);
    assert.equal(albumKey("The Hobbit - Part 2"), "the hobbit");
    assert.equal(albumKey("The Hobbit, CD 3 of 10"), "the hobbit");
    assert.equal(albumKey("Part 1"), "part 1", "nothing left: the tag as it is");
  });

  test("single files: an untagged .m4b is a book each (the folder is their author's); one file alone is a book", () => {
    const books = group([f("Cy Penn/First.m4b", { title: "The First" }), f("Cy Penn/Second.m4b"), f("Loose - Tale.mp3"), f("Dee/Only/Only.m4b", { artist: "Tagged Author" })]);
    const by = Object.fromEntries(books.map((b) => [b.dto.title, b]));
    assert.deepEqual(Object.keys(by).sort(), ["Only", "Second", "Tale", "The First"]);
    assert.equal(by["The First"].dto.author, "Cy Penn");
    assert.equal(by["Second"].dto.author, "Cy Penn");
    assert.equal(by["Tale"].dto.author, "Loose", "'Author - Title' in the file's name");
    assert.equal(by["Only"].dto.author, "Tagged Author");
    assert.equal(by["Second"].dto.path, "Cy Penn/Second.m4b");
    assert.deepEqual(by["Second"].dto.chapters, [], "one file with no chapters of its own has none");
    // A single file alone in its folder: the folder above is the author's.
    assert.equal(group([f("Eve Ink/Her Book/book.m4b")])[0].dto.author, "Eve Ink");
    // Loose untagged files that aren't .m4b: together, the folder's book (the library folder's own name at its top).
    assert.deepEqual(titles([f("1.mp3"), f("2.mp3")]), ["lib"]);
  });

  test("'CD 1' and 'Part 2' folders belong to the book above; chapters inside files are kept, per part", () => {
    const [b, ...rest] = group([
      f("Saga/CD 2/01.mp3", { duration: 100 }),
      f("Saga/CD 1/01.mp3", { duration: 100, chapters: [[0, "Prologue"], [40, "One"]] }),
      f("Saga/CD 1/02.mp3", { duration: 100 }),
    ]);
    assert.equal(rest.length, 0);
    assert.equal(b.dto.title, "Saga");
    assert.deepEqual(b.rels, ["Saga/CD 1/01.mp3", "Saga/CD 1/02.mp3", "Saga/CD 2/01.mp3"]);
    assert.deepEqual(b.dto.chapters, [
      { title: "Prologue", part: 0, start: 0 },
      { title: "One", part: 0, start: 40 },
      { title: "Part 2", part: 1, start: 0 },
      { title: "Part 3", part: 2, start: 0 },
    ]);
    // One file with chapters inside.
    assert.deepEqual(group([f("One.m4b", { chapters: [[0, "A"], [9, "B"]] })])[0].dto.chapters, [{ title: "A", part: 0, start: 0 }, { title: "B", part: 0, start: 9 }]);
  });

  test("pictures: beside a single file by its name; cover.jpg and the like (or the only picture) when the folder is one book's", () => {
    const pic = (files: FoundFile[], images: string[]) => Object.fromEntries(groupBooks(0, "/lib", "lib", files, images).map((b) => [b.dto.title, b.image]));
    assert.deepEqual(pic([f("A.m4b"), f("B.m4b")], ["a.JPG", "cover.jpg"]), { A: "a.JPG", B: null }, "a shared folder's cover.jpg is nobody's");
    assert.deepEqual(pic([f("Book/1.mp3"), f("Book/2.mp3")], ["Book/back.jpg", "Book/Folder.png"]), { Book: "Book/Folder.png" });
    assert.deepEqual(pic([f("Book/1.mp3"), f("Book/2.mp3")], ["Book/scan.webp"]), { Book: "Book/scan.webp" });
    assert.deepEqual(pic([f("Book/CD1/1.mp3"), f("Book/CD2/1.mp3")], ["Book/CD1/cover.jpg"]), { Book: "Book/CD1/cover.jpg" });
    assert.deepEqual(groupBooks(0, "/lib", "lib", [f("B/1.mp3"), f("B/2.mp3", { cover: true })]).map((b) => b.coverPart), [1], "the first part with a picture inside");
  });

  test("ids: by where the book is, so the same book keeps its id whichever folders are listed", () => {
    const one = groupBooks(0, "/lib", "lib", [f("Book/1.mp3"), f("Book/2.mp3"), f("Solo.m4b")]);
    const two = groupBooks(3, "/lib", "lib", [f("Book/2.mp3"), f("Book/1.mp3"), f("Book/3.mp3"), f("Solo.m4b")]);
    assert.deepEqual(one.map((b) => b.dto.id), two.map((b) => b.dto.id), "another part doesn't change the book's id");
    assert.equal(two[0].dto.root, 3);
    assert.notEqual(groupBooks(0, "/other", "other", [f("Solo.m4b")])[0].dto.id, one[1].dto.id);
  });
});

describe("audiobook library", () => {
  const files = (): Record<string, Buffer> => ({
    "Ann Author/The Trip/01 - Start.wav": wav(1),
    "Ann Author/The Trip/02 - Middle.wav": wav(2),
    "Ann Author/The Trip/03 - End.wav": wav(1),
    "Ann Author/The Trip/cover.png": PNG,
    "Ann Author/The Trip/notes.txt": Buffer.from("not audio"),
    "Deep.m4b": m4b(600, { title: "Deep Water", artist: "Bea Diver", narrator: "Nora Reader", nero: [[0, "Down"], [200, "Deeper"], [450, "Up"]], picture: PNG }),
    ".hidden/skip.m4b": m4b(10, { title: "Hidden" }),
  });

  test("nothing is read until it's asked for; then the folders are scanned and the books listed", async () => {
    await withFiles(files(), async (dir) => {
      const data = path.join(dir, "..", path.basename(dir) + "-data");
      try {
        const versions: number[] = [];
        const lib = new Audiobooks({ dir: data, onChange: (v) => versions.push(v) });
        assert.equal(fs.existsSync(data), false, "making it touches nothing");
        assert.deepEqual(lib.list().books, []);
        await lib.ready();
        assert.equal(fs.existsSync(data), false, "no folders chosen: still nothing written");
        assert.equal(lib.list().scanning, false);
        await lib.setFolders([dir]);
        assert.equal(lib.list().scanning, true);
        await lib.idle();
        const l = lib.list();
        assert.deepEqual(l.folders, [path.resolve(dir)]);
        assert.equal(l.scanning, false);
        assert.ok(versions.length >= 2 && versions[versions.length - 1] === l.version, "says when it changes, with the version");
        const by = Object.fromEntries(l.books.map((b) => [b.title, b]));
        assert.deepEqual(Object.keys(by).sort(), ["Deep Water", "The Trip"]);
        const trip = by["The Trip"];
        assert.deepEqual([trip.author, trip.parts, trip.duration, trip.path], ["Ann Author", [1, 2, 1], 4, "Ann Author/The Trip"]);
        assert.deepEqual(trip.chapters.map((c) => [c.title, c.part]), [["Start", 0], ["Middle", 1], ["End", 2]]);
        assert.match(trip.cover, /^i/, "a picture file beside it");
        const deep = by["Deep Water"];
        assert.deepEqual([deep.author, deep.narrator, deep.duration, deep.chapters.length], ["Bea Diver", "Nora Reader", 600, 3]);
        assert.match(deep.cover, /^e/, "the picture inside the file");
        // The files and pictures behind them.
        assert.equal(lib.file(trip.id, 1), path.join(path.resolve(dir), "Ann Author", "The Trip", "02 - Middle.wav"));
        assert.equal(lib.file(trip.id, 3), null);
        assert.equal(lib.file("nope", 0), null);
        assert.deepEqual(await lib.cover(trip.id), { mime: "image/png", data: PNG });
        assert.deepEqual((await lib.cover(deep.id))?.data, PNG);
        assert.equal(await lib.cover("nope"), null);
        // list() as JSON is the same thing, made once per version.
        const j = lib.listJson();
        assert.deepEqual(JSON.parse(j.body), JSON.parse(JSON.stringify(lib.list())));
        assert.equal(lib.listJson(), j);
        await lib.stop();
      } finally {
        fs.rmSync(data, { recursive: true, force: true });
      }
    });
  });

  test("where you got to is saved by the part's file and survives a restart; finished and starting again", async () => {
    await withFiles(files(), async (dir) => {
      const data = path.join(dir, "..", path.basename(dir) + "-data");
      try {
        const seen: [string, AudiobookStateDto][] = [];
        const lib = new Audiobooks({ dir: data, onProgress: (id, st) => seen.push([id, st]) });
        await lib.setFolders([dir]);
        await lib.idle();
        const trip = lib.list().books.find((b) => b.title === "The Trip")!;
        const deep = lib.list().books.find((b) => b.title === "Deep Water")!;
        const v = lib.list().version;
        const st = lib.setProgress(trip.id, { part: 1, pos: 1.26 });
        assert.deepEqual([st.part, st.pos, st.finished], [1, 1.3, false]);
        assert.ok(lib.list().version > v, "a new version: pages asking again get it");
        assert.deepEqual(seen[0], [trip.id, st], "other windows are told");
        assert.deepEqual(JSON.parse(lib.listJson().body).state[trip.id], st);
        assert.equal(lib.setProgress(trip.id, { pos: 1.5 }).part, 1, "the part stays unless it's given");
        assert.equal(lib.setProgress(trip.id, { part: 9, pos: 0.5 }).part, 1, "a part the book doesn't have is ignored");
        assert.throws(() => lib.setProgress("nope", { pos: 1 }), /No such book/);
        lib.setProgress(deep.id, { part: 0, pos: 321 });
        await lib.stop();
        assert.equal(JSON.parse(fs.readFileSync(path.join(data, "state.json"), "utf8")).books[trip.id].file, "Ann Author/The Trip/02 - Middle.wav");

        // A restart: the folders and the places come back. A new first part doesn't move the place (it's kept by file).
        fs.writeFileSync(path.join(dir, "Ann Author/The Trip/00 - Preface.wav"), wav(1));
        const again = new Audiobooks({ dir: data });
        await again.idle();
        const l = again.list();
        assert.deepEqual(l.folders, [path.resolve(dir)]);
        assert.deepEqual([l.state[trip.id].part, l.state[trip.id].pos], [2, 0.5]);
        assert.equal(l.books.find((b) => b.id === trip.id)!.parts.length, 4);
        assert.equal(l.state[deep.id].pos, 321);
        // Finished: marked, and back at the start for next time.
        const done = again.setProgress(deep.id, { finished: true });
        assert.deepEqual([done.part, done.pos, done.finished], [0, 0, true]);
        // Listening again: no longer finished. Back to the very start, unfinished: not started at all.
        assert.equal(again.setProgress(deep.id, { part: 0, pos: 12, finished: false }).finished, false);
        again.setProgress(deep.id, { part: 0, pos: 0, finished: false });
        assert.equal(again.list().state[deep.id], undefined);
        // The part's file is gone: the start, rather than somewhere else in the book.
        fs.rmSync(path.join(dir, "Ann Author/The Trip/02 - Middle.wav"));
        await again.rescan();
        assert.deepEqual([again.list().state[trip.id].part, again.list().state[trip.id].pos], [0, 0]);
        await again.stop();
      } finally {
        fs.rmSync(data, { recursive: true, force: true });
      }
    });
  });

  test("the cache: unchanged files aren't read again; changed, new and removed ones are followed", async () => {
    await withFiles(files(), async (dir) => {
      const data = path.join(dir, "..", path.basename(dir) + "-data");
      try {
        const lib = new Audiobooks({ dir: data });
        await lib.setFolders([dir]);
        await lib.idle();
        await lib.stop();
        // A tag only the cache has proves the cache is used on the next start.
        const cacheFile = path.join(data, "library.json");
        const cache = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
        assert.deepEqual(Object.keys(cache.roots[path.resolve(dir)]).sort(), ["Ann Author/The Trip/01 - Start.wav", "Ann Author/The Trip/02 - Middle.wav", "Ann Author/The Trip/03 - End.wav", "Deep.m4b"]);
        cache.roots[path.resolve(dir)]["Deep.m4b"].info.title = "From cache";
        fs.writeFileSync(cacheFile, JSON.stringify(cache));
        const again = new Audiobooks({ dir: data });
        await again.idle();
        assert.ok(again.list().books.some((b) => b.title === "From cache"));
        // The file changed: read again. A new book and a removed part show after a rescan.
        const deep = path.join(dir, "Deep.m4b");
        fs.writeFileSync(deep, m4b(700, { title: "Deeper Water", nero: [[0, "Only"], [5, "Two"]] }));
        fs.utimesSync(deep, new Date(), new Date(Date.now() + 5000));
        fs.writeFileSync(path.join(dir, "New.m4b"), m4b(30, { title: "Newcomer" }));
        fs.rmSync(path.join(dir, "Ann Author/The Trip/03 - End.wav"));
        await again.rescan();
        const l = again.list();
        assert.deepEqual(l.books.map((b) => b.title).sort(), ["Deeper Water", "Newcomer", "The Trip"]);
        assert.equal(l.books.find((b) => b.title === "Deeper Water")!.duration, 700);
        assert.equal(l.books.find((b) => b.title === "The Trip")!.parts.length, 2);
        assert.equal(Object.keys(JSON.parse(fs.readFileSync(cacheFile, "utf8")).roots[path.resolve(dir)]).length, 4);
        await again.stop();
      } finally {
        fs.rmSync(data, { recursive: true, force: true });
      }
    });
  });

  test("several folders, one missing: its books go and come back; removing every folder empties the library", async () => {
    await withFiles({ "a/One.m4b": m4b(10, { title: "One" }), "b/Two.m4b": m4b(10, { title: "Two" }) }, async (dir) => {
      const data = path.join(dir, "data");
      const [a, b] = [path.join(dir, "a"), path.join(dir, "b")];
      const lib = new Audiobooks({ dir: data });
      await lib.setFolders([a, b, a]);
      await lib.idle();
      assert.deepEqual(lib.list().folders, [a, b].map((x) => path.resolve(x)), "each folder once");
      assert.deepEqual(lib.list().books.map((x) => [x.title, x.root]).sort(), [["One", 0], ["Two", 1]]);
      const two = lib.list().books.find((x) => x.title === "Two")!;
      lib.setProgress(two.id, { part: 0, pos: 4 });
      fs.renameSync(b, b + "-away");
      await lib.rescan();
      assert.deepEqual(lib.list().missing, [path.resolve(b)]);
      assert.deepEqual(lib.list().books.map((x) => x.title), ["One"]);
      assert.equal(lib.list().state[two.id], undefined);
      fs.renameSync(b + "-away", b);
      await lib.rescan();
      assert.deepEqual(lib.list().missing, []);
      assert.equal(lib.list().state[two.id].pos, 4, "its place was kept while it was away");
      await lib.setFolders([]);
      await lib.idle();
      assert.deepEqual([lib.list().books, lib.list().folders], [[], []]);
      await lib.stop();
    });
  });
});
