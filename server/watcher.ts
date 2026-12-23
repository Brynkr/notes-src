// Debounced file watching. Turns raw fs events into "note changed/deleted"
// events, ignoring changes the app made itself (NoteStore.known holds the
// last hash we wrote or read). A slow periodic rescan backs up fs.watch,
// which can miss events on some filesystems.

import { log } from "./log.ts";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { NoteStore } from "./notes.ts";
import { isHiddenPath, isTextFile, SKIP_DIRS } from "../shared/files.ts";

export interface WatcherEvents {
  changed: [paths: string[]];
  deleted: [paths: string[]];
}

/** A folder the app doesn't look in: hidden (.git, .trash), or one of the skipped names (node_modules, venv…). */
const skipped = (rel: string): boolean => rel.split("/").some((s) => s.startsWith(".") || SKIP_DIRS.has(s));

/**
 * Watching a folder tree on Linux, one watch per folder.
 *
 * Node's own `fs.watch(root, { recursive: true })` is written in JavaScript on
 * Linux: it sets a watch on every file, and whenever anything in a folder
 * changes it lists that whole folder again. With 1,000 notes in a folder that
 * was about 15 ms of the server's one thread for every autosave (a third of all
 * its work in a profile of ordinary use), more with more notes, and 2,000 notes
 * used 2,000 of the computer's file watches. It also watched `.git`, so every
 * sync set it off.
 *
 * The kernel already says which name changed in a folder that is watched, so
 * here each folder gets one watch and an event costs nothing but its callback.
 * Hidden and skipped folders aren't watched at all. Windows and macOS have real
 * recursive watching and keep using it.
 */
export class TreeWatcher {
  private readonly dirs = new Map<string, fs.FSWatcher>();
  private closed = false;
  private readonly root: string;
  private readonly onEvent: (rel: string | null) => void;
  private readonly onError: (err: unknown) => void;

  /** `onEvent`: a path inside the tree changed (null: something did, look at everything). Throws if the root can't be watched. */
  constructor(root: string, onEvent: (rel: string | null) => void, onError: (err: unknown) => void) {
    this.root = root;
    this.onEvent = onEvent;
    this.onError = onError;
    this.watchDir("", true);
  }

  /** How many folders are watched (one file watch each). */
  get size(): number {
    return this.dirs.size;
  }

  close(): void {
    this.closed = true;
    for (const w of this.dirs.values()) w.close();
    this.dirs.clear();
  }

  /** Watch `rel` (a folder; "" is the root) and every folder under it that isn't skipped. */
  private watchDir(rel: string, first = false): void {
    if (this.closed || this.dirs.has(rel)) return;
    const abs = rel ? path.join(this.root, ...rel.split("/")) : this.root;
    let watcher: fs.FSWatcher;
    let entries: fs.Dirent[];
    try {
      watcher = fs.watch(abs, (event, name) => this.changed(rel, event, name ? name.toString() : null));
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch (err) {
      if (first) throw err;
      // Gone again already: nothing to watch. Out of watches (ENOSPC): the owner should know.
      if ((err as NodeJS.ErrnoException).code === "ENOSPC") this.onError(err);
      return;
    }
    // A watched folder that is deleted or moved away is closed from its parent's event; its own errors say nothing new.
    watcher.on("error", () => this.unwatch(rel));
    this.dirs.set(rel, watcher);
    for (const e of entries) {
      if (!e.isDirectory()) continue; // a link to a folder isn't followed
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (!skipped(child)) this.watchDir(child);
    }
  }

  /** Stop watching `rel` and everything under it (deleted, or moved: its old watches would report under the old name). */
  private unwatch(rel: string): void {
    for (const [dir, w] of this.dirs) {
      if (dir !== rel && !dir.startsWith(`${rel}/`)) continue;
      w.close();
      this.dirs.delete(dir);
    }
  }

  private changed(dir: string, event: string, name: string | null): void {
    if (this.closed) return;
    if (!name) return this.onEvent(null);
    const rel = dir ? `${dir}/${name}` : name;
    // Every name is passed on: the listener knows which dot files the app shows (.editorconfig, .gitignore).
    this.onEvent(rel);
    // "rename": a name appeared or went. If it is (or was) a folder, the set of watches changes.
    // A hidden or skipped folder is never watched.
    if (event !== "rename" || skipped(rel)) return;
    if (this.dirs.has(rel)) this.unwatch(rel);
    fs.stat(path.join(this.root, ...rel.split("/")), (err, st) => {
      if (err || !st.isDirectory() || this.closed) return;
      this.watchDir(rel);
      this.onEvent(null); // files put in it before the watch was set
    });
  }
}

export class NoteWatcher extends EventEmitter<WatcherEvents> {
  private fsWatcher: { close(): void } | null = null;
  private pending = new Set<string>();
  private fullRescan = false;
  private timer: NodeJS.Timeout | null = null;
  private interval: NodeJS.Timeout | null = null;
  private stopped = false;
  private running: Promise<void> = Promise.resolve();
  private readonly store: NoteStore;
  private readonly debounceMs: number;
  private readonly rescanMs: number;
  /** Linux only: use Node's own recursive watching after all (for comparing the two; see TreeWatcher). */
  private readonly nodeRecursive: boolean;

