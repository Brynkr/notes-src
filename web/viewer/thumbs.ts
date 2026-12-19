// Thumbnails for the viewer modes. The page makes them itself (the server has
// no image decoder): fetch the picture, decode it off the main thread, draw it
// small, and keep the result in IndexedDB under the file's path, time and size,
// so a folder seen before shows at once. A PDF's first page is kept the same way.

import { viewerBlob } from "./files.ts";

/** Long edge of a stored thumbnail, in real pixels: enough for the biggest tile on a 2x screen. */
export const THUMB_PX = 420;
const DB_NAME = "notes-app-thumbs";
const STORE = "thumbs";
/** Stored thumbnails beyond this are dropped, least recently shown first (about 15 KB each). */
const MAX_STORED = 8000;
const PRUNE_EVERY = 200;
/** Object URLs kept for tiles that may come back into view. */
const MAX_URLS = 1200;
const WORKERS = 3;

export interface ThumbFile {
  path: string;
  mtimeMs: number;
  size: number;
}

export interface Thumb {
  url: string;
  /** The picture's own size (not the thumbnail's). */
  w: number;
  h: number;
}

interface Stored {
  path: string;
  /** mtime and size: a changed file gets a new thumbnail. */
  stamp: string;
  bytes: ArrayBuffer;
  type: string;
  w: number;
  h: number;
  used: number;
}

const stampOf = (f: ThumbFile): string => `${f.mtimeMs}:${f.size}`;

function openDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const store = req.result.createObjectStore(STORE, { keyPath: "path" });
        store.createIndex("used", "used");
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null); // storage blocked: thumbnails are made each time
    }
  });
}

const done = <T>(req: IDBRequest<T>): Promise<T | undefined> =>
  new Promise((resolve) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(undefined);
  });

/** Decode a picture, scaled down to fit `max` on its long edge. Falls back to an <img> for what createImageBitmap won't take (SVG). */
export async function decodeSmall(blob: Blob, max: number): Promise<{ canvas: HTMLCanvasElement; w: number; h: number }> {
  let source: ImageBitmap | HTMLImageElement;
  let w: number;
  let h: number;
  let url = "";
  try {
    source = await createImageBitmap(blob);
    w = source.width;
    h = source.height;
  } catch {
    url = URL.createObjectURL(blob);
    const img = new Image();
    img.src = url;
    try {
      await img.decode();
    } catch (err) {
      URL.revokeObjectURL(url);
      throw err;
    }
    source = img;
    w = img.naturalWidth || 300;
    h = img.naturalHeight || 150;
  }
  const k = Math.min(1, max / Math.max(w, h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w * k));
  canvas.height = Math.max(1, Math.round(h * k));
  const ctx = canvas.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  if (source instanceof ImageBitmap) source.close();
  if (url) URL.revokeObjectURL(url);
  return { canvas, w, h };
}

/** A canvas as a small file: WebP where the browser can write it, else JPEG. */
export function canvasBlob(canvas: HTMLCanvasElement, quality = 0.8): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob(
      (webp) => {
        if (webp && webp.type === "image/webp") resolve(webp);
        else canvas.toBlob((jpeg) => resolve(jpeg ?? webp), "image/jpeg", quality);
      },
      "image/webp",
      quality,
    );
  });
}

interface Job {
  file: ThumbFile;
  make: (file: ThumbFile) => Promise<{ blob: Blob; w: number; h: number } | null>;
  resolve: (t: Thumb | null) => void;
}

export class Thumbnails {
  private db: Promise<IDBDatabase | null> | null = null;
  /** Thumbnails shown this session, by path + stamp. Insertion order is age: the oldest URL is revoked first. */
  private readonly urls = new Map<string, Thumb>();
  private readonly waiting = new Map<string, Job>();
  private readonly asked = new Map<string, Promise<Thumb | null>>();
  private running = 0;
  private writes = 0;

  /** A thumbnail already in memory, without waiting. */
  peek(file: ThumbFile): Thumb | null {
    return this.urls.get(`${file.path}\n${stampOf(file)}`) ?? null;
  }

