// Tiny audiobook files built byte by byte, for the chapter reader's and the
// audiobook player's tests (beside tests/musicfiles.ts; no audio tools needed).
// None of these play: the UI tests use WAV parts.

import { mp3Frames } from "./musicfiles.ts";

const u32be = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};
const u16be = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
};
const u64be = (n: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(Math.round(n)));
  return b;
};
const syncsafe = (n: number) => Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);

function atom(type: string, ...body: Buffer[]): Buffer {
  const b = Buffer.concat(body);
  return Buffer.concat([u32be(b.length + 8), Buffer.from(type, "latin1"), b]);
}

export interface M4bOptions {
  title?: string;
  /** The author (©ART). */
  artist?: string;
  /** The book (©alb). */
  album?: string;
  narrator?: string;
  /** ©wrt: where many tools put the narrator. */
  composer?: string;
  /** Nero chapters (moov/udta/chpl): [seconds, title]. */
  nero?: [number, string][];
  /** QuickTime chapters (a text track): [seconds, title]. Its samples go in two chunks when there are three or more. */
  track?: [number, string][];
  /** Text of the chapter track's samples as UTF-16 with a byte order mark. */
  wide?: boolean;
  picture?: Buffer;
}

/** M4B: ftyp, mdat (the chapter track's samples are in it), then moov with mvhd (`seconds`), tracks, tags and chapters. */
export function m4b(seconds: number, o: M4bOptions = {}): Buffer {
  const ftyp = atom("ftyp", Buffer.from("M4B \0\0\0\0M4B mp42"));
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(Math.round(seconds * 1000), 16);
  const data = (type: number, value: Buffer) => atom("data", u32be(type), Buffer.alloc(4), value);
  const items: Buffer[] = [];
  const text = (key: string, v: string | undefined) => v && items.push(atom(key, data(1, Buffer.from(v))));
  text("©nam", o.title);
  text("©ART", o.artist);
  text("©alb", o.album);
  text("©nrt", o.narrator);
  text("©wrt", o.composer);
  if (o.picture) items.push(atom("covr", data(14, o.picture)));
  const udta: Buffer[] = [atom("meta", Buffer.alloc(4), atom("ilst", ...items))];
  if (o.nero) {
    udta.push(
      atom(
        "chpl",
        Buffer.from([1, 0, 0, 0]),
        Buffer.alloc(4),
        Buffer.from([o.nero.length]),
        ...o.nero.flatMap(([at, title]) => {
          const t = Buffer.from(title);
          return [u64be(at * 1e7), Buffer.from([t.length]), t];
        }),
      ),
    );
  }
  // The chapter track's samples: a 2-byte length, then the title.
  const samples = (o.track ?? []).map(([, title]) => {
    const t = o.wide ? Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(title, "utf16le").swap16()]) : Buffer.from(title);
    return Buffer.concat([u16be(t.length), t]);
  });
  const gap = Buffer.alloc(64); // audio between the two chunks
  const firstChunk = samples.length >= 3 ? samples.slice(0, 2) : samples;
  const secondChunk = samples.slice(firstChunk.length);
  const mdatBody = Buffer.concat([Buffer.alloc(500), ...firstChunk, gap, ...secondChunk, Buffer.alloc(500)]);
  const at1 = ftyp.length + 8 + 500;
  const at2 = at1 + firstChunk.reduce((a, s) => a + s.length, 0) + gap.length;
  const tkhd = (id: number) => {
    const b = Buffer.alloc(84);
    b.writeUInt32BE(id, 12);
    return atom("tkhd", b);
  };
  const traks: Buffer[] = [];
  if (o.track) {
    const scale = 1000;
    const mdhd = Buffer.alloc(24);
    mdhd.writeUInt32BE(scale, 12);
    mdhd.writeUInt32BE(Math.round(seconds * scale), 16);
    const starts = o.track.map(([at]) => at);
    const lengths = starts.map((at, i) => Math.round(((starts[i + 1] ?? seconds) - at) * scale));
    const stts = atom("stts", Buffer.alloc(4), u32be(lengths.length), ...lengths.flatMap((d) => [u32be(1), u32be(d)]));
    const stsc = secondChunk.length
      ? atom("stsc", Buffer.alloc(4), u32be(2), u32be(1), u32be(firstChunk.length), u32be(1), u32be(2), u32be(secondChunk.length), u32be(1))
      : atom("stsc", Buffer.alloc(4), u32be(1), u32be(1), u32be(firstChunk.length), u32be(1));
    const stsz = atom("stsz", Buffer.alloc(4), u32be(0), u32be(samples.length), ...samples.map((s) => u32be(s.length)));
    const stco = secondChunk.length ? atom("stco", Buffer.alloc(4), u32be(2), u32be(at1), u32be(at2)) : atom("stco", Buffer.alloc(4), u32be(1), u32be(at1));
    // The audio track names the chapter track; the chapter track holds the titles.
    traks.push(atom("trak", tkhd(1), atom("tref", atom("chap", u32be(2)))));
    traks.push(atom("trak", tkhd(2), atom("mdia", atom("mdhd", mdhd), atom("minf", atom("stbl", stts, stsc, stsz, stco)))));
  }
  return Buffer.concat([ftyp, atom("mdat", mdatBody), atom("moov", atom("mvhd", mvhd), ...traks, atom("udta", ...udta))]);
}

/**
 * MP3 with an ID3v2.3 (or 2.4) tag: text frames and CHAP frames ([seconds, title]), then `frames` MPEG frames (38 to a second).
 * "4plain": a 2.4 tag with plain frame sizes, as old iTunes wrote them.
 */
export function mp3Book(textFrames: [string, string][], chapters: [number, string][], frames = 38, version: 3 | 4 | "4plain" = 3): Buffer {
  const size = (n: number) => (version === 4 ? syncsafe(n) : u32be(n));
  const frame = (id: string, body: Buffer) => Buffer.concat([Buffer.from(id, "latin1"), size(body.length), Buffer.alloc(2), body]);
  const textFrame = (id: string, value: string) => frame(id, Buffer.concat([Buffer.from([3]), Buffer.from(value, "utf8")]));
  const parts: Buffer[] = textFrames.map(([id, v]) => textFrame(id, v));
  chapters.forEach(([at, title], i) => {
    const ms = Math.round(at * 1000);
    parts.push(frame("CHAP", Buffer.concat([Buffer.from(`ch${i}\0`, "latin1"), u32be(ms), u32be(ms + 1000), u32be(0xffffffff), u32be(0xffffffff), ...(title ? [textFrame("TIT2", title)] : [])])));
  });
  const body = Buffer.concat([...parts, Buffer.alloc(16)]); // some padding
  return Buffer.concat([Buffer.from("ID3"), Buffer.from([version === 3 ? 3 : 4, 0, 0]), syncsafe(body.length), body, mp3Frames(frames)]);
}
