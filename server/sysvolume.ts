// The computer's own volume, so the players can pause when it is turned right
// down or muted (Appearance → "Pause when the volume is turned to 0"). A page
// can't see the system volume, so the server watches it, and only while some
// window asks (one that is playing): nothing runs while nothing plays.
//
// How it's read:
//   Windows  notes-volume.exe (desktop/windows/NotesVolume.cs), which prints
//            "<level 0-1> <muted 0|1>" whenever the default output changes.
//   Linux    wpctl (PipeWire), else pactl (PulseAudio), else amixer (ALSA): once when a
//            window starts playing, then whenever `pactl subscribe` says the output changed;
//            where there is no pactl (or nothing for it to talk to), once a second.
//   macOS    osascript "get volume settings", once a second.
// Anything that fails (no audio tools, no sound card) just means no readings:
// the players then only pause for their own volume.

import { execFile, spawn, type ChildProcess } from "node:child_process";
import readline from "node:readline";
import { log } from "./log.ts";

export interface VolumeReading {
  /** 0 to 1. */
  level: number;
  muted: boolean;
}

/** Silent: muted, or the level at 0 (under half a percent, as sliders round). */
export function isSilent(r: VolumeReading): boolean {
  return r.muted || r.level < 0.005;
}

/** `wpctl get-volume @DEFAULT_AUDIO_SINK@`: "Volume: 0.40" or "Volume: 0.40 [MUTED]". */
export function parseWpctl(out: string): VolumeReading | null {
  const m = /Volume:\s*([\d.]+)(.*)/.exec(out);
  if (!m) return null;
  return { level: Math.min(1, Number(m[1])), muted: /\[MUTED\]/i.test(m[2]) };
}

/** `pactl get-sink-volume @DEFAULT_SINK@` and `pactl get-sink-mute @DEFAULT_SINK@` ("Mute: yes"). */
export function parsePactl(volume: string, mute: string): VolumeReading | null {
  const pcts = [...volume.matchAll(/(\d+)%/g)].map((m) => Number(m[1]));
  if (!pcts.length) return null;
  return { level: Math.min(1, Math.max(...pcts) / 100), muted: /Mute:\s*yes/i.test(mute) };
}

/** `amixer get Master`: "Front Left: Playback 40 [62%] [-12.00dB] [on]" per channel; [off] = muted. */
export function parseAmixer(out: string): VolumeReading | null {
  const chans = [...out.matchAll(/\[(\d+)%\](?:.*?\[(on|off)\])?/g)];
  if (!chans.length) return null;
  const level = Math.max(...chans.map((m) => Number(m[1]))) / 100;
  const switches = chans.map((m) => m[2]).filter(Boolean);
  return { level: Math.min(1, level), muted: switches.length > 0 && switches.every((s) => s === "off") };
}

/** `osascript -e "get volume settings"`: "output volume:50, input volume:75, alert volume:100, output muted:false". */
export function parseOsascript(out: string): VolumeReading | null {
  const v = /output volume:\s*(\d+)/.exec(out);
  const muted = /output muted:\s*true/.test(out);
  // "output volume:missing value" (an output with no volume, e.g. some HDMI): only mute counts.
  if (!v) return /output volume:/.test(out) ? { level: 1, muted } : null;
  return { level: Math.min(1, Number(v[1]) / 100), muted };
}

/** A helper line: "<level> <muted>", e.g. "0.42 0" or "0 1". */
export function parseHelperLine(line: string): VolumeReading | null {
  const m = /^\s*([\d.]+)\s+([01])\s*$/.exec(line);
  return m ? { level: Math.min(1, Number(m[1])), muted: m[2] === "1" } : null;
}

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(file, args, { timeout: 3000, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(String(stdout)))),
  );
}

type Reader = () => Promise<VolumeReading | null>;

/** The ways to read the volume on this OS, best first (Linux: the first that works is kept). */
export function platformReaders(platform: NodeJS.Platform = process.platform): Reader[] {
  if (platform === "darwin") return [async () => parseOsascript(await run("osascript", ["-e", "get volume settings"]))];
  if (platform === "win32") return []; // the helper
  return [
    async () => parseWpctl(await run("wpctl", ["get-volume", "@DEFAULT_AUDIO_SINK@"])),
    async () => {
      const [v, m] = await Promise.all([run("pactl", ["get-sink-volume", "@DEFAULT_SINK@"]), run("pactl", ["get-sink-mute", "@DEFAULT_SINK@"])]);
      return parsePactl(v, m);
    },
    async () => parseAmixer(await run("amixer", ["get", "Master"])),
  ];
}

/**
 * A line of `pactl subscribe` ("Event 'change' on sink #53") that can mean another volume or mute:
 * a sink changed, came or went, the server changed (another default output), or a card did
 * (another profile). Streams (sink-input: every song), sources and clients don't.
 */
