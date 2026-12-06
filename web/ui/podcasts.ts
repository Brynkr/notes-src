// The podcast player add-on (desktop only), loaded on demand when it's switched
// on in Appearance. Laid out like Podbean's app:
//   PodcastPlayer  an <audio> element: resume where you left off, skip back and
//                  forward, speed, sleep timer, the playlist, media keys
//   PodcastBar     the playing bar, in the sidebar, the status bar or full width
//   PodcastView    over the panes: Updates, Following, Discover (search and charts
//                  from the online directory), Downloads and Playlist, with a page
//                  for each podcast and each episode
// Episodes stream from the podcast's own server unless they're downloaded; the
// server (server/podcasts.ts) reads the feeds and keeps follows, positions,
// the playlist and downloads.

import { COUNTRIES, GENRES } from "../../shared/podcasts.ts";
import type { DirectoryPodcastDto, EpisodeDto, EpisodeStateDto, PodcastDto, PodcastFeedDto, PodcastLibraryDto } from "../../shared/types.ts";
import type { Appearance } from "../appearance/prefs.ts";
import { api } from "../api.ts";
import { h, icons, toast } from "./dom.ts";

const STORE = "notes-app:podcasts:v1";
const SPEEDS = [0.5, 0.75, 0.8, 0.9, 1, 1.1, 1.2, 1.25, 1.3, 1.5, 1.75, 2, 2.25, 2.5, 3];
/** Saved to the server this often while playing (and on pause, seeking and closing). */
const SAVE_EVERY = 10_000;
/** This close to the end counts as finished. */
const DONE_WITHIN = 20;
/** Still not loaded this long after pressing play: say so. */
const SLOW_START = 12_000;

const fill = (d: string) => `<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" stroke="none" aria-hidden="true">${d}</svg>`;
const line = (d: string, w = 16) => `<svg width="${w}" height="${w}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
/** A round arrow with the number of seconds in it. */
const skipIcon = (back: boolean, n: number) =>
  `<svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${
    back ? '<path d="M3.2 5.2A5.6 5.6 0 1 1 2.4 8.6"/><path d="M3 2.2v3.2h3.2"/>' : '<path d="M12.8 5.2A5.6 5.6 0 1 0 13.6 8.6"/><path d="M13 2.2v3.2H9.8"/>'
  }<text x="8" y="10.6" font-size="5.4" font-weight="700" text-anchor="middle" fill="currentColor" stroke="none" font-family="system-ui, sans-serif">${n}</text></svg>`;
const ICONS = {
  play: fill('<path d="M5 3.2v9.6c0 .5.5.8.9.5l7.2-4.8c.4-.3.4-.8 0-1L5.9 2.7c-.4-.3-.9 0-.9.5z"/>'),
  pause: fill('<rect x="4" y="3" width="3" height="10" rx="1"/><rect x="9" y="3" width="3" height="10" rx="1"/>'),
  download: line('<path d="M8 2.5v8M4.8 7.5L8 10.7l3.2-3.2M3 13.5h10"/>'),
  downloaded: line('<path d="M3 13.5h10M4.5 7.5l2.5 2.5 4.5-5"/>'),
  add: line('<path d="M8 3v10M3 8h10"/>'),
  queued: line('<path d="M3 4.5h7M3 8h7M3 11.5h4M10.5 11l1.5 1.5 3-3"/>'),
  check: line('<path d="M3 8.5l3 3 7-7"/>'),
  remove: line('<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>', 14),
  up: line('<path d="M4 10l4-4 4 4"/>'),
  down: line('<path d="M4 6l4 4 4-4"/>'),
  back: line('<path d="M10 3.5L5.5 8l4.5 4.5"/>'),
  library: line('<path d="M2.5 2.5v11M5.5 2.5v11M8.5 3l3.5 10.2"/>'),
  close: line('<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>', 14),
  volume: line('<path d="M2.5 6.2h2.2L8 3.5v9L4.7 9.8H2.5z"/><path d="M10.5 5.8a3 3 0 0 1 0 4.4M12.3 4a5.5 5.5 0 0 1 0 8"/>'),
  muted: line('<path d="M2.5 6.2h2.2L8 3.5v9L4.7 9.8H2.5z"/><path d="M10.5 6.2l3 3.6M13.5 6.2l-3 3.6"/>'),
  refresh: line('<path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.5v3h-3"/>'),
};

// --- small helpers -----------------------------------------------------------------------------

export function formatTime(s: number | null | undefined): string {
  if (s === null || s === undefined || !Number.isFinite(s) || s < 0) return "–:––";
  const t = Math.floor(s);
  const hh = Math.floor(t / 3600);
  const mm = Math.floor((t % 3600) / 60);
  const ss = String(t % 60).padStart(2, "0");
  return hh ? `${hh}:${String(mm).padStart(2, "0")}:${ss}` : `${mm}:${ss}`;
}

/** "1 hr 5 min", "45 min", "40 sec". */
export function formatLength(s: number | null | undefined): string {
  if (!s || !Number.isFinite(s) || s <= 0) return "";
  if (s < 60) return `${Math.round(s)} sec`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} hr${m % 60 ? ` ${m % 60} min` : ""}`;
}

