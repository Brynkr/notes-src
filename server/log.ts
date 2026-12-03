// The event log: <data folder>/logs/notes.log. A few timestamped lines per run,
// so a crash can be looked into afterwards however Notes was started (systemd,
// the menu, a terminal): each start and why it stopped, crashes with their stack,
// warnings worth knowing (file watching unavailable), the Linux window's own
// lines, and errors in the web page. A start with no "exit" line after it means
// the process was killed from outside (out of memory, power cut, kill -9).
//
// Rare events only, so plain synchronous appends: nothing here is on a hot path.
// Kept to about 2 MB: the full file moves to notes.log.1 (replacing the older one).

import fs from "node:fs";
import path from "node:path";

const MAX_BYTES = 2_000_000;
let file: string | null = null;

/** Start writing to <dir>/logs/notes.log. Returns the file. */
export function openLog(dir: string): string {
  file = path.join(dir, "logs", "notes.log");
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch {
    /* logging is best effort */
  }
  return file;
}

export function logFile(): string | null {
  return file;
}

/** Local time with its offset, to the millisecond: 2026-12-04T11:04:30.123+13:00. */
export function stamp(d = new Date()): string {
  const pad = (n: number, w = 2) => String(Math.abs(n)).padStart(w, "0");
  const off = -d.getTimezoneOffset();
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${off >= 0 ? "+" : "-"}${pad(Math.trunc(off / 60))}:${pad(off % 60)}`
  );
}

/** One entry; later lines of a multi-line message are indented under it. No-op until openLog. */
export function log(source: string, message: string): void {
  if (!file) return;
  try {
    try {
      if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, `${file}.1`);
    } catch {
      /* no file yet */
    }
    fs.appendFileSync(file, `${stamp()} [${source}] ${message.replace(/\r?\n/g, "\n    ")}\n`);
  } catch {
    /* a full disk mustn't take Notes down with it */
  }
}

/** The last `count` lines (for Settings → Diagnostics). */
export function tail(count: number): string[] {
  if (!file) return [];
  try {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 64 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString("utf8").split("\n");
      if (len < size) lines.shift(); // probably cut mid-line
      if (lines[lines.length - 1] === "") lines.pop();
      return lines.slice(-count);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

/** For errors posted by the web page: bounded, so a page stuck in an error loop can't fill the disk. */
export class PageErrorLimiter {
  private times: number[] = [];
  private readonly perMinute: number;
  private readonly now: () => number;
  constructor(perMinute = 20, now = () => Date.now()) {
    this.perMinute = perMinute;
    this.now = now;
  }
  allow(): boolean {
    const t = this.now();
    this.times = this.times.filter((x) => t - x < 60_000);
    if (this.times.length >= this.perMinute) return false;
    this.times.push(t);
    return true;
  }
}
