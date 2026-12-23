// Thin client for the server's HTTP API.

import type { NoteOrder } from "../shared/order.ts";
import type {
  ConfluenceAccountDto,
  DictationConfigDto,
  TranscriptDto,
  ConfluenceStatusDto,
  ChangeEntry,
  MusicLibraryDto,
  MusicTagEdit,
  MusicGenresDto,
  MusicTagResultDto,
  DirectoryPodcastDto,
  EpisodeStateDto,
  PodcastFeedDto,
  PodcastLibraryDto,
  AudiobookLibraryDto,
  AudiobookStateDto,
  JamaItemDto,
  CommitEntry,
  AppInfo,
  Backlink,
  NoteContent,
  NoteMeta,
  OutsideFolder,
  ViewerListing,
  ProjectGitStatus,
  RemoteTestResult,
  SaveRequest,
  SaveResponse,
  SearchHit,
  ServerEvent,
  HistoryEntry,
  SettingsDto,
  SettingsPatch,
  SettingsResult,
  SetupRequest,
  SyncStatusDto,
  TerminalListDto,
  TerminalSessionDto,
  TestRunDto,
  TestRunInfoDto,
  TrashItem,
  LspInfoDto,
  LspKind,
  LspSessionDto,
} from "../shared/types.ts";
import type { Mode } from "../shared/modes.ts";

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const MUTATE = { "Content-Type": "application/json", "X-Notes-App": "1" };
/** GETs say they're the app's too: the ones that make the server fetch something (a podcast's feed, the directory) are refused without it. */
const READ = { "X-Notes-App": "1" };
/** The same, for code that fetches by itself (pdf.js reading a PDF in ranges). */
export const VIEWER_HEADERS: Record<string, string> = READ;

/** One request to the server. Exported for add-ons that keep their own routes in their own chunk (the Jama reader), off the start-up path. */
export async function call<T>(method: string, url: string, body?: unknown, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: method === "GET" ? READ : MUTATE,
      body: body === undefined ? undefined : JSON.stringify(body),
      ...init,
    });
  } catch {
    throw new ApiError(0, "Can't reach the notes server");
  }
  if (!res.ok) {
    let msg = res.statusText;
    try {
      msg = ((await res.json()) as { error?: string }).error ?? msg;
    } catch {
      /* not JSON */
    }
    throw new ApiError(res.status, msg);
  }
  return (await res.json()) as T;
}

const q = encodeURIComponent;

