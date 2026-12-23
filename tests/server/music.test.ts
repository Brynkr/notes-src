import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { MusicLibrary, trackDto } from "../../server/music.ts";
import { tagEditNames } from "../../server/musicwrite.ts";
import { readCover, readTags } from "../../server/musictags.ts";
import { tempDir } from "../helpers.ts";
import { flac, id3Tag, id3Text, id3v1, id3v23, m4a, mp3Frames, opus, PNG, wav } from "../musicfiles.ts";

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

describe("music tags: ID3v2.4 frame sizes", () => {
  // A 300-byte picture frame: plain, its size is 00 00 01 2C; read as syncsafe that is 172.
  const picture = Buffer.concat([Buffer.from([0]), Buffer.from("image/png\0", "latin1"), Buffer.from([3, 0]), PNG, Buffer.alloc(300 - 13 - PNG.length)]);
  const frames: [string, Buffer][] = [["TIT2", id3Text("Song")], ["APIC", picture], ["TALB", id3Text("Album")], ["TPE1", id3Text("Artist")]];
  for (const [what, opts] of [["plain sizes, as old iTunes wrote them", { plainSizes: true, padding: 64 }], ["plain sizes, no padding", { plainSizes: true }], ["proper (syncsafe) sizes", { padding: 600 }]] as const) {
    test(`${what}: the frames after the picture are read`, async () => {
      await withFiles({ "v.mp3": Buffer.concat([id3Tag(4, frames, opts), mp3Frames(10)]) }, async (dir) => {
        const t = await readTags(path.join(dir, "v.mp3"));
        assert.deepEqual([t.title, t.album, t.artist, t.cover], ["Song", "Album", "Artist", true]);
        assert.equal((await readCover(path.join(dir, "v.mp3")))?.mime, "image/png");
      });
    });
  }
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
          cache.roots[path.resolve(dir)]["Lab/Tests/02 - Boop.wav"].tags.title = "From cache";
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

  test("every genre of a song is read: several values, several numbers, Winamp's numbers", async () => {
    const mp3 = (version: 3 | 4, genre: string) => Buffer.concat([id3Tag(version, [["TCON", id3Text(genre)]]), mp3Frames(10)]);
    await withFiles(
      {
        "a.flac": flac(1, ["TITLE=A", "GENRE=Ambient", "GENRE=Electronic"]),
        "b.mp3": mp3(4, "Ambient\u0000Electronic\u0000"),
        "c.mp3": mp3(3, "(26)(52)"),
        "d.mp3": mp3(3, "(80)"),
        "e.mp3": mp3(4, "17\u000026"),
        "f.mp3": mp3(3, "(4)Eurodisco"),
        "g.mp3": mp3(3, "Rap/Hip Hop"),
      },
      async (dir) => {
        const genre = async (f: string) => (await readTags(path.join(dir, f))).genre;
        assert.equal(await genre("a.flac"), "Ambient; Electronic");
        assert.equal(await genre("b.mp3"), "Ambient; Electronic");
        assert.equal(await genre("c.mp3"), "Ambient; Electronic");
        assert.equal(await genre("d.mp3"), "Folk");
        assert.equal(await genre("e.mp3"), "Rock; Ambient");
        assert.equal(await genre("f.mp3"), "Disco; Eurodisco");
        assert.equal(await genre("g.mp3"), "Rap/Hip Hop");
      },
    );
  });

  test("several folders: all their songs, each file once, ids that don't depend on the list; a cache from an older version is read again", async () => {
    await withFiles(
      {
        "A/Lab/Tests/01 - Beep.wav": wav(1, { title: "Beep", artist: "Lab", album: "Tests", track: 1 }),
        "A/Inner/02 - Boop.wav": wav(1, { title: "Boop" }),
        "B/Owls/Night/01 - Hoot.wav": wav(1, { title: "Hoot" }),
      },
      async (dir) => {
        const [a, b, inner] = [path.join(dir, "A"), path.join(dir, "B"), path.join(dir, "A", "Inner")];
        const cacheFile = path.join(dir, "cache.json");
        // A cache from before every genre was read: its tags aren't used.
        fs.writeFileSync(cacheFile, JSON.stringify({ version: 2, roots: { [path.resolve(b)]: { "Owls/Night/01 - Hoot.wav": { ...(() => { const st = fs.statSync(path.join(b, "Owls/Night/01 - Hoot.wav")); return { mtime: st.mtimeMs, size: st.size }; })(), tags: { title: "Cached hoot" } } } } }));
        let versions: number[] = [];
        const lib = new MusicLibrary({ cacheFile, onChange: (v) => versions.push(v) });
        lib.setFolders([a, b, inner, a]);
        await lib.idle();
        const l = lib.list();
        assert.deepEqual(l.folders, [a, b, inner].map((f) => path.resolve(f)), "each folder once");
        assert.equal(l.folder, path.resolve(a));
        assert.deepEqual(l.tracks.map((t) => t.title).sort(), ["Beep", "Boop", "Hoot"], "Inner's song once, though it's under A too");
        const hoot = l.tracks.find((t) => t.title === "Hoot")!;
        assert.equal(hoot.root, 1);
        assert.equal(lib.file(hoot.id), path.join(path.resolve(b), "Owls", "Night", "01 - Hoot.wav"));
        assert.ok(versions.length >= 2 && versions.every((v, i) => i === 0 || v > versions[i - 1]), "versions only go up");
        assert.equal(l.version, versions[versions.length - 1]);
        assert.equal(lib.listJson().body, JSON.stringify(lib.list()));
        // Saved in the new form, per folder.
        const cache = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
        assert.deepEqual(Object.keys(cache.roots).sort(), [a, b, inner].map((f) => path.resolve(f)).sort());
        // Same song, other folder list: same id (a saved queue keeps working).
        const only = new MusicLibrary({ cacheFile: path.join(dir, "cache2.json") });
        only.setFolders([b]);
        await only.idle();
        assert.equal(only.list().tracks[0].id, hoot.id);
        assert.equal(only.list().tracks[0].root, 0);
        // One of them gone: the others still play, and that one is listed as missing (not an error).
        versions = [];
        lib.setFolders([path.join(dir, "gone"), b]);
        await lib.idle();
        assert.equal(lib.list().error, null);
        assert.deepEqual(lib.list().missing, [path.resolve(dir, "gone")]);
        assert.equal(lib.list().tracks.length, 1);
      },
    );
  });

  test("a song a crashed tag edit left stepped aside is put back by the next scan, and listed", async () => {
    await withFiles({ "Lab/01 - Beep.wav": wav(1, { title: "Beep" }) }, async (dir) => {
      const cacheFile = path.join(dir, "..", path.basename(dir) + "-aside-cache.json");
      try {
        // An edit of Boop stepped its original aside (Windows), then the app died before the swap.
        const boop = path.join(dir, "Lab", "02 - Boop.wav");
        const { aside } = tagEditNames(boop, Date.now() - 60 * 60_000);
        fs.writeFileSync(aside!, wav(1, { title: "Boop" }));
        const lib = new MusicLibrary({ cacheFile });
        lib.setFolder(path.join(dir, "Lab"));
        await lib.idle();
        const t0 = Date.now();
        while (!lib.list().tracks.some((t) => t.title === "Boop") && Date.now() - t0 < 5000) {
          await new Promise((r) => setTimeout(r, 50));
          await lib.idle();
        }
        assert.deepEqual(lib.list().tracks.map((t) => t.title).sort(), ["Beep", "Boop"], "put back and listed, with no edit in that folder");
        assert.ok(fs.existsSync(boop));
        assert.deepEqual(fs.readdirSync(path.join(dir, "Lab")).sort(), ["01 - Beep.wav", "02 - Boop.wav"]);
      } finally {
        fs.rmSync(cacheFile, { force: true });
        fs.rmSync(cacheFile.replace(/\.json$/, ".hidden.json"), { force: true });
      }
    });
  });

  test("the covers' token (for addresses a page may keep for good): the same until pictures may have changed, and across a restart", async () => {
    await withFiles({ "Lab/01 - Beep.wav": wav(1, { title: "Beep" }), "Lab/cover.png": PNG }, async (dir) => {
      const cacheFile = path.join(dir, "..", path.basename(dir) + "-cache.json");
      try {
        const lib = new MusicLibrary({ cacheFile });
        lib.setFolder(path.join(dir, "Lab"));
        await lib.idle();
        const v1 = lib.coverVersion;
        assert.ok(v1 > 0);
        // A scan that finds nothing different (the app's own, at start-up or after a folder was put back): the same.
        await lib.rescan();
        assert.equal(lib.coverVersion, v1);
        // A restart with nothing changed: the same, so the browser's copies still count.
        const again = new MusicLibrary({ cacheFile });
        again.setFolder(path.join(dir, "Lab"));
        await again.idle();
        assert.equal(again.coverVersion, v1);
        // A song changed on disk: found by the scan, a new token.
        await new Promise((r) => setTimeout(r, 20));
        fs.writeFileSync(path.join(dir, "Lab", "01 - Beep.wav"), wav(1, { title: "Beep, again" }));
        await again.rescan();
        const v2 = again.coverVersion;
        assert.ok(v2 > v1);
        // Rescan asked for by the owner (a cover.jpg swapped: no song's file says so): a new token too.
        await new Promise((r) => setTimeout(r, 20));
        await again.rescan(true);
        const v3 = again.coverVersion;
        assert.ok(v3 > v2);
        const third = new MusicLibrary({ cacheFile });
        assert.equal(third.coverVersion, v3, "known straight from the cache file, before any scan");
        // A folder picture replaced, then one added: the app's own scan finds each (no song changed, no Rescan asked for).
        await new Promise((r) => setTimeout(r, 20));
        fs.writeFileSync(path.join(dir, "Lab", "cover.png"), Buffer.concat([PNG, Buffer.from("changed")]));
        await again.rescan();
        const v4 = again.coverVersion;
        assert.ok(v4 > v3, "cover.png replaced");
        await new Promise((r) => setTimeout(r, 20));
        fs.writeFileSync(path.join(dir, "Lab", "Folder.JPG"), PNG);
        fs.writeFileSync(path.join(dir, "Lab", "notes.txt"), "not a picture");
        await again.rescan();
        const v5 = again.coverVersion;
        assert.ok(v5 > v4, "a picture added");
        // Nothing else changed: the same again.
        await again.rescan();
        assert.equal(again.coverVersion, v5);
      } finally {
        fs.rmSync(cacheFile, { force: true });
        fs.rmSync(cacheFile.replace(/\.json$/, ".hidden.json"), { force: true });
      }
    });
  });

  test("changing the folders: the song that's playing is still served (file and cover) until the new scan is in", async () => {
    await withFiles(
      {
        "A/Lab/01 - Beep.wav": wav(1, { title: "Beep" }),
        "A/Lab/cover.png": PNG,
        "B/Owls/01 - Hoot.wav": wav(1, { title: "Hoot" }),
      },
      async (dir) => {
        const [a, b] = [path.join(dir, "A"), path.join(dir, "B")];
        const lib = new MusicLibrary({ cacheFile: path.join(dir, "cache.json") });
        lib.setFolders([a]);
        await lib.idle();
        const beep = lib.list().tracks[0];
        const file = path.join(path.resolve(a), "Lab", "01 - Beep.wav");
        assert.equal(lib.file(beep.id), file);

        // A folder added in front (the song's folder is now the second): no gap while it's scanned.
        lib.setFolders([b, a]);
        assert.equal(lib.list().tracks.length, 0, "the list starts again");
        assert.equal(lib.file(beep.id), file, "still served straight after the change (the player's next Range request)");
        assert.deepEqual((await lib.cover(beep.id))?.data, PNG);
        await lib.idle();
        assert.equal(lib.file(beep.id), file, "and once the scan is in");
        assert.equal(lib.list().tracks.length, 2);

        // Its folder taken away: served from where it was until the scan is in, then gone.
        lib.setFolders([b]);
        assert.equal(lib.file(beep.id), file);
        await lib.idle();
        assert.equal(lib.file(beep.id), null, "not in the library any more");
        assert.equal(lib.list().tracks.length, 1);

        // No folders at all: nothing to wait for.
        const hoot = lib.list().tracks[0];
        lib.setFolders([]);
        await lib.idle();
        assert.equal(lib.file(hoot.id), null);
      },
    );
  });

  test("a folder that doesn't exist is listed as missing, with no tracks", async () => {
    const dir = await tempDir("notes-music-");
    fs.rmSync(dir, { recursive: true, force: true });
    const lib = new MusicLibrary({ cacheFile: dir + "-cache.json" });
    lib.setFolder(dir);
    await lib.idle();
    assert.deepEqual(lib.list().missing, [path.resolve(dir)]);
    assert.equal(lib.list().error, null);
    assert.deepEqual(lib.list().tracks, []);
  });

  test("a folder moved away (emoji and brackets in its name): listed as missing, its tags kept; found again after a rescan", async () => {
    const name = "Tyler The Creator - DON'T TAP THE GLASS (2025) [24Bit-44.1kHz] FLAC [PMEDIA] ⭐️";
    await withFiles(
      {
        [`Desktop/${name}/01. Big Poe.flac`]: wav(1, { title: "Big Poe" }),
        "Desktop/Other/01 - Hoot.wav": wav(1, { title: "Hoot" }),
      },
      async (dir) => {
        const desk = path.join(dir, "Desktop");
        const [album, other] = [path.join(desk, name), path.join(desk, "Other")];
        const cacheFile = path.join(dir, "cache.json");
        const lib = new MusicLibrary({ cacheFile });
        lib.setFolders([other, album]);
        await lib.idle();
        assert.deepEqual(lib.list().tracks.map((t) => t.title).sort(), ["Big Poe", "Hoot"]);
        const poe = lib.list().tracks.find((t) => t.title === "Big Poe")!;
        assert.equal(lib.file(poe.id), path.join(album, "01. Big Poe.flac"), "the path survives the emoji and brackets");
        // Moved into a folder of its own: the library still lists it, as missing; the other folder plays on.
        const moved = path.join(desk, "Tyler the Creator", name);
        fs.mkdirSync(path.dirname(moved));
        fs.renameSync(album, moved);
        await lib.rescan();
        assert.deepEqual(lib.list().folders, [other, album].map((f) => path.resolve(f)));
        assert.deepEqual(lib.list().missing, [path.resolve(album)]);
        assert.equal(lib.list().error, null);
        assert.deepEqual(lib.list().tracks.map((t) => t.title), ["Hoot"]);
        assert.ok(path.resolve(album) in JSON.parse(fs.readFileSync(cacheFile, "utf8")).roots, "its cached tags stay for when it's back");
        // Pointed at its new place: its songs are back.
        lib.setFolders([other, moved]);
        await lib.idle();
        assert.deepEqual(lib.list().missing, []);
        assert.deepEqual(lib.list().tracks.map((t) => t.title).sort(), ["Big Poe", "Hoot"]);
      },
    );
  });
});

