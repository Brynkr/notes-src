// Tiny music files built byte by byte, for the tag reader's and the music
// player's tests (no audio tools needed). Only the WAV ones actually play.

const u32be = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const u32le = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const u16le = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
};
const syncsafe = (n: number) => Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);

/** 1x1 PNG. */
export const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");

/** ID3v2.3 tag: text frames (Latin-1, or UTF-16 for values with non-Latin-1 text) and an optional picture. */
export function id3v23(frames: [string, string][], picture?: Buffer): Buffer {
  const parts: Buffer[] = [];
  for (const [id, text] of frames) {
    const wide = /[^\u0000-ÿ]/.test(text);
    const body = wide ? Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from(text, "utf16le")]) : Buffer.concat([Buffer.from([0]), Buffer.from(text, "latin1")]);
    parts.push(Buffer.from(id, "latin1"), u32be(body.length), Buffer.alloc(2), body);
  }
  if (picture) {
    const body = Buffer.concat([Buffer.from([0]), Buffer.from("image/png\0", "latin1"), Buffer.from([3]), Buffer.from("cover\0", "latin1"), picture]);
    parts.push(Buffer.from("APIC"), u32be(body.length), Buffer.alloc(2), body);
  }
  const frameBytes = Buffer.concat([...parts, Buffer.alloc(16)]); // some padding
  return Buffer.concat([Buffer.from("ID3"), Buffer.from([3, 0, 0]), syncsafe(frameBytes.length), frameBytes]);
}

/** The body of an ID3 text frame, Latin-1. */
export const id3Text = (text: string) => Buffer.concat([Buffer.from([0]), Buffer.from(text, "latin1")]);

/**
 * An ID3v2.2, 2.3 or 2.4 tag from raw frames ([id, body]), for the cases `id3v23` can't make.
 * `plainSizes`: 2.4 frame sizes as old iTunes wrote them (a plain number, not syncsafe).
 * `flags`: the tag header's flags byte. `padding`: zero bytes after the frames (16 unless given).
 */
export function id3Tag(version: 2 | 3 | 4, frames: [string, Buffer][], opts: { plainSizes?: boolean; flags?: number; padding?: number } = {}): Buffer {
  const parts: Buffer[] = [];
  for (const [id, body] of frames) {
    if (version === 2) parts.push(Buffer.from(id, "latin1"), u32be(body.length).subarray(1), body);
    else parts.push(Buffer.from(id, "latin1"), version === 4 && !opts.plainSizes ? syncsafe(body.length) : u32be(body.length), Buffer.alloc(2), body);
  }
  const frameBytes = Buffer.concat([...parts, Buffer.alloc(opts.padding ?? 16)]);
  return Buffer.concat([Buffer.from("ID3"), Buffer.from([version, 0, opts.flags ?? 0]), syncsafe(frameBytes.length), frameBytes]);
}

/** MPEG-1 layer III, 128 kbit/s, 44.1 kHz frames. With `xingFrames`, the first is a Xing (VBR) header. */
export function mp3Frames(count: number, xingFrames?: number): Buffer {
  const frame = () => {
    const f = Buffer.alloc(417);
    f.set([0xff, 0xfb, 0x90, 0x00]);
    return f;
  };
  const out: Buffer[] = [];
  if (xingFrames !== undefined) {
    const x = frame();
    x.write("Xing", 36, "latin1");
    x.writeUInt32BE(1, 40); // frames field present
    x.writeUInt32BE(xingFrames, 44);
    out.push(x);
  }
  for (let i = 0; i < count; i++) out.push(frame());
  return Buffer.concat(out);
}

export function id3v1(title: string, artist: string, album: string, year: string, track: number, genre: number): Buffer {
  const b = Buffer.alloc(128);
  b.write("TAG", 0, "latin1");
  b.write(title, 3, 30, "latin1");
  b.write(artist, 33, 30, "latin1");
  b.write(album, 63, 30, "latin1");
  b.write(year, 93, 4, "latin1");
  b[125] = 0;
  b[126] = track;
  b[127] = genre;
  return b;
}

function vorbisCommentBody(comments: string[]): Buffer {
  const vendor = Buffer.from("test vendor");
  return Buffer.concat([u32le(vendor.length), vendor, u32le(comments.length), ...comments.flatMap((c) => [u32le(Buffer.byteLength(c)), Buffer.from(c)])]);
}

function flacPictureBody(png: Buffer): Buffer {
  const mime = Buffer.from("image/png");
  return Buffer.concat([u32be(3), u32be(mime.length), mime, u32be(0), u32be(1), u32be(1), u32be(32), u32be(0), u32be(png.length), png]);
}

