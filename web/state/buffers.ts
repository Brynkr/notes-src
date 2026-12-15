// Shared document buffers: one per open note, however many panes show it.
//
// Safety rules (HANDOVER 10.5):
// - A clean buffer whose file changed on disk is reloaded silently.
// - A dirty buffer is never overwritten. Its next save carries the old
//   baseHash, so the server saves the disk version as a conflict copy and
//   keeps ours.
// - Unsaved text is also stashed in localStorage until the server confirms
//   the save, so a crash or a stopped server can't lose it.

import { Text } from "@codemirror/state";
import { api, ApiError } from "../api.ts";
import type { IndentStyle } from "../../shared/types.ts";

const STASH_KEY = "notes-app:unsaved:v1";

/** Unsaved text kept in localStorage. `owner` is the page that wrote it (where the browser has Web Locks). */
interface Stashed {
  path: string;
  text: string;
  baseHash: string | null;
  owner?: string;
}

// Which window does stashed text belong to, and is it still open? Each page
// holds a Web Lock under its own name for as long as it lives; the browser
// frees it when the page closes or crashes. Web Locks need a secure context
// (localhost, HTTPS): without them entries carry no owner and any window
// recovers them, as before.
const LOCKS: LockManager | null = typeof navigator !== "undefined" && navigator.locks ? navigator.locks : null;
const PAGE_ID = Math.random().toString(36).slice(2, 12);
const pageLock = (id: string): string => `notes-app:page:${id}`;
void LOCKS?.request(pageLock(PAGE_ID), () => new Promise<never>(() => undefined)).catch(() => undefined);
/** True when the page that stashed under `id` is gone (its lock is free). */
async function pageClosed(id: string): Promise<boolean> {
  if (!LOCKS) return true;
  try {
    return await LOCKS.request(pageLock(id), { ifAvailable: true }, async (lock) => lock !== null);
  } catch {
    return true;
  }
}

/** Couldn't reach the server at all, or a proxy in front of it says it's down. */
function isUnreachable(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 0 || err.status === 502 || err.status === 503 || err.status === 504);
}
const SAVE_DELAY_MS = 600;

export interface BufferView {
  /** Replace the whole document with `doc`, keeping the cursor where possible. */
  replaceDoc(doc: Text): void;
  /** Called after any change to the buffer's state (dirty flag, title...). */
  refresh(): void;
}

export class NoteBuffer {
  readonly path: string;
  doc: Text;
  /** The text last confirmed on disk by the server. */
  savedDoc: Text;
  diskHash: string | null;
  readonly views = new Set<BufferView>();
  deleted = false;
  saving: Promise<void> | null = null;
  saveTimer: ReturnType<typeof setTimeout> | null = null;
  retryMs = 0;
  lastError: string | null = null;
  /** The server can't be reached: the text is kept in this browser and saved when it's back. Not an error. */
  offline = false;
  /** Code files: indentation from .editorconfig, when the server found one. */
  indent: IndentStyle | undefined = undefined;

  constructor(path: string, text: string, hash: string | null) {
    this.path = path;
    this.doc = Text.of(text.split(/\r\n?|\n/));
    this.savedDoc = this.doc;
    this.diskHash = hash;
  }

  get dirty(): boolean {
    return !this.doc.eq(this.savedDoc);
  }

  /** Number of panes currently showing this buffer. */
  get viewCount(): number {
    return this.views.size;
  }
}

export interface BufferEvents {
  conflictCopy: (path: string, copy: string) => void;
  deleted: (path: string) => void;
  error: (message: string) => void;
  /** A save couldn't reach the server; the text is stashed in this browser instead. */
  offline: (path: string) => void;
  changed: (buffer: NoteBuffer) => void;
}

export class BufferStore {
  private readonly buffers = new Map<string, NoteBuffer>();
  private readonly loading = new Map<string, Promise<NoteBuffer>>();
  private readonly listeners: { [K in keyof BufferEvents]: BufferEvents[K][] } = { conflictCopy: [], deleted: [], error: [], offline: [], changed: [] };

