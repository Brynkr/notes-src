// What an audiobook needs from a file beyond the music tags (server/musictags.ts):
// its chapters and its narrator. No libraries, and nothing odd fails the file.
//   M4B/M4A  the Nero chapter list (moov/udta/chpl), else the QuickTime chapter
//            track (a text track named by another track's tref/chap); the narrator
//            from ©nrt, else the composer (©wrt), where audiobook tools put it
//   MP3      ID3v2.3/2.4 CHAP frames; the narrator from TCOM (composer)

import { atoms, clean, decodeText, framesRunToEnd, readMoov, syncsafe, withFile, type Atom, type Source } from "./musictags.ts";

export interface BookChapter {
  title: string;
  /** Seconds from the start of the file. */
  start: number;
}

export interface BookExtras {
  chapters?: BookChapter[];
  narrator?: string;
}

const MAX_CHAPTERS = 5000;
const MAX_TITLE = 1024;

/** A file's chapters and narrator ({} when it has none, or can't be read). */
export async function readBookExtras(file: string): Promise<BookExtras> {
  try {
    return await withFile(file, async (src) => {
      const head = await src.read(0, 12);
      if (head.subarray(4, 8).toString("latin1") === "ftyp") return mp4Extras(src);
      if (head.subarray(0, 3).toString("latin1") === "ID3") return id3Extras(src);
      return {};
    });
  } catch {
    return {};
  }
}

/** In order of start, each start once, with a name for the unnamed. */
function tidy(list: BookChapter[]): BookChapter[] | undefined {
  const out: BookChapter[] = [];
  for (const c of list.filter((c) => Number.isFinite(c.start) && c.start >= 0).sort((a, b) => a.start - b.start)) {
    if (out.length && c.start - out[out.length - 1].start < 0.001) continue;
    out.push({ title: c.title || `Chapter ${out.length + 1}`, start: Math.round(c.start * 1000) / 1000 });
  }
  return out.length ? out : undefined;
}

// --- MP4 -------------------------------------------------------------------------------------

async function mp4Extras(src: Source): Promise<BookExtras> {
  const moov = await readMoov(src, false); // narrator and chapters: the cover's bytes aren't needed
  if (!moov) return {};
  const out: BookExtras = {};
  const top = atoms(moov, 0, moov.length);
  const udta = top.find((a) => a.type === "udta");
  const kids = udta ? atoms(moov, udta.start, udta.end) : [];
  const meta = kids.find((a) => a.type === "meta");
  // meta is a "full" atom: 4 bytes of version/flags before its children (usually).
  const metaKids = meta && (atoms(moov, meta.start + 4, meta.end).length ? atoms(moov, meta.start + 4, meta.end) : atoms(moov, meta.start, meta.end));
  const ilst = metaKids?.find((a) => a.type === "ilst");
  let composer: string | undefined;
  for (const item of ilst ? atoms(moov, ilst.start, ilst.end) : []) {
    if (item.type !== "©nrt" && item.type !== "©wrt") continue;
    const data = atoms(moov, item.start, item.end).find((a) => a.type === "data");
    if (!data || data.end - data.start < 8) continue;
    const text = clean(moov.subarray(data.start + 8, data.end).toString("utf8"));
    if (item.type === "©nrt") out.narrator = text;
    else composer = text;
  }
  out.narrator ??= composer;
  if (!out.narrator) delete out.narrator;
  const chpl = kids.find((a) => a.type === "chpl");
  const chapters = (chpl && neroChapters(moov, chpl)) || (await trackChapters(src, moov, top));
  if (chapters) out.chapters = chapters;
  return out;
}

/** Nero's list: version and flags, (version 1: four more bytes,) a count, then each start in 100 ns units and a short title. */
function neroChapters(b: Buffer, a: Atom): BookChapter[] | undefined {
  let p = a.start + 4 + (b[a.start] ? 4 : 0);
  if (p >= a.end) return undefined;
  const count = b[p++];
  const list: BookChapter[] = [];
  for (let i = 0; i < count && p + 9 <= a.end; i++) {
    const start = Number(b.readBigUInt64BE(p)) / 1e7;
    const len = b[p + 8];
    p += 9;
    if (p + len > a.end) break;
    list.push({ start, title: clean(b.subarray(p, p + len).toString("utf8")) ?? "" });
    p += len;
  }
  return tidy(list);
}