/** FLAC: STREAMINFO (44.1 kHz stereo, `seconds` long), Vorbis comments, a picture. */
export function flac(seconds: number, comments: string[], picture?: Buffer): Buffer {
  const rate = 44100;
  const total = rate * seconds;
  const si = Buffer.alloc(34);
  si[10] = rate >> 12;
  si[11] = (rate >> 4) & 0xff;
  si[12] = ((rate & 0xf) << 4) | (1 << 1) | (15 >> 4);
  si[13] = ((15 & 0xf) << 4) | (Math.floor(total / 2 ** 32) & 0xf);
  si.writeUInt32BE(total >>> 0, 14);
  const block = (type: number, body: Buffer, last: boolean) => Buffer.concat([Buffer.from([(last ? 0x80 : 0) | type, body.length >> 16, (body.length >> 8) & 0xff, body.length & 0xff]), body]);
  const blocks = [block(0, si, false), block(4, vorbisCommentBody(comments), !picture)];
  if (picture) blocks.push(block(6, flacPictureBody(picture), true));
  return Buffer.concat([Buffer.from("fLaC"), ...blocks, Buffer.alloc(64)]);
}

function oggPage(granule: bigint, seq: number, packets: Buffer[], flags = 0): Buffer {
  const lacing: number[] = [];
  for (const p of packets) {
    let n = p.length;
    while (n >= 255) {
      lacing.push(255);
      n -= 255;
    }
    lacing.push(n);
  }
  const h = Buffer.alloc(27);
  h.write("OggS", 0, "latin1");
  h[5] = flags;
  h.writeBigInt64LE(granule, 6);
  h.writeUInt32LE(1234, 14);
  h.writeUInt32LE(seq, 18);
  h[26] = lacing.length;
  return Buffer.concat([h, Buffer.from(lacing), ...packets]);
}

/** Ogg Opus: OpusHead, OpusTags (with a picture if given), and a last page making it `seconds` long. */
export function opus(seconds: number, comments: string[], picture?: Buffer): Buffer {
  const preSkip = 312;
  const head = Buffer.concat([Buffer.from("OpusHead"), Buffer.from([1, 2]), u16le(preSkip), u32le(48000), Buffer.alloc(3)]);
  const all = picture ? [...comments, "METADATA_BLOCK_PICTURE=" + flacPictureBody(picture).toString("base64")] : comments;
  const tags = Buffer.concat([Buffer.from("OpusTags"), vorbisCommentBody(all)]);
  return Buffer.concat([oggPage(0n, 0, [head], 2), oggPage(0n, 1, [tags]), oggPage(BigInt(48000 * seconds + preSkip), 2, [Buffer.alloc(100)], 4)]);
}

function atom(type: string, ...body: Buffer[]): Buffer {
  const b = Buffer.concat(body);
  return Buffer.concat([u32be(b.length + 8), Buffer.from(type, "latin1"), b]);
}

/** M4A: ftyp, then moov with mvhd (`seconds`) and iTunes-style tags. */
export function m4a(seconds: number, tags: { title?: string; artist?: string; album?: string; track?: number; year?: string }, picture?: Buffer): Buffer {
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(Math.round(seconds * 1000), 16);
  const data = (type: number, value: Buffer) => atom("data", u32be(type), Buffer.alloc(4), value);
  const items: Buffer[] = [];
  if (tags.title) items.push(atom("©nam", data(1, Buffer.from(tags.title))));
  if (tags.artist) items.push(atom("©ART", data(1, Buffer.from(tags.artist))));
  if (tags.album) items.push(atom("©alb", data(1, Buffer.from(tags.album))));
  if (tags.year) items.push(atom("©day", data(1, Buffer.from(tags.year))));
  if (tags.track) items.push(atom("trkn", data(0, Buffer.from([0, 0, 0, tags.track, 0, 12, 0, 0]))));
  if (picture) items.push(atom("covr", data(14, picture)));
  const meta = atom("meta", Buffer.alloc(4), atom("ilst", ...items));
  // The audio (mdat) first and moov last, as some encoders write it.
  return Buffer.concat([atom("ftyp", Buffer.from("M4A \0\0\0\0M4A mp42")), atom("mdat", Buffer.alloc(2000)), atom("moov", atom("mvhd", mvhd), atom("udta", meta))]);
}

/** A playable WAV: 8 kHz mono 16-bit silence, `seconds` long, with RIFF INFO tags. */
export function wav(seconds: number, info: { title?: string; artist?: string; album?: string; track?: number } = {}): Buffer {
  const rate = 8000;
  const fmt = Buffer.concat([u16le(1), u16le(1), u32le(rate), u32le(rate * 2), u16le(2), u16le(16)]);
  const chunk = (id: string, body: Buffer) => Buffer.concat([Buffer.from(id, "latin1"), u32le(body.length), body, body.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0)]);
  const entries: Buffer[] = [];
  const add = (k: string, v: string | undefined) => v && entries.push(chunk(k, Buffer.from(v + "\0")));
  add("INAM", info.title);
  add("IART", info.artist);
  add("IPRD", info.album);
  add("ITRK", info.track ? String(info.track) : undefined);
  const parts = [Buffer.from("WAVE"), chunk("fmt ", fmt)];
  if (entries.length) parts.push(chunk("LIST", Buffer.concat([Buffer.from("INFO"), ...entries])));
  parts.push(chunk("data", Buffer.alloc(Math.round(rate * 2 * seconds))));
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from("RIFF"), u32le(body.length), body]);
}
