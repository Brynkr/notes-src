// Writes edited tags back into a music file, without any libraries: ID3 (MP3),
// Vorbis comments (FLAC, Ogg Vorbis, Opus), MP4 atoms (M4A) and RIFF INFO (WAV).
// These are the owner's own files, so: only the edited fields change (other
// tags, pictures and the audio are carried over byte for byte), the new file is
// written beside the old one, read back and checked, and only then swapped in.
// Anything that doesn't parse cleanly is refused rather than guessed at.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { MusicTagEdit } from "../shared/types.ts";
import { GENRES, formatOf, readTags, type TrackTags } from "./musictags.ts";

export class TagWriteError extends Error {}

type Patch = MusicTagEdit;
type TextKey = "title" | "artist" | "album" | "albumArtist" | "genre";
type NumKey = "year" | "track" | "disc";
const TEXT_KEYS: TextKey[] = ["title", "artist", "album", "albumArtist", "genre"];
const NUM_KEYS: NumKey[] = ["year", "track", "disc"];

const MAX_TEXT = 1000;
const MAX_TAG = 32 * 1024 * 1024;

/** A clean copy of a patch from outside: known fields only; "" or null clears a field. */
export function validPatch(raw: unknown): Patch {
  if (!raw || typeof raw !== "object") throw new TagWriteError("Nothing to change.");
  const r = raw as Record<string, unknown>;
  const out: Patch = {};
  for (const k of TEXT_KEYS) {
    const v = r[k];
    if (v === undefined) continue;
    if (typeof v !== "string") throw new TagWriteError(`${k} must be text.`);
    // eslint-disable-next-line no-control-regex
    const t = v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
    if (t.length > MAX_TEXT) throw new TagWriteError(`${k} is too long.`);
    out[k] = t;
  }
  for (const k of NUM_KEYS) {
    const v = r[k];
    if (v === undefined) continue;
    const max = k === "year" ? 9999 : 999;
    if (v !== null && !(typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= max)) throw new TagWriteError(`${k} must be a whole number from 1 to ${max}.`);
    if (k === "year" && typeof v === "number" && v < 1000) throw new TagWriteError("The year needs four digits.");
    out[k] = v as number | null;
  }
  if (!Object.keys(out).length) throw new TagWriteError("Nothing to change.");
  return out;
}

// --- the new file: pieces of the old one and new bytes --------------------------------------

/** New bytes, or a range of the original file. */
type Piece = Buffer | { from: number; to: number } | { stream: () => AsyncIterable<Buffer> };

interface File {
  size: number;
  read(pos: number, len: number): Promise<Buffer>;
}

async function readExact(f: File, pos: number, len: number): Promise<Buffer> {
  const b = await f.read(pos, len);
  if (b.length !== len) throw damaged();
  return b;
}

const damaged = () => new TagWriteError("This file's tags are damaged or in a form Notes can't rewrite safely, so it was left alone.");

// --- ID3 -------------------------------------------------------------------------------------

const syncsafe = (b: Buffer, o: number) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
const toSyncsafe = (n: number) => Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);

interface Frame {
  id: string;
  flags: Buffer;
  body: Buffer;
}

/** ID3v2.2 frame names and what they're called from 2.3 on. */
const V22: Record<string, string> = {
  TT1: "TIT1", TT2: "TIT2", TT3: "TIT3", TP1: "TPE1", TP2: "TPE2", TP3: "TPE3", TP4: "TPE4", TAL: "TALB", TRK: "TRCK", TPA: "TPOS", TYE: "TYER",
  TCO: "TCON", TCM: "TCOM", TEN: "TENC", TBP: "TBPM", TLE: "TLEN", TCR: "TCOP", TPB: "TPUB", TXX: "TXXX", TDA: "TDAT", TIM: "TIME", TKE: "TKEY",
  TLA: "TLAN", TMT: "TMED", TOA: "TOPE", TOT: "TOAL", TOR: "TORY", TRD: "TRDA", TSS: "TSSE", COM: "COMM", ULT: "USLT", PIC: "APIC", UFI: "UFID",
  CNT: "PCNT", POP: "POPM", WXX: "WXXX", WAR: "WOAR", WAF: "WOAF", WAS: "WOAS", WCM: "WCOM", WCP: "WCOP", WPB: "WPUB",
};

const unsync = (b: Buffer) => {
  const out: number[] = [];
  for (let i = 0; i < b.length; i++) {
    out.push(b[i]);
    if (b[i] === 0xff && b[i + 1] === 0) i++;
  }
  return Buffer.from(out);
};

interface Id3 {
  version: 3 | 4;
  frames: Frame[];
  /** Bytes the old tag takes at the start of the file. */
  end: number;
}

