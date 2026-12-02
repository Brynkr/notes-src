// The music player's library: the audio files under one folder, with their
// tags (server/musictags.ts), cached so a restart doesn't re-read thousands of
// files. Desktop only (http.ts refuses it when other machines can reach the
// server), like outside folders and the terminal.

import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { MusicLibraryDto, MusicTrackDto } from "../shared/types.ts";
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
const COVER_NAMES = ["cover", "folder", "front", "album", "albumart", "albumartsmall"];
const COVER_EXTS = [".jpg", ".jpeg", ".png", ".webp"];

export function audioType(file: string): string | null {
  return AUDIO_TYPES[file.slice(file.lastIndexOf(".") + 1).toLowerCase()] ?? null;
}

const idOf = (rel: string) => createHash("sha1").update(rel).digest("base64url").slice(0, 12);

interface CacheEntry {
  mtime: number;
  size: number;
  tags: TrackTags;
}

interface CacheFile {
  folder: string;
  entries: Record<string, CacheEntry>;
}

export class MusicLibrary {
  private folder = "";
  private tracks: MusicTrackDto[] = [];
  private byId = new Map<string, MusicTrackDto>();
  private scanning: Promise<void> | null = null;
  private generation = 0;
  private error: string | null = null;
  private readonly cacheFile: string;
  private readonly onChange: () => void;

  constructor(opts: { cacheFile: string; onChange?: () => void }) {
    this.cacheFile = opts.cacheFile;
    this.onChange = opts.onChange ?? (() => undefined);
  }

  /** Point the library at a folder ("" = none) and scan it. */
  setFolder(folder: string): void {
    const next = folder ? path.resolve(folder) : "";
    if (next === this.folder && (this.tracks.length || this.scanning)) return;
    this.folder = next;
    this.tracks = [];
    this.byId.clear();
    this.error = null;
    void this.rescan();
  }

  get folderPath(): string {
    return this.folder;
  }

  list(): MusicLibraryDto {
    return { folder: this.folder, scanning: this.scanning !== null, error: this.error, tracks: this.tracks };
  }

  /** Read the folder again (new, changed and removed files). */
  rescan(): Promise<void> {
    const gen = ++this.generation;
    const run = this.scan(gen).finally(() => {
      if (this.generation === gen) {
        this.scanning = null;
        this.onChange();
      }
    });
    this.scanning = run;
    this.onChange();
    return run;
  }

  /** Wait for a scan in progress (tests). */
  async idle(): Promise<void> {
    while (this.scanning) await this.scanning;
  }

  /** The file for a track id, or null. */
  file(id: string): string | null {
    const t = this.byId.get(id);
    return t ? path.join(this.folder, ...t.path.split("/")) : null;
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

  private readCache(): Record<string, CacheEntry> {
    try {
      const c = JSON.parse(fs.readFileSync(this.cacheFile, "utf8")) as CacheFile;
      return c.folder === this.folder && c.entries && typeof c.entries === "object" ? c.entries : {};
    } catch {
      return {};
    }
  }

  private writeCache(entries: Record<string, CacheEntry>): void {
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
      const tmp = this.cacheFile + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify({ folder: this.folder, entries } satisfies CacheFile));
      fs.renameSync(tmp, this.cacheFile);
    } catch {
      /* only a cache */
    }
  }

  private async scan(gen: number): Promise<void> {
    const root = this.folder;
    if (!root) return;
    try {
      const st = await fsp.stat(root);
      if (!st.isDirectory()) throw new Error("not a folder");
    } catch {
      this.error = `The music folder ${root} can't be read.`;
      return;
    }
    const cache = this.readCache();
    const next: Record<string, CacheEntry> = {};
    const found: MusicTrackDto[] = [];
    const files: string[] = [];
    const walk = async (dir: string, rel: string) => {
      if (files.length >= MAX_FILES || this.generation !== gen) return;
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith(".")) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(path.join(dir, e.name), r);
        else if (e.isFile() && audioType(e.name)) files.push(r);
        if (files.length >= MAX_FILES) return;
      }
    };
    await walk(root, "");
    let fresh = 0;
    for (let i = 0; i < files.length; i++) {
      if (this.generation !== gen) return;
      const rel = files[i];
      const abs = path.join(root, ...rel.split("/"));
      let st: fs.Stats;
      try {
        st = await fsp.stat(abs);
      } catch {
        continue;
      }
      const hit = cache[rel];
      let tags: TrackTags;
      if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) tags = hit.tags;
      else {
        tags = formatOf(rel) ? await readTags(abs) : {};
        fresh++;
      }
      next[rel] = { mtime: st.mtimeMs, size: st.size, tags };
      found.push(trackDto(rel, tags));
      // Show progress on big first scans, and keep the server responsive.
      if (i % 200 === 199) {
        this.publish(found);
        await new Promise((r) => setImmediate(r));
      }
    }
    if (this.generation !== gen) return;
    this.publish(found);
    if (fresh || Object.keys(cache).length !== files.length) this.writeCache(next);
  }

  private publish(found: MusicTrackDto[]): void {
    this.tracks = found.slice();
    this.byId = new Map(found.map((t) => [t.id, t]));
  }
}

/** A track as the page sees it: tags, with the file name and folders standing in for missing ones. */
export function trackDto(rel: string, tags: TrackTags): MusicTrackDto {
  const parts = rel.split("/");
  const file = parts[parts.length - 1];
  const stem = file.replace(/\.[^.]+$/, "");
  // "03 - Song", "03. Song", "03 Song": a track number and a title.
  const m = /^(\d{1,3})(?:\s*[-.]\s*|\s+)(.+)$/.exec(stem);
  const folder = parts.slice(0, -1).join("/");
  return {
    id: idOf(rel),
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