  on<K extends keyof BufferEvents>(event: K, fn: BufferEvents[K]): void {
    this.listeners[event].push(fn);
  }

  private emit<K extends keyof BufferEvents>(event: K, ...args: Parameters<BufferEvents[K]>): void {
    for (const fn of this.listeners[event]) (fn as (...a: Parameters<BufferEvents[K]>) => void)(...args);
  }

  get(path: string): NoteBuffer | undefined {
    return this.buffers.get(path);
  }

  all(): NoteBuffer[] {
    return [...this.buffers.values()];
  }

  hasUnsaved(): boolean {
    return this.all().some((b) => b.dirty || b.saving);
  }

  /** Get (or load) the buffer for a note. */
  open(path: string): Promise<NoteBuffer> {
    const existing = this.buffers.get(path);
    if (existing) return Promise.resolve(existing);
    const inflight = this.loading.get(path);
    if (inflight) return inflight;
    const p = api
      .read(path)
      .then((note) => {
        const b = new NoteBuffer(path, note.text, note.hash);
        b.indent = note.indent;
        // Text typed earlier that never reached the server (offline, crash)
        // wins over the copy we just got, and is saved as soon as possible.
        const stashed = this.stashed().find((e) => e.path === path && !this.othersEntry(e));
        if (stashed && stashed.text !== note.text.replace(/\r\n?/g, "\n")) {
          b.doc = Text.of(stashed.text.split(/\r\n?|\n/));
          b.diskHash = stashed.baseHash;
          this.scheduleSave(b, 1000);
        }
        this.buffers.set(path, b);
        return b;
      })
      .finally(() => this.loading.delete(path));
    this.loading.set(path, p);
    return p;
  }

  /** Register a newly created note without another round trip. */
  adopt(path: string, text: string, hash: string): NoteBuffer {
    const b = new NoteBuffer(path, text, hash);
    this.buffers.set(path, b);
    return b;
  }

  attach(b: NoteBuffer, view: BufferView): void {
    b.views.add(view);
  }

  detach(b: NoteBuffer, view: BufferView): void {
    b.views.delete(view);
    this.maybeDrop(b);
  }

  private maybeDrop(b: NoteBuffer): void {
    if (b.views.size === 0 && !b.dirty && !b.saving && !b.saveTimer) this.buffers.delete(b.path);
  }

  /** A pane edited the buffer. Other panes have already been updated by the editor glue. */
  localChange(b: NoteBuffer, doc: Text): void {
    b.doc = doc;
    this.stash();
    this.scheduleSave(b, SAVE_DELAY_MS);
    this.refresh(b);
  }

  private refresh(b: NoteBuffer): void {
    for (const v of b.views) v.refresh();
    this.emit("changed", b);
  }

  scheduleSave(b: NoteBuffer, delay: number): void {
    if (b.saveTimer) clearTimeout(b.saveTimer);
    b.saveTimer = setTimeout(() => {
      b.saveTimer = null;
      void this.save(b);
    }, delay);
  }

  /** Save now (Ctrl+S, or before closing). Resolves when the buffer is clean or saving failed. */
  async flush(b: NoteBuffer): Promise<void> {
    if (b.saveTimer) {
      clearTimeout(b.saveTimer);
      b.saveTimer = null;
    }
    await this.save(b);
  }

  async flushAll(): Promise<void> {
    await Promise.all(this.all().map((b) => this.flush(b)));
  }

