// Everything that depends on a configured notes repo: git, note store,
// search index, watcher, sync. The HTTP server outlives it, so settings
// changes (another folder, another remote) can stop one runtime and start a
// new one without restarting the process.

import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ChangeEntry, CommitEntry, HistoryEntry, ServerEvent, SyncStatusDto } from "../shared/types.ts";
import { dataDir, type Config } from "./config.ts";
import { Git, Queue } from "./git.ts";
import { NoteStore } from "./notes.ts";
import { inMode, modeFolderOf, type Mode } from "../shared/modes.ts";
import { ORDER_FILE } from "../shared/order.ts";
import { isPodcastSyncPath, PODCAST_SYNC_DIR, syncFileName } from "../shared/podcastsync.ts";
import { isMusicSyncPath, MUSIC_SYNC_DIR } from "../shared/musicgenres.ts";
import type { PodcastRepo } from "./podcasts.ts";
import { timings } from "./diagnostics.ts";
import { isHiddenPath, isNotePath, isTextFile } from "../shared/files.ts";
import { SearchIndex } from "./search.ts";
import { isEarlierVersion, SyncEngine, SyncScheduler } from "./sync.ts";
import { NoteWatcher } from "./watcher.ts";

export const DEFAULT_GITIGNORE = `# Written by notes-app. Edit freely.
.DS_Store
Thumbs.db
desktop.ini
*.tmp
*.swp
`;

/** Same line endings on every machine (Windows git otherwise converts them). */
export const DEFAULT_GITATTRIBUTES = `# Written by notes-app: keep line endings identical on every machine.
*.md text eol=lf
*.markdown text eol=lf
*.txt text eol=lf
`;

/** Add .gitignore/.gitattributes to a repo we just created or cloned, if missing. */
export function writeRepoDefaults(dir: string): void {
  for (const [name, text] of [
    [".gitignore", DEFAULT_GITIGNORE],
    [".gitattributes", DEFAULT_GITATTRIBUTES],
  ]) {
    const p = path.join(dir, name);
    if (!fs.existsSync(p)) fs.writeFileSync(p, text);
  }
}

export interface RuntimeEvents {
  event: [ServerEvent];
  /** A sync brought the podcast player's files from another computer. */
  podcasts: [];
  /** A sync brought the music player's genres from another computer. */
  music: [];
}

// Separators in git's -z / --format output (written as char codes to keep this file plain ASCII text).
/** How long after an API save its search-index update waits (coalesces autosaves). */
const INDEX_DELAY_MS = 1500;

const NUL = String.fromCharCode(0);
const LF = String.fromCharCode(10);
const TAB = String.fromCharCode(9);
const RS = String.fromCharCode(0x1e);
const US = String.fromCharCode(0x1f);

export class NotesRuntime extends EventEmitter<RuntimeEvents> {
  readonly cfg: Config;
  readonly repoRoot: string;
  readonly notesRoot: string;
  readonly git: Git;
  readonly store: NoteStore;
  readonly search: SearchIndex;
  private readonly indexFile: string;
  readonly engine: SyncEngine;
  readonly scheduler: SyncScheduler;
  readonly watcher: NoteWatcher;

  private constructor(cfg: Config, repoRoot: string) {
    super();
    this.cfg = cfg;
    this.repoRoot = repoRoot;
    this.notesRoot = path.resolve(cfg.repoPath, cfg.notesDir);
    this.git = new Git(repoRoot);
    const worktreeLock = new Queue();
    const cacheKey = createHash("sha256").update(this.notesRoot).digest("hex").slice(0, 16);
    this.store = new NoteStore({ root: this.notesRoot, worktreeLock, machineName: cfg.machineName, cacheFile: path.join(dataDir(), "index", `${cacheKey}.notes.json`) });
    const indexFile = (this.indexFile = path.join(dataDir(), "index", `${cacheKey}.sqlite`));
    this.search = new SearchIndex(indexFile);
    const notesPrefix = path.relative(repoRoot, this.notesRoot).split(path.sep).join("/");
    this.engine = new SyncEngine({ git: this.git, remote: cfg.remote, branch: cfg.branch, machineName: cfg.machineName, worktreeLock, notesPrefix });
    this.scheduler = new SyncScheduler(this.engine, { idleMs: cfg.syncIdleSeconds * 1000, intervalMs: cfg.syncIntervalSeconds * 1000 });
    this.watcher = new NoteWatcher(this.store);
  }

