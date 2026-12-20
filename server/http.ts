// HTTP API + static web UI + server-sent events.
//
// Security model:
// - Default bind is 127.0.0.1. On loopback, the Host header must be a loopback
//   name or one of the configured allowedHosts (e.g. a Tailscale name), which
//   blocks DNS-rebinding attacks from web pages.
// - Every mutating request needs the X-Notes-App header. Browsers cannot add
//   custom headers cross-origin without a CORS preflight, which is never
//   granted, so other websites cannot make changes (CSRF).
// - With a password set (required whenever other machines can reach the
//   server), every request needs HTTP Basic auth.

import { timings } from "./diagnostics.ts";
import { log, logFile, PageErrorLimiter, tail } from "./log.ts";
import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { keysForNote, linkFirstMention, linkKey, renameLinks } from "../shared/links.ts";
import { hasTag } from "../shared/markdown.ts";
import { splitQuery } from "../shared/searchquery.ts";
import { inMode, isMode, MODE_FOLDER, MODES, modeOf, type Mode } from "../shared/modes.ts";
import { isNotePath } from "../shared/files.ts";
import { indentFor } from "./editorconfig.ts";
import { buildPattern, findInText, replaceInText, type GrepOptions, type LineMatch } from "../shared/grep.ts";
import type {
  ConfluenceAccountDto,
  DictationConfigDto,
  ChangeEntry,
  CommitEntry,
  AppInfo,
  Backlink,
  SearchHit,
  HistoryEntry,
  RemoteTestResult,
  SaveRequest,
  SaveResponse,
  ServerEvent,
  SettingsDto,
  SettingsPatch,
  SettingsResult,
  SetupRequest,
  SyncStatusDto,
  MusicTagEdit,
  LspInfoDto,
  TestRunDto,
  TestRunInfoDto,
  LspRootDto,
} from "../shared/types.ts";
import { isLoopback, verifyPassword } from "./config.ts";
import { BadPath, Changed, Exists, NotFound, TooLarge, type NoteStore } from "./notes.ts";
import { browseFolders, FolderError, parseOutsidePath, type OutsideFolders } from "./folders.ts";
import { ViewerError, type ViewerFiles } from "./viewer.ts";
import { isViewerKind } from "../shared/viewer.ts";
import { ProjectGitError } from "./projectgit.ts";
import type { SearchIndex } from "./search.ts";
import { SettingsError } from "./settings.ts";
import { terminalCwd, type Terminals } from "./terminal.ts";
import { scriptArg, testRunCommand, testRunPlace, type TestRunPlace } from "./testrun.ts";
import { runProblem } from "../shared/testrun.ts";
import { folderUri, isLspKind, LspError, type LanguageServers } from "./lsp.ts";
import { audioType, type MusicLibrary } from "./music.ts";
import { PodcastError, type Podcasts } from "./podcasts.ts";
import { AudiobookError, type Audiobooks } from "./audiobooks.ts";
import { GenreError, type MusicGenres } from "./musicgenres.ts";
import { MUSIC_KEY_COMMANDS, type GlobalKeys } from "./hotkeys.ts";
import type { SystemVolume } from "./sysvolume.ts";
import { JamaError, type JamaClient } from "./jama.ts";
import type { JamaReader } from "./jamareader.ts";
import { ConfluenceError, type ConfluenceSync } from "./confluence.ts";
import { DictationError, type Dictation } from "./dictation.ts";
import { validateJamaUrl, validateMusicFolders } from "./settings.ts";
import { acceptWebSocket } from "./ws.ts";

/**
 * The page's Content-Security-Policy. Podcasts stream from their own servers (media-src https:/http:).
 * img-src blob: is for the viewer modes: they fetch a picture themselves (with the app's header) and
 * show it from memory; only the page can make such an address.
 */
const PAGE_CSP =
  "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' https: http:; connect-src 'self'; frame-ancestors 'none'";

/** What the API needs from a running notes folder (NotesRuntime, or a fake in tests). */
export interface RuntimeLike {
  store: NoteStore;
  search: SearchIndex;
  status(): SyncStatusDto;
  syncNow(): Promise<SyncStatusDto>;
  focus(): void;
  saved(paths: string[]): void;
  /** Re-index notes whose saves are still queued (before search or backlinks). */
  flushIndex?(): void;
  history?(notePath: string): Promise<HistoryEntry[]>;
  version?(commit: string, file: string): Promise<string>;
  changes?(mode: Mode | null): Promise<ChangeEntry[]>;
  commits?(mode: Mode | null, limit?: number): Promise<CommitEntry[]>;
  fileAt?(commit: string, path: string): Promise<string | null>;
  diagnostics?(): Record<string, number | string>;
}

export interface SettingsHandlers {
  get(): Promise<SettingsDto>;
  update(patch: SettingsPatch): Promise<SettingsResult>;
  testRemote(url: string): Promise<RemoteTestResult>;
  setup(req: SetupRequest): Promise<{ message: string }>;
  setPassword(password: string | null): Promise<{ message: string }>;
}

export interface AppContext {
  /** The open notes folder, or null while setup is needed. */
  runtime(): RuntimeLike | null;
  /** IDE mode's outside folders, or null when other machines can reach this server (then they're refused). */
  outside?(): OutsideFolders | null;
  /** The image and PDF viewer modes' files (any folder on this computer), or null when other machines can reach this server. */
  viewer?(): ViewerFiles | null;
  /** The terminal panel's shells, or null when other machines can reach this server (refused, like outside folders). */
  terminals?(): Terminals | null;
  /** Language servers for IDE mode's Comprehensive level, or null when other machines can reach this server. */
  lsp?(): LanguageServers | null;
  /** The music library, or null when other machines can reach this server. */
  music?(): MusicLibrary | null;
  /** The genres given to artists in the music player (playlists), or null when other machines can reach this server. */
  musicGenres?(): MusicGenres | null;
  /** The podcast player, or null when other machines can reach this server. */
  podcasts?(): Podcasts | null;
  /** The audiobook player, or null when other machines can reach this server. */
  audiobooks?(): Audiobooks | null;
  /** System-wide music keys (Windows desktop only); null elsewhere. */
  globalKeys?(): GlobalKeys | null;
  /** Watching the computer's volume (desktop only); null when other machines can reach this server. */
  systemVolume?(): SystemVolume | null;
  /** Jama lookups for hover previews. */
  jama?(): JamaClient | null;
  /** The saved Jama address (so a test against another address can't be sent the saved secret). */
  jamaUrl?(): string;
  /** Whole Jama items, for the Jama reader. */
  jamaReader?(): JamaReader | null;
  /** Dictation through a local Whisper; null when other machines can reach this server. */
  dictation?(): Dictation | null;
  dictationSettings?: { get(): DictationConfigDto; set(patch: Partial<DictationConfigDto>): DictationConfigDto };
  /** Notes linked to Confluence pages. */
  confluence?(): ConfluenceSync | null;
  /** The Confluence account (site, email; the token stays in the credential store). */
  confluenceAccount?: { get(): Promise<ConfluenceAccountDto>; set(patch: { url?: unknown; email?: unknown; token?: unknown }): Promise<string> };
  /** True while the server holds its port but hasn't opened the notes folder yet: API calls get 503. */
  starting?(): boolean;
  /** True during the final sync before exit: the port is still held, API calls get 503. */
  stopping?(): boolean;
  info(): AppInfo;
  settings?: SettingsHandlers;
  /** Address the server listens on. */
  host: string;
  passwordHash(): string | undefined;
  allowedHosts(): string[];
  webDir: string;
  /** Graceful stop, requested from this machine (installer, `notes-app stop`). */
  shutdown?: () => void;
  /** An error from the web page (POST /api/log), as one line for the event log. */
  pageError?: (line: string) => void;
  /** Read a web UI file (relative path) from somewhere other than webDir, e.g. inside the executable. */
  readStatic?: (rel: string) => Buffer | null;
  /** Secret in a file only this user can read; lets local tools stop the server without the password. */
  controlToken?: string;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".map": "application/json; charset=utf-8",
  // pdf.js's own files (dist/web/pdfjs/): its decoders, and the fonts and character maps PDFs leave out.
  ".wasm": "application/wasm",
  ".ttf": "font/ttf",
};

/** A chunk esbuild named by its content: "/chunks/editor-C7TPOMWH.js" (and its ".map"). */
const HASHED_CHUNK = /^\/chunks\/[^/]+-[A-Z0-9]{8}\.(js|css)(\.map)?$/;

