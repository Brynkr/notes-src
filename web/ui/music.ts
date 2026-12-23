// The music player add-on (desktop only), loaded on demand when it's switched
// on in Appearance. Three parts:
//   Player       an <audio> element with a queue, shuffle, repeat, volume, media keys
//   NowPlaying   the playing bar, in the sidebar, the status bar, or full width;
//                clicking the song in it opens the queue
//   LibraryView  a simple MusicBee/Resonance-style library over the panes:
//                albums, artists, songs, folders and the queue (drag to reorder); pick what to play
// Files come from the server's music folder (server/music.ts).

import type { MusicGenresDto, MusicLibraryDto, MusicTagResultDto, MusicTrackDto } from "../../shared/types.ts";
import type { Appearance } from "../appearance/prefs.ts";
import { api } from "../api.ts";
import { hasNativeFolderPicker, pickFolderNatively, pickFoldersNatively } from "../native.ts";
import { h, icons, toast } from "./dom.ts";
import type { Repeat } from "./musicstore.ts";
import { indexAfterMove, QUEUE_KEY, queueText, readSaved, STATE_KEY, stateText } from "./musicstore.ts";
import { addGenreChanges, allGenres, artistOf, autoGenres, filterGenres, genreFilter, genreIndex, genreKey, genreTracks, isOwnGenre, newArtistName, NO_GENRE, outOfGenre, removeGenreChanges, renameArtistChanges, renameGenreChanges, sharedGenres, spellGenre, suggestGenres, tagIndex, withGenre, withoutGenre, type Genre, type GenreChanges } from "./musicgenres.ts";
import { FAMILIES, familiesOfGenre, familyNamed } from "./genrefamilies.ts";
import { cleanGenre } from "../../shared/musicgenres.ts";

/** A song being dragged within the queue (our own type: panes and editors ignore it). Data: its place in the queue. */
const QUEUE_DRAG = "application/x-notes-queue";

const icon = (d: string) =>
  `<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" stroke="none" aria-hidden="true">${d}</svg>`;
const ICONS = {
  play: icon('<path d="M5 3.2v9.6c0 .5.5.8.9.5l7.2-4.8c.4-.3.4-.8 0-1L5.9 2.7c-.4-.3-.9 0-.9.5z"/>'),
  pause: icon('<rect x="4" y="3" width="3" height="10" rx="1"/><rect x="9" y="3" width="3" height="10" rx="1"/>'),
  next: icon('<path d="M3 3.6v8.8c0 .4.5.7.8.4L9.5 8.4c.3-.2.3-.6 0-.8L3.8 3.2c-.3-.3-.8 0-.8.4z"/><rect x="10.5" y="3" width="2.2" height="10" rx=".8"/>'),
  prev: icon('<path d="M13 3.6v8.8c0 .4-.5.7-.8.4L6.5 8.4c-.3-.2-.3-.6 0-.8l5.7-4.4c.3-.3.8 0 .8.4z"/><rect x="3.3" y="3" width="2.2" height="10" rx=".8"/>'),
  shuffle: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 4.5h2.2c1.3 0 2.1.6 2.8 1.6l2 3.1c.7 1 1.5 1.6 2.8 1.6H14M2 11.5h2.2c1 0 1.7-.4 2.3-1M9.5 5.5c.6-.6 1.3-1 2.3-1H14M12.2 2.8L14 4.5l-1.8 1.7M12.2 9.8l1.8 1.7-1.8 1.7"/></svg>`,
  repeat: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7V6a2 2 0 0 1 2-2h7.5M11 2.3l1.7 1.7L11 5.7M13 9v1a2 2 0 0 1-2 2H3.5M5 13.7L3.3 12 5 10.3"/></svg>`,
  volume: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6.2h2.2L8 3.5v9L4.7 9.8H2.5z"/><path d="M10.5 5.8a3 3 0 0 1 0 4.4M12.3 4a5.5 5.5 0 0 1 0 8"/></svg>`,
  muted: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6.2h2.2L8 3.5v9L4.7 9.8H2.5z"/><path d="M10.5 6.2l3 3.6M13.5 6.2l-3 3.6"/></svg>`,
  library: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 2.5v11M5.5 2.5v11M8.5 3l3.5 10.2"/></svg>`,
  close: `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>`,
  back: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.5L5.5 8l4.5 4.5"/></svg>`,
  playlist: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4h8M2.5 7.5h8M2.5 11h4.5M12 13.2V8.5l2.2-.7"/><circle cx="10.8" cy="13.2" r="1.2"/></svg>`,
};

export function formatTime(s: number | null | undefined): string {
  if (s === null || s === undefined || !Number.isFinite(s) || s < 0) return "–:––";
  const t = Math.floor(s);
  const hh = Math.floor(t / 3600);
  const mm = Math.floor((t % 3600) / 60);
  const ss = String(t % 60).padStart(2, "0");
  return hh ? `${hh}:${String(mm).padStart(2, "0")}:${ss}` : `${mm}:${ss}`;
}

/** "&v=<token>" from the library: with it the server lets the browser keep a cover for good, and it changes when covers may have. */
let coverToken = "";
const coverUrl = (id: string) => `/api/music/cover?id=${encodeURIComponent(id)}${coverToken}`;
const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
/** Sort key for names: "The Beatles" files under B. */
const nameKey = (s: string) => s.replace(/^the\s+/i, "");
const cmp = (a: string, b: string) => collator.compare(nameKey(a), nameKey(b));

// --- library grouping and sorting (exported for tests) -------------------------------------

export interface Album {
  key: string;
  title: string;
  artist: string;
  year: number | null;
  tracks: MusicTrackDto[];
  coverId: string;
}

const albumKey = (t: MusicTrackDto) => `${(t.albumArtist || t.artist).toLowerCase()}\u0000${t.album.toLowerCase()}`;

export function albumsOf(tracks: MusicTrackDto[]): Album[] {
  const map = new Map<string, Album>();
  for (const t of tracks) {
    const artist = t.albumArtist || t.artist;
    const key = albumKey(t);
    let a = map.get(key);
    if (!a) map.set(key, (a = { key, title: t.album, artist, year: t.year, tracks: [], coverId: t.id }));
    a.tracks.push(t);
    if (t.cover && !a.tracks.some((x) => x.id === a!.coverId && x.cover)) a.coverId = t.id;
    if (t.year && (!a.year || t.year < a.year)) a.year = t.year;
  }
  for (const a of map.values()) a.tracks.sort(byDiscTrack);
  return [...map.values()];
}

function byDiscTrack(a: MusicTrackDto, b: MusicTrackDto): number {
  return (a.disc ?? 1) - (b.disc ?? 1) || (a.track ?? 9999) - (b.track ?? 9999) || cmp(a.title, b.title) || cmp(a.path, b.path);
}

export function sortTracks(tracks: MusicTrackDto[], by: Appearance["musicSort"]): MusicTrackDto[] {
  const out = tracks.slice();
  const artistAlbum = (a: MusicTrackDto, b: MusicTrackDto) => cmp(a.albumArtist || a.artist, b.albumArtist || b.artist) || cmp(a.album, b.album) || byDiscTrack(a, b);
  if (by === "title") out.sort((a, b) => cmp(a.title, b.title) || artistAlbum(a, b));
  else if (by === "album") out.sort((a, b) => cmp(a.album, b.album) || byDiscTrack(a, b));
  else if (by === "year") out.sort((a, b) => (a.year ?? 99999) - (b.year ?? 99999) || artistAlbum(a, b));
  else out.sort(artistAlbum);
  return out;
}

export function sortAlbums(albums: Album[], by: Appearance["musicSort"]): Album[] {
  const out = albums.slice();
  if (by === "album" || by === "title") out.sort((a, b) => cmp(a.title, b.title) || cmp(a.artist, b.artist));
  else if (by === "year") out.sort((a, b) => (a.year ?? 99999) - (b.year ?? 99999) || cmp(a.title, b.title));
  else out.sort((a, b) => cmp(a.artist, b.artist) || (a.year ?? 0) - (b.year ?? 0) || cmp(a.title, b.title));
  return out;
}

/** What search looks through, for one track. */
const haystack = (t: MusicTrackDto) => `${t.title} ${t.artist} ${t.album} ${t.albumArtist} ${t.genre} ${t.path}`.toLowerCase();

/** Long lists show this many rows at first, then this many more each time the end scrolls near. */
const FIRST_ROWS = 150;
const MORE_ROWS = 400;

const EMPTY_LIBRARY: MusicLibraryDto = { folders: [], folder: "", version: 0, scanning: false, error: null, missing: [], tracks: [] };

/** A music folder's last part, to tell several apart ("D:\Music" → "Music"). */
const baseName = (folder: string) => folder.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || folder;
/** The same folder? (Windows paths ignore case.) */
const samePath = (a: string, b: string) => {
  const n = (s: string) => s.replace(/[\\/]+$/, "");
  return /^[a-z]:|\\/i.test(a) ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
};

// --- the player ------------------------------------------------------------------------------

/** "time": only the position moved (four times a second while playing); "state": anything else. */
export type Change = "time" | "state";

export class Player {
  readonly audio = new Audio();
  library: MusicTrackDto[] = [];
  private byId = new Map<string, MusicTrackDto>();
  /** Play order (shuffled when shuffle is on). */
  queue: string[] = [];
  /** The order before shuffling, to go back to. */
  private unshuffled: string[] | null = null;
  /**
   * Goes up whenever the queue's songs or their order change (play, shuffle, add, play next, remove, move),
   * not when only the place in it does. The queue view makes its rows again when this has changed,
   * and the queue is saved again (the place in it is saved on its own: see musicstore.ts).
   */
  queueVersion = 0;
  /** The queue version that is in localStorage (-1: none of this shape yet), and the small value last written. */
  private savedQueue = -1;
  private savedState = "";
  index = -1;
  shuffle = false;
  repeat: Repeat = "off";
  /** The playing bar is closed. */
  hidden = false;
  /** What play does once the queue has played to its end (a setting): from the top, or the last song again. */
  restartQueue = true;
  /** The queue played to its end, and nothing has been picked or sought since. */
  private finished = false;
  private listeners: ((kind: Change) => void)[] = [];
  private restorePosition = 0;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;

  constructor() {
    this.audio.preload = "metadata";
    const s = readSaved((key) => {
      try {
        return localStorage.getItem(key);
      } catch {
        return null; // no storage: defaults
      }
    });
    if (s.queueStored) this.savedQueue = this.queueVersion;
    this.queue = s.queue;
    this.unshuffled = s.order;
    this.index = s.index;
    this.shuffle = s.shuffle;
    this.repeat = s.repeat;
    this.hidden = s.hidden;
    this.finished = s.finished;
    this.audio.volume = s.volume;
    this.audio.muted = s.muted;
    this.restorePosition = s.position;
    for (const ev of ["play", "pause", "volumechange", "loadedmetadata", "durationchange"]) this.audio.addEventListener(ev, () => this.changed());
    this.audio.addEventListener("timeupdate", () => {
      this.emit("time");
      this.saveSoon();
    });
    this.audio.addEventListener("playing", () => (this.failures = 0));
    this.audio.addEventListener("ended", () => this.onEnded());
    this.audio.addEventListener("error", () => this.onError());
    this.audio.addEventListener("loadedmetadata", () => {
      if (this.restorePosition && this.restorePosition < this.audio.duration) this.audio.currentTime = this.restorePosition;
      this.restorePosition = 0;
    });
    this.setupMediaSession();
    // The podcast player may have taken the media keys since: whichever plays last has them.
    this.audio.addEventListener("play", () => this.setupMediaSession());
    // Closing or reloading the window: keep the place in the queue.
    addEventListener("pagehide", this.saveNow);
  }

  private readonly saveNow = () => this.save();

  onChange(fn: (kind: Change) => void): () => void {
    this.listeners.push(fn);
    return () => (this.listeners = this.listeners.filter((f) => f !== fn));
  }

  private emit(kind: Change = "state"): void {
    for (const fn of this.listeners) fn(kind);
  }

  /** Close the playing bar: stop playing; it comes back when something is played. */
  dismiss(): void {
    this.audio.pause();
    this.hidden = true;
    this.changed();
  }

  private changed(): void {
    this.emit();
    this.updateMediaSession();
    this.saveSoon();
  }

  get current(): MusicTrackDto | null {
    return this.byId.get(this.queue[this.index] ?? "") ?? null;
  }

  get playing(): boolean {
    return !this.audio.paused && !this.audio.ended;
  }

  track(id: string): MusicTrackDto | undefined {
    return this.byId.get(id);
  }

  /** New library from the server: keep what's queued that still exists, load the current track (paused). */
  setLibrary(tracks: MusicTrackDto[]): void {
    const wasCurrent = this.queue[this.index];
    this.library = tracks;
    this.byId = new Map(tracks.map((t) => [t.id, t]));
    if (!tracks.length) return this.emit();
    const queued = this.queue.length;
    this.queue = this.queue.filter((id) => this.byId.has(id));
    if (this.queue.length !== queued) this.queueVersion++;
    if (this.unshuffled) this.unshuffled = this.unshuffled.filter((id) => this.byId.has(id));
    this.index = wasCurrent ? this.queue.indexOf(wasCurrent) : -1;
    if (this.index < 0 && this.queue.length) this.index = 0;
    const cur = this.current;
    if (cur && !this.audio.src) {
      const finished = this.finished;
      this.load(cur, false);
      this.finished = finished; // the same place, only loaded
    }
    this.changed();
  }

  /** Play `ids` from position `start` (a fresh queue). */
  playList(ids: string[], start = 0, shuffle = this.shuffle): void {
    if (!ids.length) return;
    this.shuffle = shuffle;
    if (shuffle) {
      const first = ids[Math.min(start, ids.length - 1)];
      this.unshuffled = ids.slice();
      this.queue = [first, ...shuffled(ids.filter((_, i) => i !== start))];
      this.index = 0;
    } else {
      this.unshuffled = null;
      this.queue = ids.slice();
      this.index = Math.min(Math.max(0, start), ids.length - 1);
    }
    this.queueVersion++;
    this.load(this.current!, true);
  }

