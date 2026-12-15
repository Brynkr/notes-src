import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { MusicLibrary } from "../../server/music.ts";
import { readCover, readTags } from "../../server/musictags.ts";
import { oggCrc, recoverTagEdits, swapIn, tagEditNames, validPatch, writeTags } from "../../server/musicwrite.ts";
import { tempDir } from "../helpers.ts";
import { flac, id3Tag, id3Text, id3v1, id3v23, m4a, mp3Frames, opus, PNG, wav } from "../musicfiles.ts";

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

/** The ID3v2.3 or 2.4 tag at the start of `b`, read strictly by its version's rules: every frame, then nothing but padding. */
function id3Frames(b: Buffer): { version: number; flags: number; frames: { id: string; body: Buffer }[] } {
  assert.equal(b.toString("latin1", 0, 3), "ID3");
  const version = b[3];
  assert.ok(version === 3 || version === 4);
  const syncsafe = (o: number) => {
    for (let i = 0; i < 4; i++) assert.ok(b[o + i] < 0x80, "a syncsafe size");
    return (b[o] << 21) | (b[o + 1] << 14) | (b[o + 2] << 7) | b[o + 3];
  };
  const end = 10 + syncsafe(6);
  const frames: { id: string; body: Buffer }[] = [];
  let pos = 10;
  while (pos + 10 <= end && b[pos] !== 0) {
    const len: number = version === 4 ? syncsafe(pos + 4) : b.readUInt32BE(pos + 4);
    assert.ok(pos + 10 + len <= end, "the frame fits in the tag");
    frames.push({ id: b.toString("latin1", pos, pos + 4), body: b.subarray(pos + 10, pos + 10 + len) });
    pos += 10 + len;
  }
  assert.ok(b.subarray(pos, end).every((x) => x === 0), "only padding after the frames");
  return { version, flags: b[5], frames };
}

/** A tag header around `body`, for tags no builder would make. */
const rawTag = (version: number, body: Buffer, flags = 0) =>
  Buffer.concat([Buffer.from("ID3"), Buffer.from([version, 0, flags, (body.length >> 21) & 0x7f, (body.length >> 14) & 0x7f, (body.length >> 7) & 0x7f, body.length & 0x7f]), body]);

/** What each ID3v2.2 frame is called from 2.3 on (the spec's names, then iTunes's own), where the body is laid out the same. */
const V22_NAMES: [string, string][] = (
  "BUF RBUF, CNT PCNT, COM COMM, CRA AENC, ETC ETCO, EQU EQUA, GEO GEOB, IPL IPLS, MCI MCDI, MLL MLLT, POP POPM, REV RVRB, RVA RVAD, SLT SYLT, STC SYTC, " +
  "TAL TALB, TBP TBPM, TCM TCOM, TCO TCON, TCR TCOP, TDA TDAT, TDY TDLY, TEN TENC, TFT TFLT, TIM TIME, TKE TKEY, TLA TLAN, TLE TLEN, TMT TMED, TOA TOPE, " +
  "TOF TOFN, TOL TOLY, TOR TORY, TOT TOAL, TP1 TPE1, TP2 TPE2, TP3 TPE3, TP4 TPE4, TPA TPOS, TPB TPUB, TRC TSRC, TRD TRDA, TRK TRCK, TSI TSIZ, TSS TSSE, " +
  "TT1 TIT1, TT2 TIT2, TT3 TIT3, TXT TEXT, TXX TXXX, TYE TYER, UFI UFID, ULT USLT, WAF WOAF, WAR WOAR, WAS WOAS, WCM WCOM, WCP WCOP, WPB WPUB, WXX WXXX, " +
  "TCP TCMP, TS2 TSO2, TSA TSOA, TSC TSOC, TSP TSOP, TST TSOT, PCS PCST, TCT TCAT, TDR TDRL, TDS TDES, TID TGID, WFD WFED, MVN MVNM, MVI MVIN, GP1 GRP1"
)
  .split(", ")
  .map((p) => p.split(" ") as [string, string]);

