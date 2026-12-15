// The podcast player's server side (desktop only, like the music library): the
// podcasts you follow, their feeds read and kept up to date, where you got to in
// each episode, the playlist, downloads, and the online directory (Apple's
// podcast search and charts, which need no key) for finding new ones.
//
// Everything lives in <dataDir>/podcasts:
//   state.json            follows, positions, playlist, downloads (small; written atomically)
//   feeds/<id>.json       a followed feed's episodes, without show notes
//   feeds/<id>.notes.json its show notes, read only when an episode is opened
//   downloads/<id>/…      downloaded episodes
//   art/…                 pictures, cached
// Show notes stay on disk so a few dozen long-running feeds don't take hundreds of MB.
//
// Follows, positions, played marks and the playlist are also kept in the notes
// repo, so git sync carries them to the owner's other computers (setRepo;
// shared/podcastsync.ts says how). Downloads stay on each computer.

import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { DirectoryPodcastDto, EpisodeDto, EpisodeStateDto, PodcastDownloadDto, PodcastDto, PodcastFeedDto, PodcastLibraryDto } from "../shared/types.ts";
import { GENRES } from "../shared/podcasts.ts";
import { emptySynced, formatSynced, laterEpisode, mergeSynced, parseSynced, type SyncedPodcasts } from "../shared/podcastsync.ts";
import { buildOpml, decodeEntities, decodeXml, parseFeed, parseOpml, type Feed } from "./feeds.ts";

export { GENRES };

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;


/** Episodes of each followed podcast that GET /api/podcasts carries (the rest: GET /api/podcasts/feed). */
const RECENT_PER_PODCAST = 40;
const FEED_MAX = 50 * 1024 * 1024;
const ART_MAX = 8 * 1024 * 1024;
const DOWNLOAD_MAX = 4 * 1024 * 1024 * 1024;
const FEED_TIMEOUT = 30_000;
const PARALLEL_FEEDS = 4;
const PARALLEL_DOWNLOADS = 2;
const PREVIEW_TTL = 30 * 60_000;
const CHART_TTL = 6 * 3600_000;
const SUMMARY_LEN = 220;
const NOTES_MAX = 100_000;
/** New episodes downloaded at once for a podcast set to download them by itself. */
const AUTO_DOWNLOAD_MAX = 3;

const idOf = (key: string) => createHash("sha1").update(key).digest("base64url").slice(0, 12);

/** Show notes as plain text, shortened (for a line under an episode's title). */
export function plainText(html: string, max = SUMMARY_LEN): string {
  const text = decodeEntities(
    html
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<br\s*\/?>|<\/p>|<\/li>|<\/h\d>/gi, " ")
      .replace(/<[^>]*>/g, ""),
  )
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? text.slice(0, max - 1).replace(/\s+\S*$/, "") + "…" : text;
}

/**
 * A feed address from what someone typed or pasted: http(s) as is; feed:, pcast:,
 * itpc: and podcast: schemes made https. Null if it isn't one.
 */
export function normalizeFeedUrl(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  s = s.replace(/^(feed|pcast|itpc|podcast):\/\//i, "https://").replace(/^(feed|pcast):/i, "");
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (!u.hostname.includes(".") && u.hostname !== "localhost" && !/^\d+\.\d+\.\d+\.\d+$/.test(u.hostname)) return null;
    u.hash = "";
    return u.href;
  } catch {
    return null;
  }
}

/** An Apple Podcasts page ("…/podcast/name/id1200361736"): its directory id. */
export function appleId(url: string): number | null {
  const m = /^https?:\/\/(?:podcasts|itunes)\.apple\.com\/.*\bid(\d{5,})/i.exec(url);
  return m ? Number(m[1]) : null;
}