async function readId3(f: File): Promise<Id3 | null> {
  const h = await f.read(0, 10);
  if (h.length < 10 || h.subarray(0, 3).toString("latin1") !== "ID3") return null;
  const ver = h[3];
  const flags = h[5];
  const size = syncsafe(h, 6);
  const end = 10 + size + (ver === 4 && flags & 0x10 ? 10 : 0);
  if (ver < 2 || ver > 4 || size > MAX_TAG || end > f.size || (ver === 2 && flags & 0x40)) throw damaged();
  let tag: Buffer = await readExact(f, 10, size);
  // Up to 2.3 "unsynchronisation" covers the whole tag; in 2.4 it's per frame, and the frames keep their flags.
  if (ver < 4 && flags & 0x80) tag = unsync(tag);
  let pos = 0;
  if (ver >= 3 && flags & 0x40) pos = ver === 4 ? syncsafe(tag, 0) : tag.readUInt32BE(0) + 4;
  const headLen = ver === 2 ? 6 : 10;
  const frames: Frame[] = [];
  while (pos + headLen <= tag.length && tag[pos] !== 0) {
    const id = tag.subarray(pos, pos + (ver === 2 ? 3 : 4)).toString("latin1");
    if (!/^[A-Z0-9]+$/.test(id)) throw damaged();
    const len = ver === 2 ? tag.readUIntBE(pos + 3, 3) : ver === 4 ? syncsafe(tag, pos + 4) : tag.readUInt32BE(pos + 4);
    const body = pos + headLen;
    if (body + len > tag.length) throw damaged();
    let data = tag.subarray(body, body + len);
    pos = body + len;
    if (!len) continue;
    if (ver === 2) {
      const to = V22[id];
      if (!to) continue; // nothing like it after 2.2 (equaliser settings and such)
      if (to === "APIC") {
        const format = data.subarray(1, 4).toString("latin1").toLowerCase();
        data = Buffer.concat([data.subarray(0, 1), Buffer.from(`image/${format === "png" ? "png" : "jpeg"}\0`, "latin1"), data.subarray(4)]);
      }
      frames.push({ id: to, flags: Buffer.alloc(2), body: data });
    } else frames.push({ id, flags: Buffer.from([tag[body - 2], tag[body - 1]]), body: data });
  }
  return { version: ver === 4 ? 4 : 3, frames, end };
}

const isLatin1 = (s: string) => !/[^\u0000-ÿ]/.test(s);

function textFrame(id: string, value: string, version: 3 | 4): Frame {
  const body = isLatin1(value)
    ? Buffer.concat([Buffer.from([0]), Buffer.from(value, "latin1")])
    : version === 4
      ? Buffer.concat([Buffer.from([3]), Buffer.from(value, "utf8")])
      : Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from(value, "utf16le")]);
  return { id, flags: Buffer.alloc(2), body };
}

function frameText(f: Frame | undefined): string {
  if (!f) return "";
  const enc = f.body[0];
  let b = f.body.subarray(1);
  let s: string;
  if (enc === 1 || enc === 2) {
    const be = enc === 2 || (b[0] === 0xfe && b[1] === 0xff);
    if ((b[0] === 0xfe && b[1] === 0xff) || (b[0] === 0xff && b[1] === 0xfe)) b = b.subarray(2);
    const copy = Buffer.from(b.subarray(0, b.length & ~1));
    if (be) copy.swap16();
    s = copy.toString("utf16le");
  } else s = b.toString(enc === 3 ? "utf8" : "latin1");
  return s.split("\u0000")[0].trim();
}

function patchFrames(frames: Frame[], patch: Patch, version: 3 | 4): Frame[] {
  let out = frames.slice();
  const set = (ids: string[], id: string, value: string) => {
    const at = out.findIndex((f) => ids.includes(f.id));
    out = out.filter((f) => !ids.includes(f.id));
    if (value) out.splice(at < 0 ? out.length : Math.min(at, out.length), 0, textFrame(id, value, version));
  };
  const text: [TextKey, string][] = [["title", "TIT2"], ["artist", "TPE1"], ["album", "TALB"], ["albumArtist", "TPE2"], ["genre", "TCON"]];
  for (const [key, id] of text) if (patch[key] !== undefined) set([id], id, patch[key]!);
  // "3/12": the total stays.
  for (const [key, id] of [["track", "TRCK"], ["disc", "TPOS"]] as const) {
    const v = patch[key];
    if (v === undefined) continue;
    const total = /\/\s*\d+/.exec(frameText(out.find((f) => f.id === id)))?.[0] ?? "";
    set([id], id, v === null ? "" : `${v}${total}`);
  }
  if (patch.year !== undefined) {
    const id = version === 4 ? "TDRC" : "TYER";
    // With the year cleared the original release date goes too: players would show it instead.
    set(patch.year === null ? ["TDRC", "TYER", "TDOR"] : ["TDRC", "TYER"], id, patch.year === null ? "" : String(patch.year));
  }
  return out;
}

