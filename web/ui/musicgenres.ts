// The music player's genres, each a playlist and a filter: which artists each has, and
// its songs. Pure (no DOM), part of the music chunk; the server keeps only the genres
// the owner gave artists (server/musicgenres.ts), the songs come from the library here.
//
// An artist nobody has given genres has the broad ones their songs' tags say
// (genrefamilies.ts); once changed, what the owner gave is all they have.

import type { MusicTrackDto } from "../../shared/types.ts";
import { cleanGenre } from "../../shared/musicgenres.ts";
import { familiesOfGenre, familiesOfTag, familyNamed } from "./genrefamilies.ts";

/** The artist a song is listed under (as the Artists tab and the artist page have it). */
export const artistOf = (t: MusicTrackDto): string => t.albumArtist || t.artist || "Unknown artist";

export interface Genre {
  /** Its name in lower case: genres are one whatever their case. */
  key: string;
  /** As first written (a broad genre: its own spelling). */
  name: string;
  /** Its artists, in the order given. */
  artists: string[];
  /** How many songs those artists have. */
  songs: number;
}

/** What a genre is known by: one whatever its case, and "hip hop" is Hip-Hop. */
export const genreKey = (name: string): string => (familyNamed(name) ?? name).toLowerCase();

/** The album artist of compilations: not an artist, so its songs go by who sings them. */
export const isVarious = (artist: string): boolean => /^(?:various(?: artists?)?|v\.?\/?a\.?|aa\.? ?vv\.?|varios(?: artistas| int[eé]rpretes)?|artisti vari|verschiedene(?: interpreten| künstler)?|artistes divers|diverse(?: artister| artiesten)?)$/i.test(artist);

/** A genre fewer than this share of an artist's tagged songs say isn't one of theirs (a mistagged song, a one-off). */
const AUTO_SHARE = 0.2;

/** The broad genres of each artist by their songs' tags, the most common first. Artists whose tags say none aren't in it. */
export function autoGenres(tracks: MusicTrackDto[]): Record<string, string[]> {
  const counts = new Map<string, { songs: number; of: Map<string, number> }>();
  for (const t of tracks) {
    const families = familiesOfTag(t.genre);
    if (!families.length) continue;
    const listed = artistOf(t);
    const artist = isVarious(listed) ? t.artist : listed;
    if (!artist || isVarious(artist)) continue;
    let c = counts.get(artist);
    if (!c) counts.set(artist, (c = { songs: 0, of: new Map() }));
    c.songs++;
    for (const f of families) c.of.set(f, (c.of.get(f) ?? 0) + 1);
  }
  const out: Record<string, string[]> = Object.create(null);
  for (const [artist, c] of counts) {
    const all = [...c.of].sort((a, b) => b[1] - a[1]);
    const enough = all.filter(([, n]) => n >= c.songs * AUTO_SHARE);
    out[artist] = (enough.length ? enough : all.slice(0, 1)).map(([f]) => f);
  }
  return out;
}

/** Every artist's genres: the owner's where they gave any (or took them all off: none), else the automatic ones. */
export const allGenres = (given: Record<string, string[]>, auto: Record<string, string[]>): Record<string, string[]> => Object.assign(Object.create(null), auto, given);

/**
 * Every genre, with its artists and how many songs, in one pass over the library. An artist
 * is in the broad genre of a narrower one too: "Rap" makes them Hip-Hop as well.
 * A song counts for an artist the way the artist page shows it: listed under them
 * (album artist, else artist), or sung by them on someone else's album.
 */
