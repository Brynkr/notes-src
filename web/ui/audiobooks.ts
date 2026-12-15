// The audiobook player add-on (desktop only), loaded on demand when it's switched
// on in Appearance. Built like the podcast player (web/ui/podcasts.ts), with which
// it shares icons, time formats and the speed and sleep controls (playerparts.ts):
//   BookPlayer  an <audio> element playing one part (file) of a book at a time:
//               carries on where you left off, chapters, skip back and forward,
//               speed, sleep timer, media keys
//   BookBar     the playing bar, in the sidebar, the status bar or full width
//   BookView    over the panes: the library (covers or a list, books in progress
//               first) and a page for each book with its chapters
// The server (server/audiobooks.ts) finds the books in the folders chosen here,
// reads their chapters, serves the audio and keeps where you got to.

import type { AudiobookDto, AudiobookLibraryDto, AudiobookStateDto } from "../../shared/types.ts";
import type { Appearance } from "../appearance/prefs.ts";
import { api } from "../api.ts";
import { hasNativeFolderPicker, pickFoldersNatively } from "../native.ts";
import { h, icons, toast } from "./dom.ts";
import { formatLength, formatTime, ICONS, showSleep, skipIcon, sleepSelect, SPEEDS, speedSelect, type Sleeper } from "./playerparts.ts";

const STORE = "notes-app:audiobooks:v1";
/** Saved to the server this often while playing (and on pause, seeking and closing). */
const SAVE_EVERY = 10_000;
/** Previous chapter, this far into one: back to its start rather than the one before. */
const RESTART_AFTER = 3;

const filled = (d: string) => `<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" stroke="none" aria-hidden="true">${d}</svg>`;
const PREV = filled('<path d="M13 3.6v8.8L6.2 8z"/><rect x="3" y="3.6" width="2" height="8.8" rx=".7"/>');
const NEXT = filled('<path d="M3 3.6v8.8L9.8 8z"/><rect x="11" y="3.6" width="2" height="8.8" rx=".7"/>');