function buildId3(version: 3 | 4, frames: Frame[]): Buffer {
  const parts: Buffer[] = [];
  for (const f of frames) {
    const head = Buffer.alloc(10);
    head.write(f.id, 0, "latin1");
    if (version === 4) toSyncsafe(f.body.length).copy(head, 4);
    else head.writeUInt32BE(f.body.length, 4);
    f.flags.copy(head, 8);
    parts.push(head, f.body);
  }
  parts.push(Buffer.alloc(1024)); // room for the next edit by a tagger that works in place
  const body = Buffer.concat(parts);
  if (body.length >= 1 << 28) throw damaged();
  return Buffer.concat([Buffer.from("ID3"), Buffer.from([version, 0, 0]), toSyncsafe(body.length), body]);
}

function patchId3v1(old: Buffer, patch: Patch): Buffer {
  const b = Buffer.from(old);
  const put = (at: number, len: number, v: string) => {
    b.fill(0, at, at + len);
    b.write(v.replace(/[^\u0000-ÿ]/gu, "?"), at, len, "latin1");
  };
  if (patch.title !== undefined) put(3, 30, patch.title);
  if (patch.artist !== undefined) put(33, 30, patch.artist);
  if (patch.album !== undefined) put(63, 30, patch.album);
  if (patch.year !== undefined) put(93, 4, patch.year === null ? "" : String(patch.year));
  // ID3v1.1 keeps the track number in the comment's last byte.
  if (patch.track !== undefined && (b[125] === 0 || patch.track !== null)) {
    b[125] = 0;
    b[126] = patch.track !== null && patch.track <= 255 ? patch.track : 0;
  }
  if (patch.genre !== undefined) {
    const i = GENRES.findIndex((g) => g.toLowerCase() === patch.genre!.toLowerCase());
    b[127] = i < 0 ? 255 : i;
  }
  return b;
}

/** What an MP3 with only an ID3v1 tag had, so the new ID3v2 tag in front says it all. */
function fromId3v1(b: Buffer): Patch {
  const s = (from: number, len: number) => b.subarray(from, from + len).toString("latin1").split("\u0000")[0].trim();
  const out: Patch = {};
  if (s(3, 30)) out.title = s(3, 30);
  if (s(33, 30)) out.artist = s(33, 30);
  if (s(63, 30)) out.album = s(63, 30);
  if (/^\d{4}$/.test(s(93, 4))) out.year = Number(s(93, 4));
  if (b[125] === 0 && b[126]) out.track = b[126];
  if (GENRES[b[127]]) out.genre = GENRES[b[127]];
  return out;
}

async function writeMp3(f: File, id3: Id3 | null, patch: Patch): Promise<Piece[]> {
  const v1 = f.size >= 128 && (await f.read(f.size - 128, 3)).toString("latin1") === "TAG" ? await readExact(f, f.size - 128, 128) : null;
  const version = id3?.version ?? 3;
  const frames = id3 ? id3.frames : v1 ? patchFrames([], fromId3v1(v1), version) : [];
  const out: Piece[] = [buildId3(version, patchFrames(frames, patch, version))];
  const start = id3?.end ?? 0;
  if (v1) out.push({ from: start, to: f.size - 128 }, patchId3v1(v1, patch));
  else out.push({ from: start, to: f.size });
  return out;
}

// --- Vorbis comments (FLAC, Ogg) ------------------------------------------------------------

const VORBIS: Record<keyof Patch, string[]> = {
  title: ["TITLE"],
  artist: ["ARTIST"],
  album: ["ALBUM"],
  albumArtist: ["ALBUMARTIST", "ALBUM ARTIST", "ALBUM_ARTIST"],
  genre: ["GENRE"],
  track: ["TRACKNUMBER", "TRACK"],
  disc: ["DISCNUMBER", "DISC"],
  year: ["DATE", "YEAR"],
};

/** A comment block (from the vendor string at `at`), patched; and where it ended in the old bytes. */
function patchComments(b: Buffer, at: number, patch: Patch): { body: Buffer; end: number } {
  const need = (n: number) => {
    if (n > b.length) throw damaged();
  };
  need(at + 4);
  const vendorEnd = at + 4 + b.readUInt32LE(at);
  need(vendorEnd + 4);
  const vendor = b.subarray(at, vendorEnd);
  const count = b.readUInt32LE(vendorEnd);
  let pos = vendorEnd + 4;
  const comments: Buffer[] = [];
  for (let i = 0; i < count; i++) {
    need(pos + 4);
    const len = b.readUInt32LE(pos);
    need(pos + 4 + len);
    comments.push(b.subarray(pos + 4, pos + 4 + len));
    pos += 4 + len;
  }
  const keyOf = (c: Buffer) => c.subarray(0, Math.max(0, c.indexOf(0x3d))).toString("latin1").toUpperCase();
  let list = comments;
  for (const field of Object.keys(patch) as (keyof Patch)[]) {
    const keys = field === "year" && patch.year === null ? [...VORBIS.year, "ORIGINALDATE"] : VORBIS[field];
    const first = list.findIndex((c) => keys.includes(keyOf(c)));
    list = list.filter((c) => !keys.includes(keyOf(c)));
    const v = patch[field];
    if (v !== null && v !== undefined && v !== "") list.splice(first < 0 ? list.length : Math.min(first, list.length), 0, Buffer.from(`${keys[0]}=${v}`, "utf8"));
  }
  const u32 = (n: number) => {
    const x = Buffer.alloc(4);
    x.writeUInt32LE(n);
    return x;
  };
  return { body: Buffer.concat([vendor, u32(list.length), ...list.flatMap((c) => [u32(c.length), c])]), end: pos };
}

