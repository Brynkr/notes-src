// The terminal panel's back end: shells running in a real pseudo-terminal, with
// no npm dependency. A small helper owns the pseudo-terminal and relays bytes:
//
//   macOS/Linux  Python's pty module (python3 -c PY_HELPER)
//   Windows      notes-pty.exe, a ConPTY wrapper built beside the window exe
//                (desktop/windows/NotesPty.cs)
//
// Both read framed input on stdin ("d" + data, "r" + "cols,rows"), so the
// terminal can be resized, and write the terminal's output to stdout. Without
// either, `script` (no resizing) or plain pipes (not a real terminal) stand in.
//
// Desktop only: http.ts refuses all of this when other machines can reach the
// server, exactly like outside folders. Running a shell is running anything.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { WebSocketConn } from "./ws.ts";
import type { TerminalSessionDto } from "../shared/types.ts";

export type { TerminalSessionDto };

export interface ShellInfo {
  id: string;
  label: string;
  command: string;
  args: string[];
}


/** Output kept per session, replayed when a window (re)attaches: a reload or a pop-out. */
const SCROLLBACK_CHARS = 256 * 1024;
/** A terminal nobody is looking at is ended after this long. */
const DETACHED_MS = 5 * 60_000;
const TOKEN_MS = 30_000;

export const PY_HELPER = String.raw`
import os, sys, pty, select, struct, fcntl, termios, signal
cols, rows = int(sys.argv[1]), int(sys.argv[2])
argv = sys.argv[3:]
pid, fd = pty.fork()
if pid == 0:
    try:
        os.execvp(argv[0], argv)
    except Exception as e:
        sys.stderr.write("Couldn't start %s: %s\r\n" % (argv[0], e))
        os._exit(127)
def size(c, r):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
def put(f, data):
    while data:
        n = os.write(f, data)
        data = data[n:]
size(cols, rows)
buf = b""
watch = [fd, 0]
while True:
    try:
        ready, _, _ = select.select(watch, [], [])
    except InterruptedError:
        continue
    if fd in ready:
        try:
            data = os.read(fd, 65536)
        except OSError:
            data = b""
        if not data:
            break
        put(1, data)
    if 0 in ready:
        data = os.read(0, 65536)
        if not data:
            os.kill(pid, signal.SIGHUP)
            watch = [fd]
            continue
        buf += data
        while len(buf) >= 5:
            n = struct.unpack(">I", buf[1:5])[0]
            if len(buf) < 5 + n:
                break
            kind, payload, buf = buf[0:1], buf[5:5 + n], buf[5 + n:]
            if kind == b"d":
                put(fd, payload)
            elif kind == b"r":
                c, r = payload.decode().split(",")
                size(int(c), int(r))
_, status = os.waitpid(pid, 0)
sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status))
`;

