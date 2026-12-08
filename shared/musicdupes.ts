// Duplicate songs in the music library: the same song more than once, usually a copied folder
// ("Album - Copy") or the same album in two formats or editions. Pure, so it's unit-tested and
// runs in the page (the server only stores which songs were taken out of the library).

import type { MusicTrackDto } from "./types.ts";

export interface DuplicateGroup {
  /** The copy to keep: see keepScore. */
  keep: MusicTrackDto;
  /** The others, best first. */
  extra: MusicTrackDto[];
}

/** Lossless and lossy file types: a lossless copy is kept over an MP3 of the same song. */
const LOSSLESS = new Set(["flac", "wav", "aiff", "aif", "alac", "ape", "wv"]);

/** Folder or file names that say "this is a copy": "Album - Copy", "Album (2)", "Copy of Album", "song (1).mp3". */
const COPY_NAME = /(?:^|[\s_-])copy(?:\s*\(\d+\))?$|^copy of\s|\s\(\d+\)$/i;

/** For comparing: case, accents, punctuation and runs of spaces don't count. */
export function norm(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Lower is better. Prefers: not in a folder named like a copy, lossless, the first music folder, the shorter path. */
export function keepScore(t: MusicTrackDto): number {
  const parts = t.path.split("/");
  let score = 0;
  for (const p of parts) if (COPY_NAME.test(p.replace(/\.[^.]+$/, "").trim())) score += 1000;
  const ext = t.path.slice(t.path.lastIndexOf(".") + 1).toLowerCase();
  if (!LOSSLESS.has(ext)) score += 100;
  score += t.root * 10;
  score += parts.length + t.path.length / 1000;
  return score;
}

/**
 * Songs that are the same song: the same artist, album, title, disc and track number (after `norm`), and
 * lengths within 2 seconds when both are known. Groups come out in library order; inside one, the copy
 * to keep comes first. Different songs that happen to share a title (another album, another track
 * number, a live version of a different length) are never grouped.
 */
export function findDuplicates(tracks: MusicTrackDto[]): DuplicateGroup[] {
  const by = new Map<string, MusicTrackDto[]>();
  for (const t of tracks) {
    const title = norm(t.title);
    if (!title) continue;
    const key = [norm(t.albumArtist || t.artist), norm(t.album), title, t.disc ?? 1, t.track ?? ""].join("\u0000");
    const list = by.get(key);
    if (list) list.push(t);
    else by.set(key, [t]);
  }
  const groups: DuplicateGroup[] = [];
  for (const list of by.values()) {
    if (list.length < 2) continue;
    // Same tags but clearly different lengths: different recordings. Split by length (2 s apart at most).
    const sorted = list.slice().sort((a, b) => (a.duration ?? -1) - (b.duration ?? -1));
    const runs: MusicTrackDto[][] = [];
    for (const t of sorted) {
      const run = runs[runs.length - 1];
      const last = run?.[run.length - 1];
      if (run && (t.duration === null || last.duration === null || t.duration - last.duration <= 2)) run.push(t);
      else runs.push([t]);
    }
    for (const run of runs) {
      if (run.length < 2) continue;
      run.sort((a, b) => keepScore(a) - keepScore(b) || a.path.localeCompare(b.path));
      groups.push({ keep: run[0], extra: run.slice(1) });
    }
  }
  const order = new Map(tracks.map((t, i) => [t.id, i]));
  return groups.sort((a, b) => order.get(a.keep.id)! - order.get(b.keep.id)!);
}