async function writeFlac(f: File, id3: Id3 | null, patch: Patch): Promise<Piece[]> {
  const start = id3?.end ?? 0;
  let pos = start + 4;
  const blocks: { type: number; body: Buffer }[] = [];
  for (let last = false; !last; ) {
    const h = await readExact(f, pos, 4);
    last = (h[0] & 0x80) !== 0;
    const type = h[0] & 0x7f;
    const len = h.readUIntBE(1, 3);
    if (type === 127 || blocks.length > 128) throw damaged();
    if (type !== 1) blocks.push({ type, body: await readExact(f, pos + 4, len) }); // padding is made afresh
    pos += 4 + len;
  }
  const at = blocks.findIndex((b) => b.type === 4);
  const vendor = Buffer.from("Notes");
  const empty = Buffer.alloc(8 + vendor.length);
  empty.writeUInt32LE(vendor.length, 0);
  vendor.copy(empty, 4);
  const comments = patchComments(at < 0 ? empty : blocks[at].body, 0, patch).body;
  if (at < 0) blocks.splice(1, 0, { type: 4, body: comments });
  else blocks[at] = { type: 4, body: comments };
  blocks.push({ type: 1, body: Buffer.alloc(4096) });
  const out: Piece[] = [];
  // An ID3 tag in front of a FLAC (some taggers do): edited too, or a cleared field would come back from it.
  if (id3) out.push(buildId3(id3.version, patchFrames(id3.frames, patch, id3.version)));
  out.push(Buffer.from("fLaC"));
  blocks.forEach((b, i) => {
    if (b.body.length >= 1 << 24) throw new TagWriteError("These tags are too big for a FLAC file.");
    const h = Buffer.alloc(4);
    h[0] = (i === blocks.length - 1 ? 0x80 : 0) | b.type;
    h.writeUIntBE(b.body.length, 1, 3);
    out.push(h, b.body);
  });
  out.push({ from: pos, to: f.size });
  return out;
}

// --- Ogg pages --------------------------------------------------------------------------------

const CRC = new Uint32Array(256).map((_, i) => {
  let r = i << 24;
  for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
  return r >>> 0;
});

export function oggCrc(page: Buffer): number {
  let c = 0;
  for (let i = 0; i < page.length; i++) c = ((c << 8) ^ CRC[((c >>> 24) ^ page[i]) & 0xff]) >>> 0;
  return c;
}

function sealPage(page: Buffer): Buffer {
  page.writeUInt32LE(0, 22);
  page.writeUInt32LE(oggCrc(page), 22);
  return page;
}

interface Page {
  head: Buffer;
  segs: Buffer;
  length: number;
}

async function pageAt(f: File, pos: number): Promise<Page> {
  const head = await readExact(f, pos, 27);
  if (head.subarray(0, 4).toString("latin1") !== "OggS" || head[4] !== 0) throw damaged();
  const segs = await readExact(f, pos + 27, head[26]);
  return { head, segs, length: 27 + segs.length + segs.reduce((a, s) => a + s, 0) };
}

/** `packets` laid out in fresh pages, numbered from `seq`. */
function paginate(packets: Buffer[], serial: number, seq: number): Buffer[] {
  const segs: { len: number; data: Buffer; ends: boolean }[] = [];
  for (const p of packets) {
    for (let off = 0; ; off += 255) {
      const len = Math.min(255, p.length - off);
      segs.push({ len, data: p.subarray(off, off + len), ends: len < 255 });
      if (len < 255) break;
    }
  }
  const pages: Buffer[] = [];
  let continued = false;
  for (let i = 0; i < segs.length; i += 255) {
    const part = segs.slice(i, i + 255);
    const head = Buffer.alloc(27);
    head.write("OggS", 0, "latin1");
    head[5] = continued ? 1 : 0;
    // Header pages sit at position 0; -1 where no packet ends on the page.
    head.writeBigInt64LE(part.some((s) => s.ends) ? 0n : -1n, 6);
    head.writeUInt32LE(serial, 14);
    head.writeUInt32LE(seq++, 18);
    head[26] = part.length;
    pages.push(sealPage(Buffer.concat([head, Buffer.from(part.map((s) => s.len)), ...part.map((s) => s.data)])));
    continued = !part[part.length - 1].ends;
  }
  return pages;
}

