// Reads the tags of a music file (title, artist, album, track number, length,
// cover art) without any libraries: ID3v2/ID3v1 (MP3), MP4 atoms (M4A/AAC/ALAC),
// FLAC metadata blocks, Ogg Vorbis/Opus comments and WAV. Only what a music
// library view needs; anything odd is skipped rather than failing the file.

import fs from "node:fs/promises";

export interface TrackTags {
  title?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  track?: number;
  disc?: number;
  year?: number;
  genre?: string;
  /** Seconds. */
  duration?: number;
  /** An embedded picture exists. */
  cover?: boolean;
}

export interface Cover {
  mime: string;
  data: Buffer;
}

/** Random access to a file. */
export interface Source {
  size: number;
  read(pos: number, len: number): Promise<Buffer>;
}

const MAX_TAG = 32 * 1024 * 1024;

export async function withFile<T>(file: string, fn: (src: Source) => Promise<T>): Promise<T> {
  const fh = await fs.open(file, "r");
  try {
    const { size } = await fh.stat();
    const src: Source = {
      size,
      async read(pos, len) {
        len = Math.max(0, Math.min(len, size - pos));
        const buf = Buffer.alloc(len);
        let got = 0;
        while (got < len) {
          const { bytesRead } = await fh.read(buf, got, len - got, pos + got);
          if (!bytesRead) break;
          got += bytesRead;
        }
        return got === len ? buf : buf.subarray(0, got);
      },
    };
    return await fn(src);
  } finally {
    await fh.close();
  }
}

export function formatOf(file: string): "mp3" | "mp4" | "flac" | "ogg" | "wav" | null {
  const ext = file.slice(file.lastIndexOf(".") + 1).toLowerCase();
  if (ext === "mp3") return "mp3";
  if (ext === "m4a" || ext === "mp4" || ext === "aac" || ext === "m4b" || ext === "alac") return "mp4";
  if (ext === "flac") return "flac";
  if (ext === "ogg" || ext === "oga" || ext === "opus") return "ogg";
  if (ext === "wav") return "wav";
  return null;
}

/** The tags of a file ({} if it can't be read). */
export async function readTags(file: string): Promise<TrackTags> {
  try {
    return (await parse(file, false)).tags;
  } catch {
    return {};
  }
}

/** The embedded cover picture, if any. */
export async function readCover(file: string): Promise<Cover | null> {
  try {
    return (await parse(file, true)).cover ?? null;
  } catch {
    return null;
  }
}

interface Parsed {
  tags: TrackTags;
  cover?: Cover;
}

