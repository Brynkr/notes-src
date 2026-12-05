import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { MusicLibrary } from "../../server/music.ts";
import { readCover, readTags } from "../../server/musictags.ts";
import { oggCrc, validPatch, writeTags } from "../../server/musicwrite.ts";
import { tempDir } from "../helpers.ts";
import { flac, id3v1, id3v23, m4a, mp3Frames, opus, PNG, wav } from "../musicfiles.ts";

async function withFile(name: string, data: Buffer, fn: (file: string, dir: string) => Promise<void>): Promise<void> {
  const dir = await tempDir("notes-tagwrite-");
  try {
    const file = path.join(dir, name);
    fs.writeFileSync(file, data);
    await fn(file, dir);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith(".notes-tags")), [], "no temporary files left");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const u32be = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const atom = (type: string, ...body: Buffer[]) => Buffer.concat([u32be(8 + Buffer.concat(body).length), Buffer.from(type, "latin1"), ...body]);

/** The pages of an Ogg file: sequence number, whether the checksum is right, payload. */
function oggPages(b: Buffer) {
  const out: { seq: number; crcOk: boolean; payload: Buffer }[] = [];
  for (let pos = 0; pos < b.length; ) {
    assert.equal(b.toString("latin1", pos, pos + 4), "OggS");
    const n = b[pos + 26];
    const len = 27 + n + b.subarray(pos + 27, pos + 27 + n).reduce((a, s) => a + s, 0);
    const page = Buffer.from(b.subarray(pos, pos + len));
    const crc = page.readUInt32LE(22);
    page.writeUInt32LE(0, 22);
    out.push({ seq: page.readUInt32LE(18), crcOk: oggCrc(page) === crc, payload: page.subarray(27 + n) });
    pos += len;
  }
  return out;
}

