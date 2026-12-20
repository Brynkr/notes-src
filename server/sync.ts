// Sync engine: commit local changes, fetch, merge (never rebase), resolve
// conflicts by keeping both versions, push. See HANDOVER.md section 10.
//
// Locking: `worktreeLock` is shared with the note writer (notes.ts). It is held
// only while git changes the working tree (commit, merge, conflict resolution),
// never during fetch or push, so saving a note never waits on the network.
// Lock order is always worktreeLock -> git queue.

import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { Git, GitError, Queue, splitZ, type GitErrorKind, type GitResult, type RunOptions } from "./git.ts";

export type SyncState = "synced" | "syncing" | "offline" | "conflict" | "error" | "local";

export interface SkippedFile {
  path: string;
  size: number;
  /** "ignored": a note (or notes folder) matched by a git ignore rule. Absent: too big. */
  reason?: "ignored";
}

export interface SyncStatus {
  state: SyncState;
  /** Time of the last fully successful sync (ms since epoch). */
  lastSyncMs: number | null;
  lastAttemptMs: number | null;
  /** Human-readable detail for offline/error states. */
  message: string | null;
  /** Repo-relative paths of conflict copies currently in the tree. */
  conflicts: string[];
  /** Local commits not yet on the remote. */
  ahead: number;
  /** Files left out of commits: over MAX_SYNC_BYTES, or notes git is told to ignore. */
  skipped: SkippedFile[];
}

/** Files bigger than this are never committed: they'd bloat the repo forever. */
export const MAX_SYNC_BYTES = 5 * 1024 * 1024;

export interface SyncHooks {
  /** Called before each push attempt. Tests use it to move the remote. */
  beforePush?: (attempt: number) => Promise<void> | void;
  /** Called for each conflicted path during resolution. Tests use it to inject failures. */
  duringResolve?: (path: string) => Promise<void> | void;
}

export interface SyncOptions {
  git: Git;
  remote: string;
  branch: string;
  machineName: string;
  worktreeLock: Queue;
  networkTimeoutMs?: number;
  maxPushAttempts?: number;
  hooks?: SyncHooks;
  /** Clock, injectable for tests. */
  now?: () => Date;
  /** Where the notes folder is in the repo ("" = its root): the add-on files (`.podcasts/`, `.music/`) are merged only there. */
  notesPrefix?: string;
}

type G = (args: string[], options?: RunOptions) => Promise<GitResult>;

export { isConflictCopy } from "../shared/conflicts.ts";
import { isConflictCopy } from "../shared/conflicts.ts";
import { formatOrder, mergeOrder, ORDER_FILE, parseOrder } from "../shared/order.ts";
import { formatSynced, isPodcastSyncPath, mergeSynced, parseSynced, PODCAST_SYNC_DIR } from "../shared/podcastsync.ts";
import { formatGenres, isMusicSyncPath, mergeGenres, MUSIC_SYNC_DIR, parseGenres } from "../shared/musicgenres.ts";

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function localDate(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function sanitizeHost(h: string): string {
  return h.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 40) || "remote";
}

export class SyncEngine extends EventEmitter {
  readonly opts: Required<Omit<SyncOptions, "hooks">> & { hooks: SyncHooks };
  status: SyncStatus = { state: "syncing", lastSyncMs: null, lastAttemptMs: null, message: null, conflicts: [], ahead: 0, skipped: [] };
  /** Kind of the last failure (null after a success), so the scheduler can tell throttling from a dropped connection. */
  lastErrorKind: GitErrorKind | null = null;
  /**
   * While the remote is throttling us, automatic syncs wait until this time
   * (set by SyncScheduler). Checked when a queued sync is about to run, so one
   * queued before the 429 came back doesn't hit the remote straight after it.
   */
  holdUntil = 0;

  private chain: Promise<unknown> = Promise.resolve();
  private queued: Promise<SyncStatus> | null = null;
  /** True if anyone waiting on `queued` asked for it directly (not an automatic sync). */
  private queuedForced = false;
  /** The notes git ignores, as found by this sync's first commit (null: not looked for yet in this sync). */
  private ignored: SkippedFile[] | null = null;