  constructor(store: NoteStore, opts: { debounceMs?: number; rescanMs?: number; nodeRecursive?: boolean } = {}) {
    super();
    this.store = store;
    this.debounceMs = opts.debounceMs ?? 150;
    this.rescanMs = opts.rescanMs ?? 60_000;
    this.nodeRecursive = opts.nodeRecursive ?? process.env.NOTES_WATCH === "node";
    // The store reports differences found by any scan, including ours.
    store.on("changed", (p) => this.emit("changed", p));
    store.on("deleted", (p) => this.emit("deleted", p));
  }

  /** Start watching. Not after stop(): a folder may be let go while its first scan, which this follows, still runs. */
  start(): void {
    if (this.stopped) return;
    const seen = (rel: string | null) => {
      if (!rel) {
        this.fullRescan = true;
      } else {
        if (isHiddenPath(rel) || rel.split("/").some((s) => SKIP_DIRS.has(s))) return; // .git, temp files, node_modules (not .gitignore)
        if (isTextFile(rel)) this.pending.add(rel);
        else this.fullRescan = true; // a folder was added, removed or renamed
      }
      this.schedule();
    };
    const failed = (err: unknown) => {
      logWatchProblem(this.store.root, err);
      this.store.watched = false; // fall back to rescanning on list()
      this.fullRescan = true;
      this.schedule();
    };
    try {
      if (process.platform === "linux" && !this.nodeRecursive) {
        this.fsWatcher = new TreeWatcher(this.store.root, seen, failed);
      } else {
        const w = fs.watch(this.store.root, { recursive: true }, (_event, filename) => seen(filename ? filename.toString().split(path.sep).join("/") : null));
        w.on("error", failed);
        this.fsWatcher = w;
      }
      // Live watching works: listing can trust what the store already knows.
      this.store.watched = true;
    } catch (err) {
      // Recursive watching unsupported here (or no watches left): rely on the periodic rescan.
      logWatchProblem(this.store.root, err);
    }
    if (this.rescanMs > 0) {
      this.interval = setInterval(() => this.poke(), this.rescanMs);
      this.interval.unref();
    }
  }

  /** Force a check, e.g. after a merge changed files. */
  poke(paths?: string[]): void {
    if (paths) for (const p of paths) this.pending.add(p);
    else this.fullRescan = true;
    this.schedule();
  }

  /** Resolves once all queued checks have run (used by tests). */
  async idle(): Promise<void> {
    while (this.timer || this.pending.size || this.fullRescan) {
      await new Promise((r) => setTimeout(r, this.debounceMs + 20));
    }
    await this.running;
  }

  /** Linux: how many folders are watched (one file watch each); null where the system watches the whole tree. */
  get watches(): number | null {
    return this.fsWatcher instanceof TreeWatcher ? this.fsWatcher.size : null;
  }

  stop(): void {
    this.stopped = true;
    this.store.watched = false;
    this.fsWatcher?.close();
    if (this.timer) clearTimeout(this.timer);
    if (this.interval) clearInterval(this.interval);
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.running = this.running.then(() => this.flush());
    }, this.debounceMs);
  }

  private async flush(): Promise<void> {
    const full = this.fullRescan;
    const paths = [...this.pending];
    this.fullRescan = false;
    this.pending.clear();
    try {
      await this.store.scan(full ? undefined : paths);
    } catch {
      // Transient (file mid-rename etc.). The next event or rescan will catch up.
    }
  }
}

/** Worth knowing when looking into "Notes didn't notice my edit": it falls back to rescanning. */
function logWatchProblem(root: string, err: unknown): void {
  const code = (err as NodeJS.ErrnoException)?.code;
  const hint =
    code === "ENOSPC"
      ? " The system has run out of file watches (other programs, often editors, use them). Raise the limit:" +
        " echo fs.inotify.max_user_watches=524288 | sudo tee /etc/sysctl.d/60-notes-inotify.conf && sudo sysctl --system"
      : "";
  log("server", `can't watch ${root} for changes (${code ?? (err as Error)?.message ?? err}); rescanning every minute instead.${hint}`);
}