export function isOutputEvent(line: string): boolean {
  return /^Event '\w+' on (sink|server|card) #\d+/.test(line);
}

/** After an event, how long to wait before reading (the volume keys send a burst of them). */
const EVENT_SETTLE_MS = 50;

/**
 * This OS's change events, if any: Linux with PulseAudio or PipeWire's pipewire-pulse has
 * `pactl subscribe` (it needs the `pactl` program: pulseaudio-utils). Not there, or nothing
 * to connect to: it fails when started and the volume is polled as before.
 */
export function platformSubscribe(platform: NodeJS.Platform = process.platform): (() => ChildProcess) | null {
  if (platform === "darwin" || platform === "win32") return null;
  // English lines whatever the computer's language.
  return () => spawn("pactl", ["subscribe"], { stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C", LANG: "C" } });
}

export interface SystemVolumeOptions {
  /** Silent or not, when that changes (and the first reading after watching starts). */
  onChange(silent: boolean): void;
  /** Windows: notes-volume.exe, or null where there isn't one. A helper is used instead of `readers`. */
  helper?: string | null;
  /** Polled readers (Linux, macOS); default: this OS's. */
  readers?: Reader[];
  /** How often to poll, ms (where there are no change events). */
  interval?: number;
  /**
   * Starts a program that prints a line per audio change (`pactl subscribe`): the volume is then
   * read when it says the output changed, not every `interval`. null: none. Default: this OS's.
   */
  subscribe?: (() => ChildProcess) | null;
  /** Tests: start something else in place of the helper. */
  spawnHelper?: (file: string) => ChildProcess;
  /** A helper that dies while a window watches is started again after this long (ms), doubling each time it dies without a reading. */
  restartMs?: number;
}

/** How many times in a row a dying helper is started again before it's left until the next play. */
const HELPER_RETRIES = 5;

export class SystemVolume {
  private readonly opts: SystemVolumeOptions;
  private readonly readers: Reader[];
  /** Which reader worked (index), once one has; -1 = still trying them in turn. */
  private working = -1;
  /** Every reader failed when tried: don't keep spawning them. */
  private dead = false;
  private readonly watchers = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private proc: ChildProcess | null = null;
  /** Set while a helper that died waits to be started again. */
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  /** Times the helper has died in a row without giving a reading. */
  private helperDeaths = 0;
  private polling = false;
  /** Raised on each start and stop, so a poll left over from before a stop ends quietly. */
  private gen = 0;
  /** Starts the change-event source (`pactl subscribe`); null: none here, the volume is polled. */
  private subscribe: (() => ChildProcess) | null;
  /** The event source while it runs (only while a window watches). */
  private events: ChildProcess | null = null;
  /** It couldn't be had this time: polling until the next stop(). */
  private noEvents = false;
  /** The start (`gen`) whose reading is being taken now, or -1. */
  private busy = -1;
  /** An event arrived during that reading: take another after it. */
  private again = false;
  /** The last state sent; null = not known (not watching, or no reading yet). */
  silent: boolean | null = null;

  constructor(opts: SystemVolumeOptions) {
    this.opts = opts;
    this.readers = opts.helper ? [] : (opts.readers ?? platformReaders());
    // Given readers (tests) come with their own event source or none; this OS's readers with this OS's.
    this.subscribe = opts.helper ? null : opts.subscribe !== undefined ? opts.subscribe : opts.readers ? null : platformSubscribe();
  }

  /** There is some way to read the volume here (it may still fail when tried). */
  get available(): boolean {
    return !!this.opts.helper || (this.readers.length > 0 && !this.dead);
  }

  /** A window wants the volume watched (it is playing), or no longer does. The state now, if known. */
  watch(client: string, on: boolean): boolean | null {
    if (on) this.watchers.add(client);
    else this.watchers.delete(client);
    if (this.watchers.size) this.start();
    else this.stop();
    return this.silent;
  }

  /** A window closed. */
  release(client: string): void {
    if (this.watchers.delete(client) && !this.watchers.size) this.stop();
  }

  stop(): void {
    this.watchers.clear();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.polling = false;
    this.gen++;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.helperDeaths = 0;
    this.busy = -1;
    this.again = false;
    this.noEvents = false;
    const e = this.events;
    this.events = null;
    e?.kill();
    const p = this.proc;
    this.proc = null;
    if (p) {
      // Closing its stdin ends the helper. Killed only if it's still there in a moment: killing it
      // straight away cut off its own clean exit (the UI tests' stand-in never got to log "stopped").
      p.stdin?.end();
      const kill = setTimeout(() => p.kill(), 2000);
      kill.unref();
      p.once("exit", () => clearTimeout(kill));
    }
    this.silent = null;
  }

  private reading(r: VolumeReading | null): void {
    if (!r || !this.watchers.size) return;
    const silent = isSilent(r);
    if (silent === this.silent) return;
    this.silent = silent;
    this.opts.onChange(silent);
  }

  private start(): void {
    if (this.opts.helper) {
      // One running, or one that died and is waiting its turn to be started again.
      if (!this.proc && !this.restartTimer) this.startHelper(this.opts.helper);
      return;
    }
    if (this.polling || this.dead) return;
    this.polling = true;
    void this.poll(++this.gen);
  }

  private startHelper(file: string): void {
    const p = this.opts.spawnHelper ? this.opts.spawnHelper(file) : spawn(file, [], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    this.proc = p;
    let gone = false;
    // It ended (or couldn't be started: missing, blocked). If that wasn't stop()'s doing and a window
    // is still playing, start it again: left alone, pause at 0 was off until the next pause or play.
    // Each death without a reading in between doubles the wait, and after a few it is left alone.
    const died = (why: string) => {
      if (gone) return;
      gone = true;
      if (this.proc !== p) return; // stop() took it
      this.proc = null;
      if (!this.watchers.size) return;
      if (this.helperDeaths >= HELPER_RETRIES) {
        log("volume", `the volume helper keeps stopping (${why}): left until something plays again`);
        return;
      }
      const delay = (this.opts.restartMs ?? 1000) * 2 ** this.helperDeaths++;
      log("volume", `the volume helper stopped (${why}): starting it again in ${delay} ms`);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (this.watchers.size && !this.proc) this.startHelper(file);
      }, delay);
      this.restartTimer.unref();
    };
    p.on("error", (err) => died(err.message));
    p.stdin?.on("error", () => undefined); // it died: EPIPE when stdin is closed
    p.on("exit", (code, signal) => died(signal ?? `code ${code}`));
    readline.createInterface({ input: p.stdout! }).on("line", (line) => {
      if (this.proc !== p) return;
      const r = parseHelperLine(line);
      if (r) this.helperDeaths = 0; // it works
      this.reading(r);
    });
  }

  /** Read the volume once; then wait for a change event where there are any, else read again in a while. */
  private async poll(gen: number): Promise<void> {
    if (gen !== this.gen) return;
    this.busy = gen;
    let r: VolumeReading | null = null;
    if (this.working >= 0) r = await this.readers[this.working]().catch(() => null);
    else {
      for (let i = 0; i < this.readers.length && !r; i++) {
        r = await this.readers[i]().catch(() => null);
        if (r) this.working = i;
      }
      if (gen === this.gen && !r) {
        // Nothing here can read it (no audio tools): give up until the server restarts.
        this.busy = -1;
        this.dead = true;
        this.polling = false;
        return;
      }
    }
    if (gen !== this.gen) return; // stopped (and maybe started again) meanwhile: that start has its own
    this.busy = -1;
    this.reading(r);
    // A reading that failed is tried again after the interval, events or not.
    if (r && this.listen(gen)) {
      // Event-driven from here on. One that came while this reading was being taken may be newer than it.
      if (this.again) this.readSoon(gen);
      return;
    }
    this.timer = setTimeout(() => void this.poll(gen), this.opts.interval ?? 1000);
  }

  /**
   * Have the audio server say when the output changes (`pactl subscribe`), so the volume is read
   * then and not once a second. False where that can't be had: the caller polls instead.
   */
  private listen(gen: number): boolean {
    if (!this.subscribe || this.noEvents) return false;
    if (this.events) return true;
    let p: ChildProcess;
    try {
      p = this.subscribe();
    } catch {
      this.noEvents = true;
      return false;
    }
    this.events = p;
    let over = false;
    // It ended by itself (no PulseAudio to talk to, or the audio server restarted), or isn't installed.
    const lost = (missing: boolean) => {
      if (over) return;
      over = true;
      if (this.events !== p) return; // stop() took it
      this.events = null;
      this.noEvents = true; // poll for the rest of this play; stop() lets the next one try again
      if (missing) this.subscribe = null; // not installed: don't look for it at every play
      log("volume", missing ? "no pactl on this computer: the volume is read once a second while something plays (pulseaudio-utils has pactl)" : "pactl subscribe stopped: the volume is read once a second until playing stops");
      if (gen === this.gen && this.busy !== gen && !this.timer) void this.poll(gen);
    };
    p.on("error", (err: NodeJS.ErrnoException) => lost(err.code === "ENOENT"));
    p.on("exit", () => lost(false));
    readline.createInterface({ input: p.stdout! }).on("line", (line) => {
      if (this.events === p && gen === this.gen && isOutputEvent(line)) this.readSoon(gen);
    });
    return true;
  }

  /** An event says the output changed: read the volume in a moment (a burst of events is one reading). */
  private readSoon(gen: number): void {
    this.again = false;
    if (this.timer) return;
    if (this.busy === gen) {
      this.again = true;
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.poll(gen);
    }, EVENT_SETTLE_MS);
  }
}
