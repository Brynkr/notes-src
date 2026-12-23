// Finding an episode by its title on a podcast's page. Pure (no DOM), part of the podcast chunk.

/** Text to compare: lower case, no accents or macrons (kereru finds kererū), no apostrophes, other punctuation as spaces. */
export function foldTitle(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\p{M}'’‘]+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Titles made ready to compare, once per list (a daily podcast has thousands, and every key typed looks at them all). */
const folded = new WeakMap<readonly { title: string }[], string[]>();

/** The episodes whose title has every word typed, in any order (part of a word will do), as they were ordered. */
export function matchEpisodes<T extends { title: string }>(episodes: readonly T[], typed: string): T[] {
  const words = foldTitle(typed).split(" ").filter(Boolean);
  if (!words.length) return episodes.slice();
  let titles = folded.get(episodes);
  if (!titles) folded.set(episodes, (titles = episodes.map((e) => foldTitle(e.title))));
  return episodes.filter((_, i) => words.every((w) => titles[i].includes(w)));
}