describe("writing music tags", () => {
  test("MP3: edited fields change; other frames, the picture, track totals, ID3v1 and the audio stay", async () => {
    const audio = mp3Frames(20);
    const data = Buffer.concat([
      id3v23([["TIT2", "Old"], ["TPE1", "Wrong Name"], ["TPE2", "Wrong Name"], ["TALB", "Record"], ["TRCK", "3/12"], ["TCOM", "A Composer"]], PNG),
      audio,
      id3v1("Old", "Wrong Name", "Record", "1999", 3, 17),
    ]);
    await withFile("a.mp3", data, async (file) => {
      await writeTags(file, { artist: "Björk ★", albumArtist: "Björk ★", track: 4, year: 2001 });
      const t = await readTags(file);
      assert.deepEqual([t.title, t.artist, t.albumArtist, t.album, t.track, t.year], ["Old", "Björk ★", "Björk ★", "Record", 4, 2001]);
      assert.deepEqual((await readCover(file))?.data, PNG);
      const out = fs.readFileSync(file);
      assert.ok(out.includes("A Composer"), "a frame Notes doesn't show is kept");
      assert.ok(out.includes("4/12"), "the track total is kept");
      assert.ok(out.includes(audio), "the audio, byte for byte");
      const v1 = out.subarray(out.length - 128);
      assert.equal(v1.toString("latin1", 33, 46).replace(/\0+$/, ""), "Björk ?");
      assert.equal(v1.toString("latin1", 93, 97), "2001");
      // Cleared: gone from both tags, so nothing old shows through.
      await writeTags(file, { year: null, album: "" });
      const after = await readTags(file);
      assert.equal(after.year, undefined);
      assert.equal(after.album, undefined);
    });
  });

  test("MP3 with only ID3v1, or no tag at all: a new ID3v2 tag that keeps what was there", async () => {
    await withFile("b.mp3", Buffer.concat([mp3Frames(10), id3v1("Title", "Artist", "Album", "1980", 2, 8)]), async (file) => {
      await writeTags(file, { artist: "New" });
      const t = await readTags(file);
      assert.deepEqual([t.title, t.artist, t.album, t.year, t.track, t.genre], ["Title", "New", "Album", 1980, 2, "Jazz"]);
    });
    await withFile("c.mp3", mp3Frames(10), async (file) => {
      await writeTags(file, { title: "Named", disc: 2 });
      const t = await readTags(file);
      assert.deepEqual([t.title, t.disc], ["Named", 2]);
      assert.ok(fs.readFileSync(file).includes(mp3Frames(10)));
    });
  });

  test("MP3: ID3v2.2 is rewritten as 2.3; 2.4 stays 2.4", async () => {
    const f22 = (id: string, text: string) => Buffer.concat([Buffer.from(id), Buffer.from([0, 0, text.length + 1, 0]), Buffer.from(text, "latin1")]);
    const f24 = (id: string, text: string) => Buffer.concat([Buffer.from(id), Buffer.from([0, 0, 0, Buffer.byteLength(text) + 1, 0, 0, 3]), Buffer.from(text)]);
    const tag = (ver: number, body: Buffer) => Buffer.concat([Buffer.from("ID3"), Buffer.from([ver, 0, 0, 0, 0, 0, body.length]), body, mp3Frames(10)]);
    for (const [ver, body, want] of [[2, Buffer.concat([f22("TT2", "Two"), f22("TP1", "Old")]), 3], [4, Buffer.concat([f24("TIT2", "Two"), f24("TPE1", "Old")]), 4]] as const) {
      await withFile("d.mp3", tag(ver, body), async (file) => {
        await writeTags(file, { artist: "Né ★", year: 1977 });
        assert.equal(fs.readFileSync(file)[3], want);
        const t = await readTags(file);
        assert.deepEqual([t.title, t.artist, t.year], ["Two", "Né ★", 1977]);
      });
    }
  });

  test("FLAC: comments are replaced, others and the picture kept", async () => {
    await withFile("e.flac", flac(7, ["TITLE=One", "ARTIST=Old", "ALBUM ARTIST=Old", "COMPOSER=Kept"], PNG), async (file) => {
      await writeTags(file, { artist: "New", albumArtist: "New", genre: "Folk", track: 9 });
      const t = await readTags(file);
      assert.deepEqual([t.title, t.artist, t.albumArtist, t.genre, t.track, Math.round(t.duration!)], ["One", "New", "New", "Folk", 9, 7]);
      assert.deepEqual((await readCover(file))?.data, PNG);
      assert.ok(fs.readFileSync(file).includes("COMPOSER=Kept"));
    });
  });

  test("Opus: comments rewritten with right checksums; pages renumbered when the header grows or shrinks", async () => {
    await withFile("f.opus", opus(5, ["TITLE=One", "ARTIST=Old"], PNG), async (file) => {
      await writeTags(file, { artist: "New" });
      assert.equal((await readTags(file)).artist, "New");
      assert.deepEqual((await readCover(file))?.data, PNG);
    });
    // A picture too big for one page, then a much longer name: more header pages than before.
    await withFile("g.opus", opus(5, ["ARTIST=Old"]), async (file) => {
      const before = oggPages(fs.readFileSync(file));
      fs.writeFileSync(file, opus(5, ["ARTIST=Old", `COMMENT=${"x".repeat(64_800)}`]));
      await writeTags(file, { artist: "N".repeat(1000), title: "T".repeat(1000) });
      const pages = oggPages(fs.readFileSync(file));
      assert.equal(pages.length, before.length + 1);
      assert.deepEqual(pages.map((p) => p.seq), pages.map((_, i) => i));
      assert.deepEqual(pages.slice(1).map((p) => p.crcOk), pages.slice(1).map(() => true));
      assert.deepEqual(pages.at(-1)!.payload, before.at(-1)!.payload, "the audio");
      const t = await readTags(file);
      assert.equal(t.artist, "N".repeat(1000));
      assert.equal(Math.round(t.duration!), 5);
    });
  });

  test("Ogg Vorbis: the setup header that shares the comments' page is kept", async () => {
    const page = (flags: number, granule: bigint, seq: number, packets: Buffer[]) => {
      const lacing = packets.flatMap((p) => [...Array(Math.floor(p.length / 255)).fill(255), p.length % 255]);
      const h = Buffer.alloc(27);
      h.write("OggS");
      h[5] = flags;
      h.writeBigInt64LE(granule, 6);
      h.writeUInt32LE(99, 14);
      h.writeUInt32LE(seq, 18);
      h[26] = lacing.length;
      const out = Buffer.concat([h, Buffer.from(lacing), ...packets]);
      out.writeUInt32LE(oggCrc(out), 22);
      return out;
    };
    const ident = Buffer.alloc(30);
    ident.write("\x01vorbis", "latin1");
    ident.writeUInt32LE(44100, 12);
    const le = (n: number) => {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(n);
      return b;
    };
    const comments = Buffer.concat([Buffer.from("\x03vorbis", "latin1"), le(1), Buffer.from("v"), le(1), le(10), Buffer.from("ARTIST=Old"), Buffer.from([1])]);
    const setup = Buffer.concat([Buffer.from("\x05vorbis", "latin1"), Buffer.alloc(700, 3)]);
    const audio = Buffer.alloc(300, 9);
    await withFile("h.ogg", Buffer.concat([page(2, 0n, 0, [ident]), page(0, 0n, 1, [comments, setup]), page(4, 44100n * 3n, 2, [audio])]), async (file) => {
      await writeTags(file, { artist: "New" });
      const pages = oggPages(fs.readFileSync(file));
      assert.ok(pages.every((p) => p.crcOk));
      assert.ok(pages[1].payload.includes(setup));
      assert.deepEqual(pages[2].payload, audio);
      assert.equal((await readTags(file)).artist, "New");
    });
  });

  test("M4A: moov after the audio, and before it with the audio's offsets moved", async () => {
    await withFile("i.m4a", m4a(3, { title: "One", artist: "Old", album: "Record", track: 2 }, PNG), async (file) => {
      await writeTags(file, { artist: "A much longer artist name", albumArtist: "VA", disc: 1, track: 5, genre: "Pop", year: 2020 });
      const t = await readTags(file);
      assert.deepEqual([t.title, t.artist, t.albumArtist, t.disc, t.track, t.genre, t.year], ["One", "A much longer artist name", "VA", 1, 5, "Pop", 2020]);
      assert.deepEqual((await readCover(file))?.data, PNG);
      assert.ok(fs.readFileSync(file).includes(Buffer.from([0, 0, 0, 5, 0, 12])), "the track total is kept");
    });
    // moov first, with no tags at all yet: the chunk offset has to follow the audio.
    const ftyp = atom("ftyp", Buffer.from("M4A \0\0\0\0M4A mp42"));
    const mvhd = Buffer.alloc(100);
    mvhd.writeUInt32BE(1000, 12);
    mvhd.writeUInt32BE(2000, 16);
    const moov = (offset: number) => atom("moov", atom("mvhd", mvhd), atom("trak", atom("mdia", atom("minf", atom("stbl", atom("stco", u32be(0), u32be(1), u32be(offset)))))));
    const offset = ftyp.length + moov(0).length + 8;
    await withFile("j.m4a", Buffer.concat([ftyp, moov(offset), atom("mdat", Buffer.from("AUDIO-STARTS-HERE"))]), async (file) => {
      await writeTags(file, { artist: "Someone" });
      assert.equal((await readTags(file)).artist, "Someone");
      const out = fs.readFileSync(file);
      const at = out.readUInt32BE(out.indexOf("stco") + 12);
      assert.equal(out.toString("latin1", at, at + 17), "AUDIO-STARTS-HERE");
    });
  });

  test("WAV: INFO tags; an album artist of its own is refused", async () => {
    await withFile("k.wav", wav(1, { title: "Beep", artist: "Old" }), async (file) => {
      await writeTags(file, { artist: "New", albumArtist: "New", album: "Tests", year: 2024 });
      const t = await readTags(file);
      assert.deepEqual([t.title, t.artist, t.album, t.year, t.duration], ["Beep", "New", "Tests", 2024, 1]);
      const before = fs.readFileSync(file);
      await assert.rejects(writeTags(file, { albumArtist: "Other" }), /album artist/);
      assert.deepEqual(fs.readFileSync(file), before);
    });
  });

  test("a damaged or unknown file is left exactly as it was", async () => {
    const broken = Buffer.concat([Buffer.from("ID3"), Buffer.from([3, 0, 0, 0, 0, 0, 20]), Buffer.from("TIT2"), u32be(5000), Buffer.alloc(12), mp3Frames(3)]);
    for (const [name, data] of [["l.mp3", broken], ["m.aac", Buffer.alloc(500, 1)], ["n.flac", Buffer.from("not music at all")]] as const) {
      await withFile(name, data, async (file) => {
        await assert.rejects(writeTags(file, { artist: "X" }), /left alone|can't edit/);
        assert.deepEqual(fs.readFileSync(file), data);
      });
    }
  });

  test("a file that is open (being played) can still be edited; a read-only one can't", async () => {
    await withFile("o.mp3", Buffer.concat([id3v23([["TPE1", "Old"]]), mp3Frames(10)]), async (file) => {
      const stream = fs.createReadStream(file, { highWaterMark: 16 });
      await new Promise((r) => stream.once("readable", r));
      await writeTags(file, { artist: "While playing" });
      stream.destroy();
      assert.equal((await readTags(file)).artist, "While playing");
      fs.chmodSync(file, 0o444);
      if (process.getuid?.() !== 0) await assert.rejects(writeTags(file, { artist: "No" }), /read-only/);
      fs.chmodSync(file, 0o644);
    });
  });

  test("patches from outside are checked", () => {
    assert.deepEqual(validPatch({ artist: "  A\u0000B ", year: null, path: "/etc/passwd" }), { artist: "A B", year: null });
    for (const bad of [{}, { artist: 3 }, { year: 12 }, { track: -1 }, { disc: 1.5 }, { title: "x".repeat(2000) }, null]) assert.throws(() => validPatch(bad));
  });

  test("the library: edited songs show at once and after a restart; failures are listed", async () => {
    await withFile("p.mp3", Buffer.concat([id3v23([["TPE1", "Old"], ["TIT2", "P"]]), mp3Frames(10)]), async (_file, dir) => {
      const cache = path.join(dir, "cache", "lib.json");
      const changes: number[] = [];
      const lib = new MusicLibrary({ cacheFile: cache, onChange: (v) => changes.push(v) });
      lib.setFolder(dir);
      await lib.idle();
      const { id } = lib.list().tracks[0];
      const version = lib.list().version;
      const r = await lib.editTags([{ id, tags: { artist: "New" } }, { id: "nope", tags: { artist: "New" } }]);
      assert.deepEqual([r.tracks[0].artist, r.tracks[0].albumArtist, r.tracks[0].id], ["New", "New", id]);
      assert.deepEqual(r.failed.map((f) => f.id), ["nope"]);
      assert.equal(lib.list().tracks[0].artist, "New");
      assert.ok(r.version > version && changes.at(-1) === r.version);
      assert.equal(JSON.parse(lib.listJson().body).tracks[0].artist, "New");
      const again = new MusicLibrary({ cacheFile: cache });
      again.setFolder(dir);
      await again.idle();
      assert.equal(again.list().tracks[0].artist, "New");
    });
  });
});