const baseName = (folder: string) => folder.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || folder;
/** The same folder? (Windows paths ignore case and the slash's direction.) */
const samePath = (a: string, b: string) => {
  const norm = (p: string) => (/^[a-z]:[\\/]/i.test(p) ? p.replace(/\//g, "\\").toLowerCase() : p).replace(/[\\/]+$/, "");
  return norm(a) === norm(b);
};

/** A book's picture, with a book while it loads or when there's none. */
function art(b: AudiobookDto | null, cls: string): HTMLElement {
  const box = h("span", { class: `pod-art book-art ${cls}`, html: icons.book });
  if (b?.cover) {
    const img = h("img", { src: `/api/audiobooks/cover?id=${encodeURIComponent(b.id)}&v=${encodeURIComponent(b.cover)}`, alt: "", loading: "lazy", decoding: "async" }) as HTMLImageElement;
    img.addEventListener("error", () => img.remove());
    box.append(img);
  }
  return box;
}

// --- the player ---------------------------------------------------------------------------------

interface Saved {
  /** The book in the bar (a copy without its chapters, so the bar shows it before the library loads). */
  book: AudiobookDto | null;
  part: number;
  position: number;
  /** When the place last changed here (listening, skipping): newer ones from other windows win. */
  movedAt: number;
  volume: number;
  muted: boolean;
  speed: number;
  hidden: boolean;
}

export type Change = "time" | "state";

export class BookPlayer implements Sleeper {
  readonly audio = new Audio();
  lib: AudiobookLibraryDto = { version: 0, folders: [], missing: [], scanning: false, books: [], state: {} };
  private byId = new Map<string, AudiobookDto>();
  current: AudiobookDto | null = null;
  /** Which of the book's files is loaded (or will be). */
  part = 0;
  speed = 1;
  hidden = false;
  back = 15;
  forward = 30;
  /** Sleep timer: pause at this time (ms), or at the end of the chapter. */
  sleepAt: number | null = null;
  sleepAtEnd = false;
  /** The chapter the "end of chapter" timer is waiting out (-2: not looked at yet). */
  private sleepChapter = -2;
  private sleepTimer: ReturnType<typeof setInterval> | null = null;
  private listeners: ((kind: Change) => void)[] = [];
  /** Before the audio has loaded, the place lives here (see PodcastPlayer.loaded: a time set earlier outlives a change of src). */
  private restorePosition = 0;
  private movedAt = 0;
  private lastServerSave = 0;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** Playing was asked for (so a failure to load is worth saying). */
  private wanted = false;
  /** This player's entry in the OS's media controls, while it has them. */
  private meta: MediaMetadata | null = null;
  /** Bumped when anything the library's rows show changes (the library, positions from elsewhere, finished marks). */
  rev = 0;

  constructor() {
    this.audio.preload = "metadata";
    const s = this.restore();
    this.current = s.book;
    this.part = s.part;
    this.audio.volume = s.volume;
    this.audio.muted = s.muted;
    this.speed = s.speed;
    this.hidden = s.hidden;
    this.restorePosition = s.position;
    this.movedAt = s.movedAt;
    for (const ev of ["play", "pause", "volumechange", "loadedmetadata", "durationchange", "ratechange", "waiting", "canplay", "playing", "emptied"]) this.audio.addEventListener(ev, () => this.changed());
    this.audio.addEventListener("play", () => this.setupMediaSession());
    this.audio.addEventListener("pause", () => this.saveToServer());
    this.audio.addEventListener("seeked", () => {
      this.movedAt = Date.now();
      this.saveToServer();
    });
    this.audio.addEventListener("timeupdate", () => {
      if (this.playing) this.movedAt = Date.now();
      if (this.sleepAtEnd && this.playing) this.watchChapterEnd();
      this.emit("time");
      this.saveSoon();
      if (this.playing && Date.now() - this.lastServerSave > SAVE_EVERY) this.saveToServer();
    });
    this.audio.addEventListener("ended", () => this.onEnded());
    this.audio.addEventListener("error", () => this.onError());
    this.audio.addEventListener("loadedmetadata", () => {
      this.audio.playbackRate = this.speed;
      if (this.restorePosition && this.restorePosition < this.audio.duration - 1) this.audio.currentTime = this.restorePosition;
      this.restorePosition = 0;
    });
    // The saved book isn't loaded until it's played: nothing is fetched at start-up.
    addEventListener("pagehide", this.onPageHide);
  }

  private readonly onPageHide = () => {
    this.save();
    const at = this.place();
    if (at) void api.audiobookProgress(at.id, at, true).catch(() => undefined);
  };

  onChange(fn: (kind: Change) => void): () => void {
    this.listeners.push(fn);
    return () => (this.listeners = this.listeners.filter((f) => f !== fn));
  }

  private emit(kind: Change = "state"): void {
    for (const fn of this.listeners) fn(kind);
  }

  private changed(): void {
    this.emit();
    this.updateMediaSession();
    this.saveSoon();
  }

  get playing(): boolean {
    return !this.audio.paused && !this.audio.ended;
  }

  private loaded(): boolean {
    return this.audio.readyState >= HTMLMediaElement.HAVE_METADATA;
  }

  /** Playing was asked for, but there isn't enough audio yet. */
  get loading(): boolean {
    return this.wanted && !this.audio.paused && !this.audio.ended && this.audio.readyState < HTMLMediaElement.HAVE_FUTURE_DATA;
  }

  get starting(): boolean {
    return this.loading && !this.loaded();
  }

  // --- where it is ------------------------------------------------------------------------------

  /** Seconds into the part that's loaded (before it has loaded: where it was left, or skipped to). */
  position(): number {
    return this.loaded() ? this.audio.currentTime || 0 : this.restorePosition;
  }

  /** A part's length: the loaded one's from the audio itself, the others' as the server read them. */
  partDuration(i = this.part): number | null {
    const d = this.audio.duration;
    if (i === this.part && this.loaded() && Number.isFinite(d) && d > 0) return d;
    return this.current?.parts[i] ?? null;
  }

  /** Seconds from the start of the book to the start of part `i` (null: an earlier part's length isn't known). */
  private offset(i: number): number | null {
    let t = 0;
    for (let k = 0; k < i; k++) {
      const d = this.partDuration(k);
      if (d === null) return null;
      t += d;
    }
    return t;
  }

  /** The whole book's length, and how far into it this is (null: some part's length isn't known). */
  bookDuration(): number | null {
    return this.current ? this.offset(this.current.parts.length) : null;
  }

  bookPosition(): number | null {
    const o = this.offset(this.part);
    return o === null ? null : o + this.position();
  }

  /** Which chapter this is: the last one that has started (-1: none, or a book with no chapters). */
  chapterIndex(): number {
    const cs = this.current?.chapters ?? [];
    const pos = this.position() + 0.3;
    let at = -1;
    for (let i = 0; i < cs.length; i++) {
      if (cs[i].part < this.part || (cs[i].part === this.part && cs[i].start <= pos)) at = i;
      else break;
    }
    return at;
  }

  /** A chapter's length (null: its part's length isn't known). */
  chapterLength(i: number): number | null {
    const cs = this.current?.chapters ?? [];
    const c = cs[i];
    if (!c) return null;
    const end = cs[i + 1]?.part === c.part ? cs[i + 1].start : this.partDuration(c.part);
    return end === null ? null : Math.max(0, end - c.start);
  }

  /** What the bar's slider covers: this chapter, else the part that's loaded (for a book in one file with no chapters, all of it). */
  range(): { start: number; end: number | null } {
    const cs = this.current?.chapters ?? [];
    const i = cs.length > 1 ? this.chapterIndex() : -1;
    if (i < 0 || cs[i].part !== this.part) return { start: 0, end: this.partDuration() };
    return { start: cs[i].start, end: cs[i + 1]?.part === this.part ? cs[i + 1].start : this.partDuration() };
  }

  // --- the library ------------------------------------------------------------------------------

  setLibrary(lib: AudiobookLibraryDto): void {
    this.lib = lib;
    this.byId = new Map(lib.books.map((b) => [b.id, b]));
    const now = this.current && this.byId.get(this.current.id);
    if (now) {
      // Fresh, and with its chapters (the saved copy has none).
      this.current = now;
      this.part = Math.min(this.part, now.parts.length - 1);
      this.carryOn(lib.state[now.id]);
    } else if (this.current && !lib.scanning && !this.playing) {
      // Its folder was taken out of the library (or it's gone): nothing to carry on with.
      this.current = null;
      this.unload();
    }
    this.rev++;
    this.changed();
  }

  book(id: string): AudiobookDto | undefined {
    return this.byId.get(id);
  }

  state(id: string): AudiobookStateDto | undefined {
    return this.lib.state[id];
  }

  /**
   * The book in the bar was listened to further (or finished) in another window
   * since its place last changed here: carry on from there. Not while it's playing here.
   */
  private carryOn(st: AudiobookStateDto | undefined): void {
    if (!st || !this.current || this.playing || st.at <= this.movedAt) return;
    const to = st.finished ? { part: 0, pos: 0 } : st;
    if (to.part === this.part && Math.abs(to.pos - this.position()) < 2) return;
    this.moveTo(to.part, to.pos);
    this.movedAt = st.at;
    this.save();
  }

  /** Where a book got to, from another window (or this one, echoed back). */
  progressFrom(id: string, st: AudiobookStateDto): void {
    if (this.current?.id === id && this.playing) return;
    if (!st.finished && !st.part && !st.pos) delete this.lib.state[id];
    else this.lib.state[id] = st;
    if (this.current?.id === id) this.carryOn(st);
    this.rev++;
    this.emit();
  }

  // --- playing ------------------------------------------------------------------------------------

  /** Play a book: from where it got to (or `at`). The one in the bar, with no place given: play/pause. */
  play(b: AudiobookDto, at?: { part: number; pos: number }): void {
    if (this.current?.id === b.id && !at) return this.toggle();
    if (this.current && this.current.id !== b.id) this.saveToServer();
    const st = this.lib.state[b.id];
    const from = at ?? (st && !st.finished ? st : { part: 0, pos: 0 });
    this.load(b, from.part, from.pos, true);
  }

  private load(b: AudiobookDto, part: number, pos: number, play: boolean): void {
    this.current = b;
    this.part = Math.max(0, Math.min(part, b.parts.length - 1));
    this.sleepChapter = -2;
    const src = `/api/audiobooks/file?id=${encodeURIComponent(b.id)}&part=${this.part}`;
    if (this.audio.getAttribute("src") !== src) {
      this.audio.src = src;
      this.restorePosition = Math.max(0, pos);
    } else this.seek(pos);
    this.audio.playbackRate = this.speed;
    if (play) {
      this.hidden = false;
      this.startPlaying();
    }
    this.changed();
  }

  private unload(): void {
    this.audio.removeAttribute("src");
    this.audio.load();
    this.restorePosition = 0;
  }

  private startPlaying(): void {
    this.wanted = true;
    void this.audio.play().catch(() => undefined);
  }

  toggle(): void {
    const b = this.current;
    if (!b) return;
    if (!this.audio.paused) return this.audio.pause();
    this.hidden = false;
    if (!this.audio.getAttribute("src")) this.load(b, this.part, this.restorePosition, true);
    else this.startPlaying();
  }

  pause(): void {
    this.audio.pause();
  }

  /** To a place in the book without playing: another part isn't fetched until it's played. */
  private moveTo(part: number, pos: number): void {
    if (part === this.part && this.audio.getAttribute("src")) return this.seek(pos);
    if (this.audio.getAttribute("src")) this.unload();
    this.part = Math.max(0, Math.min(part, (this.current?.parts.length ?? 1) - 1));
    this.restorePosition = Math.max(0, pos);
    this.sleepChapter = -2;
    this.changed();
  }

  /** To a place in the book, playing on if it was. */
  private go(part: number, pos: number, play = this.playing): void {
    if (!this.current) return;
    if (!play) this.moveTo(part, pos);
    else if (part === this.part && this.audio.getAttribute("src")) {
      this.seek(pos);
      if (this.audio.paused) this.startPlaying();
    } else this.load(this.current, part, pos, true);
    this.movedAt = Date.now();
    if (!play) this.saveToServer();
  }

  /** Back or forward by seconds, into the part before or after when it runs off this one's end. */
  skip(seconds: number): void {
    const b = this.current;
    if (!b) return;
    const to = this.position() + seconds;
    const dur = this.partDuration();
    if (to < 0 && this.part > 0) {
      const before = this.partDuration(this.part - 1);
      this.go(this.part - 1, before === null ? 0 : Math.max(0, before + to));
    } else if (dur !== null && to > dur - 0.5 && this.part < b.parts.length - 1) this.go(this.part + 1, Math.max(0, to - dur));
    else this.seek(to);
  }

  /** To a place in the part that's loaded. */
  seek(seconds: number): void {
    if (!Number.isFinite(seconds)) return;
    this.sleepChapter = -2;
    if (!this.loaded()) {
      const d = this.partDuration();
      this.restorePosition = Math.max(0, d ? Math.min(seconds, d - 0.5) : seconds);
      this.movedAt = Date.now();
      this.emit("time");
      this.saveSoon();
      return;
    }
    const d = this.audio.duration;
    this.audio.currentTime = Math.max(0, Number.isFinite(d) ? Math.min(seconds, d - 0.5) : seconds);
    this.emit("time");
  }

  /** To the start of a chapter (`play`: start playing; otherwise it plays on only if it was). */
  toChapter(i: number, play?: boolean): void {
    const c = this.current?.chapters[i];
    if (c) this.go(c.part, c.start, play);
  }

  /** The next chapter; with no chapters, the next part. */
  nextChapter(): void {
    const b = this.current;
    if (!b) return;
    if (b.chapters.length) this.toChapter(this.chapterIndex() + 1);
    else if (this.part < b.parts.length - 1) this.go(this.part + 1, 0);
  }

  /** The start of this chapter; from its first moments, the one before. */
  prevChapter(): void {
    const b = this.current;
    if (!b) return;
    const i = this.chapterIndex();
    const c = b.chapters[i];
    if (!c) return this.go(this.position() > RESTART_AFTER || !this.part ? this.part : this.part - 1, 0);
    const into = c.part === this.part ? this.position() - c.start : RESTART_AFTER + 1;
    this.toChapter(into > RESTART_AFTER || i === 0 ? i : i - 1);
  }

  setSpeed(s: number): void {
    this.speed = Math.max(0.5, Math.min(3, s));
    this.audio.playbackRate = this.speed;
    this.changed();
  }

  setVolume(v: number): void {
    this.audio.volume = Math.max(0, Math.min(1, v));
    if (v > 0) this.audio.muted = false;
  }

  /** Volume up or down by `by` (0.025 = 2.5%); the new volume in percent. */
  nudgeVolume(by: number): number {
    const from = this.audio.muted ? 0 : this.audio.volume;
    this.setVolume(Math.round((from + by) * 200) / 200);
    return Math.round((this.audio.muted ? 0 : this.audio.volume) * 200) / 2;
  }

  toggleMute(): void {
    this.audio.muted = !this.audio.muted;
  }

  /** Close the playing bar: pause; it comes back when something is played. */
  dismiss(): void {
    this.audio.pause();
    this.hidden = true;
    this.changed();
  }

  /** Minutes from now (0 = off), or "end" for the end of this chapter. */
  setSleep(v: number | "end"): void {
    if (this.sleepTimer) clearInterval(this.sleepTimer);
    this.sleepTimer = null;
    this.sleepAt = null;
    this.sleepAtEnd = v === "end";
    this.sleepChapter = -2;
    if (typeof v === "number" && v > 0) {
      this.sleepAt = Date.now() + v * 60_000;
      this.sleepTimer = setInterval(() => {
        if (this.sleepAt !== null && Date.now() >= this.sleepAt) {
          this.audio.pause();
          this.setSleep(0);
          toast("Sleep timer: paused.", "info", [], 3000);
        } else this.emit("time");
      }, 1000);
    }
    this.changed();
  }

  /** "End of chapter" inside a file: pause as the next chapter starts. (Skipping about starts the wait again.) */
  private watchChapterEnd(): void {
    const i = this.chapterIndex();
    if (this.sleepChapter === -2) this.sleepChapter = i;
    else if (i > this.sleepChapter) {
      this.audio.pause();
      this.setSleep(0);
      toast("Sleep timer: paused at the end of the chapter.", "info", [], 3000);
    }
  }

  /** A part ended: on to the next; the last one: the book is finished. */
  private onEnded(): void {
    const b = this.current;
    if (!b) return;
    const sleep = this.sleepAtEnd;
    if (sleep) this.setSleep(0);
    if (this.part < b.parts.length - 1) {
      // A part's end is a chapter's end.
      this.load(b, this.part + 1, 0, !sleep);
      this.movedAt = Date.now();
      if (sleep) {
        toast("Sleep timer: paused at the end of the chapter.", "info", [], 3000);
        this.saveToServer();
      }
      return;
    }
    void this.markFinished(b.id, true);
    toast(`Finished “${b.title}”.`, "info", [], 3000);
  }

  private onError(): void {
    if (!this.audio.getAttribute("src") || !this.current || !this.wanted) return;
    this.wanted = false;
    toast(`Couldn't play "${this.current.title}". ${navigator.onLine ? "Its file may have moved: try Rescan in Audiobooks." : "Notes can't be reached."}`, "warn", [], 5000);
    this.emit();
  }

  /** Mark a book finished (it starts from the beginning next time), or not started at all. */
  async markFinished(id: string, finished: boolean): Promise<void> {
    if (finished) this.lib.state[id] = { part: 0, pos: 0, finished: true, at: Date.now() };
    else delete this.lib.state[id];
    if (this.current?.id === id) {
      // The bar goes back to the start with it.
      this.audio.pause();
      this.moveTo(0, 0);
      this.movedAt = Date.now();
    }
    this.rev++;
    this.changed();
    try {
      await api.audiobookProgress(id, finished ? { finished: true } : { part: 0, pos: 0, finished: false });
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  /** Where it is, if that's worth saving: not at the very start or end, and not just where it was left before it loaded. */
  private place(): { id: string; part: number; pos: number; finished: false } | null {
    const b = this.current;
    if (!b) return null;
    const pos = this.position();
    if (!Number.isFinite(pos) || (pos <= 0 && this.part === 0)) return null;
    const st = this.lib.state[b.id];
    if (!this.loaded() && st && !st.finished && st.part === this.part && Math.abs(st.pos - pos) < 1) return null;
    // Not loaded, and finished elsewhere since: the old place here doesn't undo that.
    if (!this.loaded() && st?.finished && st.at > this.movedAt) return null;
    // At the very end, "ended" marks it finished instead.
    const dur = this.partDuration();
    if (this.part === b.parts.length - 1 && dur !== null && pos >= dur - 1) return null;
    return { id: b.id, part: this.part, pos, finished: false };
  }

  /** Where it got to, to the server (which tells other windows). */
  saveToServer(): void {
    const at = this.place();
    if (!at) return;
    this.lastServerSave = Date.now();
    const again = this.lib.state[at.id]?.finished === true;
    this.lib.state[at.id] = { part: at.part, pos: at.pos, finished: false, at: Date.now() };
    void api.audiobookProgress(at.id, at).catch(() => undefined);
    if (again) {
      // Listening to a finished book again: it isn't finished any more, and the library shows that.
      this.rev++;
      this.emit();
    }
  }

  stop(): void {
    this.saveToServer();
    this.save();
    removeEventListener("pagehide", this.onPageHide);
    this.audio.pause();
    this.setSleep(0);
    this.listeners = [];
    if (this.meta && "mediaSession" in navigator && navigator.mediaSession.metadata === this.meta) navigator.mediaSession.metadata = null;
  }

  // --- media keys and the OS's player controls ---------------------------------------------------

  /** Set when playing starts, so whichever player played last gets the media keys. */
  private setupMediaSession(): void {
    if (!("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    const set = (a: MediaSessionAction, fn: MediaSessionActionHandler | null) => {
      try {
        ms.setActionHandler(a, fn);
      } catch {
        /* unsupported */
      }
    };
    set("play", () => void this.audio.play().catch(() => undefined));
    set("pause", () => this.audio.pause());
    set("seekbackward", (d) => this.skip(-(d.seekOffset ?? this.back)));
    set("seekforward", (d) => this.skip(d.seekOffset ?? this.forward));
    set("previoustrack", () => this.prevChapter());
    set("nexttrack", () => this.nextChapter());
    set("seekto", (d) => d.seekTime !== undefined && this.seek(d.seekTime));
    this.updateMediaSession(true);
  }

  private updateMediaSession(force = false): void {
    const b = this.current;
    if (!("mediaSession" in navigator) || !b) return;
    const ms = navigator.mediaSession;
    if (!force && (!this.meta || ms.metadata !== this.meta)) return; // another player has it
    const chapter = b.chapters[this.chapterIndex()]?.title ?? "";
    const title = chapter || b.title;
    if (force || ms.metadata?.title !== title) {
      this.meta = new MediaMetadata({ title, artist: b.author, album: b.title, artwork: b.cover ? [{ src: `${location.origin}/api/audiobooks/cover?id=${encodeURIComponent(b.id)}&v=${encodeURIComponent(b.cover)}` }] : [] });
      ms.metadata = this.meta;
    }
    ms.playbackState = this.playing ? "playing" : "paused";
  }

  // --- this device's own bits (volume, speed, what's in the bar) ---------------------------------

  private restore(): Saved {
    let raw: Partial<Saved> = {};
    try {
      raw = JSON.parse(localStorage.getItem(STORE) ?? "{}") as Partial<Saved>;
    } catch {
      /* defaults */
    }
    const b = raw.book && typeof raw.book === "object" && typeof raw.book.id === "string" && Array.isArray(raw.book.parts) && raw.book.parts.length ? raw.book : null;
    return {
      book: b ? { ...b, chapters: Array.isArray(b.chapters) ? b.chapters : [] } : null,
      part: b && typeof raw.part === "number" && raw.part >= 0 && raw.part < b.parts.length ? Math.floor(raw.part) : 0,
      position: b && typeof raw.position === "number" && raw.position >= 0 ? raw.position : 0,
      movedAt: typeof raw.movedAt === "number" ? raw.movedAt : 0,
      volume: typeof raw.volume === "number" ? Math.max(0, Math.min(1, raw.volume)) : 0.9,
      muted: raw.muted === true,
      speed: typeof raw.speed === "number" && raw.speed >= 0.5 && raw.speed <= 3 ? raw.speed : 1,
      hidden: raw.hidden === true,
    };
  }

  private saveSoon(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, 2000);
  }

  private save(): void {
    const s: Saved = {
      // Without the chapters (a long book has hundreds): they come back with the library.
      book: this.current ? { ...this.current, chapters: [] } : null,
      part: this.part,
      position: this.position(),
      movedAt: this.movedAt,
      volume: this.audio.volume,
      muted: this.audio.muted,
      speed: this.speed,
      hidden: this.hidden,
    };
    try {
      localStorage.setItem(STORE, JSON.stringify(s));
    } catch {
      /* storage full */
    }
  }
}

// --- the playing bar -------------------------------------------------------------------------------

/** "3 hr 12 min left · 41%" for the whole book, at the speed it's playing ("" until every part's length is known). */
function bookLeft(p: BookPlayer): string {
  const dur = p.bookDuration();
  const pos = p.bookPosition();
  if (!dur || pos === null) return "";
  const left = Math.max(0, dur - pos);
  return `${left < 1 ? "The end" : `${formatLength(left / (p.speed || 1)) || "A moment"} left`} · ${Math.min(100, Math.round((pos / dur) * 100))}%`;
}

export class BookBar {
  readonly el: HTMLElement;
  private readonly player: BookPlayer;
  private variant: Appearance["audiobookBar"] = "sidebar";
  private refs: {
    art: HTMLElement;
    artFor: string | null;
    title: HTMLElement;
    sub: HTMLElement;
    play: HTMLButtonElement;
    seek: HTMLInputElement | null;
    progress: HTMLElement | null;
    time: HTMLElement | null;
    left: HTMLElement | null;
    book: HTMLElement | null;
    speed: HTMLSelectElement | null;
    sleep: HTMLSelectElement | null;
    mute: HTMLButtonElement;
    volume: HTMLInputElement;
    back: HTMLButtonElement;
    fwd: HTMLButtonElement;
    prev: HTMLButtonElement;
    next: HTMLButtonElement;
  } | null = null;
  private seeking = false;
  private shown: Record<string, string | boolean> = {};
  private lastTimeUpdate = 0;
  private readonly openView: () => void;
  private readonly openCurrent: () => void;
  /** The bar was closed or came back (the add-on hides its slot). */
  onHidden: (hidden: boolean) => void = () => undefined;

  constructor(player: BookPlayer, openView: () => void, openCurrent: () => void) {
    this.player = player;
    this.openView = openView;
    this.openCurrent = openCurrent;
    this.el = h("div", { class: "now-playing book-bar", role: "region", "aria-label": "Audiobook player" });
    player.onChange((kind) => {
      if (kind === "time" && document.hidden) return;
      if (kind === "time" && document.documentElement.dataset.perf === "on") {
        const now = performance.now();
        if (now - this.lastTimeUpdate < 950) return;
        this.lastTimeUpdate = now;
      }
      this.update();
    });
    document.addEventListener("visibilitychange", this.onVisible);
  }

  private readonly onVisible = () => {
    if (!document.hidden) this.update();
  };

  dispose(): void {
    document.removeEventListener("visibilitychange", this.onVisible);
    this.refs = null;
  }

  setVariant(v: Appearance["audiobookBar"]): void {
    this.variant = v;
    this.build();
  }

  private btn(cls: string, label: string, html: string, run: () => void): HTMLButtonElement {
    return h("button", { class: `icon-btn np-${cls}`, title: label, "aria-label": label, html, onclick: run }) as HTMLButtonElement;
  }

  private build(): void {
    const p = this.player;
    const v = this.variant;
    this.el.className = `now-playing book-bar np-${v}`;
    const title = h("span", { class: "np-title" });
    const sub = h("span", { class: "np-artist" });
    const play = this.btn("play", "Play", ICONS.play, () => (p.current ? p.toggle() : this.openView())); // nothing chosen yet: the library
    const back = this.btn("back pod-skip", "", "", () => p.skip(-p.back));
    const fwd = this.btn("fwd pod-skip", "", "", () => p.skip(p.forward));
    const prev = this.btn("prev book-chapter-prev", "Previous chapter", PREV, () => p.prevChapter());
    const next = this.btn("next book-chapter-next", "Next chapter", NEXT, () => p.nextChapter());
    const artSlot = h("span", { class: "np-cover-slot" });
    // How much of the whole book is left: its own line in the sidebar, after the chapter's name in the full-width bar.
    const book = v === "statusbar" ? null : h("span", { class: "book-left" });
    const info = h(
      "button",
      { class: "np-info", title: "Show this book", onclick: () => (p.current ? this.openCurrent() : this.openView()) },
      artSlot,
      h("span", { class: "np-text" }, title, v === "bottom" ? h("span", { class: "book-sub" }, sub, book) : sub),
    );
    let seek: HTMLInputElement | null = null;
    let progress: HTMLElement | null = null;
    let time: HTMLElement | null = null;
    let left: HTMLElement | null = null;
    let speed: HTMLSelectElement | null = null;
    let sleep: HTMLSelectElement | null = null;
    if (v !== "statusbar") {
      // The slider is the chapter (the book's own progress is beside it in words).
      const at = () => {
        const r = p.range();
        return r.start + (Number(seek!.value) / 1000) * ((r.end ?? r.start) - r.start);
      };
      seek = h("input", { type: "range", class: "np-seek", min: "0", max: "1000", value: "0", step: "1", "aria-label": "Position in the chapter" }) as HTMLInputElement;
      seek.addEventListener("input", () => {
        this.seeking = true;
        if (time) time.textContent = formatTime(at() - p.range().start);
      });
      seek.addEventListener("change", () => {
        const to = at();
        this.seeking = false;
        p.seek(to);
      });
      time = h("span", { class: "np-time" });
      left = h("span", { class: "np-time" });
      speed = speedSelect(p, "np-speed");
      if (v === "bottom") sleep = sleepSelect(p, "np-sleep", "chapter");
    } else {
      progress = h("span", { class: "np-progress" }, h("span", { class: "np-progress-fill" }));
    }
    const mute = this.btn("mute", "Mute", ICONS.volume, () => p.toggleMute());
    const volume = h("input", { type: "range", class: "np-volume", min: "0", max: "100", step: "0.5", "aria-label": "Volume", title: "Volume" }) as HTMLInputElement;
    volume.addEventListener("input", () => p.setVolume(Number(volume.value) / 100));
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      p.nudgeVolume(e.deltaY < 0 ? 0.025 : -0.025);
    };
    volume.addEventListener("wheel", wheel, { passive: false });
    mute.addEventListener("wheel", wheel, { passive: false });
    const lib = this.btn("library", "Audiobooks", ICONS.library, () => this.openView());
    const close = this.btn("close", "Close the player (pauses)", ICONS.close, () => p.dismiss());
    if (v === "statusbar") {
      this.el.replaceChildren(h("div", { class: "np-controls" }, back, play, fwd), info, progress!, mute, volume, close);
    } else if (v === "sidebar") {
      this.el.replaceChildren(
        h("div", { class: "np-row" }, info, lib, close),
        h("div", { class: "np-row np-seek-row" }, time!, seek!, left!),
        h("div", { class: "np-row np-controls-row" }, h("div", { class: "np-controls" }, prev, back, play, fwd, next), speed!),
        h("div", { class: "np-row np-controls-row" }, book!, h("div", { class: "np-volume-box" }, mute, volume)),
      );
    } else {
      this.el.replaceChildren(
        info,
        h("div", { class: "np-middle" }, h("div", { class: "np-controls" }, prev, back, play, fwd, next), h("div", { class: "np-seek-row" }, time!, seek!, left!)),
        h("div", { class: "np-right" }, speed!, sleep!, mute, volume, lib, close),
      );
    }
    this.refs = { art: artSlot, artFor: null, title, sub, play, seek, progress, time, left, book, speed, sleep, mute, volume, back, fwd, prev, next };
    this.shown = {};
    this.update();
  }

  private update(): void {
    const r = this.refs;
    if (!r) return;
    const p = this.player;
    const b = p.current;
    const cover = b ? `${b.id} ${b.cover}` : "";
    if (cover !== r.artFor) {
      r.artFor = cover;
      r.art.replaceChildren(art(b, "np-cover"));
    }
    const set = (key: string, value: string | boolean, apply: () => void) => {
      if (this.shown[key] === value) return;
      this.shown[key] = value;
      apply();
    };
    const chapters = b?.chapters ?? [];
    const chapter = chapters.length > 1 ? chapters[p.chapterIndex()]?.title ?? "" : "";
    const title = b ? b.title : "Audiobooks";
    const sub = !b ? (p.lib.books.length ? "Choose a book" : "Add a folder of audiobooks") : p.starting ? "Loading…" : chapter || b.author;
    const whole = bookLeft(p);
    set("title", title, () => (r.title.textContent = title));
    set("sub", sub, () => (r.sub.textContent = sub));
    const tip = b ? [b.title, b.author, chapter, whole].filter(Boolean).join(" — ") : "";
    set("tip", tip, () => (this.el.title = tip));
    const playing = p.playing;
    const loading = p.loading;
    set("playing", `${playing} ${loading}`, () => {
      r.play.innerHTML = playing ? ICONS.pause : ICONS.play;
      r.play.title = loading ? "Loading… (pause)" : playing ? "Pause" : "Play";
      r.play.setAttribute("aria-label", r.play.title);
      r.play.classList.toggle("np-loading", loading);
      this.el.setAttribute("aria-busy", String(loading));
    });
    set("skips", `${p.back} ${p.forward}`, () => {
      r.back.innerHTML = skipIcon(true, p.back);
      r.back.title = `Back ${p.back} seconds`;
      r.back.setAttribute("aria-label", r.back.title);
      r.fwd.innerHTML = skipIcon(false, p.forward);
      r.fwd.title = `Forward ${p.forward} seconds`;
      r.fwd.setAttribute("aria-label", r.fwd.title);
    });
    // Chapter buttons only for a book with somewhere to go.
    const several = chapters.length > 1 || (b?.parts.length ?? 0) > 1;
    set("several", several, () => (r.prev.hidden = r.next.hidden = !several));
    const range = p.range();
    const len = range.end === null ? 0 : Math.max(0, range.end - range.start);
    const pos = Math.max(0, p.position() - range.start);
    if (r.seek && !this.seeking) {
      const v = String(len ? Math.min(1000, Math.round((pos / len) * 1000)) : 0);
      set("seek", v, () => (r.seek!.value = v));
    }
    if (r.time && !this.seeking) {
      const v = formatTime(pos);
      set("time", v, () => (r.time!.textContent = v));
    }
    if (r.left) {
      // Time left in the chapter, at this speed.
      const v = len ? `-${formatTime(Math.max(0, len - pos) / (p.speed || 1))}` : formatTime(null);
      set("left", v, () => (r.left!.textContent = v));
    }
    if (r.book) set("book", whole, () => (r.book!.textContent = whole));
    if (r.progress) {
      // The compact bar: how far through the book (the chapter, until its length is known).
      const dur = p.bookDuration();
      const at = p.bookPosition();
      const v = `scaleX(${dur && at !== null ? Math.round((at / dur) * 1000) / 1000 : len ? Math.round((pos / len) * 1000) / 1000 : 0})`;
      set("progress", v, () => ((r.progress!.firstElementChild as HTMLElement).style.transform = v));
    }
    if (r.speed && document.activeElement !== r.speed) {
      const v = String(p.speed);
      set("speed", v, () => {
        if (!SPEEDS.includes(p.speed)) r.speed!.append(h("option", { value: v }, `${v}×`));
        r.speed!.value = v;
        r.speed!.classList.toggle("on", p.speed !== 1);
      });
    }
    if (r.sleep && document.activeElement !== r.sleep) showSleep(p, r.sleep);
    const silent = p.audio.muted || p.audio.volume === 0;
    set("muted", `${silent} ${p.audio.muted}`, () => {
      r.mute.innerHTML = silent ? ICONS.muted : ICONS.volume;
      r.mute.title = p.audio.muted ? "Unmute" : "Mute";
      r.mute.setAttribute("aria-label", r.mute.title);
    });
    if (document.activeElement !== r.volume) {
      const v = String(Math.round((p.audio.muted ? 0 : p.audio.volume) * 200) / 2);
      set("volume", v, () => (r.volume.value = v));
    }
    set("hidden", p.hidden, () => this.onHidden(p.hidden));
  }
}

// --- the library view ----------------------------------------------------------------------------------

const FIRST_BOOKS = 120;
const MORE_BOOKS = 240;
const byTitle = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export class BookView {
  readonly el: HTMLElement;
  private readonly player: BookPlayer;
  private readonly body: HTMLElement;
  private readonly status: HTMLElement;
  private readonly search: HTMLInputElement;
  private readonly layouts = new Map<Appearance["audiobookLayout"], HTMLButtonElement>();
  private readonly sleep: HTMLSelectElement;
  private prefs: Appearance;
  private readonly setPrefs: (p: Partial<Appearance>) => void;
  private readonly onClosed: () => void;
  private readonly onOpened: () => void;
  /** A book's page, over the library (its id). */
  private page: string | null = null;
  private query = "";
  private loaded = false;
  private loading: Promise<void> | null = null;
  private again = false;
  private error: string | null = null;
  private observers: IntersectionObserver[] = [];
  private chooser: import("./folderpicker.ts").FolderPicker | null = null;
  private rowsKey = "";
  private tickKey = "";
  /** The open book's page was drawn for a book that's been started (it offers "Start again"). */
  private pageStarted = false;

  constructor(player: BookPlayer, prefs: Appearance, setPrefs: (p: Partial<Appearance>) => void, onClosed: () => void, onOpened: () => void) {
    this.player = player;
    this.prefs = prefs;
    this.setPrefs = setPrefs;
    this.onClosed = onClosed;
    this.onOpened = onOpened;
    this.search = h("input", { type: "search", class: "text-input pod-search book-search", placeholder: "Find a book", "aria-label": "Find a book by its title, author or narrator", spellcheck: "false" }) as HTMLInputElement;
    this.search.addEventListener("input", () => {
      this.query = this.search.value.trim().toLowerCase();
      this.page = null;
      this.render();
    });
    const layouts = h("div", { class: "segmented pod-tabs", role: "group", "aria-label": "Show books as" });
    for (const [v, label] of [["grid", "Covers"], ["list", "List"]] as [Appearance["audiobookLayout"], string][]) {
      const b = h("button", { "data-layout": v, onclick: () => this.setPrefs({ audiobookLayout: v }) }, label) as HTMLButtonElement;
      this.layouts.set(v, b);
      layouts.append(b);
    }
    this.sleep = sleepSelect(player, "pod-sleep-head", "chapter");
    this.status = h("div", { class: "pod-status book-status" });
    this.body = h("div", { class: "pod-body book-body", tabindex: "-1" });
    this.el = h(
      "section",
      { class: "book-view", role: "dialog", "aria-label": "Audiobooks", hidden: true },
      h(
        "header",
        { class: "pod-head" },
        h("h2", {}, "Audiobooks"),
        layouts,
        h("span", { class: "spacer" }),
        this.search,
        h("button", { class: "icon-btn", title: "Close (Esc)", "aria-label": "Close audiobooks", html: icons.close, onclick: () => this.close() }),
      ),
      this.status,
      this.body,
    );
    this.el.addEventListener("keydown", (e) => {
      if (e.key !== " " || e.ctrlKey || e.metaKey || e.altKey) return;
      if ((e.target as HTMLElement).closest("input, select, textarea, button, a")) return;
      e.preventDefault();
      this.player.toggle();
    });
    // Clicks on books and their buttons, in one place (they're drawn again often).
    this.body.addEventListener("click", (e) => this.onClick(e));
    player.onChange((kind) => {
      if (!this.isOpen) return;
      if (kind === "state") {
        const key = `${player.rev}|${player.current?.id}|${player.playing}`;
        if (key !== this.rowsKey) this.render(); // not for volume, speed and the like: nothing here shows them
        else this.tick();
      } else {
        this.tick();
        if (player.sleepAt !== null && document.activeElement !== this.sleep) showSleep(player, this.sleep);
      }
    });
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  open(): void {
    const was = this.isOpen;
    this.el.hidden = false;
    if (!was) this.onOpened();
    if (!this.loaded) void this.refresh();
    this.render();
    this.body.focus();
  }

  close(): void {
    if (this.el.hidden) return;
    this.chooser?.close();
    this.el.hidden = true;
    // Nothing is kept while it's closed (a big library is hundreds of covers).
    this.forget();
    this.body.replaceChildren();
    this.onClosed();
  }

  /** Esc: the folder chooser, then back from a book's page, then close. */
  escape(): void {
    if (this.chooser?.isOpen) this.chooser.close();
    else if (this.page) this.back();
    else this.close();
  }

  dispose(): void {
    this.forget();
    this.chooser?.el.remove();
    this.el.remove();
  }

  private forget(): void {
    for (const o of this.observers) o.disconnect();
    this.observers = [];
  }

  setPrefsValue(p: Appearance): void {
    this.prefs = p;
    if (this.isOpen) this.render();
  }

  /** Fetch the library again; not when `version` is the one already here. */
  refresh(version?: number): Promise<void> {
    if (version !== undefined && this.loaded && version === this.player.lib.version) return Promise.resolve();
    if (this.loading) {
      this.again = true;
      return this.loading;
    }
    this.loading = (async () => {
      try {
        const lib = await api.audiobooks();
        this.error = null;
        this.loaded = true;
        this.player.setLibrary(lib); // the view is drawn again by the player's change
      } catch (err) {
        this.error = (err as Error).message;
        if (this.isOpen) this.render();
      }
    })().finally(() => {
      this.loading = null;
      if (this.again) {
        this.again = false;
        void this.refresh();
      }
    });
    return this.loading;
  }

  openBook(id: string): void {
    this.page = id;
    if (!this.isOpen) this.open();
    else this.render();
    this.body.scrollTop = 0;
  }

  private back(): void {
    this.page = null;
    this.render();
  }

  // --- folders ------------------------------------------------------------------------------------------

  private async addFolders(): Promise<void> {
    const folders = this.player.lib.folders;
    let picked: string[] | null;
    if (hasNativeFolderPicker()) picked = await pickFoldersNatively();
    else {
      if (!this.chooser) {
        const { FolderPicker } = await import("./folderpicker.ts");
        this.chooser = new FolderPicker({ title: "Add audiobook folders", choose: "Add this folder", status: "Tick several to add them all. Notes plays their books on this computer only.", many: true });
        document.body.append(this.chooser.el);
      }
      // Start at the last folder that's still there (a missing one can't be opened).
      const there = folders.filter((f) => !this.player.lib.missing.includes(f));
      picked = await this.chooser.pickMany(there[there.length - 1] || undefined);
    }
    if (!picked?.length) return;
    const fresh: string[] = [];
    for (const f of picked) if (![...folders, ...fresh].some((o) => samePath(o, f))) fresh.push(f);
    if (!fresh.length) return void toast(picked.length > 1 ? "Those folders are already in the library." : "That folder is already in the library.", "info", [], 2500);
    await this.saveFolders([...folders, ...fresh]);
  }

  private async saveFolders(folders: string[]): Promise<void> {
    try {
      this.page = null;
      this.loaded = true;
      this.error = null;
      this.player.setLibrary(await api.audiobookFolders(folders));
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  // --- clicks -------------------------------------------------------------------------------------------

  private onClick(ev: MouseEvent): void {
    const target = ev.target as HTMLElement;
    const act = target.closest<HTMLElement>("[data-act]");
    const id = target.closest<HTMLElement>("[data-id]")?.dataset.id ?? this.page ?? "";
    const b = this.player.book(id);
    if (!act) {
      if (b && target.closest(".book-open")) this.openBook(b.id);
      return;
    }
    if (act.dataset.act === "back") return this.back();
    if (!b) return;
    const p = this.player;
    switch (act.dataset.act) {
      case "play":
        p.play(b);
        break;
      case "chapter": {
        const c = b.chapters[Number(act.dataset.chapter)];
        if (c) p.play(b, { part: c.part, pos: c.start });
        break;
      }
      case "restart":
        p.play(b, { part: 0, pos: 0 });
        break;
      case "finished":
        void p.markFinished(b.id, !p.state(b.id)?.finished);
        break;
    }
  }

  // --- drawing ------------------------------------------------------------------------------------------

  /** How far through a book is (0–1), from where it got to (the bar's own place for the one that's in it). */
  private fraction(b: AudiobookDto): number | null {
    const p = this.player;
    if (p.current?.id === b.id) {
      const dur = p.bookDuration();
      const at = p.bookPosition();
      return dur && at !== null ? Math.min(1, at / dur) : null;
    }
    const st = p.state(b.id);
    if (!st || st.finished || !b.duration) return null;
    let t = st.pos;
    for (let i = 0; i < st.part; i++) t += b.parts[i] ?? 0;
    return Math.min(1, t / b.duration);
  }

  /** "Ann Author · 6 hr 2 min left" (or its length, or Finished). */
  private meta(b: AudiobookDto): string {
    const st = this.player.state(b.id);
    const f = this.fraction(b);
    const length = st?.finished ? "Finished" : f !== null && f > 0 && b.duration ? `${formatLength(b.duration * (1 - f)) || "A moment"} left` : formatLength(b.duration);
    return [b.author, length].filter(Boolean).join(" · ");
  }

  /** "3 hr left · 41%" for a book that was started ("" otherwise). */
  private whole(b: AudiobookDto): string {
    if (this.player.current?.id === b.id) return bookLeft(this.player);
    const f = this.fraction(b);
    return f !== null && f > 0 && b.duration ? `${formatLength(b.duration * (1 - f)) || "A moment"} left · ${Math.round(f * 100)}%` : "";
  }

  private progress(b: AudiobookDto): HTMLElement | null {
    const f = this.fraction(b);
    return f !== null && f > 0 ? h("span", { class: "pod-ep-progress book-progress" }, h("span", { style: `transform: scaleX(${f.toFixed(3)})` })) : null;
  }

  private card(b: AudiobookDto): HTMLElement {
    const p = this.player;
    const playing = p.current?.id === b.id && p.playing;
    const finished = p.state(b.id)?.finished === true;
    return h(
      "div",
      { class: `pod-card-wrap book-card-wrap${p.current?.id === b.id ? " current" : ""}`, "data-id": b.id },
      h(
        "button",
        { class: "pod-card book-card book-open", title: [b.title, b.author].filter(Boolean).join(" — ") },
        h("span", { class: "pod-card-art-box" }, art(b, "pod-card-art"), finished ? h("span", { class: "pod-badge", title: "Finished", html: ICONS.check }) : null),
        this.progress(b) ?? h("span", { class: "book-progress-gap" }),
        h("span", { class: "pod-card-title" }, b.title),
        h("span", { class: "pod-card-sub" }, this.meta(b)),
      ),
      h("button", { class: "pod-card-follow book-card-play", "data-act": "play", title: playing ? "Pause" : `Play ${b.title}`, "aria-label": playing ? "Pause" : `Play ${b.title}`, html: playing ? ICONS.pause : ICONS.play }),
    );
  }

  private row(b: AudiobookDto): HTMLElement {
    const p = this.player;
    const playing = p.current?.id === b.id && p.playing;
    const finished = p.state(b.id)?.finished === true;
    return h(
      "div",
      { class: `pod-ep book-row${p.current?.id === b.id ? " current" : ""}${finished ? " played" : ""}`, "data-id": b.id },
      h("button", { class: "pod-ep-art-btn", "data-act": "play", title: playing ? "Pause" : "Play", "aria-label": `${playing ? "Pause" : "Play"} ${b.title}` }, art(b, "pod-ep-art"), h("span", { class: "pod-ep-art-icon", html: playing ? ICONS.pause : ICONS.play })),
      h("button", { class: "pod-ep-main book-open", title: "Chapters and more" }, h("span", { class: "pod-ep-title" }, b.title), h("span", { class: "pod-ep-meta" }, [this.meta(b), b.narrator ? `Read by ${b.narrator}` : ""].filter(Boolean).join(" · ")), this.progress(b)),
      h("span", { class: "pod-ep-actions" }, h("button", { class: `icon-btn${finished ? " on" : ""}`, "data-act": "finished", title: finished ? "Mark as not finished" : "Mark as finished", "aria-label": finished ? "Mark as not finished" : "Mark as finished", html: ICONS.check })),
    );
  }

  /** `box` with the first books now and the rest as the end scrolls near. */
  private lazy(box: HTMLElement, items: AudiobookDto[], make: (b: AudiobookDto) => Node): HTMLElement {
    let n = 0;
    const sentinel = h("div", { class: "pod-more", "aria-hidden": "true" });
    const more = (count: number) => {
      const frag = document.createDocumentFragment();
      for (const end = Math.min(items.length, n + count); n < end; n++) frag.append(make(items[n]));
      box.insertBefore(frag, sentinel.parentNode === box ? sentinel : null);
      if (n >= items.length) sentinel.remove();
    };
    more(FIRST_BOOKS);
    if (n >= items.length) return box;
    box.append(sentinel);
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((x) => x.isIntersecting)) more(MORE_BOOKS);
        if (n >= items.length) io.disconnect();
      },
      { root: this.body, rootMargin: "0px 0px 800px 0px" },
    );
    io.observe(sentinel);
    this.observers.push(io);
    return box;
  }

  render(): void {
    const p = this.player;
    this.rowsKey = `${p.rev}|${p.current?.id}|${p.playing}`;
    this.tickKey = "";
    for (const [v, b] of this.layouts) b.setAttribute("aria-pressed", String(v === this.prefs.audiobookLayout));
    showSleep(p, this.sleep);
    this.renderStatus();
    this.forget();
    const scroll = this.body.scrollTop;
    this.body.replaceChildren(this.content());
    this.body.scrollTop = scroll;
    this.tick();
  }

  private renderStatus(): void {
    const l = this.player.lib;
    const n = l.books.length;
    const parts: (Node | string)[] = [];
    if (l.folders.length) {
      // Each folder by name, with a × to take it out of the library; one that isn't there any more says so.
      parts.push(
        h(
          "span",
          { class: "music-folders" },
          ...l.folders.map((f) => {
            const gone = l.missing.includes(f);
            return h(
              "span",
              { class: `music-folder-chip${gone ? " missing" : ""}`, title: gone ? `${f} isn't there any more (moved, renamed, or on a drive that isn't plugged in)` : f, "data-folder": f },
              h("span", { class: "music-folder" }, baseName(f)),
              gone ? h("span", { class: "music-folder-missing" }, "missing") : null,
              h("button", { class: "icon-btn book-folder-remove", title: `Take ${f} out of the library (where you got to in its books is kept)`, "aria-label": `Remove the audiobook folder ${f}`, html: ICONS.close, onclick: () => void this.saveFolders(l.folders.filter((o) => o !== f)) }),
            );
          }),
        ),
        h("span", { class: "pod-count book-count" }, l.scanning ? `· looking for books… ${n} so far` : `· ${n} book${n === 1 ? "" : "s"}`),
      );
    }
    if (this.error) parts.push(h("span", { class: "bad" }, this.error));
    parts.push(h("span", { class: "spacer" }), this.sleep);
    parts.push(h("button", { class: "btn btn-small book-add-folder", title: "Add a folder of audiobooks to the library", onclick: () => void this.addFolders() }, "Add folder…"));
    if (l.folders.length) parts.push(h("button", { class: "btn btn-small book-rescan", disabled: l.scanning, title: "Look through the folders again for new and changed books", onclick: () => void api.audiobookRescan().then(() => this.refresh()) }, "Rescan"));
    this.status.replaceChildren(...parts);
  }

  private empty(text: string, ...actions: Node[]): HTMLElement {
    return h("div", { class: "pod-empty" }, h("p", {}, text), actions.length ? h("div", { class: "pod-empty-actions" }, ...actions) : null);
  }

  private content(): Node {
    const p = this.player;
    const l = p.lib;
    const open = this.page ? p.book(this.page) : undefined;
    if (open) return this.bookPage(open);
    this.page = null;
    if (!this.loaded) return this.empty(this.error ?? "Loading…");
    if (!l.folders.length) {
      return this.empty(
        "Choose the folder your audiobooks are in. A book is one file (.m4b, .m4a, .mp3…) or a folder of them; Notes plays them on this computer and remembers where you got to.",
        h("button", { class: "btn btn-primary", onclick: () => void this.addFolders() }, "Choose audiobook folder…"),
      );
    }
    if (!l.books.length) return this.empty(l.scanning ? "Looking for books…" : "No audiobooks found in there yet.");
    const q = this.query;
    const books = q ? l.books.filter((b) => `${b.title}\n${b.author}\n${b.narrator}`.toLowerCase().includes(q)) : l.books;
    if (!books.length) return this.empty(`No book matches “${this.search.value.trim()}”.`);
    // In progress first (the latest listened to on top), then the ones not started, then the finished.
    const started: AudiobookDto[] = [];
    const fresh: AudiobookDto[] = [];
    const done: AudiobookDto[] = [];
    for (const b of books) {
      const st = p.state(b.id);
      (st?.finished ? done : st || p.current?.id === b.id ? started : fresh).push(b);
    }
    const order = (a: AudiobookDto, b: AudiobookDto) => byTitle.compare(a.author, b.author) || byTitle.compare(a.title, b.title);
    started.sort((a, b) => (p.state(b.id)?.at ?? Infinity) - (p.state(a.id)?.at ?? Infinity));
    fresh.sort(order);
    done.sort(order);
    const grid = this.prefs.audiobookLayout === "grid";
    const frag = document.createDocumentFragment();
    for (const [name, cls, list] of [["Carry on listening", "book-started", started], [started.length || done.length ? "Not started" : "", "book-fresh", fresh], ["Finished", "book-done", done]] as [string, string, AudiobookDto[]][]) {
      if (!list.length) continue;
      const box = h("div", { class: grid ? "pod-grid book-grid" : "pod-list book-list" });
      frag.append(h("section", { class: `pod-section ${cls}` }, name ? h("h4", {}, name) : null, this.lazy(box, list, (b) => (grid ? this.card(b) : this.row(b)))));
    }
    return frag;
  }

  /** Somewhere past its start: there's a place to carry on from (and to start again instead of). */
  private started(b: AudiobookDto): boolean {
    const p = this.player;
    const st = p.state(b.id);
    return (!!st && !st.finished) || (p.current?.id === b.id && (p.part > 0 || p.position() > 0));
  }

  private bookPage(b: AudiobookDto): Node {
    const p = this.player;
    const st = p.state(b.id);
    const isCurrent = p.current?.id === b.id;
    const playing = isCurrent && p.playing;
    const started = this.started(b);
    this.pageStarted = started;
    const by = [b.author ? `By ${b.author}` : "", b.narrator && b.narrator !== b.author ? `Read by ${b.narrator}` : ""].filter(Boolean).join(" · ");
    const facts = [formatLength(b.duration), b.chapters.length > 1 ? `${b.chapters.length} chapters` : "", b.year ? String(b.year) : ""].filter(Boolean).join(" · ");
    const now = isCurrent ? p.chapterIndex() : -1;
    // Where it is on this computer, with the folder's own kind of slash.
    const folder = p.lib.folders[b.root] ?? "";
    const where = folder.includes("\\") ? `${folder}\\${b.path.replace(/\//g, "\\")}` : `${folder}/${b.path}`;
    const lengthOf = (i: number): number | null => {
      if (isCurrent) return p.chapterLength(i);
      const c = b.chapters[i];
      const end = b.chapters[i + 1]?.part === c.part ? b.chapters[i + 1].start : b.parts[c.part];
      return end === null ? null : Math.max(0, end - c.start);
    };
    return h(
      "div",
      { class: "book-page", "data-id": b.id },
      h("button", { class: "btn btn-small pod-back", "data-act": "back", title: "Back (Esc)" }, "← All books"),
      h(
        "div",
        { class: "pod-detail-head" },
        art(b, "pod-detail-art"),
        h(
          "div",
          { class: "pod-detail-text" },
          h("h3", {}, b.title),
          by ? h("p", { class: "pod-detail-author" }, by) : null,
          h("p", { class: "pod-detail-author book-facts" }, facts),
          h("p", { class: "pod-detail-author book-where" }, st?.finished ? "Finished" : this.whole(b)),
          h(
            "div",
            { class: "pod-detail-actions" },
            h("button", { class: "btn btn-primary book-play", "data-act": "play" }, playing ? "Pause" : started ? "Carry on" : st?.finished ? "Listen again" : "Play"),
            started ? h("button", { class: "btn book-restart", "data-act": "restart", title: "Play from the beginning" }, "Start again") : null,
            h("button", { class: "btn book-finished", "data-act": "finished" }, st?.finished ? "Mark as not finished" : "Mark as finished"),
          ),
        ),
      ),
      h("p", { class: "pod-muted book-path", title: "Where it is on this computer" }, where),
      b.chapters.length > 1
        ? h(
            "div",
            { class: "book-chapters", role: "list", "aria-label": "Chapters" },
            ...b.chapters.map((c, i) =>
              h(
                "button",
                { class: `book-chapter${i === now ? " current" : ""}`, role: "listitem", "data-act": "chapter", "data-chapter": String(i), title: `Play from “${c.title}”` },
                h("span", { class: "book-chapter-n" }, String(i + 1)),
                h("span", { class: "book-chapter-title" }, c.title),
                h("span", { class: "book-chapter-len" }, formatTime(lengthOf(i))),
              ),
            ),
          )
        : null,
    );
  }

  /** While it plays: the open book's place and chapter, and its cover's progress line, without drawing anything again. */
  private tick(): void {
    const p = this.player;
    const b = p.current;
    if (!b) return;
    const chapter = p.chapterIndex();
    const whole = bookLeft(p);
    const key = `${b.id}|${chapter}|${whole}`;
    if (key === this.tickKey) return;
    this.tickKey = key;
    if (this.page === b.id) {
      if (this.started(b) !== this.pageStarted) return this.render(); // its buttons change
      const where = this.body.querySelector(".book-where");
      if (where && !p.state(b.id)?.finished) where.textContent = whole;
      const rows = this.body.querySelectorAll(".book-chapter");
      rows.forEach((r, i) => r.classList.toggle("current", i === chapter));
    } else if (!this.page) {
      const bar = this.body.querySelector<HTMLElement>(`[data-id="${CSS.escape(b.id)}"] .book-progress > span`);
      const dur = p.bookDuration();
      const at = p.bookPosition();
      if (bar && dur && at !== null) bar.style.transform = `scaleX(${Math.min(1, at / dur).toFixed(3)})`;
    }
  }
}

// --- glue ------------------------------------------------------------------------------------------------

export interface BookSlots {
  sidebar: HTMLElement;
  statusbar: HTMLElement;
  bottom: HTMLElement;
}

/** The add-on as main.ts sees it. */
export class AudiobookAddon {
  readonly player = new BookPlayer();
  private readonly bar: BookBar;
  readonly view: BookView;
  private readonly slots: BookSlots;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private latestVersion: number | undefined;

  constructor(opts: { slots: BookSlots; host: HTMLElement; prefs: Appearance; setPrefs: (p: Partial<Appearance>) => void; onViewClosed: () => void; onViewOpened: () => void }) {
    this.slots = opts.slots;
    this.view = new BookView(this.player, opts.prefs, opts.setPrefs, opts.onViewClosed, opts.onViewOpened);
    this.bar = new BookBar(
      this.player,
      () => this.toggleView(),
      () => {
        const b = this.player.current;
        if (b) this.view.openBook(b.id);
      },
    );
    this.bar.onHidden = (hidden) => {
      const slot = this.bar.el.parentElement;
      if (slot) slot.hidden = hidden;
    };
    opts.host.append(this.view.el);
    this.applyPrefs(opts.prefs);
    // The library (and the server's first look through the folders) once the app is idle.
    const load = () => void this.view.refresh();
    if ("requestIdleCallback" in window) requestIdleCallback(load, { timeout: 2000 });
    else setTimeout(load, 300);
  }

  applyPrefs(p: Appearance): void {
    this.player.back = p.audiobookBack;
    this.player.forward = p.audiobookForward;
    const slot = this.slots[p.audiobookBar];
    if (this.bar.el.parentElement !== slot) {
      for (const s of Object.values(this.slots)) s.hidden = true;
      slot.append(this.bar.el);
    }
    slot.hidden = this.player.hidden;
    this.bar.setVariant(p.audiobookBar);
    this.view.setPrefsValue(p);
  }

  toggleView(): void {
    if (this.view.isOpen) this.view.close();
    else this.view.open();
  }

  /** audiobooks-changed: fetched again unless it's this version. */
  libraryChanged(version?: number): void {
    this.latestVersion = version;
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.view.refresh(this.latestVersion);
    }, 300);
  }

  progressFrom(id: string, st: AudiobookStateDto): void {
    this.player.progressFrom(id, st);
  }

  /** Switched off: stop playing and take everything away. */
  dispose(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.player.stop();
    this.player.audio.removeAttribute("src");
    this.player.audio.load();
    this.view.dispose();
    this.bar.dispose();
    this.bar.el.remove();
    for (const s of Object.values(this.slots)) s.hidden = true;
  }
}