  private async save(b: NoteBuffer): Promise<void> {
    if (b.saving) {
      await b.saving;
      if (b.dirty) return this.save(b);
      return;
    }
    if (!b.dirty) return;
    const sending = b.doc;
    b.saving = (async () => {
      try {
        const res = await api.save({ path: b.path, text: sending.toString(), baseHash: b.diskHash });
        b.diskHash = res.hash;
        b.savedDoc = sending;
        if (!b.dirty) this.unstash(b.path);
        b.deleted = false;
        b.retryMs = 0;
        b.lastError = null;
        b.offline = false;
        if (res.conflictCopy) this.emit("conflictCopy", b.path, res.conflictCopy);
      } catch (err) {
        // Keep the text and retry with backoff. Never drop an edit.
        b.retryMs = Math.min(30_000, b.retryMs ? b.retryMs * 2 : 1_000);
        if (isUnreachable(err)) {
          // No connection (or the Pi is down behind tailscale serve): not an error.
          // The text is already in this browser's stash; make sure it's written now.
          b.offline = true;
          b.lastError = null;
          this.stashNow();
          this.scheduleSave(b, b.retryMs);
          this.emit("offline", b.path);
          return;
        }
        b.offline = false;
        b.lastError = (err as Error).message;
        // Retry unless the server said the request itself can't succeed.
        if (!(err instanceof ApiError && (err.status === 400 || err.status === 413))) this.scheduleSave(b, b.retryMs);
        this.emit("error", `Couldn't save "${b.path}": ${b.lastError}`);
      }
    })();
    try {
      await b.saving;
    } finally {
      b.saving = null;
    }
    this.stash();
    if (b.dirty && !b.saveTimer && !b.lastError) this.scheduleSave(b, SAVE_DELAY_MS);
    this.refresh(b);
    this.maybeDrop(b);
  }

  /** The server says the file changed (hash) on disk. */
  async remoteChanged(path: string, hash: string): Promise<void> {
    const b = this.buffers.get(path);
    if (!b || b.diskHash === hash) return;
    // Dirty or mid-save: leave it. The pending save resolves it safely.
    if (b.dirty || b.saving || b.saveTimer) return;
    let note;
    try {
      note = await api.read(path);
    } catch {
      return;
    }
    // Re-check: the user may have typed while we were fetching.
    if (b.dirty || b.saving || b.saveTimer) return;
    const doc = Text.of(note.text.split(/\r\n?|\n/));
    b.diskHash = note.hash;
    b.savedDoc = doc;
    if (!b.doc.eq(doc)) {
      b.doc = doc;
      for (const v of b.views) v.replaceDoc(doc);
    }
    this.refresh(b);
  }

  remoteDeleted(path: string): void {
    const b = this.buffers.get(path);
    if (!b) return;
    if (b.dirty || b.saving || b.saveTimer) {
      // Keep it: the next save recreates the file with the user's text.
      b.diskHash = null;
      return;
    }
    b.deleted = true;
    this.buffers.delete(path);
    this.emit("deleted", path);
  }

