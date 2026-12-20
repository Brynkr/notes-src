// Language servers for IDE mode's Comprehensive level (clangd for C and C++,
// Pyright or python-lsp-server for Python). Notes doesn't ship them: it finds
// the ones installed on this computer, starts one when a page connects, and
// relays the Language Server Protocol between the page and the server's
// stdio over a WebSocket. The page speaks the protocol; this file only frames
// messages and looks after the processes.
//
// Desktop only, like the terminal: a language server runs programs and reads
// files as the person running Notes. Nothing here runs until a page asks, so
// notes mode and IDE mode's Basic level never start a process.

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { LspKind, LspServerDto, LspSessionDto } from "../shared/types.ts";
import { log } from "./log.ts";
import { windowsCommandLine } from "./terminal.ts";
import type { WebSocketConn } from "./ws.ts";

/** A one-time WebSocket ticket is good for this long. */
const TOKEN_MS = 30_000;
/** A session nobody connected to is dropped after this. */
const UNUSED_MS = 60_000;
/** Language servers running at once (each can use a lot of memory). */
const MAX_SESSIONS = 8;
/** Largest message accepted from a language server. */
const MAX_MESSAGE = 64 * 1024 * 1024;
/** Lines of a server's stderr kept for "Show log". */
const LOG_LINES = 200;
/** Largest file shown read-only (a definition outside the open folders), the same as code files. */
const MAX_PEEK = 2 * 1024 * 1024;
/** File addresses a server has mentioned that are remembered per session (what the page may then read). */
const MAX_MENTIONED = 5000;

export class LspError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/** A folder as language servers name it: its real path (they answer with real paths) as a file: address, no trailing slash. */
export function folderUri(root: string): string {
  let real = root;
  try {
    real = fs.realpathSync.native(root);
  } catch {
    /* gone or unreadable: the path as given */
  }
  return pathToFileURL(real).href.replace(/\/$/, "");
}

/** What finding programs needs from the computer (a fake in tests). */
export interface LspSystem {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  home: string;
  isFile(file: string): boolean;
  /** A folder's entries; empty when it can't be read. */
  list(dir: string): string[];
}

export const realSystem = (): LspSystem => ({
  platform: process.platform,
  env: process.env,
  home: os.homedir(),
  isFile: (f) => {
    try {
      return fs.statSync(f).isFile();
    } catch {
      return false;
    }
  },
  list: (d) => {
    try {
      return fs.readdirSync(d);
    } catch {
      return [];
    }
  },
});

interface Candidate {
  /** Shown to the owner ("clangd", "pyright"). */
  name: string;
  /** The program's file name, without an extension. */
  command: string;
  /** Also accept "command-<number>" (Ubuntu's clangd-18), newest first. */
  versioned?: boolean;
  args(opts: { indexInProject: boolean }): string[];
}

/**
 * Cross compilers clangd may ask for their built-in include folders, so an
 * embedded project's <stdint.h> and device headers resolve (clangd only runs
 * compilers named in compile_commands.json that match one of these).
 */
const CROSS_DRIVERS = ["**/*-none-eabi-g*", "**/*-elf-g*", "**/*-eabi-g*", "**/avr-g*", "**/*-linux-gnu*-g*", "**/*-w64-mingw32-g*"].join(",");

const SERVERS: Record<LspKind, { label: string; install: string; candidates: Candidate[] }> = {
  cpp: {
    label: "C / C++",
    install: "Install clangd: “sudo apt install clangd” (Ubuntu), “brew install llvm” (macOS), “winget install LLVM.LLVM” (Windows). Then reopen the file.",
    candidates: [
      {
        name: "clangd",
        command: "clangd",
        versioned: true,
        // The background index is kept in <project>/.cache/clangd: fine in the owner's own
        // project, not in the notes folder, where sync would commit it.
        args: ({ indexInProject }) => [
          indexInProject ? "--background-index" : "--background-index=false",
          "--clang-tidy",
          "--header-insertion=iwyu",
          "--completion-style=detailed",
          `--query-driver=${CROSS_DRIVERS}`,
          "--log=error",
        ],
      },
    ],
  },
  python: {
    label: "Python",
    install: "Install Pyright: “pip install pyright” or “npm install -g pyright” (or python-lsp-server: “pip install python-lsp-server”). Then reopen the file.",
    candidates: [
      { name: "basedpyright", command: "basedpyright-langserver", args: () => ["--stdio"] },
      { name: "pyright", command: "pyright-langserver", args: () => ["--stdio"] },
      { name: "pylsp", command: "pylsp", args: () => [] },
      { name: "jedi-language-server", command: "jedi-language-server", args: () => [] },
    ],
  },
};

