// Thin wrapper over the system `git` binary.
//
// Every git command in the app goes through `Git.run`, which is serialised by a
// single queue, so two git processes never touch the same repo at once (no
// index.lock errors). Nothing else in the codebase may spawn git.

import { spawn, type ChildProcess, type ChildProcessByStdio } from "node:child_process";
import os from "node:os";
import type { Readable } from "node:stream";

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type GitErrorKind = "network" | "rate-limited" | "auth" | "missing-git" | "rejected" | "other";

export class GitError extends Error {
  readonly kind: GitErrorKind;
  readonly args: string[];
  readonly result?: GitResult;
  constructor(kind: GitErrorKind, args: string[], message: string, result?: GitResult) {
    super(message);
    this.kind = kind;
    this.args = args;
    this.result = result;
  }
}

/** A promise-chain mutex. `run` executes jobs strictly one after another. */
export class Queue {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(job: () => Promise<T>): Promise<T> {
    const next = this.tail.then(job, job);
    // Keep the chain alive whether the job succeeds or fails.
    this.tail = next.catch(() => undefined);
    return next;
  }
}

// GitHub (or another host) throttling this machine. Checked before the auth
// patterns, since a throttled HTTPS request can come back as a 403.
const RATE_LIMIT_PATTERNS = [/rate limit/i, /too many requests/i, /returned error: 429/i, /secondary rate/i];