export function genreIndex(artists: Record<string, string[]>, tracks: MusicTrackDto[]): Map<string, Genre> {
  const out = new Map<string, Genre>();
  const ofArtist = new Map<string, string[]>();
  for (const a of Object.keys(artists).sort()) {
    const keys: string[] = [];
    for (const given of artists[a]) {
      for (const name of new Set([familyNamed(given) ?? given, ...familiesOfGenre(given)])) {
        const key = genreKey(name);
        if (keys.includes(key)) continue;
        let g = out.get(key);
        if (!g) out.set(key, (g = { key, name, artists: [], songs: 0 }));
        g.artists.push(a);
        keys.push(key);
      }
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

/** The filter's choice for songs whose artist has no genre (no genre can be called this: cleanGenre). */
export const NO_GENRE = " none";

/** The genres to filter by, by name: the broad ones and the owner's own, not the narrower ones inside a broad one; only those with songs here. */
export function filterGenres(index: Map<string, Genre>): Genre[] {
  return [...index.values()].filter((g) => g.songs > 0 && (familyNamed(g.name) || !familiesOfGenre(g.name).length)).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

/** What a filter lets through: its songs (the same ones as the genre's playlist), and the names the Artists tab lists. */
export function genreFilter(key: string, index: Map<string, Genre>, genres: Record<string, string[]>): { song: (t: MusicTrackDto) => boolean; artist: (name: string) => boolean } {
  if (key === NO_GENRE) {
    const none = (a: string) => !genres[a]?.length;
    return { song: (t) => none(artistOf(t)) && (!isVarious(artistOf(t)) || none(t.artist)), artist: none };
  }
  const set = new Set(index.get(key)?.artists);
  // Someone in the genre singing on another artist's album doesn't put that artist in it; a compilation stays, for its songs.
  return { song: (t) => set.has(artistOf(t)) || set.has(t.artist), artist: (a) => set.has(a) || isVarious(a) };
}

/** Genres to offer an artist from their songs' tags: broad where the tag is known, else as written; not the ones they have. */
export function suggestGenres(fromTags: readonly string[], mine: readonly string[]): string[] {
  const out: string[] = [];
  for (const t of fromTags) {
    const families = familiesOfTag(t);
    for (const name of families.length ? families : [t]) if (![...mine, ...out].some((g) => genreKey(g) === genreKey(name))) out.push(name);
  }
  return out;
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

/** A genre as typed, written the way it already is if it exists in another case ("rock" → "Rock", "hip hop" → "Hip-Hop"); "" = not a genre. */
export function spellGenre(index: Map<string, Genre>, typed: string): string {
  const g = cleanGenre(typed);
  return g ? (familyNamed(g) ?? index.get(genreKey(g))?.name ?? g) : "";
}

/** An artist's genres with one more (unchanged if they have it already). */
export function withGenre(current: readonly string[], name: string): string[] {
  return current.some((g) => genreKey(g) === genreKey(name)) ? current.slice() : [...current, name];
}

/** An artist's genres without one. */
export function withoutGenre(current: readonly string[], key: string): string[] {
  return current.filter((g) => genreKey(g) !== key);
}

/** An artist's genres that keep them out of a genre: a broad one's narrower ones go too (out of Hip-Hop is out of "Rap"). */
export function outOfGenre(current: readonly string[], key: string): string[] {
  return current.filter((g) => genreKey(g) !== key && !familiesOfGenre(g).some((f) => genreKey(f) === key));
}

/** Is a genre only what the owner gave, by its own name? Then it can be renamed and deleted; one that comes from tags or narrower genres would be back. */
export function isOwnGenre(g: Genre, given: Record<string, string[]>): boolean {
  return g.artists.every((a) => {
    const list = given[a];
    return !!list?.some((x) => genreKey(x) === g.key) && outOfGenre(list, g.key).length === withoutGenre(list, g.key).length;
  });
}

/** Changes to save: artist → their genres, or null for not given any (their songs' tags say). */
export type GenreChanges = Record<string, string[] | null>;

/** The genres several artists have between them, and how many of them have each: the most shared first. */
export function sharedGenres(artists: Iterable<string>, genresOf: (artist: string) => readonly string[]): { name: string; artists: number }[] {
  const out = new Map<string, { name: string; artists: number }>();
  for (const a of artists) {
    for (const g of genresOf(a)) {
      const had = out.get(genreKey(g));
      if (had) had.artists++;
      else out.set(genreKey(g), { name: g, artists: 1 });
    }
  }
  return [...out.values()].sort((a, b) => b.artists - a.artists || a.name.localeCompare(b.name));
}

/** The changes that give several artists a genre: only those without it. */
export function addGenreChanges(artists: Iterable<string>, genresOf: (artist: string) => readonly string[], name: string): GenreChanges {
  const out: GenreChanges = {};
  for (const a of artists) {
    const now = genresOf(a);
    if (!now.some((g) => genreKey(g) === genreKey(name))) out[a] = withGenre(now, name);
  }
  return out;
}

/** The changes (artist → genres) that take a genre off every artist. One left with none goes back to their songs' tags: deleting a playlist doesn't say they have no genre. */
export function removeGenreChanges(artists: Record<string, string[]>, key: string): GenreChanges {
  const out: GenreChanges = {};
  for (const [a, list] of Object.entries(artists)) {
    if (!list.some((g) => genreKey(g) === key)) continue;
    const left = withoutGenre(list, key);
    out[a] = left.length ? left : null;
  }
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

/**
 * The changes that move the genres an artist was given to their new name (after Rename artist…), joined with
 * the ones that name has already (given, else `auto`: from its own songs' tags). "None" moves only to a name with no
 * genres of its own. The old name is left as not given any, should songs come under it again.
 */
export function renameArtistChanges(artists: Record<string, string[]>, from: string, to: string, auto: Record<string, string[]> = {}): GenreChanges {
  const had = artists[from];
  if (!had || from === to) return {};
  const own = artists[to] ?? auto[to];
  if (!had.length && own) return { [from]: null };
  let next = (own ?? []).slice();
  for (const g of had) next = withGenre(next, g);
  return { [from]: null, [to]: next };
}