async function writeOgg(f: File, patch: Patch): Promise<Piece[]> {
  const first = await pageAt(f, 0);
  const serial = first.head.readUInt32LE(14);
  const ident = await readExact(f, 27 + first.segs.length, first.length - 27 - first.segs.length);
  const opus = ident.subarray(0, 8).toString("latin1") === "OpusHead";
  if (!opus && ident.subarray(1, 7).toString("latin1") !== "vorbis") throw new TagWriteError("Notes can edit Ogg Vorbis and Opus files, not this kind of Ogg.");
  const want = opus ? 1 : 2; // the comments, and for Vorbis the setup header after them
  const packets: Buffer[] = [];
  let current: Buffer[] = [];
  let pos = first.length;
  let oldPages = 0;
  let total = 0;
  while (packets.length < want) {
    const p = await pageAt(f, pos);
    // Several streams woven together (video, say): not something to rewrite.
    if (p.head.readUInt32LE(14) !== serial) throw damaged();
    const payload = await readExact(f, pos + 27 + p.segs.length, p.length - 27 - p.segs.length);
    total += payload.length;
    if (total > MAX_TAG) throw damaged();
    let off = 0;
    let run = 0;
    for (let i = 0; i < p.segs.length; i++) {
      run += p.segs[i];
      if (p.segs[i] === 255) continue;
      current.push(payload.subarray(off, off + run));
      packets.push(Buffer.concat(current));
      current = [];
      off += run;
      run = 0;
      // The audio has to start on a page of its own (the specs say it does).
      if (packets.length === want && i !== p.segs.length - 1) throw damaged();
    }
    if (run) {
      if (packets.length >= want) throw damaged();
      current.push(payload.subarray(off, off + run));
    }
    pos += p.length;
    oldPages++;
  }
  const comments = packets[0];
  const magic = opus ? 8 : 7;
  if (comments.subarray(0, magic).toString("latin1") !== (opus ? "OpusTags" : "\x03vorbis")) throw damaged();
  const patched = patchComments(comments, magic, patch);
  // After the list: Vorbis's framing bit; in Opus, padding, or data that has to be kept (its first byte is odd).
  const rest = comments.subarray(patched.end);
  const tail = opus ? (rest.length && rest[0] & 1 ? rest : Buffer.alloc(0)) : Buffer.from([1]);
  packets[0] = Buffer.concat([comments.subarray(0, magic), patched.body, tail]);
  const pages = paginate(packets, serial, 1);
  const shift = pages.length - oldPages;
  const from = pos;
  const out: Piece[] = [{ from: 0, to: first.length }, ...pages];
  if (!shift) out.push({ from, to: f.size });
  else
    out.push({
      // More or fewer header pages than before: every page after them is renumbered (and its checksum redone).
      stream: async function* () {
        let at = from;
        let batch: Buffer[] = [];
        let size = 0;
        while (at < f.size) {
          const p = await pageAt(f, at);
          const page = await readExact(f, at, p.length);
          if (page.readUInt32LE(14) === serial) {
            page.writeUInt32LE((page.readUInt32LE(18) + shift) >>> 0, 18);
            sealPage(page);
          }
          batch.push(page);
          size += page.length;
          at += p.length;
          if (size > 256 * 1024) {
            yield Buffer.concat(batch);
            batch = [];
            size = 0;
          }
        }
        if (size) yield Buffer.concat(batch);
      },
    });
  return out;
}

// --- MP4 ---------------------------------------------------------------------------------------

interface Atom {
  type: string;
  at: number;
  body: number;
  end: number;
}

function atoms(b: Buffer, from: number, to: number): Atom[] {
  const out: Atom[] = [];
  let pos = from;
  while (pos + 8 <= to) {
    const size = b.readUInt32BE(pos);
    const type = b.subarray(pos + 4, pos + 8).toString("latin1");
    if (size === 0 && type === "\0\0\0\0") break; // QuickTime's end of a list
    if (size < 8 || pos + size > to) throw damaged();
    out.push({ type, at: pos, body: pos + 8, end: pos + size });
    pos += size;
  }
  return out;
}

function atom(type: string, ...body: Buffer[]): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.reduce((a, b) => a + b.length, 0), 0);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, ...body]);
}

function dataAtom(kind: number, value: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(kind, 0);
  return atom("data", head, value);
}