  /** Validate the folder, open the index, start watching and syncing. */
  static async start(cfg: Config): Promise<NotesRuntime> {
    const repoRoot = await ensureRepo(cfg);
    const rt = new NotesRuntime(cfg, repoRoot);
    fs.mkdirSync(rt.notesRoot, { recursive: true });
    const moved = await rt.moveIntoModes();
    await rt.store.scan();
    const indexed = rt.search.indexed();
    rt.search.batch(() => {
      for (const [p, k] of rt.store.known) if (indexed.get(p) !== k.hash) rt.reindex(p);
      for (const p of indexed.keys()) if (!rt.store.known.has(p)) rt.search.remove(p);
    });
    rt.wire();
    rt.watcher.start();
    if (cfg.sync) {
      rt.scheduler.start();
      if (moved.length) rt.scheduler.noteSaved(); // commit the moves soon
    }
    return rt;
  }

  /**
   * Move notes outside Home/ and Work/ into Home/. The first time (when there
   * are any), pull first so edits other machines made at the old paths are
   * moved too rather than arriving later beside a stale copy. That pull waits
   * at most 15 s, so an offline start isn't held up for long.
   */
  private async moveIntoModes(): Promise<[string, string][]> {
    const outside = (await this.store.walk()).some((p) => !modeFolderOf(p));
    if (!outside) return [];
    if (this.cfg.sync) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        this.engine.request().catch(() => undefined),
        new Promise((r) => (timer = setTimeout(r, 15_000))),
      ]);
      clearTimeout(timer);
    }
    const prefix = path.relative(this.repoRoot, this.notesRoot).split(path.sep).join("/");
    return this.store.moveIntoModes((rel, homeAbs) => isEarlierVersion(this.git, prefix ? `${prefix}/${rel}` : rel, homeAbs));
  }

  private emitEvent(ev: ServerEvent): void {
    this.emit("event", ev);
  }

  private wire(): void {
    const notesPrefix = path.relative(this.repoRoot, this.notesRoot).split(path.sep).join("/");
    this.watcher.on("changed", (paths) => {
      // A pull can change hundreds of notes: one transaction for them all, not one each.
      this.search.batch(() => {
        for (const p of paths) this.reindex(p);
      });
      for (const p of paths) {
        const k = this.store.known.get(p);
        if (k) this.emitEvent({ type: "note-changed", path: p, hash: k.hash });
      }
      // Edited or new files (pulled by a sync, or changed by another program): their entries only.
      const ks = paths.map((p) => this.store.known.get(p));
      this.emitEvent(ks.every((k) => k) ? { type: "notes-changed", changed: ks.map((k) => ({ ...k!.meta, size: k!.size })) } : { type: "notes-changed" });
      this.emitEvent({ type: "status", status: this.status() });
    });
    this.watcher.on("deleted", (paths) => {
      for (const p of paths) {
        this.search.remove(p);
        this.emitEvent({ type: "note-deleted", path: p });
      }
      this.emitEvent({ type: "notes-changed" });
      this.emitEvent({ type: "status", status: this.status() });
    });
    let syncStarted = 0;
    this.engine.on("status", (st: { state: string; lastAttemptMs: number | null }) => {
      if (st.state === "syncing") syncStarted = st.lastAttemptMs ?? Date.now();
      else if (syncStarted) {
        timings.record("sync (whole run)", Date.now() - syncStarted);
        syncStarted = 0;
      }
      this.emitEvent({ type: "status", status: this.status() });
    });
    this.engine.on("merged", (repoPaths: string[]) => {
      const prefix = notesPrefix ? notesPrefix + "/" : "";
      if (repoPaths.some((p) => p.endsWith("/" + ORDER_FILE) || p === ORDER_FILE)) this.emitEvent({ type: "order-changed" });
      if (repoPaths.some((p) => p.startsWith(prefix) && isPodcastSyncPath(p))) this.emit("podcasts");
      if (repoPaths.some((p) => p.startsWith(prefix) && isMusicSyncPath(p))) this.emit("music");
      this.watcher.poke(repoPaths.filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length)));
    });
  }

  /** The podcast player's files in this notes folder (server/podcasts.ts setRepo). */
  podcastRepo(): PodcastRepo {
    return this.syncedRepo(PODCAST_SYNC_DIR);
  }

  /** The music player's genres in this notes folder (server/musicgenres.ts setRepo). */
  musicRepo(): PodcastRepo {
    return this.syncedRepo(MUSIC_SYNC_DIR);
  }

  /** An add-on's folder of files, one per computer: this computer's to write, everyone's to read. */
  private syncedRepo(dir: string): PodcastRepo {
    const name = syncFileName(this.cfg.machineName);
    return {
      name,
      synced: this.cfg.sync,
      readAll: () => this.store.readSyncedFiles(dir),
      write: async (text) => {
        await this.store.writeSyncedFile(dir, name, text);
        if (this.cfg.sync) this.scheduler.noteSaved();
      },
    };
  }

  /** Numbers for Settings → Diagnostics. */
  diagnostics(): Record<string, number | string> {
    const all = [...this.store.known.values()];
    let indexBytes = 0;
    try {
      indexBytes = fs.statSync(this.indexFile).size;
    } catch {
      /* not written yet */
    }
    return {
      notes: all.filter((k) => isNotePath(k.meta.path)).length,
      files: all.length,
      indexBytes,
      syncState: this.status().state,
    };
  }

  reindex(p: string): void {
    if (!isNotePath(p)) return; // search covers notes only
    const k = this.store.known.get(p);
    if (!k) return this.search.remove(p);
    try {
      this.search.upsert(p, k.hash, fs.readFileSync(this.store.resolve(p), "utf8"));
    } catch {
      /* deleted in the meantime: the watcher will report it */
    }
  }

  /**
   * Notes saved through the API, waiting to be re-indexed. Indexing a long note
   * takes tens of milliseconds, so it happens just after the save has answered,
   * once per burst of autosaves. Search and backlinks flush the queue first, so
   * their results are never stale.
   */
  private readonly indexQueue = new Set<string>();
  private indexTimer: ReturnType<typeof setTimeout> | null = null;

  flushIndex(): void {
    if (this.indexTimer) clearTimeout(this.indexTimer);
    this.indexTimer = null;
    const paths = [...this.indexQueue];
    this.indexQueue.clear();
    if (paths.length === 1) return this.reindex(paths[0]!);
    this.search.batch(() => {
      for (const p of paths) this.reindex(p);
    });
  }

  /** After a write through the API. */
  saved(paths: string[]): void {
    for (const p of paths) this.indexQueue.add(p);
    if (!this.indexTimer) {
      this.indexTimer = setTimeout(() => this.flushIndex(), INDEX_DELAY_MS);
      this.indexTimer.unref?.();
    }
    if (this.cfg.sync) this.scheduler.noteSaved();
    this.emitEvent({ type: "status", status: this.status() });
  }

  status(): SyncStatusDto {
    const s = this.engine.status;
    const conflicts = [...this.store.known.values()].filter((k) => k.meta.conflict).map((k) => k.meta.path).sort();
    let state: SyncStatusDto["state"] = this.cfg.sync ? s.state : "disabled";
    if (state === "synced" && conflicts.length) state = "conflict";
    if (state === "conflict" && !conflicts.length) state = "synced";
    return {
      state,
      lastSyncMs: s.lastSyncMs,
      lastAttemptMs: s.lastAttemptMs,
      message: this.cfg.sync ? s.message : "Sync is turned off.",
      conflicts,
      ahead: s.ahead,
      skipped: s.skipped,
    };
  }

  private repoRel(notePath: string): string {
    this.store.resolve(notePath); // validates
    const prefix = path.relative(this.repoRoot, this.notesRoot).split(path.sep).join("/");
    return prefix ? `${prefix}/${notePath}` : notePath;
  }

  /** Versions of a note recorded by sync commits, newest first (follows moves to/from the Trash). */
  async history(notePath: string, limit = 100): Promise<HistoryEntry[]> {
    const file = this.repoRel(notePath);
    const r = await this.git.run(
      ["log", "--follow", `-n${limit}`, "-z", "--name-only", "--format=%x1e%H%x1f%at%x1f%s", "--", file],
      { allowFail: true },
    );
    if (r.code !== 0) return []; // no commits yet
    const out: HistoryEntry[] = [];
    for (const rec of r.stdout.split(RS).filter((x) => x.trim())) {
      // "-z" ends the header with NUL (or newline, depending on git version); then the file name.
      const parts = rec.split(/[\0\n]/).map((x) => x.trim()).filter(Boolean);
      const [commit, at, message] = (parts[0] ?? "").split("\x1f");
      const name = parts[1] ?? file;
      const m = /^auto: \S+ (.+?)(?: \(kept .*\))?$/.exec(message);
      out.push({ commit, timeMs: Number(at) * 1000, machine: m ? m[1] : null, message, file: name });
    }
    return out;
  }

  /** A note's text at a given commit. */
  async version(commit: string, file: string): Promise<string> {
    if (!/^[0-9a-f]{7,64}$/.test(commit)) throw new Error("Bad commit id");
    if (!isTextFile(file) || file.split("/").some((s) => s === ".." || s === "") || file.includes("\0")) throw new Error("Bad path");
    const r = await this.git.run(["cat-file", "blob", `${commit}:${file}`], { binary: true, allowFail: true });
    if (r.code !== 0) throw new Error("That version isn't available.");
    return Buffer.from(r.stdout, "latin1").toString("utf8");
  }

  /** Notes-root-relative path → repo-relative path, and back (null if outside the notes root or hidden). */
  private get notesPrefix(): string {
    return path.relative(this.repoRoot, this.notesRoot).split(path.sep).join("/");
  }
  private fromRepo(repoPath: string): string | null {
    const prefix = this.notesPrefix ? this.notesPrefix + "/" : "";
    if (!repoPath.startsWith(prefix)) return null;
    const rel = repoPath.slice(prefix.length);
    // The notes folder's own .gitignore and .gitattributes (at its top, kept by the app) aren't listed.
    if (!rel || isHiddenPath(rel) || (rel.startsWith(".") && !rel.includes("/")) || !isTextFile(rel)) return null;
    return rel;
  }

  /**
   * Files changed since the last commit (IDE mode's Changes panel). With sync
   * on this is usually empty for long: auto-commits follow saves within seconds.
   */
  async changes(mode: Mode | null): Promise<ChangeEntry[]> {
    const r = await this.git.run(["-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--", this.notesPrefix || "."], { allowFail: true });
    if (r.code !== 0) return [];
    const out: ChangeEntry[] = [];
    for (const entry of r.stdout.split(NUL)) {
      if (entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const rel = this.fromRepo(entry.slice(3));
      if (!rel || (mode && !inMode(rel, mode))) continue;
      const status = xy === "??" ? "A" : (xy.trim()[0] as ChangeEntry["status"]);
      out.push({ path: rel, status: status === "A" || status === "D" ? status : "M" });
    }
    return out.sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  /** Recent commits touching the notes folder, with the files each changed. */
  async commits(mode: Mode | null, limit = 50): Promise<CommitEntry[]> {
    const r = await this.git.run(
      ["-c", "core.quotepath=false", "log", `-n${Math.max(1, Math.min(500, limit))}`, "--no-renames", "--name-status", "--format=%x1e%H%x1f%P%x1f%at%x1f%s", "--", this.notesPrefix || "."],
      { allowFail: true },
    );
    if (r.code !== 0) return []; // no commits yet
    const out: CommitEntry[] = [];
    for (const rec of r.stdout.split(RS)) {
      const lines = rec.split(LF).filter((l) => l.trim());
      if (!lines.length) continue;
      const [commit, parents, at, message] = lines[0].split(US);
      const files: ChangeEntry[] = [];
      for (const line of lines.slice(1)) {
        const tab = line.indexOf(TAB);
        if (tab < 0) continue;
        const rel = this.fromRepo(line.slice(tab + 1));
        if (!rel || (mode && !inMode(rel, mode))) continue;
        const st = line[0];
        files.push({ path: rel, status: st === "A" || st === "D" ? st : "M" });
      }
      if (!files.length) continue;
      const m = /^auto: \S+ (.+?)(?: \(kept .*\))?$/.exec(message ?? "");
      out.push({ commit, parent: parents?.split(" ")[0] || null, timeMs: Number(at) * 1000, machine: m ? m[1] : null, message: message ?? "", files });
    }
    return out;
  }

  /** A file's text at a commit, by notes-root-relative path; null if it didn't exist there. */
  async fileAt(commit: string, rel: string): Promise<string | null> {
    if (!/^([0-9a-f]{7,64}|HEAD)$/.test(commit)) throw new Error("Bad commit id");
    this.store.resolve(rel); // validates the path
    const file = this.notesPrefix ? `${this.notesPrefix}/${rel}` : rel;
    const r = await this.git.run(["cat-file", "blob", `${commit}:${file}`], { binary: true, allowFail: true });
    if (r.code !== 0) return null;
    return Buffer.from(r.stdout, "latin1").toString("utf8");
  }

  async syncNow(): Promise<SyncStatusDto> {
    if (this.cfg.sync) await this.scheduler.now();
    return this.status();
  }

  focus(): void {
    if (this.cfg.sync) this.scheduler.focus();
  }

  /** Stop watching and syncing; one last bounded sync first if enabled. */
  async stop(finalSyncMs = 10_000): Promise<void> {
    this.watcher.stop();
    if (this.cfg.sync) await this.scheduler.shutdown(finalSyncMs);
    this.flushIndex();
    this.search.close();
    await this.store.saveCache(); // edits since the start: unread next time too
    this.removeAllListeners();
  }
}

/** Make sure repoPath is inside a git work tree; create one if the folder is new. Returns the repo root. */
export async function ensureRepo(cfg: Config): Promise<string> {
  fs.mkdirSync(cfg.repoPath, { recursive: true });
  const probe = new Git(cfg.repoPath);
  const top = await probe.run(["rev-parse", "--show-toplevel"], { allowFail: true });
  if (top.code === 0) return path.resolve(top.stdout.trim());
  await probe.run(["init", "-q", "-b", cfg.branch]);
  writeRepoDefaults(cfg.repoPath);
  return path.resolve(cfg.repoPath);
}
