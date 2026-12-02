import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { MusicLibrary, trackDto } from "../../server/music.ts";
import { readCover, readTags } from "../../server/musictags.ts";
import { tempDir } from "../helpers.ts";
import { flac, id3v1, id3v23, m4a, mp3Frames, opus, PNG, wav } from "../musicfiles.ts";

async function withFiles(files: Record<string, Buffer>, fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await tempDir("notes-music-");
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

const near = (a: number | undefined, b: number, what: string) => assert.ok(a !== undefined && Math.abs(a - b) < 0.05, `${what}: ${a} (expected ${b})`);

describe("music tags", () => {
  test("MP3: ID3v2.3 text (Latin-1 and UTF-16), track/disc numbers, genre codes, picture, Xing length", async () => {
    const file = Buffer.concat([
      id3v23(
        [
          ["TIT2", "Café Song"],
          ["TPE1", "Søren — Trio"],
          ["TALB", "Live"],
          ["TPE2", "Various"],
          ["TRCK", "3/12"],
          ["TPOS", "2/2"],
          ["TYER", "1999"],
          ["TCON", "(17)"],
        ],
        PNG,
      ),
      mp3Frames(10, 1000),
    ]);
    await withFiles({ "a.mp3": file }, async (dir) => {
      const t = await readTags(path.join(dir, "a.mp3"));
      assert.equal(t.title, "Café Song");
      assert.equal(t.artist, "Søren — Trio");
      assert.equal(t.album, "Live");
      assert.equal(t.albumArtist, "Various");
      assert.equal(t.track, 3);
      assert.equal(t.disc, 2);
      assert.equal(t.year, 1999);
      assert.equal(t.genre, "Rock");
      assert.equal(t.cover, true);
      near(t.duration, (1000 * 1152) / 44100, "VBR length from the Xing frame count");
      const c = await readCover(path.join(dir, "a.mp3"));
      assert.equal(c?.mime, "image/png");
      assert.deepEqual(c?.data, PNG);
    });
  });

  test("MP3 with only an ID3v1 tag: tags from the end, length from the bit rate", async () => {
    const frames = mp3Frames(100);
    await withFiles({ "b.mp3": Buffer.concat([frames, id3v1("Old", "Band", "Record", "1987", 5, 8)]) }, async (dir) => {
      const t = await readTags(path.join(dir, "b.mp3"));
      assert.deepEqual({ title: t.title, artist: t.artist, album: t.album, year: t.year, track: t.track, genre: t.genre }, { title: "Old", artist: "Band", album: "Record", year: 1987, track: 5, genre: "Jazz" });
      near(t.duration, (frames.length * 8) / 128_000, "CBR length");
      assert.equal(await readCover(path.join(dir, "b.mp3")), null);
    });
  });

  test("FLAC: STREAMINFO length, Vorbis comments, picture block", async () => {
    await withFiles({ "c.flac": flac(10, ["TITLE=Água", "ARTIST=Ana", "ALBUM=Mar", "ALBUMARTIST=Ana & Co", "TRACKNUMBER=7", "DATE=2021-05-01", "GENRE=Fado"], PNG) }, async (dir) => {
      const t = await readTags(path.join(dir, "c.flac"));
      assert.deepEqual(
        { title: t.title, artist: t.artist, album: t.album, albumArtist: t.albumArtist, track: t.track, year: t.year, genre: t.genre, cover: t.cover },
        { title: "Água", artist: "Ana", album: "Mar", albumArtist: "Ana & Co", track: 7, year: 2021, genre: "Fado", cover: true },
      );
      near(t.duration, 10, "length");
      assert.deepEqual((await readCover(path.join(dir, "c.flac")))?.data, PNG);
    });
  });

  test("Ogg Opus: OpusTags (with a base64 picture), length from the last granule minus pre-skip", async () => {
    await withFiles({ "d.opus": opus(5, ["title=Night", "artist=Owl", "album=Woods", "tracknumber=2"], PNG) }, async (dir) => {
      const t = await readTags(path.join(dir, "d.opus"));
      assert.deepEqual({ title: t.title, artist: t.artist, album: t.album, track: t.track, cover: t.cover }, { title: "Night", artist: "Owl", album: "Woods", track: 2, cover: true });
      near(t.duration, 5, "length");
      assert.deepEqual((await readCover(path.join(dir, "d.opus")))?.data, PNG);
    });
  });

  test("M4A: moov after the audio, mvhd length, ilst tags, cover", async () => {
    await withFiles({ "e.m4a": m4a(12.345, { title: "Ride", artist: "Wheels", album: "Road", track: 7, year: "2010-01-01" }, PNG) }, async (dir) => {
      const t = await readTags(path.join(dir, "e.m4a"));
      assert.deepEqual({ title: t.title, artist: t.artist, album: t.album, track: t.track, year: t.year, cover: t.cover }, { title: "Ride", artist: "Wheels", album: "Road", track: 7, year: 2010, cover: true });
      near(t.duration, 12.345, "length");
      const c = await readCover(path.join(dir, "e.m4a"));
      assert.equal(c?.mime, "image/png");
      assert.deepEqual(c?.data, PNG);
    });
  });

  test("WAV: RIFF INFO tags and length", async () => {
    await withFiles({ "f.wav": wav(1.5, { title: "Beep", artist: "Lab", album: "Tests", track: 4 }) }, async (dir) => {
      const t = await readTags(path.join(dir, "f.wav"));
      assert.deepEqual({ title: t.title, artist: t.artist, album: t.album, track: t.track }, { title: "Beep", artist: "Lab", album: "Tests", track: 4 });
      near(t.duration, 1.5, "length");
    });
  });

  test("broken or truncated files give what they can, never throw", async () => {
    const good = id3v23([["TIT2", "Cut short"]]);
    await withFiles({ "g.mp3": good.subarray(0, good.length - 14), "k.mp3": good.subarray(0, good.length - 20), "h.flac": Buffer.from("fLaC\x84\xff\xff"), "i.m4a": Buffer.from("\0\0\0\x20ftypM4A "), "j.ogg": Buffer.from("OggS") }, async (dir) => {
      for (const f of ["g.mp3", "h.flac", "i.m4a", "j.ogg"]) assert.equal(typeof (await readTags(path.join(dir, f))), "object", f);
      assert.equal((await readTags(path.join(dir, "g.mp3"))).title, "Cut short", "the padding was cut off");
      assert.equal((await readTags(path.join(dir, "k.mp3"))).title, "Cut s", "the title itself was cut");
    });
  });
});

describe("music library", () => {
  test("missing tags come from the file and folder names", () => {
    const t = trackDto("Artist A/Album X/03 - First Song.mp3", {});
    assert.deepEqual({ title: t.title, artist: t.artist, album: t.album, track: t.track, folder: t.folder }, { title: "First Song", artist: "Artist A", album: "Album X", track: 3, folder: "Artist A/Album X" });
    assert.equal(trackDto("loose.ogg", {}).album, "");
    assert.equal(trackDto("x/05. Tagged.flac", { title: "Real", track: 9 }).title, "Real");
    assert.equal(trackDto("x/05. Tagged.flac", { title: "Real", track: 9 }).track, 9);
  });

  test("scans the folder (not hidden ones, not other files), caches tags, finds folder covers, follows changes", async () => {
    await withFiles(
      {
        "Lab/Tests/01 - Beep.wav": wav(1, { title: "Beep", artist: "Lab", album: "Tests", track: 1 }),
        "Lab/Tests/02 - Boop.wav": wav(2),
        "Lab/Tests/cover.jpg": PNG,
        "Other/song.flac": flac(3, ["TITLE=Solo", "ARTIST=One"], PNG),
        "Other/notes.txt": Buffer.from("not music"),
        ".hidden/secret.mp3": mp3Frames(5),
      },
      async (dir) => {
        const cacheFile = path.join(dir, "..", path.basename(dir) + "-cache.json");
        let changes = 0;
        const lib = new MusicLibrary({ cacheFile, onChange: () => changes++ });
        try {
          lib.setFolder(dir);
          await lib.idle();
          const { tracks, scanning, folder } = lib.list();
          assert.equal(folder, path.resolve(dir));
          assert.equal(scanning, false);
          assert.deepEqual(tracks.map((t) => t.path).sort(), ["Lab/Tests/01 - Beep.wav", "Lab/Tests/02 - Boop.wav", "Other/song.flac"]);
          const boop = tracks.find((t) => t.path.endsWith("Boop.wav"))!;
          assert.deepEqual({ title: boop.title, album: boop.album, artist: boop.artist, track: boop.track, duration: boop.duration }, { title: "Boop", album: "Tests", artist: "Lab", track: 2, duration: 2 });
          assert.ok(changes >= 2, "told the page it started and finished");
          // Covers: embedded first, else cover.jpg beside the file.
          assert.deepEqual((await lib.cover(boop.id))?.data, PNG);
          assert.deepEqual((await lib.cover(tracks.find((t) => t.title === "Solo")!.id))?.data, PNG);
          assert.equal(await lib.cover("nope"), null);
          assert.equal(lib.file(boop.id), path.join(path.resolve(dir), "Lab", "Tests", "02 - Boop.wav"));

          // The cache is used on the next start (a tag only the cache has proves it).
          const cache = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
          cache.entries["Lab/Tests/02 - Boop.wav"].tags.title = "From cache";
          fs.writeFileSync(cacheFile, JSON.stringify(cache));
          const again = new MusicLibrary({ cacheFile });
          again.setFolder(dir);
          await again.idle();
          assert.ok(again.list().tracks.some((t) => t.title === "From cache"));

          // A removed file goes, a changed one is read again.
          fs.rmSync(path.join(dir, "Other", "song.flac"));
          fs.writeFileSync(path.join(dir, "Lab/Tests/02 - Boop.wav"), wav(2, { title: "Boop v2" }));
          await again.rescan();
          assert.deepEqual(again.list().tracks.map((t) => t.title).sort(), ["Beep", "Boop v2"]);
        } finally {
          fs.rmSync(cacheFile, { force: true });
        }
      },
    );
  });

  test("a folder that doesn't exist reports an error instead of tracks", async () => {
    const dir = await tempDir("notes-music-");
    fs.rmSync(dir, { recursive: true, force: true });
    const lib = new MusicLibrary({ cacheFile: dir + "-cache.json" });
    lib.setFolder(dir);
    await lib.idle();
    assert.match(lib.list().error ?? "", /can't be read/);
    assert.deepEqual(lib.list().tracks, []);
  });
});