  constructor(opts: SyncOptions) {
    super();
    this.opts = {
      networkTimeoutMs: 60_000,
      maxPushAttempts: 3,
      now: () => new Date(),
      hooks: {},
      ...opts,
    } as SyncEngine["opts"];
  }

  /**
   * Ask for a sync. Requests made while a sync is running cause exactly one
   * more run after it; requests made while one is already waiting join it.
   * `auto` requests (save, timer, focus) are dropped if, when their turn
   * comes, the remote is throttling us (`holdUntil`) and nobody else joined.
   */
  request(opts: { auto?: boolean } = {}): Promise<SyncStatus> {
    if (this.queued) {
      if (!opts.auto) this.queuedForced = true;
      return this.queued;
    }
    this.queuedForced = !opts.auto;
    const p = this.chain.then(() => {
      this.queued = null;
      const forced = this.queuedForced;
      if (!forced && Date.now() < this.holdUntil) return this.status;
      return this.syncOnce();
    });
    this.queued = p;
    this.chain = p.catch(() => undefined);
    return p;
  }

  private setStatus(patch: Partial<SyncStatus>): void {
    this.status = { ...this.status, ...patch };
    this.emit("status", this.status);
  }

  /** One full sync. Never throws: failures are reported through status. */
  private async syncOnce(): Promise<SyncStatus> {
    const { git, remote } = this.opts;
    const started = Date.now();
    this.setStatus({ state: "syncing", lastAttemptMs: started });
    this.ignored = null;
    try {
      await this.preflight();
      const hasRemote = (await git.run(["remote", "get-url", remote], { allowFail: true })).code === 0;

      await this.commitPhase();
      if (!hasRemote) {
        const conflicts = await this.listConflicts();
        this.setStatus({
          state: "local",
          message: `No remote named "${remote}". Notes are committed locally but not synced.`,
          conflicts,
          ahead: 0,
        });
        return this.status;
      }

      await this.fetch();
      await this.mergePhase();
      await this.pushPhase();

      const conflicts = await this.listConflicts();
      this.lastErrorKind = null;
      this.setStatus({
        state: conflicts.length ? "conflict" : "synced",
        lastSyncMs: Date.now(),
        message: null,
        conflicts,
        ahead: 0,
      });
    } catch (err) {
      const conflicts = await this.listConflicts().catch(() => this.status.conflicts);
      const ahead = await this.countAhead().catch(() => this.status.ahead);
      this.lastErrorKind = err instanceof GitError ? err.kind : "other";
      if (err instanceof GitError && err.kind === "rate-limited") {
        this.setStatus({ state: "offline", message: `The remote is limiting requests from this machine; notes are saved here and will sync when it allows. git said: ${err.message}`, conflicts, ahead });
      } else if (err instanceof GitError && err.kind === "network") {
        this.setStatus({ state: "offline", message: err.message, conflicts, ahead });
      } else if (err instanceof GitError && err.kind === "auth") {
        this.setStatus({ state: "error", message: `Authentication failed. git said: ${err.message}`, conflicts, ahead });
      } else if (err instanceof GitError && err.kind === "missing-git") {
        this.setStatus({ state: "error", message: err.message, conflicts, ahead });
      } else {
        this.setStatus({ state: "error", message: (err as Error).message, conflicts, ahead });
      }
    }
    return this.status;
  }

  /** Refuse to touch a repo that a human is in the middle of working on. */
  private async preflight(): Promise<void> {
    const { git, branch } = this.opts;
    const gitDir = (await git.run(["rev-parse", "--absolute-git-dir"])).stdout.trim();
    for (const marker of ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD"]) {
      if (await exists(path.join(gitDir, marker))) {
        throw new Error(`The notes repo has an unfinished ${marker === "MERGE_HEAD" ? "merge" : "rebase or cherry-pick"}. Finish or abort it with git, then sync again.`);
      }
    }
    const head = (await git.run(["symbolic-ref", "-q", "--short", "HEAD"], { allowFail: true })).stdout.trim();
    if (head !== branch) {
      throw new Error(head ? `The notes repo is on branch "${head}" but sync is set to "${branch}".` : "The notes repo has a detached HEAD.");
    }
  }

