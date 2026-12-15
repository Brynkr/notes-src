// The audiobook player's library (desktop only, like music and podcasts): the
// books under the folders chosen in the player, and where you got to in each.
// A book is one audio file, or the audio files of a folder (its parts). Tags and
// chapters are cached by file size and time, so a restart reads nothing again.
// Everything is kept in dataDir/audiobooks/ (state.json: the folders and the
// positions; library.json: the cache), on this computer only.
// Nothing is read, from that folder or the library, until a page with the add-on
// switched on first asks (ready()): switched off, it costs nothing.

import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { AudiobookChapterDto, AudiobookDto, AudiobookLibraryDto, AudiobookStateDto } from "../shared/types.ts";
import { readBookExtras } from "./audiobooktags.ts";
import { log } from "./log.ts";
import { audioType, COVER_EXTS, COVER_NAMES, eachLimited } from "./music.ts";
import { formatOf, readCover, readTags, type Cover } from "./musictags.ts";

const MAX_FILES = 50_000;
const MAX_IMAGES = 20_000;
/** Folders listed at once. */
const PARALLEL_DIRS = 16;
/** Files read at once: few, since a long M4B's index (read whole) can be tens of megabytes. */
const PARALLEL_FILES = 6;

const idOf = (key: string) => createHash("sha1").update(key).digest("base64url").slice(0, 12);
/** "Part 2" before "Part 10"; the same on every computer. */
const natural = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
/** A folder that is one disc or part of a book, not a book: its files belong to the folder above. */
const DISC = /^(?:cd|dis[ck]|part|vol(?:ume)?)[\s._-]*\d+$/i;
/** "(Disc 2)", "- Part 3", ", CD 1 of 4" at the end of an album tag. */
const DISC_SUFFIX = /[\s\-–—,:([]*(?:cd|dis[ck]|part|pt|vol(?:ume)?)\.?\s*\d+(?:\s*(?:of|\/)\s*\d+)?[)\]]?\s*$/i;

/** What a book needs from one of its files: cached, so short names. */
export interface BookFileInfo {
  title?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  year?: number;
  /** Seconds. */
  duration?: number;
  /** Has an embedded picture. */
  cover?: boolean;
  narrator?: string;
  /** [start in seconds, title]. */
  chapters?: [number, string][];
}

interface CacheEntry {
  mtime: number;
  size: number;
  info: BookFileInfo;
}

interface CacheFile {
  version: 1;
  roots: Record<string, Record<string, CacheEntry>>;
}

/** Where a book got to, as saved: by the part's file (inside its library folder), so parts added or removed don't move it. */
interface Stored {
  file: string;
  pos: number;
  finished: boolean;
  at: number;
}

interface StateFile {
  version: 1;
  folders: string[];
  books: Record<string, Stored>;
}

/** An audio file found by a scan. */
export interface FoundFile {
  /** Inside its library folder, "/"-separated. */
  rel: string;
  mtime: number;
  info: BookFileInfo;
}

/** A book as grouped from the files, before its picture is looked at. */
export interface GroupedBook {
  dto: AudiobookDto;
  /** Its parts, inside the library folder. */
  rels: string[];
  /** The first part with an embedded picture (-1: none). */
  coverPart: number;
  /** A picture file for it, inside the library folder (null: none). */
  image: string | null;
}

interface Book extends GroupedBook {
  /** The library folder it's in. */
  base: string;
}