/** Ask Apple's image server for a smaller picture (it makes any size). Other addresses as they are. */
export function sizedArt(url: string, size: number): string {
  if (!size || !/^https:\/\/[\w.-]+\.mzstatic\.com\//i.test(url)) return url;
  return url.replace(/\/\d+x\d+[a-z]*\.(jpg|jpeg|png|webp)$/i, `/${size}x${size}bb.jpg`);
}

interface Sub {
  url: string;
  /** Where the feed is read from now, when it moved (a permanent redirect, <itunes:new-feed-url>). */
  fetchUrl?: string;
  title: string;
  author: string;
  image: string;
  added: number;
  autoDownload: boolean;
}

interface DownloadRecord {
  /** Inside downloads/. */
  file: string;
  size: number;
  at: number;
  /** A copy, so the episode stays playable after unfollowing. */
  episode: EpisodeDto;
}

interface StateFile {
  version: 1;
  subs: Sub[];
  /** Unfollowed podcasts: when (so a follow synced from elsewhere that's older doesn't come back). */
  unfollowed: Record<string, number>;
  /** Where episodes got to; `pos: 0, played: false` entries are kept as "reset" for syncing. */
  episodes: Record<string, EpisodeStateDto>;
  queue: string[];
  /** When the playlist last changed. */
  queueAt: number;
  downloads: Record<string, DownloadRecord>;
}

interface StoredEpisode extends EpisodeDto {
  link: string;
}

interface FeedCache {
  url: string;
  etag: string;
  lastModified: string;
  fetched: number;
  error: string | null;
  title: string;
  author: string;
  description: string;
  image: string;
  link: string;
  kind: string;
  episodes: StoredEpisode[];
}

interface Preview {
  cache: FeedCache;
  notes: Map<string, string>;
  at: number;
}

interface ActiveDownload {
  abort: AbortController;
  got: number;
  size: number;
  error: string | null;
  done: Promise<void>;
}

export class PodcastError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** How soon a change reaches the repo: follows, marks, the playlist. */
const REPO_SOON_MS = 3000;
/** Positions while playing: once playing stops for this long (a pause)… */
const REPO_PROGRESS_MS = 20_000;
/** …or at least this often while it goes on, so the notes history isn't one commit every few seconds. */
const REPO_PROGRESS_MAX_MS = 5 * 60_000;

/** The podcast files in the notes repo (NotesRuntime.podcastRepo). */
export interface PodcastRepo {
  /** This computer's file name. */
  name: string;
  /** Sync is on (else the file just sits in the notes folder). */
  synced?: boolean;
  /** Every computer's file. */
  readAll(): Promise<{ name: string; text: string }[]>;
  /** Write this computer's file (sync commits it). */
  write(text: string): Promise<void>;
}

export interface PodcastsOptions {
  dir: string;
  fetch?: FetchLike;
  /** Apple's directory ("https://itunes.apple.com"); tests point it at a stand-in. */
  directory?: string;
  userAgent?: string;
  onChange?: (version: number) => void;
  onDownload?: (id: string, got: number, size: number) => void;
  onProgress?: (id: string, state: EpisodeStateDto) => void;
  /** Feeds are read again this often (ms); 0 = only when asked. */
  refreshEvery?: number;
  /** The first refresh after start (ms). */
  firstRefresh?: number;
  /** How long changes wait before going to the notes repo (ms; tests make them short). */
  repoDelays?: { soon: number; progress: number; progressMax: number };
}

export class Podcasts {
  private readonly dir: string;
  private readonly fetchFn: FetchLike;
  private readonly directory: string;
  private readonly userAgent: string;
  private readonly opts: PodcastsOptions;
  private state: StateFile = { version: 1, subs: [], unfollowed: {}, episodes: {}, queue: [], queueAt: 0, downloads: {} };
  private repo: PodcastRepo | null = null;
  /** What this computer's file in the repo holds (null: not read yet). */
  private repoText: string | null = null;
  private repoTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the change waiting for the repo was first made. */
  private repoDirtySince = 0;
  /** When the waiting write is due. */
  private repoDue = 0;
  private repoBusy: Promise<void> = Promise.resolve();
  private readonly delays: { soon: number; progress: number; progressMax: number };
  private readonly feeds = new Map<string, FeedCache>();
  private readonly previews = new Map<string, Preview>();
  /** Every episode known (followed feeds and previews): id -> episode. */
  private byId = new Map<string, StoredEpisode>();
  private readonly active = new Map<string, ActiveDownload>();
  private readonly waiting: string[] = [];
  /** Pictures that may be fetched through GET /api/podcasts/art (never just any address). */
  private readonly knownArt = new Set<string>();
  private readonly charts = new Map<string, { at: number; list: DirectoryPodcastDto[] }>();
  private version = Date.now();
  private json: { version: number; body: string } | null = null;
  /** list() as JSON without its version and positions (null: to be made again); see listJson(). */
  private restJson: string | null = null;
  private refreshing: Promise<void> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private loaded: Promise<void>;
  private stopped = false;
  /** Aborted by stop(): feed, directory and art requests still waiting on a server. */
  private readonly stopping = new AbortController();
  /** Feed reads in progress (refreshes start in the background: follows, imports, the timer), so stop() can wait for them. */
  private readonly reading = new Set<Promise<void>>();

  constructor(opts: PodcastsOptions) {
    this.opts = opts;
    this.dir = opts.dir;
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.directory = (opts.directory ?? "https://itunes.apple.com").replace(/\/+$/, "");
    this.userAgent = opts.userAgent ?? "NotesApp (podcast player)";
    this.delays = opts.repoDelays ?? { soon: REPO_SOON_MS, progress: REPO_PROGRESS_MS, progressMax: REPO_PROGRESS_MAX_MS };
    this.loaded = this.load();
  }

  /** Read what was saved; then keep the feeds fresh. */
  async start(): Promise<void> {
    await this.loaded;
    const every = this.opts.refreshEvery ?? 3600_000;
    const tick = (delay: number) => {
      if (this.stopped) return;
      const t = setTimeout(() => {
        void this.refresh().finally(() => every && tick(every));
      }, delay);
      t.unref?.();
      this.timers = [t];
    };
    if (every || this.opts.firstRefresh !== undefined) tick(this.opts.firstRefresh ?? 20_000);
  }

  /** Stop timers and downloads; save. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
    for (const d of this.active.values()) d.abort.abort();
    this.stopping.abort();
    // A refresh still running would write its feed after the save (or into a folder that's gone).
    await Promise.allSettled([...this.active.values()].map((d) => d.done).concat([...this.reading]));
    await this.saveNow();
    await this.flushRepo();
  }

  /** Everything loaded from disk (tests). */
  ready(): Promise<void> {
    return this.loaded;
  }

  // --- loading and saving -------------------------------------------------------------------

  private file(...parts: string[]): string {
    return path.join(this.dir, ...parts);
  }

  private async load(): Promise<void> {
    try {
      const raw = JSON.parse(await fsp.readFile(this.file("state.json"), "utf8")) as Partial<StateFile>;
      this.state = {
        version: 1,
        subs: Array.isArray(raw.subs) ? raw.subs.filter((s) => s && typeof s.url === "string") : [],
        unfollowed: raw.unfollowed && typeof raw.unfollowed === "object" ? raw.unfollowed : {},
        episodes: raw.episodes && typeof raw.episodes === "object" ? raw.episodes : {},
        queue: Array.isArray(raw.queue) ? raw.queue.filter((x) => typeof x === "string") : [],
        queueAt: typeof raw.queueAt === "number" ? raw.queueAt : 0,
        downloads: raw.downloads && typeof raw.downloads === "object" ? raw.downloads : {},
      };
    } catch {
      /* nothing saved yet */
    }
    await Promise.all(
      this.state.subs.map(async (s) => {
        try {
          const c = JSON.parse(await fsp.readFile(this.file("feeds", `${idOf(s.url)}.json`), "utf8")) as FeedCache;
          if (c && Array.isArray(c.episodes)) this.feeds.set(s.url, c);
        } catch {
          /* read on the next refresh */
        }
      }),
    );
    // A download that was cut off (the app closed) is gone; one whose file is gone too.
    for (const [id, d] of Object.entries(this.state.downloads)) {
      if (!fs.existsSync(this.file("downloads", d.file))) delete this.state.downloads[id];
    }
    this.reindex();
  }

  private saveSoon(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => void this.saveNow(), 1500);
    this.saveTimer.unref?.();
  }

  private async saveNow(): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    await writeAtomic(this.file("state.json"), JSON.stringify(this.state));
  }

  private changed(): void {
    this.version = Math.max(Date.now(), this.version + 1);
    this.listChanged();
    this.saveSoon();
    this.repoSoon("soon");
    this.opts.onChange?.(this.version);
  }

  // --- kept in the notes repo -----------------------------------------------------------------

  /**
   * The notes repo to keep follows, positions and the playlist in (null: none, or
   * Settings is switching folders). What's there is read in at once; what's waiting
   * for the old one is written there first.
   */
  async setRepo(repo: PodcastRepo | null): Promise<void> {
    await this.flushRepo();
    this.repo = repo;
    this.repoText = null;
    this.listChanged();
    if (repo) await this.pullFromRepo();
  }

  /** Read every computer's file and take in what's newer (after a sync brought changes). */
  async pullFromRepo(): Promise<void> {
    const repo = this.repo;
    if (!repo) return;
    await this.loaded;
    const files = await repo.readAll().catch(() => null);
    if (!files || repo !== this.repo || this.stopped) return;
    this.repoText = files.find((f) => f.name === repo.name)?.text ?? "";
    const theirs = mergeSynced(...files.map((f) => parseSynced(f.text)));
    const newFollows = this.applySynced(theirs);
    // This computer's file then says everything it knows (others' changes too), unless it already does.
    if (formatSynced(this.synced()) !== this.repoText && this.hasAnything()) this.repoSoon("soon");
    if (newFollows.length) void eachLimited(newFollows, PARALLEL_FEEDS, (url) => this.refreshOne(url));
  }

  /** The state to share, from this computer's. */
  private synced(): SyncedPodcasts {
    const out = emptySynced();
    for (const s of this.state.subs) out.follows[s.url] = { added: s.added, title: s.title === s.url ? "" : s.title, image: s.image };
    for (const [url, at] of Object.entries(this.state.unfollowed)) if (!out.follows[url] || out.follows[url].added <= at) out.unfollows[url] = at;
    for (const [id, st] of Object.entries(this.state.episodes)) if (st.at) out.episodes[id] = st;
    out.queue = { ids: this.state.queue.slice(), at: this.state.queueAt };
    return mergeSynced(out);
  }

  /** Now, but always after `after`: a change here must win over the one it replaces even if another computer's clock is ahead. */
  private static after(after: number | undefined): number {
    return Math.max(Date.now(), (after ?? 0) + 1);
  }

  private hasAnything(): boolean {
    return this.state.subs.length > 0 || Object.keys(this.state.unfollowed).length > 0 || Object.keys(this.state.episodes).length > 0 || this.state.queueAt > 0;
  }

  /** Take in what the other computers changed later than this one. Returns podcasts newly followed. */
  private applySynced(m: SyncedPodcasts): string[] {
    let changed = false;
    const added: string[] = [];
    for (const [url, at] of Object.entries(m.unfollows)) {
      if ((this.state.unfollowed[url] ?? 0) < at) this.state.unfollowed[url] = at;
      const s = this.sub(url);
      if (s && s.added <= at) {
        this.dropSub(url);
        changed = true;
      }
    }
    for (const [url, f] of Object.entries(m.follows)) {
      const s = this.sub(url);
      if (s) {
        if (f.added > s.added) (s.added = f.added), (changed = true);
        if (!s.image && f.image) (s.image = f.image), (changed = true);
        continue;
      }
      if ((this.state.unfollowed[url] ?? 0) >= f.added) continue;
      this.state.subs.push({ url, title: f.title || url, author: "", image: f.image, added: f.added, autoDownload: false });
      added.push(url);
      changed = true;
    }
    for (const [id, st] of Object.entries(m.episodes)) {
      const mine = this.state.episodes[id];
      if (mine && laterEpisode(mine, st) === mine) continue;
      this.state.episodes[id] = { ...st };
      changed = true;
    }
    if (m.queue.at > this.state.queueAt) {
      this.state.queue = m.queue.ids.slice();
      this.state.queueAt = m.queue.at;
      changed = true;
    }
    if (changed) {
      this.reindex();
      this.version = Math.max(Date.now(), this.version + 1);
      this.listChanged();
      this.saveSoon();
      this.opts.onChange?.(this.version);
    }
    return added;
  }

  /** Write this computer's file before long (a burst of changes is one write; see REPO_*). */
  private repoSoon(kind: "soon" | "progress"): void {
    if (!this.repo || this.stopped) return;
    const { soon, progress, progressMax } = this.delays;
    const now = Date.now();
    if (!this.repoDirtySince) this.repoDirtySince = now;
    let due = kind === "soon" ? Math.min(now + soon, this.repoDirtySince + soon) : Math.min(now + progress, this.repoDirtySince + progressMax);
    // A follow or a mark isn't held back by positions that came after it.
    if (this.repoTimer && kind === "progress" && this.repoDue - now <= soon) due = Math.min(due, this.repoDue);
    this.repoDue = due;
    if (this.repoTimer) clearTimeout(this.repoTimer);
    this.repoTimer = setTimeout(() => void this.flushRepo(), Math.max(0, due - now));
    this.repoTimer.unref?.();
  }

  /** Write this computer's file now if it would change. */
  flushRepo(): Promise<void> {
    if (this.repoTimer) clearTimeout(this.repoTimer);
    this.repoTimer = null;
    this.repoDirtySince = 0;
    this.repoBusy = this.repoBusy.then(async () => {
      const repo = this.repo;
      if (!repo || this.repoText === null) return; // not read yet: reading it comes first
      if (!this.hasAnything() && !this.repoText) return; // never used: no file at all
      const text = formatSynced(this.synced());
      if (text === this.repoText) return;
      await repo.write(text).then(
        () => (this.repoText = text),
        () => undefined, // tried again with the next change
      );
    });
    return this.repoBusy;
  }

  private reindex(): void {
    const byId = new Map<string, StoredEpisode>();
    for (const p of this.previews.values()) for (const e of p.cache.episodes) byId.set(e.id, e);
    for (const c of this.feeds.values()) for (const e of c.episodes) byId.set(e.id, e);
    this.byId = byId;
    for (const s of this.state.subs) if (s.image) this.knownArt.add(s.image);
    for (const c of this.feeds.values()) {
      if (c.image) this.knownArt.add(c.image);
      for (const e of c.episodes) if (e.image) this.knownArt.add(e.image);
    }
    for (const d of Object.values(this.state.downloads)) if (d.episode.image) this.knownArt.add(d.episode.image);
  }

  // --- what the page sees -------------------------------------------------------------------

  private sub(url: string): Sub | undefined {
    return this.state.subs.find((s) => s.url === url);
  }

  private podcastDto(url: string, c: FeedCache | undefined, sub: Sub | undefined): PodcastDto {
    const eps = c?.episodes ?? [];
    return {
      url,
      title: sub?.title || c?.title || url,
      author: c?.author || sub?.author || "",
      image: sub?.image || c?.image || "",
      description: plainText(c?.description ?? "", 600),
      link: c?.link ?? "",
      kind: c?.kind ?? "",
      autoDownload: sub?.autoDownload ?? false,
      added: sub?.added ?? 0,
      refreshed: c?.fetched ?? 0,
      error: c?.error ?? null,
      episodes: eps.length,
      latest: eps.reduce((m, e) => Math.max(m, e.published), 0),
    };
  }

  private static dto(e: StoredEpisode | EpisodeDto): EpisodeDto {
    return { id: e.id, feed: e.feed, title: e.title, published: e.published, duration: e.duration, url: e.url, type: e.type, size: e.size, image: e.image, summary: e.summary, season: e.season, episode: e.episode };
  }

  list(): PodcastLibraryDto {
    const episodes = new Map<string, EpisodeDto>();
    for (const s of this.state.subs) {
      const c = this.feeds.get(s.url);
      if (!c) continue;
      const recent = c.episodes.slice().sort((a, b) => b.published - a.published).slice(0, RECENT_PER_PODCAST);
      for (const e of recent) episodes.set(e.id, Podcasts.dto(e));
    }
    const extra = new Set([...this.state.queue, ...Object.keys(this.state.downloads), ...this.active.keys(), ...this.waiting, ...this.failed.keys()]);
    for (const [id, st] of Object.entries(this.state.episodes)) if (st.pos > 0 && !st.played) extra.add(id);
    for (const id of extra) {
      if (episodes.has(id)) continue;
      const e = this.byId.get(id) ?? this.state.downloads[id]?.episode;
      if (e) episodes.set(id, Podcasts.dto(e));
    }
    const downloads: Record<string, PodcastDownloadDto> = {};
    for (const [id, d] of Object.entries(this.state.downloads)) downloads[id] = { done: true, got: d.size, size: d.size, error: null };
    for (const [id, d] of this.active) downloads[id] = { done: false, got: d.got, size: d.size, error: d.error };
    for (const id of this.waiting) downloads[id] ??= { done: false, got: 0, size: 0, error: null };
    for (const [id, error] of this.failed) downloads[id] ??= { done: false, got: 0, size: 0, error };
    return {
      version: this.version,
      refreshing: this.refreshing !== null,
      podcasts: this.state.subs.map((s) => this.podcastDto(s.url, this.feeds.get(s.url), s)),
      episodes: [...episodes.values()],
      state: this.positions(),
      downloads,
      queue: this.state.queue.filter((id) => episodes.has(id)),
      synced: this.repo?.synced === true,
    };
  }

  /** By episode id: where each started or played episode got to. */
  private positions(): Record<string, EpisodeStateDto> {
    const state: Record<string, EpisodeStateDto> = {};
    for (const [id, st] of Object.entries(this.state.episodes)) if (st.pos > 0 || st.played) state[id] = st;
    return state;
  }

  /**
   * list() as JSON, made once per version. The positions are kept apart from the rest (as the
   * audiobook library does): a position is saved every few seconds while playing, and the
   * podcasts and episodes, by far the most of it, are only written out again when they change.
   */
  listJson(): { version: number; body: string } {
    if (this.json?.version !== this.version) {
      if (this.restJson === null) {
        const { version: _version, state: _state, ...rest } = this.list();
        this.restJson = JSON.stringify(rest);
      }
      this.json = { version: this.version, body: `{"version":${this.version},"state":${JSON.stringify(this.positions())},${this.restJson.slice(1)}` };
    }
    return this.json;
  }

  /** The list is different (not just a position in it): its JSON is made again when next asked for. */
  private listChanged(): void {
    this.json = null;
    this.restJson = null;
  }

  /** One podcast with every episode: one you follow, or any feed (read now, kept a while for following it). */
  async feed(rawUrl: string): Promise<PodcastFeedDto> {
    await this.loaded;
    const url = await this.resolve(rawUrl);
    const sub = this.sub(url);
    let c = this.feeds.get(url);
    if (!sub || !c) c = (await this.preview(url)).cache;
    return { podcast: this.podcastDto(url, c, sub), subscribed: !!sub, episodes: c.episodes.map((e) => Podcasts.dto(e)) };
  }

  /** An episode's show notes (HTML or text, as the feed has them) and web page. */
  async notes(id: string): Promise<{ id: string; notes: string; link: string }> {
    await this.loaded;
    const e = this.byId.get(id) ?? this.state.downloads[id]?.episode;
    if (!e) throw new PodcastError(404, "No such episode.");
    const link = (e as StoredEpisode).link ?? "";
    const pre = this.previews.get(e.feed);
    if (pre?.notes.has(id)) return { id, notes: pre.notes.get(id) ?? "", link };
    try {
      const all = JSON.parse(await fsp.readFile(this.file("feeds", `${idOf(e.feed)}.notes.json`), "utf8")) as Record<string, string>;
      return { id, notes: all[id] ?? e.summary, link };
    } catch {
      return { id, notes: e.summary, link };
    }
  }

  // --- following -----------------------------------------------------------------------------

  /** An Apple Podcasts page becomes its feed; anything else must look like a feed address. */
  private async resolve(raw: string): Promise<string> {
    const url = normalizeFeedUrl(raw);
    if (!url) throw new PodcastError(400, "That isn't a podcast feed address.");
    if (this.sub(url)) return url;
    const apple = appleId(url);
    if (apple) {
      const [found] = await this.lookup([apple]);
      if (!found) throw new PodcastError(404, "Apple Podcasts doesn't list a feed for that podcast.");
      return found.feedUrl;
    }
    return url;
  }

  private async preview(url: string): Promise<Preview> {
    const have = this.previews.get(url);
    if (have && Date.now() - have.at < PREVIEW_TTL) return have;
    const read = await this.read(url, null);
    if (!read.feed) throw new PodcastError(502, read.error ?? "Couldn't read that podcast.");
    const p: Preview = { cache: read.cache!, notes: read.notes!, at: Date.now() };
    this.previews.set(url, p);
    // A handful at most.
    if (this.previews.size > 20) {
      const oldest = [...this.previews.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      this.previews.delete(oldest[0]);
    }
    for (const e of p.cache.episodes) this.byId.set(e.id, e);
    if (p.cache.image) this.knownArt.add(p.cache.image);
    for (const e of p.cache.episodes) if (e.image) this.knownArt.add(e.image);
    return p;
  }

  /** Follow a podcast. `image`: a picture the directory gave for it (smaller than most feeds' own). */
  async subscribe(rawUrl: string, image?: string): Promise<PodcastFeedDto> {
    await this.loaded;
    const url = await this.resolve(rawUrl);
    if (!this.sub(url)) {
      const p = await this.preview(url);
      const pic = image && this.knownArt.has(image) ? image : "";
      this.state.subs.push({ url, title: p.cache.title || url, author: p.cache.author, image: pic, added: Podcasts.after(this.state.unfollowed[url]), autoDownload: false });
      await this.keep(url, p.cache, p.notes);
      this.previews.delete(url);
      this.reindex();
      this.changed();
    }
    return this.feed(url);
  }

  async unsubscribe(url: string): Promise<void> {
    await this.loaded;
    if (!this.sub(url)) return;
    this.state.unfollowed[url] = Podcasts.after(this.sub(url)!.added);
    this.dropSub(url);
    this.changed();
  }

  /** Forget a podcast here (its downloads stay, in Downloads). */
  private dropSub(url: string): void {
    this.state.subs = this.state.subs.filter((s) => s.url !== url);
    this.feeds.delete(url);
    // Downloads stay (they're in Downloads until deleted); the playlist keeps what's downloaded.
    const ids = new Set<string>();
    for (const [id, e] of this.byId) if (e.feed === url) ids.add(id);
    const queue = this.state.queue.filter((id) => !ids.has(id) || this.state.downloads[id]);
    if (queue.length !== this.state.queue.length) (this.state.queue = queue), (this.state.queueAt = Podcasts.after(this.state.queueAt));
    for (const id of ids) if (this.active.has(id) || this.waiting.includes(id)) this.cancelDownload(id);
    void fsp.rm(this.file("feeds", `${idOf(url)}.json`), { force: true });
    void fsp.rm(this.file("feeds", `${idOf(url)}.notes.json`), { force: true });
    this.reindex();
  }

  async setAutoDownload(url: string, on: boolean): Promise<void> {
    await this.loaded;
    const s = this.sub(url);
    if (!s) throw new PodcastError(404, "You don't follow that podcast.");
    s.autoDownload = on;
    this.changed();
  }

  /** Follow every feed in an OPML file (from another podcast app); they're read in the background. */
  async importOpml(xml: string): Promise<{ added: number; already: number }> {
    await this.loaded;
    const feeds = parseOpml(xml);
    if (!feeds.length) throw new PodcastError(400, "No podcasts found in that file (an OPML export from a podcast app is what's needed).");
    let added = 0;
    for (const f of feeds) {
      if (this.sub(f.url)) continue;
      this.state.subs.push({ url: f.url, title: f.title, author: "", image: "", added: Podcasts.after(this.state.unfollowed[f.url]), autoDownload: false });
      added++;
    }
    if (added) {
      this.changed();
      void this.refresh();
    }
    return { added, already: feeds.length - added };
  }

  exportOpml(): string {
    return buildOpml(this.state.subs.map((s) => ({ url: s.url, title: s.title || this.feeds.get(s.url)?.title || s.url })), "Podcasts from Notes");
  }

  // --- reading feeds -------------------------------------------------------------------------

  /** Read every followed feed (or one) again. */
  refresh(url?: string): Promise<void> {
    if (url) return this.loaded.then(() => this.refreshOne(url));
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      await this.loaded;
      this.changed(); // shows "refreshing"
      const subs = this.state.subs.slice();
      await eachLimited(subs, PARALLEL_FEEDS, (s) => this.refreshOne(s.url, false));
    })().finally(() => {
      this.refreshing = null;
      this.changed();
    });
    return this.refreshing;
  }

  private refreshOne(url: string, announce = true): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const p = this.readFeed(url, announce).finally(() => this.reading.delete(p));
    this.reading.add(p);
    return p;
  }

  private async readFeed(url: string, announce: boolean): Promise<void> {
    const s = this.sub(url);
    if (!s) return;
    const old = this.feeds.get(url) ?? null;
    const read = await this.read(url, old, s.fetchUrl);
    if (this.stopped) return; // stopped while it was being read: nothing more is written
    if (read.movedTo && read.movedTo !== (s.fetchUrl ?? url)) s.fetchUrl = read.movedTo;
    if (!this.sub(url)) return; // unfollowed while it was being read
    if (read.cache) {
      const before = new Set(old?.episodes.map((e) => e.id) ?? []);
      await this.keep(url, read.cache, read.notes);
      if (!s.title || s.title === url) s.title = read.cache.title || s.title;
      if (s.autoDownload && old) {
        const fresh = read.cache.episodes
          .filter((e) => !before.has(e.id) && e.url && e.published >= s.added - 86_400_000)
          .sort((a, b) => b.published - a.published)
          .slice(0, AUTO_DOWNLOAD_MAX);
        for (const e of fresh) void this.download(e.id).catch(() => undefined);
      }
    } else if (old) {
      const error = read.notModified ? null : read.error;
      // Nothing new (304), or the same failure as last time: the file on disk already says so. Writing it
      // anyway rewrote every feed (megabytes, for a long-running podcast) each hour. When it was last
      // checked is kept in memory for the page; after a restart the first refresh sets it again.
      const write = error !== old.error;
      old.error = error;
      if (read.notModified) old.fetched = Date.now();
      if (write) await writeAtomic(this.file("feeds", `${idOf(url)}.json`), JSON.stringify(old));
    } else {
      // Never read: keep the error to show.
      this.feeds.set(url, { url, etag: "", lastModified: "", fetched: 0, error: read.error, title: s.title, author: "", description: "", image: "", link: "", kind: "", episodes: [] });
    }
    this.reindex();
    if (announce) this.changed();
  }

  private async keep(url: string, cache: FeedCache, notes: Map<string, string> | null): Promise<void> {
    this.feeds.set(url, cache);
    await writeAtomic(this.file("feeds", `${idOf(url)}.json`), JSON.stringify(cache));
    if (notes) await writeAtomic(this.file("feeds", `${idOf(url)}.notes.json`), JSON.stringify(Object.fromEntries(notes)));
  }

  /** Fetch and read a feed; with `old`, only if it changed (ETag / Last-Modified). */
  private async read(
    url: string,
    old: FeedCache | null,
    from?: string,
  ): Promise<{ feed: Feed | null; cache: FeedCache | null; notes: Map<string, string> | null; error: string | null; notModified: boolean; movedTo: string | null }> {
    const none = { feed: null, cache: null, notes: null, notModified: false, movedTo: null };
    const headers: Record<string, string> = { Accept: "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.5" };
    if (old?.etag) headers["If-None-Match"] = old.etag;
    if (old?.lastModified) headers["If-Modified-Since"] = old.lastModified;
    let res: { status: number; body: Uint8Array; headers: Headers; url: string; redirected: boolean };
    try {
      res = await this.get(from ?? url, { headers, max: FEED_MAX, timeout: FEED_TIMEOUT });
    } catch (err) {
      return { ...none, error: (err as Error).message };
    }
    if (res.status === 304) return { ...none, error: null, notModified: true };
    if (res.status >= 400) return { ...none, error: res.status === 404 || res.status === 410 ? "The podcast's feed isn't there any more." : `The feed's server answered ${res.status}.` };
    const feed = parseFeed(decodeXml(res.body, res.headers.get("content-type") ?? ""), res.url || url);
    if (!feed) return { ...none, error: "That address isn't a podcast feed." };
    const notes = new Map<string, string>();
    const seen = new Set<string>();
    const episodes: StoredEpisode[] = [];
    for (const e of feed.episodes) {
      if (!e.url) continue; // a text-only post
      const id = idOf(`${url}\n${e.guid || e.url || e.title + e.published}`);
      if (seen.has(id)) continue;
      seen.add(id);
      notes.set(id, e.notes.slice(0, NOTES_MAX));
      episodes.push({
        id,
        feed: url,
        title: e.title || "Untitled episode",
        published: e.published,
        duration: e.duration,
        url: e.url,
        type: e.type,
        size: e.size,
        image: e.image && e.image !== feed.image ? e.image : "",
        summary: plainText(e.notes),
        season: e.season,
        episode: e.episode,
        link: e.link,
      });
    }
    episodes.sort((a, b) => b.published - a.published);
    const cache: FeedCache = {
      url,
      etag: res.headers.get("etag") ?? "",
      lastModified: res.headers.get("last-modified") ?? "",
      fetched: Date.now(),
      error: null,
      title: feed.title,
      author: feed.author,
      description: feed.description,
      image: feed.image,
      link: feed.link,
      kind: feed.kind,
      episodes,
    };
    // Moved for good (<itunes:new-feed-url>): read it from there next time (its episodes keep their ids).
    const movedTo = feed.newUrl && feed.newUrl !== url ? feed.newUrl : null;
    return { feed, cache, notes, error: null, notModified: false, movedTo };
  }

  /** GET with a size limit and a timeout; the body read whole. */
  private async get(url: string, o: { headers?: Record<string, string>; max: number; timeout: number }): Promise<{ status: number; body: Uint8Array; headers: Headers; url: string; redirected: boolean }> {
    let res: Response;
    try {
      res = await this.fetchFn(url, { headers: { "User-Agent": this.userAgent, ...o.headers }, redirect: "follow", signal: AbortSignal.any([AbortSignal.timeout(o.timeout), this.stopping.signal]) });
    } catch (err) {
      const e = err as Error & { cause?: { code?: string } };
      const code = e.cause?.code ?? "";
      if (e.name === "TimeoutError") throw new Error("The podcast's server took too long to answer.");
      if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|ECONNRESET/.test(code)) throw new Error("Couldn't reach the podcast's server (offline?).");
      throw new Error(`Couldn't reach the podcast's server: ${e.message}`);
    }
    if (res.status === 304 || !res.body) return { status: res.status, body: new Uint8Array(), headers: res.headers, url: res.url, redirected: res.redirected };
    const len = Number(res.headers.get("content-length") ?? 0);
    if (len > o.max) {
      await res.body.cancel().catch(() => undefined);
      throw new Error("That's too big to be a podcast feed.");
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > o.max) throw new Error("That's too big to be a podcast feed.");
      chunks.push(chunk);
    }
    return { status: res.status, body: Buffer.concat(chunks), headers: res.headers, url: res.url, redirected: res.redirected };
  }

  // --- where you got to, the playlist -----------------------------------------------------------

  /** Where an episode got to (pos in seconds; played = finished or marked). */
  setProgress(id: string, p: { pos?: number; dur?: number | null; played?: boolean }): EpisodeStateDto {
    const old = this.state.episodes[id] ?? { pos: 0, dur: null, played: false, at: 0 };
    const st: EpisodeStateDto = {
      pos: typeof p.pos === "number" && Number.isFinite(p.pos) && p.pos >= 0 ? Math.round(p.pos * 10) / 10 : old.pos,
      dur: typeof p.dur === "number" && Number.isFinite(p.dur) && p.dur > 0 ? Math.round(p.dur) : old.dur,
      played: typeof p.played === "boolean" ? p.played : old.played,
      at: Podcasts.after(this.state.episodes[id]?.at),
    };
    if (st.played && p.pos === undefined) st.pos = 0;
    this.state.episodes[id] = st; // pos 0 and not played: kept, as "reset", for the other computers
    // Positions change every few seconds while playing: saved, and other windows told, but the list isn't rebuilt.
    // Its JSON keeps everything but the positions, unless this one put the episode among the started
    // ones or took it out (list() shows every part-played episode, whatever its age).
    const started = (s: EpisodeStateDto) => s.pos > 0 && !s.played;
    if (started(old) !== started(st)) this.listChanged();
    else this.json = null;
    this.version++;
    this.saveSoon();
    this.repoSoon(p.played !== undefined ? "soon" : "progress");
    this.opts.onProgress?.(id, st);
    return st;
  }

  /** Mark several at once (a whole podcast as played). */
  markPlayed(ids: string[], played: boolean): void {
    for (const id of ids) {
      const dur = this.state.episodes[id]?.dur ?? this.byId.get(id)?.duration ?? null;
      this.state.episodes[id] = { pos: 0, dur, played, at: Podcasts.after(this.state.episodes[id]?.at) };
    }
    this.changed();
  }

  setQueue(ids: string[]): string[] {
    const seen = new Set<string>();
    this.state.queue = ids.filter((id) => typeof id === "string" && !seen.has(id) && (this.byId.has(id) || this.state.downloads[id]) && seen.add(id));
    this.state.queueAt = Podcasts.after(this.state.queueAt);
    this.changed();
    return this.state.queue;
  }

  // --- downloads -------------------------------------------------------------------------------

  /** Download an episode (in the background; podcast-download events say how far). */
  async download(id: string): Promise<void> {
    await this.loaded;
    if (this.state.downloads[id] || this.active.has(id) || this.waiting.includes(id)) return;
    const e = this.byId.get(id);
    if (!e) throw new PodcastError(404, "No such episode.");
    this.waiting.push(id);
    this.changed();
    this.pump();
  }

  private pump(): void {
    while (this.active.size < PARALLEL_DOWNLOADS && this.waiting.length && !this.stopped) {
      const id = this.waiting.shift()!;
      const e = this.byId.get(id);
      if (!e) continue;
      const abort = new AbortController();
      const d: ActiveDownload = { abort, got: 0, size: e.size, error: null, done: Promise.resolve() };
      this.active.set(id, d);
      d.done = this.fetchEpisode(e, d).then(
        () => {
          this.active.delete(id);
          this.changed();
          this.pump();
        },
        (err: Error) => {
          this.active.delete(id);
          if (!abort.signal.aborted) this.failed.set(id, err.message);
          this.changed();
          this.pump();
        },
      );
    }
  }
  /** Downloads that failed, and why (until tried again). */
  readonly failed = new Map<string, string>();

  private async fetchEpisode(e: StoredEpisode, d: ActiveDownload): Promise<void> {
    this.failed.delete(e.id);
    const res = await this.fetchFn(e.url, { headers: { "User-Agent": this.userAgent }, redirect: "follow", signal: d.abort.signal });
    if (!res.ok || !res.body) throw new Error(`The podcast's server answered ${res.status}.`);
    const len = Number(res.headers.get("content-length") ?? 0);
    if (len > DOWNLOAD_MAX) throw new Error("That episode is too big to download.");
    if (len) d.size = len;
    const ext = extensionFor(e.url, res.headers.get("content-type") ?? e.type);
    const rel = `${idOf(e.feed)}/${e.id}${ext}`;
    const dest = this.file("downloads", rel);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const part = dest + ".part";
    let last = 0;
    const counter = async function* (this: Podcasts, src: AsyncIterable<Uint8Array>) {
      for await (const chunk of src) {
        d.got += chunk.length;
        if (d.got > DOWNLOAD_MAX) throw new Error("That episode is too big to download.");
        const now = Date.now();
        if (now - last > 1000) {
          last = now;
          this.opts.onDownload?.(e.id, d.got, d.size);
        }
        yield chunk;
      }
    }.bind(this);
    try {
      await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream<Uint8Array>), counter, fs.createWriteStream(part));
      await fsp.rename(part, dest);
    } catch (err) {
      await fsp.rm(part, { force: true });
      throw err;
    }
    this.state.downloads[e.id] = { file: rel, size: d.got, at: Date.now(), episode: Podcasts.dto(e) };
    this.opts.onDownload?.(e.id, d.got, d.got);
  }

  private cancelDownload(id: string): void {
    const i = this.waiting.indexOf(id);
    if (i >= 0) this.waiting.splice(i, 1);
    this.active.get(id)?.abort.abort();
  }

  /** Delete a download (or stop one that's under way). */
  async deleteDownload(id: string): Promise<void> {
    await this.loaded;
    this.cancelDownload(id);
    await this.active.get(id)?.done;
    const d = this.state.downloads[id];
    if (d) {
      delete this.state.downloads[id];
      await fsp.rm(this.file("downloads", d.file), { force: true });
    }
    this.failed.delete(id);
    this.changed();
  }

  /** A downloaded episode's file and type, or null. */
  downloaded(id: string): { file: string; type: string } | null {
    const d = this.state.downloads[id];
    if (!d) return null;
    return { file: this.file("downloads", d.file), type: typeFor(d.file, d.episode.type) };
  }

  /** Until finished: a promise for each download under way (tests). */
  async downloadsIdle(): Promise<void> {
    while (this.active.size || this.waiting.length) await Promise.allSettled([...this.active.values()].map((d) => d.done));
  }

  // --- the directory (Apple's podcast search and charts) ----------------------------------------

  private async directoryJson(pathAndQuery: string): Promise<unknown> {
    const res = await this.get(`${this.directory}${pathAndQuery}`, { max: 10 * 1024 * 1024, timeout: 15_000 });
    if (res.status >= 400) throw new PodcastError(502, `The podcast directory answered ${res.status}.`);
    try {
      return JSON.parse(new TextDecoder().decode(res.body));
    } catch {
      throw new PodcastError(502, "The podcast directory sent something unreadable.");
    }
  }

  private fromDirectory(r: Record<string, unknown>): DirectoryPodcastDto | null {
    const feedUrl = typeof r.feedUrl === "string" ? normalizeFeedUrl(r.feedUrl) : null;
    if (!feedUrl) return null;
    const image = String(r.artworkUrl600 ?? r.artworkUrl100 ?? "");
    if (image) this.knownArt.add(image);
    return {
      id: Number(r.collectionId ?? r.trackId ?? 0),
      title: String(r.collectionName ?? r.trackName ?? ""),
      author: String(r.artistName ?? ""),
      image,
      feedUrl,
      genre: String(r.primaryGenreName ?? ""),
      episodes: Number(r.trackCount ?? 0),
    };
  }

  async search(term: string, country = "us"): Promise<DirectoryPodcastDto[]> {
    const q = term.trim();
    if (!q) return [];
    const cc = countryCode(country);
    const j = (await this.directoryJson(`/search?media=podcast&entity=podcast&limit=50&country=${cc}&term=${encodeURIComponent(q)}`)) as { results?: Record<string, unknown>[] };
    return (j.results ?? []).map((r) => this.fromDirectory(r)).filter((x): x is DirectoryPodcastDto => x !== null);
  }

  private async lookup(ids: number[], country = "us"): Promise<DirectoryPodcastDto[]> {
    if (!ids.length) return [];
    const j = (await this.directoryJson(`/lookup?entity=podcast&country=${countryCode(country)}&id=${ids.join(",")}`)) as { results?: Record<string, unknown>[] };
    const found = new Map<number, DirectoryPodcastDto>();
    for (const r of j.results ?? []) {
      const p = this.fromDirectory(r);
      if (p) found.set(p.id, p);
    }
    return ids.map((id) => found.get(id)).filter((x): x is DirectoryPodcastDto => !!x);
  }

  /** The top podcasts in a country, all or one genre (Apple's charts). */
  async top(genre: number | null, country = "us"): Promise<DirectoryPodcastDto[]> {
    const cc = countryCode(country);
    const key = `${cc}:${genre ?? ""}`;
    const have = this.charts.get(key);
    if (have && Date.now() - have.at < CHART_TTL) {
      for (const p of have.list) if (p.image) this.knownArt.add(p.image);
      return have.list;
    }
    const j = (await this.directoryJson(`/${cc}/rss/toppodcasts/limit=50${genre ? `/genre=${genre}` : ""}/json`)) as {
      feed?: { entry?: { id?: { attributes?: Record<string, string> } }[] | { id?: { attributes?: Record<string, string> } } };
    };
    const entries = j.feed?.entry ? (Array.isArray(j.feed.entry) ? j.feed.entry : [j.feed.entry]) : [];
    const ids = entries.map((e) => Number(e.id?.attributes?.["im:id"] ?? 0)).filter((n) => n > 0);
    const list = await this.lookup(ids, cc);
    this.charts.set(key, { at: Date.now(), list });
    return list;
  }

  // --- pictures ----------------------------------------------------------------------------------

  /** A podcast's or episode's picture, through a cache; only pictures this server has handed out. */
  async art(url: string, size = 0): Promise<{ mime: string; data: Buffer }> {
    if (!this.knownArt.has(url)) throw new PodcastError(404, "Unknown picture.");
    const want = sizedArt(url, size);
    const key = createHash("sha1").update(want).digest("hex");
    const file = this.file("art", key.slice(0, 2), key);
    try {
      const [data, mime] = await Promise.all([fsp.readFile(file), fsp.readFile(file + ".type", "utf8")]);
      return { mime, data };
    } catch {
      /* not cached yet */
    }
    const res = await this.get(want, { max: ART_MAX, timeout: 20_000 }).catch((err: Error) => {
      throw new PodcastError(502, err.message);
    });
    const mime = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (res.status >= 400 || !/^image\/(jpeg|png|webp|gif|avif)$/.test(mime)) throw new PodcastError(404, "No picture there.");
    const data = Buffer.from(res.body);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, data);
    await fsp.writeFile(file + ".type", mime);
    return { mime, data };
  }
}

/** Two letters for the directory's country ("nz"), else "us". */
export function countryCode(raw: string): string {
  const s = (raw || "").trim().toLowerCase();
  return /^[a-z]{2}$/.test(s) ? s : "us";
}

const TYPES: Record<string, string> = { ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".mp4": "video/mp4", ".m4v": "video/mp4", ".aac": "audio/aac", ".ogg": "audio/ogg", ".oga": "audio/ogg", ".opus": "audio/ogg", ".wav": "audio/wav", ".webm": "audio/webm", ".flac": "audio/flac" };

function extensionFor(url: string, type: string): string {
  try {
    const ext = path.extname(new URL(url).pathname).toLowerCase();
    if (TYPES[ext]) return ext;
  } catch {
    /* use the type */
  }
  const t = type.split(";")[0].trim().toLowerCase();
  return Object.entries(TYPES).find(([, v]) => v === t)?.[0] ?? ".mp3";
}

function typeFor(file: string, type: string): string {
  return TYPES[path.extname(file).toLowerCase()] ?? (type || "audio/mpeg");
}

async function writeAtomic(file: string, text: string): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await fsp.writeFile(tmp, text);
  await fsp.rename(tmp, file);
}

async function eachLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