describe("writing music tags: nothing is dropped", () => {
  const picture = (...head: (string | number[])[]) => Buffer.concat([...head.map((h) => Buffer.from(h as string, "latin1")), PNG]);

  test("MP3: an ID3v2.2 tag's compilation flag, sort names, comment and picture come through an edit under their later names", async () => {
    const frames: [string, Buffer][] = [
      ["TT2", id3Text("Song")], ["TP1", id3Text("Artist")], ["TCP", id3Text("1")], ["TSP", id3Text("Artist, The")], ["TSA", id3Text("Album, The")],
      ["TS2", id3Text("Various")], ["TST", id3Text("Song, A")], ["TSC", id3Text("Composer, A")], ["TCM", id3Text("Composer")],
      ["COM", Buffer.from("\0eng\0A comment", "latin1")], ["PIC", picture([0], "PNG", [3, 0])],
    ];
    await withFile("q.mp3", Buffer.concat([id3Tag(2, frames), mp3Frames(20)]), async (file) => {
      await writeTags(file, { title: "Song 2" });
      const tag = id3Frames(fs.readFileSync(file));
      assert.equal(tag.version, 3);
      assert.deepEqual(tag.frames.map((f) => f.id), ["TIT2", "TPE1", "TCMP", "TSOP", "TSOA", "TSO2", "TSOT", "TSOC", "TCOM", "COMM", "APIC"]);
      for (let i = 1; i < 10; i++) assert.deepEqual(tag.frames[i].body, frames[i][1], `${frames[i][0]}, byte for byte`);
      assert.deepEqual(await readCover(file), { mime: "image/png", data: PNG });
      const t = await readTags(file);
      assert.deepEqual([t.title, t.artist], ["Song 2", "Artist"]);
    });
  });

  test("MP3: every ID3v2.2 frame with a later name is carried; a tag with one that has none is refused", async () => {
    const body = (id: string) => (id[0] === "T" ? id3Text(`text of ${id}`) : Buffer.from(`\0body of ${id}`, "latin1"));
    const frames = V22_NAMES.map(([id]): [string, Buffer] => [id, body(id)]);
    await withFile("r.mp3", Buffer.concat([id3Tag(2, frames), mp3Frames(20)]), async (file) => {
      await writeTags(file, { title: "New" });
      const tag = id3Frames(fs.readFileSync(file));
      assert.deepEqual(tag.frames.map((f) => f.id), V22_NAMES.map(([, to]) => to));
      for (const [i, f] of tag.frames.entries()) if (f.id !== "TIT2") assert.deepEqual(f.body, frames[i][1], f.id);
    });
    // CRM (an encrypted frame) and LNK (its body changed shape) have no safe later form; XYZ is nobody's.
    for (const id of ["CRM", "LNK", "XYZ"]) {
      const data = Buffer.concat([id3Tag(2, [["TT2", id3Text("Song")], [id, Buffer.from("\0something", "latin1")], ["TP1", id3Text("Artist")]]), mp3Frames(20)]);
      await withFile("s.mp3", data, async (file) => {
        await assert.rejects(writeTags(file, { title: "New" }), new RegExp(`${id}.*left alone`));
        assert.deepEqual(fs.readFileSync(file), data);
      });
    }
  });

  test("MP3: an ID3v2.2 picture keeps its kind, and one of a kind Notes doesn't know is refused", async () => {
    for (const [format, mime] of [["JPG", "image/jpeg"], ["GIF", "image/gif"], ["png", "image/png"]]) {
      await withFile("t.mp3", Buffer.concat([id3Tag(2, [["TT2", id3Text("Song")], ["PIC", picture([0], format, [3, 0])]]), mp3Frames(20)]), async (file) => {
        await writeTags(file, { artist: "Someone" });
        assert.deepEqual(await readCover(file), { mime, data: PNG });
      });
    }
    const data = Buffer.concat([id3Tag(2, [["TT2", id3Text("Song")], ["PIC", picture([0], "XPM", [3, 0])]]), mp3Frames(20)]);
    await withFile("u.mp3", data, async (file) => {
      await assert.rejects(writeTags(file, { artist: "Someone" }), /left alone/);
      assert.deepEqual(fs.readFileSync(file), data);
    });
  });

  // A 300-byte picture frame: the PNG, then filler.
  const bigPicture = () => Buffer.from(Buffer.concat([picture([0], "image/png\0", [3, 0]), Buffer.alloc(300, 0x41)]).subarray(0, 300));

  test("MP3: an ID3v2.4 tag with plain frame sizes (old iTunes) keeps its picture and the frames after it", async () => {
    // Plain, 300 is 00 00 01 2C; read as syncsafe that is 172.
    for (const landsOnZero of [true, false]) {
      const pic = bigPicture();
      pic[172] = landsOnZero ? 0 : 0xfe; // the byte the misread size lands on
      const frames: [string, Buffer][] = [["TIT2", id3Text("Song")], ["APIC", pic], ["TALB", id3Text("The Album")], ["TPE1", id3Text("The Artist")]];
      await withFile("v.mp3", Buffer.concat([id3Tag(4, frames, { plainSizes: true, padding: 64 }), mp3Frames(20)]), async (file) => {
        await writeTags(file, { title: "Song 2" });
        const tag = id3Frames(fs.readFileSync(file));
        assert.equal(tag.version, 4);
        assert.deepEqual(tag.frames.map((f) => f.id), ["TIT2", "APIC", "TALB", "TPE1"]);
        assert.deepEqual(tag.frames[1].body, pic);
        const t = await readTags(file);
        assert.deepEqual([t.title, t.album, t.artist, t.cover], ["Song 2", "The Album", "The Artist", true]);
      });
    }
  });

  test("MP3: a proper ID3v2.4 tag is read by its own rule even where the plain reading would also fit", async () => {
    // 300 as syncsafe is 00 00 02 2C, which read plainly is 556: still inside the padding.
    const pic = bigPicture();
    await withFile("w.mp3", Buffer.concat([id3Tag(4, [["TIT2", id3Text("Song")], ["APIC", pic]], { padding: 1024 }), mp3Frames(20)]), async (file) => {
      await writeTags(file, { artist: "Someone" });
      const tag = id3Frames(fs.readFileSync(file));
      assert.deepEqual(tag.frames.map((f) => [f.id, f.body.length]), [["TIT2", 5], ["APIC", 300], ["TPE1", 8]]);
      assert.deepEqual(tag.frames[1].body, pic);
    });
  });

  test("MP3: a tag whose frames don't run cleanly to the padding is refused, not cut short", async () => {
    const ss = (n: number) => Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);
    const frame = (id: string, body: Buffer, size: Buffer) => Buffer.concat([Buffer.from(id), size, Buffer.alloc(2), body]);
    const title = (size: (n: number) => Buffer) => frame("TIT2", id3Text("Song"), size(5));
    const album = (size: (n: number) => Buffer) => frame("TALB", id3Text("Album"), size(6));
    const big = Buffer.alloc(300, 0x41);
    const cases: [string, Buffer][] = [
      ["2.3, a frame after the padding starts", rawTag(3, Buffer.concat([title(u32be), Buffer.alloc(12), album(u32be), Buffer.alloc(8)]))],
      ["2.3, junk in the padding", rawTag(3, Buffer.concat([title(u32be), Buffer.alloc(20), Buffer.from([7]), Buffer.alloc(20)]))],
      ["2.3, a few stray bytes at the end", rawTag(3, Buffer.concat([title(u32be), Buffer.from("TAL")]))],
      ["2.3, sizes written syncsafe", rawTag(3, Buffer.concat([frame("APIC", big, ss(300)), album(ss), Buffer.alloc(16)]))],
      ["2.2, a frame after the padding starts", rawTag(2, Buffer.concat([Buffer.from("TT2\0\0\x05\0Song", "latin1"), Buffer.alloc(9), Buffer.from("TP1\0\0\x05\0Name", "latin1")]))],
      // Neither way of reading the sizes takes the whole tag in.
      ["2.4, plain and syncsafe sizes mixed", rawTag(4, Buffer.concat([frame("APIC", big, u32be(300)), frame("GEOB", big, ss(300)), Buffer.alloc(32)]))],
      ["2.4, a size that is wrong either way", rawTag(4, Buffer.concat([title(ss), frame("APIC", big, u32be(290)), album(ss)]))],
    ];
    for (const [what, tag] of cases) {
      const data = Buffer.concat([tag, mp3Frames(20)]);
      await withFile("x.mp3", data, async (file) => {
        await assert.rejects(writeTags(file, { title: "New" }), /left alone/, what);
        assert.deepEqual(fs.readFileSync(file), data, what);
      });
    }
  });

  test("MP3: an ID3v2.4 tag marked unsynchronised as a whole stays marked, its frames as they were", async () => {
    // FF 00 in the picture: a reader that goes by the tag's flag takes the 00 out, one that goes by the frame's own doesn't. Each must see what it saw before.
    const pic = Buffer.concat([picture([0], "image/png\0", [3, 0]), Buffer.from([0xff, 0x00, 0xff, 0x00, 0x41])]);
    await withFile("y.mp3", Buffer.concat([id3Tag(4, [["TIT2", id3Text("Song")], ["APIC", pic]], { flags: 0x80 }), mp3Frames(20)]), async (file) => {
      await writeTags(file, { artist: "ÿÿ" });
      const tag = id3Frames(fs.readFileSync(file));
      assert.equal(tag.flags, 0x80);
      assert.deepEqual(tag.frames.map((f) => f.id), ["TIT2", "APIC", "TPE1"]);
      assert.deepEqual(tag.frames[1].body, pic);
      assert.ok(!tag.frames[2].body.includes(0xff), "nothing in the new frame for unsynchronisation to change");
      assert.equal((await readTags(file)).artist, "ÿÿ");
    });
  });

  test("WAV: stray bytes after the last chunk are kept", async () => {
    await withFile("z.wav", Buffer.concat([wav(1, { title: "Beep" }), Buffer.from([1, 2, 3])]), async (file) => {
      await writeTags(file, { artist: "New" });
      const out = fs.readFileSync(file);
      assert.deepEqual(out.subarray(out.length - 3), Buffer.from([1, 2, 3]));
      const t = await readTags(file);
      assert.deepEqual([t.title, t.artist, t.duration], ["Beep", "New", 1]);
    });
  });

  test("MP3: an ID3v2.3 tag unsynchronised as a whole is written plainly, its frames as they really are", async () => {
    const pic = Buffer.concat([picture([0], "image/png\0", [3, 0]), Buffer.from([0xff, 0xe0, 0xff, 0x00, 0x41, 0xff])]);
    const plain = id3Tag(3, [["TIT2", id3Text("Song")], ["APIC", pic], ["TALB", id3Text("Album")]]).subarray(10);
    const coded: number[] = [];
    plain.forEach((x, i) => coded.push(...(x === 0xff && (i + 1 === plain.length || plain[i + 1] === 0 || plain[i + 1] >= 0xe0) ? [x, 0] : [x])));
    assert.ok(coded.length > plain.length);
    await withFile("un.mp3", Buffer.concat([rawTag(3, Buffer.from(coded), 0x80), mp3Frames(20)]), async (file) => {
      await writeTags(file, { artist: "Someone" });
      const tag = id3Frames(fs.readFileSync(file));
      assert.deepEqual([tag.version, tag.flags], [3, 0]);
      assert.deepEqual(tag.frames.map((f) => f.id), ["TIT2", "APIC", "TALB", "TPE1"]);
      assert.deepEqual(tag.frames[1].body, pic);
      const t = await readTags(file);
      assert.deepEqual([t.title, t.album, t.artist], ["Song", "Album", "Someone"]);
    });
  });

  test("M4A: an end-of-list mark after the tags stays; a tag hidden behind one is refused", async () => {
    const item = (type: string, text: string) => atom(type, atom("data", u32be(1), Buffer.alloc(4), Buffer.from(text)));
    const mvhd = Buffer.alloc(100);
    mvhd.writeUInt32BE(1000, 12);
    mvhd.writeUInt32BE(2000, 16);
    const file = (...ilst: Buffer[]) =>
      Buffer.concat([atom("ftyp", Buffer.from("M4A \0\0\0\0M4A mp42")), atom("mdat", Buffer.alloc(500)), atom("moov", atom("mvhd", mvhd), atom("udta", atom("meta", Buffer.alloc(4), atom("ilst", ...ilst))))]);
    await withFile("end.m4a", file(item("©nam", "One"), item("©ART", "Old"), Buffer.alloc(11)), async (name) => {
      await writeTags(name, { artist: "New" });
      const out = fs.readFileSync(name);
      const at = out.indexOf("ilst") - 4;
      const ilst = out.subarray(at, at + out.readUInt32BE(at));
      assert.deepEqual(ilst.subarray(ilst.length - 11), Buffer.alloc(11));
      assert.notEqual(ilst[ilst.length - 12], 0);
      const t = await readTags(name);
      assert.deepEqual([t.title, t.artist], ["One", "New"]);
    });
    const data = file(item("©nam", "One"), Buffer.alloc(8), item("©wrt", "Hidden"));
    await withFile("hidden.m4a", data, async (name) => {
      await assert.rejects(writeTags(name, { artist: "New" }), /left alone/);
      assert.deepEqual(fs.readFileSync(name), data);
    });
  });

  test("WAV: padding at the end of the tag list is fine; anything else there is refused", async () => {
    const le = (n: number) => {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(n);
      return b;
    };
    const chunk = (id: string, body: Buffer) => Buffer.concat([Buffer.from(id), le(body.length), body, Buffer.alloc(body.length & 1)]);
    const fmt = Buffer.concat([Buffer.from([1, 0, 1, 0]), le(8000), le(16000), Buffer.from([2, 0, 16, 0])]);
    const file = (extra: Buffer) => {
      const body = Buffer.concat([Buffer.from("WAVE"), chunk("fmt ", fmt), chunk("LIST", Buffer.concat([Buffer.from("INFO"), chunk("INAM", Buffer.from("Beep\0\0")), extra])), chunk("data", Buffer.alloc(16000))]);
      return Buffer.concat([Buffer.from("RIFF"), le(body.length), body]);
    };
    await withFile("pad.wav", file(Buffer.alloc(4)), async (name) => {
      await writeTags(name, { artist: "New" });
      const t = await readTags(name);
      assert.deepEqual([t.title, t.artist, t.duration], ["Beep", "New", 1]);
    });
    const data = file(Buffer.from("what"));
    await withFile("junk.wav", data, async (name) => {
      await assert.rejects(writeTags(name, { artist: "New" }), /left alone/);
      assert.deepEqual(fs.readFileSync(name), data);
    });
  });

  test("FLAC: bytes after the last comment in its block are kept", async () => {
    const plain = flac(7, ["TITLE=One", "ARTIST=Old"]);
    const at = 4 + 4 + 34; // the comment block's header, after "fLaC" and STREAMINFO
    const end = at + 4 + plain.readUIntBE(at + 1, 3);
    const data = Buffer.concat([plain.subarray(0, end), Buffer.from("EXTRA"), plain.subarray(end)]);
    data.writeUIntBE(end - at - 4 + 5, at + 1, 3);
    await withFile("tail.flac", data, async (file) => {
      await writeTags(file, { artist: "New" });
      const out = fs.readFileSync(file);
      const len = out.readUIntBE(at + 1, 3);
      assert.equal(out.toString("latin1", at + 4 + len - 5, at + 4 + len), "EXTRA");
      const t = await readTags(file);
      assert.deepEqual([t.title, t.artist, Math.round(t.duration!)], ["One", "New", 7]);
    });
  });

  test("Ogg Vorbis: padding after the comments goes; anything else after them is refused", async () => {
    const le = (n: number) => {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(n);
      return b;
    };
    const page = (flags: number, granule: bigint, seq: number, packets: Buffer[]) => {
      const h = Buffer.alloc(27);
      h.write("OggS");
      h[5] = flags;
      h.writeBigInt64LE(granule, 6);
      h.writeUInt32LE(7, 14);
      h.writeUInt32LE(seq, 18);
      h[26] = packets.length;
      const out = Buffer.concat([h, Buffer.from(packets.map((p) => p.length)), ...packets]);
      out.writeUInt32LE(oggCrc(out), 22);
      return out;
    };
    const ident = Buffer.alloc(30);
    ident.write("\x01vorbis", "latin1");
    ident.writeUInt32LE(44100, 12);
    const setup = Buffer.concat([Buffer.from("\x05vorbis", "latin1"), Buffer.alloc(100, 3)]);
    const file = (after: Buffer) => {
      const comments = Buffer.concat([Buffer.from("\x03vorbis", "latin1"), le(1), Buffer.from("v"), le(1), le(10), Buffer.from("ARTIST=Old"), Buffer.from([1]), after]);
      return Buffer.concat([page(2, 0n, 0, [ident]), page(0, 0n, 1, [comments, setup]), page(4, 44100n * 3n, 2, [Buffer.alloc(200, 9)])]);
    };
    await withFile("pad.ogg", file(Buffer.alloc(40)), async (name) => {
      await writeTags(name, { artist: "New" });
      assert.equal((await readTags(name)).artist, "New");
      assert.ok(fs.readFileSync(name).includes(setup));
    });
    const data = file(Buffer.from("something else"));
    await withFile("more.ogg", data, async (name) => {
      await assert.rejects(writeTags(name, { artist: "New" }), /left alone/);
      assert.deepEqual(fs.readFileSync(name), data);
    });
  });

  test("two edits of one file at once: one is refused, nothing is left behind", async () => {
    await withFile("both.mp3", Buffer.concat([id3v23([["TIT2", "Song"], ["TPE1", "Artist"]]), mp3Frames(20)]), async (file) => {
      const r = await Promise.allSettled([writeTags(file, { title: "A" }), writeTags(file, { artist: "B" })]);
      assert.equal(r[0].status, "fulfilled");
      assert.match(String((r[1] as PromiseRejectedResult).reason?.message), /already being edited/);
      const t = await readTags(file);
      assert.deepEqual([t.title, t.artist], ["A", "Artist"]);
      await writeTags(file, { artist: "B" });
      assert.equal((await readTags(file)).artist, "B");
    });
  });
});

