// System-wide music keys (Windows): F8 and friends work while another program
// has the focus, like MusicBee's global hotkeys. desktop/windows/NotesHotkeys.cs
// registers them (RegisterHotKey) and reports presses; this passes each press to
// one window: the most recent one that's playing, or else the one that asked last.
//
// Each window with the music player claims the keys it wants (its own bindings)
// and says whether it's playing; a window that closes (its event stream ends)
// drops its claim. With no claims left the helper is stopped.

import { spawn, type ChildProcess } from "node:child_process";
import readline from "node:readline";

/** The commands that can have system-wide keys (web/main.ts). */
export const MUSIC_KEY_COMMANDS = ["musicPlay", "musicNext", "musicPrev", "musicVolumeDown", "musicVolumeUp"] as const;

/** RegisterHotKey's modifier flags. */
const MOD = { Alt: 1, Ctrl: 2, Shift: 4, Meta: 8 } as const;

/** Windows virtual-key codes for the key names the app's shortcuts use (web/keys/keys.ts strokes). */
const NAMED: Record<string, number> = {
  Space: 0x20, Enter: 0x0d, Tab: 0x09, Backspace: 0x08, Escape: 0x1b, Insert: 0x2d, Delete: 0x2e,
  Home: 0x24, End: 0x23, PageUp: 0x21, PageDown: 0x22, ArrowLeft: 0x25, ArrowUp: 0x26, ArrowRight: 0x27, ArrowDown: 0x28,
  Pause: 0x13, ScrollLock: 0x91, PrintScreen: 0x2c,
  MediaPlayPause: 0xb3, MediaTrackNext: 0xb0, MediaTrackPrevious: 0xb1, MediaStop: 0xb2,
  AudioVolumeMute: 0xad, AudioVolumeDown: 0xae, AudioVolumeUp: 0xaf,
  ";": 0xba, "=": 0xbb, ",": 0xbc, "-": 0xbd, ".": 0xbe, "/": 0xbf, "`": 0xc0, "[": 0xdb, "\\": 0xdc, "]": 0xdd, "'": 0xde,
};

export interface Hotkey {
  mods: number;
  vk: number;
}

/** "Ctrl-F7" → RegisterHotKey's modifiers and key; null for chords ("Ctrl-k Ctrl-d") and keys it can't take. */
export function hotkeyOf(stroke: string): Hotkey | null {
  if (!stroke || /\s/.test(stroke.trim())) return null;
  const parts = stroke.split(/-(?!$)/);
  const key = parts.pop() ?? "";
  let mods = 0;
  for (const p of parts) {
    const m = MOD[p as keyof typeof MOD];
    if (!m) return null;
    mods |= m;
  }
  let vk: number | undefined;
  const f = /^F([1-9]|1\d|2[0-4])$/.exec(key);
  if (f) vk = 0x6f + Number(f[1]);
  else if (/^[a-z]$/i.test(key)) vk = key.toUpperCase().charCodeAt(0);
  else if (/^[0-9]$/.test(key)) vk = key.charCodeAt(0);
  else vk = NAMED[key];
  if (vk === undefined) return null;
  // Taken system-wide, a letter, digit, arrow or the like without Ctrl/Alt/Win would stop it
  // working in every other program: only keys nobody types with go alone (F-keys, media keys).
  if (!(mods & (MOD.Ctrl | MOD.Alt | MOD.Meta)) && !/^(F\d+|Media\w+|AudioVolume\w+|Pause|ScrollLock)$/.test(key)) return null;
  return { mods, vk };
}

/** Commands whose keys may repeat while held (the rest fire once per press). */
const REPEATS = new Set(["musicVolumeDown", "musicVolumeUp"]);

interface Claim {
  keys: Record<string, string>;
  playing: boolean;
  /** When it last started playing (0 = never), and when it was last used. */
  played: number;
  used: number;
}

export interface GlobalKeysResult {
  /** This window gets the presses. */
  active: boolean;
  /** Commands whose key another program already has (they still work inside Notes). */
  taken: string[];
  /** Commands whose key can't be made system-wide (a chord, or a plain letter). */
  unsupported: string[];
}

export interface GlobalKeysOptions {
  /** notes-hotkeys.exe, or null where there isn't one (not Windows, or not built). */
  helper: string | null;
  /** Send a press to a window; false if it has gone. */
  send(client: string, command: string): boolean;
  /** Tests: start something else in place of the helper. */
  spawnHelper?: (file: string) => ChildProcess;
}

