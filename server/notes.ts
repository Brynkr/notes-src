// Note files: list, read, create, delete, and the single write path.
//
// Every write to a note goes through NoteStore.write (one writer per file).
// Writes hold the worktree lock shared with sync, so git never commits or
// merges while a file is half-written.

import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import type { NoteContent, NoteMeta, SaveResponse, TrashItem } from "../shared/types.ts";
import type { Queue } from "./git.ts";
import { extractTitle, noteTags, parseTags, splitFrontMatter } from "../shared/markdown.ts";
import { conflictCopyName, isConflictCopy } from "./sync.ts";
import { MODE_FOLDER, modeFolderOf, type Mode } from "../shared/modes.ts";
import { formatOrder, normalizeOrder, ORDER_FILE, parseOrder, type NoteOrder } from "../shared/order.ts";
import { MUSIC_SYNC_DIR } from "../shared/musicgenres.ts";
import { PODCAST_SYNC_DIR } from "../shared/podcastsync.ts";
import { BUILD } from "../shared/version.ts";
import { baseName, IMAGE_TYPES, isHiddenPath, isImagePath, isNotePath, isTextFile, MAX_IMAGE_BYTES, SKIP_DIRS } from "../shared/files.ts";

/** Folders of add-on files kept in the notes repo, one file per computer. */
const SYNCED_DIRS: readonly string[] = [PODCAST_SYNC_DIR, MUSIC_SYNC_DIR];

export { extractTitle, parseTags, splitFrontMatter };

export { NOTE_EXT } from "../shared/markdown.ts";

export function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

// ---------------------------------------------------------------------------
// Pure helpers (unit tested)

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function slugify(title: string): string {
  const s = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50)
    .replace(/-+$/g, "");
  return s || "untitled";
}

/** Stable filename: YYYYMMDD-HHMMSS-slug.md (local time). Never changes after creation. */
export function noteFilename(title: string, d: Date = new Date()): string {
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `${stamp}-${slugify(title)}.md`;
}

export function metaFor(relPath: string, text: string, modifiedMs: number, hash: string): NoteMeta {
  const note = isNotePath(relPath);
  return {
    path: relPath,
    hash,
    // Code and text files are named by their filename, not their first line.
    title: note ? extractTitle(text, relPath) : baseName(relPath),
    modifiedMs,
    // Front-matter tags and inline #tags (shared/markdown.ts).
    tags: note ? noteTags(text) : [],
    conflict: isConflictCopy(relPath),
  };
}

/**
 * Validate a client-supplied note path and resolve it under `root`.
 * Rejects absolute paths, `..`, hidden segments, and files that are neither
 * notes nor text/code files (see shared/files.ts).
 */
export function resolveNotePath(root: string, rel: string): string {
  return resolveSafe(root, rel, isTextFile, "Only notes and text or code files can be opened here");
}

/** Like resolveNotePath, for images embedded in notes (webp, png, jpeg, gif). */
export function resolveImagePath(root: string, rel: string): string {
  return resolveSafe(root, rel, isImagePath, "Not an image");
}

function resolveSafe(root: string, rel: string, allowed: (p: string) => boolean, wrongType: string): string {
  if (typeof rel !== "string" || !rel || rel.length > 512) throw new BadPath("Invalid note path");
  if (rel.includes("\0") || rel.includes("\\")) throw new BadPath("Invalid note path");
  const norm = path.posix.normalize(rel);
  if (norm !== rel || path.posix.isAbsolute(norm) || /^[A-Za-z]:/.test(norm)) throw new BadPath("Invalid note path");
  const segs = norm.split("/");
  if (segs.some((s) => s === ".." || s === ".") || isHiddenPath(norm)) throw new BadPath("Invalid note path");
  if (!allowed(norm)) throw new BadPath(wrongType);
  const abs = path.resolve(root, ...segs);
  if (!abs.startsWith(path.resolve(root) + path.sep)) throw new BadPath("Invalid note path");
  return abs;
}

export class BadPath extends Error {}
export class TooLarge extends Error {}

/** Notes are text; anything bigger than this is almost certainly a mistake. */
export const MAX_NOTE_BYTES = 2 * 1024 * 1024;
export class Changed extends Error {}
export class NotFound extends Error {}
export class Exists extends Error {}

// ---------------------------------------------------------------------------

export interface NoteStoreOptions {
  /** Absolute path of the notes root (repo root or a subfolder of it). */
  root: string;
  worktreeLock: Queue;
  machineName: string;
  now?: () => Date;
  /** Send reads/saves of a moved root note to Home/ (the notes folder only; not outside folders). */
  followMoves?: boolean;
  /**
   * Where to keep what the first scan learns (hash, title, tags per file, by size and
   * modified time), so the next start reads only files that changed. None: no cache.
   */
  cacheFile?: string;
  /** For a folder in a git repository (IDE outside folders): list files the way git does, so ignored ones stay out. */
  gitFiles?: GitFileList;
}

