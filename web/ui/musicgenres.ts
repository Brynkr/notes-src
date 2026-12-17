// The music player's genres as playlists: which artists each genre has, and its
// songs. Pure (no DOM), part of the music chunk; the server keeps only artist →
// genres (server/musicgenres.ts), the songs come from the library here.

import type { MusicTrackDto } from "../../shared/types.ts";
import { cleanGenre } from "../../shared/musicgenres.ts";

/** The artist a song is listed under (as the Artists tab and the artist page have it). */
export const artistOf = (t: MusicTrackDto): string => t.albumArtist || t.artist || "Unknown artist";

export interface Genre {
  /** Its name in lower case: genres are one whatever their case. */
  key: string;
  /** As first written. */
  name: string;
  /** Its artists, in the order given. */
  artists: string[];
  /** How many songs those artists have. */
  songs: number;
}

export const genreKey = (name: string): string => name.toLowerCase();

/**
 * Every genre given, with its artists and how many songs, in one pass over the library.
 * A song counts for an artist the way the artist page shows it: listed under them
 * (album artist, else artist), or sung by them on someone else's album.
 */
export function genreIndex(artists: Record<string, string[]>, tracks: MusicTrackDto[]): Map<string, Genre> {
  const out = new Map<string, Genre>();
  const ofArtist = new Map<string, string[]>();
  for (const a of Object.keys(artists).sort()) {
    const keys: string[] = [];
    for (const name of artists[a]) {
      const key = genreKey(name);
      let g = out.get(key);
      if (!g) out.set(key, (g = { key, name, artists: [], songs: 0 }));
      if (!g.artists.includes(a)) g.artists.push(a);
      keys.push(key);
    }
    if (keys.length) ofArtist.set(a, keys);
  }
  if (!ofArtist.size) return out;
  for (const t of tracks) {
    const listed = ofArtist.get(artistOf(t));
    const sung = t.artist && t.artist !== artistOf(t) ? ofArtist.get(t.artist) : undefined;
    if (!listed && !sung) continue;
    for (const key of new Set([...(listed ?? []), ...(sung ?? [])])) out.get(key)!.songs++;
  }
  return out;
}

/** A genre's songs: every song of its artists, in library order. */
export function genreTracks(artists: readonly string[], tracks: MusicTrackDto[]): MusicTrackDto[] {
  if (!artists.length) return [];
  const set = new Set(artists);
  return tracks.filter((t) => set.has(artistOf(t)) || set.has(t.artist));
}

/** The genres in a song file's genre tag: "Rock; Indie" and "Rock, Indie" are two. */
export function tagGenres(tag: string): string[] {
  if (!tag) return [];
  const out: string[] = [];
  for (const part of tag.split(/[;,|\u0000]/)) {
    const g = cleanGenre(part);
    if (g && !out.some((o) => genreKey(o) === genreKey(g))) out.push(g);
  }
  return out;
}

/** From the files' genre tags: genre key → the artists whose songs carry it, and each artist → their tag genres. */
export function tagIndex(tracks: MusicTrackDto[]): { artistsOf: Map<string, Set<string>>; genresOf: Map<string, string[]> } {
  const artistsOf = new Map<string, Set<string>>();
  const genresOf = new Map<string, string[]>();
  for (const t of tracks) {
    if (!t.genre) continue;
    const a = artistOf(t);
    let mine = genresOf.get(a);
    if (!mine) genresOf.set(a, (mine = []));
    for (const g of tagGenres(t.genre)) {
      const key = genreKey(g);
      if (!mine.some((m) => genreKey(m) === key)) mine.push(g);
      let set = artistsOf.get(key);
      if (!set) artistsOf.set(key, (set = new Set()));
      set.add(a);
    }
  }
  return { artistsOf, genresOf };
}

/** A genre as typed, written the way it already is if it exists in another case ("rock" → "Rock"); "" = not a genre. */
export function spellGenre(index: Map<string, Genre>, typed: string): string {
  const g = cleanGenre(typed);
  return g ? (index.get(genreKey(g))?.name ?? g) : "";
}

/** An artist's genres with one more (unchanged if they have it already). */
export function withGenre(current: readonly string[], name: string): string[] {
  return current.some((g) => genreKey(g) === genreKey(name)) ? current.slice() : [...current, name];
}

/** An artist's genres without one. */
export function withoutGenre(current: readonly string[], key: string): string[] {
  return current.filter((g) => genreKey(g) !== key);
}

/** The changes (artist → genres) that take a genre off every artist. */
export function removeGenreChanges(artists: Record<string, string[]>, key: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [a, list] of Object.entries(artists)) if (list.some((g) => genreKey(g) === key)) out[a] = withoutGenre(list, key);
  return out;
}

/** The changes that rename a genre on every artist that has it (into another genre, if that name is taken: the two become one). */
export function renameGenreChanges(artists: Record<string, string[]>, key: string, to: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [a, list] of Object.entries(artists)) {
    if (!list.some((g) => genreKey(g) === key)) continue;
    const next: string[] = [];
    for (const g of list) {
      const name = genreKey(g) === key ? to : g;
      if (!next.some((n) => genreKey(n) === genreKey(name))) next.push(name);
    }
    out[a] = next;
  }
  return out;
}

/**
 * After Rename artist…: the artist's new name, read from a song that had the old one as its album
 * artist (else as its artist), in the same field now. Null if no edited song had it.
 */
export function newArtistName(before: MusicTrackDto[], after: MusicTrackDto[], from: string): string | null {
  const old = new Map(before.map((t) => [t.id, t]));
  for (const field of ["albumArtist", "artist"] as const) {
    for (const t of after) {
      if (old.get(t.id)?.[field] === from && t[field]) return t[field];
    }
  }
  return null;
}

/** The changes that move an artist's genres to their new name (after Rename artist…), joined with any the new name has. */
export function renameArtistChanges(artists: Record<string, string[]>, from: string, to: string): Record<string, string[]> {
  const had = artists[from];
  if (!had?.length || from === to) return {};
  let next = (artists[to] ?? []).slice();
  for (const g of had) next = withGenre(next, g);
  return { [from]: [], [to]: next };
}
