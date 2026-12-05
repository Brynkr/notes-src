// The podcast player's state kept in the notes repo, so git sync carries it to
// every computer (owner's choice, 5 Dec 2026, instead of a Google account).
//
// Each computer writes only its own file, `.podcasts/<machine name>.json` in the
// notes folder, and reads everyone's: no two computers edit one file, so git
// never has to merge them. A file holds everything that computer knows (its own
// changes and what it read from the others), so any one file is nearly whole.
// If two computers do share a name, sync merges the file with `mergeSynced`
// (server/sync.ts), as it does the sidebar order file.
//
// Merging is "latest change wins", item by item: each follow and unfollow, each
// episode's position or played mark, and the playlist as a whole carry the time
// they changed. Downloads and "download new episodes" stay on each computer.
//
// The file is one line of JSON, so two versions of it never merge line by line
// into something that isn't JSON: git calls it a conflict and sync merges it here.

import type { EpisodeStateDto } from "./types.ts";

export const PODCAST_SYNC_DIR = ".podcasts";

export interface SyncedFollow {
  /** When it was followed (ms). */
  added: number;
  title: string;
  image: string;
}

export interface SyncedPodcasts {
  /** Followed podcasts by feed address. */
  follows: Record<string, SyncedFollow>;
  /** Unfollowed podcasts by feed address: when. Kept, so an older follow elsewhere doesn't bring one back. */
  unfollows: Record<string, number>;
  /** Where each episode got to. `pos: 0, played: false` is kept too: it says "reset" (marked unplayed). */
  episodes: Record<string, EpisodeStateDto>;
  /** The playlist, in order, and when it last changed. */
  queue: { ids: string[]; at: number };
}

export function emptySynced(): SyncedPodcasts {
  return { follows: {}, unfollows: {}, episodes: {}, queue: { ids: [], at: 0 } };
}

const num = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : 0);
const str = (x: unknown): string => (typeof x === "string" ? x.slice(0, 2000) : "");
const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const okUrl = (u: string) => /^https?:\/\//i.test(u) && u.length <= 2000;
const okId = (id: string) => /^[\w-]{1,64}$/.test(id);

/** Any text: what can be read of it (nothing, for a broken file). */
export function parseSynced(text: string | null | undefined): SyncedPodcasts {
  const out = emptySynced();
  let raw: unknown;
  try {
    raw = JSON.parse(text ?? "");
  } catch {
    return out;
  }
  if (!isObj(raw)) return out;
  if (isObj(raw.follow)) {
    for (const [url, f] of Object.entries(raw.follow)) {
      if (!okUrl(url) || !isObj(f) || !num(f.added)) continue;
      out.follows[url] = { added: num(f.added), title: str(f.title), image: okUrl(str(f.image)) ? str(f.image) : "" };
    }
  }
  if (isObj(raw.unfollow)) for (const [url, at] of Object.entries(raw.unfollow)) if (okUrl(url) && num(at)) out.unfollows[url] = num(at);
  if (isObj(raw.ep)) {
    for (const [id, e] of Object.entries(raw.ep)) {
      // [pos, dur, played (1/0), at]
      if (!okId(id) || !Array.isArray(e) || !num(e[3])) continue;
      out.episodes[id] = { pos: num(e[0]), dur: num(e[1]) || null, played: e[2] === 1, at: num(e[3]) };
    }
  }
  if (Array.isArray(raw.queue) && num(raw.queue[0]) && Array.isArray(raw.queue[1])) {
    out.queue = { at: num(raw.queue[0]), ids: [...new Set(raw.queue[1].filter((x): x is string => typeof x === "string" && okId(x)))] };
  }
  return out;
}

/** One line of JSON, keys in a fixed order (the same state always gives the same text). */
export function formatSynced(s: SyncedPodcasts): string {
  const sorted = <T>(o: Record<string, T>) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
  const follow = sorted(Object.fromEntries(Object.entries(s.follows).map(([u, f]) => [u, { added: f.added, title: f.title, image: f.image }])));
  const ep = sorted(Object.fromEntries(Object.entries(s.episodes).map(([id, e]) => [id, [Math.round(e.pos * 10) / 10, e.dur ?? 0, e.played ? 1 : 0, e.at]])));
  return JSON.stringify({ notes: "podcast player: followed podcasts, where you're up to, the playlist. Written by Notes on each computer.", v: 1, follow, unfollow: sorted(s.unfollows), ep, queue: [s.queue.at, s.queue.ids] }) + "\n";
}

/** Which of two states of one episode is the later (ties: the one further on, so merging is the same either way round). */
export function laterEpisode(a: EpisodeStateDto, b: EpisodeStateDto): EpisodeStateDto {
  if (a.at !== b.at) return a.at > b.at ? a : b;
  if (a.played !== b.played) return a.played ? a : b;
  return a.pos >= b.pos ? a : b;
}

/** Both computers' state together: the latest change to each thing wins. */
export function mergeSynced(...all: SyncedPodcasts[]): SyncedPodcasts {
  const out = emptySynced();
  for (const s of all) {
    for (const [url, f] of Object.entries(s.follows)) {
      const had = out.follows[url];
      if (!had || f.added > had.added || (f.added === had.added && (f.title > had.title || (!had.image && f.image)))) out.follows[url] = { ...f };
    }
    for (const [url, at] of Object.entries(s.unfollows)) out.unfollows[url] = Math.max(out.unfollows[url] ?? 0, at);
    for (const [id, e] of Object.entries(s.episodes)) out.episodes[id] = out.episodes[id] ? laterEpisode(out.episodes[id], e) : { ...e };
    if (s.queue.at > out.queue.at || (s.queue.at === out.queue.at && s.queue.ids.join() > out.queue.ids.join())) out.queue = { at: s.queue.at, ids: s.queue.ids.slice() };
  }
  // A follow and an unfollow of the same podcast: the later one stands.
  for (const [url, at] of Object.entries(out.unfollows)) {
    const f = out.follows[url];
    if (f && f.added > at) delete out.unfollows[url];
    else delete out.follows[url];
  }
  return out;
}

/** A synced file's name for a computer: its name, made safe for every file system. */
export function syncFileName(machineName: string): string {
  const safe = machineName.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 60);
  return `${safe || "computer"}.json`;
}

/** Is a repo path (from git) one of these files? */
export function isPodcastSyncPath(p: string): boolean {
  const segs = p.split("/");
  return segs.length >= 2 && segs[segs.length - 2] === PODCAST_SYNC_DIR && segs[segs.length - 1].endsWith(".json");
}
