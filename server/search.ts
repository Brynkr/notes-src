// Full-text search over notes using SQLite FTS5 (built into Node 22.13+).
// The index is disposable: it lives in the app-data folder, is never
// committed, and is rebuilt if missing or corrupt.

import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { MARK_END, MARK_START, type SearchHit } from "../shared/types.ts";
import { findMentions, linkKey, parseWikiLinks } from "../shared/links.ts";
import { queryWords, wordsPattern } from "../shared/searchquery.ts";
import { extractTitle, splitFrontMatter } from "./notes.ts";

const SCHEMA_VERSION = 2;

type DatabaseSync = DatabaseSyncType;
// Loaded lazily (not a static import) so server/quiet.ts can filter its warning first.
let DatabaseSyncCtor: typeof DatabaseSyncType | null = null;
function sqlite(): typeof DatabaseSyncType {
  DatabaseSyncCtor ??= (process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite")).DatabaseSync;
  return DatabaseSyncCtor;
}

export class SearchIndex {
  private db: DatabaseSync;
  readonly file: string;

  constructor(file: string) {
    this.file = file;
    this.db = this.open();
  }

  private open(): DatabaseSync {
    if (this.file !== ":memory:") fs.mkdirSync(path.dirname(this.file), { recursive: true });
    let db: DatabaseSync | null = null;
    try {
      db = new (sqlite())(this.file);
      return this.init(db);
    } catch {
      // Corrupt or from an incompatible version: throw it away and start again.
      // Close it first: Windows can't delete a file that's still open.
      try {
        db?.close();
      } catch {
        /* already closed */
      }
      for (const suffix of ["", "-wal", "-shm", "-journal"]) fs.rmSync(this.file + suffix, { force: true });
      return this.init(new (sqlite())(this.file));
    }
  }

  private init(db: DatabaseSync): DatabaseSync {
    db.exec("PRAGMA journal_mode = WAL");
    // The index is disposable (rebuilt from the files if lost), so it doesn't need a
    // disk flush on every commit: that made indexing 2,000 notes take 12 s.
    db.exec("PRAGMA synchronous = NORMAL");
    const v = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (v !== SCHEMA_VERSION) {
      db.exec("DROP TABLE IF EXISTS fts_terms; DROP TABLE IF EXISTS files; DROP TABLE IF EXISTS fts; DROP TABLE IF EXISTS links;");
      db.exec(`
        CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT UNIQUE NOT NULL, hash TEXT NOT NULL);
        CREATE VIRTUAL TABLE fts USING fts5(title, body, tokenize = 'unicode61 remove_diacritics 2');
        CREATE TABLE links (src_id INTEGER NOT NULL, target TEXT NOT NULL, context TEXT NOT NULL);
        CREATE INDEX links_target ON links (target);
        CREATE INDEX links_src ON links (src_id);
        PRAGMA user_version = ${SCHEMA_VERSION};
      `);
    }
    // The index's own list of words (a view of `fts`, nothing stored): see `spelledOut`.
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS fts_terms USING fts5vocab(fts, 'row')");
    // Fail now (and trigger a rebuild) if the file is unreadable.
    db.prepare("SELECT count(*) FROM files").get();
    db.prepare("SELECT count(*) FROM fts").get();
    return db;
  }

  /**
   * Statements used for every note, prepared once: preparing one costs more than
   * running it for a small note (indexing 2,000 notes took twice as long without).
   */
  private readonly stmts = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  private stmt(sql: string): ReturnType<DatabaseSync["prepare"]> {
    let s = this.stmts.get(sql);
    if (!s) this.stmts.set(sql, (s = this.db.prepare(sql)));
    return s;
  }

  private inBatch = false;

  /** Run many upserts/removes as one transaction (start-up indexing). */
  batch(fn: () => void): void {
    if (this.inBatch) return fn();
    this.db.exec("BEGIN");
    this.inBatch = true;
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    } finally {
      this.inBatch = false;
    }
  }

  /** Paths and hashes currently indexed. */
  indexed(): Map<string, string> {
    const rows = this.db.prepare("SELECT path, hash FROM files").all() as { path: string; hash: string }[];
    return new Map(rows.map((r) => [r.path, r.hash]));
  }

  upsert(notePath: string, hash: string, text: string): void {
    const row = this.stmt("SELECT id, hash FROM files WHERE path = ?").get(notePath) as { id: number; hash: string } | undefined;
    if (row && row.hash === hash) return; // unchanged: nothing is worked out for it
    const title = extractTitle(text, notePath);
    const body = splitFrontMatter(text).body;
    const own = !this.inBatch;
    if (own) this.db.exec("BEGIN");
    try {
      let id: number;
      if (row) {
        id = row.id;
        this.stmt("UPDATE files SET hash = ? WHERE id = ?").run(hash, id);
        this.stmt("DELETE FROM fts WHERE rowid = ?").run(id);
        this.stmt("DELETE FROM links WHERE src_id = ?").run(id);
      } else {
        id = Number(this.stmt("INSERT INTO files (path, hash) VALUES (?, ?)").run(notePath, hash).lastInsertRowid);
      }
      this.stmt("INSERT INTO fts (rowid, title, body) VALUES (?, ?, ?)").run(id, title, body);
      const insertLink = this.stmt("INSERT INTO links (src_id, target, context) VALUES (?, ?, ?)");
      for (const link of parseWikiLinks(text)) {
        insertLink.run(id, linkKey(link.target), lineAround(text, link.from));
      }
      if (own) this.db.exec("COMMIT");
    } catch (err) {
      if (own) this.db.exec("ROLLBACK");
      throw err;
    }
  }

  remove(notePath: string): void {
    const row = this.stmt("SELECT id FROM files WHERE path = ?").get(notePath) as { id: number } | undefined;
    if (!row) return;
    this.stmt("DELETE FROM fts WHERE rowid = ?").run(row.id);
    this.stmt("DELETE FROM links WHERE src_id = ?").run(row.id);
    this.stmt("DELETE FROM files WHERE id = ?").run(row.id);
  }

  /** Ranked hits; `keep` narrows them by path (e.g. to one mode) before the limit applies. */
  search(query: string, keep?: (path: string) => boolean, limit = 50): SearchHit[] {
    const match = toFtsQuery(query);
    if (!match) return [];
    // Rank and filter first (cheap), then make snippets only for the hits shown:
    // snippet() is the expensive part, and a common word can match thousands of notes.
    const ranked = this.db
      .prepare(
        `SELECT fts.rowid AS id, files.path AS path
         FROM fts JOIN files ON files.id = fts.rowid
         WHERE fts MATCH ?
         ORDER BY bm25(fts, 8.0, 1.0)
         LIMIT ?`,
      )
      .all(match, keep ? 5000 : limit) as { id: number; path: string }[];
    const top = (keep ? ranked.filter((r) => keep(r.path)) : ranked).slice(0, limit);
    if (!top.length) return [];
    // SQLite's snippet() gets very slow on a long note with many matches (1.4 s for
    // an 8,000-line note), so long notes get a simpler one made here instead.
    type Row = { id: number; title: string; snippet: string | null; body: string | null };
    const snippets = (query: string, ids: number[]): Row[] =>
      this.db
        .prepare(
          `SELECT rowid AS id, title,
                  CASE WHEN length(body) <= ${LONG_BODY} THEN snippet(fts, 1, ?, ?, '…', 12) END AS snippet,
                  CASE WHEN length(body) > ${LONG_BODY} THEN body END AS body
           FROM fts WHERE fts MATCH ? AND rowid IN (${ids.map(() => "?").join(",")})`,
        )
        .all(MARK_START, MARK_END, query, ...ids) as Row[];
    // With the last word as a prefix, SQLite works the prefix out again for every one of
    // these rows (19 ms for 50 snippets in an index of 40,000 words). Asked for by the words
    // the prefix stands for, the same rows take 3 ms.
    const spelled = this.spelledOut(query);
    const ids = top.map((r) => r.id);
    const rows = snippets(spelled ?? match, ids);
    if (spelled && rows.length < ids.length) {
      // A word the index folds differently than `fold` does: those rows the slow, sure way.
      const have = new Set(rows.map((r) => r.id));
      rows.push(...snippets(match, ids.filter((id) => !have.has(id))));
    }
    const byId = new Map(rows.map((r) => [r.id, r]));
    return top.flatMap((r) => {
      const row = byId.get(r.id);
      if (!row) return [];
      const snippet = row.snippet ?? quickSnippet(row.body ?? "", queryWords(query));
      return [{ path: r.path, title: row.title, snippet: cleanSnippet(snippet) }];
    });
  }

  /**
   * The query with its last word (a prefix, for search-as-you-type) replaced by the
   * words in the index that start with it: `"merge" OR "merged"` for `"merg"*`. It
   * matches the same notes. Null when it can't be done simply: too many such words
   * (a one- or two-letter prefix), or a word the tokenizer would split.
   */
  private spelledOut(query: string): string | null {
    const words = queryWords(query);
    const last = words[words.length - 1];
    if (!last || last.includes("_")) return null;
    const prefix = fold(last);
    if (prefix.length < 2) return null;
    let terms: { term: string }[];
    try {
      terms = this.db.prepare("SELECT term FROM fts_terms WHERE term >= ? AND term < ? LIMIT ?").all(prefix, `${prefix}\u{10FFFF}`, MAX_SPELLED + 1) as { term: string }[];
    } catch {
      return null;
    }
    if (!terms.length || terms.length > MAX_SPELLED) return null;
    const quote = (w: string) => `"${w.replace(/"/g, '""')}"`;
    const alternatives = `(${terms.map((t) => quote(t.term)).join(" OR ")})`;
    return [...words.slice(0, -1).map(quote), alternatives].join(" AND ");
  }

  /** Notes containing a wiki link to any of `keys` (see keysForNote), with the linking line. */
  backlinks(keys: string[]): { path: string; context: string }[] {
    if (!keys.length) return [];
    const rows = this.db
      .prepare(
        `SELECT files.path AS path, links.context AS context
         FROM links JOIN files ON files.id = links.src_id
         WHERE links.target IN (${keys.map(() => "?").join(",")})
         ORDER BY files.path`,
      )
      .all(...keys) as { path: string; context: string }[];
    const seen = new Set<string>();
    return rows.filter((r) => !seen.has(r.path) && (seen.add(r.path), true)).map((r) => ({ ...r }));
  }

  /**
   * Notes that write `title` without linking it (Obsidian's "unlinked mentions"):
   * FTS finds candidates by the title's words, then findMentions checks each.
   * `keep` narrows candidates by path (e.g. not the note itself).
   */
  mentions(title: string, keep: (path: string) => boolean, limit = 50): { path: string; context: string }[] {
    const words = queryWords(title);
    if (!words.length || title.trim().length < 3) return [];
    const phrase = `"${words.map((w) => w.replace(/"/g, '""')).join(" ")}"`;
    const rows = this.db
      .prepare(
        `SELECT files.path AS path, fts.body AS body
         FROM fts JOIN files ON files.id = fts.rowid
         WHERE fts MATCH ?
         ORDER BY bm25(fts, 8.0, 1.0)
         LIMIT 500`,
      )
      .all(`body : ${phrase}`) as { path: string; body: string }[];
    const out: { path: string; context: string }[] = [];
    for (const r of rows) {
      if (out.length >= limit) break;
      if (!keep(r.path)) continue;
      const hit = findMentions(r.body, title)[0];
      if (hit) out.push({ path: r.path, context: lineAround(r.body, hit[0]) });
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  close(): void {
    this.stmts.clear();
    this.db.close();
  }
}

/**
 * Turn free text into a safe FTS5 query: every word must match, the last one
 * as a prefix (search-as-you-type). User input never reaches FTS syntax.
 */
export function toFtsQuery(input: string): string {
  const words = queryWords(input);
  if (!words.length) return "";
  return words.map((w, i) => `"${w.replace(/"/g, '""')}"${i === words.length - 1 ? "*" : ""}`).join(" ");
}

/** The most words a prefix is spelled out into (`spelledOut`); more than this and the prefix is asked for as it is. */
const MAX_SPELLED = 32;

/** A word as the index keeps it (unicode61 with remove_diacritics): lower case, accents off. Near enough: `search` checks. */
function fold(word: string): string {
  return word.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase();
}

/** Notes longer than this (characters) get quickSnippet instead of SQLite's snippet(). */
const LONG_BODY = 20_000;

/**
 * A search snippet for a long note, in one pass: the text around the first
 * match, with every match in it marked. Like the search, words match whole and
 * the last one as a prefix. (No accent folding, unlike the index; it's a preview.)
 */
export function quickSnippet(body: string, words: string[]): string {
  const re = wordsPattern(words);
  if (!re) return body.slice(0, 120);
  const first = re.exec(body);
  if (!first) return body.slice(0, 120) + (body.length > 120 ? "…" : "");
  let from = Math.max(0, first.index - 50);
  let to = Math.min(body.length, first.index + 110);
  // Don't start or end in the middle of a word.
  if (from > 0) from = body.indexOf(" ", from) + 1 || first.index;
  if (to < body.length) to = Math.max(body.lastIndexOf(" ", to), first.index + first[0].length);
  const window = body.slice(from, to);
  const marked = window.replace(new RegExp(re.source, "giu"), (m) => MARK_START + m + MARK_END);
  return (from > 0 ? "…" : "") + marked + (to < body.length ? "…" : "");
}

/**
 * Strip Markdown syntax from a search snippet so it reads as plain text,
 * keeping the match markers.
 */
export function cleanSnippet(s: string): string {
  return s
    .replace(/(^|\n)[ \t]*#{1,6}[ \t]+/g, "$1")
    .replace(/(^|\n)[ \t]*>[ \t]?/g, "$1")
    .replace(/(^|\n)[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/g, "$1")
    .replace(/\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|([^\]\n]*))?\]\]/g, (_m, target: string, alias?: string) => alias || target)
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, "$1")
    .replace(/\*\*|__|~~|`+/g, "")
    .replace(/(^|[\s(\u0001])\*(?=\S)|(?<=\S)\*(?=[\s).,;:!?\u0002]|$)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** The line containing `offset`, trimmed to a readable length around it. */
function lineAround(text: string, offset: number): string {
  const start = text.lastIndexOf("\n", offset - 1) + 1;
  let end = text.indexOf("\n", offset);
  if (end < 0) end = text.length;
  let line = text.slice(start, end).trim();
  if (line.length > 160) {
    const rel = Math.max(0, offset - start - 60);
    line = (rel > 0 ? "…" : "") + line.slice(rel, rel + 158).trim() + "…";
  }
  return line;
}