export const LSP_KINDS = Object.keys(SERVERS) as LspKind[];

export function isLspKind(v: unknown): v is LspKind {
  return typeof v === "string" && Object.hasOwn(SERVERS, v);
}

/** Folders a virtual environment keeps its programs in, inside a project folder. */
const VENV_DIRS = [".venv", "venv", "env"];

/**
 * Where programs are looked for: the project's own virtual environment first
 * (Python tools installed there), then PATH, then the usual per-user places.
 * A Notes started by the desktop (systemd, a shortcut) often has a shorter
 * PATH than a terminal has, so those are added.
 */
export function searchDirs(sys: LspSystem, root: string | null): string[] {
  const win = sys.platform === "win32";
  const p = win ? path.win32 : path.posix;
  const dirs: string[] = [];
  if (root) for (const v of VENV_DIRS) dirs.push(p.join(root, v, win ? "Scripts" : "bin"));
  const envPath = sys.env.PATH ?? sys.env.Path ?? "";
  dirs.push(...envPath.split(win ? ";" : ":").filter(Boolean));
  if (win) {
    if (sys.env.APPDATA) dirs.push(p.join(sys.env.APPDATA, "npm"));
    for (const pf of [sys.env.ProgramFiles, sys.env["ProgramFiles(x86)"]]) if (pf) dirs.push(p.join(pf, "LLVM", "bin"));
    dirs.push(p.join(sys.home, ".local", "bin"));
  } else {
    dirs.push(
      p.join(sys.home, ".local", "bin"),
      p.join(sys.home, ".npm-global", "bin"),
      p.join(sys.home, "bin"),
      "/usr/local/bin",
      "/opt/homebrew/bin",
      "/opt/homebrew/opt/llvm/bin",
      "/usr/local/opt/llvm/bin",
    );
  }
  return [...new Set(dirs)];
}

/** The first of `dirs` holding `command` (with Windows' program extensions there), or null. */
export function findProgram(sys: LspSystem, command: string, dirs: string[], versioned = false): string | null {
  const win = sys.platform === "win32";
  const p = win ? path.win32 : path.posix;
  const exts = win ? (sys.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((e) => e.toLowerCase()) : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const file = p.join(dir, command + ext);
      if (sys.isFile(file)) return file;
    }
  }
  if (!versioned) return null;
  // No plain name anywhere: the newest "name-<number>" (how Ubuntu and Debian install LLVM tools).
  const re = new RegExp(`^${command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-(\\d+)(\\.exe)?$`, "i");
  let best: { file: string; version: number } | null = null;
  for (const dir of dirs) {
    for (const name of sys.list(dir)) {
      const m = re.exec(name);
      if (!m) continue;
      const version = Number(m[1]);
      const file = p.join(dir, name);
      if ((!best || version > best.version) && sys.isFile(file)) best = { file, version };
    }
  }
  return best?.file ?? null;
}

/**
 * Whether a C or C++ folder says how it is built: a compilation database or clangd's own
 * files, at the top, in build/, or one folder down (firmware/build/compile_commands.json).
 */
export function buildKnown(sys: LspSystem, root: string): boolean {
  const p = sys.platform === "win32" ? path.win32 : path.posix;
  const here = (dir: string) => ["compile_commands.json", "compile_flags.txt", ".clangd"].some((f) => sys.isFile(p.join(dir, f))) || sys.isFile(p.join(dir, "build", "compile_commands.json"));
  if (here(root)) return true;
  return sys.list(root).some((name) => !name.startsWith(".") && name !== "node_modules" && here(p.join(root, name)));
}

/** A project's own Python (a virtual environment in the folder), which a Python server should resolve imports with. */
export function projectPython(sys: LspSystem, root: string): string | null {
  const win = sys.platform === "win32";
  const p = win ? path.win32 : path.posix;
  for (const v of VENV_DIRS) {
    const file = win ? p.join(root, v, "Scripts", "python.exe") : p.join(root, v, "bin", "python");
    if (sys.isFile(file)) return file;
  }
  return null;
}

export interface Found {
  name: string;
  file: string;
  args: string[];
}