/** One framed message for a helper's stdin. */
export function helperFrame(kind: "d" | "r", payload: string): Buffer {
  const body = Buffer.from(payload, "utf8");
  const head = Buffer.alloc(5);
  head.write(kind, 0, "ascii");
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

export interface ShellSystem {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  exists(file: string): boolean;
}

/** On PATH? (A plain search: no shell involved.) */
function onPath(sys: ShellSystem, name: string): string | null {
  const dirs = (sys.env.PATH ?? sys.env.Path ?? "").split(path.delimiter).filter(Boolean);
  const exts = sys.platform === "win32" ? [".exe", ".cmd", ""] : [""];
  for (const d of dirs) for (const e of exts) {
    const f = path.join(d, name + e);
    if (sys.exists(f)) return f;
  }
  return null;
}

/** The shells this computer has, best first: Git Bash, then PowerShell, on Windows; the login shell elsewhere. */
export function detectShells(sys: ShellSystem): ShellInfo[] {
  const found: ShellInfo[] = [];
  const add = (id: string, label: string, command: string | null | undefined, args: string[]) => {
    if (command && sys.exists(command) && !found.some((s) => s.command.toLowerCase() === command.toLowerCase())) found.push({ id, label, command, args });
  };
  if (sys.platform === "win32") {
    // Git for Windows: bash.exe is in <Git>\bin; git.exe is on PATH from <Git>\cmd (or \bin).
    const git = onPath(sys, "git");
    const roots = [
      git ? path.dirname(path.dirname(git)) : null,
      sys.env.ProgramFiles ? path.join(sys.env.ProgramFiles, "Git") : null,
      sys.env.LOCALAPPDATA ? path.join(sys.env.LOCALAPPDATA, "Programs", "Git") : null,
    ];
    for (const r of roots) if (r) add("bash", "Git Bash", path.join(r, "bin", "bash.exe"), ["--login", "-i"]);
    add("pwsh", "PowerShell 7", onPath(sys, "pwsh"), ["-NoLogo"]);
    const sysRoot = sys.env.SystemRoot ?? "C:\\Windows";
    add("powershell", "PowerShell", path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoLogo"]);
    add("cmd", "Command Prompt", sys.env.ComSpec ?? path.join(sysRoot, "System32", "cmd.exe"), []);
    return found;
  }
  const login = sys.env.SHELL;
  if (login) add(path.basename(login), path.basename(login), login, ["-l"]);
  for (const s of ["/bin/zsh", "/bin/bash", "/usr/bin/fish", "/bin/sh"]) add(path.basename(s), path.basename(s), s, s.endsWith("/sh") ? [] : ["-l"]);
  return found;
}

/** Shells that read sh syntax, by their id in detectShells (on Windows "bash" is Git Bash). */
const SH_LIKE = ["bash", "zsh", "sh", "dash", "ksh"];

/**
 * The shell that runs one command line (a test run): the one asked for when it
 * reads sh syntax, else the first here that does. It is started as the terminal
 * panel starts it (a login shell, interactive, so the owner's PATH and settings
 * are there) with `-c <command>`; plain sh just gets `-c`.
 */
export function commandShell(shells: ShellInfo[], want: string | undefined): { shell(command: string): ShellInfo } | null {
  const sh = shells.find((s) => s.id === want && SH_LIKE.includes(s.id)) ?? shells.find((s) => SH_LIKE.includes(s.id));
  if (!sh) return null;
  const plain = sh.id === "sh" || sh.id === "dash";
  const args = plain ? [] : sh.args.includes("-i") ? sh.args : [...sh.args, "-i"];
  return { shell: (command) => ({ ...sh, args: [...args, "-c", command] }) };
}

/** Windows command-line quoting (CommandLineToArgvW rules) for the helper's single command argument. */
export function windowsCommandLine(parts: string[]): string {
  return parts
    .map((p) => {
      if (p && !/[\s"]/.test(p)) return p;
      let out = '"';
      let slashes = 0;
      for (const ch of p) {
        if (ch === "\\") slashes++;
        else if (ch === '"') {
          out += "\\".repeat(slashes * 2 + 1) + '"';
          slashes = 0;
        } else {
          out += "\\".repeat(slashes) + ch;
          slashes = 0;
        }
      }
      return out + "\\".repeat(slashes * 2) + '"';
    })
    .join(" ");
}

const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export interface Launched {
  child: ChildProcess;
  /** Input goes through helperFrame (and resizing works). */
  framed: boolean;
  /** Said once at the top of the terminal when it isn't a full one. */
  note?: string;
}

export interface LaunchOptions {
  /** notes-pty.exe (Windows), if it was built. */
  ptyHelper: string | null;
  /** Is python3 with the pty module there? Checked once. */
  hasPython(): boolean;
  hasScript(): boolean;
}

export function launch(shell: ShellInfo, cwd: string, cols: number, rows: number, opts: LaunchOptions): Launched {
  const env = { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "Notes" };
  const common = { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"] };
  if (process.platform === "win32") {
    if (opts.ptyHelper) {
      return { child: spawn(opts.ptyHelper, [String(cols), String(rows), windowsCommandLine([shell.command, ...shell.args])], common), framed: true };
    }
    return {
      child: spawn(shell.command, shell.args.filter((a) => a !== "-i"), common),
      framed: false,
      note: "This isn't a full terminal: notes-pty.exe wasn't built (run npm run build on Windows). Programs that draw on the screen won't work.",
    };
  }
  if (opts.hasPython()) {
    return { child: spawn("python3", ["-c", PY_HELPER, String(cols), String(rows), shell.command, ...shell.args], common), framed: true };
  }
  const inner = `stty cols ${cols} rows ${rows} 2>/dev/null; exec ${[shell.command, ...shell.args].map(shQuote).join(" ")}`;
  if (opts.hasScript()) {
    const args = process.platform === "darwin" ? ["-q", "/dev/null", "/bin/sh", "-c", inner] : ["-qfec", inner, "/dev/null"];
    return { child: spawn("script", args, common), framed: false, note: "Python 3 wasn't found, so the terminal can't follow the panel's size." };
  }
  return { child: spawn(shell.command, shell.args, common), framed: false, note: "Neither Python 3 nor script was found: this isn't a full terminal." };
}

class Session {
  readonly id = randomBytes(9).toString("base64url");
  readonly label: string;
  private readonly child: ChildProcess;
  private readonly framed: boolean;
  private scrollback = "";
  conn: WebSocketConn | null = null;
  exited: number | null = null;
  lastSeen = Date.now();
  tokens = new Map<string, number>();

  private readonly onGone: () => void;
  /** One command rather than a shell to type into (a test run): it ends when the command does. */
  private readonly run: boolean;

  constructor(label: string, launched: Launched, onGone: () => void, command?: string) {
    this.onGone = onGone;
    this.label = label;
    this.run = command !== undefined;
    this.child = launched.child;
    this.framed = launched.framed;
    if (launched.note) this.output(`\x1b[2m${launched.note}\x1b[0m\r\n`);
    // What is being run, as a typed command would show.
    if (command !== undefined) this.output(`\x1b[2m$ ${command}\x1b[0m\r\n`);
    const out = new StringDecoder("utf8");
    const err = new StringDecoder("utf8");
    this.child.stdout?.on("data", (b: Buffer) => this.output(out.write(b)));
    this.child.stderr?.on("data", (b: Buffer) => this.output(launched.framed ? err.write(b) : err.write(b).replace(/\r?\n/g, "\r\n")));
    this.child.stdin?.on("error", () => undefined);
    this.child.on("error", (e) => {
      this.output(`\r\nCouldn't start the terminal: ${e.message}\r\n`);
      this.exit(127);
    });
    this.child.on("exit", (code, signal) => this.exit(code ?? (signal ? 128 : 0)));
  }

  dto(): TerminalSessionDto {
    return this.run ? { id: this.id, label: this.label, exited: this.exited, run: true } : { id: this.id, label: this.label, exited: this.exited };
  }

  private output(text: string): void {
    if (!text) return;
    this.scrollback += text;
    if (this.scrollback.length > SCROLLBACK_CHARS) this.scrollback = this.scrollback.slice(-SCROLLBACK_CHARS);
    this.conn?.send("o" + text);
  }

  private exit(code: number): void {
    if (this.exited !== null) return;
    this.exited = code;
    this.conn?.send("x" + code);
  }

  attach(conn: WebSocketConn): void {
    if (this.conn && !this.conn.closed) this.conn.close(4000, "moved"); // a pop-out took it over
    this.conn = conn;
    this.lastSeen = Date.now();
    if (this.scrollback) conn.send("o" + this.scrollback);
    if (this.exited !== null) conn.send("x" + this.exited);
    conn.onMessage = (msg) => {
      if (msg[0] === "d") this.write(msg.slice(1));
      else if (msg[0] === "r") {
        const [c, r] = msg.slice(1).split(",").map(Number);
        if (c > 0 && r > 0 && c < 2000 && r < 1000) this.resize(c, r);
      }
    };
    conn.onClose = () => {
      if (this.conn === conn) {
        this.conn = null;
        this.lastSeen = Date.now();
      }
    };
  }

  write(data: string): void {
    if (this.exited !== null || !this.child.stdin?.writable) return;
    this.child.stdin.write(this.framed ? helperFrame("d", data) : data);
  }

  resize(cols: number, rows: number): void {
    if (this.framed && this.exited === null && this.child.stdin?.writable) this.child.stdin.write(helperFrame("r", `${cols},${rows}`));
  }

  /** `now`: the server is stopping, so a timer wouldn't get to run. */
  kill(now = false): void {
    if (this.exited === null) {
      // Closing the helper's input ends it (it hangs up the shell); force it if it lingers.
      this.child.stdin?.end();
      if (now) this.child.kill();
      else setTimeout(() => this.child.kill(), 1500).unref();
    }
    this.conn?.close(1000, "closed");
    this.onGone();
  }
}

export class Terminals {
  private readonly sessions = new Map<string, Session>();
  private readonly opts: LaunchOptions;
  private readonly shellList: () => ShellInfo[];
  private readonly sweeper: ReturnType<typeof setInterval>;

  constructor(opts: { ptyHelper: string | null; shells?: () => ShellInfo[] }) {
    let python: boolean | null = null;
    let script: boolean | null = null;
    this.opts = {
      ptyHelper: opts.ptyHelper,
      hasPython: () => (python ??= spawnSync("python3", ["-c", "import pty, termios, fcntl"], { stdio: "ignore", timeout: 5000 }).status === 0),
      hasScript: () => (script ??= spawnSync("script", ["--version"], { stdio: "ignore", timeout: 5000 }).error === undefined),
    };
    let cached: ShellInfo[] | null = null;
    this.shellList = opts.shells ?? (() => (cached ??= detectShells({ platform: process.platform, env: process.env, exists: (f) => fs.existsSync(f) })));
    this.sweeper = setInterval(() => this.sweep(), 30_000);
    this.sweeper.unref();
  }

  shells(): { id: string; label: string }[] {
    return this.shellList().map(({ id, label }) => ({ id, label }));
  }

  list(): TerminalSessionDto[] {
    return [...this.sessions.values()].map((s) => s.dto());
  }

  /**
   * A new terminal: a shell to type into, or with `run` one command line (a test
   * run), which the session shows at its top and ends with. A command needs a
   * shell that reads sh syntax: the one asked for if it does, else the first that does.
   */
  create(req: { shell?: string; cwd: string; cols?: number; rows?: number; run?: { command: string; label: string } }): TerminalSessionDto {
    const shells = this.shellList();
    const cols = clampInt(req.cols, 20, 1000, 100);
    const rows = clampInt(req.rows, 4, 500, 30);
    if (req.run) {
      const sh = commandShell(shells, req.shell);
      if (!sh) throw new Error(process.platform === "win32" ? "This needs bash, and Git Bash wasn't found: install Git for Windows." : "This needs bash, zsh or sh, and none was found on this computer.");
      const session: Session = new Session(req.run.label, launch(sh.shell(req.run.command), req.cwd, cols, rows, this.opts), () => this.sessions.delete(session.id), req.run.command);
      this.sessions.set(session.id, session);
      return session.dto();
    }
    const shell = shells.find((s) => s.id === req.shell) ?? shells[0];
    if (!shell) throw new Error("No shell was found on this computer.");
    const n = [...this.sessions.values()].filter((s) => s.label.startsWith(shell.label)).length;
    const session: Session = new Session(n ? `${shell.label} ${n + 1}` : shell.label, launch(shell, req.cwd, cols, rows, this.opts), () => this.sessions.delete(session.id));
    this.sessions.set(session.id, session);
    return session.dto();
  }

  /** A one-time ticket for the WebSocket (browsers can't send custom headers there). */
  ticket(id: string): string {
    const s = this.sessions.get(id);
    if (!s) throw new Error("That terminal has closed.");
    const t = randomBytes(18).toString("base64url");
    s.tokens.set(t, Date.now() + TOKEN_MS);
    return t;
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

  stopAll(): void {
    clearInterval(this.sweeper);
    for (const s of [...this.sessions.values()]) s.kill(true);
  }

  private sweep(): void {
    const now = Date.now();
    for (const s of [...this.sessions.values()]) {
      for (const [t, until] of s.tokens) if (until < now) s.tokens.delete(t);
      if (s.conn) continue;
      if (now - s.lastSeen > (s.exited !== null ? 60_000 : DETACHED_MS)) s.kill();
    }
  }
}

function clampInt(v: unknown, min: number, max: number, dflt: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.round(v) : dflt;
  return Math.max(min, Math.min(max, n));
}

/** The folder a terminal starts in: `rel` inside `root` if it's a folder there (a file: its folder), else `root`. */
export function terminalCwd(root: string, rel: string | undefined): string {
  if (!rel) return root;
  const abs = path.resolve(root, ...rel.split("/"));
  const inside = path.relative(root, abs);
  if (inside.startsWith("..") || path.isAbsolute(inside)) return root;
  try {
    const st = fs.statSync(abs);
    if (st.isDirectory()) return abs;
    if (st.isFile()) return path.dirname(abs);
  } catch {
    /* gone: fall back */
  }
  return root;
}