describe("music library: hidden songs", () => {
  test("hidden songs stay out through rescans and restarts; the files are untouched; unhide brings them back", async () => {
    await withFiles(
      {
        "Album/01 - A.wav": wav(1, { title: "A", artist: "X", album: "Album", track: 1 }),
        "Album - Copy/01 - A.wav": wav(1, { title: "A", artist: "X", album: "Album", track: 1 }),
      },
      async (dir) => {
        const cacheFile = path.join(dir, "..", path.basename(dir) + "-cache.json");
        let changes = 0;
        const lib = new MusicLibrary({ cacheFile, onChange: () => changes++ });
        try {
          lib.setFolder(dir);
          await lib.idle();
          const copy = lib.list().tracks.find((t) => t.path.startsWith("Album - Copy/"))!;
          const before = changes;
          assert.equal(lib.hide([copy.id, "unknown"]), 1);
          assert.ok(changes > before, "pages are told");
          assert.deepEqual(lib.list().tracks.map((t) => t.path), ["Album/01 - A.wav"]);
          assert.equal(lib.list().hidden, 1);
          assert.equal(lib.file(copy.id), null, "not playable while hidden");
          assert.ok(fs.existsSync(path.join(dir, "Album - Copy", "01 - A.wav")));

          await lib.rescan();
          assert.equal(lib.list().tracks.length, 1, "still out after a rescan");
          const again = new MusicLibrary({ cacheFile });
          again.setFolder(dir);
          await again.idle();
          assert.equal(again.list().tracks.length, 1, "and after a restart");
          assert.equal(again.list().hidden, 1);

          again.showHidden();
          assert.equal(again.list().tracks.length, 2);
          assert.equal(again.list().hidden, 0);
        } finally {
          fs.rmSync(cacheFile, { force: true });
          fs.rmSync(cacheFile.replace(/\.json$/, ".hidden.json"), { force: true });
        }
      },
    );
  });
});