/**
 * `NOTES_LSP_COMMANDS`: a JSON object giving the command for a language outright,
 * e.g. {"cpp":["/opt/llvm/bin/clangd","--background-index"]}. For a server that
 * isn't on PATH, and for the tests' stand-in server.
 */
function overrides(env: NodeJS.ProcessEnv): Partial<Record<LspKind, string[]>> {
  const raw = env.NOTES_LSP_COMMANDS;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Partial<Record<LspKind, string[]>> = {};
    for (const kind of LSP_KINDS) {
      const v = parsed[kind];
      if (Array.isArray(v) && v.length && v.every((s) => typeof s === "string" && s)) out[kind] = v as string[];
    }
    return out;
  } catch {
    return {};
  }
}

/** The server to run for a language: the override, else the first candidate found. Null when none is installed. */
export function findServer(sys: LspSystem, kind: LspKind, root: string | null, indexInProject: boolean): Found | null {
  const forced = overrides(sys.env)[kind];
  if (forced) return { name: path.basename(forced[0]).replace(/\.(exe|cmd|bat|mjs|js|py)$/i, ""), file: forced[0], args: forced.slice(1) };
  const dirs = searchDirs(sys, root);
  for (const c of SERVERS[kind].candidates) {
    const file = findProgram(sys, c.command, dirs, c.versioned);
    if (file) return { name: c.name, file, args: c.args({ indexInProject }) };
  }
  return null;
}

/** A complete message for a language server's stdin: the header, then the JSON. */
export function frameMessage(json: string): Buffer {
  const body = Buffer.from(json, "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
}

/**
 * Splits a language server's stdout into messages ("Content-Length: N", a blank
 * line, N bytes of JSON), however the bytes arrive. Throws on a header without
 * a length or a message over the limit: the stream can't be trusted after that.
 */
export class MessageReader {
  private buf: Buffer = Buffer.alloc(0);
  private need = -1;
  private readonly onMessage: (json: string) => void;

  constructor(onMessage: (json: string) => void) {
    this.onMessage = onMessage;
  }

  push(chunk: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.need < 0) {
        const end = this.buf.indexOf("\r\n\r\n");
        if (end < 0) {
          if (this.buf.length > 8192) throw new LspError("The language server sent a header that never ended.");
          return;
        }
        const m = /content-length:\s*(\d+)/i.exec(this.buf.toString("ascii", 0, end));
        if (!m) throw new LspError("The language server sent a message without a length.");
        this.need = Number(m[1]);
        if (this.need > MAX_MESSAGE) throw new LspError("The language server sent a message that is too large.");
        this.buf = this.buf.subarray(end + 4);
      }
      if (this.buf.length < this.need) return;
      const body = this.buf.toString("utf8", 0, this.need);
      this.buf = this.buf.subarray(this.need);
      this.need = -1;
      this.onMessage(body);
    }
  }
}

/** File addresses in a server's message: what it pointed the page at (definitions in system headers, say). */
const MENTIONED = /"(?:uri|targetUri)"\s*:\s*"(file:[^"\\]+)"/g;

class Session {
  readonly id = randomBytes(9).toString("base64url");
  readonly tokens = new Map<string, number>();
  readonly created = Date.now();
  readonly kind: LspKind;
  readonly found: Found;
  readonly root: string;
  readonly rootUri: string;
  /** File addresses the server has mentioned (bounded; oldest forgotten first). */
  readonly mentioned = new Set<string>();
  readonly stderr: string[] = [];
  conn: WebSocketConn | null = null;
  proc: ChildProcess | null = null;
  ended = false;
  private readonly extraPath: string[];
  private readonly onGone: () => void;

  constructor(kind: LspKind, found: Found, root: string, extraPath: string[], onGone: () => void) {
    this.kind = kind;
    this.found = found;
    this.root = root;
    this.rootUri = folderUri(root);
    this.extraPath = extraPath;
    this.onGone = onGone;
  }