async function parse(file: string, wantCover: boolean): Promise<Parsed> {
  const fmt = formatOf(file);
  return withFile(file, async (src) => {
    const head = await src.read(0, 12);
    // Sniff first: extensions lie (an .m4a that's really MP3, ID3 in front of FLAC).
    if (head.subarray(4, 8).toString("latin1") === "ftyp") return parseMp4(src, wantCover);
    if (head.subarray(0, 4).toString("latin1") === "OggS") return parseOgg(src, wantCover);
    if (head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WAVE") return parseWav(src);
    let start = 0;
    let id3: Parsed | null = null;
    if (head.subarray(0, 3).toString("latin1") === "ID3") {
      const r = await parseId3v2(src, wantCover);
      id3 = r.parsed;
      start = r.end;
    }
    const at = await src.read(start, 4);
    if (at.toString("latin1") === "fLaC") return merge(await parseFlac(src, start + 4, wantCover), id3);
    if (fmt === "flac") return id3 ?? { tags: {} };
    // MP3 (or unknown with an ID3 tag).
    const v1 = await parseId3v1(src);
    const tags = { ...v1, ...(id3?.tags ?? {}) };
    if (tags.duration === undefined) {
      const d = await mp3Duration(src, start, v1 ? 128 : 0);
      if (d) tags.duration = d;
    }
    return { tags, cover: id3?.cover };
  });
}

function merge(a: Parsed, b: Parsed | null): Parsed {
  if (!b) return a;
  return { tags: { ...b.tags, ...a.tags }, cover: a.cover ?? b.cover };
}

export function clean(s: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  const t = s.replace(/\u0000+$/g, "").split("\u0000")[0].trim();
  return t || undefined;
}

function num(s: string | undefined): number | undefined {
  const m = s ? /^\s*(\d+)/.exec(s) : null;
  return m ? Number(m[1]) : undefined;
}

function year(s: string | undefined): number | undefined {
  const m = s ? /(\d{4})/.exec(s) : null;
  return m ? Number(m[1]) : undefined;
}

// --- ID3 -------------------------------------------------------------------------------

export const GENRES = [
  "Blues", "Classic Rock", "Country", "Dance", "Disco", "Funk", "Grunge", "Hip-Hop", "Jazz", "Metal", "New Age", "Oldies", "Other", "Pop", "R&B", "Rap",
  "Reggae", "Rock", "Techno", "Industrial", "Alternative", "Ska", "Death Metal", "Pranks", "Soundtrack", "Euro-Techno", "Ambient", "Trip-Hop", "Vocal",
  "Jazz+Funk", "Fusion", "Trance", "Classical", "Instrumental", "Acid", "House", "Game", "Sound Clip", "Gospel", "Noise", "Alternative Rock", "Bass",
  "Soul", "Punk", "Space", "Meditative", "Instrumental Pop", "Instrumental Rock", "Ethnic", "Gothic", "Darkwave", "Techno-Industrial", "Electronic",
  "Pop-Folk", "Eurodance", "Dream", "Southern Rock", "Comedy", "Cult", "Gangsta", "Top 40", "Christian Rap", "Pop/Funk", "Jungle", "Native American",
  "Cabaret", "New Wave", "Psychedelic", "Rave", "Showtunes", "Trailer", "Lo-Fi", "Tribal", "Acid Punk", "Acid Jazz", "Polka", "Retro", "Musical",
  "Rock & Roll", "Hard Rock",
  // Winamp's additions, which nearly every tagger writes too.
  "Folk", "Folk-Rock", "National Folk", "Swing", "Fast Fusion", "Bebop", "Latin", "Revival", "Celtic", "Bluegrass", "Avantgarde", "Gothic Rock",
  "Progressive Rock", "Psychedelic Rock", "Symphonic Rock", "Slow Rock", "Big Band", "Chorus", "Easy Listening", "Acoustic", "Humour", "Speech", "Chanson",
  "Opera", "Chamber Music", "Sonata", "Symphony", "Booty Bass", "Primus", "Porn Groove", "Satire", "Slow Jam", "Club", "Tango", "Samba", "Folklore",
  "Ballad", "Power Ballad", "Rhythmic Soul", "Freestyle", "Duet", "Punk Rock", "Drum Solo", "A Cappella", "Euro-House", "Dance Hall", "Goa", "Drum & Bass",
  "Club-House", "Hardcore Techno", "Terror", "Indie", "BritPop", "Afro-Punk", "Polsk Punk", "Beat", "Christian Gangsta Rap", "Heavy Metal", "Black Metal",
  "Crossover", "Contemporary Christian", "Christian Rock", "Merengue", "Salsa", "Thrash Metal", "Anime", "JPop", "Synthpop", "Abstract", "Art Rock",
  "Baroque", "Bhangra", "Big Beat", "Breakbeat", "Chillout", "Downtempo", "Dub", "EBM", "Eclectic", "Electro", "Electroclash", "Emo", "Experimental",
  "Garage", "Global", "IDM", "Illbient", "Industro-Goth", "Jam Band", "Krautrock", "Leftfield", "Lounge", "Math Rock", "New Romantic", "Nu-Breakz",
  "Post-Punk", "Post-Rock", "Psytrance", "Shoegaze", "Space Rock", "Trop Rock", "World Music", "Neoclassical", "Audiobook", "Audio Theatre",
  "Neue Deutsche Welle", "Podcast", "Indie Rock", "G-Funk", "Dubstep", "Garage Rock", "Psybient",
];

/** A song can have several genres: all of them, as "Ambient; Electronic". One is kept just as it's written. */
function genreList(values: (string | undefined)[]): string | undefined {
  const all = values.flatMap((v) => (v ?? "").split("\u0000")).map((v) => v.trim()).filter(Boolean);
  return [...new Set(all)].join("; ") || undefined;
}

/** ID3's genre: names or numbers ("17", "(17)"), several of them ("(26)(52)", or one after another), and a number with a name after it. */
function genreName(g: string | undefined): string | undefined {
  return genreList(
    (g ?? "").split("\u0000").flatMap((part) => {
      const names: (string | undefined)[] = [];
      const rest = part.trim().replace(/^(?:\(\d+\))+/, (codes) => {
        for (const n of codes.match(/\d+/g)!) names.push(GENRES[Number(n)]);
        return "";
      });
      return [...names, /^\d+$/.test(rest) ? GENRES[Number(rest)] : rest];
    }),
  );
}

export const syncsafe = (b: Buffer, o: number) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);