/** A git repository's view of a folder's files (server/projectgit.ts). */
export interface GitFileList {
  /** Every file under the root git doesn't ignore, tracked or not, "/"-separated and relative to the root; null if git can't tell. */
  list(): Promise<string[] | null>;
  /** Which of these root-relative paths git ignores. */
  ignored(rels: string[]): Promise<Set<string>>;
}

/** Hidden or dependency folders (and hidden files) are never listed. */
const skipped = (rel: string) => isHiddenPath(rel) || rel.split("/").some((s) => SKIP_DIRS.has(s));

/** File text kept for find in files, across all stores (oldest dropped first). */
const TEXT_CACHE_CHARS = 48 * 1024 * 1024;
const texts = new Map<string, { mtimeMs: number; size: number; text: string }>();
let textChars = 0;

/** Bumped by every build: a new version may read titles or tags differently. */
/** Files a scan reads at once. */
const SCAN_PARALLEL = 16;
const CACHE_TAG = `notes-cache 2 ${BUILD}`; // 2: tags include inline #tags

interface Known {
  hash: string;
  mtimeMs: number;
  size: number;
  meta: NoteMeta;
}

export interface NoteStoreEvents {
  /** Notes whose content on disk differs from what the app last saw (external edits, merges). */
  changed: [paths: string[]];
  deleted: [paths: string[]];
}

/**
 * Emits `changed`/`deleted` whenever any scan notices a difference, whoever
 * triggered the scan (watcher, list request, startup), so no change is
 * silently absorbed.
 */
export class NoteStore extends EventEmitter<NoteStoreEvents> {
  readonly root: string;
  private readonly lock: Queue;
  private readonly machineName: string;
  private readonly now: () => Date;
  private readonly followMoves: boolean;
  /**
   * True while a NoteWatcher watches the folder live: `known` then stays current
   * (watcher events plus our own writes), so listing needn't re-walk the disk.
   */
  watched = false;
  /** Last content we saw or wrote for each note. Used to ignore our own watcher events. */
  readonly known = new Map<string, Known>();

  constructor(opts: NoteStoreOptions) {
    super();
    this.root = path.resolve(opts.root);
    this.lock = opts.worktreeLock;
    this.machineName = opts.machineName;
    this.now = opts.now ?? (() => new Date());
    this.followMoves = opts.followMoves ?? true;
    this.cacheFile = opts.cacheFile ?? null;
    this.gitFiles = opts.gitFiles ?? null;
  }

  private readonly gitFiles: GitFileList | null;
  /** Folders as last listed; kept while a live watcher (and our own changes) say nothing moved. */
  private folderList: string[] | null = null;
  /** Something was added, removed or moved: list the folders again next time. */
  foldersChanged(): void {
    this.folderList = null;
  }