  /** Start the server for this connection; everything it says goes to the page, and back. */
  attach(conn: WebSocketConn): void {
    if (this.conn || this.ended) {
      conn.close(1008, "This language server session is already in use.");
      return;
    }
    this.conn = conn;
    const { file, args } = this.found;
    const sep = process.platform === "win32" ? ";" : ":";
    const env = { ...process.env, PATH: [process.env.PATH ?? "", ...this.extraPath].filter(Boolean).join(sep) };
    let proc: ChildProcess;
    try {
      // npm's shims on Windows are .cmd files, which only cmd.exe can start.
      proc = /\.(cmd|bat)$/i.test(file)
        ? spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${windowsCommandLine([file, ...args])}"`], { cwd: this.root, env, windowsHide: true, windowsVerbatimArguments: true })
        : spawn(file, args, { cwd: this.root, env, windowsHide: true });
    } catch (err) {
      this.finish(`couldn't start: ${(err as Error).message}`, null);
      return;
    }
    this.proc = proc;
    log("lsp", `${this.found.name} started for ${this.root} (pid ${proc.pid ?? "?"})`);
    const reader = new MessageReader((json) => {
      if (json.includes('"file:')) this.remember(json);
      if (!conn.closed) conn.send(json);
    });
    proc.stdout?.on("data", (chunk: Buffer) => {
      try {
        reader.push(chunk);
      } catch (err) {
        this.note((err as Error).message);
        this.kill();
      }
    });
    let partial = "";
    proc.stderr?.on("data", (chunk: Buffer) => {
      const lines = (partial + chunk.toString("utf8")).split(/\r?\n/);
      partial = lines.pop() ?? "";
      for (const line of lines) this.note(line);
    });
    proc.stdin?.on("error", () => undefined); // the server went away mid-write: its exit says so
    proc.on("error", (err) => this.finish(`couldn't start: ${err.message}`, null));
    proc.on("exit", (code, signal) => this.finish(signal ? `stopped (${signal})` : `exited with code ${code ?? "?"}`, code));
    conn.onMessage = (text) => {
      if (proc.stdin?.writable) proc.stdin.write(frameMessage(text));
    };
    conn.onClose = () => {
      this.conn = null;
      this.kill();
    };
  }

  private note(line: string): void {
    if (!line.trim()) return;
    this.stderr.push(line.length > 500 ? line.slice(0, 500) + "…" : line);
    if (this.stderr.length > LOG_LINES) this.stderr.splice(0, this.stderr.length - LOG_LINES);
  }

  private remember(json: string): void {
    for (const m of json.matchAll(MENTIONED)) {
      this.mentioned.delete(m[1]);
      this.mentioned.add(m[1]);
    }
    while (this.mentioned.size > MAX_MENTIONED) this.mentioned.delete(this.mentioned.values().next().value as string);
  }

  /** The server ended (or never started): tell the page why, with its last words, and close. */
  private finish(why: string, code: number | null): void {
    if (this.ended) return;
    this.ended = true;
    log("lsp", `${this.found.name} for ${this.root} ${why}`);
    const conn = this.conn;
    this.conn = null;
    if (conn && !conn.closed) {
      conn.send(JSON.stringify({ jsonrpc: "2.0", method: "$/notes/exit", params: { code, message: `${this.found.name} ${why}`, log: this.stderr.slice(-20) } }));
      conn.close(1000, "The language server has ended.");
    }
    // Kept a little longer so "Show log" still has something to show.
    setTimeout(() => this.onGone(), UNUSED_MS).unref();
  }

  kill(): void {
    const proc = this.proc;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
      if (!proc) this.finish("was closed before it started", null);
      return;
    }
    proc.stdin?.end();
    proc.kill();
    // A server that ignores the request is stopped outright.
    setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    }, 3000).unref();
  }
}

/** The language servers Notes can run, and the ones running. */
export class LanguageServers {
  private readonly sessions = new Map<string, Session>();
  private readonly sys: LspSystem;
  private readonly sweeper: ReturnType<typeof setInterval>;

  constructor(opts: { system?: LspSystem } = {}) {
    this.sys = opts.system ?? realSystem();
    this.sweeper = setInterval(() => this.sweep(), 30_000);
    this.sweeper.unref();
  }

  /** Which languages have a server on this computer (for a project folder, when given: its virtual environment counts). */
  servers(root: string | null = null): LspServerDto[] {
    return LSP_KINDS.map((kind) => {
      const found = findServer(this.sys, kind, root, false);
      return { kind, label: SERVERS[kind].label, name: found?.name ?? null, path: found?.file ?? null, install: SERVERS[kind].install };
    });
  }