export function decodeText(enc: number, b: Buffer): string {
  if (enc === 0) return b.toString("latin1");
  if (enc === 3) return b.toString("utf8");
  if (enc === 1) {
    // UTF-16 with a BOM (each value may have its own).
    if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return swap16(b.subarray(2)).toString("utf16le");
    if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return b.subarray(2).toString("utf16le");
    return b.toString("utf16le");
  }
  if (enc === 2) return swap16(b).toString("utf16le");
  return b.toString("latin1");
}

function swap16(b: Buffer): Buffer {
  const out = Buffer.from(b.subarray(0, b.length & ~1));
  out.swap16();
  return out;
}

/** End of a terminated string in an ID3 frame (encoding-aware); returns [string end, next start]. */
function terminator(b: Buffer, from: number, enc: number): [number, number] {
  if (enc === 1 || enc === 2) {
    for (let i = from; i + 1 < b.length; i += 2) if (b[i] === 0 && b[i + 1] === 0) return [i, i + 2];
    return [b.length, b.length];
  }
  const i = b.indexOf(0, from);
  return i < 0 ? [b.length, b.length] : [i, i + 1];
}

/**
 * Do ID3v2.4 frames run cleanly from `pos` to the tag's end (or to zero
 * padding) when their sizes are read this way? Only frame headers are read.
 */
export async function framesRunToEnd(src: Source, pos: number, limit: number, plain: boolean): Promise<boolean> {
  for (let n = 0; n < 4096; n++) {
    if (pos === limit) return true;
    if (pos + 10 > limit) return restIsZero(src, pos, limit);
    const h = await src.read(pos, 10);
    if (h.length < 10) return false;
    if (h[0] === 0) return restIsZero(src, pos, limit);
    if (!/^[A-Z0-9]{4}$/.test(h.subarray(0, 4).toString("latin1"))) return false;
    if (!plain && (h[4] | h[5] | h[6] | h[7]) & 0x80) return false;
    pos += 10 + (plain ? h.readUInt32BE(4) : syncsafe(h, 4));
    if (pos > limit) return false;
  }
  return false;
}
/** Padding: zeros to the tag's end (the first 4 KB and the last bytes are looked at). */
async function restIsZero(src: Source, pos: number, limit: number): Promise<boolean> {
  const head = await src.read(pos, Math.min(4096, limit - pos));
  if (!head.every((x) => x === 0)) return false;
  if (limit - pos <= 4096) return true;
  return (await src.read(limit - 64, 64)).every((x) => x === 0);
}

