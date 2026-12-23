// What a search box's text asks for. The server runs it (server/http.ts, server/search.ts);
// the page uses the same reading to show the match in the note picked from the results.

import { hasTag } from "./markdown.ts";
import { MARK_END, MARK_START } from "./types.ts";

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

/**
 * A result's snippet often starts with the note's own title, which is shown above it already.
 * `title`: that part of the snippet when a match is marked in it (else null: show the title as it is);
 * `rest`: the snippet without it.
 */
export function splitSnippet(snippet: string, title: string): { title: string | null; rest: string } {
  const want = title.replace(/\s+/g, " ").trim();
  let i = 0;
  let open = false;
  let marked = false;
  for (let j = 0; j < want.length; i++) {
    const ch = snippet[i];
    if (ch === MARK_START || ch === MARK_END) {
      open = ch === MARK_START;
      marked = true;
    } else if (ch === want[j]) j++;
    else return { title: null, rest: snippet };
  }
  if (!want) return { title: null, rest: snippet };
  if (open && snippet[i] === MARK_END) i++;
  // "Plan" isn't the start of "Planning", nor is a mark that runs on past the title.
  if (i < snippet.length && !/\s/.test(snippet[i])) return { title: null, rest: snippet };
  return { title: marked ? snippet.slice(0, i) : null, rest: snippet.slice(i).trimStart() };
}

/**
 * A search with nothing to go by but the list of notes (the server, which has their text,
 * can't be reached): every word in the title, in any case, and every "tag:x" among its tags.
 */
export function searchTitles<T extends { title: string; tags: string[] }>(query: string, notes: readonly T[], limit = 50): T[] {
  const { tags, words } = splitQuery(query);
  const plain = (s: string) => s.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase();
  const want = queryWords(words).map(plain);
  if (!want.length && !tags.length) return [];
  const out: T[] = [];
  for (const n of notes) {
    if (out.length >= limit) break;
    const title = plain(n.title);
    if (want.every((w) => title.includes(w)) && tags.every((t) => hasTag(n.tags, t))) out.push(n);
  }
  return out;
}