const MAX_BODY = 8 * 1024 * 1024; // JSON-escaped text of a 2 MB note can be larger than 2 MB

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function createApp(ctx: AppContext) {
  const clients = new Set<http.ServerResponse>();
  const verified = new Map<string, string>(); // header digest -> password hash it was checked against
  /** Static files as last served: the ETag (and the gzipped bytes, once asked for) while the file's size and time stay the same. */
  const staticCache = new Map<string, { mtimeMs: number; size: number; etag: string; length: number; gz: Buffer | null }>();
  const loopback = isLoopback(ctx.host);
  const pageErrors = new PageErrorLimiter();

  function broadcast(ev: ServerEvent): void {
    const data = `data: ${JSON.stringify(ev)}\n\n`;
    for (const res of clients) res.write(data);
  }

  /** Event streams by the window id a page sends (?client=), for events meant for one window. */
  const byClient = new Map<string, http.ServerResponse>();
  /** An event for one window; false if it isn't connected. */
  function sendTo(client: string, ev: ServerEvent): boolean {
    const res = byClient.get(client);
    if (!res || res.writableEnded || res.destroyed) return false;
    res.write(`data: ${JSON.stringify(ev)}\n\n`);
    return true;
  }

  // --- slow down password guessing ------------------------------------------
  // After 5 wrong passwords from one address, refuse that address for 30 s,
  // doubling with each further miss (max 15 min). Success clears it.
  const failures = new Map<string, { count: number; until: number }>();
  const FREE_TRIES = 5;

  function clientKey(req: http.IncomingMessage): string {
    const addr = req.socket.remoteAddress ?? "";
    // Behind `tailscale serve` everything arrives from loopback; use the forwarded address.
    if (["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(addr)) {
      const fwd = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
      if (fwd) return fwd;
    }
    return addr;
  }

  function lockedFor(key: string): number {
    const f = failures.get(key);
    return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 1000) : 0;
  }

  function recordFailure(key: string): void {
    const f = failures.get(key) ?? { count: 0, until: 0 };
    f.count++;
    if (f.count >= FREE_TRIES) f.until = Date.now() + Math.min(15 * 60_000, 30_000 * 2 ** (f.count - FREE_TRIES));
    failures.set(key, f);
    if (failures.size > 1000) failures.delete(failures.keys().next().value as string);
  }

  function checkAuth(req: http.IncomingMessage): boolean {
    const hash = ctx.passwordHash();
    if (!hash) return true;
    const h = req.headers.authorization ?? "";
    if (!h.startsWith("Basic ")) return false;
    const digest = createHash("sha256").update(h).digest("hex");
    if (verified.get(digest) === hash) return true;
    const decoded = Buffer.from(h.slice(6), "base64").toString("utf8");
    const pw = decoded.slice(decoded.indexOf(":") + 1);
    if (verifyPassword(pw, hash)) {
      verified.set(digest, hash);
      return true;
    }
    return false;
  }

  function hostAllowed(req: http.IncomingMessage): boolean {
    if (!loopback) return true;
    const host = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || ctx.allowedHosts().includes(host);
  }

  async function readJson<T>(req: http.IncomingMessage): Promise<T> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY) throw new HttpError(413, "Request too large");
      chunks.push(chunk as Buffer);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as T;
    } catch {
      throw new HttpError(400, "Invalid JSON");
    }
  }

  /** JSON answers bigger than this go gzipped to other machines. */
  const GZIP_MIN = 16 * 1024;
  /** Sent from this computer itself (not through `tailscale serve`, which forwards from loopback too). */
  function fromThisComputer(req: http.IncomingMessage): boolean {
    return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "") && !req.headers["x-forwarded-for"];
  }

  /**
   * `revalidate`: the answer carries an ETag and may be kept by the browser, which then
   * asks "still this?" and gets `304` with no body when it is (the note list: 400 KB for
   * 2,000 notes, asked for at every start, and gzipped for the phone by a Pi). Always
   * checked with the server, so never stale.
   */
  function send(res: http.ServerResponse, status: number, body: unknown, opts: { revalidate?: boolean } = {}): void {
    const json = JSON.stringify(body);
    const req = res.req as http.IncomingMessage | undefined;
    let caching: Record<string, string> = { "Cache-Control": "no-store" };
    if (opts.revalidate && status === 200 && req) {
      const etag = `"${createHash("sha1").update(json).digest("base64url")}"`;
      caching = { "Cache-Control": "private, no-cache", ETag: etag };
      // A proxy that compresses may hand the tag back marked weak (W/"…"), or several at once.
      const have = String(req.headers["if-none-match"] ?? "").split(",").map((t) => t.trim().replace(/^W\//, ""));
      if (have.includes(etag)) {
        res.writeHead(304, { ...caching, Vary: "Accept-Encoding" });
        res.end();
        return;
      }
    }
    // Big answers to another machine (the phone through the Pi) go gzipped: the note
    // list for 2,000 notes is about 400 KB, about 60 KB gzipped. On this computer the
    // network costs nothing, so compressing would only add time.
    if (json.length > GZIP_MIN && req && !fromThisComputer(req) && /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""))) {
      zlib.gzip(json, { level: 4 }, (err, gz) => {
        if (res.writableEnded || res.destroyed) return;
        if (err) {
          res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...caching });
          res.end(json);
          return;
        }
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...caching, "Content-Encoding": "gzip", Vary: "Accept-Encoding" });
        res.end(gz);
      });
      return;
    }
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...caching, ...(opts.revalidate ? { Vary: "Accept-Encoding" } : {}) });
    res.end(json);
  }

  function rt(): RuntimeLike {
    const r = ctx.runtime();
    if (!r) throw new HttpError(409, "Set up your notes folder first.");
    return r;
  }

  function settings(): SettingsHandlers {
    if (!ctx.settings) throw new HttpError(404, "Not found");
    return ctx.settings;
  }

  function terminals(): Terminals {
    const t = ctx.terminals?.();
    if (!t) throw new HttpError(403, "The terminal is only available in Notes on your own computer, not over the network.");
    return t;
  }

  function lsp(): LanguageServers {
    const l = ctx.lsp?.();
    if (!l) throw new HttpError(403, "Language servers are only available in Notes on your own computer, not over the network.");
    return l;
  }

  function music(): MusicLibrary {
    const m = ctx.music?.();
    if (!m) throw new HttpError(403, "The music player is only available in Notes on your own computer, not over the network.");
    return m;
  }

  function musicGenres(): MusicGenres {
    const g = ctx.musicGenres?.();
    if (!g) throw new HttpError(403, "The music player is only available in Notes on your own computer, not over the network.");
    return g;
  }

  function podcasts(): Podcasts {
    const p = ctx.podcasts?.();
    if (!p) throw new HttpError(403, "The podcast player is only available in Notes on your own computer, not over the network.");
    return p;
  }

  /** The audiobook library, with what it saved read in (its first use starts the first scan). */
  async function audiobooks(): Promise<Audiobooks> {
    const a = ctx.audiobooks?.();
    if (!a) throw new HttpError(403, "The audiobook player is only available in Notes on your own computer, not over the network.");
    await a.ready();
    return a;
  }

  /** Send a file, honouring a Range request (audio seeking needs it). */
  async function sendFile(req: http.IncomingMessage, res: http.ServerResponse, file: string, type: string, gone = "That file is gone. Rescan the music folder."): Promise<void> {
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(file);
    } catch {
      throw new HttpError(404, gone);
    }
    const size = st.size;
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ""));
    let start = 0;
    let end = size - 1;
    let status = 200;
    if (range && (range[1] || range[2])) {
      if (range[1]) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(Number(range[2]), size - 1);
      } else start = Math.max(0, size - Number(range[2])); // the last N bytes
      if (start > end || start >= size) {
        res.writeHead(416, { "Content-Range": `bytes */${size}` });
        res.end();
        return;
      }
      status = 206;
    }
    res.writeHead(status, {
      "Content-Type": type,
      "Content-Length": end - start + 1,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      ...(status === 206 ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
    });
    if (req.method === "HEAD" || size === 0) {
      res.end();
      return;
    }
    await new Promise<void>((resolve) => {
      const stream = fs.createReadStream(file, { start, end });
      stream.on("error", () => (res.destroy(), resolve()));
      res.on("close", () => (stream.destroy(), resolve()));
      stream.pipe(res);
    });
  }

  /** Where a new terminal starts: the folder of `p` (an app path, "@<id>/…" for outside folders), else the notes folder. */
  function cwdFor(p: unknown): string {
    const where = typeof p === "string" ? p : "";
    const o = parseOutsidePath(where);
    if (o) return terminalCwd(outside().store(o.id).root, o.rel);
    // An outside folder itself ("@<id>" or "@<id>/"): its top.
    const top = /^@([0-9a-f]{8})\/?$/.exec(where);
    if (top) return outside().store(top[1]).root;
    const r = ctx.runtime();
    if (!r) return process.env.HOME ?? process.env.USERPROFILE ?? process.cwd();
    return terminalCwd(r.store.root, where);
  }

  /** Where a RemoteVnV run for the test file `p` (an app path) starts, and its script. */
  async function testRunFor(p: unknown, script: unknown): Promise<TestRunPlace> {
    const t = target(typeof p === "string" ? p : "");
    let file: string;
    try {
      file = t.store.resolve(t.rel);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    return testRunPlace({ root: t.store.root, file, wanted: typeof script === "string" ? script.slice(0, 1000) : "", listed: async () => (await t.store.files()).map((f) => f.path) });
  }

  function outside(): OutsideFolders {
    const o = ctx.outside?.();
    if (!o) throw new HttpError(403, "Outside folders are only available in Notes on your own computer, not over the network.");
    return o;
  }

  function viewer(): ViewerFiles {
    const v = ctx.viewer?.();
    if (!v) throw new HttpError(403, "The image and PDF viewers are only available in Notes on your own computer, not over the network.");
    return v;
  }

  /** Where a request path lives: the notes folder, or an outside folder ("@<id>/<path>"). */
  function target(p: string): { store: NoteStore; rel: string; prefix: string } {
    const o = parseOutsidePath(p);
    if (!o) return { store: rt().store, rel: p, prefix: "" };
    return { store: outside().store(o.id), rel: o.rel, prefix: `@${o.id}/` };
  }

  /** Pinned or hand-ordered notes that moved keep their place (or leave it, when they moved to the other mode). */
  async function followOrder(store: NoteStore, moved: [string, string][]): Promise<void> {
    const to = new Map(moved);
    if (!moved.some(([o]) => isNotePath(o))) return;
    for (const mode of MODES) {
      const o = await store.readOrder(mode);
      const prefix = `${MODE_FOLDER[mode]}/`;
      let changed = false;
      const follow = (list: string[]) =>
        list.flatMap((rel) => {
          const n = to.get(prefix + rel);
          if (n === undefined) return [rel];
          changed = true;
          return n.startsWith(prefix) ? [n.slice(prefix.length)] : [];
        });
      const next = { pinned: follow(o.pinned), order: follow(o.order) };
      if (changed) {
        await store.writeOrder(mode, next);
        broadcast({ type: "order-changed" });
      }
    }
  }

  /** Find in files: where to look. "home"/"work" (that mode's folder) or "@<id>" (an outside folder). */
  async function grepScope(scope: string): Promise<{ store: NoteStore; prefix: string; paths: string[] }> {
    if (scope.startsWith("@")) {
      const o = parseOutsidePath(`${scope}/x`);
      if (!o) throw new HttpError(400, "Unknown folder");
      const store = outside().store(o.id);
      return { store, prefix: `@${o.id}/`, paths: (await store.files()).map((f) => f.path) };
    }
    if (!isMode(scope)) throw new HttpError(400, 'in must be "home", "work" or "@<id>"');
    const store = rt().store;
    return { store, prefix: "", paths: (await store.files()).map((f) => f.path).filter((p) => inMode(p, scope)) };
  }

  function grepOptions(o: { regex?: unknown; case?: unknown; word?: unknown }): GrepOptions {
    const on = (v: unknown) => v === true || v === "1";
    return { regex: on(o.regex), caseSensitive: on(o.case), wholeWord: on(o.word) };
  }

  /** Optional ?mode=home|work filter. */
  function modeParam(url: URL): Mode | null {
    const m = url.searchParams.get("mode");
    if (m === null || m === "") return null;
    if (!isMode(m)) throw new HttpError(400, 'mode must be "home" or "work"');
    return m;
  }

  /**
   * The app's own header (the CSRF check): every change needs it, and so do the GETs that make
   * this computer fetch something from the internet, which another site could otherwise start
   * with an <img> or a link. Never on a GET an <audio>, <img> or download link asks for.
   */
  function needAppHeader(req: http.IncomingMessage): void {
    if (req.headers["x-notes-app"] !== "1") throw new HttpError(403, "Missing X-Notes-App header");
  }

  async function api(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? "GET";
    const route = `${method} ${url.pathname}`;
    // HEAD is a read, like GET: its only routes are the three audio files' (a media element asks, and
    // can't add a header), and they go through sendFile, which changes nothing. Keep it that way.
    if (method !== "GET" && method !== "HEAD") needAppHeader(req);

    switch (route) {
      case "GET /api/info":
        return send(res, 200, ctx.info());
      case "GET /api/diagnostics": {
        const m = process.memoryUsage();
        const r = ctx.runtime();
        return send(res, 200, {
          server: {
            version: ctx.info().version,
            build: ctx.info().build,
            node: process.version,
            platform: `${process.platform} ${process.arch}`,
            uptimeSeconds: Math.round(process.uptime()),
            rssMB: Math.round(m.rss / 1048576),
            heapUsedMB: Math.round(m.heapUsed / 1048576),
          },
          folder: r?.diagnostics?.() ?? null,
          timings: timings.summary(),
          log: { file: logFile(), recent: tail(40) },
        });
      }
      case "POST /api/log": {
        // Errors in the web page, so a broken window leaves a trace (server/log.ts).
        const body = await readJson<{ kind?: unknown; message?: unknown; stack?: unknown; where?: unknown }>(req);
        if (!pageErrors.allow()) return send(res, 200, { ok: true, logged: false });
        const str = (v: unknown, max: number) => (typeof v === "string" ? v : "").slice(0, max);
        const kind = str(body.kind, 40) || "error";
        const where = str(body.where, 300);
        const stack = str(body.stack, 4000);
        ctx.pageError?.(`${kind}: ${str(body.message, 1000)}${where ? ` (${where})` : ""}${stack ? `\n${stack}` : ""}`);
        return send(res, 200, { ok: true, logged: true });
      }
      case "GET /api/status":
        return send(res, 200, rt().status());
      case "GET /api/notes": {
        const mode = modeParam(url);
        const all = await rt().store.list();
        return send(res, 200, mode ? all.filter((n) => inMode(n.path, mode)) : all, { revalidate: true });
      }
      case "GET /api/files": {
        // Notes plus text/code files (IDE mode), sorted by path.
        const mode = modeParam(url);
        const all = await rt().store.files();
        return send(res, 200, mode ? all.filter((n) => inMode(n.path, mode)) : all);
      }
      case "GET /api/order": {
        // Pinned notes and hand-made sidebar order for a mode (paths inside the mode folder).
        return send(res, 200, await rt().store.readOrder(modeParam(url) ?? "home"));
      }
      case "PUT /api/order": {
        const body = await readJson<{ mode?: string; pinned?: unknown; order?: unknown }>(req);
        const mode = body.mode ?? "home";
        if (!isMode(mode)) throw new HttpError(400, 'mode must be "home" or "work"');
        const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
        const r = rt();
        const saved = await r.store.writeOrder(mode, { pinned: list(body.pinned), order: list(body.order) });
        r.saved([]);
        broadcast({ type: "order-changed" });
        return send(res, 200, saved);
      }
      case "GET /api/folders": {
        // Folders, including empty ones (IDE mode's tree shows them).
        const mode = modeParam(url);
        const all = await rt().store.folders();
        return send(res, 200, mode ? all.filter((p) => inMode(`${p}/x`, mode)) : all);
      }
      case "POST /api/folders": {
        const body = await readJson<{ path?: string }>(req);
        const t = target(String(body.path ?? ""));
        if (t.prefix) {
          const made = await t.store.createFolder(t.rel);
          broadcast({ type: "notes-changed" });
          return send(res, 201, { path: t.prefix + made });
        }
        const r = rt();
        const folder = await r.store.createFolder(String(body.path ?? ""));
        r.saved([]);
        broadcast({ type: "notes-changed" });
        return send(res, 201, { path: folder });
      }
      case "GET /api/terminal": {
        const t = terminals();
        return send(res, 200, { shells: t.shells(), sessions: t.list() });
      }
      case "POST /api/terminal": {
        const t = terminals();
        const body = await readJson<{ shell?: string; path?: string; cols?: number; rows?: number }>(req);
        try {
          return send(res, 201, t.create({ shell: body.shell, cwd: cwdFor(body.path), cols: body.cols, rows: body.rows }));
        } catch (err) {
          throw new HttpError(400, (err as Error).message);
        }
      }
      case "POST /api/terminal/ticket": {
        const t = terminals();
        const body = await readJson<{ id?: string }>(req);
        try {
          return send(res, 200, { ticket: t.ticket(String(body.id ?? "")) });
        } catch (err) {
          throw new HttpError(404, (err as Error).message);
        }
      }
      case "DELETE /api/terminal": {
        terminals().close(url.searchParams.get("id") ?? "");
        return send(res, 200, { ok: true });
      }
      case "GET /api/testrun": {
        // RemoteVnV runs happen in a terminal: desktop only, like it.
        terminals();
        const place = await testRunFor(url.searchParams.get("path"), url.searchParams.get("script"));
        const body: TestRunInfoDto = { cwd: place.cwd, script: place.script ? scriptArg(place.cwd, place.script) : null };
        return send(res, 200, body);
      }
      case "POST /api/testrun": {
        const t = terminals();
        const body = await readJson<{ path?: string; script?: string; product?: string; test?: string; flags?: string; shell?: string; cols?: number; rows?: number }>(req);
        const run = { product: String(body.product ?? ""), test: String(body.test ?? ""), flags: String(body.flags ?? "") };
        const problem = runProblem(run);
        if (problem) throw new HttpError(400, problem);
        const place = await testRunFor(body.path, body.script);
        if (!place.script) throw new HttpError(400, `RemoteVnV.sh wasn't found in ${place.cwd}. Say where it is in Settings, under IDE mode.`);
        const command = testRunCommand({ cwd: place.cwd, script: place.script }, run);
        try {
          const session = t.create({ shell: body.shell, cwd: place.cwd, cols: body.cols, rows: body.rows, run: { command, label: `rv ${run.test.trim()}`.slice(0, 60) } });
          log("testrun", `${run.product.trim()} ${run.test.trim()} in ${place.cwd}`);
          const out: TestRunDto = { ...session, command };
          return send(res, 201, out);
        } catch (err) {
          throw new HttpError(400, (err as Error).message);
        }
      }
      case "GET /api/lsp": {
        // IDE mode's Comprehensive level: which languages have a server on this computer,
        // and the folders they can work in (so the page can turn file: addresses into its paths).
        const l = lsp();
        const o = parseOutsidePath(url.searchParams.get("path") ?? "");
        const r = ctx.runtime();
        const roots: LspRootDto[] = [];
        if (r) roots.push({ prefix: "", uri: folderUri(r.store.root) });
        for (const f of ctx.outside?.()?.list() ?? []) roots.push({ prefix: `@${f.id}/`, uri: folderUri(f.path) });
        const body: LspInfoDto = { servers: l.servers(o ? outside().store(o.id).root : (r?.store.root ?? null)), roots };
        return send(res, 200, body);
      }
      case "POST /api/lsp": {
        const l = lsp();
        const body = await readJson<{ kind?: unknown; path?: unknown }>(req);
        if (!isLspKind(body.kind)) throw new HttpError(400, "Unknown language.");
        const o = parseOutsidePath(typeof body.path === "string" ? body.path : "");
        // An outside folder is the owner's own project: clangd may keep its index there.
        // In the notes folder it may not (sync would commit it).
        const root = o ? outside().store(o.id).root : rt().store.root;
        return send(res, 201, l.create({ kind: body.kind, root, prefix: o ? `@${o.id}/` : "", indexInProject: !!o }));
      }
      case "DELETE /api/lsp":
        lsp().close(url.searchParams.get("id") ?? "");
        return send(res, 200, { ok: true });
      case "GET /api/lsp/log":
        needAppHeader(req);
        return send(res, 200, { lines: lsp().logOf(url.searchParams.get("id") ?? "") });
      case "GET /api/lsp/file":
        // A file a language server pointed at (a system header, an installed package), read-only.
        needAppHeader(req);
        return send(res, 200, await lsp().readFile(url.searchParams.get("id") ?? "", url.searchParams.get("uri") ?? ""));
      case "POST /api/lsp/lines": {
        const body = await readJson<{ id?: unknown; items?: unknown }>(req);
        const items = (Array.isArray(body.items) ? body.items : [])
          .filter((i): i is { uri: string; line: number } => !!i && typeof (i as { uri?: unknown }).uri === "string" && Number.isInteger((i as { line?: unknown }).line))
          .map((i) => ({ uri: i.uri, line: Math.max(0, i.line) }));
        return send(res, 200, { lines: await lsp().lines(String(body.id ?? ""), items) });
      }
      case "GET /api/music": {
        // Made once per version; unchanged since the page's copy: 304, nothing sent.
        const { version, body } = music().listJson();
        const etag = `"music-${version}"`;
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304, { ETag: etag, "Cache-Control": "no-cache" });
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-cache", ETag: etag });
        res.end(body);
        return;
      }
      case "POST /api/music/keys": {
        // A window's music keys, made system-wide (Windows). Empty keys = this window wants none.
        music();
        const body = await readJson<{ client?: unknown; keys?: unknown; playing?: unknown; used?: unknown }>(req);
        if (typeof body.client !== "string" || !/^[\w-]{8,64}$/.test(body.client)) throw new HttpError(400, "client is required");
        const keys: Record<string, string> = {};
        if (body.keys && typeof body.keys === "object") {
          for (const [command, stroke] of Object.entries(body.keys as Record<string, unknown>)) {
            if ((MUSIC_KEY_COMMANDS as readonly string[]).includes(command) && typeof stroke === "string" && stroke.length < 40) keys[command] = stroke;
          }
        }
        const gk = ctx.globalKeys?.();
        if (!gk?.available) return send(res, 200, { available: false, active: false, taken: [], unsupported: [] });
        return send(res, 200, { available: true, ...(await gk.claim(body.client, keys, body.playing === true, body.used === true)) });
      }
      case "POST /api/system-volume": {
        // A window that's playing asks for the computer's volume to be watched (watch: false when it stops).
        const sv = ctx.systemVolume?.();
        if (!sv) throw new HttpError(403, "Only on the computer Notes runs on.");
        const body = await readJson<{ client?: unknown; watch?: unknown }>(req);
        if (typeof body.client !== "string" || !/^[\w-]{8,64}$/.test(body.client)) throw new HttpError(400, "client is required");
        if (!sv.available) return send(res, 200, { available: false, silent: null });
        return send(res, 200, { available: true, silent: sv.watch(body.client, body.watch === true) });
      }
      case "POST /api/music/rescan": {
        const m = music();
        void m.rescan(true);
        return send(res, 200, m.list());
      }
      case "POST /api/music/tags": {
        const m = music();
        const { edits } = await readJson<{ edits?: unknown }>(req);
        if (!Array.isArray(edits) || !edits.length || edits.length > 5000) throw new HttpError(400, "Which songs, and what to change?");
        return send(res, 200, await m.editTags(edits as { id: string; tags: MusicTagEdit }[]));
      }
      case "POST /api/music/hide": {
        const m = music();
        const { ids } = await readJson<{ ids?: unknown }>(req);
        if (!Array.isArray(ids) || !ids.length || ids.length > 100_000 || !ids.every((i) => typeof i === "string")) throw new HttpError(400, "Which songs?");
        const hidden = m.hide(ids as string[]);
        return send(res, 200, { hidden, version: m.list().version });
      }
      case "POST /api/music/unhide": {
        const m = music();
        m.showHidden();
        return send(res, 200, { hidden: 0, version: m.list().version });
      }
      case "GET /api/music/genres": {
        // Kept in the notes repo; read the first time a page asks. 304 when the page has this version.
        const { version, body } = await musicGenres().listJson();
        const etag = `"genres-${version}"`;
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304, { ETag: etag, "Cache-Control": "no-cache" });
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-cache", ETag: etag });
        res.end(body);
        return;
      }
      case "PUT /api/music/genres": {
        const g = musicGenres();
        const { artists } = await readJson<{ artists?: unknown }>(req);
        return send(res, 200, await g.set(artists));
      }
      case "GET /api/music/file":
      case "HEAD /api/music/file": {
        const file = music().file(url.searchParams.get("id") ?? "");
        const type = file && audioType(file);
        if (!file || !type) throw new HttpError(404, "No such track. Rescan the music folder.");
        return await sendFile(req, res, file, type);
      }
      case "GET /api/music/cover": {
        const cover = await music().cover(url.searchParams.get("id") ?? "");
        if (!cover) throw new HttpError(404, "No picture for that track.");
        // With a token in the address (&v=, MusicLibrary.coverVersion: it changes when pictures may have), a page can
        // keep the picture for good, as audiobook covers are. Without one: an hour, as before. Each request that
        // does arrive reads the picture out of the song's file again.
        res.writeHead(200, { "Content-Type": cover.mime, "Cache-Control": url.searchParams.has("v") ? "private, max-age=31536000, immutable" : "private, max-age=3600", "X-Content-Type-Options": "nosniff" });
        res.end(cover.data);
        return;
      }
      // --- podcasts (desktop only) ---
      case "GET /api/podcasts": {
        const { version, body } = podcasts().listJson();
        const etag = `"podcasts-${version}"`;
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304, { ETag: etag, "Cache-Control": "no-cache" });
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-cache", ETag: etag });
        res.end(body);
        return;
      }
      case "GET /api/podcasts/feed": {
        // Reads any feed address given: only for the app's own pages (see needAppHeader).
        const p = podcasts();
        needAppHeader(req);
        return send(res, 200, await p.feed(url.searchParams.get("url") ?? ""));
      }
      case "GET /api/podcasts/notes":
        return send(res, 200, await podcasts().notes(url.searchParams.get("id") ?? ""));
      case "POST /api/podcasts/subscribe": {
        const body = await readJson<{ url?: unknown; image?: unknown }>(req);
        if (typeof body.url !== "string") throw new HttpError(400, "url is required");
        return send(res, 200, await podcasts().subscribe(body.url, typeof body.image === "string" ? body.image : undefined));
      }
      case "POST /api/podcasts/unsubscribe": {
        const body = await readJson<{ url?: unknown }>(req);
        if (typeof body.url !== "string") throw new HttpError(400, "url is required");
        await podcasts().unsubscribe(body.url);
        return send(res, 200, { ok: true });
      }
      case "POST /api/podcasts/auto-download": {
        const body = await readJson<{ url?: unknown; on?: unknown }>(req);
        if (typeof body.url !== "string") throw new HttpError(400, "url is required");
        await podcasts().setAutoDownload(body.url, body.on === true);
        return send(res, 200, { ok: true });
      }
      case "POST /api/podcasts/refresh": {
        const body = await readJson<{ url?: unknown }>(req);
        const p = podcasts();
        // One podcast: answered once it's read. All of them: at once (podcasts-changed says when they're done).
        if (typeof body.url === "string" && body.url) await p.refresh(body.url);
        else void p.refresh();
        return send(res, 200, { ok: true });
      }
      case "PUT /api/podcasts/progress": {
        const body = await readJson<{ id?: unknown; pos?: unknown; dur?: unknown; played?: unknown }>(req);
        if (typeof body.id !== "string" || !body.id) throw new HttpError(400, "id is required");
        return send(
          res,
          200,
          podcasts().setProgress(body.id, {
            pos: typeof body.pos === "number" ? body.pos : undefined,
            dur: typeof body.dur === "number" ? body.dur : undefined,
            played: typeof body.played === "boolean" ? body.played : undefined,
          }),
        );
      }
      case "POST /api/podcasts/played": {
        const body = await readJson<{ ids?: unknown; played?: unknown }>(req);
        if (!Array.isArray(body.ids)) throw new HttpError(400, "ids is required");
        podcasts().markPlayed(body.ids.filter((x): x is string => typeof x === "string").slice(0, 10_000), body.played !== false);
        return send(res, 200, { ok: true });
      }
      case "PUT /api/podcasts/queue": {
        const body = await readJson<{ ids?: unknown }>(req);
        if (!Array.isArray(body.ids)) throw new HttpError(400, "ids is required");
        return send(res, 200, { queue: podcasts().setQueue(body.ids.filter((x): x is string => typeof x === "string").slice(0, 5000)) });
      }
      case "POST /api/podcasts/download": {
        const body = await readJson<{ id?: unknown }>(req);
        if (typeof body.id !== "string") throw new HttpError(400, "id is required");
        await podcasts().download(body.id);
        return send(res, 200, { ok: true });
      }
      case "DELETE /api/podcasts/download": {
        await podcasts().deleteDownload(url.searchParams.get("id") ?? "");
        return send(res, 200, { ok: true });
      }
      case "GET /api/podcasts/file":
      case "HEAD /api/podcasts/file": {
        const d = podcasts().downloaded(url.searchParams.get("id") ?? "");
        if (!d) throw new HttpError(404, "That episode isn't downloaded.");
        return await sendFile(req, res, d.file, d.type, "That download is gone. Download the episode again.");
      }
      // The directory: these ask Apple's servers, so they too are only for the app's own pages.
      case "GET /api/podcasts/search": {
        const p = podcasts();
        needAppHeader(req);
        return send(res, 200, await p.search(url.searchParams.get("q") ?? "", url.searchParams.get("country") ?? ""));
      }
      case "GET /api/podcasts/top": {
        const p = podcasts();
        needAppHeader(req);
        const g = Number(url.searchParams.get("genre") ?? 0);
        return send(res, 200, await p.top(Number.isInteger(g) && g > 0 ? g : null, url.searchParams.get("country") ?? ""));
      }
      case "GET /api/podcasts/art": {
        const s = Number(url.searchParams.get("s") ?? 0);
        const art = await podcasts().art(url.searchParams.get("u") ?? "", [100, 200, 300, 600].includes(s) ? s : 0);
        res.writeHead(200, { "Content-Type": art.mime, "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff" });
        res.end(art.data);
        return;
      }
      case "POST /api/podcasts/import": {
        const body = await readJson<{ opml?: unknown }>(req);
        if (typeof body.opml !== "string") throw new HttpError(400, "opml is required");
        return send(res, 200, await podcasts().importOpml(body.opml));
      }
      case "GET /api/podcasts/export": {
        const xml = podcasts().exportOpml();
        res.writeHead(200, { "Content-Type": "text/x-opml; charset=utf-8", "Content-Disposition": 'attachment; filename="podcasts.opml"', "Cache-Control": "no-store" });
        res.end(xml);
        return;
      }
      // --- audiobooks (desktop only) ---
      case "GET /api/audiobooks": {
        const { version, body } = (await audiobooks()).listJson();
        const etag = `"audiobooks-${version}"`;
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304, { ETag: etag, "Cache-Control": "no-cache" });
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-cache", ETag: etag });
        res.end(body);
        return;
      }
      case "PUT /api/audiobooks/folders": {
        const a = await audiobooks();
        const body = await readJson<{ folders?: unknown }>(req);
        await a.setFolders(validateMusicFolders(body.folders, a.folderPaths, "Audiobook"));
        return send(res, 200, a.list());
      }
      case "POST /api/audiobooks/rescan": {
        const a = await audiobooks();
        void a.rescan();
        return send(res, 200, a.list());
      }
      case "PUT /api/audiobooks/progress": {
        const a = await audiobooks();
        const body = await readJson<{ id?: unknown; part?: unknown; pos?: unknown; finished?: unknown }>(req);
        if (typeof body.id !== "string" || !body.id) throw new HttpError(400, "id is required");
        return send(
          res,
          200,
          a.setProgress(body.id, {
            part: typeof body.part === "number" ? body.part : undefined,
            pos: typeof body.pos === "number" ? body.pos : undefined,
            finished: typeof body.finished === "boolean" ? body.finished : undefined,
          }),
        );
      }
      case "GET /api/audiobooks/file":
      case "HEAD /api/audiobooks/file": {
        const file = (await audiobooks()).file(url.searchParams.get("id") ?? "", Number(url.searchParams.get("part") ?? "0"));
        const type = file && audioType(file);
        if (!file || !type) throw new HttpError(404, "No such book. Rescan the audiobook folders.");
        return await sendFile(req, res, file, type, "That file is gone. Rescan the audiobook folders.");
      }
      case "GET /api/audiobooks/cover": {
        const cover = await (await audiobooks()).cover(url.searchParams.get("id") ?? "");
        if (!cover) throw new HttpError(404, "No picture for that book.");
        // The address carries a token that changes with the picture (AudiobookDto.cover), so pages can keep it.
        res.writeHead(200, { "Content-Type": cover.mime, "Cache-Control": url.searchParams.has("v") ? "private, max-age=31536000, immutable" : "private, max-age=3600", "X-Content-Type-Options": "nosniff" });
        res.end(cover.data);
        return;
      }
      case "GET /api/jama/item": {
        // It makes this computer ask Jama for something: only the app's own page may.
        needAppHeader(req);
        const j = ctx.jama?.();
        if (!j) throw new HttpError(404, "Not found");
        const id = url.searchParams.get("id") ?? "";
        try {
          const item = await j.item(id);
          if (!item) throw new HttpError(404, `Jama has no item ${id}.`);
          return send(res, 200, item);
        } catch (err) {
          if (err instanceof JamaError) throw new HttpError(err.status, err.message);
          throw err;
        }
      }
      case "GET /api/jama/view":
      case "GET /api/jama/list":
      case "GET /api/jama/search": {
        // These make this computer ask Jama for something: only the app's own page may.
        needAppHeader(req);
        const jr = ctx.jamaReader?.();
        if (!jr) throw new HttpError(404, "Not found");
        const fresh = url.searchParams.get("fresh") === "1";
        try {
          if (route === "GET /api/jama/view") return send(res, 200, await jr.view(url.searchParams.get("id") ?? "", fresh));
          if (route === "GET /api/jama/search") return send(res, 200, await jr.search(url.searchParams.get("q") ?? "", fresh));
          const kind = url.searchParams.get("kind");
          if (kind !== "path" && kind !== "children" && kind !== "upstream" && kind !== "downstream" && kind !== "projects" && kind !== "roots") throw new HttpError(400, 'kind must be "path", "children", "upstream", "downstream", "projects" or "roots"');
          return send(res, 200, await jr.list(Number(url.searchParams.get("id") ?? NaN), kind, Number(url.searchParams.get("startAt") ?? 0), fresh));
        } catch (err) {
          if (err instanceof JamaError) throw new HttpError(err.status, err.message);
          throw err;
        }
      }
      case "GET /api/jama/file": {
        // A picture in an item's text. Like the routes above it makes this computer ask Jama for something,
        // so it needs the app's header too: the page fetches the bytes itself and shows them from memory
        // (an <img> pointed here couldn't carry the header, and nor could another site's). The reader only
        // ever asks the Jama site itself, and only passes on what really is a picture.
        needAppHeader(req);
        const jr = ctx.jamaReader?.();
        if (!jr) throw new HttpError(404, "Not found");
        try {
          const f = await jr.file(url.searchParams.get("u") ?? "");
          res.writeHead(200, {
            "Content-Type": f.mime,
            "Content-Length": f.data.length,
            // The browser may keep it a day, unless what's read from Jama isn't to be kept on this computer.
            "Cache-Control": jr.onDisk ? "private, max-age=86400" : "no-store",
            "X-Content-Type-Options": "nosniff",
            // An SVG opened by its address mustn't be able to run anything.
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
          });
          res.end(f.data);
          return;
        } catch (err) {
          if (err instanceof JamaError) throw new HttpError(err.status, err.message);
          throw err;
        }
      }
      case "POST /api/jama/test": {
        const j = ctx.jama?.();
        if (!j) throw new HttpError(404, "Not found");
        const body = await readJson<{ url?: string; clientId?: string; secret?: string }>(req);
        const testUrl = body.url === undefined ? undefined : validateJamaUrl(body.url);
        const secret = typeof body.secret === "string" && body.secret.trim() ? body.secret.trim() : undefined;
        // Never send the saved secret to an address other than the saved one.
        if (testUrl !== undefined && testUrl !== (ctx.jamaUrl?.() ?? "") && !secret) throw new HttpError(400, "Enter the client secret again to test a different Jama address.");
        try {
          return send(res, 200, { message: await j.test({ url: testUrl, clientId: typeof body.clientId === "string" ? body.clientId.trim() : undefined, secret }) });
        } catch (err) {
          if (err instanceof JamaError) throw new HttpError(err.status, err.message);
          throw err;
        }
      }
      case "GET /api/dictation/config":
      case "PUT /api/dictation/config": {
        const d = ctx.dictation?.();
        if (!d || !ctx.dictationSettings) throw new HttpError(403, "Dictation with Whisper works on the computer running Notes only.");
        try {
          const cfg = route === "PUT /api/dictation/config" ? ctx.dictationSettings.set(await readJson<Partial<DictationConfigDto>>(req)) : ctx.dictationSettings.get();
          return send(res, 200, { ...cfg, problem: d.problem() });
        } catch (err) {
          if (err instanceof DictationError) throw new HttpError(err.status, err.message);
          throw err;
        }
      }
      case "POST /api/dictation/transcribe": {
        // A piece of 16 kHz mono WAV (the page records and encodes it); ?lang= overrides the language.
        const d = ctx.dictation?.();
        if (!d) throw new HttpError(403, "Dictation with Whisper works on the computer running Notes only.");
        const LIMIT = 200 * 1024 * 1024; // about 100 minutes at 16 kHz
        if (Number(req.headers["content-length"] ?? 0) > LIMIT) {
          req.resume();
          throw new HttpError(413, "That piece of audio is too long.");
        }
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += (chunk as Buffer).length;
          if (size <= LIMIT) chunks.push(chunk as Buffer);
        }
        if (size > LIMIT) throw new HttpError(413, "That piece of audio is too long.");
        // The window closed (or gave up) before its answer: don't transcribe for nobody.
        const gone = new AbortController();
        res.on("close", () => {
          if (!res.writableEnded) gone.abort();
        });
        try {
          return send(res, 200, await d.transcribe(Buffer.concat(chunks), url.searchParams.get("lang") ?? undefined, gone.signal));
        } catch (err) {
          if (err instanceof DictationError) throw new HttpError(err.status, err.message);
          throw err;
        }
      }
      case "GET /api/confluence/account": {
        if (!ctx.confluenceAccount) throw new HttpError(404, "Not found");
        return send(res, 200, await ctx.confluenceAccount.get());
      }
      case "PUT /api/confluence/account": {
        if (!ctx.confluenceAccount) throw new HttpError(404, "Not found");
        const body = await readJson<{ url?: unknown; email?: unknown; token?: unknown }>(req);
        try {
          const name = await ctx.confluenceAccount.set(body);
          return send(res, 200, { ...(await ctx.confluenceAccount.get()), name });
        } catch (err) {
          if (err instanceof ConfluenceError) throw new HttpError(err.status, err.message);
          throw err;
        }
      }
      case "GET /api/confluence/status":
      case "POST /api/confluence/link":
      case "POST /api/confluence/unlink":
      case "POST /api/confluence/sync": {
        const c = ctx.confluence?.();
        if (!c) throw new HttpError(404, "Not found");
        const body = req.method === "POST" ? await readJson<{ path?: unknown; url?: unknown; start?: unknown; resolve?: unknown }>(req) : {};
        const p = String((req.method === "POST" ? body.path : url.searchParams.get("path")) ?? "");
        if (!p || p.startsWith("@") || !isNotePath(p) || p.split(/[\\/]/).includes("..") || /^([a-z]:|[\\/])/i.test(p)) throw new HttpError(400, "path must be a note");
        rt();
        try {
          if (route === "GET /api/confluence/status") return send(res, 200, c.status(p) ?? { path: p, state: "unlinked", message: "", webUrl: "", at: 0 });
          if (route === "POST /api/confluence/unlink") {
            await c.unlink(p);
            return send(res, 200, { path: p, state: "unlinked", message: "", webUrl: "", at: Date.now() });
          }
          if (route === "POST /api/confluence/link") {
            if (typeof body.url !== "string" || !body.url.trim()) throw new HttpError(400, "url is required");
            if (body.start !== "page" && body.start !== "note") throw new HttpError(400, 'start must be "page" or "note"');
            return send(res, 200, await c.link(p, body.url.trim(), body.start));
          }
          const resolve = body.resolve === "page" || body.resolve === "note" ? body.resolve : undefined;
          return send(res, 200, await c.sync(p, resolve));
        } catch (err) {
          if (err instanceof ConfluenceError) throw new HttpError(err.status, err.message);
          throw err;
        }
      }
      case "GET /api/outside":
        return send(res, 200, outside().list());
      case "GET /api/grep": {
        // Find in files (IDE mode). Capped by matches and time so a huge folder can't hold the server up.
        const opts = grepOptions({ regex: url.searchParams.get("regex"), case: url.searchParams.get("case"), word: url.searchParams.get("word") });
        const re = buildPattern(url.searchParams.get("q") ?? "", opts);
        if (typeof re === "string") throw new HttpError(400, re);
        const { store, prefix, paths } = await grepScope(url.searchParams.get("in") ?? "home");
        const MAX = 2000;
        const deadline = performance.now() + 3000;
        // Several files at once (the disk answers faster that way); text read before is kept in memory.
        // Files are taken in path order, so a capped result is always the first matches by path.
        const found: (LineMatch[] | undefined)[] = [];
        let count = 0;
        let stopped = false;
        let searched = 0;
        // One look over the whole text first: most files don't match, and splitting them into lines costs more.
        const any = new RegExp(re.source, re.flags.replace("g", "") + "m");
        let next = 0;
        const worker = async () => {
          while (next < paths.length) {
            if (count >= MAX || performance.now() > deadline) {
              stopped = true;
              return;
            }
            const i = next++;
            const text = await store.searchText(paths[i]);
            if (text === null) continue;
            searched++;
            if (!any.test(text)) continue;
            const matches = findInText(text, re, 200);
            if (!matches.length) continue;
            found[i] = matches;
            count += matches.length;
          }
        };
        await Promise.all(Array.from({ length: Math.min(16, paths.length) }, worker));
        const files: { path: string; matches: LineMatch[] }[] = [];
        let total = 0;
        let truncated = stopped && next < paths.length;
        for (let i = 0; i < found.length; i++) {
          const m = found[i];
          if (!m) continue;
          if (total + m.length > MAX) {
            truncated = true;
            if (total < MAX) files.push({ path: prefix + paths[i], matches: m.slice(0, MAX - total) });
            total = MAX;
            break;
          }
          total += m.length;
          files.push({ path: prefix + paths[i], matches: m });
        }
        return send(res, 200, { files, total, truncated, searched });
      }
      case "POST /api/replace": {
        // Replace in files: each file read fresh and written through the normal save path (with its hash).
        const body = await readJson<{ in?: string; q?: string; replace?: string; regex?: boolean; case?: boolean; word?: boolean; paths?: unknown }>(req);
        const opts = grepOptions(body);
        const re = buildPattern(String(body.q ?? ""), opts);
        if (typeof re === "string") throw new HttpError(400, re);
        if (typeof body.replace !== "string") throw new HttpError(400, "replace is required");
        const { store, prefix, paths } = await grepScope(String(body.in ?? "home"));
        const only = Array.isArray(body.paths) ? new Set(body.paths.filter((p): p is string => typeof p === "string")) : null;
        const changed: { path: string; count: number }[] = [];
        for (const rel of paths) {
          if (only && !only.has(prefix + rel)) continue;
          const cur = await store.read(rel).catch(() => null);
          if (!cur) continue;
          const out = replaceInText(cur.text, re, body.replace, !!opts.regex);
          if (!out.count) continue;
          const result = await store.write(rel, out.text, cur.hash);
          changed.push({ path: prefix + rel, count: out.count });
          broadcast({ type: "note-changed", path: prefix + (result.path ?? rel), hash: result.hash });
        }
        if (changed.length) {
          if (!prefix) rt().saved(changed.map((c) => c.path));
          broadcast({ type: "notes-changed" });
        }
        return send(res, 200, { changed, total: changed.reduce((a, c) => a + c.count, 0) });
      }
      case "POST /api/move": {
        // Rename or move a file or folder (IDE mode's tree). Both paths in the same place: the notes folder or one outside folder.
        const body = await readJson<{ from?: string; to?: string }>(req);
        const a = target(String(body.from ?? ""));
        const b = target(String(body.to ?? ""));
        if (a.prefix !== b.prefix) throw new HttpError(400, "Files can only move within the same folder tree.");
        if (!a.prefix && MODES.some((m) => MODE_FOLDER[m].toLowerCase() === a.rel.replace(/\/+$/, "").toLowerCase())) {
          throw new HttpError(400, `The ${MODE_FOLDER[modeOf(a.rel + "/x")]} folder itself can't be renamed or moved.`);
        }
        const moved = await a.store.move(a.rel, b.rel);
        if (a.prefix) {
          broadcast({ type: "notes-changed" });
        } else {
          const r = rt();
          await followOrder(r.store, moved);
          r.saved(moved.map(([, n]) => n));
          broadcast({ type: "notes-changed" });
        }
        return send(res, 200, { moved: moved.map(([o, n]) => [a.prefix + o, a.prefix + n]) });
      }
      // The image and PDF viewer modes: any folder on this computer, read-only, pictures and PDFs only.
      // Both need the app's header, so no other site's page can ask (an <img> can't send it): the
      // viewers fetch the bytes themselves.
      case "GET /api/viewer/list": {
        needAppHeader(req);
        const kind = url.searchParams.get("kind");
        if (!isViewerKind(kind)) throw new HttpError(400, 'kind must be "images" or "pdf"');
        return send(res, 200, await viewer().list(url.searchParams.get("path"), kind, url.searchParams.get("only") === "dirs"));
      }
      case "GET /api/viewer/file": {
        needAppHeader(req);
        const { file, type } = await viewer().file(url.searchParams.get("path") ?? "");
        return await sendFile(req, res, file, type, "That file is gone.");
      }
      case "GET /api/outside/browse":
        outside(); // local only, like everything else about outside folders
        return send(res, 200, browseFolders(url.searchParams.get("path")));
      case "POST /api/outside": {
        const body = await readJson<{ path?: string }>(req);
        return send(res, 201, outside().add(String(body.path ?? "")));
      }
      case "DELETE /api/outside": {
        outside().remove(url.searchParams.get("id") ?? "");
        return send(res, 200, { ok: true });
      }
      case "GET /api/outside/files": {
        const id = url.searchParams.get("id") ?? "";
        const files = await outside().store(id).files();
        return send(res, 200, files.map((f) => ({ ...f, path: `@${id}/${f.path}` })));
      }
      case "GET /api/outside/git":
        return send(res, 200, await outside().gitStatus(url.searchParams.get("id") ?? ""));
      case "POST /api/outside/git/commit": {
        const body = await readJson<{ id?: string; message?: string; paths?: unknown }>(req);
        const id = String(body.id ?? "");
        const rels = (Array.isArray(body.paths) ? body.paths : []).map((p) => {
          const o = parseOutsidePath(String(p));
          if (!o || o.id !== id) throw new HttpError(400, `Not a file in that folder: ${String(p)}`);
          return o.rel;
        });
        const commit = await outside().commit(id, String(body.message ?? ""), rels);
        return send(res, 200, { commit, status: await outside().gitStatus(id) });
      }
      case "POST /api/outside/git/pull":
      case "POST /api/outside/git/push": {
        const body = await readJson<{ id?: string }>(req);
        const id = String(body.id ?? "");
        const message = route.endsWith("/pull") ? await outside().pull(id) : await outside().push(id);
        return send(res, 200, { message, status: await outside().gitStatus(id) });
      }
      case "GET /api/outside/folders": {
        const id = url.searchParams.get("id") ?? "";
        return send(res, 200, (await outside().store(id).folders()).map((p) => `@${id}/${p}`));
      }
      case "POST /api/files": {
        const body = await readJson<{ path?: string }>(req);
        const t = target(String(body.path ?? ""));
        if (t.prefix) {
          const made = await t.store.createFile(t.rel);
          broadcast({ type: "notes-changed" });
          return send(res, 201, { ...made, path: t.prefix + made.path });
        }
        const r = rt();
        const file = await r.store.createFile(String(body.path ?? ""));
        r.saved([file.path]);
        broadcast({ type: "notes-changed" });
        return send(res, 201, file);
      }
      case "GET /api/git/changes": {
        const r = rt();
        if (!r.changes) throw new HttpError(404, "Not found");
        return send(res, 200, await r.changes(modeParam(url)));
      }
      case "GET /api/git/commits": {
        const r = rt();
        if (!r.commits) throw new HttpError(404, "Not found");
        const limit = Number(url.searchParams.get("limit") ?? 50) || 50;
        return send(res, 200, await r.commits(modeParam(url), limit));
      }
      case "GET /api/git/file": {
        const op = parseOutsidePath(url.searchParams.get("path") ?? "");
        if (op) {
          // A project folder's own repository: only HEAD (the "not committed yet" diff).
          if ((url.searchParams.get("commit") ?? "") !== "HEAD") throw new HttpError(400, "Only HEAD is available for outside folders");
          const t = await outside().gitFileAtHead(op.id, op.rel);
          if (t === null) throw new HttpError(404, "That file isn't committed yet.");
          return send(res, 200, { text: t });
        }
        const r = rt();
        if (!r.fileAt) throw new HttpError(404, "Not found");
        let text: string | null;
        try {
          text = await r.fileAt(url.searchParams.get("commit") ?? "", url.searchParams.get("path") ?? "");
        } catch (err) {
          if (err instanceof BadPath) throw err;
          throw new HttpError(400, (err as Error).message);
        }
        if (text === null) throw new HttpError(404, "That file isn't in that commit.");
        return send(res, 200, { text });
      }
      case "POST /api/images": {
        // Raw image bytes (the browser has already shrunk it); ?note= is the note it goes in.
        const r = rt();
        const mime = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
        const LIMIT = 6 * 1024 * 1024;
        const tooBig = () => new HttpError(413, "Images are limited to 5 MB.");
        if (Number(req.headers["content-length"] ?? 0) > LIMIT) {
          req.resume(); // drain, so the client gets this answer rather than a reset connection
          throw tooBig();
        }
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += (chunk as Buffer).length;
          if (size <= LIMIT) chunks.push(chunk as Buffer); // past the limit: keep reading, keep nothing
        }
        if (size > LIMIT) throw tooBig();
        const saved = await r.store.saveImage(url.searchParams.get("note") ?? "", Buffer.concat(chunks), mime);
        r.saved([]); // the next sync commits it
        return send(res, 201, saved);
      }
      case "GET /api/file": {
        // An image embedded in a note. Names never change, so it can be cached for good.
        const { bytes, mime } = await rt().store.readImage(url.searchParams.get("path") ?? "");
        res.writeHead(200, { "Content-Type": mime, "Content-Length": bytes.length, "Cache-Control": "private, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" });
        res.end(bytes);
        return;
      }
      case "GET /api/note": {
        const t = target(url.searchParams.get("path") ?? "");
        const note = await t.store.read(t.rel);
        // Code files: indentation from .editorconfig (a few cached stats; notes skip it).
        const indent = isNotePath(t.rel) ? undefined : await indentFor(t.store.root, t.rel).catch(() => undefined);
        return send(res, 200, { ...note, path: t.prefix + note.path, ...(indent ? { indent } : {}) });
      }
      case "PUT /api/note": {
        const body = await readJson<SaveRequest>(req);
        if (typeof body.text !== "string") throw new HttpError(400, "text is required");
        const t = target(String(body.path ?? ""));
        if (t.prefix) {
          // An outside folder: saved with the same conflict check, but never committed or synced.
          const out = await t.store.write(t.rel, body.text, body.baseHash ?? null);
          const result: SaveResponse = { hash: out.hash, ...(out.conflictCopy ? { conflictCopy: t.prefix + out.conflictCopy } : {}) };
          broadcast({ type: "note-changed", path: body.path, hash: out.hash });
          const k = out.conflictCopy ? undefined : t.store.known.get(t.rel);
          broadcast(k ? { type: "notes-changed", changed: [{ ...k.meta, path: body.path, size: k.size }] } : { type: "notes-changed" });
          return send(res, 200, result);
        }
        const r = rt();
        const result = await r.store.write(body.path, body.text, body.baseHash ?? null);
        const saved = result.path ?? body.path;
        r.saved(result.conflictCopy ? [saved, result.conflictCopy] : [saved]);
        broadcast({ type: "note-changed", path: saved, hash: result.hash });
        ctx.confluence?.()?.noteSaved(saved, body.text, result.hash);
        // A plain save changes one entry: send it, so pages needn't fetch the whole list again.
        const k = !result.conflictCopy && saved === body.path ? r.store.known.get(saved) : undefined;
        broadcast(k ? { type: "notes-changed", changed: [{ ...k.meta, size: k.size }] } : { type: "notes-changed" });
        return send(res, 200, result);
      }
      case "POST /api/notes": {
        const r = rt();
        const body = await readJson<{ title?: string; mode?: string; text?: string }>(req);
        if (body.mode !== undefined && !isMode(body.mode)) throw new HttpError(400, 'mode must be "home" or "work"');
        const note = await r.store.create(typeof body.title === "string" ? body.title : "", body.mode ?? "home", typeof body.text === "string" ? body.text : undefined);
        r.saved([note.path]);
        broadcast({ type: "notes-changed" });
        return send(res, 201, note);
      }
      case "DELETE /api/note": {
        // Moves the note to the Trash.
        const p = url.searchParams.get("path") ?? "";
        if (parseOutsidePath(p)) throw new HttpError(400, "Notes doesn't delete files in outside folders (there's no Trash there). Use your file manager.");
        const r = rt();
        const trashPath = await r.store.trash(p, url.searchParams.get("hash") ?? undefined);
        r.search.remove(p);
        r.saved([]);
        broadcast({ type: "note-deleted", path: p });
        broadcast({ type: "notes-changed" });
        return send(res, 200, { ok: true, trashPath });
      }
      case "GET /api/trash":
        return send(res, 200, await rt().store.listTrash());
      case "GET /api/trash/note":
        return send(res, 200, await rt().store.readTrash(url.searchParams.get("path") ?? ""));
      case "POST /api/trash/restore": {
        const r = rt();
        const body = await readJson<{ path?: string }>(req);
        const restored = await r.store.restore(String(body.path ?? ""));
        r.saved([restored]);
        broadcast({ type: "notes-changed" });
        return send(res, 200, { path: restored });
      }
      case "DELETE /api/trash": {
        const r = rt();
        await r.store.purge(url.searchParams.get("path") ?? "");
        r.saved([]);
        return send(res, 200, { ok: true });
      }
      case "POST /api/trash/empty": {
        const r = rt();
        const count = await r.store.emptyTrash();
        r.saved([]);
        return send(res, 200, { count });
      }
      case "GET /api/search": {
        const q = url.searchParams.get("q") ?? "";
        const mode = modeParam(url);
        const r = rt();
        // "tag:x" (or "#x") words narrow the results to notes with that tag; on their own they list those notes.
        const { tags, words } = splitQuery(q);
        // Tags are read when a note is written (NoteStore), so a search for tags alone doesn't wait for the index.
        if (words || !tags.length) r.flushIndex?.();
        const inScope = (p: string) => !mode || inMode(p, mode);
        if (!tags.length) return send(res, 200, r.search.search(q, mode ? (p) => inMode(p, mode) : undefined));
        const tagged = (p: string) => {
          const meta = r.store.known.get(p)?.meta;
          return !!meta && tags.every((t) => hasTag(meta.tags, t));
        };
        if (words) return send(res, 200, r.search.search(words, (p) => inScope(p) && tagged(p)));
        const hits: SearchHit[] = [...r.store.known.values()]
          .map((k) => k.meta)
          .filter((m) => isNotePath(m.path) && inScope(m.path) && tagged(m.path))
          .sort((a, b) => b.modifiedMs - a.modifiedMs)
          .slice(0, 200)
          .map((m) => ({ path: m.path, title: m.title, snippet: m.tags.map((t) => `#${t}`).join(" ") }));
        return send(res, 200, hits);
      }
      case "GET /api/backlinks": {
        const p = url.searchParams.get("path") ?? "";
        if (parseOutsidePath(p)) return send(res, 200, []); // outside folders: no links index
        const r = rt();
        r.store.resolve(p); // validates
        r.flushIndex?.();
        const meta = r.store.known.get(p)?.meta;
        const hits = r.search
          .backlinks(keysForNote(p, meta?.title ?? ""))
          .filter((b) => b.path !== p)
          .map((b) => ({ ...b, title: r.store.known.get(b.path)?.meta.title ?? b.path }));
        return send(res, 200, hits satisfies Backlink[]);
      }
      case "GET /api/unlinked": {
        // Notes that write this note's title without linking it (Obsidian extras).
        const p = url.searchParams.get("path") ?? "";
        if (parseOutsidePath(p)) return send(res, 200, []);
        const r = rt();
        r.store.resolve(p); // validates
        r.flushIndex?.();
        const title = r.store.known.get(p)?.meta.title ?? "";
        const hits = r.search
          .mentions(title, (q) => q !== p && isNotePath(q))
          .map((b) => ({ ...b, title: r.store.known.get(b.path)?.meta.title ?? b.path }));
        return send(res, 200, hits satisfies Backlink[]);
      }
      case "POST /api/unlinked/link": {
        // Link the first unlinked mention of note `target`'s title in note `path`.
        const body = await readJson<{ path?: string; target?: string }>(req);
        const r = rt();
        const p = String(body.path ?? "");
        const title = r.store.known.get(String(body.target ?? ""))?.meta.title;
        if (!title) throw new HttpError(404, "That note isn't there any more.");
        const cur = await r.store.read(p);
        const out = linkFirstMention(cur.text, title);
        if (out === null) return send(res, 200, { changed: 0 });
        const result = await r.store.write(p, out, cur.hash);
        r.saved([result.path ?? p]);
        broadcast({ type: "note-changed", path: result.path ?? p, hash: result.hash });
        broadcast({ type: "notes-changed" });
        return send(res, 200, { changed: 1 });
      }
      case "GET /api/links/count": {
        // How many notes link to this title (before offering to update them after a rename).
        const title = url.searchParams.get("title") ?? "";
        const r = rt();
        r.flushIndex?.();
        const except = url.searchParams.get("except") ?? "";
        return send(res, 200, { count: r.search.backlinks([linkKey(title)]).filter((b) => b.path !== except).length });
      }
      case "POST /api/links/rename": {
        // A note's title changed: point [[links]] to the old title at the new one.
        const body = await readJson<{ from?: string; to?: string }>(req);
        const from = String(body.from ?? "");
        const to = String(body.to ?? "");
        if (!linkKey(from) || !linkKey(to)) throw new HttpError(400, "Both titles are needed.");
        const r = rt();
        r.flushIndex?.();
        const changed: string[] = [];
        let total = 0;
        for (const b of r.search.backlinks([linkKey(from)])) {
          const cur = await r.store.read(b.path).catch(() => null);
          if (!cur) continue;
          const out = renameLinks(cur.text, from, to);
          if (!out.count) continue;
          const result = await r.store.write(b.path, out.text, cur.hash);
          const saved = result.path ?? b.path;
          changed.push(saved);
          total += out.count;
          broadcast({ type: "note-changed", path: saved, hash: result.hash });
        }
        if (changed.length) {
          r.saved(changed);
          broadcast({ type: "notes-changed" });
        }
        return send(res, 200, { notes: changed.length, links: total });
      }
      case "GET /api/history": {
        if (parseOutsidePath(url.searchParams.get("path") ?? "")) return send(res, 200, []); // not in the notes repo
        const r = rt();
        if (!r.history) throw new HttpError(404, "Not found");
        return send(res, 200, await r.history(url.searchParams.get("path") ?? ""));
      }
      case "GET /api/history/version": {
        const r = rt();
        if (!r.version) throw new HttpError(404, "Not found");
        try {
          const text = await r.version(url.searchParams.get("commit") ?? "", url.searchParams.get("file") ?? "");
          return send(res, 200, { text });
        } catch (err) {
          throw new HttpError(400, (err as Error).message);
        }
      }
      case "POST /api/sync":
        return send(res, 200, await rt().syncNow());
      case "POST /api/focus":
        ctx.runtime()?.focus();
        return send(res, 200, { ok: true });

      case "GET /api/settings":
        return send(res, 200, await settings().get());
      case "PUT /api/settings":
        return send(res, 200, await settings().update(await readJson<SettingsPatch>(req)));
      case "POST /api/settings/test-remote": {
        const body = await readJson<{ url?: string }>(req);
        return send(res, 200, await settings().testRemote(String(body.url ?? "")));
      }
      case "POST /api/settings/password": {
        const body = await readJson<{ password?: string | null }>(req);
        const pw = body.password === null || body.password === undefined ? null : String(body.password);
        return send(res, 200, await settings().setPassword(pw));
      }
      case "POST /api/setup":
        return send(res, 200, await settings().setup(await readJson<SetupRequest>(req)));

      case "GET /api/events": {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write(`retry: 2000\n\n`);
        const r = ctx.runtime();
        if (r) res.write(`data: ${JSON.stringify({ type: "status", status: r.status() } satisfies ServerEvent)}\n\n`);
        clients.add(res);
        // A page names its window (a random id per page load) so a music key can go to just one window.
        const client = url.searchParams.get("client");
        const named = client && /^[\w-]{8,64}$/.test(client) ? client : null;
        if (named) byClient.set(named, res);
        const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
        req.on("close", () => {
          clearInterval(ping);
          clients.delete(res);
          if (named && byClient.get(named) === res) {
            byClient.delete(named);
            ctx.globalKeys?.()?.release(named);
            ctx.systemVolume?.()?.release(named);
          }
        });
        return;
      }
      default:
        throw new HttpError(404, "Not found");
    }
  }

  async function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "Method not allowed");
    let rel = decodeURIComponent(url.pathname);
    if (rel === "/" || !path.posix.extname(rel)) rel = "/index.html"; // single-page app
    // A drawn bird in another colour is made from the plain one's file.
    const recoloured = /^\/icons\/(violet|indigo|green)-hue(\d{1,3})(\.ico|-32\.png|-256\.png)$/.exec(rel);
    if (recoloured) rel = `/icons/${recoloured[1]}${recoloured[3]}`;
    const abs = path.resolve(ctx.webDir, "." + path.posix.normalize(rel));
    if (!abs.startsWith(path.resolve(ctx.webDir) + path.sep)) throw new HttpError(404, "Not found");
    // The file's size and time (not for files inside the executable, which can't change while it runs).
    let mtimeMs = 0;
    let size = 0;
    if (!ctx.readStatic) {
      try {
        const st = fs.statSync(abs);
        if (!st.isFile()) throw new Error("not a file");
        mtimeMs = st.mtimeMs;
        size = st.size;
      } catch {
        throw new HttpError(404, "Not found");
      }
    }
    const load = async (): Promise<Buffer> => {
      let data: Buffer;
      if (ctx.readStatic) {
        const hit = ctx.readStatic(path.relative(ctx.webDir, abs).split(path.sep).join("/"));
        if (!hit) throw new HttpError(404, "Not found");
        data = hit;
      } else {
        try {
          data = fs.readFileSync(abs);
        } catch {
          throw new HttpError(404, "Not found");
        }
      }
      if (recoloured) {
        const { recolourIco, recolourPng } = await import("./iconcolour.ts");
        data = (recoloured[3] === ".ico" ? recolourIco : recolourPng)(data, Number(recoloured[2]) % 360);
      }
      return data;
    };
    const html = abs.endsWith(".html");
    // What was worked out the last time this was asked for, good while the file's size and time are the
    // same: a page start revalidates every file it has, and each one was read and hashed to answer 304.
    const key = recoloured ? `${abs}#${Number(recoloured[2]) % 360}` : abs;
    let known = staticCache.get(key);
    let data: Buffer | null = null;
    if (!known || known.mtimeMs !== mtimeMs || known.size !== size) {
      data = await load();
      // A page's ETag covers its security headers too: a browser revalidating a cached page keeps the
      // old headers on a 304 (WebKitGTK did, so a widened media-src never reached the window).
      const etag = `"${createHash("sha1").update(data).update(html ? PAGE_CSP : "").digest("base64url")}"`;
      known = { mtimeMs, size, etag, length: data.length, gz: null };
      staticCache.set(key, known);
    }
    const etag = known.etag;
    // esbuild names its chunks by their content (scripts/build.mjs: chunks/[name]-[hash]), so one name is
    // one content for good: the browser keeps it without asking. Every other name is reused by the next
    // build (app.js, index.html, sw.js, style.css, icons) and is checked each time, as before.
    const cacheControl = HASHED_CHUNK.test(rel) ? "public, max-age=31536000, immutable" : "no-cache";
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, { ETag: etag, "Cache-Control": cacheControl, ...(html ? { "Content-Security-Policy": PAGE_CSP } : {}) });
      res.end();
      return;
    }
    let body: Buffer;
    const compressible = /\.(js|css|html|svg|json|map|webmanifest)$/.test(abs) && known.length > 1024;
    const gzip = compressible && /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
    if (gzip) {
      known.gz ??= zlib.gzipSync(data ?? (await load()), { level: 9 });
      body = known.gz;
    } else body = data ?? (await load());
    res.writeHead(200, {
      ...(gzip ? { "Content-Encoding": "gzip" } : {}),
      Vary: "Accept-Encoding",
      "Content-Type": MIME[path.extname(abs)] ?? "application/octet-stream",
      "Cache-Control": cacheControl,
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
      ...(html
        ? {
            "Content-Security-Policy": PAGE_CSP,
            "X-Frame-Options": "DENY",
            "Referrer-Policy": "no-referrer",
          }
        : {}),
    });
    res.end(req.method === "HEAD" ? undefined : body);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (!hostAllowed(req)) throw new HttpError(421, "Unexpected Host header");
      if (url.pathname === "/api/shutdown" && req.method === "POST") {
        const addr = req.socket.remoteAddress ?? "";
        const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(addr);
        const token = String(req.headers["x-notes-control"] ?? "");
        if (!ctx.shutdown || !local || !ctx.controlToken || !safeEqual(token, ctx.controlToken)) throw new HttpError(403, "Not allowed");
        send(res, 200, { ok: true });
        setTimeout(() => ctx.shutdown?.(), 50);
        return;
      }
      if (ctx.passwordHash()) {
        const key = clientKey(req);
        const wait = lockedFor(key);
        if (wait) {
          res.writeHead(429, { "Retry-After": String(wait), "Content-Type": "text/plain" });
          res.end(`Too many wrong passwords. Try again in ${wait} seconds.`);
          return;
        }
        if (!checkAuth(req)) {
          if (req.headers.authorization) recordFailure(key);
          res.writeHead(401, { "WWW-Authenticate": 'Basic realm="Notes", charset="UTF-8"', "Content-Type": "text/plain" });
          res.end("Password required");
          return;
        }
        failures.delete(key);
      }
      const stopping = ctx.stopping?.() ?? false;
      if (url.pathname.startsWith("/api/") && (stopping || ctx.starting?.())) {
        // The port is ours but the notes folder isn't open yet (first sync can
        // take a few seconds), or is being synced one last time before exit.
        res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "1", "Cache-Control": "no-store", ...(stopping ? { "X-Notes-Stopping": "1" } : {}) });
        res.end(JSON.stringify({ error: stopping ? "Notes is shutting down…" : "Notes is starting…" }));
        return;
      }
      if (url.pathname.startsWith("/api/")) {
        const t0 = performance.now();
        try {
          await api(req, res, url);
        } finally {
          // The event stream stays open for good: not a timing.
          if (url.pathname !== "/api/events") timings.record(`${req.method ?? "GET"} ${url.pathname}`, performance.now() - t0);
        }
      }
      else await serveStatic(req, res, url);
    } catch (err) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof HttpError || err instanceof PodcastError || err instanceof AudiobookError || err instanceof GenreError || err instanceof ViewerError || err instanceof LspError) return send(res, err.status, { error: err.message });
      if (err instanceof BadPath || err instanceof SettingsError || err instanceof FolderError || err instanceof ProjectGitError) return send(res, 400, { error: err.message });
      if (err instanceof NotFound) return send(res, 404, { error: err.message });
      if (err instanceof Changed || err instanceof Exists) return send(res, 409, { error: err.message });
      if (err instanceof TooLarge) return send(res, 413, { error: err.message });
      console.error(err);
      send(res, 500, { error: (err as Error).message });
    }
  });

  // The terminal's WebSocket. Same Host and password checks as every request;
  // the one-time ticket comes from POST /api/terminal/ticket, which needs the
  // X-Notes-App header, so another site can't open a terminal here.
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    socket.on("error", () => undefined);
    if (!hostAllowed(req)) return refuse("421 Misdirected Request");
    if (ctx.passwordHash() && (lockedFor(clientKey(req)) || !checkAuth(req))) return refuse("401 Unauthorized");
    if (url.pathname === "/api/lsp/socket") {
      // A language server's messages: the ticket comes from POST /api/lsp, which needs the X-Notes-App header.
      const l = ctx.lsp?.();
      if (!l) return refuse("403 Forbidden");
      if (!l.attach(url.searchParams.get("id") ?? "", url.searchParams.get("ticket") ?? "", () => acceptWebSocket(req, socket, head))) refuse("403 Forbidden");
      return;
    }
    if (url.pathname !== "/api/terminal/socket") return refuse("404 Not Found");
    const t = ctx.terminals?.();
    if (!t) return refuse("403 Forbidden");
    const ok = t.attach(url.searchParams.get("id") ?? "", url.searchParams.get("ticket") ?? "", () => acceptWebSocket(req, socket, head));
    if (!ok) refuse("403 Forbidden");
  });

  return {
    server,
    broadcast,
    sendTo,
    closeClients() {
      for (const res of clients) res.end();
      clients.clear();
    },
  };
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