async function parseId3v2(src: Source, wantCover: boolean): Promise<{ parsed: Parsed; end: number }> {
  const h = await src.read(0, 10);
  const ver = h[3];
  const flags = h[5];
  const size = syncsafe(h, 6);
  const end = 10 + size + (flags & 0x10 ? 10 : 0);
  const tags: TrackTags = {};
  let cover: Cover | undefined;
  if (ver < 2 || ver > 4 || size > MAX_TAG) return { parsed: { tags }, end };
  let pos = 10;
  if (flags & 0x40 && ver >= 3) {
    const e = await src.read(pos, 4);
    pos += ver === 4 ? syncsafe(e, 0) : e.readUInt32BE(0) + 4;
  }
  const limit = 10 + size;
  const headLen = ver === 2 ? 6 : 10;
  const text: Record<string, string> = {};
  let plainSizes: boolean | null = null; // 2.4 only: decided at the first frame where it matters
  while (pos + headLen <= limit) {
    const fh = await src.read(pos, headLen);
    if (fh.length < headLen || fh[0] === 0) break; // end of a cut-short file, or padding
    const id = fh.subarray(0, ver === 2 ? 3 : 4).toString("latin1");
    const body = pos + headLen;
    let len = ver === 2 ? fh.readUIntBE(3, 3) : ver === 4 ? syncsafe(fh, 4) : fh.readUInt32BE(4);
    if (ver === 4 && plainSizes === null && fh.readUInt32BE(4) !== len) {
      // 2.4 sizes are syncsafe (7 bits a byte), but old iTunes wrote plain ones. The two only differ
      // from 128 bytes up (a picture, usually). At the first such frame, see which reading takes the
      // frames cleanly to the tag's end: read the wrong way, everything after the picture was lost.
      plainSizes = !(await framesRunToEnd(src, pos, limit, false)) && (await framesRunToEnd(src, pos, limit, true));
    }
    if (plainSizes) len = fh.readUInt32BE(4);
    pos = body + len;
    if (len <= 0 || pos > limit) break;
    const isPic = id === "APIC" || id === "PIC";
    if (isPic) {
      tags.cover = true;
      if (!wantCover || cover) continue;
      const b = await src.read(body, len);
      const enc = b[0];
      let mime: string;
      let at: number;
      if (id === "PIC") {
        const f = b.subarray(1, 4).toString("latin1").toLowerCase();
        mime = f === "png" ? "image/png" : "image/jpeg";
        at = 4;
      } else {
        const z = b.indexOf(0, 1);
        mime = b.subarray(1, z).toString("latin1") || "image/jpeg";
        at = z + 1;
      }
      at += 1; // picture type
      at = terminator(b, at, enc)[1];
      if (!mime.includes("/")) mime = `image/${mime.toLowerCase() === "png" ? "png" : "jpeg"}`;
      cover = { mime, data: b.subarray(at) };
      continue;
    }
    if (id[0] !== "T" || len > 64 * 1024) continue;
    const b = await src.read(body, len);
    text[id] = decodeText(b[0], b.subarray(1));
  }
  const pick = (...ids: string[]) => {
    for (const i of ids) {
      const v = text[i] !== undefined ? clean(text[i]) : undefined;
      if (v) return v;
    }
    return undefined;
  };
  tags.title = pick("TIT2", "TT2");
  tags.artist = pick("TPE1", "TP1");
  tags.album = pick("TALB", "TAL");
  tags.albumArtist = pick("TPE2", "TP2");
  tags.track = num(pick("TRCK", "TRK"));
  tags.disc = num(pick("TPOS", "TPA"));
  tags.year = year(pick("TDRC", "TYER", "TYE", "TDOR"));
  tags.genre = genreName(text.TCON ?? text.TCO);
  const ms = num(pick("TLEN", "TLE"));
  if (ms) tags.duration = ms / 1000;
  return { parsed: { tags: dropEmpty(tags), cover }, end };
}

async function parseId3v1(src: Source): Promise<TrackTags | null> {
  if (src.size < 128) return null;
  const b = await src.read(src.size - 128, 128);
  if (b.subarray(0, 3).toString("latin1") !== "TAG") return null;
  const s = (from: number, len: number) => clean(b.subarray(from, from + len).toString("latin1"));
  const tags: TrackTags = { title: s(3, 30), artist: s(33, 30), album: s(63, 30), year: year(s(93, 4)), genre: GENRES[b[127]] };
  if (b[125] === 0 && b[126] !== 0) tags.track = b[126];
  return dropEmpty(tags);
}

function dropEmpty(t: TrackTags): TrackTags {
  for (const k of Object.keys(t) as (keyof TrackTags)[]) if (t[k] === undefined || t[k] === "") delete t[k];
  return t;
}

// --- MP3 length ------------------------------------------------------------------------