  /**
   * A picture's thumbnail: from memory, from IndexedDB, or made now. Null when
   * the picture can't be decoded, or `forget` took it off the list before its turn.
   */
  get(file: ThumbFile, make: Job["make"] = makeFromPicture): Promise<Thumb | null> {
    const key = `${file.path}\n${stampOf(file)}`;
    const hit = this.urls.get(key);
    if (hit) return Promise.resolve(hit);
    let p = this.asked.get(key);
    if (!p) {
      p = new Promise<Thumb | null>((resolve) => {
        this.waiting.set(key, { file, make, resolve });
        this.pump();
      }).finally(() => this.asked.delete(key));
      this.asked.set(key, p);
    }
    return p;
  }

  /** A tile left the view before its thumbnail was started: don't make it now. */
  forget(file: ThumbFile): void {
    const key = `${file.path}\n${stampOf(file)}`;
    const job = this.waiting.get(key);
    if (!job) return;
    this.waiting.delete(key);
    job.resolve(null);
  }

  /** Keep a thumbnail made elsewhere (a PDF's first page). */
  async store(file: ThumbFile, blob: Blob, w: number, h: number): Promise<Thumb> {
    await this.save(file, blob, w, h);
    return this.remember(file, blob, w, h);
  }

  private pump(): void {
    while (this.running < WORKERS && this.waiting.size) {
      // The newest request first: the tiles just scrolled into view, not the ones passed on the way.
      const key = [...this.waiting.keys()].pop()!;
      const job = this.waiting.get(key)!;
      this.waiting.delete(key);
      this.running++;
      this.run(job)
        .then(job.resolve, () => job.resolve(null))
        .finally(() => {
          this.running--;
          this.pump();
        });
    }
  }

  private async run(job: Job): Promise<Thumb | null> {
    const { file } = job;
    const stored = await this.load(file);
    if (stored) return this.remember(file, new Blob([stored.bytes], { type: stored.type }), stored.w, stored.h);
    const made = await job.make(file);
    if (!made) return null;
    void this.save(file, made.blob, made.w, made.h);
    return this.remember(file, made.blob, made.w, made.h);
  }

  private remember(file: ThumbFile, blob: Blob, w: number, h: number): Thumb {
    const key = `${file.path}\n${stampOf(file)}`;
    const thumb = { url: URL.createObjectURL(blob), w, h };
    this.urls.set(key, thumb);
    if (this.urls.size > MAX_URLS) {
      const [oldest, t] = this.urls.entries().next().value as [string, Thumb];
      this.urls.delete(oldest);
      URL.revokeObjectURL(t.url);
    }
    return thumb;
  }

  private async load(file: ThumbFile): Promise<Stored | null> {
    const db = await (this.db ??= openDb());
    if (!db) return null;
    try {
      const store = db.transaction(STORE, "readwrite").objectStore(STORE);
      const hit = (await done(store.get(file.path))) as Stored | undefined;
      if (!hit || hit.stamp !== stampOf(file)) return null;
      hit.used = Date.now();
      store.put(hit);
      return hit;
    } catch {
      return null;
    }
  }

  private async save(file: ThumbFile, blob: Blob, w: number, h: number): Promise<void> {
    const db = await (this.db ??= openDb());
    if (!db) return;
    try {
      const rec: Stored = { path: file.path, stamp: stampOf(file), bytes: await blob.arrayBuffer(), type: blob.type, w, h, used: Date.now() };
      await done(db.transaction(STORE, "readwrite").objectStore(STORE).put(rec));
      if (++this.writes % PRUNE_EVERY === 0) void this.prune(db);
    } catch {
      /* full or blocked: it is made again next time */
    }
  }

  /** Drop the least recently shown thumbnails once there are too many. */
  private async prune(db: IDBDatabase): Promise<void> {
    const store = db.transaction(STORE, "readwrite").objectStore(STORE);
    let extra = ((await done(store.count())) ?? 0) - MAX_STORED;
    if (extra <= 0) return;
    const cursor = store.index("used").openCursor();
    cursor.onsuccess = () => {
      const c = cursor.result;
      if (!c || extra-- <= 0) return;
      c.delete();
      c.continue();
    };
  }
}

async function makeFromPicture(file: ThumbFile): Promise<{ blob: Blob; w: number; h: number } | null> {
  const picture = await viewerBlob(file.path);
  const { canvas, w, h } = await decodeSmall(picture, THUMB_PX);
  const blob = await canvasBlob(canvas);
  return blob ? { blob, w, h } : null;
}

/** One set for the window: both viewer modes share the cache. */
export const thumbnails = new Thumbnails();
