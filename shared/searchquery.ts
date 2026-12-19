// What a search box's text asks for. The server runs it (server/http.ts, server/search.ts);
// the page uses the same reading to show the match in the note picked from the results.

/** A query's "tag:x" (or "#x") words, and the rest of it: the plain words to look for. */
export function splitQuery(q: string): { tags: string[]; words: string } {
  const tags: string[] = [];
  const words = q.replace(/(^|\s)(?:tag:|#)([^\s#]+)/gi, (_m, sp: string, t: string) => (tags.push(t), sp)).trim();
  return { tags, words };
}

/** The words of a query as the index takes them: letters, digits and "_", twelve at most. */
export function queryWords(input: string): string[] {
  return input
    .normalize("NFKC")
    .split(/[^\p{L}\p{N}_]+/u)
    .filter(Boolean)
    .slice(0, 12);
}

/**
 * Those words in a text, as the search matches them: whole words in any case, the
 * last one as a prefix (search-as-you-type). No accent folding, unlike the index.
 * Null without words.
 */
export function wordsPattern(words: string[]): RegExp | null {
  if (!words.length) return null;
  // Query words are letters, digits and _ only (queryWords), so they need no escaping.
  const word = String.raw`[\p{L}\p{N}_]`;
  const alts = words.map((w, i) => w + (i === words.length - 1 ? `${word}*` : `(?!${word})`));
  return new RegExp(`(?<!${word})(?:${alts.join("|")})`, "giu");
}

/** Where the first of a query's words is in `text`, as [from, to) offsets; null if none of them is there. */
export function findWords(text: string, words: string[]): { from: number; to: number } | null {
  const m = wordsPattern(words)?.exec(text);
  return m ? { from: m.index, to: m.index + m[0].length } : null;
}