export const api = {
  terminals: () => call<TerminalListDto>("GET", "/api/terminal"),
  /** `path`: start in this note or file's folder (else the notes folder). */
  newTerminal: (req: { shell?: string; path?: string; cols: number; rows: number }) => call<TerminalSessionDto>("POST", "/api/terminal", req),
  terminalTicket: (id: string) => call<{ ticket: string }>("POST", "/api/terminal/ticket", { id }),
  closeTerminal: (id: string) => call<{ ok: true }>("DELETE", `/api/terminal?id=${q(id)}`),
  /** Where a RemoteVnV run for this test file would start, and the script it would use (`script`: the Settings location, "" to look for it). */
  testRunInfo: (path: string, script: string) => call<TestRunInfoDto>("GET", `/api/testrun?path=${q(path)}&script=${q(script)}`),
  /** Start a RemoteVnV run in a terminal session of its own. */
  testRun: (req: { path: string; script: string; product: string; test: string; flags: string; shell?: string; cols: number; rows: number }) => call<TestRunDto>("POST", "/api/testrun", req),
  music: () => call<MusicLibraryDto>("GET", "/api/music"),
  musicRescan: () => call<MusicLibraryDto>("POST", "/api/music/rescan"),
  /** Take songs out of the library (they stay on disk); see POST /api/music/hide. */
  musicHide: (ids: string[]) => call<{ hidden: number; version: number }>("POST", "/api/music/hide", { ids }),
  /** Every hidden song back in the library. */
  musicUnhide: () => call<{ hidden: number; version: number }>("POST", "/api/music/unhide"),
  musicTags: (edits: { id: string; tags: MusicTagEdit }[]) => call<MusicTagResultDto>("POST", "/api/music/tags", { edits }),
  /** The genres given to artists (each a playlist); see GET/PUT /api/music/genres. */
  musicGenres: () => call<MusicGenresDto>("GET", "/api/music/genres"),
  setMusicGenres: (artists: Record<string, string[] | null>) => call<MusicGenresDto>("PUT", "/api/music/genres", { artists }),
  podcasts: () => call<PodcastLibraryDto>("GET", "/api/podcasts"),
  podcastFeed: (url: string) => call<PodcastFeedDto>("GET", `/api/podcasts/feed?url=${q(url)}`),
  podcastNotes: (id: string) => call<{ id: string; notes: string; link: string }>("GET", `/api/podcasts/notes?id=${q(id)}`),
  podcastSubscribe: (url: string, image?: string) => call<PodcastFeedDto>("POST", "/api/podcasts/subscribe", { url, image }),
  podcastUnsubscribe: (url: string) => call<{ ok: true }>("POST", "/api/podcasts/unsubscribe", { url }),
  podcastAutoDownload: (url: string, on: boolean) => call<{ ok: true }>("POST", "/api/podcasts/auto-download", { url, on }),
  podcastRefresh: (url?: string) => call<{ ok: true }>("POST", "/api/podcasts/refresh", { url }),
  /** `keepalive`: still sent while the page closes. */
  podcastProgress: (id: string, p: { pos?: number; dur?: number | null; played?: boolean }, keepalive = false) =>
    call<EpisodeStateDto>("PUT", "/api/podcasts/progress", { id, ...p }, keepalive ? { keepalive: true } : {}),
  podcastPlayed: (ids: string[], played: boolean) => call<{ ok: true }>("POST", "/api/podcasts/played", { ids, played }),
  podcastQueue: (ids: string[]) => call<{ queue: string[] }>("PUT", "/api/podcasts/queue", { ids }),
  podcastDownload: (id: string) => call<{ ok: true }>("POST", "/api/podcasts/download", { id }),
  podcastDeleteDownload: (id: string) => call<{ ok: true }>("DELETE", `/api/podcasts/download?id=${q(id)}`),
  podcastSearch: (query: string, country: string) => call<DirectoryPodcastDto[]>("GET", `/api/podcasts/search?q=${q(query)}&country=${q(country)}`),
  podcastTop: (genre: number | null, country: string) => call<DirectoryPodcastDto[]>("GET", `/api/podcasts/top?genre=${genre ?? ""}&country=${q(country)}`),
  podcastImport: (opml: string) => call<{ added: number; already: number }>("POST", "/api/podcasts/import", { opml }),
  audiobooks: () => call<AudiobookLibraryDto>("GET", "/api/audiobooks"),
  audiobookFolders: (folders: string[]) => call<AudiobookLibraryDto>("PUT", "/api/audiobooks/folders", { folders }),
  audiobookRescan: () => call<AudiobookLibraryDto>("POST", "/api/audiobooks/rescan"),
  /** Where a book got to (keepalive: sent as the page closes). */
  audiobookProgress: (id: string, p: { part?: number; pos?: number; finished?: boolean }, keepalive = false) =>
    call<AudiobookStateDto>("PUT", "/api/audiobooks/progress", { id, ...p }, keepalive ? { keepalive: true } : {}),
  /** This window's music keys, system-wide (empty = none); see POST /api/music/keys. */
  musicKeys: (client: string, keys: Record<string, string>, playing: boolean, used: boolean) =>
    call<{ available: boolean; active: boolean; taken: string[]; unsupported: string[] }>("POST", "/api/music/keys", { client, keys, playing, used }),
  systemVolume: (client: string, watch: boolean) => call<{ available: boolean; silent: boolean | null }>("POST", "/api/system-volume", { client, watch }),
  jamaItem: (id: string) => call<JamaItemDto>("GET", `/api/jama/item?id=${q(id)}`),
  jamaTest: (body: { url?: string; clientId?: string; secret?: string }) => call<{ message: string }>("POST", "/api/jama/test", body),
  dictationConfig: () => call<DictationConfigDto & { problem: string | null }>("GET", "/api/dictation/config"),
  setDictationConfig: (body: Partial<DictationConfigDto>) => call<DictationConfigDto & { problem: string | null }>("PUT", "/api/dictation/config", body),
  transcribe: (wav: Blob, lang?: string, signal?: AbortSignal) => call<TranscriptDto>("POST", `/api/dictation/transcribe${lang ? `?lang=${q(lang)}` : ""}`, undefined, { body: wav, headers: { "Content-Type": "audio/wav", "X-Notes-App": "1" }, signal }),
  confluenceAccount: () => call<ConfluenceAccountDto>("GET", "/api/confluence/account"),
  setConfluenceAccount: (body: { url?: string; email?: string; token?: string }) => call<ConfluenceAccountDto & { name: string }>("PUT", "/api/confluence/account", body),
  confluenceStatus: (path: string) => call<ConfluenceStatusDto>("GET", `/api/confluence/status?path=${q(path)}`),
  confluenceLink: (path: string, url: string, start: "page" | "note") => call<ConfluenceStatusDto>("POST", "/api/confluence/link", { path, url, start }),
  confluenceUnlink: (path: string) => call<ConfluenceStatusDto>("POST", "/api/confluence/unlink", { path }),
  confluenceSync: (path: string, resolve?: "page" | "note") => call<ConfluenceStatusDto>("POST", "/api/confluence/sync", { path, resolve }),
  info: () => call<AppInfo>("GET", "/api/info"),
  status: () => call<SyncStatusDto>("GET", "/api/status"),
  list: () => call<NoteMeta[]>("GET", "/api/notes"),
  read: (path: string) => call<NoteContent>("GET", `/api/note?path=${q(path)}`),
  save: (req: SaveRequest, keepalive = false) => call<SaveResponse>("PUT", "/api/note", req, { keepalive }),
  /** `text` (a filled-in template) replaces the plain "# title" start. */
  create: (title: string, mode: Mode, text?: string) => call<NoteContent>("POST", "/api/notes", text === undefined ? { title, mode } : { title, mode, text }),
  /** Moves the note to the Trash. */
  remove: (path: string) => call<{ ok: true; trashPath: string }>("DELETE", `/api/note?path=${q(path)}`),
  history: (path: string) => call<HistoryEntry[]>("GET", `/api/history?path=${q(path)}`),
  historyVersion: (commit: string, file: string) => call<{ text: string }>("GET", `/api/history/version?commit=${q(commit)}&file=${q(file)}`),
  trash: () => call<TrashItem[]>("GET", "/api/trash"),
  readTrash: (path: string) => call<{ path: string; text: string }>("GET", `/api/trash/note?path=${q(path)}`),
  restoreTrash: (path: string) => call<{ path: string }>("POST", "/api/trash/restore", { path }),
  purgeTrash: (path: string) => call<{ ok: true }>("DELETE", `/api/trash?path=${q(path)}`),
  emptyTrash: () => call<{ count: number }>("POST", "/api/trash/empty", {}),
  backlinks: (path: string) => call<Backlink[]>("GET", `/api/backlinks?path=${q(path)}`),
  /** Notes that write this note's title without linking it. */
  unlinked: (path: string) => call<Backlink[]>("GET", `/api/unlinked?path=${q(path)}`),
  /** Link the first unlinked mention of `target`'s title in note `path`. */
  linkMention: (path: string, target: string) => call<{ changed: number }>("POST", "/api/unlinked/link", { path, target }),
  /** Notes linking to a title (`except` one note). */
  linkCount: (title: string, except: string) => call<{ count: number }>("GET", `/api/links/count?title=${q(title)}&except=${q(except)}`),
  /** Point [[links]] to `from` at `to`. */
  renameLinks: (from: string, to: string) => call<{ notes: number; links: number }>("POST", "/api/links/rename", { from, to }),
  /** Notes and text/code files (IDE mode), sorted by path. */
  files: (mode: Mode) => call<(NoteMeta & { size: number })[]>("GET", `/api/files?mode=${mode}`),
  createFile: (path: string) => call<NoteContent>("POST", "/api/files", { path }),
  /** Upload an image (already shrunk) for a note; returns its path and the Markdown to insert. */
  uploadImage: async (note: string, image: Blob): Promise<{ path: string; markdown: string }> => {
    const res = await fetch(`/api/images?note=${q(note)}`, { method: "POST", headers: { "Content-Type": image.type, "X-Notes-App": "1" }, body: image });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText);
    return data;
  },
  /** Folders (including empty ones) of a mode. */
  diagnostics: <T>() => call<T>("GET", "/api/diagnostics"),
  order: (mode: Mode) => call<NoteOrder>("GET", `/api/order?mode=${mode}`),
  saveOrder: (mode: Mode, o: NoteOrder) => call<NoteOrder>("PUT", "/api/order", { mode, ...o }),
  folders: (mode: Mode) => call<string[]>("GET", `/api/folders?mode=${mode}`),
  createFolder: (path: string) => call<{ path: string }>("POST", "/api/folders", { path }),
  /** The image and PDF viewer modes: one folder on this computer (its sub-folders, and its pictures or PDFs). No path: where they usually are. */
  viewerList: (kind: "images" | "pdf", path?: string | null, dirsOnly = false) =>
    call<ViewerListing>("GET", `/api/viewer/list?kind=${kind}${path ? `&path=${q(path)}` : ""}${dirsOnly ? "&only=dirs" : ""}`),
  /** Where a picture or PDF is fetched from. It needs the app's header (VIEWER_HEADERS), so an <img> can't load it directly: see web/viewer/files.ts. */
  viewerFileUrl: (path: string) => `/api/viewer/file?path=${q(path)}`,
  /** Language servers for IDE mode's Comprehensive level (on this computer only; 403 over the network). */
  lspInfo: () => call<LspInfoDto>("GET", "/api/lsp"),
  lspStart: (kind: LspKind, path: string) => call<LspSessionDto>("POST", "/api/lsp", { kind, path }),
  lspStop: (id: string) => call<{ ok: true }>("DELETE", `/api/lsp?id=${q(id)}`),
  lspLog: (id: string) => call<{ lines: string[] }>("GET", `/api/lsp/log?id=${q(id)}`),
  lspFile: (id: string, uri: string) => call<{ path: string; text: string }>("GET", `/api/lsp/file?id=${q(id)}&uri=${q(uri)}`),
  lspLines: (id: string, items: { uri: string; line: number }[]) => call<{ lines: string[] }>("POST", "/api/lsp/lines", { id, items }),
  /** IDE mode's outside folders (on this computer only; 403 over the network). */
  outside: () => call<OutsideFolder[]>("GET", "/api/outside"),
  grep: <T>(scope: string, params: Record<string, string>) => call<T>("GET", `/api/grep?in=${q(scope)}&${new URLSearchParams(params).toString()}`),
  replace: <T>(body: Record<string, unknown>) => call<T>("POST", "/api/replace", body),
  move: (from: string, to: string) => call<{ moved: [string, string][] }>("POST", "/api/move", { from, to }),
  browse: <T>(path: string) => call<T>("GET", `/api/outside/browse?path=${q(path)}`),
  addOutside: (path: string) => call<OutsideFolder>("POST", "/api/outside", { path }),
  removeOutside: (id: string) => call<{ ok: true }>("DELETE", `/api/outside?id=${q(id)}`),
  outsideFiles: (id: string) => call<(NoteMeta & { size: number })[]>("GET", `/api/outside/files?id=${q(id)}`),
  outsideFolders: (id: string) => call<string[]>("GET", `/api/outside/folders?id=${q(id)}`),
  /** Git for an outside folder that's a repository (repo: false otherwise). */
  outsideGit: (id: string) => call<ProjectGitStatus>("GET", `/api/outside/git?id=${q(id)}`),
  outsideCommit: (id: string, message: string, paths: string[]) =>
    call<{ commit: string; status: ProjectGitStatus }>("POST", "/api/outside/git/commit", { id, message, paths }),
  outsidePull: (id: string) => call<{ message: string; status: ProjectGitStatus }>("POST", "/api/outside/git/pull", { id }),
  outsidePush: (id: string) => call<{ message: string; status: ProjectGitStatus }>("POST", "/api/outside/git/push", { id }),
  gitChanges: (mode: Mode) => call<ChangeEntry[]>("GET", `/api/git/changes?mode=${mode}`),
  gitCommits: (mode: Mode, limit = 50) => call<CommitEntry[]>("GET", `/api/git/commits?mode=${mode}&limit=${limit}`),
  /** A file's text at a commit ("HEAD" or a hash); 404 if it wasn't there. */
  gitFile: (commit: string, path: string) => call<{ text: string }>("GET", `/api/git/file?commit=${q(commit)}&path=${q(path)}`),
  search: (query: string, mode: Mode) => call<SearchHit[]>("GET", `/api/search?q=${q(query)}&mode=${mode}`),
  sync: () => call<SyncStatusDto>("POST", "/api/sync", {}),
  focus: () => call<{ ok: true }>("POST", "/api/focus", {}),
  settings: () => call<SettingsDto>("GET", "/api/settings"),
  updateSettings: (patch: SettingsPatch) => call<SettingsResult>("PUT", "/api/settings", patch),
  testRemote: (url: string) => call<RemoteTestResult>("POST", "/api/settings/test-remote", { url }),
  setPassword: (password: string | null) => call<{ message: string }>("POST", "/api/settings/password", { password }),
  setup: (req: SetupRequest) => call<{ message: string }>("POST", "/api/setup", req),
};

/** This page's id for the server (events meant for one window: the system-wide music keys). */
export const WINDOW_ID = typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

/** Subscribe to server events. EventSource reconnects by itself. */
export function subscribe(onEvent: (ev: ServerEvent) => void, onConnection: (connected: boolean) => void): () => void {
  const es = new EventSource(`/api/events?client=${WINDOW_ID}`);
  es.onopen = () => onConnection(true);
  es.onerror = () => onConnection(false);
  es.onmessage = (m) => {
    try {
      onEvent(JSON.parse(m.data as string) as ServerEvent);
    } catch {
      /* ignore malformed */
    }
  };
  return () => es.close();
}