describe("writing music tags: the swap, and what a crash leaves", () => {
  const refuse = (code: string) => Promise.reject(Object.assign(new Error(`${code}: rename`), { code }));
  const pause = async () => undefined;
  const hourAgo = Date.now() - 3_600_000;
  const leftovers = (dir: string) => fs.readdirSync(dir).filter((n) => n.startsWith(".notes-tags")).sort();
  const song = (title: string, frames = 100) => Buffer.concat([id3v23([["TIT2", title], ["TPE1", "Artist"]]), mp3Frames(frames)]);
  /** A file as an edit an hour ago (or just now) would have left it. */
  const put = (file: string, data: Buffer | string, fresh = false) => {
    fs.writeFileSync(file, data);
    if (!fresh) fs.utimesSync(file, new Date(hourAgo), new Date(hourAgo));
    return path.basename(file);
  };

  test("a file another program holds (Windows): the old one steps aside for the new one, and comes back if the new one can't go in", async () => {
    const dir = await tempDir("notes-tagswap-");
    try {
      const file = path.join(dir, "Song.mp3");
      const { tmp, aside } = tagEditNames(file);
      assert.ok(aside);
      const start = () => {
        fs.rmSync(aside, { force: true });
        fs.writeFileSync(file, "old");
        fs.writeFileSync(tmp, "new");
      };
      const real = async (a: string, b: string) => fs.renameSync(a, b);
      // Writing over it is refused; moving it away isn't.
      start();
      await swapIn(tmp, file, aside, { pause, rename: (a, b) => (b === file && fs.existsSync(file) ? refuse("EPERM") : real(a, b)) });
      assert.equal(fs.readFileSync(file, "utf8"), "new");
      assert.deepEqual(fs.readdirSync(dir), ["Song.mp3"]);
      // The new file can't be moved at all: the original is back under its name.
      start();
      await assert.rejects(swapIn(tmp, file, aside, { pause, rename: (a, b) => (a === tmp ? refuse("EBUSY") : real(a, b)) }), /has the file open \(EBUSY\)/);
      assert.equal(fs.readFileSync(file, "utf8"), "old");
      assert.deepEqual(fs.readdirSync(dir).sort(), [path.basename(tmp), "Song.mp3"].sort());
      // It stepped aside, and then nothing may take the name, not even the original: it waits under the other name, and the error says which.
      start();
      await assert.rejects(swapIn(tmp, file, aside, { pause, rename: (a, b) => (b === file ? refuse("EPERM") : real(a, b)) }), (err: Error) => {
        assert.ok(err.message.includes(path.basename(aside)) && /is safe/.test(err.message), err.message);
        return true;
      });
      assert.equal(fs.readFileSync(aside, "utf8"), "old");
      assert.ok(!fs.existsSync(file));
      // The next look at the folder puts it back (the new copy, which writeTags removes, is gone by then).
      fs.rmSync(tmp);
      assert.deepEqual(await recoverTagEdits(dir), { restored: ["Song.mp3"], removed: [] });
      assert.equal(fs.readFileSync(file, "utf8"), "old");
      assert.deepEqual(fs.readdirSync(dir), ["Song.mp3"]);
      // An error that isn't "someone has it open": not retried, nothing moved.
      start();
      let calls = 0;
      await assert.rejects(swapIn(tmp, file, aside, { pause, rename: () => (calls++, refuse("EIO")) }), { code: "EIO" });
      assert.equal(calls, 1);
      assert.equal(fs.readFileSync(file, "utf8"), "old");
      // The same after it has stepped aside: it comes back first.
      await assert.rejects(swapIn(tmp, file, aside, { pause, rename: (a, b) => (a !== tmp ? real(a, b) : fs.existsSync(file) ? refuse("EPERM") : refuse("EIO")) }), { code: "EIO" });
      assert.equal(fs.readFileSync(file, "utf8"), "old");
      assert.ok(!fs.existsSync(aside));
      // With no name to step aside to (a very long file name) only the plain way is tried.
      await assert.rejects(swapIn(tmp, file, null, { pause, rename: (a, b) => (b === file ? refuse("EPERM") : real(a, b)) }), /has the file open/);
      assert.equal(fs.readFileSync(file, "utf8"), "old");
      assert.deepEqual(fs.readdirSync(dir).sort(), [path.basename(tmp), "Song.mp3"].sort());
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("after a crash: a song left under its step-aside name goes back, old temporary files go, and nothing that may be a song's only copy does", async () => {
    const dir = await tempDir("notes-tagcrash-");
    try {
      const names = (name: string, at = hourAgo) => tagEditNames(path.join(dir, name), at) as { tmp: string; aside: string };
      const gone: string[] = [];
      const stay: string[] = [];
      // a: the crash came between the two renames. The original is only under its step-aside name; the new copy is beside it.
      const a = put(names("a.mp3").aside, song("A"));
      gone.push(put(names("a.mp3").tmp, song("A edited")));
      // b: the crash came after the new file went in. The step-aside copy is a spare.
      put(path.join(dir, "b.mp3"), song("B edited"));
      gone.push(put(names("b.mp3").aside, song("B")));
      // c: something of another length is under the song's name. d: something that isn't audio. Their step-aside copies stay.
      put(path.join(dir, "c.mp3"), song("Not C", 300));
      stay.push(put(names("c.mp3").aside, song("C")));
      put(path.join(dir, "d.mp3"), "");
      stay.push(put(names("d.mp3").aside, song("D")));
      // e: an old half-written copy goes. f: one from just now stays (another Notes may be writing it). g: as b, but just now.
      put(path.join(dir, "e.mp3"), song("E"));
      gone.push(put(names("e.mp3").tmp, song("E").subarray(0, 500)));
      put(path.join(dir, "f.mp3"), song("F"));
      stay.push(put(names("f.mp3", Date.now()).tmp, song("F").subarray(0, 500), true));
      put(path.join(dir, "g.mp3"), song("G edited"));
      stay.push(put(names("g.mp3", Date.now()).aside, song("G"), true));
      // h: an old name on a copy still being written (its time is new).
      stay.push(put(names("h.mp3").tmp, "half", true));
      // Names from before the song's name was in them: a step-aside file can't say whose it is, so it and its pair stay. A lone copy goes.
      stay.push(put(path.join(dir, ".notes-tags-4242-abc123.mp3.old"), song("Whose?")));
      stay.push(put(path.join(dir, ".notes-tags-4242-abc123.mp3"), song("Whose? edited")));
      stay.push(put(path.join(dir, ".notes-tags-4244-abc125.old"), song("No extension")));
      gone.push(put(path.join(dir, ".notes-tags-4243-abc124.flac"), "half"));
      // Not ours, whatever they look like.
      stay.push(put(path.join(dir, ".notes-tags-readme.txt"), "mine"));
      stay.push(put(path.join(dir, ".notes-tagsfile.mp3"), "mine"));
      stay.push(put(path.join(dir, ".notes-tags-12-zz.mp3.bak"), "mine"));
      fs.mkdirSync(names("i.mp3").tmp);
      stay.push(path.basename(names("i.mp3").tmp));

      const r = await recoverTagEdits(dir);
      assert.deepEqual(r.restored, ["a.mp3"]);
      assert.deepEqual(r.removed.sort(), gone.sort());
      assert.equal((await readTags(path.join(dir, "a.mp3"))).title, "A", "the original, not the copy that was never swapped in");
      assert.ok(!fs.existsSync(path.join(dir, a)));
      assert.deepEqual(leftovers(dir), stay.sort());
      assert.equal((await readTags(names("c.mp3").aside)).title, "C");
      assert.equal((await readTags(names("d.mp3").aside)).title, "D");
      assert.deepEqual(fs.readdirSync(dir).filter((n) => !n.startsWith(".")).sort(), ["a.mp3", "b.mp3", "c.mp3", "d.mp3", "e.mp3", "f.mp3", "g.mp3"]);
      // Again: nothing more to do.
      assert.deepEqual(await recoverTagEdits(dir), { restored: [], removed: [] });
      assert.deepEqual(await recoverTagEdits(path.join(dir, "no such folder")), { restored: [], removed: [] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the next edit in the folder, or of the song itself, brings a stepped-aside song back", async () => {
    const dir = await tempDir("notes-tagcrash-");
    try {
      // Another song of the album is edited.
      fs.mkdirSync(path.join(dir, "one"));
      const lost = path.join(dir, "one", "Lost.mp3");
      put(tagEditNames(lost, hourAgo).aside!, song("Lost"));
      put(path.join(dir, "one", "Other.mp3"), song("Other"));
      await writeTags(path.join(dir, "one", "Other.mp3"), { artist: "New" });
      assert.equal((await readTags(lost)).title, "Lost");
      assert.deepEqual(fs.readdirSync(path.join(dir, "one")).sort(), ["Lost.mp3", "Other.mp3"]);
      // The song itself is edited (the library still lists it), in a folder looked at a moment ago.
      const gone = path.join(dir, "one", "Gone ★.mp3");
      put(tagEditNames(gone, hourAgo).aside!, song("Gone"));
      await writeTags(gone, { artist: "New" });
      const t = await readTags(gone);
      assert.deepEqual([t.title, t.artist], ["Gone", "New"]);
      assert.deepEqual(fs.readdirSync(path.join(dir, "one")).sort(), ["Gone ★.mp3", "Lost.mp3", "Other.mp3"]);
      // A song that is simply gone is still an error.
      await assert.rejects(writeTags(path.join(dir, "one", "Never.mp3"), { artist: "New" }), { code: "ENOENT" });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("temporary names carry the song's name, unless that would make too long a name", () => {
    const file = path.join("x", "Song ★.flac");
    const a = tagEditNames(file, 1_000_000);
    assert.match(path.basename(a.tmp), /^\.notes-tags-\d+-[0-9a-z]+-Song ★\.flac$/);
    assert.equal(a.aside, `${a.tmp}.old`);
    assert.notEqual(tagEditNames(file).tmp, tagEditNames(file).tmp);
    for (const name of [`${"é".repeat(120)}.mp3`, "Song.mp3.old"]) {
      const short = tagEditNames(path.join("x", name));
      assert.match(path.basename(short.tmp), /^\.notes-tags-\d+-[0-9a-z]+\.(mp3|old)$/);
      assert.equal(short.aside, null);
    }
  });
});
