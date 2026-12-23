// The music player's genres: the owner gives artists genres, and each genre is a
// playlist (the Playlists tab: every song by its artists). Kept in the notes repo,
// like the podcast player's state, so git sync carries them to every computer
// (owner's choice, 17 Dec 2026). The song files aren't touched.
//
// The same scheme as shared/podcastsync.ts: each computer writes only its own file,
// `.music/<machine name>.json` in the notes folder, and reads everyone's, so git
// never has to merge one file from two sides. If two computers do share a name,
// sync merges the file with `mergeGenres` (server/sync.ts).
//
// Latest change wins, artist by artist: an artist's genres as a whole carry the
// time they were set. An artist whose genres were all taken off is kept, with none
// and that time: an older file elsewhere doesn't bring them back, and the page doesn't
// read any from their songs' tags. One put back to their songs' tags (or renamed) is
// kept too, as null: not given any.
//
// The file is one line of JSON, so two versions never merge line by line into
// something that isn't JSON.

export const MUSIC_SYNC_DIR = ".music";

/** Longest genre name and artist name kept, and most genres for one artist. */
export const MAX_GENRE_LENGTH = 60;
export const MAX_ARTIST_LENGTH = 300;
export const MAX_GENRES_PER_ARTIST = 30;

export interface ArtistGenres {
  /** In the order they were given; [] = none, whatever their songs' tags say; null = not given any (kept for its time). */
  genres: string[] | null;
  /** When they were set (ms). */
  at: number;
}

/** By artist name, as the library shows it (album artist, else artist). */
export type GenreMap = Record<string, ArtistGenres>;

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const num = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : 0);

/** A genre as typed, made tidy: spaces trimmed and joined, no control characters; "" = not a genre. */
export function cleanGenre(s: unknown): string {
  if (typeof s !== "string") return "";
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_GENRE_LENGTH).trim();
}

/** An artist name as a key: trimmed, no control characters; "" = none. */
export function cleanArtist(s: unknown): string {
  if (typeof s !== "string") return "";
  // eslint-disable-next-line no-control-regex
  const t = s.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return t.length > MAX_ARTIST_LENGTH ? "" : t;
}

/** Genres as typed: tidied, one of each (whatever its case: the first spelling stays), at most MAX_GENRES_PER_ARTIST. */
export function cleanGenres(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const g of list) {
    const c = cleanGenre(g);
    if (!c || seen.has(c.toLowerCase())) continue;
    seen.add(c.toLowerCase());
    out.push(c);
    if (out.length >= MAX_GENRES_PER_ARTIST) break;
  }
  return out;
}

/** Any text: what can be read of it (nothing, for a broken file). */
export function parseGenres(text: string | null | undefined): GenreMap {
  const out: GenreMap = {};
  let raw: unknown;
  try {
    raw = JSON.parse(text ?? "");
  } catch {
    return out;
  }
  if (!isObj(raw) || !isObj(raw.artists)) return out;
  for (const [name, e] of Object.entries(raw.artists)) {
    // [at, [genres…]]
    const artist = cleanArtist(name);
    if (!artist || artist !== name || !Array.isArray(e) || !num(e[0])) continue;
    out[artist] = { at: num(e[0]), genres: e[1] === null ? null : cleanGenres(e[1]) };
  }
  return out;
}

/** One line of JSON, artists in a fixed order (the same genres always give the same text). */
export function formatGenres(m: GenreMap): string {
  const artists = Object.fromEntries(
    Object.keys(m)
      .sort()
      .map((a) => [a, [m[a].at, m[a].genres]]),
  );
  return JSON.stringify({ notes: "music player: the genres given to artists (each genre is a playlist). Written by Notes on each computer.", v: 1, artists }) + "\n";
}

/** Which of two settings of one artist's genres is the later (ties: the one that sorts last, so merging is the same either way round). */
export function laterGenres(a: ArtistGenres, b: ArtistGenres): ArtistGenres {
  if (a.at !== b.at) return a.at > b.at ? a : b;
  return JSON.stringify(a.genres) >= JSON.stringify(b.genres) ? a : b;
}

/** Every computer's genres together: the latest setting for each artist wins. */
export function mergeGenres(...all: GenreMap[]): GenreMap {
  const out: GenreMap = {};
  for (const m of all) {
    for (const [artist, e] of Object.entries(m)) {
      const had = out[artist];
      out[artist] = had ? laterGenres(had, e) : { at: e.at, genres: e.genres?.slice() ?? null };
    }
  }
  return out;
}

/** Is a repo path (from git) one of these files? */
export function isMusicSyncPath(p: string): boolean {
  const segs = p.split("/");
  return segs.length >= 2 && segs[segs.length - 2] === MUSIC_SYNC_DIR && segs[segs.length - 1].endsWith(".json");
}