  /** After reconnecting, catch up on any events we missed. */
  async revalidate(): Promise<void> {
    for (const b of this.all()) {
      try {
        const note = await api.read(b.path);
        await this.remoteChanged(b.path, note.hash);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) this.remoteDeleted(b.path);
      }
    }
  }

  forget(path: string): void {
    const b = this.buffers.get(path);
    if (!b) return;
    if (b.saveTimer) clearTimeout(b.saveTimer);
    b.saveTimer = null;
    b.savedDoc = b.doc;
    this.buffers.delete(path);
    this.stash();
  }

  // --- crash safety ---------------------------------------------------------

  private stashTimer: ReturnType<typeof setTimeout> | null = null;
  /** Pages whose stashed text is ours to recover: they have closed (found at start-up). */
  private readonly closedPages = new Set<string>();

  private stashed(): Stashed[] {
    try {
      return JSON.parse(localStorage.getItem(STASH_KEY) ?? "[]");
    } catch {
      return [];
    }
  }

  /**
   * Another window of this browser is still open and this entry is its unsaved
   * text: leave it alone. (Pushing it from here would make that window's own
   * save collide with it, and leave a conflict copy.)
   */
  private othersEntry(e: Stashed): boolean {
    return !!e.owner && e.owner !== PAGE_ID && !this.closedPages.has(e.owner);
  }

  /** The server has this note's latest text: drop any stashed copy right away. */
  private unstash(path: string): void {
    const rest = this.stashed().filter((e) => e.path !== path || this.othersEntry(e));
    try {
      if (rest.length) localStorage.setItem(STASH_KEY, JSON.stringify(rest));
      else localStorage.removeItem(STASH_KEY);
    } catch {
      /* ignore */
    }
  }

  /** Try every unsaved note again now (the connection is back). */
  retryNow(): void {
    for (const b of this.all()) if (b.dirty && !b.saving) this.scheduleSave(b, 0);
  }

  /** Any note whose latest text is only in this browser for now? */
  get savedOffline(): boolean {
    return this.all().some((b) => b.offline && b.dirty);
  }

  /** Write the stash now. Returns false if unsaved text could not be stored. */
  stashNow(): boolean {
    if (this.stashTimer) clearTimeout(this.stashTimer);
    this.stashTimer = null;
    return this.writeStash();
  }

  private stash(): void {
    if (this.stashTimer) return;
    // Each write copies every unsaved note into localStorage, synchronously. For a
    // very long note that's a noticeable pause, so wait longer the more there is
    // (300 ms for normal notes, up to 2 s); Ctrl+S and closing the page write at once.
    const chars = this.all().reduce((n, b) => n + (b.dirty ? b.doc.length : 0), 0);
    this.stashTimer = setTimeout(() => {
      this.stashTimer = null;
      this.writeStash();
    }, Math.min(2000, 300 + chars / 250));
  }

  private writeStash(): boolean {
    {
      const open = new Set(this.all().map((b) => b.path));
      const unsaved = [
        ...this.all()
          .filter((b) => b.dirty)
          .map((b): Stashed => ({ path: b.path, text: b.doc.toString(), baseHash: b.diskHash, ...(LOCKS ? { owner: PAGE_ID } : {}) })),
        // Keep stashed notes that aren't open right now (e.g. waiting since an offline reload), and other windows' own.
        ...this.stashed().filter((e) => !open.has(e.path) || this.othersEntry(e)),
      ];
      try {
        if (unsaved.length) localStorage.setItem(STASH_KEY, JSON.stringify(unsaved));
        else localStorage.removeItem(STASH_KEY);
        return true;
      } catch {
        return false; // storage full or unavailable
      }
    }
  }

  /**
   * On startup: push any text that never reached the server. Returns how many
   * were recovered. Text stashed by a window that is still open is that
   * window's to save, and stays.
   */
  async recoverStash(): Promise<number> {
    const entries = this.stashed();
    if (!entries.length) return 0;
    for (const owner of new Set(entries.map((e) => e.owner))) {
      if (owner && owner !== PAGE_ID && (await pageClosed(owner))) this.closedPages.add(owner);
    }
    const done = new Set<string>();
    const key = (e: Stashed): string => JSON.stringify([e.path, e.text, e.owner ?? ""]);
    let n = 0;
    try {
      for (const e of entries) {
        if (this.othersEntry(e)) continue;
        const current = await api.read(e.path).catch(() => null);
        if (!current || current.text.replace(/\r\n/g, "\n") !== e.text) {
          const res = await api.save({ path: e.path, text: e.text, baseHash: e.baseHash });
          n++;
          if (res.conflictCopy) this.emit("conflictCopy", e.path, res.conflictCopy);
        }
        done.add(key(e));
      }
    } catch {
      /* server unreachable: what's left stays in the stash for next time */
    }
    // Read again: another window may have stashed something meanwhile.
    const rest = this.stashed().filter((e) => !done.has(key(e)));
    try {
      if (rest.length) localStorage.setItem(STASH_KEY, JSON.stringify(rest));
      else localStorage.removeItem(STASH_KEY);
    } catch {
      /* ignore */
    }
    return n;
  }

  /** Best-effort save while the page is closing. */
  saveOnUnload(): void {
    for (const b of this.all()) {
      if (!b.dirty) continue;
      void api.save({ path: b.path, text: b.doc.toString(), baseHash: b.diskHash }, true).catch(() => undefined);
    }
  }
}