function patchItems(ilst: Buffer, patch: Patch): Buffer {
  const items = atoms(ilst, 8, ilst.length).map((a) => ({ type: a.type, bytes: ilst.subarray(a.at, a.end) }));
  let list = items;
  const set = (types: string[], made: Buffer | null) => {
    const first = list.findIndex((i) => types.includes(i.type));
    list = list.filter((i) => !types.includes(i.type));
    if (made) list.splice(first < 0 ? list.length : Math.min(first, list.length), 0, { type: types[0], bytes: made });
  };
  const str = (type: string, v: string) => (v ? atom(type, dataAtom(1, Buffer.from(v, "utf8"))) : null);
  if (patch.title !== undefined) set(["©nam"], str("©nam", patch.title));
  if (patch.artist !== undefined) set(["©ART"], str("©ART", patch.artist));
  if (patch.album !== undefined) set(["©alb"], str("©alb", patch.album));
  if (patch.albumArtist !== undefined) set(["aART"], str("aART", patch.albumArtist));
  if (patch.genre !== undefined) set(["©gen", "gnre"], str("©gen", patch.genre));
  if (patch.year !== undefined) set(["©day"], str("©day", patch.year === null ? "" : String(patch.year)));
  for (const [key, type, length] of [["track", "trkn", 8], ["disc", "disk", 6]] as const) {
    const v = patch[key];
    if (v === undefined) continue;
    const old = list.find((i) => i.type === type)?.bytes;
    // item header 8, data header 16: then 2 bytes of nothing, the number, the total.
    const total = old && old.length >= 30 ? old.readUInt16BE(28) : 0;
    let made: Buffer | null = null;
    if (v !== null) {
      const value = Buffer.alloc(length);
      value.writeUInt16BE(v, 2);
      value.writeUInt16BE(total, 4);
      made = atom(type, dataAtom(0, value));
    }
    set([type], made);
  }
  return atom("ilst", ...list.map((i) => i.bytes));
}

/** `moov` with its tag list patched (made, with the boxes around it, if there was none). */
function patchMoov(moov: Buffer, patch: Patch): Buffer {
  /** `parent` (a whole atom) with `child` in place of `old`, or added at the end of its children. */
  const splice = (parent: Buffer, old: Atom | undefined, child: Buffer, listEnd: number) => {
    const out = Buffer.concat([parent.subarray(0, old ? old.at : listEnd), child, parent.subarray(old ? old.end : listEnd)]);
    out.writeUInt32BE(out.length, 0);
    return out;
  };
  const endOf = (list: Atom[], from: number) => list.at(-1)?.end ?? from;
  const inMoov = atoms(moov, 8, moov.length);
  if (inMoov.some((a) => a.type === "mvex")) throw new TagWriteError("Notes can't edit this kind of M4A (a fragmented one).");
  const udtaAt = inMoov.find((a) => a.type === "udta");
  const udta = udtaAt ? moov.subarray(udtaAt.at, udtaAt.end) : atom("udta");
  const inUdta = atoms(udta, 8, udta.length);
  const metaAt = inUdta.find((a) => a.type === "meta");
  const hdlr = atom("hdlr", Buffer.alloc(8), Buffer.from("mdirappl", "latin1"), Buffer.alloc(9));
  const meta = metaAt ? udta.subarray(metaAt.at, metaAt.end) : atom("meta", Buffer.alloc(4), hdlr);
  // meta usually starts with 4 bytes of version and flags; QuickTime's doesn't.
  const kidsFrom = meta.length >= 16 && meta.subarray(12, 16).toString("latin1") === "hdlr" ? 8 : 12;
  const inMeta = atoms(meta, kidsFrom, meta.length);
  const ilstAt = inMeta.find((a) => a.type === "ilst");
  const ilst = patchItems(ilstAt ? meta.subarray(ilstAt.at, ilstAt.end) : atom("ilst"), patch);
  const newMeta = splice(meta, ilstAt, ilst, endOf(inMeta, kidsFrom));
  const newUdta = splice(udta, metaAt, newMeta, endOf(inUdta, 8));
  return splice(moov, udtaAt, newUdta, endOf(inMoov, 8));
}

/** The audio's chunk offsets are from the start of the file: whatever came after moov has moved by `by`. */
function moveOffsets(moov: Buffer, after: number, by: number): void {
  const walk = (from: number, to: number) => {
    for (const a of atoms(moov, from, to)) {
      if (a.type === "trak" || a.type === "mdia" || a.type === "minf" || a.type === "stbl") walk(a.body, a.end);
      else if (a.type === "stco" || a.type === "co64") {
        const wide = a.type === "co64";
        const n = moov.readUInt32BE(a.body + 4);
        if (a.body + 8 + n * (wide ? 8 : 4) > a.end) throw damaged();
        for (let i = 0; i < n; i++) {
          const p = a.body + 8 + i * (wide ? 8 : 4);
          const v = wide ? Number(moov.readBigUInt64BE(p)) : moov.readUInt32BE(p);
          if (v < after) continue;
          if (wide) moov.writeBigUInt64BE(BigInt(v + by), p);
          else if (v + by > 0xffffffff) throw damaged();
          else moov.writeUInt32BE(v + by, p);
        }
      }
    }
  };
  walk(8, moov.length);
}