const child = (b: Buffer, parent: Atom | undefined, type: string): Atom | undefined => (parent ? atoms(b, parent.start, parent.end).find((a) => a.type === type) : undefined);

/**
 * QuickTime chapters (what Apple's apps write): the audio track's tref/chap names
 * a text track; each of its samples is a title (a 2-byte length, then the text),
 * lasting as long as its chapter. The samples sit in the file's audio data, so
 * they're read from the file.
 */
async function trackChapters(src: Source, moov: Buffer, top: Atom[]): Promise<BookChapter[] | undefined> {
  const traks = top.filter((a) => a.type === "trak");
  const idOf = (t: Atom): number => {
    const tkhd = child(moov, t, "tkhd");
    if (!tkhd || tkhd.end - tkhd.start < 24) return -1;
    return moov.readUInt32BE(tkhd.start + (moov[tkhd.start] === 1 ? 20 : 12));
  };
  const wanted = new Set<number>();
  for (const t of traks) {
    const chap = child(moov, child(moov, t, "tref"), "chap");
    if (chap) for (let p = chap.start; p + 4 <= chap.end; p += 4) wanted.add(moov.readUInt32BE(p));
  }
  const trak = wanted.size ? traks.find((t) => wanted.has(idOf(t))) : undefined;
  const mdia = child(moov, trak, "mdia");
  const mdhd = child(moov, mdia, "mdhd");
  const stbl = child(moov, child(moov, mdia, "minf"), "stbl");
  if (!mdhd || !stbl || mdhd.end - mdhd.start < 24) return undefined;
  const scale = moov.readUInt32BE(mdhd.start + (moov[mdhd.start] === 1 ? 20 : 12));
  const table = (type: string) => child(moov, stbl, type);
  const stts = table("stts");
  const stsc = table("stsc");
  const stsz = table("stsz");
  const stco = table("stco");
  const co64 = table("co64");
  const offsets = stco ?? co64;
  if (!scale || !stts || !stsc || !stsz || !offsets) return undefined;
  const u32 = (at: number, end: number) => (at + 4 <= end ? moov.readUInt32BE(at) : 0);

  // When each sample starts (stts: runs of samples with one length).
  const starts: number[] = [];
  let t = 0;
  for (let i = 0, n = u32(stts.start + 4, stts.end); i < n && starts.length < MAX_CHAPTERS; i++) {
    const at = stts.start + 8 + i * 8;
    if (at + 8 > stts.end) break;
    const delta = moov.readUInt32BE(at + 4);
    for (let k = moov.readUInt32BE(at); k > 0 && starts.length < MAX_CHAPTERS; k--) {
      starts.push(t / scale);
      t += delta;
    }
  }
  // How big each is (stsz: one size for all, or a list).
  const fixed = u32(stsz.start + 4, stsz.end);
  const count = Math.min(u32(stsz.start + 8, stsz.end), starts.length);
  const sizeOf = (i: number) => fixed || u32(stsz.start + 12 + i * 4, stsz.end);
  // Where each is (stsc: how many samples in each chunk; stco/co64: where the chunks are).
  const chunks = u32(offsets.start + 4, offsets.end);
  const chunkAt = (c: number) => {
    const at = offsets.start + 8 + c * (co64 ? 8 : 4);
    if (at + (co64 ? 8 : 4) > offsets.end) return -1;
    return co64 ? Number(moov.readBigUInt64BE(at)) : moov.readUInt32BE(at);
  };
  const runs: { first: number; per: number }[] = [];
  for (let i = 0, n = u32(stsc.start + 4, stsc.end); i < n; i++) {
    const at = stsc.start + 8 + i * 12;
    if (at + 12 > stsc.end) break;
    runs.push({ first: moov.readUInt32BE(at) - 1, per: moov.readUInt32BE(at + 4) });
  }
  const where: { at: number; size: number }[] = [];
  for (let c = 0, r = 0; c < chunks && where.length < count; c++) {
    while (r + 1 < runs.length && runs[r + 1].first <= c) r++;
    let at = chunkAt(c);
    if (at < 0 || !runs[r]) break;
    for (let k = 0; k < runs[r].per && where.length < count; k++) {
      const size = sizeOf(where.length);
      where.push({ at, size });
      at += size;
    }
  }
  if (!where.length) return undefined;
  // One read when they sit together (they usually do), else one each.
  const from = Math.min(...where.map((w) => w.at));
  const to = Math.max(...where.map((w) => w.at + Math.min(w.size, MAX_TITLE)));
  const block = to - from <= 1024 * 1024 ? await src.read(from, to - from) : null;
  const list: BookChapter[] = [];
  for (let i = 0; i < where.length; i++) {
    const size = Math.min(where[i].size, MAX_TITLE);
    const s = block ? block.subarray(where[i].at - from, where[i].at - from + size) : await src.read(where[i].at, size);
    if (s.length < 2) continue;
    const text = s.subarray(2, 2 + Math.min(s.readUInt16BE(0), s.length - 2));
    // UTF-8, or UTF-16 when it starts with a byte order mark.
    const wide = text.length >= 2 && ((text[0] === 0xfe && text[1] === 0xff) || (text[0] === 0xff && text[1] === 0xfe));
    list.push({ start: starts[i], title: clean(wide ? decodeText(1, text) : text.toString("utf8")) ?? "" });
  }
  return tidy(list);
}

