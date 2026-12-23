// Speech waiting to be turned into words. Whisper can be slower than the
// speaker (a small computer), or be kept for after the recording, so pieces of
// sound wait here in the order they were said, for as long as it takes.
//
// The sound is kept in the browser's own database (IndexedDB) from the moment a
// piece is cut until its words are in the note, then deleted: closing the
// window, a crash or a restart doesn't lose what was said. The next window
// picks it up (DictationUi.resume). Where that database can't be used, pieces
// wait in memory, as they always did.

import type { DictationPlace } from "../../shared/dictation.ts";

export interface Piece {
  key: string;
  /** Seconds into the recording. */
  start: number;
  secs: number;
}

/** One recording whose words aren't all in its note yet. */
export interface Job {
  id: string;
  path: string;
  meeting: boolean;
  /** The project log to refresh when it's done (meetings). */
  log: string | null;
  place: DictationPlace | null;
  pieces: Piece[];
}

export interface AudioStore {
  /** Keep a job as it is now, with the sound of a new piece. False: it couldn't be kept. */
  save(job: Job, audio?: { key: string; pcm: Int16Array }): Promise<boolean>;
  /** A piece is done: the job without it, and its sound deleted. */
  drop(job: Job, keys: string[]): Promise<void>;
  remove(job: Job): Promise<void>;
  audio(key: string): Promise<Int16Array | null>;
  jobs(): Promise<Job[]>;
}

/** Set while the database holds anything, so start-up can tell without opening it (web/main.ts reads it). */
export const WAITING_KEY = "notes-app:dictation-waiting:v1";

const DB_NAME = "notes-app-dictation";

export class BrowserStore implements AudioStore {
  private db: Promise<IDBDatabase | null> | null = null;

  private open(): Promise<IDBDatabase | null> {
    this.db ??= new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          req.result.createObjectStore("jobs", { keyPath: "id" });
          req.result.createObjectStore("audio");
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return this.db;
  }