  /**
   * Put tracks at the end of the queue, or ("play next") straight after the current song, ahead of
   * everything else queued, in the order given (so the latest "play next" plays first). Shuffle
   * leaves them in place, and its unshuffled order gets them after the current song too.
   */
  enqueue(ids: string[], next = false): void {
    if (!ids.length) return;
    if (this.index < 0 || !this.queue.length) return this.playList(ids, 0, false);
    const cur = this.queue[this.index];
    this.queue.splice(next ? this.index + 1 : this.queue.length, 0, ...ids);
    this.queueVersion++;
    if (this.unshuffled) {
      const j = next ? this.unshuffled.indexOf(cur) : -1;
      this.unshuffled.splice(j >= 0 ? j + 1 : this.unshuffled.length, 0, ...ids);
    }
    toast(ids.length === 1 ? `${next ? "Plays next" : "Added to the queue"}: ${this.byId.get(ids[0])?.title ?? ""}` : `${ids.length} songs ${next ? "play next" : "added to the queue"}.`, "info", [], 1800);
    this.changed();
  }

  removeAt(i: number): void {
    if (i < 0 || i >= this.queue.length) return;
    const [id] = this.queue.splice(i, 1);
    this.queueVersion++; // now: load() below already tells the listeners
    if (this.unshuffled) {
      const j = this.unshuffled.indexOf(id);
      if (j >= 0) this.unshuffled.splice(j, 1);
    }
    if (i < this.index) this.index--;
    else if (i === this.index) {
      if (this.index >= this.queue.length) this.index = this.queue.length - 1;
      const cur = this.current;
      if (cur) this.load(cur, this.playing);
      else {
        this.audio.pause();
        this.audio.removeAttribute("src");
        this.audio.load();
      }
    }
    this.changed();
  }

  /**
   * Move the queued song at `from` to position `to` (dragged in the queue). The playing song keeps playing
   * and stays the current one wherever it ends up. With shuffle on this changes the shuffled order only:
   * turning shuffle off goes back to the order before shuffling, as it always has. False: nothing moved.
   */
  move(from: number, to: number): boolean {
    const n = this.queue.length;
    if (from === to || from < 0 || from >= n || to < 0 || to >= n) return false;
    const [id] = this.queue.splice(from, 1);
    this.queue.splice(to, 0, id);
    this.index = indexAfterMove(this.index, from, to);
    this.queueVersion++;
    this.changed();
    return true;
  }

  jump(i: number): void {
    if (i < 0 || i >= this.queue.length) return;
    this.index = i;
    this.load(this.current!, true);
  }

  toggle(): void {
    if (!this.current) {
      // Nothing queued: everything, in library order.
      if (this.library.length) this.playList(sortTracks(this.library, "artist").map((t) => t.id), 0);
      return;
    }
    if (this.audio.paused) this.resume();
    else this.audio.pause();
  }

  /** Play from where it stopped; after the end of the queue, from its top (unless that's turned off). */
  resume(): void {
    if (this.finished && this.index < this.queue.length - 1) return this.jump(this.index + 1); // songs added after it ended: carry on into them
    if (this.finished && this.restartQueue && this.index === this.queue.length - 1) return this.jump(0);
    this.finished = false;
    this.hidden = false;
    void this.audio.play().catch(() => undefined);
  }

  next(auto = false): void {
    if (!this.queue.length) return;
    if (this.index + 1 < this.queue.length) this.index++;
    else if (this.repeat === "all" || !auto) this.index = 0;
    else {
      this.audio.pause();
      this.audio.currentTime = 0;
      this.finished = true;
      this.changed();
      return;
    }
    this.load(this.current!, true);
  }

  prev(): void {
    if (!this.queue.length) return;
    this.finished = false;
    // Like every player: back to the start first, then the previous song.
    if (this.audio.currentTime > 3 || this.index === 0) {
      this.audio.currentTime = 0;
      return;
    }
    this.index--;
    this.load(this.current!, true);
  }

  seek(seconds: number): void {
    if (!Number.isFinite(seconds)) return;
    this.finished = false;
    this.audio.currentTime = Math.max(0, Math.min(seconds, this.audio.duration || seconds));
  }

  setVolume(v: number): void {
    this.audio.volume = Math.max(0, Math.min(1, v));
    if (v > 0) this.audio.muted = false;
  }

  /** Volume up or down by `by` (0.025 = 2.5%), from 0 when muted; the new volume in percent (to half a percent). */
  nudgeVolume(by: number): number {
    const from = this.audio.muted ? 0 : this.audio.volume;
    this.setVolume(Math.round((from + by) * 200) / 200);
    return Math.round((this.audio.muted ? 0 : this.audio.volume) * 200) / 2;
  }

  toggleMute(): void {
    this.audio.muted = !this.audio.muted;
  }

  toggleShuffle(): void {
    const cur = this.queue[this.index];
    if (!this.shuffle) {
      this.unshuffled = this.queue.slice();
      const rest = this.queue.filter((_, i) => i !== this.index);
      this.queue = cur ? [cur, ...shuffled(rest)] : shuffled(rest);
      this.index = cur ? 0 : -1;
      this.shuffle = true;
    } else {
      if (this.unshuffled) this.queue = this.unshuffled;
      this.unshuffled = null;
      this.index = cur ? this.queue.indexOf(cur) : -1;
      this.shuffle = false;
    }
    this.queueVersion++;
    this.changed();
  }

  cycleRepeat(): void {
    this.repeat = this.repeat === "off" ? "all" : this.repeat === "all" ? "one" : "off";
    this.changed();
  }

  stop(): void {
    this.save();
    removeEventListener("pagehide", this.saveNow);
    this.audio.pause();
    this.listeners = [];
    if ("mediaSession" in navigator) {
      navigator.mediaSession.metadata = null;
      for (const a of ["play", "pause", "nexttrack", "previoustrack", "seekto"] as MediaSessionAction[]) {
        try {
          navigator.mediaSession.setActionHandler(a, null);
        } catch {
          /* unsupported action */
        }
      }
    }
  }

  /** The playing song's file was rewritten (its tags edited): read it again from the same place. */
  reloadCurrent(): void {
    const t = this.current;
    if (!t || !this.audio.src) return;
    const playing = this.playing;
    this.restorePosition = this.audio.currentTime || this.restorePosition;
    this.audio.src = `/api/music/file?id=${encodeURIComponent(t.id)}&t=${Date.now()}`;
    if (playing) void this.audio.play().catch(() => undefined);
    this.changed();
  }

  private load(t: MusicTrackDto, play: boolean): void {
    this.finished = false;
    this.audio.src = `/api/music/file?id=${encodeURIComponent(t.id)}`;
    if (play) {
      this.hidden = false;
      void this.audio.play().catch(() => undefined);
    }
    this.changed();
  }

  private onEnded(): void {
    if (this.repeat === "one") {
      this.audio.currentTime = 0;
      void this.audio.play().catch(() => undefined);
      return;
    }
    this.next(true);
  }

  private onError(): void {
    if (!this.audio.getAttribute("src")) return;
    const t = this.current;
    this.failures++;
    toast(`Couldn't play "${t?.title ?? "this song"}". ${this.failures > 3 ? "Stopped after several in a row." : "Skipping it."}`, "warn", [], 4000);
    if (this.failures <= 3 && this.queue.length > 1) setTimeout(() => this.next(true), 500);
    this.emit();
  }

  private setupMediaSession(): void {
    if (!("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    const set = (a: MediaSessionAction, fn: MediaSessionActionHandler) => {
      try {
        ms.setActionHandler(a, fn);
      } catch {
        /* unsupported */
      }
    };
    set("play", () => this.resume());
    set("pause", () => this.audio.pause());
    set("nexttrack", () => this.next());
    set("previoustrack", () => this.prev());
    set("seekto", (d) => d.seekTime !== undefined && this.seek(d.seekTime));
  }

  private updateMediaSession(): void {
    if (!("mediaSession" in navigator)) return;
    const t = this.current;
    const ms = navigator.mediaSession;
    // The podcast player has the OS's controls while it's the one that played last.
    if (!this.playing && ms.metadata?.album === "Podcast") return;
    if (!t) {
      ms.metadata = null;
      return;
    }
    if (ms.metadata?.title !== t.title || ms.metadata?.album !== t.album || ms.metadata?.artist !== t.artist) {
      ms.metadata = new MediaMetadata({ title: t.title, artist: t.artist, album: t.album, artwork: [{ src: location.origin + coverUrl(t.id) }] });
    }
    ms.playbackState = this.playing ? "playing" : "paused";
  }

  private saveSoon(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, 2000);
  }

  /**
   * The small value (the place, volume and modes) whenever it differs from what was written last; the queue
   * only when it has changed since it was written. Both in one go, so they agree with each other.
   */
  private save(): void {
    const state = stateText(
      {
        index: this.index,
        position: this.audio.currentTime || this.restorePosition,
        volume: this.audio.volume,
        muted: this.audio.muted,
        shuffle: this.shuffle,
        repeat: this.repeat,
        hidden: this.hidden,
        finished: this.finished,
      },
      this.queue[this.index] ?? null,
    );
    try {
      if (this.savedQueue !== this.queueVersion) {
        localStorage.setItem(QUEUE_KEY, queueText({ queue: this.queue, order: this.unshuffled }));
        this.savedQueue = this.queueVersion;
      }
      if (state !== this.savedState) {
        localStorage.setItem(STATE_KEY, state);
        this.savedState = state;
      }
    } catch {
      /* storage full */
    }
  }
}