// --- ID3v2 -------------------------------------------------------------------------------------

async function id3Extras(src: Source): Promise<BookExtras> {
  const h = await src.read(0, 10);
  const ver = h[3];
  const size = syncsafe(h, 6);
  // CHAP came with ID3v2.3; tags bigger than this are all picture, and the frames wanted are in front.
  if (ver < 3 || ver > 4) return {};
  const limit = Math.min(10 + size, src.size);
  // Frames are read through a window, so a tag with a hundred chapters isn't a hundred reads.
  let win: Buffer = Buffer.alloc(0);
  let winAt = 0;
  const get = async (pos: number, len: number): Promise<Buffer> => {
    if (pos < winAt || pos + len > winAt + win.length) {
      win = await src.read(pos, Math.max(len, 64 * 1024));
      winAt = pos;
    }
    return win.subarray(pos - winAt, pos - winAt + len);
  };
  // 2.4 sizes are syncsafe, but old iTunes wrote plain ones: decided at the first frame where the two
  // readings differ, as the music tag reader does (read the wrong way, CHAP frames after a picture were lost).
  let plainSizes: boolean | null = null;
  const frameSize = (b: Buffer, at: number) => (ver === 4 && !plainSizes ? syncsafe(b, at) : b.readUInt32BE(at));
  let pos = 10;
  if (h[5] & 0x40) {
    const e = await get(pos, 4);
    if (e.length < 4) return {};
    pos += ver === 4 ? syncsafe(e, 0) : e.readUInt32BE(0) + 4;
  }
  const out: BookExtras = {};
  const list: BookChapter[] = [];
  while (pos + 10 <= limit) {
    const fh = await get(pos, 10);
    if (fh.length < 10 || fh[0] === 0) break; // the end of a cut-short file, or padding
    const id = fh.subarray(0, 4).toString("latin1");
    if (ver === 4 && plainSizes === null && fh.readUInt32BE(4) !== syncsafe(fh, 4)) {
      plainSizes = !(await framesRunToEnd(src, pos, limit, false)) && (await framesRunToEnd(src, pos, limit, true));
    }
    const len = frameSize(fh, 4);
    const body = pos + 10;
    pos = body + len;
    if (len <= 0 || pos > limit) break;
    if (len > 64 * 1024) continue;
    if (id === "TCOM") {
      const b = await get(body, len);
      const text = clean(decodeText(b[0], b.subarray(1)));
      if (text) out.narrator = text;
    } else if (id === "CHAP" && list.length < MAX_CHAPTERS) {
      // An element id (ended by a 0), start and end in ms, start and end as byte offsets, then frames of its own (TIT2: the title).
      const b = await get(body, len);
      const z = b.indexOf(0);
      if (z < 0 || z + 17 > b.length) continue;
      const start = b.readUInt32BE(z + 1) / 1000;
      let title = "";
      for (let p = z + 17; p + 10 <= b.length; ) {
        const subLen = frameSize(b, p + 4);
        if (subLen <= 0 || p + 10 + subLen > b.length) break;
        if (b.subarray(p, p + 4).toString("latin1") === "TIT2") title = clean(decodeText(b[p + 10], b.subarray(p + 11, p + 10 + subLen))) ?? "";
        p += 10 + subLen;
      }
      list.push({ start, title });
    }
  }
  const chapters = tidy(list);
  if (chapters) out.chapters = chapters;
  return out;
}