  /**
   * A session for one language in one folder. Nothing runs until the page connects
   * with the ticket. `indexInProject` lets clangd keep its index in the folder
   * (not for the notes folder: sync would commit it).
   */
  create(req: { kind: LspKind; root: string; prefix: string; indexInProject: boolean }): LspSessionDto {
    let root = req.root;
    try {
      root = fs.realpathSync.native(req.root); // servers answer with real paths
    } catch {
      /* keep the path as given */
    }
    const found = findServer(this.sys, req.kind, root, req.indexInProject);
    if (!found) throw new LspError(`No ${SERVERS[req.kind].label} language server was found on this computer. ${SERVERS[req.kind].install}`, 404);
    if (this.sessions.size >= MAX_SESSIONS) {
      // Make room: the oldest one nobody is connected to; else refuse.
      const idle = [...this.sessions.values()].find((s) => !s.conn);
      if (!idle) throw new LspError("Too many language servers are running. Close a window or switch a folder's language server off first.");
      idle.kill();
      this.sessions.delete(idle.id);
    }
    const session: Session = new Session(req.kind, found, root, searchDirs(this.sys, root), () => this.sessions.delete(session.id));
    this.sessions.set(session.id, session);
    const ticket = randomBytes(18).toString("base64url");
    session.tokens.set(ticket, Date.now() + TOKEN_MS);
    return { id: session.id, ticket, kind: req.kind, name: found.name, prefix: req.prefix, rootUri: session.rootUri, python: req.kind === "python" ? projectPython(this.sys, root) : null, buildKnown: req.kind === "cpp" ? buildKnown(this.sys, root) : null };
  }

  /** Attach a WebSocket using a ticket; false if the ticket isn't valid. */
  attach(id: string, ticket: string, conn: () => WebSocketConn | null): boolean {
    const s = this.sessions.get(id);
    const until = s?.tokens.get(ticket);
    if (!s || !until || until < Date.now()) return false;
    s.tokens.delete(ticket);
    const c = conn();
    if (c) s.attach(c);
    return true;
  }

  close(id: string): void {
    this.sessions.get(id)?.kill();
  }

  /** The last lines a server wrote to stderr (why it stopped, what it couldn't find). */
  logOf(id: string): string[] {
    const s = this.sessions.get(id);
    if (!s) throw new LspError("That language server has closed.", 404);
    return [...s.stderr];
  }

  /**
   * The file a server pointed at, for reading only: inside the session's folder, or an
   * address that server itself has mentioned (a system header, an installed package).
   */
  private readable(id: string, uri: string): string {
    const s = this.sessions.get(id);
    if (!s) throw new LspError("That language server has closed.", 404);
    let file: string;
    try {
      file = fileURLToPath(uri);
    } catch {
      throw new LspError("Not a file on this computer.");
    }
    const inside = path.relative(s.root, file);
    const inRoot = inside !== "" && !inside.startsWith("..") && !path.isAbsolute(inside);
    if (!inRoot && !s.mentioned.has(uri)) throw new LspError("That file isn't one the language server pointed at.", 403);
    return file;
  }

  /** A file's text, to show read-only. */
  async readFile(id: string, uri: string): Promise<{ path: string; text: string }> {
    const file = this.readable(id, uri);
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(file);
    } catch {
      throw new LspError("That file is gone.", 404);
    }
    if (!st.isFile()) throw new LspError("That isn't a file.");
    if (st.size > MAX_PEEK) throw new LspError("That file is too large to show.", 413);
    const buf = await fs.promises.readFile(file);
    if (buf.subarray(0, 8192).includes(0)) throw new LspError("That isn't a text file.");
    return { path: file, text: buf.toString("utf8") };
  }

  /** The text of single lines (0-based) in files: the previews beside a list of references. */
  async lines(id: string, items: { uri: string; line: number }[]): Promise<string[]> {
    const texts = new Map<string, string[] | null>();
    const out: string[] = [];
    for (const it of items.slice(0, 2000)) {
      let lines = texts.get(it.uri);
      if (lines === undefined) {
        try {
          lines = (await this.readFile(id, it.uri)).text.split(/\r?\n/);
        } catch {
          lines = null;
        }
        texts.set(it.uri, lines);
      }
      const text = lines?.[it.line] ?? "";
      out.push(text.length > 300 ? text.slice(0, 300) + "…" : text);
    }
    return out;
  }

  stopAll(): void {
    clearInterval(this.sweeper);
    for (const s of this.sessions.values()) s.kill();
  }

  private sweep(): void {
    const now = Date.now();
    for (const s of [...this.sessions.values()]) {
      for (const [t, until] of s.tokens) if (until < now) s.tokens.delete(t);
      if (!s.conn && !s.proc && !s.ended && now - s.created > UNUSED_MS) this.sessions.delete(s.id);
    }
  }
}