function shuffled<T>(a: T[]): T[] {
  const out = a.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// --- the playing bar -------------------------------------------------------------------------

function cover(id: string | null, cls: string): HTMLElement {
  const box = h("span", { class: `music-cover ${cls}`, html: icons.music });
  if (id) {
    const img = h("img", { src: coverUrl(id), alt: "", loading: "lazy", decoding: "async" }) as HTMLImageElement;
    img.addEventListener("error", () => img.remove());
    box.append(img);
  }
  return box;
}

export class NowPlaying {
  readonly el: HTMLElement;
  private readonly player: Player;
  private readonly openLibrary: () => void;
  private variant: Appearance["musicBar"] = "sidebar";
  private refs: {
    cover: HTMLElement;
    coverId: string | null;
    title: HTMLElement;
    artist: HTMLElement;
    play: HTMLButtonElement;
    seek: HTMLInputElement | null;
    progress: HTMLElement | null;
    time: HTMLElement | null;
    total: HTMLElement | null;
    shuffle: HTMLButtonElement | null;
    repeat: HTMLButtonElement | null;
    mute: HTMLButtonElement | null;
    volume: HTMLInputElement | null;
  } | null = null;
  private seeking = false;
  /** What's on screen, so an update only touches what changed. */
  private shown: Record<string, string | boolean> = {};
  private lastTimeUpdate = 0;
  private readonly openQueue: () => void;

  constructor(player: Player, openLibrary: () => void, openQueue: () => void) {
    this.player = player;
    this.openLibrary = openLibrary;
    this.openQueue = openQueue;
    this.el = h("div", { class: "now-playing", role: "region", "aria-label": "Music player" });
    player.onChange((kind) => {
      // Nobody can see the window: the position catches up when it shows again.
      if (kind === "time" && document.hidden) return;
      // Performance mode: the position moves once a second, not four times.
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

  /** Taken away (the add-on was switched off). */
  dispose(): void {
    document.removeEventListener("visibilitychange", this.onVisible);
    this.refs = null;
  }

  setVariant(v: Appearance["musicBar"]): void {
    this.variant = v;
    this.build();
  }

  private btn(cls: string, label: string, html: string, run: () => void): HTMLButtonElement {
    return h("button", { class: `icon-btn np-${cls}`, title: label, "aria-label": label, html, onclick: run }) as HTMLButtonElement;
  }

  private build(): void {
    const p = this.player;
    const v = this.variant;
    this.el.className = `now-playing np-${v}`;
    const title = h("span", { class: "np-title" });
    const artist = h("span", { class: "np-artist" });
    const play = this.btn("play", "Play", ICONS.play, () => p.toggle());
    const prev = this.btn("prev", "Previous", ICONS.prev, () => p.prev());
    const next = this.btn("next", "Next", ICONS.next, () => p.next());
    const coverEl = h("span", { class: "np-cover-slot" });
    // The playing song opens the queue: the whole list being played, at this song (drag songs there to reorder them).
    const info = h("button", { class: "np-info", title: "Show the queue", onclick: () => (p.current ? this.openQueue() : this.openLibrary()) }, coverEl, h("span", { class: "np-text" }, title, artist));
    let seek: HTMLInputElement | null = null;
    let progress: HTMLElement | null = null;
    let time: HTMLElement | null = null;
    let total: HTMLElement | null = null;
    let shuffle: HTMLButtonElement | null = null;
    let repeat: HTMLButtonElement | null = null;
    let mute: HTMLButtonElement | null = null;
    let volume: HTMLInputElement | null = null;
    if (v !== "statusbar") {
      seek = h("input", { type: "range", class: "np-seek", min: "0", max: "1000", value: "0", step: "1", "aria-label": "Position" }) as HTMLInputElement;
      seek.addEventListener("input", () => {
        this.seeking = true;
        if (time) time.textContent = formatTime((Number(seek!.value) / 1000) * (p.audio.duration || 0));
      });
      seek.addEventListener("change", () => {
        this.seeking = false;
        p.seek((Number(seek!.value) / 1000) * (p.audio.duration || 0));
      });
      time = h("span", { class: "np-time" });
      total = h("span", { class: "np-time" });
      shuffle = this.btn("shuffle", "Shuffle", ICONS.shuffle, () => p.toggleShuffle());
      repeat = this.btn("repeat", "Repeat", ICONS.repeat, () => p.cycleRepeat());
    } else {
      progress = h("span", { class: "np-progress" }, h("span", { class: "np-progress-fill" }));
    }
    // Volume in every layout: a mute button and a slider (the mouse wheel over either turns it up or down).
    mute = this.btn("mute", "Mute", ICONS.volume, () => p.toggleMute());
    volume = h("input", { type: "range", class: "np-volume", min: "0", max: "100", step: "0.5", "aria-label": "Volume", title: "Volume" }) as HTMLInputElement;
    volume.addEventListener("input", () => p.setVolume(Number(volume!.value) / 100));
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      p.nudgeVolume(e.deltaY < 0 ? 0.025 : -0.025);
    };
    volume.addEventListener("wheel", wheel, { passive: false });
    mute.addEventListener("wheel", wheel, { passive: false });
    const lib = this.btn("library", "Music library", ICONS.library, () => this.openLibrary());
    const close = this.btn("close", "Close the player (stops the music)", ICONS.close, () => p.dismiss());
    const controls = h("div", { class: "np-controls" }, ...(shuffle ? [shuffle] : []), prev, play, next, ...(repeat ? [repeat] : []));
    if (v === "statusbar") {
      this.el.replaceChildren(controls, info, progress!, mute, volume, close);
    } else if (v === "sidebar") {
      this.el.replaceChildren(
        h("div", { class: "np-row" }, info, lib, close),
        h("div", { class: "np-row np-seek-row" }, time!, seek!, total!),
        h("div", { class: "np-row np-controls-row" }, controls, h("div", { class: "np-volume-box" }, mute, volume)),
      );
    } else {
      this.el.replaceChildren(info, h("div", { class: "np-middle" }, controls, h("div", { class: "np-seek-row" }, time!, seek!, total!)), h("div", { class: "np-right" }, mute, volume, lib, close));
    }
    this.refs = { cover: coverEl, coverId: null, title, artist, play, seek, progress, time, total, shuffle, repeat, mute, volume };
    this.shown = {};
    this.update();
  }

  private update(): void {
    const r = this.refs;
    if (!r) return;
    const p = this.player;
    const t = p.current;
    const id = t?.id ?? null;
    if (id !== r.coverId) {
      r.coverId = id;
      r.cover.replaceChildren(cover(id, "np-cover"));
    }
    // Only what changed is written: this runs four times a second while playing.
    const set = (key: string, value: string | boolean, apply: () => void) => {
      if (this.shown[key] === value) return;
      this.shown[key] = value;
      apply();
    };
    const title = t ? t.title : p.library.length ? "Nothing playing" : "Music";
    const sub = t ? [t.artist, t.album].filter(Boolean).join(" · ") : p.library.length ? "Choose something in the library" : "Open the library to choose a folder";
    set("title", title, () => (r.title.textContent = title));
    set("sub", sub, () => (r.artist.textContent = sub));
    set("tip", t ? `${t.title} — ${t.artist}` : "", () => (this.el.title = t ? `${t.title} — ${t.artist}` : ""));
    const playing = p.playing;
    set("playing", playing, () => {
      r.play.innerHTML = playing ? ICONS.pause : ICONS.play;
      r.play.title = playing ? "Pause" : "Play";
      r.play.setAttribute("aria-label", r.play.title);
    });
    const dur = p.audio.duration || t?.duration || 0;
    const pos = p.audio.currentTime || 0;
    if (r.seek && !this.seeking) {
      const v = String(dur ? Math.round((pos / dur) * 1000) : 0);
      set("seek", v, () => (r.seek!.value = v));
    }
    if (r.time && !this.seeking) {
      const v = formatTime(pos);
      set("time", v, () => (r.time!.textContent = v));
    }
    if (r.total) {
      const v = formatTime(dur || null);
      set("total", v, () => (r.total!.textContent = v));
    }
    if (r.progress) {
      // A transform, not a width: no layout, just compositing.
      const v = `scaleX(${dur ? Math.round((pos / dur) * 1000) / 1000 : 0})`;
      set("progress", v, () => ((r.progress!.firstElementChild as HTMLElement).style.transform = v));
    }
    if (r.shuffle) set("shuffle", p.shuffle, () => r.shuffle!.setAttribute("aria-pressed", String(p.shuffle)));
    if (r.repeat) {
      set("repeat", p.repeat, () => {
        r.repeat!.setAttribute("aria-pressed", String(p.repeat !== "off"));
        r.repeat!.title = p.repeat === "one" ? "Repeat: this song" : p.repeat === "all" ? "Repeat: all" : "Repeat: off";
        r.repeat!.classList.toggle("np-repeat-one", p.repeat === "one");
      });
    }
    const silent = p.audio.muted || p.audio.volume === 0;
    if (r.mute) {
      set("muted", `${silent} ${p.audio.muted}`, () => {
        r.mute!.innerHTML = silent ? ICONS.muted : ICONS.volume;
        r.mute!.title = p.audio.muted ? "Unmute" : "Mute";
        r.mute!.setAttribute("aria-label", r.mute!.title);
      });
    }
    if (r.volume && document.activeElement !== r.volume) {
      const v = String(Math.round((p.audio.muted ? 0 : p.audio.volume) * 200) / 2);
      set("volume", v, () => (r.volume!.value = v));
    }
    set("hidden", p.hidden, () => this.onHidden(p.hidden));
  }

  /** The bar was closed or came back (MusicAddon hides its slot). */
  onHidden: (hidden: boolean) => void = () => undefined;
}

// --- the library view --------------------------------------------------------------------------

/** A song's row (not the marker at the end of a list that is still being filled). */
const isTrackRow = (el: Element | null | undefined): el is HTMLElement => el instanceof HTMLElement && el.classList.contains("music-track");

/** Artists on a genre's page before "Show all" (a broad genre can have hundreds). */
const MAX_CHIPS = 40;
/** Artists changed in one save (the server's limit: server/musicgenres.ts). */
const MAX_AT_ONCE = 5000;

type View = Appearance["musicView"] | "queue";
type Detail = { kind: "album"; key: string } | { kind: "artist"; name: string } | { kind: "folder"; root: number; path: string } | { kind: "genre"; name: string } | null;

/** Genres before the server has said (and on an older server): none, and they can be given. */
const NO_GENRES: MusicGenresDto = { version: 0, available: true, synced: false, artists: {} };

export class LibraryView {
  readonly el: HTMLElement;
  private readonly player: Player;
  private readonly body: HTMLElement;
  private readonly search: HTMLInputElement;
  private readonly tabs = new Map<View, HTMLButtonElement>();
  private readonly status: HTMLElement;
  private readonly sortSelect: HTMLSelectElement;
  private readonly genreSelect: HTMLSelectElement;
  private readonly layoutBtn: HTMLButtonElement;
  private lib: MusicLibraryDto = EMPTY_LIBRARY;
  private prefs: Appearance;
  private readonly setPrefs: (p: Partial<Appearance>) => void;
  private view: View;
  private detail: Detail = null;
  private query = "";
  /** The genre Albums, Artists, Songs and Folders are narrowed to (its key, or NO_GENRE); "" = all. */
  private genre = "";
  /** What the genre box lists now, so it's only filled again when that changes. */
  private genreOptions = "";
  /** Where the list was before a page (album, artist…) opened over it, and the tab it was: Back goes there. */
  private listPlace: { view: View; scroll: number } | null = null;
  private returning = false;
  private drawnView: View = "albums";
  /** Artists ticked in the Artists list, to change their genres together; the last one ticked (Shift goes on from it), and the names listed. */
  private readonly picked = new Set<string>();
  private lastPick = "";
  private listedArtists: string[] = [];
  private pickBar: HTMLElement | null = null;
  /** Takes away the message with the last Undo for genres: an older one would put back lists from before later changes. */
  private closeUndo: (() => void) | null = null;
  /** The genre whose page lists every artist (they're cut short at MAX_CHIPS). */
  private allArtistsOf = "";
  /** The last search made, and the tab it was made on (Enter in the search box goes back to it). */
  private lastSearch: { text: string; view: View } | null = null;
  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  private loaded = false;
  private loading: Promise<void> | null = null;
  private readonly choosers = new Map<"change" | "add" | "find", import("./folderpicker.ts").FolderPicker>();
  private readonly onClosed: () => void;
  /** Grouping, sorting and search results for this library, made once (a big library has tens of thousands of songs). */
  private memo: { tracks: MusicTrackDto[]; hay: string[] | null; made: Map<string, unknown> } = { tracks: [], hay: null, made: new Map() };
  /** The genres given to artists (each a playlist), read the first time the library opens. */
  private genres: MusicGenresDto = NO_GENRES;
  private genresLoaded = false;
  private genresLoading: Promise<void> | null = null;
  /** Counts changes to `genres` (the server's and the ones shown before it answers), for genreIdx(). */
  private genresRev = 0;
  private genreMemo: { rev: number; tracks: MusicTrackDto[]; all: Record<string, string[]>; idx: Map<string, Genre> } | null = null;
  /** Counts saves sent: only the latest one's answer replaces what's shown (an earlier one doesn't know the later change). */
  private genreSaves = 0;
  /** Lists still being filled as they scroll: stopped on the next render. */
  private observers: IntersectionObserver[] = [];
  private fillers: ((bottom: number) => void)[] = [];

  constructor(player: Player, prefs: Appearance, setPrefs: (p: Partial<Appearance>) => void, onClosed: () => void) {
    this.player = player;
    this.prefs = prefs;
    this.setPrefs = setPrefs;
    this.onClosed = onClosed;
    this.view = prefs.musicView;
    this.search = h("input", { type: "search", class: "text-input music-search", placeholder: "Search music", "aria-label": "Search music", spellcheck: "false" }) as HTMLInputElement;
    this.search.addEventListener("input", () => {
      if (this.searchTimer) clearTimeout(this.searchTimer);
      this.searchTimer = setTimeout(() => {
        this.query = this.search.value.trim().toLowerCase();
        // An album, artist or folder page (or the queue) doesn't search: show the results instead.
        if (this.query && this.detail) this.detail = null;
        if (this.query && this.view === "queue") this.view = "songs";
        if (this.query) this.lastSearch = { text: this.search.value, view: this.view };
        this.render();
      }, 60); // searching is quick now (search text made once, first rows only)
    });
    // Enter in the box goes back to the results of its search (after opening an artist or album from
    // them, or anything else); in an empty box, to the last search made.
    this.search.addEventListener("keydown", (e) => {
      // Esc with a search typed clears it (and only that: not back a page or close too).
      if (e.key === "Escape" && this.search.value) {
        e.preventDefault();
        e.stopPropagation();
        this.search.value = "";
        this.search.dispatchEvent(new Event("input"));
        return;
      }
      if (e.key !== "Enter" || e.isComposing) return;
      e.preventDefault();
      if (this.searchTimer) clearTimeout(this.searchTimer);
      const last = this.lastSearch;
      if (!this.search.value.trim() && last) this.search.value = last.text;
      const text = this.search.value.trim();
      if (!text) return;
      this.query = text.toLowerCase();
      this.detail = null;
      if (last && last.text.trim().toLowerCase() === this.query) this.view = last.view;
      if (this.view === "queue") this.view = "songs";
      this.lastSearch = { text: this.search.value, view: this.view };
      this.render();
      this.body.scrollTop = 0;
    });
    const tabs = h("div", { class: "segmented music-tabs", role: "tablist", "aria-label": "Library" });
    for (const [v, label] of [["albums", "Albums"], ["artists", "Artists"], ["songs", "Songs"], ["folders", "Folders"], ["playlists", "Playlists"], ["queue", "Queue"]] as [View, string][]) {
      const b = h("button", { role: "tab", "data-view": v, onclick: () => this.show(v) }, label) as HTMLButtonElement;
      this.tabs.set(v, b);
      tabs.append(b);
    }
    this.sortSelect = h(
      "select",
      { class: "music-sort", "aria-label": "Sort by", title: "Sort by" },
      ...(["artist", "album", "title", "year"] as const).map((s) => h("option", { value: s }, `Sort: ${s[0].toUpperCase()}${s.slice(1)}`)),
    ) as HTMLSelectElement;
    this.sortSelect.addEventListener("change", () => this.setPrefs({ musicSort: this.sortSelect.value as Appearance["musicSort"] }));
    this.genreSelect = h("select", { class: "music-genre-filter", "aria-label": "Show one genre", title: "Show one genre", hidden: true }) as HTMLSelectElement;
    this.genreSelect.addEventListener("change", () => {
      this.genre = this.genreSelect.value;
      this.detail = null;
      this.picked.clear(); // another list: nothing stays ticked out of sight
      this.render();
      this.body.scrollTop = 0;
    });
    this.layoutBtn = h("button", { class: "btn btn-small music-layout", onclick: () => this.setPrefs({ musicLayout: this.prefs.musicLayout === "grid" ? "list" : "grid" }) }) as HTMLButtonElement;
    this.status = h("div", { class: "music-status" });
    this.body = h("div", { class: "music-body", tabindex: "-1" });
    this.el = h(
      "section",
      { class: "music-view", role: "dialog", "aria-label": "Music library", hidden: true },
      h(
        "header",
        { class: "music-head" },
        h("h2", {}, "Music"),
        tabs,
        h("span", { class: "spacer" }),
        this.search,
        this.genreSelect,
        this.sortSelect,
        this.layoutBtn,
        h("button", { class: "icon-btn", title: "Close (Esc)", "aria-label": "Close the music library", html: icons.close, onclick: () => this.close() }),
      ),
      this.status,
      this.body,
    );
    this.el.classList.toggle("strong-playing", prefs.musicBoldPlaying);
    // Esc: a text box with something in it clears first (its own handler), else back a page, else close.
    this.el.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        this.escape();
      }
    });
    player.onChange((kind) => kind === "state" && this.playerChanged());
    // Typing anywhere in the library (not in a field) searches: the key goes into the search box.
    this.el.addEventListener("keydown", (e) => {
      if (e.key.length !== 1 || e.key === " " || e.ctrlKey || e.metaKey || e.altKey || e.isComposing || e.defaultPrevented) return;
      const t = e.target as HTMLElement;
      if (t === this.search || t.closest("input, select, textarea, [contenteditable]")) return;
      // A fresh search, as type-to-find does (the next keys go straight into the box, which now has the focus).
      e.preventDefault();
      this.search.focus();
      this.search.value = e.key;
      this.search.dispatchEvent(new Event("input"));
    });
    // Space plays or pauses, unless typing or on a button.
    this.el.addEventListener("keydown", (e) => {
      if (e.key !== " " || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target as HTMLElement;
      if (t.closest("input, select, textarea, button")) return;
      e.preventDefault();
      this.player.toggle();
    });
  }

  /** The library at the queue, scrolled to the playing song (which has the focus, so the keys work there). */
  showQueue(): void {
    this.view = "queue";
    this.detail = null;
    this.query = "";
    this.search.value = "";
    if (this.isOpen) this.render();
    else this.open();
    const row = this.body.querySelector<HTMLElement>(".music-queue .music-track.current");
    if (!row) return;
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: "center" });
  }

  /** The library at the playing song's album. */
  showAlbumOf(t: MusicTrackDto): void {
    this.view = "albums";
    this.detail = { kind: "album", key: albumKey(t) };
    this.query = "";
    this.search.value = "";
    if (this.isOpen) this.render();
    else this.open();
    this.body.scrollTop = 0;
    this.body.querySelector<HTMLElement>(".music-track.playing")?.focus();
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  /** Esc: back a page (album, artist, folder, genre), else untick the artists, else close. */
  escape(): void {
    if (this.detail) this.back();
    else if (this.picked.size) this.pickNone();
    else this.close();
  }

  open(): void {
    this.el.hidden = false;
    if (!this.loaded) void this.refresh();
    else this.render();
    if (!this.genresLoaded) void this.refreshGenres();
    this.search.focus();
  }

  close(): void {
    if (this.el.hidden) return;
    this.el.hidden = true;
    this.picked.clear();
    this.onClosed();
  }

  setPrefsValue(p: Appearance): void {
    const changed = p.musicSort !== this.prefs.musicSort || p.musicLayout !== this.prefs.musicLayout || p.musicFolderTags !== this.prefs.musicFolderTags;
    this.prefs = p;
    this.el.classList.toggle("strong-playing", p.musicBoldPlaying);
    if (changed && this.isOpen) this.render();
  }

  /** Fetch the library again (start, rescans, other folders); not when `version` is the one already here. */
  refresh(version?: number): Promise<void> {
    if (version !== undefined && this.loaded && version === this.lib.version) return Promise.resolve();
    if (this.loading) {
      // One is on its way, but it may have left before this change: fetch again after it.
      this.again = true;
      return this.loading;
    }
    this.loading = (async () => {
      try {
        const lib = await api.music();
        const same = this.loaded && lib.version === this.lib.version;
        this.lib = lib;
        coverToken = lib.covers ? `&v=${lib.covers.toString(36)}` : "";
        this.loaded = true;
        if (same) return;
      } catch (err) {
        this.lib = { ...EMPTY_LIBRARY, error: (err as Error).message };
      }
      this.player.setLibrary(this.lib.tracks);
      if (this.isOpen) this.render();
    })().finally(() => {
      this.loading = null;
      if (this.again) {
        this.again = false;
        void this.refresh();
      }
    });
    return this.loading;
  }
  private again = false;

  // --- genres (the Playlists tab, the genre box) ----------------------------------------------------------------

  /** Fetch the genres again (first open, or another window or computer changed them). */
  refreshGenres(): Promise<void> {
    this.genresLoading ??= (async () => {
      try {
        const g = await api.musicGenres();
        const same = this.genresLoaded && JSON.stringify(g.artists) === JSON.stringify(this.genres.artists) && g.available === this.genres.available && g.synced === this.genres.synced;
        this.genres = g;
        this.genresLoaded = true;
        if (same) return;
        this.genresRev++;
        if (!this.isOpen) return;
        if (this.showsGenres()) this.render();
        else this.fillGenreSelect();
      } catch {
        // An older server, or none yet: none to show (they can still be given if it answers next time).
      }
    })().finally(() => (this.genresLoading = null));
    return this.genresLoading;
  }

  /** The server says the genres changed (the music-genres event): fetched again unless that's what's here. */
  genresChanged(version: number): void {
    if (this.genresLoaded && version !== this.genres.version) void this.refreshGenres();
  }

  /** Does what shows now draw genres, or is it narrowed to one? */
  private showsGenres(): boolean {
    const d = this.detail;
    return d ? d.kind === "artist" || d.kind === "genre" : this.view === "playlists" || this.view === "artists" || !!this.shownGenre;
  }

  /** Every artist's genres (given, else from their songs' tags) and every genre with its artists and song count, made again when the genres or the library change. */
  private genreState() {
    const m = this.genreMemo;
    if (m && m.rev === this.genresRev && m.tracks === this.lib.tracks) return m;
    const all = allGenres(this.genres.artists, this.auto());
    return (this.genreMemo = { rev: this.genresRev, tracks: this.lib.tracks, all, idx: genreIndex(all, this.lib.tracks) });
  }

  /** Artists' genres by their songs' tags alone. */
  private auto(): Record<string, string[]> {
    return this.made("autoGenres", () => autoGenres(this.lib.tracks));
  }

  private genreIdx(): Map<string, Genre> {
    return this.genreState().idx;
  }

  private genresOf(artist: string): string[] {
    return this.genreState().all[artist] ?? [];
  }

  /** The genre what's showing is narrowed to: Playlists and the queue never are. */
  private get shownGenre(): string {
    return this.view === "playlists" || this.view === "queue" ? "" : this.genre;
  }

  /** What the genre box lets through; null = everything. */
  private genreFilter() {
    const key = this.shownGenre;
    if (!key) return null;
    return this.made(`genre:${this.filterId}`, () => genreFilter(key, this.genreIdx(), this.genreState().all));
  }

  /** The genre box's part of a memo key (the genres may change under it). */
  private get filterId(): string {
    return this.shownGenre ? `${this.genresRev}:${this.shownGenre}` : "";
  }

  /** The genre box: the broad genres and the owner's own that have songs here, and "No genre" to find the artists without. */
  private fillGenreSelect(): void {
    const genres = filterGenres(this.genreIdx());
    const { song } = this.made(`nogenre:${this.genresRev}`, () => genreFilter(NO_GENRE, this.genreIdx(), this.genreState().all));
    const none = this.made(`nogenre-songs:${this.genresRev}`, () => this.lib.tracks.reduce((n, t) => n + (song(t) ? 1 : 0), 0));
    // The chosen one has no songs any more (its last artist was moved out of it): everything again.
    const settled = this.genresLoaded && !this.lib.scanning && this.lib.tracks.length > 0;
    if (settled && this.genre && !(this.genre === NO_GENRE ? none : genres.some((g) => g.key === this.genre))) this.genre = "";
    const rows = [["", "All genres"], ...genres.map((g) => [g.key, `${g.name} (${g.songs})`]), ...(none ? [[NO_GENRE, `No genre (${none})`]] : [])];
    const now = JSON.stringify(rows);
    if (now !== this.genreOptions) {
      this.genreOptions = now;
      this.genreSelect.replaceChildren(...rows.map(([value, label]) => h("option", { value }, label)));
    }
    this.genreSelect.value = this.genre;
    this.genreSelect.classList.toggle("on", !!this.genre);
    this.genreSelect.hidden = !genres.length || this.view === "playlists" || this.view === "queue";
  }

  /** An artist's genres after one was taken off: none left is "none", kept, only if their songs' tags say some (else tags added later count). */
  private leftWith(artist: string, genres: string[]): string[] | null {
    return genres.length || this.auto()[artist] ? genres : null;
  }

  /** Set artists' genres: shown at once, then saved (the list is fetched again if that fails). `focus`: a field to put the cursor back in. */
  private async setGenres(changes: GenreChanges, focus?: string): Promise<void> {
    if (!Object.keys(changes).length) return;
    this.closeUndo?.();
    this.closeUndo = null;
    const next = { ...this.genres.artists };
    for (const [a, list] of Object.entries(changes)) {
      if (list) next[a] = list; // [] too: none, whatever their songs' tags say
      else delete next[a];
    }
    // In the server's order, so its answer is seen to be the same (and isn't drawn again).
    const artists = Object.fromEntries(Object.keys(next).sort().map((a) => [a, next[a]]));
    this.genres = { ...this.genres, artists };
    this.genresRev++;
    this.renderKeepingFocus(focus);
    const save = ++this.genreSaves;
    try {
      const g = await api.setMusicGenres(changes);
      if (save !== this.genreSaves) return; // a later save is on its way, and its answer has this one in it
      const same = JSON.stringify(g.artists) === JSON.stringify(this.genres.artists);
      this.genres = g;
      if (same) return;
      this.genresRev++;
      if (this.isOpen && this.showsGenres()) this.renderKeepingFocus(focus);
    } catch (err) {
      toast(`Couldn't save the genres: ${(err as Error).message}`, "error");
      this.genresLoaded = false;
      await this.refreshGenres();
      this.genresRev++;
      if (this.isOpen && this.showsGenres()) this.render();
    }
  }

  /** Draw again, keeping the page where it was and the cursor in the field `focus` names. */
  private renderKeepingFocus(focus?: string): void {
    if (!this.isOpen) return;
    const scroll = this.body.scrollTop;
    this.render();
    this.body.scrollTop = scroll;
    if (focus) this.body.querySelector<HTMLElement>(focus)?.focus();
  }

  /** An artist's genres from the files' tags, and each genre's artists by tag (suggestions). */
  private tags() {
    return this.made("tagGenres", () => tagIndex(this.lib.tracks));
  }

  /** Every artist in the library, sorted (for "Add an artist…"). */
  private artistNames(): string[] {
    return this.made("artistNames", () => [...new Set(this.lib.tracks.map(artistOf))].sort(cmp));
  }

  /** A text box with suggestions to pick from (filled when first used: a big library has thousands of artists). */
  private pickBox(cls: string, placeholder: string, options: () => string[], pick: (value: string) => void): HTMLElement {
    const id = `${cls}-options`;
    const list = h("datalist", { id });
    const input = h("input", { type: "text", class: `text-input ${cls}`, placeholder, "aria-label": placeholder, list: id, spellcheck: "false", autocomplete: "off" }) as HTMLInputElement;
    input.addEventListener("focus", () => {
      if (list.childElementCount) return;
      const frag = document.createDocumentFragment();
      for (const o of options()) frag.append(h("option", { value: o }));
      list.append(frag);
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        const v = input.value.trim();
        if (v) pick(v);
      } else if (e.key === "Escape" && input.value) {
        e.stopPropagation(); // clears the box rather than leaving the page
        input.value = "";
      }
    });
    return h("span", { class: "music-pick" }, input, list);
  }

  /** A genre or artist as a chip: its name opens it, × takes it off. */
  private chip(cls: string, name: string, title: string, open: () => void, remove: (() => void) | null, removeLabel: string): HTMLElement {
    return h(
      "span",
      { class: `music-genre-chip${remove ? "" : " music-genre-chip-plain"}${cls ? ` ${cls}` : ""}`, "data-name": name },
      h("button", { class: "music-genre-name", title, onclick: open }, name),
      remove ? h("button", { class: "icon-btn music-genre-remove", title: removeLabel, "aria-label": removeLabel, html: ICONS.close, onclick: remove }) : null,
    );
  }

  /**
   * The artist page's genres: chips, a box to add one, and others their songs' tags say to add with a click.
   * Until they're changed they come from the tags; any change here makes them the owner's, for good.
   */
  private artistGenres(artist: string): HTMLElement {
    const mine = this.genresOf(artist);
    const row = h("div", { class: "music-genres", "aria-label": "Genres", hidden: !this.genresLoaded }, h("span", { class: "music-genres-label" }, "Genres"));
    if (!this.genresLoaded) return row;
    const openGenre = (name: string) => {
      this.view = "playlists";
      this.detail = { kind: "genre", name };
      this.render();
      this.body.scrollTop = 0;
    };
    for (const g of mine) {
      const broad = familiesOfGenre(g).filter((f) => genreKey(f) !== genreKey(g));
      const title = `Open the ${g} playlist${broad.length ? ` (they're in ${broad.join(" and ")} too)` : ""}`;
      row.append(this.chip("", g, title, () => openGenre(g), this.genres.available ? () => void this.setGenres({ [artist]: this.leftWith(artist, withoutGenre(mine, genreKey(g))) }) : null, `Take ${g} off ${artist}`));
    }
    if (mine.length && !Object.hasOwn(this.genres.artists, artist)) row.append(h("span", { class: "music-genres-note music-genres-auto", title: "Add or take off any that aren't right: the ones you leave are kept" }, "from the songs' tags"));
    if (!this.genres.available) {
      row.append(h("span", { class: "music-genres-note" }, mine.length ? "" : "Genres are kept in your notes folder: set one up in Settings to give artists genres."));
      return row;
    }
    const add = (typed: string) => {
      const name = spellGenre(this.genreIdx(), typed);
      if (name) void this.setGenres({ [artist]: withGenre(mine, name) }, ".music-genre-input");
    };
    const fromTags = suggestGenres(this.tags().genresOf.get(artist) ?? [], mine);
    row.append(
      this.pickBox("music-genre-input", mine.length ? "Add another genre…" : "Add a genre…", () => {
        const names = [...this.genreIdx().values()].map((g) => g.name);
        for (const t of [...FAMILIES, ...fromTags]) if (!names.some((n) => genreKey(n) === genreKey(t))) names.push(t);
        return names.sort(cmp);
      }, add),
    );
    if (fromTags.length) {
      row.append(
        h("span", { class: "music-genres-label music-genres-from" }, "From its songs' tags:"),
        ...fromTags.slice(0, 8).map((t) => h("button", { class: "btn btn-small music-genre-suggest", title: `Give ${artist} the genre ${t}`, onclick: () => add(t) }, `+ ${t}`)),
      );
    }
    const auto = this.auto()[artist];
    if (auto && Object.hasOwn(this.genres.artists, artist)) {
      row.append(h("button", { class: "btn btn-small music-genre-reset", title: `Undo your changes to ${artist}'s genres: ${auto.join(", ")}`, onclick: () => void this.setGenres({ [artist]: null }) }, "Use the songs' tags"));
    }
    return row;
  }

  /** The Playlists tab: a playlist for each genre, with Play and Shuffle. */
  private playlistList(): HTMLElement {
    const box = h("div", { class: "music-playlists" });
    if (!this.genresLoaded) {
      box.append(h("div", { class: "music-empty" }, h("p", {}, "Reading your playlists…")));
      return box;
    }
    const q = this.query;
    const all = [...this.genreIdx().values()].sort((a, b) => cmp(a.name, b.name));
    const shown = q ? all.filter((g) => g.name.toLowerCase().includes(q) || g.artists.some((a) => a.toLowerCase().includes(q))) : all;
    const create = (typed: string) => {
      const name = spellGenre(this.genreIdx(), typed);
      if (!name) return;
      this.detail = { kind: "genre", name };
      this.render();
      this.body.scrollTop = 0;
      this.body.querySelector<HTMLElement>(".music-artist-input")?.focus();
    };
    const editable = this.genres.available;
    box.append(
      h(
        "div",
        { class: "music-playlists-head" },
        editable ? this.pickBox("music-new-genre", "New genre playlist…", () => [], create) : null,
        h(
          "span",
          { class: "music-genres-note" },
          !editable
            ? "From your songs' tags. The genres you give artists are kept in your notes folder: set one up in Settings to change them."
            : this.genres.synced
              ? "From your songs' tags, and the genres you give artists (kept with your notes, so your other computers have them too)."
              : "From your songs' tags, and the genres you give artists (kept in your notes folder).",
        ),
      ),
    );
    if (!all.length) {
      box.append(
        h(
          "div",
          { class: "music-empty" },
          h("p", {}, editable ? "No playlists yet: your songs' tags name no genres. Each genre you give artists is a playlist of their songs. Open an artist (Artists tab) and add a genre, or type a new genre's name above and add artists to it." : "No playlists yet: your songs' tags name no genres."),
        ),
      );
      return box;
    }
    if (!shown.length) {
      box.append(this.emptyResult());
      return box;
    }
    const play = (g: Genre, shuffle: boolean) => {
      const ids = sortTracks(genreTracks(g.artists, this.lib.tracks), this.prefs.musicSort).map((t) => t.id);
      if (!ids.length) return toast(`No songs by the artists in ${g.name} are in the library.`, "info");
      this.player.playList(ids, shuffle ? Math.floor(Math.random() * ids.length) : 0, shuffle);
    };
    box.append(
      this.lazy(h("div", { class: "music-rows" }), shown, (g) =>
        h(
          "div",
          { class: "music-playlist-row" },
          h(
            "button",
            {
              class: "music-row",
              "data-genre": g.name,
              onclick: () => {
                this.detail = { kind: "genre", name: g.name };
                this.render();
                this.body.scrollTop = 0;
              },
              ondblclick: () => play(g, false),
            },
            h("span", { class: "music-row-icon", html: ICONS.playlist }),
            h("span", { class: "music-card-title" }, g.name),
            h("span", { class: "music-card-sub" }, `${g.artists.length} artist${g.artists.length === 1 ? "" : "s"} · ${g.songs} song${g.songs === 1 ? "" : "s"} · ${g.artists.slice(0, 4).join(", ")}${g.artists.length > 4 ? "…" : ""}`),
          ),
          h(
            "span",
            { class: "music-playlist-actions" },
            h("button", { class: "icon-btn music-playlist-play", title: `Play ${g.name}`, "aria-label": `Play ${g.name}`, html: ICONS.play, onclick: () => play(g, false) }),
            h("button", { class: "icon-btn music-playlist-shuffle", title: `Shuffle ${g.name}`, "aria-label": `Shuffle ${g.name}`, html: ICONS.shuffle, onclick: () => play(g, true) }),
          ),
        ),
      ),
    );
    return box;
  }

  /** A genre's page: its artists (add and take off), then its songs. */
  private genreDetail(name: string): HTMLElement {
    const idx = this.genreIdx();
    const key = genreKey(name);
    const g = idx.get(key);
    const artists = g?.artists ?? [];
    const list = sortTracks(genreTracks(artists, this.lib.tracks), this.prefs.musicSort);
    const total = list.reduce((s, t) => s + (t.duration ?? 0), 0);
    const sub = ["Genre", `${artists.length} artist${artists.length === 1 ? "" : "s"}`, `${list.length} song${list.length === 1 ? "" : "s"}`, total ? formatTime(total) : ""].filter(Boolean).join(" · ");
    const editable = this.genres.available && this.genresLoaded;
    const own = editable && !!g && isOwnGenre(g, this.genres.artists);
    const rename = h("button", { class: "btn music-genre-rename", onclick: () => this.renameGenreBox(head, name) }, "Rename…");
    const remove = h("button", { class: "btn music-genre-delete", title: "Take this genre off every artist (their songs stay)", onclick: () => this.deleteGenre(name) }, "Delete");
    const below = h("div", { class: "music-genres music-genre-artists", "aria-label": "Artists" }, h("span", { class: "music-genres-label" }, "Artists"));
    const some = artists.length > MAX_CHIPS && this.allArtistsOf !== key ? artists.slice(0, MAX_CHIPS) : artists;
    for (const a of some) {
      below.append(
        this.chip(
          "",
          a,
          `Open ${a}`,
          () => {
            this.detail = { kind: "artist", name: a };
            this.render();
            this.body.scrollTop = 0;
          },
          editable ? () => void this.setGenres({ [a]: this.leftWith(a, outOfGenre(this.genresOf(a), key)) }) : null,
          `Take ${a} out of ${name}`,
        ),
      );
    }
    if (some.length < artists.length) {
      below.append(
        h("button", { class: "btn btn-small music-genre-more", onclick: () => ((this.allArtistsOf = key), this.renderKeepingFocus()) }, `Show all ${artists.length}`),
      );
    }
    const addArtist = (typed: string) => {
      const names = this.artistNames();
      const artist = names.find((n) => n === typed) ?? names.find((n) => n.toLowerCase() === typed.toLowerCase());
      if (!artist) return toast(`No artist called “${typed}” in the library.`, "info", [], 3000);
      void this.setGenres({ [artist]: withGenre(this.genresOf(artist), g?.name ?? name) }, ".music-artist-input");
    };
    if (editable) below.append(this.pickBox("music-artist-input", artists.length ? "Add another artist…" : "Add an artist…", () => this.artistNames().filter((n) => !artists.includes(n)), addArtist));
    const head = this.detailHead(g?.name ?? name, sub, list, list.find((t) => t.cover)?.id, undefined, { below, edit: own ? [rename, remove] : [] });
    const parts: Node[] = [head];
    // Artists whose songs' genre tags say this genre, to add with a click (a broad genre has them already,
    // but for those whose genres the owner changed: not offered back).
    const offered = (a: string) => !artists.includes(a) && !(familyNamed(name) && Object.hasOwn(this.genres.artists, a));
    const byTag = editable ? [...(this.tags().artistsOf.get(key) ?? [])].filter(offered).sort(cmp) : [];
    if (byTag.length) {
      parts.push(
        h(
          "div",
          { class: "music-genres music-genre-tagged" },
          h("span", { class: "music-genres-label" }, `Tagged ${g?.name ?? name} in their songs:`),
          ...byTag.slice(0, 24).map((a) => h("button", { class: "btn btn-small music-genre-suggest", title: `Add ${a} to ${name}`, onclick: () => addArtist(a) }, `+ ${a}`)),
          byTag.length > 1
            ? h(
                "button",
                {
                  class: "btn btn-small music-genre-add-all",
                  onclick: () => {
                    const changes: Record<string, string[]> = {};
                    for (const a of byTag) changes[a] = withGenre(this.genresOf(a), g?.name ?? name);
                    void this.setGenres(changes);
                  },
                },
                `Add all ${byTag.length}`,
              )
            : null,
        ),
      );
    }
    if (!artists.length) {
      parts.push(h("div", { class: "music-empty" }, h("p", {}, editable ? `No artists in ${name} yet. Add some above, or give an artist this genre on their page.` : "No artists in this genre.")));
    } else if (!list.length) {
      parts.push(h("div", { class: "music-empty" }, h("p", {}, "None of these artists' songs are in the library on this computer.")));
    } else {
      parts.push(this.trackTable(list, { album: true, artist: true }));
    }
    return h("div", {}, ...parts);
  }

  /** Rename a genre on every artist that has it: the title becomes a text box (Enter renames, Esc doesn't). */
  private renameGenreBox(head: HTMLElement, name: string): void {
    const title = head.querySelector("h3");
    if (!title) return;
    const input = h("input", { type: "text", class: "text-input music-genre-rename-input", value: name, "aria-label": `New name for ${name}`, spellcheck: "false" }) as HTMLInputElement;
    const done = (save: boolean) => {
      const to = cleanGenre(input.value);
      if (!save || !to || to === name) {
        input.replaceWith(title);
        return;
      }
      // Into another genre's spelling if that name is taken ("indie" → "Indie"); its own case may change.
      const spelled = spellGenre(new Map([...this.genreIdx()].filter(([k]) => k !== genreKey(name))), to);
      const changes = renameGenreChanges(this.genres.artists, genreKey(name), spelled);
      this.detail = { kind: "genre", name: spelled };
      void this.setGenres(changes);
      if (!Object.keys(changes).length) this.render();
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) (e.preventDefault(), done(true));
      else if (e.key === "Escape") (e.stopPropagation(), done(false));
    });
    input.addEventListener("blur", () => input.isConnected && done(true));
    title.replaceWith(input);
    input.focus();
    input.select();
  }

  /** Take a genre off every artist (with Undo); back to the playlists. */
  private deleteGenre(name: string): void {
    const key = genreKey(name);
    const before: GenreChanges = {};
    const changes = removeGenreChanges(this.genres.artists, key);
    for (const a of Object.keys(changes)) before[a] = this.genres.artists[a].slice();
    this.detail = null;
    this.view = "playlists";
    void this.setGenres(changes);
    const n = Object.keys(changes).length;
    this.closeUndo = toast(`Deleted the ${name} playlist (taken off ${n} artist${n === 1 ? "" : "s"}).`, "info", [{ label: "Undo", run: () => void this.setGenres(before) }]);
  }

  /** Made once per library: `make()` the first time `key` is asked for, the same thing after that. */
  private made<T>(key: string, make: () => T): T {
    if (this.memo.tracks !== this.lib.tracks) this.memo = { tracks: this.lib.tracks, hay: null, made: new Map() };
    const m = this.memo.made;
    if (m.has(key)) return m.get(key) as T;
    if (m.size > 60) m.clear(); // searches add up
    const v = make();
    m.set(key, v);
    return v;
  }

  /** The songs of the genre in the genre box that match the search (all of them with neither). */
  private matching(): MusicTrackDto[] {
    const q = this.query;
    const all = this.lib.tracks;
    const genre = this.genreFilter();
    if (!q && !genre) return all;
    return this.made(`q:${this.filterId}:${q}`, () => {
      if (!q) return all.filter(genre!.song);
      const hay = (this.memo.hay ??= all.map(haystack));
      const words = q.split(/\s+/);
      return all.filter((t, i) => words.every((w) => hay[i].includes(w)) && (!genre || genre.song(t)));
    });
  }

  /** The genre box's songs, whatever is searched for (Shuffle, the count); null = no genre chosen. */
  private genreSongs(): MusicTrackDto[] | null {
    const genre = this.genreFilter();
    return genre && this.made(`q:${this.filterId}:`, () => this.lib.tracks.filter(genre.song));
  }

  private show(v: View): void {
    this.view = v;
    this.detail = null;
    this.render();
  }

  private back(): void {
    this.detail = null;
    this.returning = true;
    this.render();
  }

  /**
   * "change": play only the chosen folder; "add": add the chosen ones (several at once) to the folders already in the library;
   * "find": where `missing` (a folder that isn't there any more) went, in its place in the list.
   */
  private async chooseFolder(how: "change" | "add" | "find", missing?: string): Promise<void> {
    let picked: string | null = null;
    let pickedMany: string[] | null = null;
    if (hasNativeFolderPicker()) {
      if (how === "add") pickedMany = await pickFoldersNatively();
      else picked = await pickFolderNatively();
    } else {
      let chooser = this.choosers.get(how);
      if (!chooser) {
        const { FolderPicker } = await import("./folderpicker.ts");
        chooser =
          how === "add"
            ? new FolderPicker({ title: "Add music folders", choose: "Add this folder", status: "Tick several to add them all. Their songs join the library; Notes plays them on this computer only.", many: true })
            : how === "find"
              ? new FolderPicker({ title: "Where is this music folder now?", choose: "Use this folder", status: "Choose where the folder went. Its songs come back to the library." })
              : new FolderPicker({ title: "Choose your music folder", choose: "Use this folder", status: "Notes plays music from here, on this computer only." });
        document.body.append(chooser.el);
        this.choosers.set(how, chooser);
      }
      // Start at the last folder that's still there (a missing one can't be opened).
      const there = this.lib.folders.filter((f) => !this.lib.missing.includes(f));
      const start = there[there.length - 1] || undefined;
      if (how === "add") pickedMany = await chooser.pickMany(start);
      else picked = await chooser.pick(start);
    }
    const folders = this.lib.folders;
    if (how === "add") {
      if (!pickedMany?.length) return;
      // Each new one once; ones already in the library are skipped (and said so when that's all of them).
      const fresh: string[] = [];
      for (const f of pickedMany) if (!folders.some((o) => samePath(o, f)) && !fresh.some((o) => samePath(o, f))) fresh.push(f);
      if (!fresh.length) {
        toast(pickedMany.length > 1 ? "Those folders are already in the library." : "That folder is already in the library.", "info", [], 2500);
        return;
      }
      await this.saveFolders([...folders, ...fresh]);
      return;
    }
    if (!picked) return;
    if (how === "find" && missing !== undefined) {
      // Already listed elsewhere: just drop the missing one.
      const dup = folders.some((f) => f !== missing && samePath(f, picked));
      await this.saveFolders(dup ? folders.filter((f) => f !== missing) : folders.map((f) => (f === missing ? picked : f)));
      return;
    }
    await this.saveFolders([picked]);
  }

  private async removeFolder(folder: string): Promise<void> {
    await this.saveFolders(this.lib.folders.filter((f) => f !== folder));
  }

  private async saveFolders(folders: string[]): Promise<void> {
    try {
      await api.updateSettings({ musicFolders: folders });
      this.detail = null;
      await this.refresh();
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  private renderStatus(): void {
    const l = this.lib;
    const n = l.tracks.length;
    const inGenre = this.genreSongs();
    const parts: (Node | string)[] = [];
    if (l.folders.length === 1 && !l.missing.length) parts.push(h("span", { class: "music-folder", title: l.folders[0] }, l.folders[0]));
    else if (l.folders.length) {
      // Several (or one that's gone): each one by name, with a × to take it out of the library.
      // One that isn't there any more (moved, renamed, a drive unplugged) says so, with Find… to point it at its new place.
      // With the tags turned off, only the missing ones keep theirs; the count of folders brings the rest back.
      const tags = this.prefs.musicFolderTags;
      const shown = tags ? l.folders : l.folders.filter((f) => l.missing.includes(f));
      if (l.folders.length > 1) {
        parts.push(
          h(
            "button",
            { class: "btn btn-small music-folder-toggle", title: tags ? "Hide the folder tags" : "Show a tag for each folder", "aria-expanded": String(tags), onclick: () => this.setPrefs({ musicFolderTags: !tags }) },
            `${l.folders.length} folders`,
          ),
        );
      }
      if (shown.length) parts.push(
        h(
          "span",
          { class: "music-folders" },
          ...shown.map((f) => {
            const gone = l.missing.includes(f);
            return h(
              "span",
              { class: `music-folder-chip${gone ? " missing" : ""}`, title: gone ? `${f} isn't there any more (moved, renamed, or on a drive that isn't plugged in)` : f, "data-folder": f },
              h("span", { class: "music-folder" }, baseName(f)),
              gone ? h("span", { class: "music-folder-missing" }, "missing") : null,
              gone ? h("button", { class: "music-folder-find", title: `Show Notes where ${baseName(f)} is now`, onclick: () => void this.chooseFolder("find", f) }, "Find…") : null,
              h("button", { class: "icon-btn music-folder-remove", title: `Take ${f} out of the library`, "aria-label": `Remove the music folder ${f}`, html: ICONS.close, onclick: () => void this.removeFolder(f) }),
            );
          }),
        ),
      );
    }
    if (l.folders.length) parts.push(h("span", { class: "music-count" }, l.scanning ? ` · reading your music… ${n} songs so far` : ` · ${inGenre ? `${inGenre.length} of ` : ""}${n} song${n === 1 ? "" : "s"}`));
    if (l.error) parts.push(h("span", { class: "bad" }, ` ${l.error}`));
    parts.push(h("span", { class: "spacer" }));
    const shuffled = inGenre ?? l.tracks;
    const genreName = inGenre && (this.genre === NO_GENRE ? "these" : this.genreIdx().get(this.genre)?.name);
    if (shuffled.length) parts.push(h("button", { class: "btn btn-small music-shuffle-all", onclick: () => this.player.playList(shuffled.map((t) => t.id), Math.floor(Math.random() * shuffled.length), true) }, `Shuffle ${genreName || "all"}`));
    parts.push(
      h(
        "button",
        { class: "btn btn-small music-change-folder", title: l.folders.length > 1 ? "Play only one folder instead of these" : "", onclick: () => void this.chooseFolder("change") },
        l.folders.length ? "Change folder…" : "Choose music folder…",
      ),
    );
    if (l.folders.length) parts.push(h("button", { class: "btn btn-small music-add-folder", title: "Add another folder to the library", onclick: () => void this.chooseFolder("add") }, "Add folder…"));
    if (l.folders.length) parts.push(h("button", { class: "btn btn-small", disabled: l.scanning, onclick: () => void api.musicRescan().then(() => this.refresh()) }, "Rescan"));
    if (l.tracks.length) parts.push(h("button", { class: "btn btn-small music-dupes", disabled: l.scanning, title: "Find songs that are in the library more than once, and take the extra copies out", onclick: () => void this.cleanDuplicates() }, "Duplicates…"));
    if (l.hidden) {
      parts.push(
        h(
          "button",
          {
            class: "btn btn-small music-unhide",
            title: "Songs taken out of the library (duplicates). Their files are still there.",
            onclick: () => void api.musicUnhide().then(() => this.refresh(), (err: Error) => toast(err.message, "error")),
          },
          `Show ${l.hidden} hidden song${l.hidden === 1 ? "" : "s"}`,
        ),
      );
    }
    this.status.replaceChildren(...parts);
  }

  render(): void {
    for (const [v, b] of this.tabs) {
      b.setAttribute("aria-pressed", String(v === this.view));
      b.setAttribute("aria-selected", String(v === this.view));
    }
    this.sortSelect.value = this.prefs.musicSort;
    this.layoutBtn.textContent = this.prefs.musicLayout === "grid" ? "List" : "Covers";
    this.layoutBtn.title = this.prefs.musicLayout === "grid" ? "Show albums as a list" : "Show albums as covers";
    this.layoutBtn.hidden = !(this.view === "albums" || this.detail?.kind === "artist");
    this.fillGenreSelect();
    this.renderStatus();
    let scroll = this.body.scrollTop;
    // A page opens over a list: Back returns to where the list was.
    if (this.detail) this.listPlace ??= { view: this.drawnView, scroll };
    else {
      if (this.returning && this.listPlace?.view === this.view) scroll = this.listPlace.scroll;
      this.listPlace = null;
    }
    this.returning = false;
    this.drawnView = this.view;
    if (this.view !== "artists") this.picked.clear();
    for (const o of this.observers) o.disconnect();
    this.observers = [];
    this.fillers = [];
    this.queue = null; // queueList() says so when it's the queue that shows
    this.body.replaceChildren(this.content());
    if (!this.detail && scroll) {
      // Back where it was: rows past the first few are only made as they scroll near.
      for (const fill of this.fillers) fill(scroll + this.body.clientHeight);
      this.body.scrollTop = scroll;
    }
    this.markPlaying(true);
  }

  /**
   * `box` with the first rows of `items` now and the rest as the end scrolls near
   * (thousands of rows at once take seconds; nobody scrolls through them all).
   */
  private lazy<T>(box: HTMLElement, items: T[], make: (item: T, i: number) => Node, first = FIRST_ROWS): HTMLElement {
    let n = 0;
    const sentinel = h("div", { class: "music-more", "aria-hidden": "true" });
    const more = (count: number) => {
      const frag = document.createDocumentFragment();
      for (const end = Math.min(items.length, n + count); n < end; n++) frag.append(make(items[n], n));
      box.insertBefore(frag, sentinel.parentNode === box ? sentinel : null);
      if (n >= items.length) sentinel.remove();
    };
    more(first);
    if (n >= items.length) return box;
    box.append(sentinel);
    const near = (bottom: number) => sentinel.isConnected && sentinel.getBoundingClientRect().top - this.body.getBoundingClientRect().top + this.body.scrollTop < bottom;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        do more(MORE_ROWS);
        while (n < items.length && near(this.body.scrollTop + this.body.clientHeight + 800));
        if (n >= items.length) io.disconnect();
        this.markPlaying(true);
      },
      { root: this.body, rootMargin: "0px 0px 800px 0px" },
    );
    io.observe(sentinel);
    this.observers.push(io);
    this.fillers.push((bottom) => {
      while (n < items.length && near(bottom)) more(MORE_ROWS);
    });
    return box;
  }

  private content(): Node {
    const l = this.lib;
    if (!l.folders.length) {
      return h(
        "div",
        { class: "music-empty" },
        h("p", {}, "Choose the folder that holds your music. Notes reads the songs in it (and its subfolders) on this computer only. You can add more folders after."),
        h("button", { class: "btn btn-primary", onclick: () => void this.chooseFolder("change") }, "Choose music folder…"),
      );
    }
    if (!l.tracks.length) {
      const allGone = !l.scanning && l.folders.every((f) => l.missing.includes(f));
      return h(
        "div",
        { class: "music-empty" },
        h(
          "p",
          {},
          l.scanning
            ? "Reading your music…"
            : allGone
              ? `${l.folders.length > 1 ? "These folders aren't" : "This folder isn't"} on this computer any more. Use Find… to show Notes where it went, or choose another folder.`
              : `No music found in ${l.folders.length > 1 ? "these folders" : "this folder"} (MP3, M4A, FLAC, Ogg, Opus or WAV).`,
        ),
      );
    }
    const d = this.detail;
    if (d?.kind === "album") {
      const a = this.allAlbums().find((x) => x.key === d.key);
      return a ? this.albumDetail(a) : this.emptyResult();
    }
    if (d?.kind === "artist") return this.artistDetail(d.name);
    if (d?.kind === "genre") return this.genreDetail(d.name);
    if (d?.kind === "folder") {
      const list = l.tracks.filter((t) => t.root === d.root && t.folder === d.path).sort(byDiscTrack);
      return h("div", {}, this.detailHead(this.folderLabel(d.root, d.path), `${list.length} songs`, list), this.trackTable(list, { album: true, artist: true }));
    }
    const q = this.query;
    const sort = this.prefs.musicSort;
    switch (this.view) {
      case "albums":
        return this.albumList(this.made(`albums:${sort}:${this.filterId}:${q}`, () => sortAlbums(q || this.shownGenre ? albumsOf(this.matching()) : this.allAlbums(), sort)));
      case "artists":
        return this.artistList(this.matching());
      case "songs": {
        const list = this.made(`songs:${sort}:${this.filterId}:${q}`, () => sortTracks(this.matching(), sort));
        return list.length ? this.trackTable(list, { album: true, artist: true }) : this.emptyResult();
      }
      case "folders":
        return this.folderList(this.matching());
      case "playlists":
        return this.playlistList();
      case "queue":
        return this.queueList();
    }
  }

  private allAlbums(): Album[] {
    return this.made("albums", () => albumsOf(this.lib.tracks));
  }

  /** A folder as shown: inside its music folder, and which one when there are several. */
  private folderLabel(root: number, folder: string): string {
    const several = this.lib.folders.length > 1;
    const top = several ? baseName(this.lib.folders[root] ?? "") : "";
    return folder ? (several ? `${top}/${folder}` : folder) : several ? top : "(top folder)";
  }

  /** Nothing to list. Searching inside one genre says so, and offers the rest if it's there. */
  private emptyResult(): HTMLElement {
    const inGenre = !this.detail && this.query && this.genreSongs();
    if (!inGenre) return h("div", { class: "music-empty" }, h("p", {}, "Nothing matches."));
    const name = this.genre === NO_GENRE ? "the songs with no genre" : (this.genreIdx().get(this.genre)?.name ?? "this genre");
    const words = this.query.split(/\s+/);
    const elsewhere = (this.memo.hay ??= this.lib.tracks.map(haystack)).some((s) => words.every((w) => s.includes(w)));
    const all = () => {
      this.genre = "";
      this.render();
    };
    return h("div", { class: "music-empty" }, h("p", {}, `Nothing in ${name} matches.`), elsewhere ? h("button", { class: "btn music-search-all", onclick: all }, "Search all genres") : null);
  }

  private albumList(albums: Album[]): HTMLElement {
    if (!albums.length) return this.emptyResult();
    const grid = this.prefs.musicLayout === "grid";
    return this.lazy(
      h("div", { class: grid ? "music-grid" : "music-rows" }),
      albums,
      (a) => {
        const name = a.title || "Unknown album";
        const open = h(
          "button",
          {
            class: grid ? "music-card" : "music-row",
            "data-album": a.key,
            title: `${name} — ${a.artist}`,
            onclick: () => {
              this.detail = { kind: "album", key: a.key };
              this.render();
              this.body.scrollTop = 0;
            },
            ondblclick: () => this.player.playList(a.tracks.map((t) => t.id), 0, false),
          },
          cover(a.coverId, grid ? "music-card-cover" : "music-row-cover"),
          h("span", { class: "music-card-title" }, name),
          h("span", { class: "music-card-sub" }, [a.artist, a.year].filter(Boolean).join(" · ")),
        );
        // A play button on the cover (shown on hover or focus), beside the card rather than in it.
        const play = h("button", {
          class: "music-card-play",
          title: `Play ${name}`,
          "aria-label": `Play ${name}`,
          html: ICONS.play,
          onclick: () => this.player.playList(a.tracks.map((t) => t.id), 0, false),
        });
        return h("div", { class: grid ? "music-card-wrap" : "music-row-wrap" }, open, play);
      },
    );
  }

  /** The tag editor (loaded the first time it's used), and the library again afterwards. */
  private async cleanDuplicates(): Promise<void> {
    const { cleanDuplicates } = await import("./musicdupes.ts");
    if (await cleanDuplicates(this.lib.tracks, this.lib.folders)) await this.refresh();
  }

  private async editDetails(tracks: MusicTrackDto[], renameArtist?: string): Promise<void> {
    const { editSongs } = await import("./musicedit.ts");
    const result = await editSongs(tracks, renameArtist);
    if (result?.tracks.length) await this.edited(result, renameArtist, result.renamedTo);
  }

  private async edited(result: MusicTagResultDto, renamed?: string, renamedTo?: string): Promise<void> {
    const current = this.player.current?.id;
    // An album or artist page follows its songs to their new name.
    const d = this.detail;
    const first = result.tracks[0];
    if (d?.kind === "album") {
      const a = this.allAlbums().find((x) => x.key === d.key);
      const moved = result.tracks.find((t) => a?.tracks.some((o) => o.id === t.id));
      if (a && moved) this.detail = { kind: "album", key: albumKey(moved) };
    }
    // Renamed: the name typed (else what the field that held the old one says now; not the first
    // song's album artist: that may be a compilation the artist only sings on).
    const to = renamed ? renamedTo || newArtistName(this.lib.tracks, result.tracks, renamed) : null;
    if (to && d?.kind === "artist" && renamed === d.name) this.detail = { kind: "artist", name: to };
    // An artist's genres follow them to their new name.
    if (renamed && to && to !== renamed) {
      if (!this.genresLoaded) await this.refreshGenres();
      void this.setGenres(renameArtistChanges(this.genres.artists, renamed, to, this.auto()));
    }
    await this.refresh();
    // That page may have emptied (the edited song moved to another album): back to where its songs went.
    if (this.detail?.kind === "album") {
      const key = this.detail.key;
      if (!this.allAlbums().some((a) => a.key === key)) this.detail = { kind: "album", key: albumKey(first) };
      this.render();
    }
    if (current && result.tracks.some((t) => t.id === current)) this.player.reloadCurrent();
  }

  /** A page's head: title, line under it, `extra.below` (genres or artists), then Play, Shuffle… and the edit buttons (`extra.edit` instead of Edit details…). */
  private detailHead(title: string, sub: string, list: MusicTrackDto[], coverId?: string, artist?: string, extra?: { below?: Node; edit?: Node[] }): HTMLElement {
    return h(
      "div",
      { class: "music-detail-head" },
      h("button", { class: "icon-btn music-back", title: "Back (Esc)", "aria-label": "Back", html: ICONS.back, onclick: () => this.back() }),
      coverId ? cover(coverId, "music-detail-cover") : "",
      h(
        "div",
        { class: "music-detail-text" },
        h("h3", {}, title),
        h("p", {}, sub),
        extra?.below ?? null,
        h(
          "div",
          { class: "music-detail-actions" },
          h("button", { class: "btn btn-primary music-play-all", onclick: () => this.player.playList(list.map((t) => t.id), 0, false) }, "Play"),
          h("button", { class: "btn", onclick: () => this.player.playList(list.map((t) => t.id), Math.floor(Math.random() * list.length), true) }, "Shuffle"),
          h("button", { class: "btn music-play-next", title: "Play these straight after the current song", onclick: () => this.player.enqueue(list.map((t) => t.id), true) }, "Play next"),
          h("button", { class: "btn music-add-queue", onclick: () => this.player.enqueue(list.map((t) => t.id)) }, "Add to queue"),
          ...(extra?.edit
            ? extra.edit
            : [
                artist !== undefined
                  ? h("button", { class: "btn music-edit-all", onclick: () => void this.editDetails(list, artist) }, "Rename artist…")
                  : h("button", { class: "btn music-edit-all", onclick: () => void this.editDetails(list) }, "Edit details…"),
              ]),
        ),
      ),
    );
  }

  private albumDetail(a: Album): HTMLElement {
    const total = a.tracks.reduce((s, t) => s + (t.duration ?? 0), 0);
    const sub = [a.artist, a.year, `${a.tracks.length} song${a.tracks.length === 1 ? "" : "s"}`, total ? formatTime(total) : ""].filter(Boolean).join(" · ");
    const variousArtists = new Set(a.tracks.map((t) => t.artist)).size > 1;
    return h("div", {}, this.detailHead(a.title || "Unknown album", sub, a.tracks, a.coverId), this.trackTable(a.tracks, { artist: variousArtists, numbers: true }));
  }

  private artistList(tracks: MusicTrackDto[]): HTMLElement {
    const { by, names } = this.made(`artists:${this.filterId}:${this.query}`, () => {
      const genre = this.genreFilter();
      const by = new Map<string, { songs: number; albums: Set<string>; coverId: string }>();
      for (const t of tracks) {
        const name = t.albumArtist || t.artist || "Unknown artist";
        let e = by.get(name);
        if (!e) by.set(name, (e = { songs: 0, albums: new Set(), coverId: t.id }));
        e.songs++;
        e.albums.add(t.album);
        if (t.cover) e.coverId = t.id;
      }
      return { by, names: [...by.keys()].filter((n) => !genre || genre.artist(n)).sort(cmp) };
    });
    const editable = this.genresLoaded && this.genres.available;
    this.listedArtists = names;
    this.dropPicks();
    this.pickBar = editable ? h("div", { class: "music-pick-bar", role: "group", "aria-label": "The artists ticked", hidden: true }) : null;
    this.fillPickBar();
    if (!names.length) return h("div", {}, this.pickBar, this.emptyResult());
    const open = (n: string) => {
      this.detail = { kind: "artist", name: n };
      this.render();
      this.body.scrollTop = 0;
    };
    const rows = this.lazy(
      h("div", { class: "music-rows" }),
      names,
      (n) => {
        const e = by.get(n)!;
        const row = h(
          "button",
          {
            class: "music-row",
            "data-artist": n,
            onclick: (ev: MouseEvent) => (editable && (ev.ctrlKey || ev.metaKey || ev.shiftKey) ? this.pick(n, ev.shiftKey) : open(n)),
          },
          cover(e.coverId, "music-row-cover"),
          h("span", { class: "music-card-title" }, n),
          h("span", { class: "music-card-sub" }, [`${e.albums.size} album${e.albums.size === 1 ? "" : "s"}`, `${e.songs} song${e.songs === 1 ? "" : "s"}`, this.genresOf(n).slice(0, 4).join(", ")].filter(Boolean).join(" · ")),
        );
        if (!editable) return row;
        const on = this.picked.has(n);
        const tick = h("input", { type: "checkbox", class: "music-artist-tick", "aria-label": `Select ${n}`, title: "Select, to change several artists' genres together (Ctrl+click or Shift+click a row too)", onclick: (ev: MouseEvent) => this.pick(n, ev.shiftKey) }) as HTMLInputElement;
        tick.checked = on;
        return h("div", { class: `music-artist-row${on ? " picked" : ""}` }, row, tick);
      },
    );
    return h("div", {}, this.pickBar, rows);
  }

  // --- several artists' genres at once (ticked in the Artists list) --------------------------------

  /** Tick or untick an artist; with `range`, everyone from the last one ticked to here. */
  private pick(name: string, range: boolean): void {
    const on = !this.picked.has(name);
    const from = range ? this.listedArtists.indexOf(this.lastPick) : -1;
    const to = this.listedArtists.indexOf(name);
    const names = from >= 0 && to >= 0 ? this.listedArtists.slice(Math.min(from, to), Math.max(from, to) + 1) : [name];
    for (const n of names) {
      if (on) this.picked.add(n);
      else this.picked.delete(n);
    }
    this.lastPick = name;
    this.showPicks();
  }

  private pickNone(): void {
    this.picked.clear();
    this.lastPick = "";
    this.showPicks();
  }

  /** Untick the artists that left: not in the library any more, or not in the genre shown. A search only hides them (the bar names them). */
  private dropPicks(): void {
    if (!this.picked.size) return;
    const genre = this.genreFilter();
    const here = this.made("artistSet", () => new Set(this.artistNames()));
    for (const n of [...this.picked]) if (!here.has(n) || (genre && !genre.artist(n))) this.picked.delete(n);
  }

  /** The ticks on the rows drawn, and the bar. The list isn't drawn again. */
  private showPicks(): void {
    for (const row of this.body.querySelectorAll<HTMLElement>(".music-artist-row")) {
      const on = this.picked.has(row.querySelector<HTMLElement>(".music-row")?.dataset.artist ?? "");
      row.classList.toggle("picked", on);
      row.querySelector<HTMLInputElement>(".music-artist-tick")!.checked = on;
    }
    this.fillPickBar();
  }

  /** The bar over the list while artists are ticked: who, the genres they have (× takes one off all of them), a box to give one. */
  private fillPickBar(): void {
    const bar = this.pickBar;
    if (!bar) return;
    bar.hidden = !this.picked.size;
    if (bar.hidden) return bar.replaceChildren();
    const names = [...this.picked];
    const n = names.length;
    const genresOf = (a: string) => this.genresOf(a);
    const some = `${names.slice(0, 3).join(", ")}${n > 3 ? ` and ${n - 3} more` : ""}`;
    const typed = bar.querySelector<HTMLInputElement>(".music-bulk-input")?.value ?? "";
    const add = (text: string) => {
      const name = spellGenre(this.genreIdx(), text);
      if (!name) return;
      const box = bar.querySelector<HTMLInputElement>(".music-bulk-input");
      if (box) box.value = "";
      this.changePicked(addGenreChanges(names, genresOf, name), (k) => `Gave ${k} the genre ${name}.`, `${n === 1 ? "That artist has" : "They all have"} ${name} already.`);
    };
    const box = this.pickBox("music-bulk-input", "Add a genre to them…", () => {
      const all = [...this.genreIdx().values()].map((g) => g.name);
      for (const f of FAMILIES) if (!all.some((x) => genreKey(x) === genreKey(f))) all.push(f);
      return all.sort(cmp);
    }, add);
    box.querySelector("input")!.value = typed;
    const chips = sharedGenres(names, genresOf).slice(0, 12).map((g) => {
      const label = `Take ${g.name} off ${g.artists === n ? "them" : `the ${g.artists} that have it`}`;
      const remove = () => {
        const changes: GenreChanges = {};
        for (const a of names) {
          const now = genresOf(a);
          const left = withoutGenre(now, genreKey(g.name));
          if (left.length < now.length) changes[a] = this.leftWith(a, left);
        }
        this.changePicked(changes, (k) => `Took ${g.name} off ${k}.`, "");
      };
      return h(
        "span",
        { class: "music-genre-chip", "data-name": g.name },
        h("span", { class: "music-genre-name-plain" }, g.artists === n ? g.name : `${g.name} (${g.artists})`),
        h("button", { class: "icon-btn music-genre-remove", title: label, "aria-label": label, html: ICONS.close, onclick: remove }),
      );
    });
    const changed = names.filter((a) => Object.hasOwn(this.genres.artists, a) && this.auto()[a]);
    const listed = this.listedArtists.length;
    const allPicked = this.listedArtists.every((a) => this.picked.has(a));
    bar.replaceChildren(
      h("span", { class: "music-pick-count", title: names.slice(0, 40).join(", ") }, h("b", {}, `${n} artist${n === 1 ? "" : "s"}`), ` ${some}`),
      ...chips,
      box,
      ...(changed.length
        ? [h("button", { class: "btn btn-small music-bulk-reset", title: "Undo your changes to their genres", onclick: () => this.changePicked(Object.fromEntries(changed.map((a) => [a, null])), (k) => `${k} back to the songs' tags.`, "") }, "Use the songs' tags")]
        : []),
      h("span", { class: "spacer" }),
      ...(allPicked ? [] : [h("button", { class: "btn btn-small music-pick-all", onclick: () => (this.listedArtists.forEach((a) => this.picked.add(a)), this.showPicks()) }, `Select all ${listed}`)]),
      h("button", { class: "btn btn-small music-pick-none", title: "Untick them (Esc)", onclick: () => this.pickNone() }, "Clear"),
    );
  }

  /** Save the ticked artists' genres, with Undo. `said` is given "3 artists"; `none` is for nothing to change. */
  private changePicked(changes: GenreChanges, said: (who: string) => string, none: string): void {
    const names = Object.keys(changes);
    if (!names.length) return void toast(none, "info", [], 3000);
    if (names.length > MAX_AT_ONCE) return void toast(`That's ${names.length} artists: at most ${MAX_AT_ONCE} can be changed at once.`, "warn");
    const before: GenreChanges = {};
    for (const a of names) before[a] = this.genres.artists[a]?.slice() ?? null;
    void this.setGenres(changes, ".music-bulk-input");
    this.closeUndo = toast(said(`${names.length} artist${names.length === 1 ? "" : "s"}`), "info", [{ label: "Undo", run: () => void this.setGenres(before) }]);
  }

  private artistDetail(name: string): HTMLElement {
    const mine = this.lib.tracks.filter((t) => (t.albumArtist || t.artist || "Unknown artist") === name || t.artist === name);
    const albums = sortAlbums(albumsOf(mine), "year");
    const list = albums.flatMap((a) => a.tracks);
    return h("div", {}, this.detailHead(name, `${albums.length} album${albums.length === 1 ? "" : "s"} · ${list.length} songs`, list, albums[0]?.coverId, name, { below: this.artistGenres(name) }), this.albumList(albums));
  }

  private folderList(tracks: MusicTrackDto[]): HTMLElement {
    const folders = this.made(`folders:${this.filterId}:${this.query}`, () => {
      const by = new Map<string, { root: number; folder: string; label: string; songs: number }>();
      for (const t of tracks) {
        const key = `${t.root}\u0000${t.folder}`;
        let e = by.get(key);
        if (!e) by.set(key, (e = { root: t.root, folder: t.folder, label: this.folderLabel(t.root, t.folder), songs: 0 }));
        e.songs++;
      }
      return [...by.values()].sort((a, b) => collator.compare(a.label, b.label));
    });
    if (!folders.length) return this.emptyResult();
    return this.lazy(h("div", { class: "music-rows" }), folders, (f) =>
      h(
        "button",
        {
          class: "music-row music-folder-row",
          "data-folder": f.folder,
          "data-root": String(f.root),
          title: `${this.lib.folders[f.root] ?? ""}${f.folder ? `/${f.folder}` : ""}`,
          onclick: () => {
            this.detail = { kind: "folder", root: f.root, path: f.folder };
            this.render();
            this.body.scrollTop = 0;
          },
        },
        h("span", { class: "music-row-icon", html: icons.folder }),
        h("span", { class: "music-card-title" }, f.label),
        h("span", { class: "music-card-sub" }, `${f.songs} song${f.songs === 1 ? "" : "s"}`),
      ),
    );
  }

  /**
   * The queue as it shows now (null: something else shows): the player's queue version it was made from,
   * its rows (none when the queue is empty), the row marked as the playing one, and the "Show album" button.
   * The list follows the player: made again when the version changes, the mark moved when only the place does.
   */
  private queue: { version: number; box: HTMLElement | null; current: HTMLElement | null; album: HTMLElement | null; moving?: boolean } | null = null;

  /** What's playing and what's next, in play order. Drag a song (or Alt+↑/↓) to change the order. */
  private queueList(): HTMLElement {
    const p = this.player;
    this.queue = { version: p.queueVersion, box: null, current: null, album: null };
    if (!p.queue.length) return h("div", { class: "music-empty" }, h("p", {}, "The queue is empty. Play an album, a song or a folder."));
    const n = p.queue.length;
    const total = p.queue.reduce((s, id) => s + (p.track(id)?.duration ?? 0), 0);
    // The playing song's album: whichever song that is when the button is pressed.
    const album = h("button", { class: "btn btn-small music-queue-album", hidden: true, onclick: () => p.current && this.showAlbumOf(p.current) }, "Show album");
    const head = h(
      "div",
      { class: "music-queue-head" },
      h("span", {}, [`${n} song${n === 1 ? "" : "s"}`, total ? formatTime(total) : ""].filter(Boolean).join(" · ")),
      h("span", { class: "music-queue-hint" }, "Drag a song to change the order (or Alt+↑ / Alt+↓)"),
      h("span", { class: "spacer" }),
      album,
    );
    const box = h("div", { class: "music-table music-queue", role: "grid", "aria-label": "Queue" });
    this.queue.box = box;
    this.queue.album = album;
    // One listener each for the whole list, not three per row. A row's place in the queue is looked up
    // when it is used (queuePlace), never kept from when the row was made.
    box.addEventListener("dblclick", (e) => {
      const at = e.target as Element;
      if (at.closest(".mt-action")) return; // two quick clicks on ×: two songs out, none played
      const i = this.queuePlace(at.closest(".music-track"));
      if (i >= 0) p.jump(i);
    });
    box.addEventListener("click", (e) => {
      const remove = (e.target as Element).closest(".mt-action");
      const i = remove ? this.queuePlace(remove.closest(".music-track")) : -1;
      if (i >= 0) p.removeAt(i); // the list is made again: the queue's version changed
    });
    box.addEventListener("keydown", (e) => this.queueKey(e));
    this.queueDrag(box);
    const rows = this.lazy(
      box,
      p.queue,
      (id, i) => {
        const t = p.track(id);
        return h(
          "div",
          { class: "music-track", "data-id": id, "data-i": String(i), role: "row", tabindex: "0", draggable: "true" },
          h("span", { class: "mt-num" }, String(i + 1)),
          h("span", { class: "mt-title" }, t?.title ?? id),
          this.artistCell(t?.artist ?? ""),
          h("span", { class: "mt-album" }, t?.album ?? ""),
          h("span", { class: "mt-time" }, formatTime(t?.duration)),
          h("button", { class: "icon-btn mt-action", title: "Remove from the queue", "aria-label": "Remove from the queue", html: icons.close }),
        );
      },
      // At least as far as the playing song, so it's there to scroll to.
      Math.max(FIRST_ROWS, p.index + 30),
    );
    return h("div", {}, head, rows);
  }

  /**
   * Where the song of a queue row is in the queue now (-1: not a row of the list that shows). Checked
   * against the queue itself: if the row isn't that song any more, nothing is done to another song in its
   * place, and the list is made again.
   */
  private queuePlace(row: Element | null): number {
    if (!(row instanceof HTMLElement) || !this.queue?.box || row.parentElement !== this.queue.box) return -1;
    const i = Number(row.dataset.i);
    if (this.player.queue[i] === row.dataset.id) return i;
    this.render();
    return -1;
  }

  /** The player changed (not just its position): the open queue follows it, and the playing song is marked. */
  private playerChanged(): void {
    if (!this.isOpen || this.queue?.moving) return;
    if (!this.queue || this.queue.version === this.player.queueVersion) return this.markPlaying();
    // Other songs or another order (shuffled, added to, one taken out): the rows again. The focus stays
    // at the same place in the list (after ×, on the song that moved up).
    const box = this.queue.box;
    const focused = box && document.activeElement instanceof HTMLElement && box.contains(document.activeElement) ? document.activeElement.closest<HTMLElement>(".music-track") : null;
    this.render();
    if (!focused) return;
    const row = this.queue?.box?.children[Math.min(Number(focused.dataset.i), this.player.queue.length - 1)];
    if (isTrackRow(row)) row.focus({ preventScroll: true });
    else this.body.focus({ preventScroll: true }); // not made yet, or the queue is empty now: the keys still work
  }

  private queueKey(e: KeyboardEvent): void {
    const row = (e.target as Element).closest<HTMLElement>(".music-track");
    if (!row) return;
    const up = e.key === "ArrowUp";
    if (e.key === "Enter") {
      if (e.target !== row) return; // on its ×: that button's own Enter
      const i = this.queuePlace(row);
      if (i >= 0) this.player.jump(i);
    } else if (e.altKey && (up || e.key === "ArrowDown")) {
      const i = this.queuePlace(row);
      if (i >= 0) this.moveInQueue(i, up ? i - 1 : i + 1);
    } else if (e.ctrlKey || e.metaKey || e.altKey) return;
    else if (e.key === "ArrowDown") (row.nextElementSibling as HTMLElement | null)?.focus();
    else if (up) (row.previousElementSibling as HTMLElement | null)?.focus();
    else return;
    e.preventDefault();
    e.stopPropagation();
  }

  /**
   * Move a queued song and keep the focus on it in its new place. Its row goes there and the rows in
   * between are renumbered; the list isn't made again (that was every row down to the playing song).
   */
  private moveInQueue(from: number, to: number): void {
    const p = this.player;
    const q = this.queue;
    const box = q?.box;
    const row = box?.children[from];
    const over = box?.children[to];
    if (!q || !box || from === to || !isTrackRow(row) || !isTrackRow(over)) {
      // A place whose row isn't made yet (rows are made as they scroll near): the list is made again.
      if (p.move(from, to)) this.body.querySelector<HTMLElement>(`.music-queue .music-track[data-i="${to}"]`)?.focus();
      return;
    }
    q.moving = true; // playerChanged() leaves this change to the lines below
    const moved = p.move(from, to);
    q.moving = false;
    if (!moved) return;
    q.version = p.queueVersion;
    box.insertBefore(row, to > from ? over.nextSibling : over);
    const last = Math.max(from, to);
    let i = Math.min(from, to);
    for (let r: Element | null = box.children[i]; r && i <= last; r = r.nextElementSibling, i++) {
      (r as HTMLElement).dataset.i = String(i);
      if (r.firstElementChild) r.firstElementChild.textContent = String(i + 1);
    }
    row.focus(); // moving a row takes the focus off it
  }

  /**
   * Drag and drop inside the queue (HTML drag events, as the sidebar's notes use; they work in every window).
   * A line above or below the row under the pointer shows where the song goes. Our own type of drag, so
   * panes and editors ignore it; and only drags that started in this list are taken.
   */
  private queueDrag(box: HTMLElement): void {
    /** The row being dragged: where its song is in the queue is looked up when it is dropped. */
    let dragged: HTMLElement | null = null;
    let marked: HTMLElement | null = null;
    const mark = (row: HTMLElement | null, below = false) => {
      if (marked && marked !== row) marked.classList.remove("drop-before", "drop-after");
      marked = row;
      if (!row) return;
      row.classList.toggle("drop-after", below);
      row.classList.toggle("drop-before", !below);
    };
    const rowAt = (e: DragEvent) => (e.target instanceof Element ? e.target.closest<HTMLElement>(".music-queue .music-track") : null);
    const below = (row: HTMLElement, e: DragEvent) => e.clientY > row.getBoundingClientRect().top + row.offsetHeight / 2;
    box.addEventListener("dragstart", (e) => {
      const row = rowAt(e);
      if (!row || !e.dataTransfer) return;
      dragged = row;
      e.dataTransfer.setData(QUEUE_DRAG, row.dataset.i ?? "");
      e.dataTransfer.effectAllowed = "move";
      row.classList.add("dragging");
    });
    box.addEventListener("dragover", (e) => {
      const row = rowAt(e);
      if (!dragged || !row) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      mark(row, below(row, e));
      // Near the top or bottom of the list: scroll it (dragover keeps coming while the pointer rests there).
      const r = this.body.getBoundingClientRect();
      if (e.clientY < r.top + 40) this.body.scrollTop -= 14;
      else if (e.clientY > r.bottom - 40) this.body.scrollTop += 14;
    });
    box.addEventListener("drop", (e) => {
      const row = rowAt(e);
      if (!dragged || !row) return;
      e.preventDefault();
      const after = below(row, e);
      const from = this.queuePlace(dragged);
      const over = from < 0 ? -1 : this.queuePlace(row);
      dragged.classList.remove("dragging"); // the row stays (it is moved, not made again)
      dragged = null;
      mark(null);
      if (over < 0) return;
      const to = over + (after ? 1 : 0);
      this.moveInQueue(from, to > from ? to - 1 : to);
    });
    box.addEventListener("dragend", () => {
      dragged = null;
      mark(null);
      box.querySelector(".dragging")?.classList.remove("dragging");
    });
  }

  /** A song row's artist: click it for that artist's page (from the queue, a search or a folder). */
  private artistCell(name: string): HTMLElement {
    if (!name) return h("span", { class: "mt-artist" });
    return h(
      "span",
      { class: "mt-artist" },
      h(
        "button",
        {
          class: "mt-artist-link",
          title: `Show ${name}`,
          onclick: (e: MouseEvent) => {
            e.stopPropagation();
            this.detail = { kind: "artist", name };
            this.render();
            this.body.scrollTop = 0;
          },
          ondblclick: (e: MouseEvent) => e.stopPropagation(),
        },
        name,
      ),
    );
  }

  /** Songs; double-click or Enter plays this list from that song. */
  private trackTable(list: MusicTrackDto[], show: { artist?: boolean; album?: boolean; numbers?: boolean }): HTMLElement {
    const ids = list.map((t) => t.id);
    const multiDisc = show.numbers && new Set(list.map((t) => t.disc ?? 1)).size > 1;
    const box = h("div", { class: `music-table${show.album ? " with-album" : ""}${show.artist ? " with-artist" : ""}`, role: "grid", "aria-label": "Songs" });
    return this.lazy(box, list, (t, i) =>
      h(
        "div",
        {
          class: "music-track",
          "data-id": t.id,
          role: "row",
          tabindex: "0",
          ondblclick: () => this.player.playList(ids, i, false),
          onkeydown: (e: KeyboardEvent) => {
            if (e.key === "Enter") this.player.playList(ids, i, false);
            else if (e.key === "F2") void this.editDetails([t]);
            else if (e.key === "ArrowDown") ((e.currentTarget as HTMLElement).nextElementSibling as HTMLElement | null)?.focus();
            else if (e.key === "ArrowUp") ((e.currentTarget as HTMLElement).previousElementSibling as HTMLElement | null)?.focus();
            else return;
            e.preventDefault();
          },
        },
        h("span", { class: "mt-num" }, show.numbers ? `${multiDisc ? `${t.disc ?? 1}-` : ""}${t.track ?? ""}` : ""),
        h("span", { class: "mt-title" }, t.title),
        show.artist ? this.artistCell(t.artist) : "",
        show.album ? h("span", { class: "mt-album" }, t.album) : "",
        h("span", { class: "mt-time" }, formatTime(t.duration)),
        h("button", { class: "icon-btn mt-action", title: "Play next", "aria-label": `Play ${t.title} next`, html: ICONS.next, onclick: (e: MouseEvent) => (e.stopPropagation(), this.player.enqueue([t.id], true)) }),
        h("button", { class: "icon-btn mt-action", title: "Add to the queue", "aria-label": `Add ${t.title} to the queue`, html: icons.plus, onclick: (e: MouseEvent) => (e.stopPropagation(), this.player.enqueue([t.id])) }),
        h("button", { class: "icon-btn mt-action mt-edit", title: "Edit details (F2)", "aria-label": `Edit the details of ${t.title}`, html: icons.edit, onclick: (e: MouseEvent) => (e.stopPropagation(), void this.editDetails([t])) }),
      ),
    );
  }

  private marked: string | undefined;
  private markPlaying(force = false): void {
    if (!this.isOpen) return;
    const playing = this.player.current;
    const id = playing?.id;
    const q = this.queue;
    if (q?.box) {
      // The queue marks a place, not a song (the same song can be queued twice): the row at the player's
      // index, if it is made yet (rows are made as they scroll near; this runs again when more are).
      const at = q.box.children[this.player.index];
      const row = isTrackRow(at) ? at : null;
      if (row !== q.current) {
        q.current?.classList.remove("current");
        row?.classList.add("current");
        q.current = row;
      }
      if (q.album && (force || id !== this.marked)) {
        q.album.hidden = !playing;
        q.album.title = `Show ${playing?.album || "the playing song's album"} in the library`;
      }
    }
    if (!force && id === this.marked) return;
    this.marked = id;
    for (const el of this.body.querySelectorAll<HTMLElement>(".music-track.playing")) if (el.dataset.id !== id) el.classList.remove("playing");
    if (id) for (const el of this.body.querySelectorAll<HTMLElement>(`.music-track[data-id="${CSS.escape(id)}"]`)) el.classList.add("playing");
  }
}