export class GlobalKeys {
  private readonly opts: GlobalKeysOptions;
  private readonly claims = new Map<string, Claim>();
  private seq = 0;
  private proc: ChildProcess | null = null;
  /** What the helper has now: id → command, for the target window. */
  private ids = new Map<number, string>();
  private target: string | null = null;
  private registered = "";
  private taken = new Set<string>();
  /** Waiting for the helper's answers to the last list sent. */
  private waiting: { left: Set<number>; done: () => void } | null = null;

  constructor(opts: GlobalKeysOptions) {
    this.opts = opts;
  }

  get available(): boolean {
    return this.opts.helper !== null;
  }

  /** A window wants these keys (command → stroke) system-wide; empty = none. */
  /**
   * A window wants these keys (command → stroke) system-wide; empty = none. `used`: it was
   * just used (focused), which counts when no window has played yet.
   */
  async claim(client: string, keys: Record<string, string>, playing: boolean, used = false): Promise<GlobalKeysResult> {
    const was = this.claims.get(client);
    if (!Object.keys(keys).length) this.claims.delete(client);
    else {
      this.claims.set(client, {
        keys,
        playing,
        played: playing && !was?.playing ? ++this.seq : (was?.played ?? 0),
        used: used || !was ? ++this.seq : was.used,
      });
    }
    await this.apply();
    const own = this.claims.get(client);
    const unsupported = own ? Object.entries(own.keys).filter(([, s]) => !hotkeyOf(s)).map(([c]) => c) : [];
    return { active: this.target === client, taken: this.target === client ? [...this.taken] : [], unsupported };
  }

  /** A window closed. */
  release(client: string): void {
    if (this.claims.delete(client)) void this.apply();
  }

  stop(): void {
    this.claims.clear();
    this.proc?.stdin?.end();
    this.proc = null;
  }

  /**
   * The window to get presses: one that's playing (the latest to start); else the one
   * that played last (so pausing with F8 and pressing it again resumes the same window,
   * even after using another); else, before any has played, the latest used.
   */
  private pick(): string | null {
    const all = [...this.claims];
    const playing = all.filter(([, c]) => c.playing).sort((a, b) => b[1].played - a[1].played);
    if (playing.length) return playing[0][0];
    all.sort((a, b) => b[1].played - a[1].played || b[1].used - a[1].used);
    return all[0]?.[0] ?? null;
  }

  private async apply(): Promise<void> {
    if (!this.opts.helper) return;
    this.target = this.pick();
    const keys = this.target ? this.claims.get(this.target)!.keys : {};
    const ids = new Map<number, string>();
    const items: string[] = [];
    let n = 0;
    for (const [command, stroke] of Object.entries(keys)) {
      const k = hotkeyOf(stroke);
      if (!k) continue;
      ids.set(++n, command);
      items.push(`${n}:${k.mods}:${k.vk}${REPEATS.has(command) ? ":r" : ""}`);
    }
    const line = `keys${items.length ? " " + items.join(",") : ""}`;
    if (line === this.registered && (this.proc || !items.length)) return;
    this.registered = line;
    this.ids = ids;
    this.taken = new Set();
    if (!items.length) {
      this.proc?.stdin?.end(); // nothing to listen for: let it go
      this.proc = null;
      return;
    }
    const proc = this.start();
    if (!proc) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => done(), 1500);
      const done = () => {
        clearTimeout(timer);
        if (this.waiting?.done === done) this.waiting = null;
        resolve();
      };
      this.waiting?.done();
      this.waiting = { left: new Set(ids.keys()), done };
      proc.stdin?.write(line + "\n");
    });
  }

  private start(): ChildProcess | null {
    if (this.proc) return this.proc;
    const file = this.opts.helper!;
    let proc: ChildProcess;
    try {
      proc = this.opts.spawnHelper ? this.opts.spawnHelper(file) : spawn(file, [], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    } catch {
      return null;
    }
    this.proc = proc;
    proc.on("error", () => undefined);
    proc.stdin?.on("error", () => undefined);
    proc.on("exit", () => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.registered = ""; // re-register on the next claim
      this.waiting?.done();
    });
    readline.createInterface({ input: proc.stdout! }).on("line", (l) => this.onLine(l));
    return proc;
  }

  private onLine(line: string): void {
    const m = /^(ok|taken|press) (\d+)$/.exec(line.trim());
    if (!m) return;
    const id = Number(m[2]);
    const command = this.ids.get(id);
    if (!command) return;
    if (m[1] === "press") {
      if (this.target && !this.opts.send(this.target, command)) this.release(this.target);
      return;
    }
    if (m[1] === "taken") this.taken.add(command);
    const w = this.waiting;
    if (w) {
      w.left.delete(id);
      if (!w.left.size) w.done();
    }
  }
}
