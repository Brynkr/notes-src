import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { readBookExtras } from "../../server/audiobooktags.ts";
import { atoms, readCover, readMoov, readTags, type Source } from "../../server/musictags.ts";
import { m4b } from "../audiobookfiles.ts";
import { tempDir } from "../helpers.ts";

const atom = (type: string, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8, 0);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
};

/**
 * A book as a long one is on disk: the small generated file, with an audio track
 * added whose sample tables are megabytes (an entry per audio packet). The moov
 * atom is last in the generated file, so growing it moves nothing else.
 */
function longBook(picture: Buffer, tableBytes: number, opts: { plainMeta?: boolean } = {}): { file: Buffer; moovSize: number } {
  const small = m4b(3600, { title: "The Long Book", artist: "A. Writer", narrator: "N. Reader", picture, track: [[0, "Opening"], [1200, "Middle"], [2400, "End"]] });
  let pos = 0;
  while (small.subarray(pos + 4, pos + 8).toString("latin1") !== "moov") pos += small.readUInt32BE(pos);
  assert.equal(pos + small.readUInt32BE(pos), small.length, "moov is the last atom");
  const tkhd = Buffer.alloc(84);
  tkhd.writeUInt32BE(99, 12);
  const audio = atom(
    "trak",
    atom("tkhd", tkhd),
    atom("mdia", atom("mdhd", Buffer.alloc(24)), atom("minf", atom("stbl", atom("stsd", Buffer.alloc(40)), atom("stts", Buffer.alloc(16)), atom("stsz", Buffer.alloc(tableBytes, 3)), atom("stco", Buffer.alloc(Math.floor(tableBytes / 3), 5))))),
  );
  let body = Buffer.concat([small.subarray(pos + 8), audio]);
  if (opts.plainMeta) {
    // Some files leave out meta's four version bytes: take them out here (the atoms around it get four bytes shorter).
    const top = atoms(body, 0, body.length);
    const udta = top.find((a) => a.type === "udta")!;
    const meta = atoms(body, udta.start, udta.end).find((a) => a.type === "meta")!;
    const fixed = Buffer.concat([body.subarray(0, meta.start), body.subarray(meta.start + 4)]);
    fixed.writeUInt32BE(body.readUInt32BE(meta.start - 8) - 4, meta.start - 8);
    fixed.writeUInt32BE(body.readUInt32BE(udta.start - 8) - 4, udta.start - 8);
    body = fixed;
  }
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8, 0);
  head.write("moov", 4, "latin1");
  return { file: Buffer.concat([small.subarray(0, pos), head, body]), moovSize: body.length };
}

/** A file in memory that counts what is read from it. */
function counting(file: Buffer): Source & { bytes: number; reads: number } {
  const src = {
    size: file.length,
    bytes: 0,
    reads: 0,
    async read(pos: number, len: number) {
      const got = file.subarray(pos, Math.min(file.length, pos + Math.max(0, len)));
      src.bytes += got.length;
      src.reads++;
      return Buffer.from(got);
    },
  };
  return src;
}

describe("MP4 metadata: only what is needed is read", () => {
  const picture = Buffer.alloc(300_000, 7);
  const TABLES = 3_000_000;

  test("a long book's tags, chapters and cover come out the same, from a fraction of the bytes", async () => {
    const dir = await tempDir("notes-mp4-");
    const { file, moovSize } = longBook(picture, TABLES);
    assert.ok(moovSize > 4_000_000, "the metadata is megabytes, as a 12-hour book's is");
    const p = path.join(dir, "long.m4b");
    fs.writeFileSync(p, file);
    const small = path.join(dir, "small.m4b");
    fs.writeFileSync(small, m4b(3600, { title: "The Long Book", artist: "A. Writer", narrator: "N. Reader", picture, track: [[0, "Opening"], [1200, "Middle"], [2400, "End"]] }));

    assert.deepEqual(await readTags(p), await readTags(small), "the same tags as the file without the big tables");
    const tags = await readTags(p);
    assert.equal(tags.title, "The Long Book");
    assert.equal(tags.duration, 3600);
    assert.equal(tags.cover, true, "a cover it didn't read is still known to be there");
    const cover = await readCover(p);
    assert.equal(cover?.mime, "image/png");
    assert.ok(cover && cover.data.equals(picture), "the picture, whole");
    const extras = await readBookExtras(p);
    assert.equal(extras.narrator, "N. Reader");
    assert.deepEqual(extras.chapters?.map((c) => c.title), ["Opening", "Middle", "End"]);
    assert.deepEqual(extras, await readBookExtras(small));

    // What that cost. Before, each of these read the whole moov (over 4 MB here).
    const forTags = counting(file);
    await readMoov(forTags, false);
    assert.ok(forTags.bytes < 20_000, `tags and chapters: ${forTags.bytes} bytes read`);
    const forCover = counting(file);
    const sparse = await readMoov(forCover, true);
    assert.ok(forCover.bytes < picture.length + 20_000, `the cover: ${forCover.bytes} bytes read`);
    assert.ok(sparse && sparse.length < picture.length + 20_000);
    // The big tables are gone from what's handed back, and everything else still parses.
    const top = atoms(sparse!, 0, sparse!.length);
    assert.deepEqual(top.map((a) => a.type).filter((t) => t !== "trak"), ["mvhd", "udta"]);
    assert.ok(!sparse!.includes(Buffer.alloc(1000, 3)), "no sample table bytes");
  });

  test("meta without its version bytes; a small file is still one read", async () => {
    const dir = await tempDir("notes-mp4-");
    const { file } = longBook(picture, TABLES, { plainMeta: true });
    const p = path.join(dir, "plain.m4b");
    fs.writeFileSync(p, file);
    assert.equal((await readTags(p)).title, "The Long Book");
    assert.ok((await readCover(p))?.data.equals(picture));
    assert.equal((await readBookExtras(p)).narrator, "N. Reader");

    const little = m4b(60, { title: "Short", track: [[0, "One"]] });
    const src = counting(little);
    const moov = await readMoov(src);
    assert.ok(moov && atoms(moov, 0, moov.length).some((a) => a.type === "udta"));
    assert.ok(src.reads <= 4, `a small file: the top-level atoms' headers, then moov in one read (${src.reads} reads)`);
  });

  test("a file cut off in the middle of its metadata doesn't throw", async () => {
    const { file } = longBook(picture, TABLES);
    for (const cut of [file.length - 10, file.length - 1_000_000, file.length - 3_500_000]) {
      const moov = await readMoov(counting(file.subarray(0, cut)), true);
      assert.ok(moov === null || moov.length > 0);
    }
  });
});