  /**
   * A file's text for find in files. Kept in memory (up to a limit shared by all
   * folders) and re-read only when its size or modified time changes, so searching
   * again, or as you type, doesn't read the disk.
   */
  async searchText(rel: string): Promise<string | null> {
    let abs: string;
    try {
      abs = this.resolve(rel);
    } catch {
      return null;
    }
    let st: { mtimeMs: number; size: number } | null | undefined = this.watched ? this.known.get(rel) : undefined;
    if (!st) st = await fs.stat(abs).catch(() => null);
    if (!st) return null;
    const hit = texts.get(abs);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      texts.delete(abs); // most recently used last
      texts.set(abs, hit);
      return hit.text;
    }
    const text = await fs.readFile(abs, "utf8").catch(() => null);
    if (hit) {
      texts.delete(abs);
      textChars -= hit.text.length;
    }
    if (text === null) return null;
    if (text.length < TEXT_CACHE_CHARS / 8) {
      texts.set(abs, { mtimeMs: st.mtimeMs, size: st.size, text });
      textChars += text.length;
      for (const [k, v] of texts) {
        if (textChars <= TEXT_CACHE_CHARS) break;
        texts.delete(k);
        textChars -= v.text.length;
      }
    }
    return text;
  }

  private readonly cacheFile: string | null;
  /** What the last run knew, until the first full scan has used it. */
  private cached: Map<string, Known> | null = null;

  private async readCache(): Promise<Map<string, Known>> {
    if (!this.cacheFile) return new Map();
    try {
      const c = JSON.parse(await fs.readFile(this.cacheFile, "utf8")) as { tag?: string; root?: string; known?: [string, Known][] };
      if (c.tag === CACHE_TAG && c.root === this.root && Array.isArray(c.known)) return new Map(c.known);
    } catch {
      /* none yet, or unreadable: read the files */
    }
    return new Map();
  }

  /** Write what is known now (also when the app stops, so edits since the start count next time). */
  saveCache(): Promise<void> {
    const file = this.cacheFile;
    if (!file) return Promise.resolve();
    // One at a time, so an older write never lands after a newer one.
    this.cacheWrite = this.cacheWrite.then(async () => {
      try {
        await fs.mkdir(path.dirname(file), { recursive: true });
        const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
        await fs.writeFile(tmp, JSON.stringify({ tag: CACHE_TAG, root: this.root, known: [...this.known] }));
        await fs.rename(tmp, file);
      } catch {
        /* only a cache */
      }
    });
    return this.cacheWrite;
  }
  private cacheWrite: Promise<void> = Promise.resolve();

  resolve(rel: string): string {
    return resolveNotePath(this.root, rel);
  }

  /** Deleted notes live here (synced like any other file, hidden from the note list). */
  get trashRoot(): string {
    return path.join(this.root, TRASH_DIR);
  }

  resolveTrash(rel: string): string {
    return resolveNotePath(this.trashRoot, rel);
  }

  /**
   * All note and text/code file paths under the root (recursive), skipping
   * hidden folders such as .trash and .git, dependency caches (SKIP_DIRS),
   * and files over MAX_NOTE_BYTES.
   */
  async walk(root: string = this.root): Promise<string[]> {
    if (root === this.root && this.gitFiles) {
      // A git repository: what git lists (tracked, or new and not ignored), so build output and the like stay out.
      const all = await this.gitFiles.list().catch(() => null);
      if (all) return all.filter((p) => !skipped(p) && isTextFile(p)).sort();
    }
    const out: string[] = [];
    const visit = async (dirAbs: string, dirRel: string) => {
      let entries;
      try {
        entries = await fs.readdir(dirAbs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith(".") && (!e.isFile() || isHiddenPath(e.name))) continue;
        const rel = dirRel ? `${dirRel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (!SKIP_DIRS.has(e.name)) await visit(path.join(dirAbs, e.name), rel);
        } else if (e.isFile() && isTextFile(e.name)) {
          out.push(rel); // scan() leaves out code files over the size limit (one stat per file)
        }
      }
    };
    await visit(root, "");
    return out.sort();
  }

  /**
   * Bring `known` up to date with the disk. Returns which paths changed or
   * disappeared since the last scan (including changes we did not make).
   */
  async scan(only?: string[]): Promise<{ changed: string[]; deleted: string[] }> {
    const changed: string[] = [];
    const deleted: string[] = [];
    if (only && this.gitFiles) {
      // Files the watcher saw: leave out ones git ignores (build output), unless already listed.
      const ign = await this.gitFiles.ignored(only.filter((p) => !this.known.has(p))).catch(() => new Set<string>());
      if (ign.size) only = only.filter((p) => !ign.has(p));
    }
    if (!only) this.folderList = null; // a full look: folders may have changed too
    const paths = only ?? (await this.walk());
    const seen = new Set<string>();
    // The first full scan: files unchanged since the last run come from the cache, unread.
    const first = !only && this.known.size === 0 && this.cacheFile !== null && this.cached === null;
    const cached = first ? (this.cached = await this.readCache()) : null;
    let read = 0;
    const one = async (rel: string): Promise<void> => {
      let abs: string;
      try {
        abs = this.resolve(rel);
      } catch {
        return;
      }
      let st;
      try {
        st = await fs.stat(abs);
      } catch {
        if (this.known.delete(rel)) deleted.push(rel);
        return;
      }
      if (!st.isFile()) return;
      if (!isNotePath(rel) && st.size > MAX_NOTE_BYTES) {
        // A code file grew past the limit: stop tracking it (never opened or written).
        if (this.known.delete(rel)) deleted.push(rel);
        return;
      }
      seen.add(rel);
      const prev = this.known.get(rel);
      if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) return;
      const hit = cached?.get(rel);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
        this.known.set(rel, hit);
        changed.push(rel);
        return;
      }
      read++;
      if (!isNotePath(rel)) {
        // Code and text files: no need to read them to list them (title = filename).
        // Size + mtime stand in for the hash until the file is opened or saved.
        const hash = `m:${st.size}:${Math.round(st.mtimeMs)}`;
        this.known.set(rel, { hash, mtimeMs: st.mtimeMs, size: st.size, meta: metaFor(rel, "", st.mtimeMs, hash) });
        if (!prev || prev.hash !== hash) changed.push(rel);
        return;
      }
      const buf = await fs.readFile(abs).catch(() => null);
      if (!buf) return;
      const hash = sha256(buf);
      const meta = metaFor(rel, buf.toString("utf8"), st.mtimeMs, hash);
      this.known.set(rel, { hash, mtimeMs: st.mtimeMs, size: st.size, meta });
      if (!prev || prev.hash !== hash) changed.push(rel);
    };
    // Several files at once: the disk (an SD card on the Pi) answers faster than one by one.
    let next = 0;
    const worker = async () => {
      while (next < paths.length) await one(paths[next++]);
    };
    await Promise.all(Array.from({ length: Math.min(SCAN_PARALLEL, paths.length) }, worker));
    changed.sort();
    deleted.sort();
    if (this.folderList) {
      const have = new Set(this.folderList);
      if (deleted.length || changed.some((p) => p.includes("/") && !have.has(p.slice(0, p.lastIndexOf("/"))))) this.folderList = null;
    }
    if (!only) {
      for (const rel of [...this.known.keys()]) {
        if (!seen.has(rel)) {
          this.known.delete(rel);
          deleted.push(rel);
        }
      }
    }
    if (cached) {
      this.cached = new Map(); // used up
      if (read || cached.size !== this.known.size) void this.saveCache();
    }
    if (changed.length) this.emit("changed", changed);
    if (deleted.length) this.emit("deleted", deleted);
    return { changed, deleted };
  }

  /** Re-walk the disk, unless a live watcher already keeps `known` current. */
  private async freshen(): Promise<void> {
    if (!this.watched) await this.scan();
  }

  /** Notes (Markdown files), newest first. */
  async list(): Promise<NoteMeta[]> {
    await this.freshen();
    return [...this.known.values()].map((k) => k.meta).filter((m) => isNotePath(m.path)).sort((a, b) => b.modifiedMs - a.modifiedMs);
  }

  /** Every file the app opens (notes and text/code files), by path, with sizes. */
  async files(): Promise<(NoteMeta & { size: number })[]> {
    await this.freshen();
    return [...this.known.values()].map((k) => ({ ...k.meta, size: k.size })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  /** New empty file at a path the client chose (IDE mode). Refuses if it exists. */
  async createFile(rel: string): Promise<NoteContent> {
    const abs = this.resolve(rel);
    if (await exists(abs)) throw new Exists(`${rel} already exists`);
    const { hash } = await this.write(rel, "", null);
    return { path: rel, text: "", hash };
  }

  /**
   * Save an image pasted into a note: "<mode folder>/images/<date-time>-<random>.<ext>"
   * (Home/ for notes outside a mode folder). Returns its path and the Markdown
   * that embeds it, relative to the note. Written under the worktree lock, so
   * sync never commits half an image.
   */
  async saveImage(noteRel: string, bytes: Buffer, mime: string): Promise<{ path: string; markdown: string }> {
    this.resolve(noteRel); // validates the note path
    const ext = Object.entries(IMAGE_TYPES).find(([, m]) => m === mime)?.[0];
    if (!ext) throw new BadPath("Images must be WebP, PNG, JPEG or GIF");
    if (!bytes.length) throw new BadPath("Empty image");
    if (bytes.length > MAX_IMAGE_BYTES) throw new TooLarge(`This image is ${(bytes.length / 1048576).toFixed(1)} MB; images are limited to 5 MB.`);
    const folder = `${MODE_FOLDER[modeFolderOf(noteRel) ?? "home"]}/images`;
    const d = this.now();
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    const rel = `${folder}/${stamp}-${randomBytes(3).toString("hex")}.${ext}`;
    const abs = resolveImagePath(this.root, rel);
    await this.lock.run(async () => {
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await atomicWrite(abs, bytes);
    });
    const fromNote = path.posix.relative(path.posix.dirname(noteRel), rel);
    return { path: rel, markdown: `![](${fromNote})` };
  }

  /** A mode's pinned notes and sidebar order (shared/order.ts). */
  async readOrder(mode: Mode): Promise<NoteOrder> {
    const text = await fs.readFile(path.join(this.root, MODE_FOLDER[mode], ORDER_FILE), "utf8").catch(() => null);
    return parseOrder(text);
  }

  /** Save a mode's order file, under the worktree lock like every other write; the next sync commits it. */
  async writeOrder(mode: Mode, o: NoteOrder): Promise<NoteOrder> {
    const clean = normalizeOrder(o);
    const abs = path.join(this.root, MODE_FOLDER[mode], ORDER_FILE);
    await this.lock.run(async () => {
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await atomicWrite(abs, Buffer.from(formatOrder(clean), "utf8"));
    });
    return clean;
  }

  /** The podcast player's files (shared/podcastsync.ts): every computer's, from `.podcasts/`. */
  readPodcastFiles(): Promise<{ name: string; text: string }[]> {
    return this.readSyncedFiles(PODCAST_SYNC_DIR);
  }

  /** Write this computer's podcast file, under the worktree lock like every other write; the next sync commits it. */
  writePodcastFile(name: string, text: string): Promise<void> {
    return this.writeSyncedFile(PODCAST_SYNC_DIR, name, text);
  }

  /**
   * An add-on's files kept in the notes repo, one per computer (`.podcasts/`, `.music/`): every
   * computer's, by name. Hidden folders, so the note list, search and the watcher leave them alone.
   */
  async readSyncedFiles(dir: string): Promise<{ name: string; text: string }[]> {
    if (!SYNCED_DIRS.includes(dir)) throw new BadPath("Invalid folder");
    const abs = path.join(this.root, dir);
    const names = await fs.readdir(abs).catch(() => [] as string[]);
    const out: { name: string; text: string }[] = [];
    for (const name of names.filter((n) => n.endsWith(".json") && !n.startsWith(".")).sort()) {
      const text = await fs.readFile(path.join(abs, name), "utf8").catch(() => null);
      if (text !== null) out.push({ name, text });
    }
    return out;
  }

  /** Write this computer's file in one of those folders, under the worktree lock like every other write; the next sync commits it. */
  async writeSyncedFile(dir: string, name: string, text: string): Promise<void> {
    if (!SYNCED_DIRS.includes(dir)) throw new BadPath("Invalid folder");
    if (!/^[\w.-]+\.json$/.test(name) || name.startsWith(".")) throw new BadPath("Invalid file name");
    const abs = path.join(this.root, dir, name);
    await this.lock.run(async () => {
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await atomicWrite(abs, Buffer.from(text, "utf8"));
    });
  }

  /** An embedded image's bytes and type. */
  async readImage(rel: string): Promise<{ bytes: Buffer; mime: string }> {
    const abs = resolveImagePath(this.root, rel);
    const bytes = await fs.readFile(abs).catch(() => {
      throw new NotFound(`No such image: ${rel}`);
    });
    return { bytes, mime: IMAGE_TYPES[path.extname(rel).slice(1).toLowerCase()] };
  }

  /** Every folder under the root (same skips as walk), including empty ones, sorted. */
  async folders(): Promise<string[]> {
    // Kept while watched: watcher events for added or removed folders (and our own changes) clear it.
    if (this.watched && this.folderList) return this.folderList.slice();
    const list = await this.listFolders();
    if (this.watched) this.folderList = list;
    return list.slice();
  }

  private async listFolders(): Promise<string[]> {
    if (this.gitFiles) {
      // Folders of the files git lists (an empty new folder made here has a .gitkeep, so it counts).
      const all = await this.gitFiles.list().catch(() => null);
      if (all) {
        const dirs = new Set<string>();
        for (const p of all) {
          const segs = p.split("/");
          for (let i = 1; i < segs.length; i++) {
            const s = segs[i - 1];
            if (s.startsWith(".") || SKIP_DIRS.has(s)) break;
            dirs.add(segs.slice(0, i).join("/"));
          }
        }
        return [...dirs].sort();
      }
    }
    const out: string[] = [];
    const visit = async (dirAbs: string, dirRel: string) => {
      const entries = await fs.readdir(dirAbs, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
        const rel = dirRel ? `${dirRel}/${e.name}` : e.name;
        out.push(rel);
        await visit(path.join(dirAbs, e.name), rel);
      }
    };
    await visit(this.root, "");
    return out.sort();
  }

  /**
   * New folder (IDE mode). Git doesn't track empty folders, so it gets a
   * hidden `.gitkeep`: the folder then syncs to the other machines too.
   */
  async createFolder(rel: string): Promise<string> {
    const clean = typeof rel === "string" ? rel.replace(/\/+$/, "") : "";
    // Validate like a file path inside it (no "..", no hidden segments, stays under the root).
    const abs = path.dirname(resolveNotePath(this.root, `${clean}/x.md`));
    if (await exists(abs)) throw new Exists(`${clean} already exists`);
    await this.lock.run(async () => {
      await fs.mkdir(abs, { recursive: true });
      await fs.writeFile(path.join(abs, ".gitkeep"), "");
    });
    this.folderList = null;
    return clean;
  }

  async read(rel: string): Promise<NoteContent> {
    rel = await this.followMove(rel);
    const abs = this.resolve(rel);
    let buf: Buffer;
    try {
      buf = await fs.readFile(abs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new NotFound(`No such note: ${rel}`);
      throw err;
    }
    const hash = sha256(buf);
    await this.remember(rel, abs, buf, hash);
    return { path: rel, text: buf.toString("utf8"), hash };
  }

  /**
   * The single write path. If the file on disk no longer matches `baseHash`
   * (changed by a merge or another editor since the client loaded it), the
   * disk version is saved as a conflict copy first and the client's text wins.
   * Nothing is ever silently overwritten. `ifUnchanged`: refuse instead (`Changed`), for
   * writers that aren't the person typing (a Confluence pull), so their text never wins
   * over newer typing.
   */
  async write(rel: string, text: string, baseHash: string | null, opts: { ifUnchanged?: boolean } = {}): Promise<SaveResponse> {
    this.resolve(rel); // validate before anything else
    return this.lock.run(async () => {
      const asked = rel;
      rel = await this.followMove(rel);
      const abs = this.resolve(rel);
      const current = await fs.readFile(abs).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return null;
        throw err;
      });
      const currentHash = current ? sha256(current) : null;

      // Preserve the file's existing line endings (the editor works in \n).
      let out = text;
      if (current && current.includes("\r\n")) out = out.replace(/\r?\n/g, "\r\n");
      const bytes = Buffer.from(out, "utf8");
      if (bytes.length > MAX_NOTE_BYTES) {
        throw new TooLarge(`This note is ${(bytes.length / 1048576).toFixed(1)} MB; notes are limited to 2 MB. Split it up or remove pasted data.`);
      }
      const newHash = sha256(bytes);
      const moved = rel !== asked ? { path: rel } : {};
      if (newHash === currentHash) {
        await this.remember(rel, abs, bytes, newHash);
        return { hash: newHash, ...moved };
      }

      // A writer that isn't the person typing (Confluence) doesn't overwrite text it hasn't seen.
      if (opts.ifUnchanged && currentHash !== baseHash) throw new Changed("The note changed while this was being written.");
      let conflictCopy: string | undefined;
      if (current && currentHash !== baseHash) {
        const date = this.now();
        const ymd = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
        conflictCopy = await conflictCopyName(this.root, rel, ymd, this.machineName, new Set(this.known.keys()));
        await atomicWrite(this.resolve(conflictCopy), current);
        await this.remember(conflictCopy, this.resolve(conflictCopy), current, currentHash!);
      }

      if (!current) this.folderList = null; // a new file may have made folders
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await atomicWrite(abs, bytes);
      await this.remember(rel, abs, bytes, newHash);
      return conflictCopy ? { hash: newHash, conflictCopy, ...moved } : { hash: newHash, ...moved };
    });
  }

  /**
   * New note with a server-chosen filename, in a mode's folder (or the root when `mode` is null).
   * `text` (a filled-in template) replaces the plain "# title" start.
   */
  async create(title: string, mode: Mode | null = null, text?: string): Promise<NoteContent> {
    const clean = title.trim().replace(/\s+/g, " ").slice(0, 200) || "Untitled";
    const folder = mode ? MODE_FOLDER[mode] + "/" : "";
    let name = folder + noteFilename(clean, this.now());
    for (let i = 2; this.known.has(name) || (await exists(this.resolve(name))); i++) {
      name = name.replace(/(-\d+)?\.md$/, `-${i}.md`);
    }
    const body = typeof text === "string" && text.trim() ? text : `# ${clean}\n\n`;
    const { hash } = await this.write(name, body, null);
    return { path: name, text: body, hash };
  }

  /**
   * "Delete" a note: move it into the Trash, keeping its path, and return its
   * path inside the Trash. With `expectHash`, refuse (Changed) if the file no
   * longer has that content: an edit made elsewhere wins over a stale delete.
   */
  async trash(rel: string, expectHash?: string): Promise<string> {
    const abs = this.resolve(rel);
    return this.lock.run(async () => {
      const current = await fs.readFile(abs).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") throw new NotFound(`No such note: ${rel}`);
        throw err;
      });
      if (expectHash && sha256(current) !== expectHash) throw new Changed("The note changed since you last saw it; it was not deleted.");
      const dest = await uniquePath(this.trashRoot, rel, (i) => `-${i}`);
      const destAbs = this.resolveTrash(dest);
      await fs.mkdir(path.dirname(destAbs), { recursive: true });
      await moveFile(abs, destAbs);
      const now = this.now();
      await fs.utimes(destAbs, now, now); // so the Trash sorts by when it was deleted
      this.known.delete(rel);
      return dest;
    });
  }

  /**
   * Keep a copy of a note's text in the Trash, under its path, while the note stays where it is:
   * for text about to be replaced by something other than the person typing (linking a note to a
   * Confluence page replaces it with the page). Returns its path inside the Trash.
   */
  async copyToTrash(rel: string, text: string): Promise<string> {
    this.resolve(rel); // validate
    return this.lock.run(async () => {
      const dest = await uniquePath(this.trashRoot, rel, (i) => `-${i}`);
      const destAbs = this.resolveTrash(dest);
      await fs.mkdir(path.dirname(destAbs), { recursive: true });
      await atomicWrite(destAbs, Buffer.from(text, "utf8"));
      return dest;
    });
  }

  /**
   * Rename or move a file or a folder inside this store (IDE mode's tree).
   * Never overwrites: refused if the target exists. Returns each moved file as
   * [old path, new path].
   */
  async move(from: string, to: string): Promise<[string, string][]> {
    const src = typeof from === "string" ? from.replace(/\/+$/, "") : "";
    const dst = typeof to === "string" ? to.replace(/\/+$/, "") : "";
    if (!src || !dst || src === dst) throw new BadPath("Choose a different name or place");
    let isFile = false;
    try {
      isFile = (await fs.stat(this.resolve(src))).isFile();
    } catch {
      /* not a file path, or not there: try it as a folder */
    }
    // Folders are validated like a file inside them (no "..", no hidden segments, under the root).
    const srcAbs = isFile ? this.resolve(src) : path.dirname(resolveNotePath(this.root, `${src}/x.md`));
    const dstAbs = isFile ? this.resolve(dst) : path.dirname(resolveNotePath(this.root, `${dst}/x.md`));
    if (!isFile) {
      const st = await fs.stat(srcAbs).catch(() => null);
      if (!st?.isDirectory()) throw new NotFound(`No such file or folder: ${src}`);
      if (dst.startsWith(`${src}/`)) throw new BadPath("A folder can't go inside itself");
    }
    return this.lock.run(async () => {
      if (await exists(dstAbs)) throw new Exists(`${dst} already exists`);
      const movedFrom = isFile ? [src] : [...this.known.keys()].filter((k) => k.startsWith(`${src}/`));
      await fs.mkdir(path.dirname(dstAbs), { recursive: true });
      if (isFile) await moveFile(srcAbs, dstAbs);
      else await fs.rename(srcAbs, dstAbs);
      const pairs: [string, string][] = movedFrom.map((p) => [p, dst + p.slice(src.length)]);
      for (const [old] of pairs) this.known.delete(old);
      this.folderList = null;
      await this.scan(pairs.map(([, n]) => n));
      return pairs;
    });
  }

  /** Notes in the Trash, most recently deleted first. */
  async listTrash(): Promise<TrashItem[]> {
    const items: TrashItem[] = [];
    for (const rel of await this.walk(this.trashRoot)) {
      const abs = this.resolveTrash(rel);
      const [st, text] = await Promise.all([fs.stat(abs).catch(() => null), fs.readFile(abs, "utf8").catch(() => null)]);
      if (!st || text === null) continue;
      items.push({ path: rel, title: extractTitle(text, rel), deletedMs: st.mtimeMs, size: st.size });
    }
    return items.sort((a, b) => b.deletedMs - a.deletedMs);
  }

  async readTrash(rel: string): Promise<{ path: string; text: string }> {
    const text = await fs.readFile(this.resolveTrash(rel), "utf8").catch(() => {
      throw new NotFound(`Not in the Trash: ${rel}`);
    });
    return { path: rel, text };
  }

  /** Move a note back out of the Trash. If its old path is taken, it gets a "(restored)" name. Returns the new path. */
  async restore(trashRel: string): Promise<string> {
    const src = this.resolveTrash(trashRel);
    return this.lock.run(async () => {
      if (!(await exists(src))) throw new NotFound(`Not in the Trash: ${trashRel}`);
      const target = await uniquePath(this.root, trashRel, (i) => (i === 2 ? " (restored)" : ` (restored ${i - 1})`));
      const abs = this.resolve(target);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await moveFile(src, abs);
      const now = this.now();
      await fs.utimes(abs, now, now);
      await this.remember(target, abs, await fs.readFile(abs));
      await removeEmptyDirs(path.dirname(src), this.trashRoot);
      return target;
    });
  }

  /** Delete a note from the Trash for good (it remains in git history). */
  async purge(trashRel: string): Promise<void> {
    const abs = this.resolveTrash(trashRel);
    await this.lock.run(async () => {
      await fs.rm(abs).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") throw new NotFound(`Not in the Trash: ${trashRel}`);
        throw err;
      });
      await removeEmptyDirs(path.dirname(abs), this.trashRoot);
    });
  }

  async emptyTrash(): Promise<number> {
    const n = (await this.walk(this.trashRoot)).length;
    await this.lock.run(() => fs.rm(this.trashRoot, { recursive: true, force: true }));
    return n;
  }

  /**
   * Notes outside Home/ and Work/ are moved into Home/ (keeping any subfolders),
   * so the two modes are just two folders. Runs at startup; the next sync
   * commits the moves (git records them as renames, so history follows).
   *
   * If Home/ already has that path with other content (another machine moved
   * the note before this one's edits reached it):
   * - same bytes: the root file is a leftover and is removed;
   * - the Home/ copy is an earlier version of the root file (`isEarlier`,
   *   checked against git history): the root file's newer text replaces it;
   * - otherwise both were edited: the root file is kept as a conflict copy
   *   next to the Home/ note, so it shows in the conflict banner.
   * Nothing is ever lost. Returns [from, to] pairs.
   */
  async moveIntoModes(isEarlier?: (rel: string, homeAbs: string) => Promise<boolean>): Promise<[string, string][]> {
    this.folderList = null;
    return this.lock.run(async () => {
      const moved: [string, string][] = [];
      // An existing "home"/"work" folder in another case is used as is.
      const folders = new Map<Mode, string>();
      for (const e of await fs.readdir(this.root, { withFileTypes: true }).catch(() => [])) {
        const m = e.isDirectory() ? modeFolderOf(e.name + "/x") : null;
        if (m) folders.set(m, e.name);
      }
      const home = folders.get("home") ?? MODE_FOLDER.home;
      const all = await this.walk();
      const taken = new Set(all);
      for (const rel of all) {
        // Only notes move; code and text files stay put (moving a project could break it).
        if (modeFolderOf(rel) || !isNotePath(rel)) continue;
        const src = this.resolve(rel);
        const buf = await fs.readFile(src).catch(() => null);
        if (!buf) continue;
        let dest = `${home}/${rel}`;
        const destAbs = this.resolve(dest);
        const existing = await fs.readFile(destAbs).catch(() => null);
        this.known.delete(rel);
        if (existing && existing.equals(buf)) {
          await fs.rm(src);
        } else if (existing && isEarlier && (await isEarlier(rel, destAbs))) {
          await atomicWrite(destAbs, buf);
          await fs.rm(src);
          await this.remember(dest, destAbs, buf);
        } else {
          if (existing) {
            const date = this.now();
            const ymd = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
            dest = await conflictCopyName(this.root, dest, ymd, this.machineName, taken);
          }
          taken.add(dest);
          const abs = this.resolve(dest);
          await fs.mkdir(path.dirname(abs), { recursive: true });
          await moveFile(src, abs);
          await this.remember(dest, abs, buf);
        }
        moved.push([rel, dest]);
        if (path.dirname(src) !== this.root) await removeEmptyDirs(path.dirname(src), path.join(this.root, rel.split("/")[0]));
      }
      return moved;
    });
  }

  /**
   * A client that still has a note's pre-Home/ path (an open tab from before
   * the move, an offline client) is sent to where the note is now, rather
   * than recreating it at the root.
   */
  private async followMove(rel: string): Promise<string> {
    if (!this.followMoves || modeFolderOf(rel) || !isNotePath(rel)) return rel;
    if (await exists(this.resolve(rel))) return rel;
    // Root notes only ever move into Home/ (or a "home" folder made by hand).
    for (const folder of [MODE_FOLDER.home, MODE_FOLDER.home.toLowerCase()]) {
      const candidate = `${folder}/${rel}`;
      if (await exists(this.resolve(candidate))) return candidate;
    }
    return rel;
  }

  /**
   * Note what a file holds now. `hash`: the bytes' SHA-256 when the caller has it already
   * (a save and a read each hash the bytes once, not again here).
   */
  private async remember(rel: string, abs: string, buf: Buffer, hash: string = sha256(buf)): Promise<void> {
    const st = await fs.stat(abs).catch(() => null);
    if (!st) return;
    // The same bytes as last time have the same title and tags (they come from the text alone):
    // opening a note, or saving it unchanged, doesn't read them out of the text again.
    const prev = this.known.get(rel);
    const meta = prev && prev.hash === hash ? (prev.meta.modifiedMs === st.mtimeMs ? prev.meta : { ...prev.meta, modifiedMs: st.mtimeMs }) : metaFor(rel, buf.toString("utf8"), st.mtimeMs, hash);
    this.known.set(rel, { hash, mtimeMs: st.mtimeMs, size: st.size, meta });
  }
}