  /** One transaction over both stores; false when it didn't go through (the disk is full, say). */
  private async write(run: (jobs: IDBObjectStore, audio: IDBObjectStore) => void): Promise<boolean> {
    const db = await this.open();
    if (!db) return false;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(["jobs", "audio"], "readwrite");
        tx.oncomplete = () => resolve(true);
        tx.onerror = tx.onabort = () => resolve(false);
        run(tx.objectStore("jobs"), tx.objectStore("audio"));
      } catch {
        resolve(false);
      }
    });
  }

  private async read<T>(store: string, ask: (s: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
    const db = await this.open();
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const req = ask(db.transaction(store).objectStore(store));
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async save(job: Job, audio?: { key: string; pcm: Int16Array }): Promise<boolean> {
    const ok = await this.write((jobs, sounds) => {
      jobs.put(job);
      if (audio) sounds.put(audio.pcm, audio.key);
    });
    if (ok && audio) localStorage.setItem(WAITING_KEY, "1");
    return ok;
  }

  async drop(job: Job, keys: string[]): Promise<void> {
    await this.write((jobs, sounds) => {
      jobs.put(job);
      for (const k of keys) sounds.delete(k);
    });
  }

  async remove(job: Job): Promise<void> {
    await this.write((jobs, sounds) => {
      jobs.delete(job.id);
      sounds.delete(IDBKeyRange.bound(`${job.id}:`, `${job.id}:\uffff`));
    });
    if ((await this.read("jobs", (s) => s.count())) === 0) localStorage.removeItem(WAITING_KEY);
  }

  audio(key: string): Promise<Int16Array | null> {
    return this.read<Int16Array>("audio", (s) => s.get(key) as IDBRequest<Int16Array>);
  }

  async jobs(): Promise<Job[]> {
    return (await this.read<Job[]>("jobs", (s) => s.getAll() as IDBRequest<Job[]>)) ?? [];
  }
}

/** What went wrong with a piece, and what that means for the ones behind it. */
export type Trouble = "skip" | "retry" | "stop";

export interface BacklogDeps {
  store: AudioStore;
  /** Sound to words (one piece at a time). */
  transcribe: (pcm: Int16Array, signal: AbortSignal) => Promise<string>;
  /** Words into the note; may change the job's path and place. */
  put: (job: Job, text: string, startSec: number) => Promise<void>;
  /** "skip": this piece can't be used. "retry": the server isn't answering, try again shortly. "stop": wait for the owner. */
  trouble: (err: unknown) => Trouble;
  changed: () => void;
  skipped: (err: unknown) => void;
  done: (job: Job) => void;
  retryMs?: number;
}

interface Entry {
  job: Job;
  recording: boolean;
  /** Nothing is transcribed until this recording stops. */
  held: boolean;
  /** Sound that couldn't be kept in the database. */
  memory: Map<string, Int16Array>;
  count: number;
  /** Writes to the store, in order. */
  saving: Promise<unknown>;
}

export class Backlog {
  private readonly deps: BacklogDeps;
  private entries: Entry[] = [];
  private working = false;
  private current: AbortController | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  /** The piece that failed last: it gets a second go before everything stops for it. */
  private failed = "";
  paused = false;
  /** Why it stopped by itself, until it's started again. */
  error: string | null = null;

  constructor(deps: BacklogDeps) {
    this.deps = deps;
  }

  /** Seconds of speech whose words aren't in their notes yet. */
  get behind(): number {
    let s = 0;
    for (const e of this.entries) for (const p of e.job.pieces) s += p.secs;
    return s;
  }

  has(id: string): boolean {
    return this.entries.some((e) => e.job.id === id);
  }

  /** A recording starts. `held`: its words wait until it stops, so the computer is free meanwhile. */
  begin(job: Job, held: boolean): void {
    this.entries.push({ job, recording: true, held, memory: new Map(), count: 0, saving: Promise.resolve() });
  }

  add(id: string, pcm: Int16Array, start: number, rate: number): void {
    const e = this.entries.find((x) => x.job.id === id);
    if (!e) return;
    const key = `${id}:${String(e.count++).padStart(6, "0")}`;
    e.memory.set(key, pcm);
    e.job.pieces.push({ key, start, secs: pcm.length / rate });
    // In memory until it's safely on the disk, so nothing waits for the disk.
    e.saving = e.saving.then(async () => {
      if (e.job.pieces.some((p) => p.key === key) && (await this.deps.store.save(this.plain(e.job), { key, pcm }))) e.memory.delete(key);
    });
    this.deps.changed();
    void this.work();
  }

  /** The recording stopped: what's left of it is caught up with. */
  end(id: string): void {
    const e = this.entries.find((x) => x.job.id === id);
    if (!e) return;
    e.recording = false;
    this.finish(e);
    this.deps.changed();
    void this.work();
  }

  /** A recording left behind by a window that closed. */
  adopt(job: Job): void {
    if (this.has(job.id)) return;
    this.entries.push({ job, recording: false, held: false, memory: new Map(), count: job.pieces.length, saving: Promise.resolve() });
    this.finish(this.entries[this.entries.length - 1]);
    this.deps.changed();
    void this.work();
  }

  pause(): void {
    this.paused = true;
    this.deps.changed();
  }

  go(): void {
    this.paused = false;
    this.error = null;
    this.failed = "";
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.deps.changed();
    void this.work();
  }

  /** Throw away what's waiting, except what's being recorded now. */
  async discard(): Promise<void> {
    const gone = this.entries.filter((e) => !e.recording);
    this.entries = this.entries.filter((e) => e.recording);
    this.current?.abort();
    this.paused = false;
    this.error = null;
    this.deps.changed();
    for (const e of gone) {
      e.job.pieces = [];
      await e.saving;
      await this.deps.store.remove(e.job);
      this.deps.done(e.job);
    }
    void this.work();
  }

  /** A note was renamed or moved: its words follow it. */
  renamed(from: string, to: string): void {
    for (const e of this.entries) {
      if (e.job.log === from) e.job.log = to;
      if (e.job.path === from) e.job.path = to;
      else if (e.job.log !== to) continue;
      if (e.job.pieces.length) e.saving = e.saving.then(() => this.deps.store.save(this.plain(e.job)));
    }
  }

  /** A copy to store: the job goes on changing while it's written. */
  private plain(job: Job): Job {
    return { ...job, pieces: job.pieces.map((p) => ({ ...p })), place: job.place ? { ...job.place } : null };
  }

  private finish(e: Entry): void {
    if (e.recording || e.job.pieces.length || !this.entries.includes(e)) return;
    this.entries = this.entries.filter((x) => x !== e);
    void e.saving.then(() => this.deps.store.remove(e.job));
    this.deps.done(e.job);
  }

  private async work(): Promise<void> {
    if (this.working) return;
    this.working = true;
    try {
      for (;;) {
        if (this.paused || this.retry || this.entries.some((e) => e.recording && e.held)) break;
        const e = this.entries.find((x) => x.job.pieces.length);
        if (!e) break;
        const piece = e.job.pieces[0];
        const pcm = e.memory.get(piece.key) ?? (await this.deps.store.audio(piece.key));
        if (pcm) {
          this.current = new AbortController();
          try {
            const text = await this.deps.transcribe(pcm, this.current.signal);
            if (!this.entries.includes(e)) continue; // thrown away meanwhile
            if (text) await this.deps.put(e.job, text, piece.start);
          } catch (err) {
            if (!this.entries.includes(e)) continue;
            const what = this.deps.trouble(err);
            if (what === "retry") {
              this.error = (err as Error).message;
              this.retry = setTimeout(() => {
                this.retry = null;
                void this.work();
              }, this.deps.retryMs ?? 5000);
              break;
            }
            if (what === "stop") {
              if (this.failed !== piece.key) {
                this.failed = piece.key; // a Whisper that ran out of memory once, say
                continue;
              }
              this.error = (err as Error).message;
              this.paused = true;
              break;
            }
            this.deps.skipped(err);
          } finally {
            this.current = null;
          }
        }
        this.error = null;
        e.job.pieces.shift();
        e.memory.delete(piece.key);
        e.saving = e.saving.then(() => this.deps.store.drop(this.plain(e.job), [piece.key]));
        this.finish(e);
        this.deps.changed();
      }
    } finally {
      this.working = false;
      this.deps.changed();
    }
  }
}