export class AudiobookError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const stemOf = (rel: string) => rel.slice(rel.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");
const lastOf = (dir: string) => dir.slice(dir.lastIndexOf("/") + 1);

/** The folder a file's book is in: its own, or the one above a "CD 1" / "Part 2" folder. */
function bookDir(rel: string): string {
  const parts = rel.split("/").slice(0, -1);
  while (parts.length && DISC.test(parts[parts.length - 1])) parts.pop();
  return parts.join("/");
}

/** An album tag as a key: "The Hobbit (Disc 2)" and "the hobbit" are one book. */
export function albumKey(album: string): string {
  return album.replace(DISC_SUFFIX, "").replace(/\s+/g, " ").trim().toLowerCase() || album.trim().toLowerCase();
}

/**
 * Group one library folder's audio files into books:
 *  - files of one folder with the same album tag are one book ("CD 1", "Part 2"
 *    folders count as the folder above);
 *  - an .m4b with no album tag is a book by itself;
 *  - a folder's other untagged files are one book, named after the folder.
 * Parts play in natural order of their names. Chapters come from the files, else
 * each part of a book in several files is a chapter. `rootName` names a book made
 * of the library folder's own loose files.
 */
export function groupBooks(root: number, base: string, rootName: string, files: FoundFile[], images: string[] = []): GroupedBook[] {
  const dirs = new Map<string, FoundFile[]>();
  for (const f of files) {
    const d = bookDir(f.rel);
    const list = dirs.get(d);
    if (list) list.push(f);
    else dirs.set(d, [f]);
  }
  const imagesIn = new Map<string, string[]>();
  for (const img of images) {
    const d = bookDir(img);
    const list = imagesIn.get(d);
    if (list) list.push(img);
    else imagesIn.set(d, [img]);
  }
  const out: GroupedBook[] = [];
  for (const [dir, list] of dirs) {
    list.sort((a, b) => natural.compare(a.rel, b.rel));
    const albums = new Map<string, FoundFile[]>();
    const alone: FoundFile[] = [];
    const loose: FoundFile[] = [];
    for (const f of list) {
      const key = f.info.album ? albumKey(f.info.album) : "";
      if (key) {
        const g = albums.get(key);
        if (g) g.push(f);
        else albums.set(key, [f]);
      } else if (/\.m4b$/i.test(f.rel)) alone.push(f);
      else loose.push(f);
    }
    const groups: { kind: "album" | "folder" | "file"; key: string; files: FoundFile[] }[] = [];
    for (const [key, g] of albums) groups.push({ kind: "album", key, files: g });
    for (const f of alone) groups.push({ kind: "file", key: "", files: [f] });
    if (loose.length === 1) groups.push({ kind: "file", key: "", files: loose });
    else if (loose.length) groups.push({ kind: "folder", key: "", files: loose });
    const imgs = (imagesIn.get(dir) ?? []).slice().sort((a, b) => a.split("/").length - b.split("/").length || natural.compare(a, b));
    for (const g of groups) {
      const first = g.files[0].info;
      const single = g.files.length === 1;
      const dirName = dir ? lastOf(dir) : rootName;
      const stem = stemOf(g.files[0].rel);
      // What the names say, when the tags don't.
      const named = g.kind === "file" || (single && groups.length > 1) ? stem : dirName;
      let title = g.kind === "album" ? first.album! : g.kind === "file" ? first.title ?? stem : dirName;
      let author = first.albumArtist ?? first.artist ?? "";
      if (!author) {
        const m = /^(.+?)\s+-\s+(.+)$/.exec(named); // "Author - Title"
        if (m) {
          author = m[1];
          if (title === named) title = m[2];
        } else {
          // The folder above the book's: Author/Book/…; a folder of several books is itself the author's.
          const above = single && groups.length > 1 ? dir : dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
          author = above ? lastOf(above) : "";
        }
      }
      const parts = g.files.map((f) => (f.info.duration !== undefined && f.info.duration > 0 ? Math.round(f.info.duration * 10) / 10 : null));
      const embedded = g.files.some((f) => f.info.chapters?.length);
      const chapters: AudiobookChapterDto[] = [];
      if (embedded || !single) {
        // Parts are named by their title tags when those tell them apart, else by their files.
        const titles = g.files.map((f) => f.info.title ?? "");
        const useTags = titles.every((t) => t) && new Set(titles).size === titles.length;
        g.files.forEach((f, part) => {
          if (f.info.chapters?.length) for (const [start, t] of f.info.chapters) chapters.push({ title: t, part, start });
          else chapters.push({ title: useTags ? titles[part] : partName(stemOf(f.rel), part), part, start: 0 });
        });
      }
      let image: string | null = null;
      if (single) {
        const want = g.files[0].rel.replace(/\.[^.]+$/, "").toLowerCase();
        image = imgs.find((i) => i.replace(/\.[^.]+$/, "").toLowerCase() === want) ?? null;
      }
      if (!image && groups.length === 1) {
        // The folder is this book's: cover.jpg, folder.jpg and the like, else its only picture.
        for (const name of COVER_NAMES) {
          image = imgs.find((i) => stemOf(i).toLowerCase() === name) ?? null;
          if (image) break;
        }
        if (!image && imgs.length === 1) image = imgs[0];
      }
      const where = `${base}/${dir}`;
      out.push({
        dto: {
          id: idOf(single ? `${base}/${g.files[0].rel}` : `${where}\u0000${g.key}`),
          title,
          author,
          narrator: g.files.find((f) => f.info.narrator)?.info.narrator ?? "",
          year: first.year ?? null,
          parts,
          duration: parts.every((p) => p !== null) ? Math.round((parts as number[]).reduce((a, b) => a + b, 0) * 10) / 10 : null,
          chapters,
          cover: "",
          root,
          path: single ? g.files[0].rel : dir,
          added: Math.max(...g.files.map((f) => f.mtime)),
        },
        rels: g.files.map((f) => f.rel),
        coverPart: g.files.findIndex((f) => f.info.cover),
        image,
      });
    }
  }
  return out;
}

/** "03 - The Storm" → "The Storm"; "03" → "Part 3". */
function partName(stem: string, index: number): string {
  const m = /^\d{1,4}(?:\s*[-._]\s*|\s+)(.+)$/.exec(stem);
  if (m) return m[1];
  return /^\d+$/.test(stem) ? `Part ${index + 1}` : stem;
}

export class Audiobooks {
  private readonly dir: string;
  private readonly onChange: (version: number) => void;
  private readonly onProgress: (id: string, state: AudiobookStateDto) => void;
  private folders: string[] = [];
  private missing: string[] = [];
  /** Where each book got to, as saved (books that aren't in the library now too: a drive unplugged). */
  private saved: Record<string, Stored> = {};
  private books: AudiobookDto[] = [];
  private byId = new Map<string, Book>();
  /** `saved`, for the books in the library, as the page sees it. */
  private states: Record<string, AudiobookStateDto> = {};
  private scanning: Promise<void> | null = null;
  private generation = 0;
  /** Bumped whenever what list() returns changes. Starts at the clock, so a restarted server never reuses one. */
  private version = Date.now();
  private json: { version: number; body: string } | null = null;
  /** The books as JSON: they change only with a scan, positions every few seconds. */
  private booksJson: string | null = null;
  private lastPublish = 0;
  private loading: Promise<void> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;

  constructor(opts: { dir: string; onChange?: (version: number) => void; onProgress?: (id: string, state: AudiobookStateDto) => void }) {
    this.dir = opts.dir;
    this.onChange = opts.onChange ?? (() => undefined);
    this.onProgress = opts.onProgress ?? (() => undefined);
  }

  /** Read what was saved and start looking through the folders (the first call only). Every route waits for this. */
  ready(): Promise<void> {
    return (this.loading ??= this.load());
  }

  private async load(): Promise<void> {
    try {
      const raw = JSON.parse(await fsp.readFile(path.join(this.dir, "state.json"), "utf8")) as Partial<StateFile>;
      if (Array.isArray(raw.folders)) this.folders = raw.folders.filter((f): f is string => typeof f === "string" && f !== "");
      if (raw.books && typeof raw.books === "object") {
        for (const [id, s] of Object.entries(raw.books)) {
          if (s && typeof s.file === "string" && typeof s.pos === "number") this.saved[id] = { file: s.file, pos: s.pos, finished: s.finished === true, at: typeof s.at === "number" ? s.at : 0 };
        }
      }
    } catch {
      /* nothing saved yet */
    }
    if (this.folders.length) void this.rescan();
  }

  /** Stop: what's waiting is saved. */
  async stop(): Promise<void> {
    this.generation++; // a scan under way gives up
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (this.dirty) await this.saveNow().catch(() => undefined);
  }

  /** Wait for a scan in progress (tests). */
  async idle(): Promise<void> {
    await this.ready();
    while (this.scanning) await this.scanning;
  }

  get folderPaths(): string[] {
    return this.folders.slice();
  }

  /** The folders to look in (already checked: server/settings.ts). They're scanned at once. */
  async setFolders(folders: string[]): Promise<void> {
    await this.ready();
    const next = [...new Set(folders.filter(Boolean).map((f) => path.resolve(f)))];
    if (next.join("\n") === this.folders.join("\n")) return;
    this.folders = next;
    // Listed again from nothing, so a long scan of a new folder shows as it goes (a book that's playing is still served meanwhile).
    this.books = [];
    this.booksJson = null;
    this.states = {};
    this.missing = [];
    await this.saveNow();
    log("audiobooks", `folders: ${next.length ? next.join(", ") : "none"}`);
    void this.rescan();
  }

  // --- the list ---------------------------------------------------------------------------------

  list(): AudiobookLibraryDto {
    return { version: this.version, folders: this.folders, missing: this.missing, scanning: this.scanning !== null, books: this.books, state: this.states };
  }

  /** list() as JSON, made once per version; the books' part of it only when they change. */
  listJson(): { version: number; body: string } {
    if (this.json?.version !== this.version) {
      this.booksJson ??= JSON.stringify(this.books);
      const head = JSON.stringify({ version: this.version, folders: this.folders, missing: this.missing, scanning: this.scanning !== null });
      this.json = { version: this.version, body: `${head.slice(0, -1)},"books":${this.booksJson},"state":${JSON.stringify(this.states)}}` };
    }
    return this.json;
  }

  /** The audio file of one part of a book, or null. */
  file(id: string, part: number): string | null {
    const b = this.byId.get(id);
    const rel = b?.rels[part];
    return b && rel !== undefined ? path.join(b.base, ...rel.split("/")) : null;
  }

  /** The book's picture: embedded in one of its files, else the picture file found beside it. */
  async cover(id: string): Promise<Cover | null> {
    const b = this.byId.get(id);
    if (!b) return null;
    if (b.coverPart >= 0) {
      const embedded = await readCover(path.join(b.base, ...b.rels[b.coverPart].split("/")));
      if (embedded?.data.length) return embedded;
    }
    if (!b.image) return null;
    try {
      const ext = b.image.slice(b.image.lastIndexOf(".")).toLowerCase();
      return { mime: ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg", data: await fsp.readFile(path.join(b.base, ...b.image.split("/"))) };
    } catch {
      return null;
    }
  }

  // --- where you got to ---------------------------------------------------------------------------

  /**
   * Where a book got to: `part` and `pos` (seconds into that part), and whether it's
   * finished. Finished with no place given: back to the start, for next time. Not
   * finished at the very start: nothing is kept (it isn't started).
   */
  setProgress(id: string, p: { part?: number; pos?: number; finished?: boolean }): AudiobookStateDto {
    const b = this.byId.get(id);
    if (!b) throw new AudiobookError(404, "No such book. Rescan the audiobook folders.");
    const old = this.states[id];
    const part = typeof p.part === "number" && Number.isInteger(p.part) && p.part >= 0 && p.part < b.rels.length ? p.part : old?.part ?? 0;
    const pos = typeof p.pos === "number" && Number.isFinite(p.pos) && p.pos >= 0 ? Math.round(p.pos * 10) / 10 : part === old?.part ? old.pos : 0;
    const finished = typeof p.finished === "boolean" ? p.finished : old?.finished ?? false;
    const st: AudiobookStateDto = { part, pos, finished, at: Math.max(Date.now(), (old?.at ?? 0) + 1) };
    if (finished && p.pos === undefined) {
      st.part = 0;
      st.pos = 0;
    }
    if (!st.finished && st.part === 0 && st.pos === 0) {
      delete this.states[id];
      delete this.saved[id];
    } else {
      this.states[id] = st;
      this.saved[id] = { file: b.rels[st.part], pos: st.pos, finished: st.finished, at: st.at };
    }
    // Positions change every few seconds while playing: saved, and other windows told, but the books aren't listed again.
    this.version++;
    this.saveSoon();
    this.onProgress(id, st);
    return st;
  }

  private saveSoon(): void {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => void this.saveNow().catch(() => undefined), 1500);
    this.saveTimer.unref?.();
  }

  private async saveNow(): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.dirty = false;
    await writeAtomic(path.join(this.dir, "state.json"), JSON.stringify({ version: 1, folders: this.folders, books: this.saved } satisfies StateFile));
  }

  // --- scanning ---------------------------------------------------------------------------------

  /** Read the folders again (new, changed and removed files). */
  rescan(): Promise<void> {
    const gen = ++this.generation;
    const t0 = Date.now();
    const run = this.scan(gen)
      .catch((err: Error) => log("audiobooks", `scan failed: ${err.message}`))
      .finally(() => {
        if (this.generation !== gen) return;
        this.scanning = null;
        this.version++;
        log("audiobooks", `scan: ${this.books.length} book${this.books.length === 1 ? "" : "s"} in ${this.folders.length} folder${this.folders.length === 1 ? "" : "s"}, ${Date.now() - t0} ms${this.missing.length ? `; missing: ${this.missing.join(", ")}` : ""}`);
        this.onChange(this.version);
      });
    this.scanning = run;
    this.version++;
    this.onChange(this.version);
    return run;
  }

  private async readCache(): Promise<Record<string, Record<string, CacheEntry>>> {
    try {
      const c = JSON.parse(await fsp.readFile(path.join(this.dir, "library.json"), "utf8")) as Partial<CacheFile>;
      if (c.version === 1 && c.roots && typeof c.roots === "object") return c.roots;
    } catch {
      /* none yet */
    }
    return {};
  }

  /** The audio files and pictures under `root` ("/"-separated, sorted), reading folders in parallel. */
  private async walk(root: string, gen: number, room: number): Promise<{ audio: string[]; images: string[] }> {
    const audio: string[] = [];
    const images: string[] = [];
    const queue: string[] = [""];
    let active = 0;
    await new Promise<void>((resolve) => {
      const pump = () => {
        if (this.generation !== gen || audio.length >= room) queue.length = 0;
        while (active < PARALLEL_DIRS && queue.length) {
          const rel = queue.pop()!;
          active++;
          fsp
            .readdir(rel ? path.join(root, ...rel.split("/")) : root, { withFileTypes: true })
            .then(
              (entries) => {
                for (const e of entries) {
                  if (e.name.startsWith(".")) continue;
                  const r = rel ? `${rel}/${e.name}` : e.name;
                  if (e.isDirectory()) queue.push(r);
                  else if (!e.isFile()) continue;
                  else if (audioType(e.name)) audio.push(r);
                  else if (images.length < MAX_IMAGES && COVER_EXTS.includes(e.name.slice(e.name.lastIndexOf(".")).toLowerCase())) images.push(r);
                }
              },
              () => undefined, // unreadable folder: skip it
            )
            .finally(() => {
              active--;
              pump();
            });
        }
        if (!active && !queue.length) resolve();
      };
      pump();
    });
    // Folders finish in any order: sort, so the same files always come out the same way.
    return { audio: audio.sort().slice(0, room), images: images.sort() };
  }

  private async scan(gen: number): Promise<void> {
    const roots = this.folders;
    const cache = await this.readCache();
    const nextCache: Record<string, Record<string, CacheEntry>> = {};
    const missing: string[] = [];
    /** Per library folder: what was found so far. */
    const found: { root: number; base: string; files: (FoundFile | undefined)[]; images: string[] }[] = [];
    let total = 0;
    let dirty = false;
    // A rescan keeps showing the whole library until it's done; a first scan shows what it has so far.
    const first = this.books.length === 0;
    const group = () => found.flatMap((r) => groupBooks(r.root, r.base, path.basename(roots[r.root]) || roots[r.root], r.files.filter((f): f is FoundFile => f !== undefined), r.images).map((g) => ({ ...g, base: roots[r.root] })));
    for (let r = 0; r < roots.length; r++) {
      const root = roots[r];
      try {
        if (!(await fsp.stat(root)).isDirectory()) throw new Error("not a folder");
      } catch {
        // Gone, maybe for now (a drive unplugged): its books aren't listed, but what was read stays cached for when it's back.
        missing.push(root);
        if (cache[root]) nextCache[root] = cache[root];
        continue;
      }
      const { audio, images } = await this.walk(root, gen, MAX_FILES - total);
      if (this.generation !== gen) return;
      total += audio.length;
      const before = cache[root] ?? {};
      const entries: Record<string, CacheEntry> = {};
      nextCache[root] = entries;
      if (Object.keys(before).length !== audio.length) dirty = true;
      const here = { root: r, base: root.split(path.sep).join("/").replace(/\/$/, ""), files: new Array<FoundFile | undefined>(audio.length), images };
      found.push(here);
      let done = 0;
      await eachLimited(audio, PARALLEL_FILES, async (rel, i) => {
        if (this.generation !== gen) return;
        const abs = path.join(root, ...rel.split("/"));
        let st: fs.Stats | null = null;
        try {
          st = await fsp.stat(abs);
        } catch {
          /* gone since the folder was read */
        }
        if (st) {
          const hit = before[rel];
          let info: BookFileInfo;
          if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) info = hit.info;
          else {
            info = await readInfo(abs);
            dirty = true;
          }
          entries[rel] = { mtime: st.mtimeMs, size: st.size, info };
          here.files[i] = { rel, mtime: st.mtimeMs, info };
        }
        // Keep the server responsive, and show progress on a long first scan.
        if (++done % 50 === 0) {
          if (first && Date.now() - this.lastPublish > 1500) {
            this.publish(group(), false);
            this.onChange(this.version);
          }
          await new Promise((res) => setImmediate(res));
        }
      });
    }
    if (this.generation !== gen) return;
    const books = group();
    // The pictures' own times, so a changed picture gets a new address (pages keep them for good).
    await eachLimited(
      books.filter((b) => b.coverPart < 0 && b.image),
      PARALLEL_DIRS,
      async (b) => {
        try {
          b.dto.cover = "i" + Math.round((await fsp.stat(path.join(b.base, ...b.image!.split("/")))).mtimeMs).toString(36);
        } catch {
          b.image = null;
        }
      },
    );
    if (this.generation !== gen) return;
    this.missing = missing;
    this.publish(books);
    if (dirty || Object.keys(cache).some((k) => !(k in nextCache))) await writeAtomic(path.join(this.dir, "library.json"), JSON.stringify({ version: 1, roots: nextCache } satisfies CacheFile)).catch(() => undefined);
  }

  /** `done` false: a scan's progress so far. The books of before are still served (one may be playing) until it's done. */
  private publish(books: Book[], done = true): void {
    const byId = new Map<string, Book>();
    for (const b of books) {
      if (byId.has(b.dto.id)) continue; // the same book through two library folders (one inside the other)
      // An embedded picture changes with its file.
      if (b.coverPart >= 0) b.dto.cover = "e" + Math.round(b.dto.added).toString(36);
      byId.set(b.dto.id, b);
    }
    this.books = [...byId.values()].map((b) => b.dto);
    if (!done) for (const [id, b] of this.byId) if (!byId.has(id)) byId.set(id, b);
    this.byId = byId;
    this.booksJson = null;
    const states: Record<string, AudiobookStateDto> = {};
    for (const [id, s] of Object.entries(this.saved)) {
      const b = byId.get(id);
      if (!b) continue;
      // The part by its file: if that's gone, the start (still finished, if it was).
      const part = b.rels.indexOf(s.file);
      states[id] = part < 0 ? { part: 0, pos: 0, finished: s.finished, at: s.at } : { part, pos: s.pos, finished: s.finished, at: s.at };
    }
    this.states = states;
    this.lastPublish = Date.now();
    this.version++;
  }
}

/** What a book needs from a file: its tags, and its chapters and narrator. */
export async function readInfo(file: string): Promise<BookFileInfo> {
  if (!formatOf(file)) return {};
  const [tags, extras] = await Promise.all([readTags(file), readBookExtras(file)]);
  const info: BookFileInfo = {};
  if (tags.title) info.title = tags.title;
  if (tags.artist) info.artist = tags.artist;
  if (tags.album) info.album = tags.album;
  if (tags.albumArtist) info.albumArtist = tags.albumArtist;
  if (tags.year) info.year = tags.year;
  if (tags.duration) info.duration = tags.duration;
  if (tags.cover) info.cover = true;
  if (extras.narrator) info.narrator = extras.narrator;
  if (extras.chapters) info.chapters = extras.chapters.map((c) => [c.start, c.title]);
  return info;
}

async function writeAtomic(file: string, text: string): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await fsp.writeFile(tmp, text);
  await fsp.rename(tmp, file);
}