async function writeMp4(f: File, patch: Patch): Promise<Piece[]> {
  let pos = 0;
  let moov: { at: number; size: number } | null = null;
  while (pos + 8 <= f.size) {
    const h = await f.read(pos, 16);
    let size = h.readUInt32BE(0);
    const type = h.subarray(4, 8).toString("latin1");
    if (size === 1) size = Number(h.readBigUInt64BE(8));
    else if (size === 0) size = f.size - pos;
    if (size < 8 || pos + size > f.size) throw damaged();
    if (type === "moof") throw new TagWriteError("Notes can't edit this kind of M4A (a fragmented one).");
    if (type === "moov") {
      if (moov || h.readUInt32BE(0) < 8 || size > MAX_TAG * 2) throw damaged();
      moov = { at: pos, size };
    }
    pos += size;
  }
  if (!moov) throw damaged();
  const made = patchMoov(await readExact(f, moov.at, moov.size), patch);
  const by = made.length - moov.size;
  if (by) moveOffsets(made, moov.at + moov.size, by);
  return [{ from: 0, to: moov.at }, made, { from: moov.at + moov.size, to: f.size }];
}

// --- WAV ---------------------------------------------------------------------------------------

const INFO: [keyof Patch, string[]][] = [["title", ["INAM"]], ["artist", ["IART"]], ["album", ["IPRD"]], ["genre", ["IGNR"]], ["year", ["ICRD"]], ["track", ["ITRK", "IPRT"]]];

async function writeWav(f: File, patch: Patch, before: TrackTags): Promise<Piece[]> {
  const artist = patch.artist ?? before.artist ?? "";
  if ((patch.albumArtist && patch.albumArtist !== artist) || patch.disc) throw new TagWriteError("WAV files can't hold an album artist or a disc number.");
  const chunk = (id: string, body: Buffer) => {
    const h = Buffer.alloc(8);
    h.write(id, 0, "latin1");
    h.writeUInt32LE(body.length, 4);
    return Buffer.concat([h, body, Buffer.alloc(body.length & 1)]);
  };
  const entries: { id: string; bytes: Buffer }[] = [];
  const chunks: Piece[] = [];
  let length = 4; // "WAVE"
  let pos = 12;
  while (pos + 8 <= f.size) {
    const h = await readExact(f, pos, 8);
    const id = h.subarray(0, 4).toString("latin1");
    const len = h.readUInt32LE(4);
    if (pos + 8 + len > f.size) throw damaged();
    const next = Math.min(f.size, pos + 8 + len + (len & 1));
    const body = id === "LIST" && len >= 4 && len < 1024 * 1024 ? await readExact(f, pos + 8, len) : null;
    if (body && body.subarray(0, 4).toString("latin1") === "INFO") {
      for (let at = 4; at + 8 <= body.length; ) {
        const n = body.readUInt32LE(at + 4);
        if (at + 8 + n > body.length) throw damaged();
        const k = body.subarray(at, at + 4).toString("latin1");
        entries.push({ id: k, bytes: chunk(k, body.subarray(at + 8, at + 8 + n)) });
        at += 8 + n + (n & 1);
      }
    } else {
      chunks.push({ from: pos, to: next });
      length += next - pos;
      if ((next - pos) & 1) {
        chunks.push(Buffer.alloc(1)); // a last chunk without its padding byte
        length++;
      }
    }
    pos = next;
  }
  let list = entries;
  for (const [field, ids] of INFO) {
    const v = patch[field];
    if (v === undefined) continue;
    list = list.filter((e) => !ids.includes(e.id));
    if (v !== null && v !== "") list.push({ id: ids[0], bytes: chunk(ids[0], Buffer.from(`${v}\0`, "utf8")) });
  }
  if (list.length) {
    const made = chunk("LIST", Buffer.concat([Buffer.from("INFO"), ...list.map((e) => e.bytes)]));
    chunks.unshift(made);
    length += made.length;
  }
  if (length > 0xffffffff) throw damaged();
  const head = Buffer.alloc(12);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(length, 4);
  head.write("WAVE", 8, "latin1");
  return [head, ...chunks];
}

// --- putting it together -------------------------------------------------------------------------