  private async commitPhase(): Promise<void> {
    await this.opts.worktreeLock.run(() => this.opts.git.exclusive((g) => this.commitLocal(g)));
  }

  /** Commit whatever changed. A failure says that it was git that refused, and why. */
  private async commitLocal(g: G): Promise<boolean> {
    // Once per sync: the merge phase commits again (a note may have been saved during the fetch), and
    // walking the folder for ignored notes a second time only held the worktree lock longer.
    const ignored = (this.ignored ??= await this.ignoredNotes(g));
    try {
      const st = await g(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
      if (!st.stdout) {
        this.setSkipped(ignored);
        return false;
      }
      await g(["add", "-A"]);
      this.setSkipped([...ignored, ...(await this.unstageBigFiles(g))]);
      const staged = await g(["diff", "--cached", "--quiet"], { allowFail: true });
      if (staged.code === 0) return false;
      const stamp = this.opts.now().toISOString();
      await g(["commit", "-q", "-m", `auto: ${stamp} ${this.opts.machineName}`]);
      return true;
    } catch (err) {
      throw new Error(`git refused to commit: ${(err as Error).message}`);
    }
  }

  private setSkipped(skipped: SkippedFile[]): void {
    if (skipped.length || this.status.skipped.length) this.setStatus({ skipped });
  }

  /**
   * Notes that an ignore rule keeps out of git: they'd otherwise look synced.
   * A wholly ignored folder is reported once, if it's inside Home/ or Work/.
   */
  private async ignoredNotes(g: G): Promise<SkippedFile[]> {
    const r = await g(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], { allowFail: true });
    if (r.code !== 0) return [];
    return splitZ(r.stdout)
      .filter((p) => !p.split("/").some((s) => s.startsWith(".") || s === "node_modules"))
      .filter((p) => (p.endsWith("/") ? /(^|\/)(home|work)\//i.test(p) : /\.(md|markdown)$/i.test(p)))
      .map((path) => ({ path, size: 0, reason: "ignored" as const }));
  }

  /** Leave files over MAX_SYNC_BYTES out of the commit (unstaged, untouched on disk). */
  private async unstageBigFiles(g: G): Promise<SkippedFile[]> {
    const staged = splitZ((await g(["diff", "--cached", "--name-only", "-z", "--no-renames", "--diff-filter=AM"])).stdout);
    const skipped: SkippedFile[] = [];
    for (const p of staged) {
      const st = await fs.stat(path.join(this.opts.git.cwd, p)).catch(() => null);
      if (st && st.size > MAX_SYNC_BYTES) skipped.push({ path: p, size: st.size });
    }
    if (skipped.length) {
      const hasHead = Boolean(await revParse(g, "HEAD"));
      const paths = skipped.map((s) => s.path);
      await g(hasHead ? ["reset", "-q", "--", ...paths] : ["rm", "-q", "--cached", "--", ...paths]);
    }
    return skipped;
  }

  private async fetch(): Promise<void> {
    await this.opts.git.run(["fetch", "--quiet", "--prune", this.opts.remote], { timeoutMs: this.opts.networkTimeoutMs });
  }

  private get remoteRef(): string {
    return `refs/remotes/${this.opts.remote}/${this.opts.branch}`;
  }

  private async mergePhase(): Promise<void> {
    await this.opts.worktreeLock.run(() =>
      this.opts.git.exclusive(async (g) => {
        // A note may have been saved while we were fetching.
        await this.commitLocal(g);
        if (!(await refExists(g, this.remoteRef))) return;
        const headBefore = await revParse(g, "HEAD");
        if (headBefore) {
          const behind = await count(g, `HEAD..${this.remoteRef}`);
          if (behind === 0) return;
        }
        // No rename detection: filenames never change, except moving a note to
        // the Trash. With rename detection, an edit made elsewhere would follow
        // the note into the Trash; without it, "edit wins over delete" keeps
        // the edited note in place (and the old version stays in the Trash).
        const args = ["merge", "--no-edit", "--quiet", "-X", "no-renames"];
        if (headBefore) args.push("--allow-unrelated-histories");
        args.push(this.remoteRef);
        const theirs = await revParse(g, this.remoteRef);
        const res = await g(args, { allowFail: true });
        if (res.code !== 0) {
          const unmerged = await g(["ls-files", "-u", "-z"]);
          if (!unmerged.stdout) {
            await this.abortMerge(g);
            throw new GitError("other", args, `Merge failed: ${(res.stderr || res.stdout).trim()}`, res);
          }
          try {
            await this.resolveConflicts(g, unmerged.stdout);
            await g(["commit", "--no-edit", "-q"]);
          } catch (err) {
            await this.abortMerge(g);
            throw new Error(`Conflict resolution failed and the merge was aborted; nothing was lost. ${(err as Error).message}`);
          }
        }
        if (headBefore && theirs) await this.keepEditedNotes(g, headBefore, theirs);
        const headAfter = await revParse(g, "HEAD");
        if (headAfter && headAfter !== headBefore) {
          const diffArgs = headBefore ? ["diff", "--name-only", "-z", headBefore, headAfter] : ["ls-files", "-z"];
          const changed = splitZ((await g(diffArgs)).stdout);
          this.emit("merged", changed);
        }
      }),
    );
  }

  /**
   * "An edit wins over a delete", whatever git's rename detection did: any
   * file modified on either side since the merge base that is missing after
   * the merge (e.g. git followed a move-to-Trash and put the edit in the
   * Trash copy) is brought back with that side's content.
   */
  private async keepEditedNotes(g: G, ours: string, theirs: string): Promise<void> {
    const base = (await g(["merge-base", ours, theirs], { allowFail: true })).stdout.trim();
    if (!base) return;
    const present = new Set(splitZ((await g(["ls-files", "-z"])).stdout));
    const restore = new Map<string, string>();
    for (const side of [ours, theirs]) {
      const modified = splitZ((await g(["diff", "--name-only", "-z", "--no-renames", "--diff-filter=M", base, side])).stdout);
      for (const p of modified) if (!present.has(p) && !restore.has(p)) restore.set(p, side);
    }
    if (!restore.size) return;
    for (const [p, side] of restore) await g(["checkout", side, "--", p]);
    await g(["commit", "-q", "-m", `auto: ${this.opts.now().toISOString()} ${this.opts.machineName} (kept ${restore.size} note${restore.size === 1 ? "" : "s"} edited elsewhere)`]);
  }

  private async abortMerge(g: G): Promise<void> {
    const r = await g(["merge", "--abort"], { allowFail: true });
    if (r.code !== 0) {
      // No merge in progress (or abort itself failed): surface it, never force.
      const gitDir = (await g(["rev-parse", "--absolute-git-dir"])).stdout.trim();
      if (await exists(path.join(gitDir, "MERGE_HEAD"))) {
        throw new Error(`Could not abort the merge: ${r.stderr.trim()}`);
      }
    }
  }

  /**
   * Conflict policy (HANDOVER 10.3). For each unmerged path:
   * - both sides have it (both modified, both added): keep ours in place,
   *   save theirs as a conflict copy.
   * - only ours has it (they deleted): keep ours.
   * - only theirs has it (we deleted): keep theirs.
   * - neither (both deleted after a rename): remove it.
   */
  private async resolveConflicts(g: G, lsFilesU: string): Promise<void> {
    const stages = new Map<string, Set<number>>();
    for (const entry of splitZ(lsFilesU)) {
      const tab = entry.indexOf("\t");
      const meta = entry.slice(0, tab).split(" ");
      const p = entry.slice(tab + 1);
      const stage = Number(meta[2]);
      if (!stages.has(p)) stages.set(p, new Set());
      stages.get(p)!.add(stage);
    }
    const repoRoot = this.opts.git.cwd;
    const taken = new Set(splitZ((await g(["ls-files", "-z"])).stdout));
    // An add-on's folder of files at the notes folder's top (not a folder of that name elsewhere).
    const addOnDir = (dir: string) => (this.opts.notesPrefix ? `${this.opts.notesPrefix}/${dir}` : dir);
    for (const [p, s] of stages) {
      await this.opts.hooks.duringResolve?.(p);
      const ours = s.has(2);
      const theirs = s.has(3);
      if (ours && theirs && path.posix.basename(p) === ORDER_FILE) {
        // Sidebar order and pins: merge both machines' changes, no conflict copy.
        const show = async (stage: number) => (s.has(stage) ? (await g(["show", `:${stage}:${p}`], { allowFail: true })).stdout : "");
        const merged = mergeOrder(parseOrder(await show(1)), parseOrder(await show(2)), parseOrder(await show(3)));
        await fs.writeFile(path.join(repoRoot, p), formatOrder(merged));
        await g(["add", "--", p]);
      } else if (ours && theirs && isPodcastSyncPath(p) && path.posix.dirname(p) === addOnDir(PODCAST_SYNC_DIR)) {
        // The podcast player's file (two computers with one name): both sides' follows and positions, no conflict copy.
        const show = async (stage: number) => (await g(["show", `:${stage}:${p}`], { allowFail: true })).stdout;
        await fs.writeFile(path.join(repoRoot, p), formatSynced(mergeSynced(parseSynced(await show(2)), parseSynced(await show(3)))));
        await g(["add", "--", p]);
      } else if (ours && theirs && isMusicSyncPath(p) && path.posix.dirname(p) === addOnDir(MUSIC_SYNC_DIR)) {
        // The music player's genres (two computers with one name): the later setting of each artist, no conflict copy.
        const show = async (stage: number) => (await g(["show", `:${stage}:${p}`], { allowFail: true })).stdout;
        await fs.writeFile(path.join(repoRoot, p), formatGenres(mergeGenres(parseGenres(await show(2)), parseGenres(await show(3)))));
        await g(["add", "--", p]);
      } else if (ours && theirs) {
        const host = await this.theirHost(g, p);
        const copy = await conflictCopyName(repoRoot, p, localDate(this.opts.now()), host, taken);
        taken.add(copy);
        // Check out their version (with the repo's eol/filters applied), copy it aside, then restore ours.
        await g(["checkout", "--theirs", "--", p]);
        await fs.copyFile(path.join(repoRoot, p), path.join(repoRoot, copy));
        await g(["checkout", "--ours", "--", p]);
        await g(["add", "--", p, copy]);
      } else if (ours) {
        await g(["checkout", "--ours", "--", p]);
        await g(["add", "--", p]);
      } else if (theirs) {
        await g(["checkout", "--theirs", "--", p]);
        await g(["add", "--", p]);
      } else {
        await g(["rm", "-q", "--cached", "--ignore-unmatch", "--", p]);
      }
    }
    const left = await g(["ls-files", "-u", "-z"]);
    if (left.stdout) throw new Error("Some paths are still unmerged after resolution.");
  }

  /** The machine name from the other side's last auto-commit touching `p`, if any. */
  private async theirHost(g: G, p: string): Promise<string> {
    const r = await g(["log", "-1", "--format=%s", "MERGE_HEAD", "--", p], { allowFail: true });
    const m = /^auto: \S+ (.+)$/.exec(r.stdout.trim());
    return sanitizeHost(m ? m[1] : "remote");
  }

  private async pushPhase(): Promise<void> {
    const { git, remote, branch, maxPushAttempts } = this.opts;
    for (let attempt = 1; ; attempt++) {
      const remoteKnown = await git.exclusive((g) => refExists(g, this.remoteRef));
      const ahead = await this.countAhead();
      if (ahead === 0) return;
      await this.opts.hooks.beforePush?.(attempt);
      const args = ["push", "--quiet"];
      if (!remoteKnown) args.push("-u");
      args.push(remote, `HEAD:refs/heads/${branch}`);
      try {
        // A successful push also updates refs/remotes/<remote>/<branch>.
        await git.run(args, { timeoutMs: this.opts.networkTimeoutMs });
        return;
      } catch (err) {
        if (err instanceof GitError && err.kind === "rejected" && attempt < maxPushAttempts) {
          await this.fetch();
          await this.mergePhase();
          continue;
        }
        if (err instanceof GitError && err.kind === "rejected") {
          throw new GitError("other", args, `Push was rejected ${attempt} times because the remote kept moving. Will retry on the next sync.`, err.result);
        }
        throw err;
      }
    }
  }

  private async countAhead(): Promise<number> {
    return this.opts.git.exclusive(async (g) => {
      if (!(await revParse(g, "HEAD"))) return 0;
      if (!(await refExists(g, this.remoteRef))) return count(g, "HEAD");
      return count(g, `${this.remoteRef}..HEAD`);
    });
  }

  private async listConflicts(): Promise<string[]> {
    const r = await this.opts.git.run(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
    return [...new Set(splitZ(r.stdout))].filter(isConflictCopy).sort();
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function refExists(g: G, ref: string): Promise<boolean> {
  return (await g(["rev-parse", "--verify", "-q", ref], { allowFail: true })).code === 0;
}

async function revParse(g: G, ref: string): Promise<string | null> {
  const r = await g(["rev-parse", "--verify", "-q", ref], { allowFail: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

async function count(g: G, range: string): Promise<number> {
  return Number((await g(["rev-list", "--count", range])).stdout.trim());
}

/** `notes/foo.md` -> `notes/foo (conflict 2026-11-27 laptop).md`, unique. */
export async function conflictCopyName(repoRoot: string, p: string, date: string, host: string, taken: Set<string>): Promise<string> {
  const ext = path.posix.extname(p) || ".md";
  const stem = p.slice(0, p.length - path.posix.extname(p).length);
  for (let i = 1; ; i++) {
    const candidate = `${stem} (conflict ${date} ${host})${i > 1 ? ` ${i}` : ""}${ext}`;
    if (!taken.has(candidate) && !(await exists(path.join(repoRoot, candidate)))) return candidate;
  }
}

/**
 * True if the file at `abs` holds exactly a version that `repoRel` had at
 * some point in git history (so it's an older copy, not separate edits).
 * Used when moving notes into Home/ finds a different copy already there.
 */
export async function isEarlierVersion(git: Git, repoRel: string, abs: string): Promise<boolean> {
  const blob = await git.run(["hash-object", "--", abs], { allowFail: true });
  if (blob.code !== 0) return false;
  const id = blob.stdout.trim();
  const log = await git.run(["log", "--no-renames", "--raw", "--no-abbrev", "--format=", "--", repoRel], { allowFail: true });
  if (log.code !== 0) return false;
  // Lines look like ":100644 100644 <old blob> <new blob> M\tpath".
  return log.stdout.split("\n").some((line) => {
    const f = line.split(/\s+/);
    return line.startsWith(":") && (f[2] === id || f[3] === id);
  });
}

/**
 * When to sync (HANDOVER 10.1): after saves once idle, on a timer, on focus
 * (rate limited), on demand, and once at shutdown with a timeout.
 */
export class SyncScheduler {
  private idleTimer: NodeJS.Timeout | null = null;
  private interval: NodeJS.Timeout | null = null;
  private offlineTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private lastFocusSync = 0;
  /** Failed attempts in a row while offline or throttled; drives the backoff. */
  private failures = 0;
  readonly engine: SyncEngine;
  readonly idleMs: number;
  readonly intervalMs: number;
  readonly focusMinGapMs: number;
  /** While offline, first retry after this long, so saved work reaches GitHub soon after the connection is back. */
  readonly offlineRetryMs: number;
  /** Retries back off (doubling) up to this. */
  readonly maxRetryMs: number;
  /** When the remote says it is rate limiting, wait at least this long. */
  readonly rateLimitMs: number;

  constructor(engine: SyncEngine, opts: { idleMs?: number; intervalMs?: number; focusMinGapMs?: number; offlineRetryMs?: number; maxRetryMs?: number; rateLimitMs?: number } = {}) {
    this.engine = engine;
    this.idleMs = opts.idleMs ?? 8_000;
    this.intervalMs = opts.intervalMs ?? 3 * 60_000;
    this.focusMinGapMs = opts.focusMinGapMs ?? 30_000;
    this.offlineRetryMs = opts.offlineRetryMs ?? 30_000;
    this.maxRetryMs = opts.maxRetryMs ?? 10 * 60_000;
    this.rateLimitMs = opts.rateLimitMs ?? 5 * 60_000;
  }

  start(): void {
    this.engine.on("status", this.onStatus);
    void this.engine.request();
    if (this.intervalMs > 0) {
      this.interval = setInterval(() => this.auto(), this.intervalMs);
      this.interval.unref();
    }
  }

  /**
   * An automatic sync, skipped while the remote has asked us to slow down
   * (`engine.holdUntil`; "Sync now" isn't held). The engine checks the hold
   * again when the sync's turn comes, in case it was queued behind one that
   * got a 429.
   */
  private auto(): void {
    if (Date.now() < this.engine.holdUntil) return;
    void this.engine.request({ auto: true });
  }

  /** A note was saved: sync once the editor has been idle for a while. */
  noteSaved(): void {
    // Stopped (Settings swapped the notes folder, or the app is closing): a request that was
    // still on its way must not start a sync on the folder that was left.
    if (this.stopped) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.auto();
    }, this.idleMs);
    this.idleTimer.unref();
  }

  focus(): void {
    if (this.stopped) return;
    const now = Date.now();
    if (now - this.lastFocusSync < this.focusMinGapMs) return;
    this.lastFocusSync = now;
    this.auto();
  }

  /** "Sync now". Once stopped (the final sync has run, or Settings is swapping folders) it starts no other: the status as it is. */
  now(): Promise<SyncStatus> {
    if (this.stopped) return Promise.resolve(this.engine.status);
    return this.engine.request();
  }

  /** The delay before the next retry, after `failures` failed attempts in a row. */
  retryDelay(failures: number, rateLimited: boolean): number {
    const base = Math.min(this.offlineRetryMs * 2 ** Math.max(0, failures - 1), this.maxRetryMs);
    return rateLimited ? Math.max(base, this.rateLimitMs) : base;
  }

  /**
   * Offline or throttled: retry with backoff (30 s, 1, 2, 4, 8, then every
   * 10 min) until a sync gets through. Throttling also pauses automatic syncs.
   */
  private readonly onStatus = (s: SyncStatus): void => {
    if (this.stopped || s.state === "syncing") return;
    if (s.state !== "offline") {
      this.failures = 0;
      this.engine.holdUntil = 0;
      return;
    }
    this.failures++;
    const rateLimited = this.engine.lastErrorKind === "rate-limited";
    const delay = this.retryDelay(this.failures, rateLimited);
    this.engine.holdUntil = rateLimited ? Date.now() + delay : 0;
    if (this.offlineTimer) clearTimeout(this.offlineTimer);
    this.offlineTimer = setTimeout(() => {
      this.offlineTimer = null;
      void this.engine.request();
    }, delay);
    this.offlineTimer.unref();
  };

  /** Final sync at quit, bounded so the app never hangs on close. */
  async shutdown(timeoutMs = 10_000): Promise<void> {
    this.stopped = true;
    this.engine.off("status", this.onStatus);
    if (this.offlineTimer) clearTimeout(this.offlineTimer);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.interval) clearInterval(this.interval);
    await Promise.race([this.engine.request(), new Promise((r) => setTimeout(r, timeoutMs).unref())]);
  }
}