const AUTH_PATTERNS = [
  /permission denied \(publickey/i,
  /authentication failed/i,
  /could not read username/i,
  /could not read password/i,
  /invalid username or password/i,
  /the requested url returned error: 40[13]/i,
  /host key verification failed/i,
  /terminal prompts disabled/i,
];

const NETWORK_PATTERNS = [
  /could not resolve host/i,
  /could not resolve hostname/i,
  /connection refused/i,
  /connection timed out/i,
  /operation timed out/i,
  /connection reset/i,
  /network is unreachable/i,
  /no route to host/i,
  /failed to connect/i,
  /temporary failure in name resolution/i,
  /could not read from remote repository/i,
  /unable to access/i,
  /timed out after/i,
];

// "Remote moved under us": a normal non-fast-forward rejection, or losing a
// race with another push that landed at the same instant.
const REJECTED_PATTERNS = [
  /\[rejected\]/,
  /\(fetch first\)/i,
  /\(non-fast-forward\)/i,
  /cannot lock ref/i,
  /\(failed to update ref\)/i,
  /incorrect old value/i,
];

/** A wrong URL, not a connectivity problem: report it instead of retrying quietly. */
const NOT_FOUND_PATTERNS = [/does not appear to be a git repository/i, /repository '.*' not found/i, /remote: repository not found/i];

export function classifyGitError(stderr: string): GitErrorKind {
  if (RATE_LIMIT_PATTERNS.some((re) => re.test(stderr))) return "rate-limited";
  if (AUTH_PATTERNS.some((re) => re.test(stderr))) return "auth";
  if (NOT_FOUND_PATTERNS.some((re) => re.test(stderr))) return "other";
  if (REJECTED_PATTERNS.some((re) => re.test(stderr))) return "rejected";
  if (NETWORK_PATTERNS.some((re) => re.test(stderr))) return "network";
  return "other";
}

const WINDOWS = process.platform === "win32";
/** After a timeout's kill, how long to wait for git to be seen gone before the queue moves on anyway. */
const KILL_GRACE_MS = 2000;

/**
 * End a timed-out git and everything it started. Killing git alone leaves its
 * transport (ssh, git-remote-https, a credential helper) running, and holding
 * the pipes this process reads.
 */
function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (WINDOWS) {
    // /T: the whole tree under git; /F: no asking. Not git, so not through the queue.
    const fallback = () => void child.kill("SIGKILL");
    try {
      const tk = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
      tk.on("error", fallback);
      tk.on("exit", (code) => {
        if (code !== 0) fallback();
      });
    } catch {
      fallback();
    }
    return;
  }
  try {
    // git was started as the leader of its own process group (see exec): the group is git and its children.
    process.kill(-pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

export interface RunOptions {
  /** Kill the process after this many milliseconds. */
  timeoutMs?: number;
  /** Return the result instead of throwing on a non-zero exit code. */
  allowFail?: boolean;
  /** Return stdout as raw bytes (for blobs). */
  binary?: boolean;
  /**
   * Let Git Credential Manager show its sign-in window (first-time setup on a
   * desktop). Terminal prompts stay disabled either way.
   */
  interactiveAuth?: boolean;
}

export interface GitOptions {
  /** Default timeout for local commands. Network commands pass their own. */
  timeoutMs?: number;
  /** Test hook: called around every git invocation. */
  onSpawn?: (args: string[]) => void;
  onExit?: (args: string[]) => void;
}

export class Git {
  readonly cwd: string;
  readonly queue = new Queue();
  private identityEnv: Record<string, string> | null = null;
  private readonly opts: GitOptions;

  constructor(cwd: string, opts: GitOptions = {}) {
    this.cwd = cwd;
    this.opts = opts;
  }

  /** Run git, serialised with every other git call on this repo. */
  run(args: string[], options: RunOptions = {}): Promise<GitResult> {
    return this.queue.run(() => this.exec(args, options));
  }

  /**
   * Run several git calls as one uninterrupted unit. Inside `job`, use the
   * provided `git` function: calling `this.run` from inside would deadlock.
   */
  exclusive<T>(job: (git: (args: string[], options?: RunOptions) => Promise<GitResult>) => Promise<T>): Promise<T> {
    return this.queue.run(() => job((args, options = {}) => this.exec(args, options)));
  }

  /** Raw spawn. Not serialised: only call from inside the queue. */
  private async exec(args: string[], options: RunOptions): Promise<GitResult> {
    const env: Record<string, string | undefined> = {
      ...process.env,
      // Never block waiting for a password prompt: fail fast instead.
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: options.interactiveAuth ? "auto" : "never",
      // Stable, parseable English output.
      LC_ALL: "C",
      LANG: "C",
      ...(await this.identity()),
    };
    const timeoutMs = options.timeoutMs ?? this.opts.timeoutMs ?? 30_000;
    this.opts.onSpawn?.(args);
    try {
      return await new Promise<GitResult>((resolve, reject) => {
        let child: ChildProcessByStdio<null, Readable, Readable>;
        try {
          // Never allow helper-program transports such as ext::, whatever the repo config says.
          // POSIX: git leads a process group of its own (`detached`), so a timeout can end its ssh /
          // git-remote-https children with it. Windows has no groups: `taskkill /T` walks the tree.
          child = spawn("git", ["-c", "protocol.ext.allow=never", ...args], { cwd: this.cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: !WINDOWS });
        } catch (err) {
          reject(new GitError("missing-git", args, `Could not start git: ${(err as Error).message}`));
          return;
        }
        const out: Buffer[] = [];
        const errChunks: Buffer[] = [];
        let timedOut = false;
        let settled = false;
        let giveUp: NodeJS.Timeout | null = null;
        const result = (code: number | null): GitResult => {
          const stdoutBuf = Buffer.concat(out);
          return {
            code: code ?? -1,
            stdout: options.binary ? stdoutBuf.toString("latin1") : stdoutBuf.toString("utf8"),
            stderr: Buffer.concat(errChunks).toString("utf8"),
          };
        };
        /** The timeout's ending. Not on "close": that waits for whoever still holds the pipes. */
        const timeoutEnd = (code: number | null) => {
          if (settled) return;
          settled = true;
          if (giveUp) clearTimeout(giveUp);
          // Let go of the pipes, so a transport that outlives git can't keep them (and this process) open.
          child.stdout.destroy();
          child.stderr.destroy();
          const r = result(code);
          r.stderr += `\ngit ${args[0]} timed out after ${timeoutMs} ms`;
          reject(new GitError("network", args, `git ${args[0]} timed out after ${timeoutMs} ms`, r));
        };
        const timer = setTimeout(() => {
          timedOut = true;
          // Already gone, only its pipes held open by something it started: nothing of ours left to kill.
          if (child.exitCode !== null || child.signalCode !== null) return timeoutEnd(child.exitCode);
          killTree(child);
          // "exit" follows the kill at once. If it somehow doesn't (the kill refused), don't hold the queue for it.
          giveUp = setTimeout(() => timeoutEnd(null), KILL_GRACE_MS);
        }, timeoutMs);
        child.stdout.on("data", (d: Buffer) => out.push(d));
        child.stderr.on("data", (d: Buffer) => errChunks.push(d));
        child.on("error", (err: NodeJS.ErrnoException) => {
          clearTimeout(timer);
          if (settled) return;
          settled = true;
          if (giveUp) clearTimeout(giveUp);
          const kind: GitErrorKind = err.code === "ENOENT" ? "missing-git" : "other";
          const msg = kind === "missing-git" ? "git is not installed or not on PATH" : err.message;
          reject(new GitError(kind, args, msg));
        });
        child.on("exit", (code) => {
          if (timedOut) timeoutEnd(code);
        });
        // The usual ending: git has gone and all of its output has been read.
        child.on("close", (code) => {
          clearTimeout(timer);
          if (timedOut) return timeoutEnd(code);
          if (settled) return;
          settled = true;
          const r = result(code);
          if (r.code !== 0 && !options.allowFail) {
            const msg = (r.stderr || r.stdout).trim() || `git ${args.join(" ")} exited with ${r.code}`;
            reject(new GitError(classifyGitError(r.stderr), args, msg, r));
            return;
          }
          resolve(r);
        });
      });
    } finally {
      this.opts.onExit?.(args);
    }
  }

  /** Raw bytes of a blob, e.g. `:2:path` or `origin/main:path`. Only call inside the queue. */
  static async blob(git: (args: string[], o?: RunOptions) => Promise<GitResult>, spec: string): Promise<Buffer> {
    const r = await git(["cat-file", "blob", spec], { binary: true });
    return Buffer.from(r.stdout, "latin1");
  }

  /**
   * If this machine has no git identity configured, commits would fail. In that
   * case supply a fallback identity through the environment (never written to
   * git config).
   */
  private async identity(): Promise<Record<string, string>> {
    if (this.identityEnv) return this.identityEnv;
    this.identityEnv = {}; // set before probing so the probes below don't recurse
    const probe = (key: string) =>
      new Promise<string>((resolve) => {
        const c = spawn("git", ["config", key], { cwd: this.cwd, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
        let s = "";
        c.stdout.on("data", (d: Buffer) => (s += d.toString()));
        c.on("error", () => resolve(""));
        c.on("close", () => resolve(s.trim()));
      });
    const [name, email] = await Promise.all([probe("user.name"), probe("user.email")]);
    const host = os.hostname() || "machine";
    const env: Record<string, string> = {};
    if (!name) {
      env.GIT_AUTHOR_NAME = env.GIT_COMMITTER_NAME = `notes-app (${host})`;
    }
    if (!email) {
      env.GIT_AUTHOR_EMAIL = env.GIT_COMMITTER_EMAIL = `notes-app@${host}.local`;
    }
    this.identityEnv = env;
    return env;
  }
}

/** Parse NUL-separated output into non-empty entries. */
export function splitZ(s: string): string[] {
  return s.split("\0").filter((x) => x.length > 0);
}
