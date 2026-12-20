// The music player's library: the audio files under its folders, with their
// tags (server/musictags.ts), cached so a restart doesn't re-read thousands of
// files. Desktop only (http.ts refuses it when other machines can reach the
// server), like outside folders and the terminal.

import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { MusicLibraryDto, MusicTagEdit, MusicTagResultDto, MusicTrackDto } from "../shared/types.ts";
import { formatOf, readCover, readTags, type Cover, type TrackTags } from "./musictags.ts";

/** Audio the app windows' browsers can play. */
export const AUDIO_TYPES: Record<string, string> = {
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  m4b: "audio/mp4",
  mp4: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  wav: "audio/wav",
  webm: "audio/webm",
};

const MAX_FILES = 100_000;
export const COVER_NAMES = ["cover", "folder", "front", "album", "albumart", "albumartsmall"];
export const COVER_EXTS = [".jpg", ".jpeg", ".png", ".webp"];
/** Files and folders read at once: much faster than one by one, above all on a cold disk or a network drive. */
const PARALLEL = 16;

export function audioType(file: string): string | null {
  return AUDIO_TYPES[file.slice(file.lastIndexOf(".") + 1).toLowerCase()] ?? null;
}

const idOf = (key: string) => createHash("sha1").update(key).digest("base64url").slice(0, 12);

interface CacheEntry {
  mtime: number;
  size: number;
  tags: TrackTags;
}

/** Cached tags per music folder, then per file inside it. (Before: one folder, `{ folder, entries }`.) */
interface CacheFile {
  version: 2;
  roots: Record<string, Record<string, CacheEntry>>;
  /** Each folder's pictures (cover.jpg…) as last seen: names, times and sizes, hashed. A change renews the covers' token. */
  pictures?: Record<string, string>;
}

/** cover.jpg, Folder.png…: a picture that stands for the songs beside it. */
function isFolderPicture(name: string): boolean {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  return dot > 0 && COVER_EXTS.includes(lower.slice(dot)) && COVER_NAMES.includes(lower.slice(0, dot));
}