async function plan(f: File, file: string, patch: Patch, before: TrackTags): Promise<Piece[]> {
  const head = await f.read(0, 12);
  if (head.subarray(4, 8).toString("latin1") === "ftyp") return writeMp4(f, patch);
  if (head.subarray(0, 4).toString("latin1") === "OggS") return writeOgg(f, patch);
  if (head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WAVE") return writeWav(f, patch, before);
  const id3 = await readId3(f);
  if ((await f.read(id3?.end ?? 0, 4)).toString("latin1") === "fLaC") return writeFlac(f, id3, patch);
  if (formatOf(file) === "mp3" && !file.toLowerCase().endsWith(".aac")) return writeMp3(f, id3, patch);
  throw new TagWriteError("Notes can't edit the tags of this kind of file (MP3, M4A, FLAC, Ogg, Opus and WAV work).");
}

async function copyPieces(src: fsp.FileHandle, pieces: Piece[], to: string, mode: number): Promise<void> {
  await pipeline(async function* () {
    for (const p of pieces) {
      if (Buffer.isBuffer(p)) yield p;
      else if ("stream" in p) yield* p.stream();
      else {
        for (let at = p.from; at < p.to; ) {
          const buf = Buffer.alloc(Math.min(1024 * 1024, p.to - at));
          const { bytesRead } = await src.read(buf, 0, buf.length, at);
          if (!bytesRead) throw new TagWriteError("The file changed while it was being read.");
          at += bytesRead;
          yield buf.subarray(0, bytesRead);
        }
      }
    }
  }, fs.createWriteStream(to, { flags: "wx", mode, flush: true }));
}

/** Did the rewritten file come out saying what was asked, and still the same song? */
function check(before: TrackTags, after: TrackTags, patch: Patch, wav: boolean): void {
  for (const k of Object.keys(patch) as (keyof Patch)[]) {
    if (wav && (k === "albumArtist" || k === "disc")) continue;
    const want = patch[k] === "" || patch[k] === null ? undefined : patch[k];
    // A number as a genre reads back as its name.
    if (k === "genre" && typeof want === "string" && /^\(?\d+/.test(want)) continue;
    if (after[k] !== want) throw new TagWriteError(`The rewritten file didn't read back right (${k}), so the original was kept.`);
  }
  const length = Math.abs((after.duration ?? 0) - (before.duration ?? 0));
  if (length > 1 || (before.cover && !after.cover)) throw new TagWriteError("The rewritten file didn't read back right, so the original was kept.");
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `tmp` takes `file`'s place. On Windows a file being played (or scanned by antivirus) can't be written over, so it steps aside first. */
async function swap(tmp: string, file: string): Promise<void> {
  const aside = `${tmp}.old`;
  for (let tries = 0; ; tries++) {
    try {
      await fsp.rename(tmp, file);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") throw err;
    }
    try {
      await fsp.rename(file, aside);
      try {
        await fsp.rename(tmp, file);
      } catch (err) {
        await fsp.rename(aside, file); // put the original back
        throw err;
      }
      await fsp.rm(aside, { force: true }).catch(() => undefined);
      return;
    } catch (err) {
      if (tries >= 5) throw new TagWriteError(`Another program has the file open (${(err as NodeJS.ErrnoException).code ?? "busy"}). Close it there and try again.`);
      await pause(150 * (tries + 1));
    }
  }
}

/** Change `patch`'s fields in `file`'s tags. Throws (leaving the file as it was) if that can't be done safely. */
export async function writeTags(file: string, patch: Patch): Promise<void> {
  const st = await fsp.stat(file);
  try {
    await fsp.access(file, fs.constants.W_OK);
  } catch {
    throw new TagWriteError("Notes isn't allowed to change this file (is it read-only?).");
  }
  const before = await readTags(file);
  const ext = path.extname(file);
  // Hidden (the library skips dot files) and with the same extension, so it reads back the same way.
  const tmp = path.join(path.dirname(file), `.notes-tags-${process.pid}-${Date.now().toString(36)}${ext}`);
  const src = await fsp.open(file, "r");
  try {
    try {
      const f: File = {
        size: st.size,
        async read(pos, len) {
          const buf = Buffer.alloc(Math.max(0, Math.min(len, st.size - pos)));
          let got = 0;
          while (got < buf.length) {
            const { bytesRead } = await src.read(buf, got, buf.length - got, pos + got);
            if (!bytesRead) break;
            got += bytesRead;
          }
          return buf.subarray(0, got);
        },
      };
      const wav = (await f.read(0, 4)).toString("latin1") === "RIFF";
      await copyPieces(src, await plan(f, file, patch, before), tmp, st.mode);
      check(before, await readTags(tmp), patch, wav);
      const now = await fsp.stat(file);
      if (now.mtimeMs !== st.mtimeMs || now.size !== st.size) throw new TagWriteError("The file changed while it was being edited. Try again.");
    } finally {
      await src.close();
    }
    await fsp.chmod(tmp, st.mode);
    await swap(tmp, file);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    if (err instanceof TagWriteError) throw err;
    if (err instanceof RangeError) throw damaged();
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES" || code === "EROFS") throw new TagWriteError("Notes isn't allowed to change this file (is it read-only?).");
    if (code === "ENOSPC") throw new TagWriteError("There isn't room on the disk to rewrite this file.");
    throw err;
  }
}