// --- glue -------------------------------------------------------------------------------------

export interface MusicSlots {
  sidebar: HTMLElement;
  statusbar: HTMLElement;
  bottom: HTMLElement;
}

/** The add-on as main.ts sees it. */
export class MusicAddon {
  readonly player = new Player();
  private readonly bar: NowPlaying;
  readonly view: LibraryView;
  private readonly slots: MusicSlots;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: { slots: MusicSlots; host: HTMLElement; prefs: Appearance; setPrefs: (p: Partial<Appearance>) => void; onViewClosed: () => void }) {
    this.slots = opts.slots;
    this.view = new LibraryView(this.player, opts.prefs, opts.setPrefs, opts.onViewClosed);
    this.bar = new NowPlaying(
      this.player,
      () => this.toggleView(),
      () => this.view.showQueue(),
    );
    this.bar.onHidden = (hidden) => {
      const slot = this.bar.el.parentElement;
      if (slot) slot.hidden = hidden;
    };
    opts.host.append(this.view.el);
    this.applyPrefs(opts.prefs);
    // The library (megabytes for a big one) loads when the app is idle, not in the middle of start-up;
    // opening the library first loads it then.
    const load = () => void this.view.refresh();
    if ("requestIdleCallback" in window) requestIdleCallback(load, { timeout: 2000 });
    else setTimeout(load, 300);
  }

  applyPrefs(p: Appearance): void {
    this.player.restartQueue = p.musicRestartQueue;
    const slot = this.slots[p.musicBar];
    if (this.bar.el.parentElement !== slot) {
      for (const s of Object.values(this.slots)) s.hidden = true;
      slot.append(this.bar.el);
    }
    slot.hidden = this.player.hidden;
    this.bar.setVariant(p.musicBar);
    this.view.setPrefsValue(p);
  }

  toggleView(): void {
    if (this.view.isOpen) this.view.close();
    else this.view.open();
  }

  /** The server says the library changed (scan progress, rescans): fetched again unless it's this version. */
  libraryChanged(version?: number): void {
    this.latestVersion = version;
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.view.refresh(this.latestVersion);
    }, 400);
  }
  private latestVersion: number | undefined;

  /** Switched off: stop playing and take everything away. */
  dispose(): void {
    this.player.stop();
    this.player.audio.removeAttribute("src");
    this.player.audio.load();
    this.view.el.remove();
    this.bar.dispose();
    this.bar.el.remove();
    for (const s of Object.values(this.slots)) s.hidden = true;
  }
}