export const TRASH_DIR = ".trash";

/** `rel` if free under root, else rel with suffix(2), suffix(3)… before the extension. */
async function uniquePath(root: string, rel: string, suffix: (i: number) => string): Promise<string> {
  const ext = path.posix.extname(rel);
  const stem = rel.slice(0, rel.length - ext.length);
  for (let i = 1; ; i++) {
    const candidate = i === 1 ? rel : `${stem}${suffix(i)}${ext}`;
    if (!(await exists(path.join(root, ...candidate.split("/"))))) return candidate;
  }
}

async function moveFile(from: string, to: string): Promise<void> {
  try {
    await fs.rename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    await fs.copyFile(from, to);
    await fs.rm(from);
  }
}

/** Remove now-empty folders from `dir` up to (and including) `stop`. */
async function removeEmptyDirs(dir: string, stop: string): Promise<void> {
  for (let d = dir; d.startsWith(stop); d = path.dirname(d)) {
    try {
      await fs.rmdir(d);
    } catch {
      return;
    }
    if (d === stop) return;
  }
}

async function exists(p: string): Promise<boolean> {
  return fs.access(p).then(
    () => true,
    () => false,
  );
}

/** Write to a hidden temp file in the same folder, then rename over the target. */
async function atomicWrite(abs: string, data: Buffer): Promise<void> {
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.${randomBytes(4).toString("hex")}.tmp`);
  await fs.writeFile(tmp, data);
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(tmp, abs);
      return;
    } catch (err) {
      // Windows: another program may briefly hold the file open.
      if (attempt < 5 && ["EPERM", "EACCES", "EBUSY"].includes((err as NodeJS.ErrnoException).code ?? "")) {
        await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
        continue;
      }
      await fs.rm(tmp, { force: true });
      throw err;
    }
  }
}