/** "Today", "Yesterday", "Tue", "3 Dec", "3 Dec 2025". */
export function formatDay(ms: number, now = Date.now()): string {
  if (!ms) return "";
  const d = new Date(ms);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const days = Math.floor((today.getTime() - new Date(d).setHours(0, 0, 0, 0)) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return d.toLocaleDateString(undefined, { weekday: "short" });
  return d.toLocaleDateString(undefined, d.getFullYear() === today.getFullYear() ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" });
}

function sizeText(bytes: number): string {
  if (!bytes) return "";
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

/** The directory's country: the chosen one, else from the browser's language ("en-NZ" → "nz"), else "us". */
export function countryOf(pref: string, languages: readonly string[] = navigator.languages): string {
  if (pref) return pref;
  for (const l of languages) {
    const m = /-([a-z]{2})$/i.exec(l);
    if (m) return m[1].toLowerCase();
  }
  return "us";
}

const artUrl = (url: string, size: number) => `/api/podcasts/art?u=${encodeURIComponent(url)}&s=${size}`;

/** A picture (podcast or episode), with a microphone while it loads or when there's none. */
function art(url: string, size: number, cls: string): HTMLElement {
  const box = h("span", { class: `pod-art ${cls}`, html: icons.podcast });
  if (url) {
    const img = h("img", { src: artUrl(url, size), alt: "", loading: "lazy", decoding: "async" }) as HTMLImageElement;
    img.addEventListener("error", () => img.remove());
    box.append(img);
  }
  return box;
}

// --- show notes: the feed's HTML, made safe ----------------------------------------------------

const KEEP = new Set(["P", "BR", "B", "STRONG", "I", "EM", "U", "UL", "OL", "LI", "BLOCKQUOTE", "CODE", "PRE", "HR", "H1", "H2", "H3", "H4", "H5", "H6", "SMALL", "SUP", "SUB", "DIV", "SPAN"]);
const DROP = new Set(["SCRIPT", "STYLE", "IFRAME", "OBJECT", "EMBED", "FORM", "INPUT", "BUTTON", "SELECT", "TEXTAREA", "IMG", "PICTURE", "SVG", "VIDEO", "AUDIO", "SOURCE", "LINK", "META", "TEMPLATE", "NOSCRIPT", "HEAD", "TITLE"]);
const LINKY = /(https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]])|(\b(?:\d{1,2}:)?\d{1,2}:\d{2}\b)/g;

/** Text with web addresses as links and times ("12:34", "1:02:03") as buttons that go there. */
function linkify(text: string, into: Node, inLink: boolean): void {
  if (inLink) {
    into.appendChild(document.createTextNode(text));
    return;
  }
  let last = 0;
  for (const m of text.matchAll(LINKY)) {
    if (m.index > last) into.appendChild(document.createTextNode(text.slice(last, m.index)));
    if (m[1]) into.appendChild(h("a", { href: m[1], target: "_blank", rel: "noopener noreferrer" }, m[1]));
    else {
      const parts = m[2].split(":").map(Number);
      const t = parts.reduce((a, b) => a * 60 + b, 0);
      into.appendChild(h("button", { class: "pod-time", "data-t": String(t), title: `Play from ${m[2]}` }, m[2]));
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) into.appendChild(document.createTextNode(text.slice(last)));
}

/** Show notes as safe elements: a short list of tags kept, links only to the web, no scripts, pictures or styles. */
export function showNotes(raw: string): DocumentFragment {
  const out = document.createDocumentFragment();
  if (!/<[a-z][^>]*>/i.test(raw)) {
    for (const para of raw.split(/\n\s*\n/)) {
      if (!para.trim()) continue;
      const p = h("p");
      para.split("\n").forEach((l, i) => {
        if (i) p.append(h("br"));
        linkify(l, p, false);
      });
      out.append(p);
    }
    return out;
  }
  const doc = new DOMParser().parseFromString(raw, "text/html");
  const copy = (from: Node, into: Node, inLink: boolean) => {
    for (const n of Array.from(from.childNodes)) {
      if (n.nodeType === Node.TEXT_NODE) linkify(n.textContent ?? "", into, inLink);
      else if (n.nodeType === Node.ELEMENT_NODE) {
        const el = n as Element;
        const tag = el.tagName;
        if (DROP.has(tag)) continue;
        if (tag === "A") {
          const href = el.getAttribute("href") ?? "";
          if (/^(https?:|mailto:)/i.test(href)) {
            const a = h("a", { href, target: "_blank", rel: "noopener noreferrer" });
            copy(el, a, true);
            into.appendChild(a);
          } else copy(el, into, inLink);
        } else if (KEEP.has(tag)) {
          const name = /^H[1-3]$/.test(tag) ? "h4" : tag === "DIV" ? "p" : tag.toLowerCase();
          const e = document.createElement(name);
          copy(el, e, inLink);
          into.appendChild(e);
        } else copy(el, into, inLink); // anything else: its text only
      }
    }
  };
  copy(doc.body, out, false);
  return out;
}

// --- the player ---------------------------------------------------------------------------------

interface Saved {
  /** The episode in the bar (a copy, so the bar shows it before the library loads). */
  episode: EpisodeDto | null;
  podcastTitle: string;
  podcastImage: string;
  position: number;
  /** When the position last changed here (listening, skipping): newer ones from other computers win. */
  movedAt: number;
  volume: number;
  muted: boolean;
  speed: number;
  hidden: boolean;
}

export type Change = "time" | "state";

export class PodcastPlayer {
  readonly audio = new Audio();
  lib: PodcastLibraryDto = { version: 0, refreshing: false, podcasts: [], episodes: [], state: {}, downloads: {}, queue: [], synced: false };
  private byId = new Map<string, EpisodeDto>();
  private podcastByUrl = new Map<string, PodcastDto>();
  /** Episodes seen on podcast pages that aren't in the library list (podcasts looked at, older episodes). */
  private seen = new Map<string, EpisodeDto>();
  private seenPodcasts = new Map<string, PodcastDto>();
  current: EpisodeDto | null = null;
  private currentPodcast: { title: string; image: string } = { title: "", image: "" };
  speed = 1;
  hidden = false;
  back = 15;
  forward = 30;
  continuous = true;
  /** Sleep timer: pause at this time (ms), or at the end of the episode. */
  sleepAt: number | null = null;
  sleepAtEnd = false;
  private sleepTimer: ReturnType<typeof setInterval> | null = null;
  private listeners: ((kind: Change) => void)[] = [];
  private restorePosition = 0;
  /** When the position last changed here (see Saved.movedAt). */
  private movedAt = 0;
  private lastServerSave = 0;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.audio.preload = "metadata";
    const s = this.restore();
    this.current = s.episode;
    this.currentPodcast = { title: s.podcastTitle, image: s.podcastImage };
    this.audio.volume = s.volume;
    this.audio.muted = s.muted;
    this.speed = s.speed;
    this.hidden = s.hidden;
    this.restorePosition = s.position;
    this.movedAt = s.movedAt;
    // waiting / canplay / playing / emptied: the bar shows when it's still loading.
    for (const ev of ["play", "pause", "volumechange", "loadedmetadata", "durationchange", "ratechange", "waiting", "canplay", "playing", "emptied"]) this.audio.addEventListener(ev, () => this.changed());
    this.audio.addEventListener("play", () => this.setupMediaSession());
    this.audio.addEventListener("pause", () => this.saveToServer());
    this.audio.addEventListener("seeked", () => this.saveToServer());
    this.audio.addEventListener("seeked", () => (this.movedAt = Date.now()));
    this.audio.addEventListener("timeupdate", () => {
      if (this.playing) this.movedAt = Date.now();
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
    // The saved episode isn't loaded until it's played: no request to its server at start-up.
    addEventListener("pagehide", this.onPageHide);
  }

  private readonly onPageHide = () => {
    this.save();
    const pos = this.position();
    if (this.current && pos > 0 && this.moved(pos)) void api.podcastProgress(this.current.id, { pos, dur: this.duration() }, true).catch(() => undefined);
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

  /**
   * The episode's audio has loaded far enough to know its length and move
   * around in it. Until then the position lives in `restorePosition`, never in
   * `audio.currentTime`: the browser keeps a time set before loading (the
   * "default playback start position") even when `src` changes, so the next
   * episode started there and saved it as its own place.
   */
  private loaded(): boolean {
    return this.audio.readyState >= HTMLMediaElement.HAVE_METADATA;
  }

  /** Playing was asked for, but there isn't enough audio yet (the podcast's server is slow, or it's buffering). */
  get loading(): boolean {
    return this.wanted && !this.audio.paused && !this.audio.ended && this.audio.readyState < HTMLMediaElement.HAVE_FUTURE_DATA;
  }

  /** Not loaded yet at all (the first moments after pressing play). */
  get starting(): boolean {
    return this.loading && !this.loaded();
  }

  /** Where it is (before it's loaded: where it was left, or skipped to). */
  position(): number {
    return this.loaded() ? this.audio.currentTime || 0 : this.restorePosition;
  }

  /** Not loaded yet: only worth saving if it was moved here (skipped before it loaded), not just where it was left. */
  private moved(pos: number): boolean {
    if (this.loaded() || !this.current) return true;
    return Math.abs((this.lib.state[this.current.id]?.pos ?? 0) - pos) >= 1;
  }

  /** Bumped when anything rows show changes (the library, positions, played, the playlist). */
  rev = 0;

  duration(): number | null {
    const d = this.audio.duration;
    return Number.isFinite(d) && d > 0 ? d : this.current?.duration ?? null;
  }

  // --- the library ------------------------------------------------------------------------------

  setLibrary(lib: PodcastLibraryDto): void {
    this.lib = lib;
    this.byId = new Map(lib.episodes.map((e) => [e.id, e]));
    this.podcastByUrl = new Map(lib.podcasts.map((p) => [p.url, p]));
    // The current episode, fresh (a download finished: play from the file next time).
    if (this.current && this.byId.has(this.current.id)) this.current = this.byId.get(this.current.id)!;
    if (this.current) this.carryOn(lib.state[this.current.id]);
    this.rev++;
    this.emit();
  }

  /**
   * The episode in the bar was listened to further on another computer (its
   * position came with the notes, or from another window) since it last moved
   * here: carry on from there. Not while it's playing here.
   */
  private carryOn(st: EpisodeStateDto | undefined): void {
    if (!st || this.playing || st.played || st.pos <= 0 || st.at <= this.movedAt) return;
    if (Math.abs(st.pos - this.position()) < 2) return;
    this.seek(st.pos);
    this.movedAt = st.at;
    this.save();
  }

  /** Episodes and podcasts from a podcast's page, so they can be played and shown. */
  remember(feed: PodcastFeedDto): void {
    this.seenPodcasts.set(feed.podcast.url, feed.podcast);
    for (const e of feed.episodes) this.seen.set(e.id, e);
  }

  episode(id: string): EpisodeDto | undefined {
    return this.byId.get(id) ?? this.seen.get(id);
  }

  podcast(url: string): PodcastDto | undefined {
    return this.podcastByUrl.get(url) ?? this.seenPodcasts.get(url);
  }

  following(url: string): boolean {
    return this.podcastByUrl.has(url);
  }

  state(id: string): EpisodeStateDto | undefined {
    return this.lib.state[id];
  }

  /** Where it got to, from another window (or this one, echoed back). */
  progressFrom(id: string, st: EpisodeStateDto): void {
    if (this.current?.id === id && this.playing) return;
    if (!st.pos && !st.played) delete this.lib.state[id];
    else this.lib.state[id] = st;
    if (this.current?.id === id) this.carryOn(st);
    this.rev++;
    this.emit();
  }

  /** The picture to show for an episode: its own, else its podcast's. */
  imageOf(e: EpisodeDto): string {
    if (e.image) return e.image;
    if (this.current?.id === e.id && this.currentPodcast.image) return this.currentPodcast.image;
    return this.podcast(e.feed)?.image ?? "";
  }

  podcastTitleOf(e: EpisodeDto): string {
    if (this.current?.id === e.id && this.currentPodcast.title) return this.currentPodcast.title;
    return this.podcast(e.feed)?.title ?? "";
  }

  // --- playing ---------------------------------------------------------------------------------------

  /** Play an episode: from where it got to (or `at` seconds). The same one again: play/pause. */
  play(e: EpisodeDto, at?: number): void {
    if (this.current?.id === e.id && at === undefined) return this.toggle();
    if (this.current && this.current.id !== e.id) this.saveToServer();
    const st = this.lib.state[e.id];
    const from = at ?? (st && !st.played && st.pos > 0 && (!st.dur || st.pos < st.dur - DONE_WITHIN) ? st.pos : 0);
    // Listening again: it isn't "played" any more.
    if (st?.played) void this.markPlayed([e.id], false);
    this.load(e, true, from);
  }

  private load(e: EpisodeDto, play: boolean, at: number): void {
    this.current = e;
    const p = this.podcast(e.feed);
    this.currentPodcast = { title: p?.title ?? this.currentPodcast.title, image: p?.image ?? this.currentPodcast.image };
    const local = this.lib.downloads[e.id]?.done;
    const src = local ? `/api/podcasts/file?id=${encodeURIComponent(e.id)}` : e.url;
    if (this.audio.getAttribute("src") !== src) {
      this.audio.src = src;
      this.restorePosition = Math.max(0, at);
    } else this.seek(at);
    this.audio.playbackRate = this.speed;
    if (play) {
      this.hidden = false;
      this.startPlaying();
    }
    this.changed();
  }
  /** Playing was asked for (so a failure to load is worth saying). */
  private wanted = false;
  private slowTimer: ReturnType<typeof setTimeout> | null = null;

  private startPlaying(): void {
    this.wanted = true;
    void this.audio.play().catch(() => undefined);
    // Some podcast servers take a while (BBC episodes go through three redirects): say so rather than sit there silently.
    if (this.slowTimer) clearTimeout(this.slowTimer);
    const e = this.current;
    this.slowTimer = setTimeout(() => {
      this.slowTimer = null;
      if (e && this.current === e && this.starting)
        toast(`Still loading "${e.title}": ${navigator.onLine ? "the podcast's server is slow to send it." : "you're offline."}`, "info", [], 4000);
    }, SLOW_START);
  }

  toggle(): void {
    if (!this.current) {
      const next = this.lib.queue.map((id) => this.episode(id)).find((x) => x);
      if (next) this.play(next);
      return;
    }
    if (this.audio.paused) {
      this.hidden = false;
      if (!this.audio.getAttribute("src")) this.load(this.current, true, this.restorePosition || this.lib.state[this.current.id]?.pos || 0);
      else this.startPlaying();
    } else this.audio.pause();
  }

  pause(): void {
    this.audio.pause();
  }

  skip(seconds: number): void {
    if (!this.current) return;
    this.seek(this.position() + seconds);
  }

  seek(seconds: number): void {
    if (!Number.isFinite(seconds)) return;
    if (!this.loaded()) {
      // Not loaded yet: remembered, and gone to once it is (see `loaded`).
      const d = this.duration();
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

  /** Minutes from now (0 = off), or "end" for the end of this episode. */
  setSleep(v: number | "end"): void {
    if (this.sleepTimer) clearInterval(this.sleepTimer);
    this.sleepTimer = null;
    this.sleepAt = null;
    this.sleepAtEnd = v === "end";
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

  // --- finished, the playlist ------------------------------------------------------------------------

  private onEnded(): void {
    const done = this.current;
    if (!done) return;
    void this.markPlayed([done.id], true);
    const q = this.lib.queue;
    const at = q.indexOf(done.id);
    const rest = at >= 0 ? q.slice(at + 1) : q.slice();
    if (at >= 0) void this.setQueue(q.filter((id) => id !== done.id));
    if (this.sleepAtEnd) {
      this.setSleep(0);
      toast("Sleep timer: stopped at the end of the episode.", "info", [], 3000);
      return;
    }
    const next = this.continuous ? rest.map((id) => this.episode(id)).find((e) => e && e.id !== done.id) : undefined;
    if (next) this.play(next, this.lib.state[next.id]?.played ? 0 : undefined);
  }

  private onError(): void {
    if (!this.audio.getAttribute("src") || !this.current || !this.wanted) return;
    this.wanted = false;
    toast(`Couldn't play "${this.current.title}". ${navigator.onLine ? "The podcast's server didn't send it." : "You're offline: download episodes to play them offline."}`, "warn", [], 5000);
    this.emit();
  }

  async markPlayed(ids: string[], played: boolean): Promise<void> {
    for (const id of ids) {
      if (played) this.lib.state[id] = { pos: 0, dur: this.lib.state[id]?.dur ?? null, played: true, at: Date.now() };
      else delete this.lib.state[id];
    }
    this.rev++;
    this.emit();
    try {
      if (ids.length === 1) await api.podcastProgress(ids[0], played ? { played: true, pos: 0 } : { played: false, pos: 0 });
      else await api.podcastPlayed(ids, played);
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  inQueue(id: string): boolean {
    return this.lib.queue.includes(id);
  }

  async setQueue(ids: string[]): Promise<void> {
    this.lib.queue = ids;
    this.rev++;
    this.emit();
    try {
      this.lib.queue = (await api.podcastQueue(ids)).queue;
      this.rev++;
      this.emit();
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  /** Add to the playlist (at the end, or next), or take it out. */
  toggleQueued(e: EpisodeDto, next = false): void {
    const q = this.lib.queue.filter((id) => id !== e.id);
    if (this.inQueue(e.id)) {
      void this.setQueue(q);
      return;
    }
    if (next) {
      const at = this.current ? q.indexOf(this.current.id) + 1 : 0;
      q.splice(at, 0, e.id);
    } else q.push(e.id);
    void this.setQueue(q);
    toast(`${next ? "Plays next" : "Added to the playlist"}: ${e.title}`, "info", [], 1800);
  }

  /** Where it got to, to the server (which tells other windows). */
  saveToServer(): void {
    const e = this.current;
    if (!e) return;
    const pos = this.position();
    if (!Number.isFinite(pos) || pos <= 0 || !this.moved(pos)) return;
    const dur = this.duration();
    // At the very end, "ended" marks it played instead.
    if (dur !== null && pos >= dur - 1) return;
    this.lastServerSave = Date.now();
    this.lib.state[e.id] = { pos, dur, played: this.lib.state[e.id]?.played ?? false, at: Date.now() };
    void api.podcastProgress(e.id, { pos, dur }).catch(() => undefined);
  }

  stop(): void {
    this.saveToServer();
    this.save();
    removeEventListener("pagehide", this.onPageHide);
    if (this.slowTimer) clearTimeout(this.slowTimer);
    this.audio.pause();
    this.setSleep(0);
    this.listeners = [];
    if ("mediaSession" in navigator && navigator.mediaSession.metadata?.album === "Podcast") navigator.mediaSession.metadata = null;
  }

  // --- media keys and the OS's player controls ---------------------------------------------------------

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
    set("previoustrack", () => this.skip(-this.back));
    set("nexttrack", () => this.skip(this.forward));
    set("seekto", (d) => d.seekTime !== undefined && this.seek(d.seekTime));
    this.updateMediaSession(true);
  }

  private updateMediaSession(force = false): void {
    if (!("mediaSession" in navigator) || !this.current) return;
    const ms = navigator.mediaSession;
    if (!this.playing && !force && ms.metadata?.album !== "Podcast") return; // the music player has it
    const e = this.current;
    if (force || ms.metadata?.title !== e.title) {
      const img = this.imageOf(e);
      ms.metadata = new MediaMetadata({ title: e.title, artist: this.podcastTitleOf(e), album: "Podcast", artwork: img ? [{ src: location.origin + artUrl(img, 600), sizes: "600x600" }] : [] });
    }
    ms.playbackState = this.playing ? "playing" : "paused";
  }

  // --- this device's own bits (volume, speed, what's in the bar) ------------------------------------------

  private restore(): Saved {
    let raw: Partial<Saved> = {};
    try {
      raw = JSON.parse(localStorage.getItem(STORE) ?? "{}") as Partial<Saved>;
    } catch {
      /* defaults */
    }
    const ep = raw.episode && typeof raw.episode === "object" && typeof raw.episode.id === "string" && typeof raw.episode.url === "string" ? raw.episode : null;
    return {
      episode: ep,
      podcastTitle: typeof raw.podcastTitle === "string" ? raw.podcastTitle : "",
      podcastImage: typeof raw.podcastImage === "string" ? raw.podcastImage : "",
      position: typeof raw.position === "number" ? raw.position : 0,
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
      episode: this.current,
      podcastTitle: this.currentPodcast.title,
      podcastImage: this.currentPodcast.image,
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

function speedSelect(player: PodcastPlayer, cls: string): HTMLSelectElement {
  const sel = h(
    "select",
    { class: `pod-speed ${cls}`, title: "Playback speed", "aria-label": "Playback speed" },
    ...SPEEDS.map((s) => h("option", { value: String(s) }, `${s}×`)),
  ) as HTMLSelectElement;
  sel.addEventListener("change", () => player.setSpeed(Number(sel.value)));
  return sel;
}

function sleepSelect(player: PodcastPlayer, cls: string): HTMLSelectElement {
  const sel = h(
    "select",
    { class: `pod-sleep ${cls}`, title: "Sleep timer", "aria-label": "Sleep timer" },
    h("option", { value: "0" }, "Sleep: off"),
    ...[5, 10, 15, 30, 45, 60, 90].map((m) => h("option", { value: String(m) }, `Sleep: ${m} min`)),
    h("option", { value: "end" }, "Sleep: end of episode"),
  ) as HTMLSelectElement;
  sel.addEventListener("change", () => player.setSleep(sel.value === "end" ? "end" : Number(sel.value)));
  return sel;
}

/** The sleep timer's select, showing the time left. */
function showSleep(player: PodcastPlayer, sel: HTMLSelectElement): void {
  const left = player.sleepAt === null ? 0 : Math.max(0, Math.ceil((player.sleepAt - Date.now()) / 60_000));
  const value = player.sleepAtEnd ? "end" : player.sleepAt === null ? "0" : sel.value;
  if (sel.value !== value) sel.value = value;
  const opt = sel.selectedOptions[0];
  if (opt && player.sleepAt !== null) opt.textContent = `Sleep: ${left} min left`;
  else for (const o of Array.from(sel.options)) if (o.value !== "0" && o.value !== "end") o.textContent = `Sleep: ${o.value} min`;
  sel.classList.toggle("on", player.sleepAt !== null || player.sleepAtEnd);
}

export class PodcastBar {
  readonly el: HTMLElement;
  private readonly player: PodcastPlayer;
  private variant: Appearance["podcastBar"] = "sidebar";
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
    speed: HTMLSelectElement | null;
    sleep: HTMLSelectElement | null;
    mute: HTMLButtonElement;
    volume: HTMLInputElement;
    back: HTMLButtonElement;
    fwd: HTMLButtonElement;
  } | null = null;
  private seeking = false;
  private shown: Record<string, string | boolean> = {};
  private lastTimeUpdate = 0;
  private readonly openView: () => void;
  private readonly openCurrent: () => void;
  /** The bar was closed or came back (the add-on hides its slot). */
  onHidden: (hidden: boolean) => void = () => undefined;

  constructor(player: PodcastPlayer, openView: () => void, openCurrent: () => void) {
    this.player = player;
    this.openView = openView;
    this.openCurrent = openCurrent;
    this.el = h("div", { class: "now-playing pod-bar", role: "region", "aria-label": "Podcast player" });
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

  setVariant(v: Appearance["podcastBar"]): void {
    this.variant = v;
    this.build();
  }

  private btn(cls: string, label: string, html: string, run: () => void): HTMLButtonElement {
    return h("button", { class: `icon-btn np-${cls}`, title: label, "aria-label": label, html, onclick: run }) as HTMLButtonElement;
  }

  private build(): void {
    const p = this.player;
    const v = this.variant;
    this.el.className = `now-playing pod-bar np-${v}`;
    const title = h("span", { class: "np-title" });
    const sub = h("span", { class: "np-artist" });
    const play = this.btn("play", "Play", ICONS.play, () => p.toggle());
    const back = this.btn("back pod-skip", `Back ${p.back} seconds`, skipIcon(true, p.back), () => p.skip(-p.back));
    const fwd = this.btn("fwd pod-skip", `Forward ${p.forward} seconds`, skipIcon(false, p.forward), () => p.skip(p.forward));
    const artSlot = h("span", { class: "np-cover-slot" });
    const info = h("button", { class: "np-info", title: "Show this episode", onclick: () => (p.current ? this.openCurrent() : this.openView()) }, artSlot, h("span", { class: "np-text" }, title, sub));
    let seek: HTMLInputElement | null = null;
    let progress: HTMLElement | null = null;
    let time: HTMLElement | null = null;
    let left: HTMLElement | null = null;
    let speed: HTMLSelectElement | null = null;
    let sleep: HTMLSelectElement | null = null;
    if (v !== "statusbar") {
      seek = h("input", { type: "range", class: "np-seek", min: "0", max: "1000", value: "0", step: "1", "aria-label": "Position" }) as HTMLInputElement;
      seek.addEventListener("input", () => {
        this.seeking = true;
        if (time) time.textContent = formatTime((Number(seek!.value) / 1000) * (p.duration() ?? 0));
      });
      seek.addEventListener("change", () => {
        this.seeking = false;
        p.seek((Number(seek!.value) / 1000) * (p.duration() ?? 0));
      });
      time = h("span", { class: "np-time" });
      left = h("span", { class: "np-time" });
      speed = speedSelect(p, "np-speed");
      if (v === "bottom") sleep = sleepSelect(p, "np-sleep");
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
    const lib = this.btn("library", "Podcasts", ICONS.library, () => this.openView());
    const close = this.btn("close", "Close the player (pauses)", ICONS.close, () => p.dismiss());
    const controls = h("div", { class: "np-controls" }, back, play, fwd);
    if (v === "statusbar") {
      this.el.replaceChildren(controls, info, progress!, mute, volume, close);
    } else if (v === "sidebar") {
      this.el.replaceChildren(
        h("div", { class: "np-row" }, info, lib, close),
        h("div", { class: "np-row np-seek-row" }, time!, seek!, left!),
        h("div", { class: "np-row np-controls-row" }, controls, speed!, h("div", { class: "np-volume-box" }, mute, volume)),
      );
    } else {
      this.el.replaceChildren(info, h("div", { class: "np-middle" }, controls, h("div", { class: "np-seek-row" }, time!, seek!, left!)), h("div", { class: "np-right" }, speed!, sleep!, mute, volume, lib, close));
    }
    this.refs = { art: artSlot, artFor: null, title, sub, play, seek, progress, time, left, speed, sleep, mute, volume, back, fwd };
    this.shown = {};
    this.update();
  }

  private update(): void {
    const r = this.refs;
    if (!r) return;
    const p = this.player;
    const e = p.current;
    const img = e ? p.imageOf(e) : "";
    if (img !== r.artFor) {
      r.artFor = img;
      r.art.replaceChildren(art(img, 100, "np-cover"));
    }
    const set = (key: string, value: string | boolean, apply: () => void) => {
      if (this.shown[key] === value) return;
      this.shown[key] = value;
      apply();
    };
    const title = e ? e.title : "Podcasts";
    const podcastTitle = e ? p.podcastTitleOf(e) : "";
    const sub = !e ? (p.lib.podcasts.length ? "Choose an episode" : "Find podcasts to follow") : p.starting ? "Loading…" : podcastTitle;
    set("title", title, () => (r.title.textContent = title));
    set("sub", sub, () => (r.sub.textContent = sub));
    set("tip", e ? `${e.title} — ${podcastTitle}` : "", () => (this.el.title = e ? `${e.title} — ${podcastTitle}` : ""));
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
    const dur = p.duration() ?? 0;
    const pos = p.position();
    if (r.seek && !this.seeking) {
      const v = String(dur ? Math.round((pos / dur) * 1000) : 0);
      set("seek", v, () => (r.seek!.value = v));
    }
    if (r.time && !this.seeking) {
      const v = formatTime(pos);
      set("time", v, () => (r.time!.textContent = v));
    }
    if (r.left) {
      // Time left, at this speed (as Podbean shows it).
      const v = dur ? `-${formatTime(Math.max(0, dur - pos) / (p.speed || 1))}` : formatTime(null);
      set("left", v, () => (r.left!.textContent = v));
    }
    if (r.progress) {
      const v = `scaleX(${dur ? Math.round((pos / dur) * 1000) / 1000 : 0})`;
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

// --- the podcast view ----------------------------------------------------------------------------------

type Tab = Appearance["podcastView"];
type Page = { kind: "podcast"; url: string; hint?: DirectoryPodcastDto } | { kind: "episode"; id: string };

const FIRST_ROWS = 80;
const MORE_ROWS = 200;

export class PodcastView {
  readonly el: HTMLElement;
  private readonly player: PodcastPlayer;
  private readonly body: HTMLElement;
  private readonly status: HTMLElement;
  private readonly search: HTMLInputElement;
  private readonly tabs = new Map<Tab, HTMLButtonElement>();
  private readonly sleep: HTMLSelectElement;
  private prefs: Appearance;
  private readonly setPrefs: (p: Partial<Appearance>) => void;
  private readonly onClosed: () => void;
  private readonly onOpened: () => void;
  private tab: Tab;
  /** Pages opened on top of the tab (a podcast, then one of its episodes): Back goes down one. */
  private pages: Page[] = [];
  private loaded = false;
  private loading: Promise<void> | null = null;
  private again = false;
  private error: string | null = null;
  /** Discover: what was searched for, and what came back. */
  private query = "";
  private results: DirectoryPodcastDto[] | null = null;
  private searching = false;
  private genre: number | null = null;
  /** Charts by country and genre: the list, "loading", or why they couldn't be had. */
  private charts = new Map<string, DirectoryPodcastDto[] | "loading" | { error: string }>();
  /** Podcast pages, fetched once while the view is open. */
  private feeds = new Map<string, PodcastFeedDto | string>();
  private notes = new Map<string, { notes: string; link: string } | string>();
  private updatesFilter: "all" | "unplayed" = "unplayed";
  private feedFilter: "all" | "unplayed" | "downloaded" = "all";
  private feedOldestFirst = false;
  private observers: IntersectionObserver[] = [];
  private adding = false;
  private readonly fileInput: HTMLInputElement;
  private rowsKey = "";

  constructor(player: PodcastPlayer, prefs: Appearance, setPrefs: (p: Partial<Appearance>) => void, onClosed: () => void, onOpened: () => void) {
    this.player = player;
    this.prefs = prefs;
    this.setPrefs = setPrefs;
    this.onClosed = onClosed;
    this.onOpened = onOpened;
    this.tab = prefs.podcastView;
    this.search = h("input", { type: "search", class: "text-input pod-search", placeholder: "Search all podcasts", "aria-label": "Search all podcasts", spellcheck: "false" }) as HTMLInputElement;
    let timer: ReturnType<typeof setTimeout> | null = null;
    this.search.addEventListener("input", () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void this.find(this.search.value), 450);
    });
    this.search.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        if (timer) clearTimeout(timer);
        void this.find(this.search.value);
      }
    });
    const tabs = h("div", { class: "segmented pod-tabs", role: "tablist", "aria-label": "Podcasts" });
    for (const [t, label] of [["updates", "Updates"], ["following", "Following"], ["discover", "Discover"], ["downloads", "Downloads"], ["playlist", "Playlist"]] as [Tab, string][]) {
      const b = h("button", { role: "tab", "data-tab": t, onclick: () => this.show(t) }, label) as HTMLButtonElement;
      this.tabs.set(t, b);
      tabs.append(b);
    }
    this.sleep = sleepSelect(player, "pod-sleep-head");
    this.status = h("div", { class: "pod-status" });
    this.body = h("div", { class: "pod-body", tabindex: "-1" });
    this.fileInput = h("input", { type: "file", accept: ".opml,.xml,text/xml,text/x-opml,application/xml", hidden: true }) as HTMLInputElement;
    this.fileInput.addEventListener("change", () => void this.importFile());
    this.el = h(
      "section",
      { class: "pod-view", role: "dialog", "aria-label": "Podcasts", hidden: true },
      h(
        "header",
        { class: "pod-head" },
        h("h2", {}, "Podcasts"),
        tabs,
        h("span", { class: "spacer" }),
        this.search,
        h("button", { class: "icon-btn", title: "Close (Esc)", "aria-label": "Close podcasts", html: icons.close, onclick: () => this.close() }),
      ),
      this.status,
      this.body,
      this.fileInput,
    );
    this.el.addEventListener("keydown", (e) => {
      if (e.key !== " " || e.ctrlKey || e.metaKey || e.altKey) return;
      if ((e.target as HTMLElement).closest("input, select, textarea, button, a")) return;
      e.preventDefault();
      this.player.toggle();
    });
    // Clicks on rows and their buttons, in one place (rows are made again often).
    this.body.addEventListener("click", (e) => this.onClick(e));
    player.onChange((kind) => {
      if (kind === "state") {
        const key = `${player.rev}|${player.current?.id}|${player.playing}`;
        if (key === this.rowsKey) return; // volume, speed and the like: nothing in the rows
        this.rowsKey = key;
        this.refreshRows();
      } else if (this.player.sleepAt !== null && document.activeElement !== this.sleep) showSleep(this.player, this.sleep);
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
    else this.render();
    this.body.focus();
  }

  close(): void {
    if (this.el.hidden) return;
    this.el.hidden = true;
    this.feeds.clear(); // fresh next time
    this.onClosed();
  }

  /** Esc: back a page, else close. */
  escape(): void {
    if (this.adding) {
      this.adding = false;
      this.renderStatus();
    } else if (this.pages.length) this.backPage();
    else this.close();
  }

  setPrefsValue(p: Appearance): void {
    const changed = p.podcastCountry !== this.prefs.podcastCountry;
    this.prefs = p;
    if (changed) {
      this.results = null;
      if (this.query) void this.find(this.query, true);
    }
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
        const lib = await api.podcasts();
        this.error = null;
        this.loaded = true;
        this.player.setLibrary(lib);
      } catch (err) {
        this.error = (err as Error).message;
      }
      // An open podcast page shows the new episodes too.
      for (const p of this.pages) if (p.kind === "podcast" && this.player.following(p.url)) this.feeds.delete(p.url);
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

  private get country(): string {
    return countryOf(this.prefs.podcastCountry);
  }

  private show(t: Tab): void {
    if (t !== "discover" && this.query) {
      this.query = "";
      this.results = null;
      this.search.value = "";
    }
    this.tab = t;
    this.pages = [];
    this.adding = false;
    this.render();
    this.body.scrollTop = 0;
  }

  openPodcast(url: string, hint?: DirectoryPodcastDto): void {
    this.pages.push({ kind: "podcast", url, hint });
    if (!this.isOpen) this.open();
    else this.render();
    this.body.scrollTop = 0;
  }

  openEpisode(id: string): void {
    const top = this.pages[this.pages.length - 1];
    if (top?.kind === "episode") this.pages.pop();
    this.pages.push({ kind: "episode", id });
    if (!this.isOpen) this.open();
    else this.render();
    this.body.scrollTop = 0;
  }

  private backPage(): void {
    this.pages.pop();
    this.render();
  }

  // --- finding podcasts ---------------------------------------------------------------------------

  private async find(raw: string, force = false): Promise<void> {
    const q = raw.trim();
    if (q === this.query && !force && this.results) return;
    this.query = q;
    this.tab = "discover";
    this.pages = [];
    if (!q) {
      this.results = null;
      this.render();
      return;
    }
    this.searching = true;
    this.render();
    try {
      const r = await api.podcastSearch(q, this.country);
      if (this.query !== q) return;
      this.results = r;
    } catch (err) {
      if (this.query !== q) return;
      this.results = [];
      toast(`Search: ${(err as Error).message}`, "error");
    } finally {
      if (this.query === q) this.searching = false;
    }
    if (this.isOpen) this.render();
  }

  private async follow(url: string, image?: string): Promise<void> {
    try {
      const f = await api.podcastSubscribe(url, image);
      this.feeds.set(f.podcast.url, f);
      this.player.remember(f);
      toast(`Following ${f.podcast.title}.`, "info", [], 2000);
      await this.refresh();
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  private async unfollow(url: string): Promise<void> {
    const title = this.player.podcast(url)?.title ?? "that podcast";
    try {
      await api.podcastUnsubscribe(url);
      this.feeds.delete(url);
      toast(`Stopped following ${title}.`, "info", [{ label: "Undo", run: () => void this.follow(url) }], 6000);
      await this.refresh();
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  private async importFile(): Promise<void> {
    const f = this.fileInput.files?.[0];
    this.fileInput.value = "";
    if (!f) return;
    try {
      const r = await api.podcastImport(await f.text());
      toast(r.added ? `Following ${r.added} more podcast${r.added === 1 ? "" : "s"}${r.already ? ` (${r.already} already followed)` : ""}. Their episodes are on their way.` : "You already follow all of those.", "info", [], 5000);
      this.tab = "following";
      this.pages = [];
      await this.refresh();
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  // --- clicks ---------------------------------------------------------------------------------------

  private onClick(ev: MouseEvent): void {
    const t = ev.target as HTMLElement;
    const time = t.closest<HTMLElement>(".pod-time");
    if (time) {
      const page = this.pages[this.pages.length - 1];
      const e = page?.kind === "episode" ? this.player.episode(page.id) : undefined;
      if (e) {
        if (this.player.current?.id === e.id) {
          this.player.seek(Number(time.dataset.t));
          if (!this.player.playing) this.player.toggle();
        } else this.player.play(e, Number(time.dataset.t));
      }
      return;
    }
    const act = t.closest<HTMLElement>("[data-act]");
    const row = t.closest<HTMLElement>("[data-id]");
    const id = row?.dataset.id ?? "";
    const e = id ? this.player.episode(id) : undefined;
    if (act) {
      const what = act.dataset.act;
      if (what === "play" && e) this.player.play(e);
      else if (what === "download" && e) void this.download(e);
      else if (what === "queue" && e) this.player.toggleQueued(e, ev.shiftKey);
      else if (what === "played" && e) void this.player.markPlayed([e.id], !this.player.state(e.id)?.played);
      else if (what === "up" || what === "down") this.move(id, what === "up" ? -1 : 1);
      else if (what === "podcast" && act.dataset.url) this.openPodcast(act.dataset.url);
      else if (what === "follow" && act.dataset.url) void this.follow(act.dataset.url, act.dataset.image);
      else if (what === "back") this.backPage();
      return;
    }
    if (row && e && t.closest(".pod-ep-main")) this.openEpisode(e.id);
  }

  private async download(e: EpisodeDto): Promise<void> {
    const d = this.player.lib.downloads[e.id];
    try {
      if (d?.done) {
        await api.podcastDeleteDownload(e.id);
        toast(`Deleted the download of ${e.title}.`, "info", [], 2000);
      } else if (d && !d.error) await api.podcastDeleteDownload(e.id);
      else await api.podcastDownload(e.id);
      await this.refresh();
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  private move(id: string, by: number): void {
    const q = this.player.lib.queue.slice();
    const i = q.indexOf(id);
    const j = i + by;
    if (i < 0 || j < 0 || j >= q.length) return;
    [q[i], q[j]] = [q[j], q[i]];
    void this.player.setQueue(q);
  }

  /** A download moved on (podcast-download event): just its rows. */
  downloadProgress(id: string, got: number, size: number): void {
    const d = this.player.lib.downloads[id];
    if (!d || d.done) return;
    d.got = got;
    d.size = size;
    this.refreshRows(id);
  }

  // --- rows ------------------------------------------------------------------------------------------

  private episodeRow(e: EpisodeDto, o: { podcast?: boolean; queue?: boolean } = {}): HTMLElement {
    const p = this.player;
    const st = p.state(e.id);
    const d = p.lib.downloads[e.id];
    const isCurrent = p.current?.id === e.id;
    const playing = isCurrent && p.playing;
    const dur = st?.dur ?? e.duration;
    const started = !!st && !st.played && st.pos > 0;
    const meta: string[] = [];
    if (o.podcast) meta.push(p.podcastTitleOf(e));
    meta.push(formatDay(e.published));
    if (st?.played) meta.push("Played");
    else if (started && dur) meta.push(`${formatLength(dur - st.pos)} left`);
    else if (dur) meta.push(formatLength(dur));
    const dl = d?.done
      ? { icon: ICONS.downloaded, label: `Downloaded (${sizeText(d.size)}): delete the download`, cls: "on" }
      : d?.error
        ? { icon: ICONS.download, label: `The download failed: ${d.error} Try again`, cls: "bad" }
        : d
          ? { icon: ICONS.download, label: `Downloading${d.size ? ` ${Math.round((d.got / d.size) * 100)}%` : "…"}: stop`, cls: "busy" }
          : { icon: ICONS.download, label: "Download (to play offline)", cls: "" };
    const queued = p.inQueue(e.id);
    const row = h(
      "div",
      { class: `pod-ep${isCurrent ? " current" : ""}${st?.played ? " played" : ""}`, "data-id": e.id },
      h("button", { class: "pod-ep-art-btn", "data-act": "play", title: playing ? "Pause" : "Play", "aria-label": `${playing ? "Pause" : "Play"} ${e.title}` }, art(p.imageOf(e), 100, "pod-ep-art"), h("span", { class: "pod-ep-art-icon", html: playing ? ICONS.pause : ICONS.play })),
      h(
        "button",
        { class: "pod-ep-main", title: "Show notes" },
        h("span", { class: "pod-ep-title" }, e.title),
        h("span", { class: "pod-ep-meta" }, meta.filter(Boolean).join(" · ")),
        o.queue ? null : h("span", { class: "pod-ep-summary" }, e.summary),
        started && dur ? h("span", { class: "pod-ep-progress" }, h("span", { style: `transform: scaleX(${Math.min(1, st.pos / dur).toFixed(3)})` })) : null,
      ),
      h(
        "span",
        { class: "pod-ep-actions" },
        ...(o.queue
          ? [
              h("button", { class: "icon-btn", "data-act": "up", title: "Earlier in the playlist", "aria-label": "Move up", html: ICONS.up }),
              h("button", { class: "icon-btn", "data-act": "down", title: "Later in the playlist", "aria-label": "Move down", html: ICONS.down }),
            ]
          : []),
        h("button", { class: `icon-btn pod-dl ${dl.cls}`, "data-act": "download", title: dl.label, "aria-label": dl.label, html: dl.icon }),
        d && !d.done && !d.error && d.size ? h("span", { class: "pod-dl-pct" }, `${Math.round((d.got / d.size) * 100)}%`) : null,
        h("button", {
          class: `icon-btn pod-queue${queued ? " on" : ""}`,
          "data-act": "queue",
          title: queued ? "Take out of the playlist" : "Add to the playlist (Shift: play next)",
          "aria-label": queued ? "Remove from the playlist" : "Add to the playlist",
          html: o.queue ? ICONS.remove : queued ? ICONS.queued : ICONS.add,
        }),
        h("button", { class: `icon-btn pod-played${st?.played ? " on" : ""}`, "data-act": "played", title: st?.played ? "Mark as not played" : "Mark as played", "aria-label": st?.played ? "Mark as not played" : "Mark as played", html: ICONS.check }),
      ),
    );
    return row;
  }

  /** Make rows again where something changed (playing, downloads, played, the playlist): all, or one episode's. */
  private refreshRows(only?: string): void {
    if (!this.isOpen) return;
    const rows = this.body.querySelectorAll<HTMLElement>(only ? `.pod-ep[data-id="${CSS.escape(only)}"]` : ".pod-ep");
    if (only) {
      const head = this.body.querySelector<HTMLElement>(`.pod-episode-actions[data-id="${CSS.escape(only)}"]`);
      const e = this.player.episode(only);
      if (head && e) head.replaceWith(this.episodeActions(e));
    }
    for (const r of rows) {
      const e = this.player.episode(r.dataset.id ?? "");
      if (!e) continue;
      const queue = r.closest(".pod-queue-list") !== null;
      const fresh = this.episodeRow(e, { podcast: r.closest(".with-podcast") !== null, queue });
      if (fresh.outerHTML !== r.outerHTML) r.replaceWith(fresh);
    }
    if (!only) {
      const page = this.pages[this.pages.length - 1];
      if (page?.kind === "episode") {
        const e = this.player.episode(page.id);
        const head = this.body.querySelector(".pod-episode-actions");
        if (e && head) head.replaceWith(this.episodeActions(e));
      }
    }
  }

  /** `box` with the first rows now and the rest as the end scrolls near. */
  private lazy<T>(box: HTMLElement, items: T[], make: (item: T) => Node): HTMLElement {
    let n = 0;
    const sentinel = h("div", { class: "pod-more", "aria-hidden": "true" });
    const more = (count: number) => {
      const frag = document.createDocumentFragment();
      for (const end = Math.min(items.length, n + count); n < end; n++) frag.append(make(items[n]));
      box.insertBefore(frag, sentinel.parentNode === box ? sentinel : null);
      if (n >= items.length) sentinel.remove();
    };
    more(FIRST_ROWS);
    if (n >= items.length) return box;
    box.append(sentinel);
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((x) => x.isIntersecting)) more(MORE_ROWS);
        if (n >= items.length) io.disconnect();
      },
      { root: this.body, rootMargin: "0px 0px 800px 0px" },
    );
    io.observe(sentinel);
    this.observers.push(io);
    return box;
  }

  private podcastCard(p: { url: string; title: string; author: string; image: string }, o: { badge?: number; rank?: number; hint?: DirectoryPodcastDto } = {}): HTMLElement {
    const following = this.player.following(p.url);
    const card = h(
      "div",
      { class: "pod-card-wrap" },
      h(
        "button",
        { class: "pod-card", "data-url": p.url, title: p.title, onclick: () => this.openPodcast(p.url, o.hint) },
        h("span", { class: "pod-card-art-box" }, art(p.image, 300, "pod-card-art"), o.badge ? h("span", { class: "pod-badge", title: `${o.badge} new` }, String(o.badge)) : null),
        h("span", { class: "pod-card-title" }, o.rank ? `${o.rank}. ${p.title}` : p.title),
        h("span", { class: "pod-card-sub" }, p.author),
      ),
      o.hint && !following
        ? h("button", { class: "pod-card-follow", "data-act": "follow", "data-url": p.url, "data-image": p.image, title: `Follow ${p.title}`, "aria-label": `Follow ${p.title}`, html: ICONS.add })
        : o.hint
          ? h("span", { class: "pod-card-follow on", title: "Following", html: ICONS.check })
          : null,
    );
    return card;
  }

  private empty(text: string, ...actions: Node[]): HTMLElement {
    return h("div", { class: "pod-empty" }, h("p", {}, text), actions.length ? h("div", { class: "pod-empty-actions" }, ...actions) : null);
  }

  // --- drawing -----------------------------------------------------------------------------------------

  render(): void {
    const top = this.pages[this.pages.length - 1];
    for (const [t, b] of this.tabs) {
      const on = t === this.tab && !top;
      b.setAttribute("aria-pressed", String(t === this.tab));
      b.setAttribute("aria-selected", String(on));
    }
    if (this.search.value.trim() !== this.query && document.activeElement !== this.search) this.search.value = this.query;
    showSleep(this.player, this.sleep);
    this.renderStatus();
    for (const o of this.observers) o.disconnect();
    this.observers = [];
    const scroll = this.body.scrollTop;
    this.body.replaceChildren(this.content());
    this.body.scrollTop = scroll;
  }

  private renderStatus(): void {
    const lib = this.player.lib;
    const parts: (Node | string)[] = [];
    if (this.adding) {
      const input = h("input", { type: "url", class: "text-input pod-add-input", placeholder: "Feed address (RSS) or Apple Podcasts link", "aria-label": "Podcast feed address" }) as HTMLInputElement;
      const add = async () => {
        if (!input.value.trim()) return;
        this.adding = false;
        await this.follow(input.value.trim());
      };
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") void add();
        if (e.key === "Escape") {
          e.stopPropagation();
          this.adding = false;
          this.renderStatus();
        }
      });
      parts.push(
        input,
        h("button", { class: "btn btn-small btn-primary", onclick: () => void add() }, "Follow"),
        h("button", { class: "btn btn-small", onclick: () => ((this.adding = false), this.renderStatus()) }, "Cancel"),
      );
      this.status.replaceChildren(...parts);
      requestAnimationFrame(() => input.focus());
      return;
    }
    const n = lib.podcasts.length;
    parts.push(h("span", { class: "pod-count" }, this.error ? "" : `Following ${n} podcast${n === 1 ? "" : "s"}`));
    if (!this.error && lib.synced)
      parts.push(h("span", { class: "pod-count", title: "Followed podcasts, where you're up to and the playlist are kept in your notes, so sync takes them to your other computers. Downloads stay on this one." }, " · synced with your notes"));
    if (lib.refreshing) parts.push(h("span", { class: "pod-count" }, " · checking for new episodes…"));
    if (this.error) parts.push(h("span", { class: "bad" }, this.error));
    parts.push(h("span", { class: "spacer" }), this.sleep);
    parts.push(
      h("button", { class: "btn btn-small pod-refresh", disabled: lib.refreshing || !n, title: "Check every podcast for new episodes", onclick: () => void api.podcastRefresh().then(() => this.refresh()) }, "Refresh"),
      h("button", { class: "btn btn-small pod-add", title: "Follow a podcast by its feed address", onclick: () => ((this.adding = true), this.renderStatus()) }, "Add by address…"),
      h("button", { class: "btn btn-small pod-import", title: "Follow the podcasts in an OPML file (exported from Podbean or another podcast app)", onclick: () => this.fileInput.click() }, "Import OPML…"),
      n ? h("a", { class: "btn btn-small pod-export", href: "/api/podcasts/export", download: "podcasts.opml", title: "Save the podcasts you follow as an OPML file, for another podcast app" }, "Export OPML") : "",
    );
    this.status.replaceChildren(...parts);
  }

  private content(): Node {
    const top = this.pages[this.pages.length - 1];
    if (top?.kind === "podcast") return this.podcastPage(top.url, top.hint);
    if (top?.kind === "episode") return this.episodePage(top.id);
    if (!this.loaded && !this.error) return this.empty("Loading…");
    switch (this.tab) {
      case "updates":
        return this.updates();
      case "following":
        return this.followingTab();
      case "discover":
        return this.discover();
      case "downloads":
        return this.downloads();
      case "playlist":
        return this.playlist();
    }
  }

  private toDiscover = () => h("button", { class: "btn btn-primary", onclick: () => this.show("discover") }, "Find podcasts");
  private toImport = () => h("button", { class: "btn", onclick: () => this.fileInput.click() }, "Import from another app (OPML)…");

  private updates(): Node {
    const lib = this.player.lib;
    if (!lib.podcasts.length) {
      return this.empty("You don't follow any podcasts yet. Find some in Discover, or bring your list from Podbean or another app as an OPML file.", this.toDiscover(), this.toImport());
    }
    const following = new Set(lib.podcasts.map((p) => p.url));
    let eps = lib.episodes.filter((e) => following.has(e.feed)).sort((a, b) => b.published - a.published);
    if (this.updatesFilter === "unplayed") eps = eps.filter((e) => !this.player.state(e.id)?.played);
    const filter = h(
      "div",
      { class: "segmented pod-filter" },
      ...(["unplayed", "all"] as const).map((f) =>
        h("button", { "aria-pressed": String(this.updatesFilter === f), onclick: () => ((this.updatesFilter = f), this.render()) }, f === "all" ? "All" : "Unplayed"),
      ),
    );
    // Part-played ones first, as Podbean's "continue listening".
    // Most recently listened to first, here or on another computer (positions come with the notes).
    const going =
      this.updatesFilter === "unplayed"
        ? eps
            .filter((e) => (this.player.state(e.id)?.pos ?? 0) > 0)
            .sort((a, b) => (this.player.state(b.id)?.at ?? 0) - (this.player.state(a.id)?.at ?? 0))
            .slice(0, 5)
        : [];
    if (going.length) eps = eps.filter((e) => !going.includes(e));
    return h(
      "div",
      { class: "pod-updates" },
      h("div", { class: "pod-toolbar" }, h("h3", {}, "New episodes"), filter),
      going.length
        ? h("div", { class: "pod-section" }, h("h4", {}, "Carry on listening"), h("div", { class: "pod-list with-podcast" }, ...going.map((e) => this.episodeRow(e, { podcast: true }))))
        : null,
      going.length && eps.length ? h("h4", { class: "pod-subhead" }, "Newest") : null,
      eps.length ? this.lazy(h("div", { class: "pod-list with-podcast" }), eps, (e) => this.episodeRow(e, { podcast: true })) : going.length ? null : this.empty("You're up to date: nothing new that you haven't played."),
    );
  }

  private followingTab(): Node {
    const lib = this.player.lib;
    if (!lib.podcasts.length) return this.empty("You don't follow any podcasts yet.", this.toDiscover(), this.toImport());
    const weekAgo = Date.now() - 7 * 86_400_000;
    const fresh = new Map<string, number>();
    for (const e of lib.episodes) if (e.published > weekAgo && !this.player.state(e.id)) fresh.set(e.feed, (fresh.get(e.feed) ?? 0) + 1);
    const sorted = lib.podcasts.slice().sort((a, b) => b.latest - a.latest);
    return h("div", { class: "pod-grid" }, ...sorted.map((p) => this.podcastCard(p, { badge: fresh.get(p.url) })));
  }

  private discover(): Node {
    const country = this.country;
    const countrySel = h(
      "select",
      { class: "pod-country", "aria-label": "Country for charts and search", title: "Country for charts and search" },
      h("option", { value: "" }, `Country: automatic (${country.toUpperCase()})`),
      ...COUNTRIES.map(([cc, name]) => h("option", { value: cc }, name)),
    ) as HTMLSelectElement;
    countrySel.value = this.prefs.podcastCountry;
    countrySel.addEventListener("change", () => {
      this.charts.clear();
      this.setPrefs({ podcastCountry: countrySel.value });
    });
    if (this.query) {
      const results = this.results;
      return h(
        "div",
        { class: "pod-discover" },
        h("div", { class: "pod-toolbar" }, h("h3", {}, `Podcasts matching “${this.query}”`), h("span", { class: "spacer" }), countrySel),
        this.searching && !results
          ? this.empty("Searching…")
          : results && results.length
            ? h("div", { class: "pod-grid" }, ...results.map((r) => this.podcastCard({ url: r.feedUrl, title: r.title, author: r.author, image: r.image }, { hint: r })))
            : this.empty("No podcasts found. Try other words, or paste the podcast's feed address with Add by address…"),
      );
    }
    const key = `${country}:${this.genre ?? ""}`;
    const chart = this.charts.get(key);
    if (chart === undefined) {
      this.charts.set(key, "loading");
      api.podcastTop(this.genre, country).then(
        (list) => {
          this.charts.set(key, list);
          if (this.isOpen && this.tab === "discover" && !this.pages.length) this.render();
        },
        (err: Error) => {
          this.charts.set(key, { error: err.message });
          if (this.isOpen && this.tab === "discover" && !this.pages.length) this.render();
        },
      );
    }
    const chips = h(
      "div",
      { class: "pod-genres" },
      h("button", { class: "pod-chip", "aria-pressed": String(this.genre === null), onclick: () => ((this.genre = null), this.render()) }, "All"),
      ...GENRES.map((g) => h("button", { class: "pod-chip", "data-genre": String(g.id), "aria-pressed": String(this.genre === g.id), onclick: () => ((this.genre = g.id), this.render()) }, g.name)),
    );
    const genreName = GENRES.find((g) => g.id === this.genre)?.name;
    return h(
      "div",
      { class: "pod-discover" },
      h("div", { class: "pod-toolbar" }, h("h3", {}, genreName ? `Top ${genreName} podcasts` : "Top podcasts"), h("span", { class: "spacer" }), countrySel),
      chips,
      chart === undefined || chart === "loading"
        ? this.empty("Loading the charts…")
        : !Array.isArray(chart)
          ? this.empty(`Couldn't get the charts: ${chart.error}`)
          : !chart.length
            ? this.empty("Nothing in this chart.")
            : h("div", { class: "pod-grid" }, ...chart.map((r, i) => this.podcastCard({ url: r.feedUrl, title: r.title, author: r.author, image: r.image }, { hint: r, rank: i + 1 }))),
    );
  }

  private downloads(): Node {
    const lib = this.player.lib;
    const ids = Object.keys(lib.downloads);
    const eps = ids.map((id) => this.player.episode(id)).filter((e): e is EpisodeDto => !!e);
    if (!eps.length) return this.empty("Nothing downloaded. Use the ↓ on an episode to keep it on this computer, to play without the internet. Podcasts can also download new episodes by themselves (on the podcast's page).");
    eps.sort((a, b) => b.published - a.published);
    const total = ids.reduce((n, id) => n + (lib.downloads[id].done ? lib.downloads[id].size : 0), 0);
    const played = eps.filter((e) => this.player.state(e.id)?.played && lib.downloads[e.id]?.done);
    return h(
      "div",
      {},
      h(
        "div",
        { class: "pod-toolbar" },
        h("h3", {}, `${eps.length} downloaded${total ? ` · ${sizeText(total)}` : ""}`),
        h("span", { class: "spacer" }),
        played.length
          ? h(
              "button",
              {
                class: "btn btn-small",
                onclick: async () => {
                  for (const e of played) await api.podcastDeleteDownload(e.id).catch(() => undefined);
                  await this.refresh();
                },
              },
              `Delete ${played.length} played`,
            )
          : null,
      ),
      h("div", { class: "pod-list with-podcast" }, ...eps.map((e) => this.episodeRow(e, { podcast: true }))),
    );
  }

  private playlist(): Node {
    const q = this.player.lib.queue.map((id) => this.player.episode(id)).filter((e): e is EpisodeDto => !!e);
    if (!q.length) return this.empty("The playlist is empty. Use + on an episode to add it (Shift+click: play next). Episodes play one after another and leave the playlist once played.");
    const total = q.reduce((n, e) => n + (e.duration ?? 0), 0);
    return h(
      "div",
      {},
      h(
        "div",
        { class: "pod-toolbar" },
        h("h3", {}, `${q.length} episode${q.length === 1 ? "" : "s"}${total ? ` · ${formatLength(total)}` : ""}`),
        h("span", { class: "spacer" }),
        h("button", { class: "btn btn-small btn-primary", onclick: () => this.player.play(q.find((e) => e.id !== this.player.current?.id || !this.player.playing) ?? q[0]) }, "Play"),
        h("button", { class: "btn btn-small", onclick: () => void this.player.setQueue([]) }, "Clear"),
      ),
      h("div", { class: "pod-list pod-queue-list with-podcast" }, ...q.map((e) => this.episodeRow(e, { podcast: true, queue: true }))),
    );
  }

  private backButton(): HTMLElement {
    return h("button", { class: "icon-btn pod-back", "data-act": "back", title: "Back (Esc)", "aria-label": "Back", html: ICONS.back });
  }

  private podcastPage(url: string, hint?: DirectoryPodcastDto): Node {
    const have = this.feeds.get(url);
    if (have === undefined) {
      this.feeds.set(url, "");
      api.podcastFeed(url).then(
        (f) => {
          this.feeds.set(url, f);
          this.player.remember(f);
          // Followed through an Apple link or a moved feed: the same page, under its real address.
          if (f.podcast.url !== url) {
            this.feeds.set(f.podcast.url, f);
            for (const p of this.pages) if (p.kind === "podcast" && p.url === url) p.url = f.podcast.url;
          }
          if (this.isOpen) this.render();
        },
        (err: Error) => {
          this.feeds.set(url, err.message || "Couldn't read that podcast.");
          if (this.isOpen) this.render();
        },
      );
    }
    const f = typeof have === "object" ? have : null;
    const known = f?.podcast ?? this.player.podcast(url);
    const title = known?.title ?? hint?.title ?? "Podcast";
    const following = this.player.following(url);
    const image = known?.image || hint?.image || "";
    const sub = this.player.lib.podcasts.find((p) => p.url === url);
    const head = h(
      "div",
      { class: "pod-detail-head" },
      this.backButton(),
      art(image, 300, "pod-detail-art"),
      h(
        "div",
        { class: "pod-detail-text" },
        h("h3", {}, title),
        h("p", { class: "pod-detail-author" }, known?.author || hint?.author || ""),
        h(
          "div",
          { class: "pod-detail-actions" },
          following
            ? h("button", { class: "btn btn-small pod-unfollow", onclick: () => void this.unfollow(url) }, "Following ✓")
            : h("button", { class: "btn btn-small btn-primary pod-follow", onclick: () => void this.follow(url, hint?.image) }, "Follow"),
          following && sub
            ? h(
                "label",
                { class: "pod-auto", title: "Download new episodes by themselves, to play offline" },
                h("input", { type: "checkbox", checked: sub.autoDownload, onchange: (e: Event) => void api.podcastAutoDownload(url, (e.target as HTMLInputElement).checked).then(() => this.refresh()) }),
                " Download new episodes",
              )
            : null,
          following ? h("button", { class: "btn btn-small", title: "Check for new episodes", onclick: () => void api.podcastRefresh(url).then(() => ((this.feeds.delete(url), this.refresh()))) }, "Refresh") : null,
          known?.link ? h("a", { class: "btn btn-small", href: known.link, target: "_blank", rel: "noopener noreferrer" }, "Website") : null,
        ),
        sub?.error ? h("p", { class: "bad pod-feed-error" }, sub.error) : null,
      ),
    );
    const desc = known?.description ? h("p", { class: "pod-detail-desc" }, known.description) : null;
    if (typeof have === "string" && have) return h("div", {}, head, this.empty(have));
    if (!f) return h("div", {}, head, desc, this.empty("Loading episodes…"));
    let eps = f.episodes.slice();
    if (this.feedFilter === "unplayed") eps = eps.filter((e) => !this.player.state(e.id)?.played);
    else if (this.feedFilter === "downloaded") eps = eps.filter((e) => this.player.lib.downloads[e.id]?.done);
    if (this.feedOldestFirst) eps.reverse();
    const filter = h(
      "div",
      { class: "segmented pod-filter" },
      ...(["all", "unplayed", "downloaded"] as const).map((x) =>
        h("button", { "aria-pressed": String(this.feedFilter === x), onclick: () => ((this.feedFilter = x), this.render()) }, x === "all" ? "All" : x === "unplayed" ? "Unplayed" : "Downloaded"),
      ),
    );
    const unplayed = f.episodes.filter((e) => !this.player.state(e.id)?.played);
    return h(
      "div",
      { class: "pod-detail" },
      head,
      desc,
      h(
        "div",
        { class: "pod-toolbar" },
        h("h3", {}, `${f.episodes.length} episode${f.episodes.length === 1 ? "" : "s"}`),
        filter,
        h("button", { class: "btn btn-small", onclick: () => ((this.feedOldestFirst = !this.feedOldestFirst), this.render()) }, this.feedOldestFirst ? "Oldest first" : "Newest first"),
        h("span", { class: "spacer" }),
        following && unplayed.length
          ? h("button", { class: "btn btn-small", title: "Mark every episode of this podcast as played", onclick: () => void this.player.markPlayed(unplayed.map((e) => e.id), true) }, "Mark all played")
          : null,
      ),
      eps.length ? this.lazy(h("div", { class: "pod-list" }), eps, (e) => this.episodeRow(e)) : this.empty("No episodes here."),
    );
  }

  private episodeActions(e: EpisodeDto): HTMLElement {
    const p = this.player;
    const playing = p.current?.id === e.id && p.playing;
    const st = p.state(e.id);
    const d = p.lib.downloads[e.id];
    const queued = p.inQueue(e.id);
    return h(
      "div",
      { class: "pod-detail-actions pod-episode-actions", "data-id": e.id },
      h("button", { class: "btn btn-small btn-primary pod-ep-play", "data-act": "play" }, playing ? "Pause" : st && !st.played && st.pos > 0 ? `Resume from ${formatTime(st.pos)}` : "Play"),
      h("button", { class: "btn btn-small", "data-act": "download" }, d?.done ? `Delete download (${sizeText(d.size)})` : d && !d.error ? `Downloading ${d.size ? `${Math.round((d.got / d.size) * 100)}%` : "…"}` : "Download"),
      h("button", { class: "btn btn-small", "data-act": "queue" }, queued ? "In the playlist ✓" : "Add to playlist"),
      h("button", { class: "btn btn-small", "data-act": "played" }, st?.played ? "Mark as not played" : "Mark as played"),
    );
  }

  private episodePage(id: string): Node {
    const e = this.player.episode(id);
    if (!e) return h("div", {}, this.backButton(), this.empty("That episode isn't here any more."));
    const n = this.notes.get(id);
    if (n === undefined) {
      this.notes.set(id, "");
      api.podcastNotes(id).then(
        (r) => {
          this.notes.set(id, r);
          if (this.isOpen) this.render();
        },
        (err: Error) => {
          this.notes.set(id, err.message);
          if (this.isOpen) this.render();
        },
      );
      if (this.notes.size > 50) this.notes.delete(this.notes.keys().next().value as string);
    }
    const podcastTitle = this.player.podcastTitleOf(e);
    const meta = [formatDay(e.published), formatLength(e.duration), e.season ? `Season ${e.season}` : "", e.episode ? `Episode ${e.episode}` : ""].filter(Boolean).join(" · ");
    const notes = typeof n === "object" ? showNotes(n.notes) : n ? h("p", { class: "bad" }, n) : h("p", { class: "pod-muted" }, "Loading the show notes…");
    return h(
      "div",
      { class: "pod-detail pod-episode" },
      h(
        "div",
        { class: "pod-detail-head" },
        this.backButton(),
        art(this.player.imageOf(e), 300, "pod-detail-art"),
        h(
          "div",
          { class: "pod-detail-text" },
          h("h3", {}, e.title),
          h("p", { class: "pod-detail-author" }, h("button", { class: "pod-link", "data-act": "podcast", "data-url": e.feed }, podcastTitle || "The podcast"), meta ? ` · ${meta}` : ""),
          this.episodeActions(e),
        ),
      ),
      h("div", { class: "pod-notes" }, notes, typeof n === "object" && n.link ? h("p", {}, h("a", { href: n.link, target: "_blank", rel: "noopener noreferrer" }, "Episode web page")) : null),
    );
  }
}

// --- glue ------------------------------------------------------------------------------------------------

export interface PodcastSlots {
  sidebar: HTMLElement;
  statusbar: HTMLElement;
  bottom: HTMLElement;
}

/** The add-on as main.ts sees it. */
export class PodcastAddon {
  readonly player = new PodcastPlayer();
  private readonly bar: PodcastBar;
  readonly view: PodcastView;
  private readonly slots: PodcastSlots;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private latestVersion: number | undefined;

  constructor(opts: { slots: PodcastSlots; host: HTMLElement; prefs: Appearance; setPrefs: (p: Partial<Appearance>) => void; onViewClosed: () => void; onViewOpened: () => void }) {
    this.slots = opts.slots;
    this.view = new PodcastView(this.player, opts.prefs, opts.setPrefs, opts.onViewClosed, opts.onViewOpened);
    this.bar = new PodcastBar(
      this.player,
      () => this.toggleView(),
      () => {
        const e = this.player.current;
        if (e) this.view.openEpisode(e.id);
      },
    );
    this.bar.onHidden = (hidden) => {
      const slot = this.bar.el.parentElement;
      if (slot) slot.hidden = hidden;
    };
    opts.host.append(this.view.el);
    this.applyPrefs(opts.prefs);
    const load = () => void this.view.refresh();
    if ("requestIdleCallback" in window) requestIdleCallback(load, { timeout: 2000 });
    else setTimeout(load, 300);
  }

  applyPrefs(p: Appearance): void {
    this.player.back = p.podcastBack;
    this.player.forward = p.podcastForward;
    this.player.continuous = p.podcastContinuous;
    const slot = this.slots[p.podcastBar];
    if (this.bar.el.parentElement !== slot) {
      for (const s of Object.values(this.slots)) s.hidden = true;
      slot.append(this.bar.el);
    }
    slot.hidden = this.player.hidden;
    this.bar.setVariant(p.podcastBar);
    this.view.setPrefsValue(p);
  }

  toggleView(): void {
    if (this.view.isOpen) this.view.close();
    else this.view.open();
  }

  /** podcasts-changed: fetched again unless it's this version. */
  libraryChanged(version?: number): void {
    this.latestVersion = version;
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.view.refresh(this.latestVersion);
    }, 300);
  }

  downloadProgress(id: string, got: number, size: number): void {
    this.view.downloadProgress(id, got, size);
  }

  progressFrom(id: string, st: EpisodeStateDto): void {
    this.player.progressFrom(id, st);
  }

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