/** Run `fn` over `items`, `limit` at a time. */
export async function eachLimited<T>(items: T[], limit: number, fn: (item: T, i: number) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export class MusicLibrary {
  private folders: string[] = [];
  /** What's listed: every song found, less the hidden ones. */
  private tracks: MusicTrackDto[] = [];
  /** Every song found, hidden ones too. */
  private all: MusicTrackDto[] = [];
  /** Songs taken out of the library (duplicates, say): track id to its full path, for the people reading the file. */
  private hidden = new Map<string, string>();
  private readonly hiddenFile: string;
  private byId = new Map<string, MusicTrackDto>();
  /** The songs (and their folders) from before setFolders(), until the scan it started is in. */
  private before: { byId: Map<string, MusicTrackDto>; folders: string[] }[] = [];
  private scanning: Promise<void> | null = null;
  private generation = 0;
  /** Folders in the list that aren't there (moved, renamed, a drive unplugged). */
  private missing: string[] = [];
  /** Bumped whenever what list() returns changes. Starts at the clock, so a restarted server never reuses one. */
  private version = Date.now();
  private json: { version: number; body: string } | null = null;
  private lastPublish = 0;
  private readonly cacheFile: string;
  /** See coverVersion. */
  private covers: number;
  /** A rescan was asked for: renew the covers' token when it finishes. */
  private freshCovers = false;
  private readonly onChange: (version: number) => void;

  constructor(opts: { cacheFile: string; hiddenFile?: string; onChange?: (version: number) => void }) {
    this.cacheFile = opts.cacheFile;
    this.covers = this.cacheTime() ?? Date.now();
    // Beside the cache, named after it ("music-library.hidden.json"), so two libraries never share one.
    this.hiddenFile = opts.hiddenFile ?? opts.cacheFile.replace(/\.json$/, "") + ".hidden.json";
    this.hidden = this.readHidden();
    this.onChange = opts.onChange ?? (() => undefined);
  }

  /** Point the library at its folders (none = no library) and scan them. */
  setFolders(folders: string[]): void {
    const next = [...new Set(folders.filter(Boolean).map((f) => path.resolve(f)))];
    if (next.join("\n") === this.folders.join("\n") && (this.tracks.length || this.scanning)) return;
    // A song that's playing goes on being served from where it was until the new scan is in:
    // emptying the ids here made its next Range request a 404 for as long as the scan took.
    if (this.byId.size) this.before.push({ byId: this.byId, folders: this.folders });
    this.folders = next;
    this.tracks = [];
    this.all = [];
    this.byId = new Map();
    this.missing = [];
    this.version++;
    void this.rescan();
  }

  /** One folder ("" = none). */
  setFolder(folder: string): void {
    this.setFolders(folder ? [folder] : []);
  }

  get folderPaths(): string[] {
    return this.folders.slice();
  }

  list(): MusicLibraryDto {
    return { folders: this.folders, folder: this.folders[0] ?? "", scanning: this.scanning !== null, error: null, missing: this.missing, hidden: this.hidden.size, version: this.version, covers: this.coverVersion, tracks: this.tracks };
  }

  /** list() as JSON, made once per version (a big library is megabytes). */
  listJson(): { version: number; body: string } {
    if (this.json?.version !== this.version) this.json = { version: this.version, body: JSON.stringify(this.list()) };
    return this.json;
  }

  /** Read the folders again (new, changed and removed files). */
  rescan(asked = false): Promise<void> {
    // Asked for by the owner (not the app's own scan): the covers' token is renewed even if no song changed.
    if (asked) this.freshCovers = true;
    const gen = ++this.generation;
    const run = this.scan(gen).finally(() => {
      if (this.generation === gen) {
        this.scanning = null;
        this.before = []; // the new library is in: ids are answered from it alone
        this.version++;
        this.onChange(this.version);
      }
    });
    this.scanning = run;
    this.version++;
    this.onChange(this.version);
    return run;
  }

  /**
   * Take songs out of the library (duplicates): they stay on disk, they just aren't listed, here or after a
   * rescan, until showHidden(). Returns how many are hidden now.
   */
  hide(ids: string[]): number {
    const byId = new Map(this.all.map((t) => [t.id, t]));
    let changed = false;
    for (const id of ids) {
      const t = byId.get(id);
      if (!t || this.hidden.has(id)) continue;
      const root = this.folders[t.root] ?? "";
      this.hidden.set(id, root ? path.join(root, ...t.path.split("/")) : t.path);
      changed = true;
    }
    if (changed) this.hiddenChanged();
    return this.hidden.size;
  }

  /** Every hidden song back in the library. */
  showHidden(): void {
    if (!this.hidden.size) return;
    this.hidden.clear();
    this.hiddenChanged();
  }

  private hiddenChanged(): void {
    this.writeHidden();
    this.publish(this.all);
    this.onChange(this.version);
  }

  private readHidden(): Map<string, string> {
    try {
      const raw = JSON.parse(fs.readFileSync(this.hiddenFile, "utf8")) as { hidden?: unknown };
      if (raw.hidden && typeof raw.hidden === "object") return new Map(Object.entries(raw.hidden as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string"));
    } catch {
      /* none yet */
    }
    return new Map();
  }

  private writeHidden(): void {
    try {
      fs.mkdirSync(path.dirname(this.hiddenFile), { recursive: true });
      const tmp = this.hiddenFile + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, hidden: Object.fromEntries(this.hidden) }, null, 1));
      fs.renameSync(tmp, this.hiddenFile);
    } catch {
      /* kept in memory for this run */
    }
  }

  /** Wait for a scan in progress (tests). */
  async idle(): Promise<void> {
    while (this.scanning) await this.scanning;
  }

  /** The file for a track id, or null. */
  file(id: string): string | null {
    let t = this.byId.get(id);
    let root = t && this.folders[t.root];
    // Not in the list being scanned yet: where it was before the folders changed.
    for (let i = this.before.length - 1; i >= 0 && !t; i--) {
      t = this.before[i].byId.get(id);
      root = t && this.before[i].folders[t.root];
    }
    return t && root ? path.join(root, ...t.path.split("/")) : null;
  }

  /** Rewrite songs' tags (server/musicwrite.ts, loaded when first needed). One edit at a time: two never write one file at once. */
  editTags(edits: { id: string; tags: MusicTagEdit }[]): Promise<MusicTagResultDto> {
    const run = this.editing.then(() => this.applyEdits(edits));
    this.editing = run.catch(() => undefined);
    return run;
  }

  private editing: Promise<unknown> = Promise.resolve();

  /**
   * A scan found what tag edits that never finished left behind (a song stepped aside under another
   * name is missing from the library until it's back): cleared up in turn with edits, so never during
   * one, and the folders read again if a song was put back. It used to wait for the next edit there.
   */
  private recoverLeftovers(dirs: string[]): void {
    const run = this.editing.then(async () => {
      const { recoverTagEdits } = await import("./musicwrite.ts");
      let restored = 0;
      for (const dir of dirs) restored += (await recoverTagEdits(dir).catch(() => ({ restored: [] as string[] }))).restored.length;
      if (restored) void this.rescan();
    });
    this.editing = run.catch(() => undefined);
  }

  private async applyEdits(edits: { id: string; tags: MusicTagEdit }[]): Promise<MusicTagResultDto> {
    const { validPatch, writeTags, TagWriteError } = await import("./musicwrite.ts");
    const changed = new Map<string, MusicTrackDto>();
    const failed: MusicTagResultDto["failed"] = [];
    for (const e of edits) {
      const id = typeof e?.id === "string" ? e.id : "";
      const t = this.byId.get(id);
      const file = this.file(id);
      if (!t || !file) {
        failed.push({ id, path: "", error: "No such track. Rescan the music folder." });
        continue;
      }
      try {
        await writeTags(file, validPatch(e.tags));
        const next = trackDto(t.path, await readTags(file), t.root);
        // The id is of where the file is, which hasn't changed.
        next.id = id;
        changed.set(id, next);
      } catch (err) {
        const error = err instanceof TagWriteError ? err.message : (err as NodeJS.ErrnoException).code === "ENOENT" ? "That file is gone. Rescan the music folder." : (err as Error).message;
        failed.push({ id, path: t.path, error });
      }
    }
    if (changed.size) {
      // A new list (pages and caches tell by that). The tag cache catches up at the next scan: the files' times changed.
      this.all = this.all.map((t) => changed.get(t.id) ?? t);
      this.tracks = this.tracks.map((t) => changed.get(t.id) ?? t);
      this.byId = new Map(this.tracks.map((t) => [t.id, t]));
      this.version++;
      // A scan under way may have read the old files: go again.
      if (this.scanning) void this.rescan();
      else this.onChange(this.version);
    }
    return { tracks: [...changed.values()], failed, version: this.version };
  }

  /** The track's embedded picture, else an image in its folder (cover.jpg, folder.jpg…). */
  async cover(id: string): Promise<Cover | null> {
    const file = this.file(id);
    if (!file) return null;
    const embedded = await readCover(file);
    if (embedded && embedded.data.length) return embedded;
    const dir = path.dirname(file);
    let names: string[];
    try {
      names = await fsp.readdir(dir);
    } catch {
      return null;
    }
    const lower = new Map(names.map((n) => [n.toLowerCase(), n]));
    for (const base of COVER_NAMES) {
      for (const ext of COVER_EXTS) {
        const hit = lower.get(base + ext);
        if (!hit) continue;
        try {
          const data = await fsp.readFile(path.join(dir, hit));
          return { mime: ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg", data };
        } catch {
          /* try the next */
        }
      }
    }
    return null;
  }

  /** The pictures' signatures as last written (see CacheFile.pictures). */
  private readPictures(): Record<string, string> {
    try {
      const c = JSON.parse(fs.readFileSync(this.cacheFile, "utf8")) as Partial<CacheFile>;
      return c.pictures && typeof c.pictures === "object" ? c.pictures : {};
    } catch {
      return {};
    }
  }

  private readCache(): Record<string, Record<string, CacheEntry>> {
    try {
      const c = JSON.parse(fs.readFileSync(this.cacheFile, "utf8")) as Partial<CacheFile> & { folder?: unknown; entries?: unknown };
      if (c.roots && typeof c.roots === "object") return c.roots;
      // The one-folder cache from before: still good for that folder.
      if (typeof c.folder === "string" && c.entries && typeof c.entries === "object") return { [c.folder]: c.entries as Record<string, CacheEntry> };
    } catch {
      /* none yet */
    }
    return {};
  }

  private writeCache(roots: Record<string, Record<string, CacheEntry>>, pictures: Record<string, string>): void {
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
      const tmp = this.cacheFile + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify({ version: 2, roots, pictures } satisfies CacheFile));
      fs.renameSync(tmp, this.cacheFile);
    } catch {
      /* only a cache */
    }
  }

  /** The audio files under `root` ("/"-separated, sorted, at most `room`), reading folders in parallel; and the folders' pictures (cover.jpg…). */
  private async walk(root: string, gen: number, room: number): Promise<{ files: string[]; pictures: string[]; leftovers: string[] }> {
    const files: string[] = [];
    const pictures: string[] = [];
    /** Folders with files a tag edit left behind (it never finished: a crash, a power cut). */
    const leftovers = new Set<string>();
    const queue: string[] = [""];
    let active = 0;
    await new Promise<void>((resolve) => {
      const pump = () => {
        if (this.generation !== gen || files.length >= room) queue.length = 0;
        while (active < PARALLEL && queue.length) {
          const rel = queue.pop()!;
          active++;
          fsp
            .readdir(rel ? path.join(root, ...rel.split("/")) : root, { withFileTypes: true })
            .then(
              (entries) => {
                for (const e of entries) {
                  if (e.name.startsWith(".notes-tags-") && e.isFile()) leftovers.add(rel);
                  if (e.name.startsWith(".")) continue;
                  const r = rel ? `${rel}/${e.name}` : e.name;
                  if (e.isDirectory()) queue.push(r);
                  else if (e.isFile() && audioType(e.name)) files.push(r);
                  else if (e.isFile() && isFolderPicture(e.name)) pictures.push(r);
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
    return { files: files.sort().slice(0, room), pictures: pictures.sort(), leftovers: [...leftovers].map((rel) => (rel ? path.join(root, ...rel.split("/")) : root)) };
  }

  /** A folder's pictures as names, times and sizes, hashed: a cover.jpg swapped in shows as a change. */
  private async picturesSig(root: string, pictures: string[]): Promise<string> {
    const parts: string[] = new Array(pictures.length);
    await eachLimited(pictures, PARALLEL, async (rel, i) => {
      const st = await fsp.stat(path.join(root, ...rel.split("/"))).catch(() => null);
      parts[i] = st ? `${rel}\u0000${Math.round(st.mtimeMs)}\u0000${st.size}` : "";
    });
    return createHash("sha1").update(parts.join("\n")).digest("hex").slice(0, 16);
  }

  private async scan(gen: number): Promise<void> {
    const roots = this.folders;
    if (!roots.length) return;
    const cache = this.readCache();
    const nextCache: Record<string, Record<string, CacheEntry>> = {};
    const pictures = this.readPictures();
    const nextPictures: Record<string, string> = {};
    let picturesChanged = false;
    const leftovers: string[] = [];
    const missing: string[] = [];
    const found: (MusicTrackDto | undefined)[] = [];
    const seen = new Set<string>();
    let dirty = false;
    // A rescan keeps showing the whole library until it's done; a first scan shows what it has so far.
    const first = this.tracks.length === 0;
    for (let r = 0; r < roots.length; r++) {
      const root = roots[r];
      try {
        const st = await fsp.stat(root);
        if (!st.isDirectory()) throw new Error("not a folder");
      } catch {
        // Gone, maybe for now (a drive unplugged): its songs aren't listed, but its tags stay cached for when it's back.
        missing.push(root);
        if (cache[root]) nextCache[root] = cache[root];
        if (pictures[root]) nextPictures[root] = pictures[root];
        continue;
      }
      const walked = await this.walk(root, gen, MAX_FILES - found.length);
      const files = walked.files;
      leftovers.push(...walked.leftovers);
      if (this.generation !== gen) return;
      // Folder pictures are no song's tags: watched here, so a replaced cover.jpg shows (covers are kept by the browser for good).
      nextPictures[root] = await this.picturesSig(root, walked.pictures);
      if (nextPictures[root] !== pictures[root]) picturesChanged = true;
      if (this.generation !== gen) return;
      const before = cache[root] ?? {};
      const entries: Record<string, CacheEntry> = {};
      nextCache[root] = entries;
      if (Object.keys(before).length !== files.length) dirty = true;
      // Ids hash the whole path, so the same song keeps its id whichever folders are listed.
      const base = root.split(path.sep).join("/").replace(/\/$/, "");
      const start = found.length;
      found.length += files.length;
      let done = 0;
      await eachLimited(files, PARALLEL, async (rel, i) => {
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
          let tags: TrackTags;
          if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) tags = hit.tags;
          else {
            tags = formatOf(rel) ? await readTags(abs) : {};
            dirty = true;
          }
          entries[rel] = { mtime: st.mtimeMs, size: st.size, tags };
          const t = trackDto(rel, tags, r, `${base}/${rel}`);
          // The same file through two folders (one inside the other) is listed once.
          if (!seen.has(t.id)) {
            seen.add(t.id);
            found[start + i] = t;
          }
        }
        // Show progress on big first scans (about once a second), and keep the server responsive.
        if (++done % 200 === 0) {
          if (first && Date.now() - this.lastPublish > 1000) {
            this.publish(found);
            this.onChange(this.version);
          }
          await new Promise((res) => setImmediate(res));
        }
      });
    }
    if (this.generation !== gen) return;
    this.missing = missing;
    this.publish(found);
    if (leftovers.length) this.recoverLeftovers(leftovers);
    if (dirty || picturesChanged || this.freshCovers || Object.keys(cache).some((k) => !(k in nextCache))) {
      this.freshCovers = false;
      this.writeCache(nextCache, nextPictures);
      this.covers = this.cacheTime() ?? Date.now();
    }
  }

  /** When the tag cache was last written (ms), or null if there is none. */
  private cacheTime(): number | null {
    try {
      return Math.round(fs.statSync(this.cacheFile).mtimeMs);
    } catch {
      return null;
    }
  }

  /**
   * A token for cover addresses (`GET /api/music/cover?id=…&v=<token>`, then kept by the browser for
   * good): it changes when a picture may have, which is when a scan finds a song added, changed or
   * gone, or a folder picture (cover.jpg…) added, changed or gone, and when a rescan is asked for.
   * It is the tag cache's time, so a restart with nothing changed keeps it.
   */
  get coverVersion(): number {
    return this.covers;
  }

  private publish(found: (MusicTrackDto | undefined)[]): void {
    this.all = found.filter((t): t is MusicTrackDto => t !== undefined);
    this.tracks = this.hidden.size ? this.all.filter((t) => !this.hidden.has(t.id)) : this.all;
    this.byId = new Map(this.tracks.map((t) => [t.id, t]));
    this.lastPublish = Date.now();
    this.version++;
  }
}

/** A track as the page sees it: tags, with the file name and folders standing in for missing ones. */
export function trackDto(rel: string, tags: TrackTags, root = 0, idKey = rel): MusicTrackDto {
  const parts = rel.split("/");
  const file = parts[parts.length - 1];
  const stem = file.replace(/\.[^.]+$/, "");
  // "03 - Song", "03. Song", "03 Song": a track number and a title.
  const m = /^(\d{1,3})(?:\s*[-.]\s*|\s+)(.+)$/.exec(stem);
  const folder = parts.slice(0, -1).join("/");
  return {
    id: idOf(idKey),
    root,
    path: rel,
    title: tags.title ?? (m ? m[2] : stem),
    artist: tags.artist ?? tags.albumArtist ?? (parts.length >= 3 ? parts[parts.length - 3] : ""),
    album: tags.album ?? (parts.length >= 2 ? parts[parts.length - 2] : ""),
    albumArtist: tags.albumArtist ?? tags.artist ?? (parts.length >= 3 ? parts[parts.length - 3] : ""),
    track: tags.track ?? (m ? Number(m[1]) : null),
    disc: tags.disc ?? null,
    year: tags.year ?? null,
    genre: tags.genre ?? "",
    duration: tags.duration !== undefined ? Math.round(tags.duration * 10) / 10 : null,
    cover: tags.cover === true,
    folder,
  };
}