const BITRATES: Record<string, number[]> = {
  // [version][layer] in kbit/s, index 1..14
  "1-1": [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  "1-2": [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  "1-3": [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  "2-1": [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  "2-2": [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  "2-3": [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const RATES: Record<number, number[]> = { 1: [44100, 48000, 32000], 2: [22050, 24000, 16000], 25: [11025, 12000, 8000] };

export async function mp3Duration(src: Source, start: number, tail: number): Promise<number | undefined> {
  const b = await src.read(start, 64 * 1024);
  for (let i = 0; i + 4 <= b.length; i++) {
    if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) continue;
    const vBits = (b[i + 1] >> 3) & 3;
    const lBits = (b[i + 1] >> 1) & 3;
    const brIdx = b[i + 2] >> 4;
    const srIdx = (b[i + 2] >> 2) & 3;
    if (vBits === 1 || lBits === 0 || brIdx === 0 || brIdx === 15 || srIdx === 3) continue;
    const version = vBits === 3 ? 1 : vBits === 2 ? 2 : 25;
    const layer = 4 - lBits;
    const kbps = BITRATES[`${version === 1 ? 1 : 2}-${layer}`][brIdx];
    const rate = RATES[version][srIdx];
    const mono = b[i + 3] >> 6 === 3;
    const samples = layer === 1 ? 384 : layer === 3 && version !== 1 ? 576 : 1152;
    // Xing/Info (VBR) header in the first frame.
    const side = version === 1 ? (mono ? 17 : 32) : mono ? 9 : 17;
    const x = i + 4 + side;
    const tag = b.subarray(x, x + 4).toString("latin1");
    if ((tag === "Xing" || tag === "Info") && b.length >= x + 12 && b[x + 7] & 1) {
      const frames = b.readUInt32BE(x + 8);
      if (frames) return (frames * samples) / rate;
    }
    if (b.subarray(i + 36, i + 40).toString("latin1") === "VBRI" && b.length >= i + 50) {
      const frames = b.readUInt32BE(i + 46);
      if (frames) return (frames * samples) / rate;
    }
    // Constant bit rate: from the size.
    const bytes = src.size - start - i - tail;
    return bytes > 0 && kbps ? (bytes * 8) / (kbps * 1000) : undefined;
  }
  return undefined;
}

// --- FLAC / Vorbis comments ----------------------------------------------------------------

function vorbisComments(b: Buffer, at: number, tags: TrackTags, wantCover: boolean): Cover | undefined {
  let cover: Cover | undefined;
  if (at + 4 > b.length) return undefined;
  const vendor = b.readUInt32LE(at);
  at += 4 + vendor;
  if (at + 4 > b.length) return undefined;
  const count = b.readUInt32LE(at);
  at += 4;
  const c: Record<string, string> = {};
  const genres: string[] = [];
  for (let i = 0; i < count && at + 4 <= b.length; i++) {
    const len = b.readUInt32LE(at);
    at += 4;
    if (at + len > b.length) break;
    const kv = b.subarray(at, at + len);
    at += len;
    const eq = kv.indexOf(0x3d);
    if (eq < 0) continue;
    const key = kv.subarray(0, eq).toString("latin1").toUpperCase();
    if (key === "METADATA_BLOCK_PICTURE") {
      tags.cover = true;
      if (wantCover && !cover) cover = flacPicture(Buffer.from(kv.subarray(eq + 1).toString("latin1"), "base64"), 0) ?? undefined;
      continue;
    }
    if (key === "COVERART") {
      tags.cover = true;
      if (wantCover && !cover) cover = { mime: "image/jpeg", data: Buffer.from(kv.subarray(eq + 1).toString("latin1"), "base64") };
      continue;
    }
    if (len > 64 * 1024) continue;
    const value = kv.subarray(eq + 1).toString("utf8");
    if (key === "GENRE") genres.push(value);
    else if (c[key] === undefined) c[key] = value;
  }
  tags.title ??= clean(c.TITLE ?? "");
  tags.artist ??= clean(c.ARTIST ?? "");
  tags.album ??= clean(c.ALBUM ?? "");
  tags.albumArtist ??= clean(c.ALBUMARTIST ?? c["ALBUM ARTIST"] ?? c.ALBUM_ARTIST ?? "");
  tags.track ??= num(c.TRACKNUMBER ?? c.TRACK);
  tags.disc ??= num(c.DISCNUMBER ?? c.DISC);
  tags.year ??= year(c.DATE ?? c.YEAR ?? c.ORIGINALDATE);
  tags.genre ??= genreList(genres);
  return cover;
}

function flacPicture(b: Buffer, at: number): Cover | null {
  try {
    at += 4; // picture type
    const mimeLen = b.readUInt32BE(at);
    const mime = b.subarray(at + 4, at + 4 + mimeLen).toString("latin1") || "image/jpeg";
    at += 4 + mimeLen;
    const descLen = b.readUInt32BE(at);
    at += 4 + descLen + 16;
    const dataLen = b.readUInt32BE(at);
    at += 4;
    return { mime, data: b.subarray(at, at + dataLen) };
  } catch {
    return null;
  }
}

async function parseFlac(src: Source, pos: number, wantCover: boolean): Promise<Parsed> {
  const tags: TrackTags = {};
  let cover: Cover | undefined;
  for (let n = 0; n < 128 && pos + 4 <= src.size; n++) {
    const h = await src.read(pos, 4);
    if (h.length < 4) break;
    const last = (h[0] & 0x80) !== 0;
    const type = h[0] & 0x7f;
    const len = h.readUIntBE(1, 3);
    const body = pos + 4;
    pos = body + len;
    if (type === 0 && len >= 18) {
      const s = await src.read(body, 18);
      const rate = (s[10] << 12) | (s[11] << 4) | (s[12] >> 4);
      const total = (s[13] & 0x0f) * 2 ** 32 + s.readUInt32BE(14);
      if (rate && total) tags.duration = total / rate;
    } else if (type === 4 && len < MAX_TAG) {
      const found = vorbisComments(await src.read(body, len), 0, tags, wantCover);
      cover ??= found;
    } else if (type === 6) {
      tags.cover = true;
      if (wantCover && !cover && len < MAX_TAG) cover = flacPicture(await src.read(body, len), 0) ?? undefined;
    }
    if (last) break;
  }
  return { tags: dropEmpty(tags), cover };
}

// --- Ogg (Vorbis, Opus) ------------------------------------------------------------------

async function parseOgg(src: Source, wantCover: boolean): Promise<Parsed> {
  const tags: TrackTags = {};
  let cover: Cover | undefined;
  // Collect the first two packets (identification, comments) across pages.
  const packets: Buffer[] = [];
  let current: Buffer[] = [];
  let pos = 0;
  let total = 0;
  while (packets.length < 2 && pos + 27 <= src.size && total < MAX_TAG) {
    const h = await src.read(pos, 27);
    if (h.length < 27 || h.subarray(0, 4).toString("latin1") !== "OggS") break;
    const nseg = h[26];
    const segs = await src.read(pos + 27, nseg);
    if (segs.length < nseg) break;
    let at = pos + 27 + nseg;
    const pageLen = segs.reduce((a, s) => a + s, 0);
    const payload = await src.read(at, pageLen);
    total += pageLen;
    let off = 0;
    let run = 0;
    for (const s of segs) {
      run += s;
      if (s < 255) {
        current.push(payload.subarray(off, off + run));
        packets.push(Buffer.concat(current));
        current = [];
        off += run;
        run = 0;
        if (packets.length >= 2) break;
      }
    }
    if (run) current.push(payload.subarray(off, off + run));
    at += pageLen;
    pos = at;
  }
  let rate = 0;
  let preSkip = 0;
  const id = packets[0];
  const comments = packets[1];
  if (id?.subarray(0, 8).toString("latin1") === "OpusHead") {
    rate = 48000;
    preSkip = id.readUInt16LE(10);
    if (comments?.subarray(0, 8).toString("latin1") === "OpusTags") cover = vorbisComments(comments, 8, tags, wantCover);
  } else if (id?.subarray(1, 7).toString("latin1") === "vorbis") {
    rate = id.readUInt32LE(12);
    if (comments?.subarray(1, 7).toString("latin1") === "vorbis") cover = vorbisComments(comments, 7, tags, wantCover);
  }
  if (rate) {
    // The last page's granule position is the length in samples.
    const tailLen = Math.min(src.size, 64 * 1024);
    const tail = await src.read(src.size - tailLen, tailLen);
    const last = tail.lastIndexOf("OggS");
    if (last >= 0 && last + 14 <= tail.length) {
      const granule = Number(tail.readBigInt64LE(last + 6));
      if (granule > preSkip) tags.duration = (granule - preSkip) / rate;
    }
  }
  return { tags: dropEmpty(tags), cover };
}

// --- MP4 -------------------------------------------------------------------------------------

export interface Atom {
  type: string;
  start: number; // of the body
  end: number;
}

export function atoms(b: Buffer, from: number, to: number): Atom[] {
  const out: Atom[] = [];
  let pos = from;
  while (pos + 8 <= to) {
    let size = b.readUInt32BE(pos);
    const type = b.subarray(pos + 4, pos + 8).toString("latin1");
    let head = 8;
    if (size === 1) {
      if (pos + 16 > to) break;
      size = Number(b.readBigUInt64BE(pos + 8));
      head = 16;
    } else if (size === 0) size = to - pos;
    if (size < head || pos + size > to) break;
    out.push({ type, start: pos + head, end: pos + size });
    pos += size;
  }
  return out;
}

/** Atoms that only hold other atoms: walked into when they are too big to read in one go. */
const CONTAINERS = new Set(["trak", "mdia", "minf", "stbl", "udta", "ilst", "edts", "dinf"]);
/**
 * A track's sample tables: an entry per audio packet, so megabytes for a long audiobook.
 * Nothing here reads the audio track's, and a chapter track's are a few hundred bytes.
 */
const SAMPLE_TABLES = new Set(["stsz", "stz2", "stco", "co64", "stts", "ctts", "stsc", "stss", "sdtp", "sbgp", "sgpd", "saiz", "saio"]);
/** Up to this much is read in one go, whatever is in it. */
const READ_WHOLE = 64 * 1024;

const atomHead = (type: string, bodyLength: number): Buffer => {
  const b = Buffer.alloc(8);
  b.writeUInt32BE(bodyLength + 8, 0);
  b.write(type, 4, "latin1");
  return b;
};

/**
 * The atoms between `from` and `to`, with the parts nobody reads left out: big sample
 * tables become an empty "free" atom, and a cover picture that isn't wanted keeps only
 * its 8-byte header (so it still counts as "has a cover"). Sizes are rewritten to match,
 * so the result reads like the original. Anything small, or unknown, is kept as it is.
 */
async function readAtoms(src: Source, from: number, to: number, parent: string, wantCover: boolean, budget: { left: number }): Promise<Buffer> {
  const take = async (pos: number, len: number): Promise<Buffer> => {
    budget.left -= len;
    if (budget.left < 0) throw new Error("too much metadata");
    return src.read(pos, len);
  };
  if (to - from <= READ_WHOLE) return take(from, to - from);
  const parts: Buffer[] = [];
  let pos = from;
  while (pos + 8 <= to) {
    const h = await src.read(pos, 16);
    if (h.length < 8) break;
    let size = h.readUInt32BE(0);
    const type = h.subarray(4, 8).toString("latin1");
    let head = 8;
    if (size === 1 && h.length >= 16) {
      size = Number(h.readBigUInt64BE(8));
      head = 16;
    } else if (size === 0) size = to - pos;
    if (size < head || pos + size > to) {
      // Not atoms after all (or a damaged file): the rest as it is.
      parts.push(await take(pos, to - pos));
      break;
    }
    const start = pos + head;
    const end = pos + size;
    pos = end;
    if (size > READ_WHOLE && parent === "stbl" && SAMPLE_TABLES.has(type)) {
      parts.push(atomHead("free", 0));
      continue;
    }
    let body: Buffer;
    if (size <= READ_WHOLE) body = await take(start, end - start);
    else if (CONTAINERS.has(type) || parent === "ilst") body = await readAtoms(src, start, end, type, wantCover, budget);
    else if (type === "meta") {
      // Usually a "full" atom: 4 bytes of version and flags, then its children. Some files leave those out.
      const probe = await src.read(start, 12);
      const firstSize = probe.length >= 8 ? probe.readUInt32BE(4) : 0;
      const full = firstSize >= 8 && start + 4 + firstSize <= end;
      body = full ? Buffer.concat([probe.subarray(0, 4), await readAtoms(src, start + 4, end, type, wantCover, budget)]) : await readAtoms(src, start, end, type, wantCover, budget);
    } else if (type === "data" && parent === "covr" && !wantCover) body = await take(start, 8);
    else body = await take(start, end - start);
    parts.push(atomHead(type, body.length), body);
  }
  return Buffer.concat(parts);
}

/**
 * An MP4 file's moov atom (its body), found among the top-level atoms: it may come after
 * the audio. Not every byte of it: a 12-hour audiobook's is about 7 MB, nearly all of it
 * the audio track's sample tables, where the tags, chapters and cover are some tens of
 * kilobytes (see `readAtoms`). `wantCover` false leaves the picture's bytes out too.
 */
export async function readMoov(src: Source, wantCover = true): Promise<Buffer | null> {
  let pos = 0;
  let moov: Buffer | null = null;
  while (pos + 8 <= src.size) {
    const h = await src.read(pos, 16);
    if (h.length < 8) break;
    let size = h.readUInt32BE(0);
    const type = h.subarray(4, 8).toString("latin1");
    let head = 8;
    if (size === 1) {
      if (h.length < 16) break;
      size = Number(h.readBigUInt64BE(8));
      head = 16;
    } else if (size === 0) size = src.size - pos;
    if (size < head) break;
    if (type === "moov") {
      try {
        moov = await readAtoms(src, pos + head, Math.min(pos + size, src.size), "moov", wantCover, { left: MAX_TAG * 2 });
      } catch {
        moov = null; // more metadata than any real file has: left alone, as before
      }
      break;
    }
    pos += size;
  }
  return moov;
}

async function parseMp4(src: Source, wantCover: boolean): Promise<Parsed> {
  const tags: TrackTags = {};
  let cover: Cover | undefined;
  const moov = await readMoov(src, wantCover);
  if (!moov) return { tags };
  const top = atoms(moov, 0, moov.length);
  const mvhd = top.find((a) => a.type === "mvhd");
  if (mvhd) {
    const v = moov[mvhd.start];
    const scale = v === 1 ? moov.readUInt32BE(mvhd.start + 20) : moov.readUInt32BE(mvhd.start + 12);
    const dur = v === 1 ? Number(moov.readBigUInt64BE(mvhd.start + 24)) : moov.readUInt32BE(mvhd.start + 16);
    if (scale && dur) tags.duration = dur / scale;
  }
  const udta = top.find((a) => a.type === "udta");
  const meta = udta && atoms(moov, udta.start, udta.end).find((a) => a.type === "meta");
  // meta is a "full" atom: 4 bytes of version/flags before its children (usually).
  const metaKids = meta && (atoms(moov, meta.start + 4, meta.end).length ? atoms(moov, meta.start + 4, meta.end) : atoms(moov, meta.start, meta.end));
  const ilst = metaKids?.find((a) => a.type === "ilst");
  if (!ilst) return { tags: dropEmpty(tags) };
  for (const item of atoms(moov, ilst.start, ilst.end)) {
    const data = atoms(moov, item.start, item.end).find((a) => a.type === "data");
    if (!data || data.end - data.start < 8) continue;
    const kind = moov.readUInt32BE(data.start) & 0xffffff;
    const value = moov.subarray(data.start + 8, data.end);
    const str = () => clean(value.toString("utf8"));
    switch (item.type) {
      case "©nam":
        tags.title = str();
        break;
      case "©ART":
        tags.artist = str();
        break;
      case "©alb":
        tags.album = str();
        break;
      case "aART":
        tags.albumArtist = str();
        break;
      case "©day":
        tags.year = year(str());
        break;
      case "©gen":
        // Several: one after another in the atom's data, or a data each.
        tags.genre = genreList(atoms(moov, item.start, item.end).filter((a) => a.type === "data").map((a) => moov.subarray(a.start + 8, a.end).toString("utf8")));
        break;
      case "gnre":
        if (value.length >= 2) tags.genre = GENRES[value.readUInt16BE(0) - 1];
        break;
      case "trkn":
        if (value.length >= 4) tags.track = value.readUInt16BE(2) || undefined;
        break;
      case "disk":
        if (value.length >= 4) tags.disc = value.readUInt16BE(2) || undefined;
        break;
      case "covr":
        tags.cover = true;
        if (wantCover && !cover) cover = { mime: kind === 14 ? "image/png" : "image/jpeg", data: Buffer.from(value) };
        break;
    }
  }
  return { tags: dropEmpty(tags), cover };
}

// --- WAV -------------------------------------------------------------------------------------

async function parseWav(src: Source): Promise<Parsed> {
  const tags: TrackTags = {};
  let pos = 12;
  let byteRate = 0;
  let dataSize = 0;
  while (pos + 8 <= src.size) {
    const h = await src.read(pos, 8);
    if (h.length < 8) break;
    const id = h.subarray(0, 4).toString("latin1");
    const len = h.readUInt32LE(4);
    const body = pos + 8;
    if (id === "fmt " && len >= 12) byteRate = (await src.read(body, 12)).readUInt32LE(8);
    else if (id === "data") dataSize = Math.min(len, src.size - body);
    else if (id === "LIST" && len < 1024 * 1024) {
      const b = await src.read(body, len);
      if (b.subarray(0, 4).toString("latin1") === "INFO") {
        let at = 4;
        while (at + 8 <= b.length) {
          const k = b.subarray(at, at + 4).toString("latin1");
          const n = b.readUInt32LE(at + 4);
          const v = clean(b.subarray(at + 8, at + 8 + n).toString("utf8"));
          if (k === "INAM") tags.title = v;
          else if (k === "IART") tags.artist = v;
          else if (k === "IPRD") tags.album = v;
          else if (k === "IGNR") tags.genre = v;
          else if (k === "ICRD") tags.year = year(v);
          else if (k === "ITRK" || k === "IPRT") tags.track = num(v);
          at += 8 + n + (n & 1);
        }
      }
    }
    pos = body + len + (len & 1);
  }
  if (byteRate && dataSize) tags.duration = dataSize / byteRate;
  return { tags: dropEmpty(tags) };
}
