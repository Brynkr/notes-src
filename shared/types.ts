// Types shared by the server and the web UI.

import type { JamaRich } from "./jamarich.ts";

export interface NoteMeta {
  /** Relative to the notes root, POSIX separators, e.g. "20261125-221000-git-notes.md". */
  path: string;
  title: string;
  modifiedMs: number;
  tags: string[];
  /** True for "... (conflict YYYY-MM-DD host).md" copies. */
  conflict: boolean;
  /** sha256 of the file's bytes. Lets HTTP clients (KindleHub, scripts) sync only what changed. */
  hash: string;
}

export interface NoteContent {
  path: string;
  text: string;
  /** sha256 of the bytes on disk. Send it back as baseHash when saving. */
  hash: string;
  /** Code files only: indentation from .editorconfig files, when one applies. */
  indent?: IndentStyle;
}

/** How a file is indented (from .editorconfig, or detected by the editor). */
export interface IndentStyle {
  style: "tab" | "space";
  /** Columns per indent level. */
  size: number;
  /** Columns a tab character takes. */
  tabWidth: number;
}

export interface SaveRequest {
  path: string;
  text: string;
  /** Hash the client's text was based on; null if the client believes the file is new. */
  baseHash: string | null;
}

export interface SaveResponse {
  hash: string;
  /** Set when the file had changed on disk: the disk version was saved here. */
  conflictCopy?: string;
  /** Set when the note had moved (into Home/) and was saved there instead of at the path asked for. */
  path?: string;
}

/** An IDE-mode folder outside the notes repo; its files are addressed as "@<id>/<path>". */
export interface OutsideFolder {
  id: string;
  name: string;
  path: string;
}

/** A picture or a PDF in a folder shown by the viewer modes. */
export interface ViewerEntry {
  name: string;
  size: number;
  mtimeMs: number;
}

/** One folder on this computer, as the image and PDF viewer modes list it (GET /api/viewer/list). */
export interface ViewerListing {
  /** The folder listed (absolute). */
  path: string;
  /** Its parent, or null at the top of a drive. */
  parent: string | null;
  /** The server's path separator, for joining `path` to a name. */
  sep: string;
  /** Sub-folders (names), hidden ones left out. */
  dirs: string[];
  /** The mode's files in this folder (pictures, or PDFs), in name order. */
  files: ViewerEntry[];
  /** True when the folder holds more files than are listed. */
  more: boolean;
  /** The file to open, when the path asked for was a file rather than a folder. */
  select: string | null;
  /** Places to jump to: home, Pictures or Documents, the notes folder, drives. */
  places: { name: string; path: string }[];
}

/** A file changed in the working tree or in a commit (IDE mode's Changes panel). */
export interface ChangeEntry {
  path: string;
  /** A added, M modified, D deleted. */
  status: "A" | "M" | "D";
}

/** Git for an IDE outside folder that is a git repository (repo: false otherwise). Paths are "@<id>/…". */
export interface ProjectGitStatus {
  id: string;
  repo: boolean;
  branch: string | null;
  /** e.g. "origin/main"; null when the branch tracks nothing. */
  upstream: string | null;
  /** Commits to push / to pull (as of the last fetch). */
  ahead: number;
  behind: number;
  changes: ChangeEntry[];
}

export interface CommitEntry {
  commit: string;
  /** First parent, for diffing; null for the first commit. */
  parent: string | null;
  timeMs: number;
  /** Machine name from an auto-commit message, if it is one. */
  machine: string | null;
  message: string;
  files: ChangeEntry[];
}

export type SyncState = "synced" | "syncing" | "offline" | "conflict" | "error" | "local" | "disabled";

export interface SyncStatusDto {
  state: SyncState;
  lastSyncMs: number | null;
  lastAttemptMs: number | null;
  message: string | null;
  /** Notes-root-relative paths of conflict copies. */
  conflicts: string[];
  ahead: number;
  /**
   * Files left out of sync (repo-relative path, bytes): too big, or, with
   * reason "ignored", notes or folders (path ending "/") a git ignore rule hides.
   */
  skipped: { path: string; size: number; reason?: "ignored" }[];
}

export interface SearchHit {
  path: string;
  title: string;
  /** Snippet text with \u0001 ... \u0002 around matches. Escape it, then replace the markers. */
  snippet: string;
}

export interface HistoryEntry {
  commit: string;
  timeMs: number;
  /** Machine that made the change (from the auto-commit message), if known. */
  machine: string | null;
  message: string;
  /** Repo-relative path of the note in that commit (it may have been in the Trash). */
  file: string;
}

export interface TrashItem {
  /** Path inside the Trash; it's the note's original path (plus "-2" etc. if needed). */
  path: string;
  title: string;
  deletedMs: number;
  size: number;
}

export interface Backlink {
  path: string;
  title: string;
  /** The line of the linking note that contains the link. */
  context: string;
}

export interface AppInfo {
  /** False until a notes folder is set up: the UI shows the setup screen. */
  configured: boolean;
  /** Why the notes folder couldn't be opened, if it couldn't. */
  setupError: string | null;
  machineName: string;
  repoPath: string;
  notesDir: string;
  remote: string;
  branch: string;
  version: string;
  /** The version plus what was built, e.g. "0.4.2+9 54e4443" (commits since the release, then the commit). */
  build: string;
  defaultRepoPath: string;
  platform: string;
  /** True when this server only listens on this computer (desktop use). */
  local: boolean;
  /** The terminal panel is available (desktop only: never when other machines can reach the server). */
  terminal: boolean;
  /** Language servers can be run (desktop only, like the terminal): IDE mode's Comprehensive level. */
  lsp?: boolean;
  /** The music player can be used (desktop only, like the terminal). */
  music: boolean;
  /** The music keys can work system-wide, in other programs too (Windows, with notes-hotkeys.exe built). */
  globalKeys?: boolean;
  /** The podcast player can be used (desktop only, like the music player). */
  podcasts?: boolean;
  /** The audiobook player can be used (desktop only, like the podcast player). */
  audiobooks?: boolean;
  /** The image and PDF viewer modes can be used (desktop only: they browse this computer's folders). */
  viewers?: boolean;
  /** The server can watch the computer's volume, so the players can pause when it's turned to 0 (desktop only). */
  systemVolume?: boolean;
  /** Jama Connect address for linking Jama IDs; "" when not set. */
  jamaUrl: string;
  /** Hover previews can be shown: the address, an API client ID and its secret are all set. */
  jamaPreview: boolean;
  /** A Confluence account is set up here, so notes can be linked to pages. */
  confluence: boolean;
  /** Dictation can use a local Whisper here (desktop only); whisperReady when it's set up. */
  dictation?: boolean;
  whisperReady?: boolean;
}

export interface SettingsDto {
  repoPath: string;
  notesDir: string;
  remote: string;
  branch: string;
  machineName: string;
  sync: boolean;
  syncIdleSeconds: number;
  syncIntervalSeconds: number;
  /** URL of the sync remote from git config; null if none. */
  remoteUrl: string | null;
  host: string;
  port: number;
  allowedHosts: string[];
  hasPassword: boolean;
  configFile: string;
  dataDir: string;
  version: string;
  build: string;
  /** Settings currently forced by command-line flags (saved changes apply once started without them). */
  fromCommandLine: string[];
  /** This machine's SSH public key, to add to GitHub as a deploy key. */
  sshPublicKey: string | null;
  jamaUrl: string;
  /** Jama API client ID for hover previews ("" = none). */
  jamaClientId: string;
  /** Whether the client secret is saved (the secret itself is never sent back). */
  jamaSecretSet: boolean;
  /** Where secrets are kept on this machine ("Windows Credential Manager", …), or null if there's no usable store. */
  jamaSecretStore: string | null;
  /** The Jama reader keeps the items it has read in Notes' data folder (never in the notes), so they open at once next time. Off = in memory only. */
  jamaCacheOnDisk: boolean;
  /** The music player's folders, in the order they were added. Desktop only. */
  musicFolders: string[];
}

export type SettingsPatch = Partial<
  Pick<SettingsDto, "repoPath" | "notesDir" | "remote" | "branch" | "machineName" | "sync" | "syncIdleSeconds" | "syncIntervalSeconds" | "remoteUrl" | "host" | "port" | "allowedHosts" | "jamaUrl" | "jamaClientId" | "jamaCacheOnDisk" | "musicFolders">
> & {
  /** One music folder in place of the list ("" = none); from when there could only be one. */
  musicFolder?: string;
  /** Write-only: saved in the OS credential store. null or "" removes it. */
  jamaClientSecret?: string | null;
};

export interface SettingsResult {
  settings: SettingsDto;
  /** Listening address/port changes only apply after a restart. */
  restartRequired: boolean;
  message: string;
}

export interface RemoteTestResult {
  ok: boolean;
  message: string;
  empty?: boolean;
  branches?: string[];
}

export interface SetupRequest {
  repoPath: string;
  remoteUrl: string | null;
  machineName: string;
}

export type ServerEvent =
  | { type: "status"; status: SyncStatusDto }
  | { type: "note-changed"; path: string; hash: string }
  | { type: "note-deleted"; path: string }
  /**
   * The list changed. With `changed`, only those notes did (edited or new, nothing
   * removed or moved): a client may update them in its copy instead of fetching the list.
   * Also sent for IDE files (text/code files, outside folders as "@id/…"), with `size`.
   */
  | { type: "notes-changed"; changed?: (NoteMeta & { size?: number })[] }
  /** A mode's pinned notes or sidebar order changed (GET /api/order again). */
  | { type: "order-changed" }
  /** Settings changed the notes folder or sync setup: reload the page. */
  | { type: "reconfigured" }
  /** The music library changed (scan progress or finished, another folder): GET /api/music again. */
  | { type: "music-changed"; version: number }
  /** The genres given to artists (the music player's playlists) changed, here or by a sync: GET /api/music/genres again unless you have this version. */
  | { type: "music-genres"; version: number }
  /** A system-wide music key was pressed (sent only to the window that gets them; see POST /api/music/keys). */
  | { type: "music-key"; command: string }
  /** The computer's volume went to 0 or was muted (silent), or came back. Only while a window watches it (POST /api/system-volume). */
  | { type: "system-volume"; silent: boolean }
  /** Podcasts changed (subscribed, refreshed, a download finished): GET /api/podcasts again unless you have this version. */
  | { type: "podcasts-changed"; version: number }
  /** A podcast episode is downloading: bytes so far, of `size` (0 = not known). About once a second. */
  | { type: "podcast-download"; id: string; got: number; size: number }
  /** Where another window got to in an episode. */
  | { type: "podcast-progress"; id: string; state: EpisodeStateDto }
  /** The audiobook library changed (a scan, another folder): GET /api/audiobooks again unless you have this version. */
  | { type: "audiobooks-changed"; version: number }
  /** Where a window got to in a book, or that it was marked finished (or not). */
  | { type: "audiobook-progress"; id: string; state: AudiobookStateDto }
  /** A note linked to a Confluence page synced, failed, or needs a choice (see ConfluenceStatusDto). */
  | { type: "confluence"; status: ConfluenceStatusDto };

/** A note linked to a Confluence page: how its syncing stands on this computer. */
export interface ConfluenceStatusDto {
  path: string;
  /** idle: linked, not synced since the server started; unlinked: not (any more). */
  state: "idle" | "syncing" | "synced" | "conflict" | "error" | "unlinked";
  /** What happened (an error, or what the last sync did). */
  message: string;
  /** The page in the browser. */
  webUrl: string;
  /** When (ms). */
  at: number;
}

/** Local Whisper (whisper.cpp) for dictation, on this computer. */
export interface DictationConfigDto {
  /** whisper.cpp's program (whisper-cli). "" = not set up. */
  whisperPath: string;
  /** A ggml model file, e.g. ggml-base.en.bin. */
  whisperModel: string;
  /** Spoken language ("en", "de", … or "auto"). */
  language: string;
}

/** Words from a piece of audio; segment times in seconds from its start. */
export interface TranscriptDto {
  text: string;
  segments: { start: number; end: number; text: string }[];
}

/** The Confluence account on this computer (the token itself is never sent back). */
export interface ConfluenceAccountDto {
  /** Site address, e.g. https://acme.atlassian.net/wiki ("" = not set up). */
  url: string;
  /** Atlassian account email; "" for a Data Center personal access token. */
  email: string;
  tokenSet: boolean;
  /** Where the token is kept (the OS credential store's name), or null if there's none usable. */
  tokenStore: string | null;
}

export const MARK_START = "\u0001";
export const MARK_END = "\u0002";

/** A terminal panel session (GET/POST /api/terminal). */
export interface TerminalSessionDto {
  id: string;
  label: string;
  /** The shell's exit code once it has ended. */
  exited: number | null;
  /** One command rather than a shell to type into (a test run): it ends when the command does. */
  run?: true;
}

/** Where a RemoteVnV test run would start and the script it would use (GET /api/testrun). */
export interface TestRunInfoDto {
  /** The folder the run starts in: the top of the repository the test file is in. */
  cwd: string;
  /** The script as the command line names it ("./tools/RemoteVnV.sh"), or null when it wasn't found. */
  script: string | null;
}

/** A test run that has started (POST /api/testrun): its terminal session, and the command line. */
export interface TestRunDto extends TerminalSessionDto {
  command: string;
}

export interface TerminalListDto {
  shells: { id: string; label: string }[];
  sessions: TerminalSessionDto[];
}

/** A language IDE mode's Comprehensive level has a language server for (C and C++ share clangd). */
export type LspKind = "cpp" | "python";

/** One language in GET /api/lsp: the server found for it on this computer, if any. */
export interface LspServerDto {
  kind: LspKind;
  /** "C / C++", "Python". */
  label: string;
  /** The language server found ("clangd", "pyright"), or null when none is installed. */
  name: string | null;
  /** Where it was found. */
  path: string | null;
  /** How to install one (shown when none was found). */
  install: string;
}

/** A folder language servers can work in: the notes folder (prefix "") or an outside folder ("@<id>/"), as a file: address. */
export interface LspRootDto {
  prefix: string;
  uri: string;
}

/** GET /api/lsp. */
export interface LspInfoDto {
  servers: LspServerDto[];
  roots: LspRootDto[];
}

/** A language server session (POST /api/lsp); it starts when the page connects to /api/lsp/socket with the ticket. */
export interface LspSessionDto {
  id: string;
  /** One-time ticket for the WebSocket. */
  ticket: string;
  kind: LspKind;
  name: string;
  /** The folder it works in: the app's path prefix ("" or "@<id>/") and its file: address. */
  prefix: string;
  rootUri: string;
  /** The project's own Python (a virtual environment in the folder), when it has one. */
  python: string | null;
  /**
   * C and C++: whether the folder says how it is built (compile_commands.json, compile_flags.txt
   * or .clangd). Without one clangd guesses the flags, and reports errors that aren't there.
   */
  buildKnown: boolean | null;
}

/** A track in the music library (GET /api/music). Missing tags are filled from the file and folder names. */
export interface MusicTrackDto {
  id: string;
  /** Which music folder it's in: an index into MusicLibraryDto.folders. */
  root: number;
  /** Inside that music folder, "/"-separated. */
  path: string;
  title: string;
  artist: string;
  album: string;
  albumArtist: string;
  track: number | null;
  disc: number | null;
  year: number | null;
  genre: string;
  /** Seconds, when known. */
  duration: number | null;
  /** Has an embedded picture (GET /api/music/cover also finds cover.jpg and the like). */
  cover: boolean;
  /** The folder it's in, inside its music folder ("" at the top). */
  folder: string;
}

/** Tags to change in a song's file (POST /api/music/tags): a field left out stays as it is; "" or null takes the tag out. */
export interface MusicTagEdit {
  title?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  genre?: string;
  year?: number | null;
  track?: number | null;
  disc?: number | null;
}

export interface MusicTagResultDto {
  /** The songs that were rewritten, as they are now. */
  tracks: MusicTrackDto[];
  /** The ones that weren't (their files are as they were), and why. */
  failed: { id: string; path: string; error: string }[];
  /** The library's version after the edit. */
  version: number;
}

export interface MusicLibraryDto {
  /** The music folders, in the order they were added. */
  folders: string[];
  /** The first of them ("" = none); from when there could only be one. */
  folder: string;
  /** Changes whenever anything here does; the music-changed event carries it too. */
  version: number;
  /** Changes when a cover may have (a scan found a change, or Rescan): goes on cover addresses as `&v=`, so the browser can keep them for good. Absent from older servers. */
  covers?: number;
  scanning: boolean;
  /** Couldn't get the library at all (the page sets this when the fetch fails); null from the server. */
  error: string | null;
  /** Folders in `folders` that aren't on this computer now (moved, renamed, a drive unplugged): no songs from them until they're back. */
  missing: string[];
  /** Songs taken out of the library (POST /api/music/hide), still on disk; POST /api/music/unhide brings them back. Absent from older servers. */
  hidden?: number;
  tracks: MusicTrackDto[];
}

/** The genres given to artists in the music player (GET /api/music/genres); each genre is a playlist of their songs. */
export interface MusicGenresDto {
  /** Changes whenever they do; the music-genres event carries it too. */
  version: number;
  /** false: there's no notes folder to keep them in (they can't be changed until there is). */
  available: boolean;
  /** Sync is on, so they go to the other computers with the notes. */
  synced: boolean;
  /** Artist (as the library shows it: album artist, else artist) → their genres, in the order given; [] = all taken off. An artist not listed has the ones their songs' tags say (web/ui/musicgenres.ts). */
  artists: Record<string, string[]>;
}

/** A Jama item for a hover preview (GET /api/jama/item). */
export interface JamaItemDto {
  /** The ID that was asked for. */
  id: string;
  jamaId: number;
  documentKey: string;
  globalId: string;
  name: string;
  /** Item type, e.g. "Requirement" ("" if unknown). */
  type: string;
  project: string;
  /** Plain-text start of the description. */
  description: string;
  /** ISO date, when known. */
  modified: string | null;
  /** Opens the item itself in Jama. */
  url: string;
}

// --- the Jama reader (GET /api/jama/view, /list, /search) --------------------------------------

/** An item named in one of the reader's lists: a child, a linked item, a step of the way down to an item, a search result. */
export interface JamaRowDto {
  /** Jama's own number for the item: what the reader opens it by. */
  jamaId: number;
  documentKey: string;
  globalId: string;
  name: string;
  /** Item type, e.g. "Requirement" ("" if unknown). */
  type: string;
  /** A set or a folder: it holds items rather than being one. */
  container?: boolean;
  /** A project, not an item (`jamaId` is then the project's number): it opens as the project's top level (`kind=roots`). */
  isProject?: boolean;
  /** Search results: the project it is in. A project in the list of projects: the folder of projects it is in. */
  project?: string;
  /** Linked items: the relationship's name ("Verified by"; "" if unknown) and whether Jama marks the link suspect. */
  relation?: string;
  suspect?: boolean;
}

/** One of an item's filled-in fields, by the label Jama shows. */
export interface JamaFieldDto {
  label: string;
  /** "rich" has `rich` (formatted text, a table of test steps); "date" is an ISO date; "link" a web address. */
  kind: "text" | "date" | "link" | "rich";
  value: string;
  rich?: JamaRich[];
}

/** A whole Jama item, for the reader. */
export interface JamaViewDto {
  jamaId: number;
  documentKey: string;
  globalId: string;
  name: string;
  /** Item type, e.g. "Requirement" ("" if unknown). */
  type: string;
  container: boolean;
  project: string;
  /** Jama's number for its project (for `kind=roots`), when known. */
  projectId: number | null;
  /** Its Status field's value ("" when it has none). */
  status: string;
  description: JamaRich[];
  /** Its other filled-in fields, in the item type's own order. */
  fields: JamaFieldDto[];
  /** ISO dates and people's names, when known ("" / null otherwise). */
  created: string | null;
  createdBy: string;
  modified: string | null;
  modifiedBy: string;
  /** Someone has it locked for editing in Jama. */
  locked: boolean;
  /** The item it sits under (null at the top of a project). */
  parentId: number | null;
  /** Opens the item itself in Jama. */
  url: string;
  /** Parts Jama wouldn't give (shown under the item, so a half-read item isn't taken for a whole one). */
  problems: string[];
  /** When Notes read it from Jama (ms). */
  fetched: number;
  /** Changes when anything above changes. */
  hash: string;
  /** From Notes' own copy, and old enough to be worth asking again with `fresh=1`. */
  stale?: boolean;
}

/**
 * "path": from the top of the project down to the item's parent. "children", "upstream",
 * "downstream": the items around an item, in pages of up to 50. "projects": every project (no item
 * needed). "roots": the top level of a project (`id` is then the project's number), in pages of up to 50.
 */
export type JamaListKind = "path" | "children" | "upstream" | "downstream" | "projects" | "roots";

export interface JamaListDto {
  items: JamaRowDto[];
  /** How many there are in all (more than `items` when there are further pages). */
  total: number;
  startAt: number;
  fetched: number;
  hash: string;
  stale?: boolean;
}

// --- podcasts (GET /api/podcasts and friends; desktop only) ----------------------------------

/** A podcast you follow (or one being looked at before following it). */
export interface PodcastDto {
  /** Its feed's address: the podcast's id everywhere. */
  url: string;
  title: string;
  author: string;
  /** Its picture (through GET /api/podcasts/art). */
  image: string;
  /** Plain text, shortened. */
  description: string;
  /** Its web page. */
  link: string;
  /** "serial" (listen in order) or "episodic"/"". */
  kind: string;
  /** New episodes download by themselves. */
  autoDownload: boolean;
  /** When it was followed (0 = not followed). */
  added: number;
  /** When the feed was last read. */
  refreshed: number;
  /** The last read failed: why. */
  error: string | null;
  /** How many episodes the feed has. */
  episodes: number;
  /** When the newest one came out. */
  latest: number;
}

export interface EpisodeDto {
  id: string;
  /** The podcast's feed address (PodcastDto.url). */
  feed: string;
  title: string;
  /** ms; 0 = not known. */
  published: number;
  /** Seconds, when the feed says. */
  duration: number | null;
  /** The audio file, online. */
  url: string;
  type: string;
  size: number;
  /** Its own picture, when it has one ("" = the podcast's). */
  image: string;
  /** The start of the show notes, as plain text. */
  summary: string;
  season: number | null;
  episode: number | null;
}

/** How far you got (positions are kept on this computer). */
export interface EpisodeStateDto {
  /** Seconds. */
  pos: number;
  /** Seconds, when known. */
  dur: number | null;
  played: boolean;
  /** ms, when this last changed. */
  at: number;
}

export interface PodcastDownloadDto {
  done: boolean;
  /** Bytes so far (all of them once done). */
  got: number;
  /** Bytes in all; 0 = not known yet. */
  size: number;
  error: string | null;
}

export interface PodcastLibraryDto {
  /** Changes whenever anything here does; podcasts-changed carries it too. */
  version: number;
  /** Feeds are being read now. */
  refreshing: boolean;
  podcasts: PodcastDto[];
  /** The latest episodes of each podcast you follow, and every episode that's queued, downloaded or part-played. */
  episodes: EpisodeDto[];
  /** By episode id: only episodes that were started or played. */
  state: Record<string, EpisodeStateDto>;
  /** By episode id. */
  downloads: Record<string, PodcastDownloadDto>;
  /** The playlist: episode ids in order. */
  queue: string[];
  /** Follows, positions and the playlist are kept in the notes repo too (synced to the other computers). */
  synced: boolean;
}

/** One podcast with all its episodes (GET /api/podcasts/feed). */
export interface PodcastFeedDto {
  podcast: PodcastDto;
  subscribed: boolean;
  episodes: EpisodeDto[];
}

/** A podcast found in the online directory (search, charts). */
export interface DirectoryPodcastDto {
  /** The directory's id for it. */
  id: number;
  title: string;
  author: string;
  image: string;
  /** Its feed: follow this. */
  feedUrl: string;
  genre: string;
  /** Episodes, when the directory says. */
  episodes: number;
}

// --- audiobooks (GET /api/audiobooks and friends; desktop only) ------------------------------

/** A chapter: where it starts. It ends where the next one in the same part starts, else with its part. */
export interface AudiobookChapterDto {
  title: string;
  /** Which file of the book: an index into AudiobookDto.parts. */
  part: number;
  /** Seconds from the start of that file. */
  start: number;
}

/** A book: one audio file, or a folder of them (its parts, in natural order of their names). */
export interface AudiobookDto {
  id: string;
  title: string;
  author: string;
  narrator: string;
  year: number | null;
  /** Each part's length in seconds, in playing order (null = not known until it's played). */
  parts: (number | null)[];
  /** Seconds in all; null when a part's length isn't known. */
  duration: number | null;
  /** From the files (M4B chapters, MP3 CHAP frames), else one per part. */
  chapters: AudiobookChapterDto[];
  /** "" = no picture; else a token for GET /api/audiobooks/cover?id=…&v=<token> (it changes when the picture's file does). */
  cover: string;
  /** Which library folder it's in: an index into AudiobookLibraryDto.folders. */
  root: number;
  /** The file or folder, inside that library folder ("/"-separated). */
  path: string;
  /** ms: when its newest file last changed (for "recently added"). */
  added: number;
}

/** Where you got to in a book (kept on this computer). */
export interface AudiobookStateDto {
  /** Which part (file). */
  part: number;
  /** Seconds into that part. */
  pos: number;
  finished: boolean;
  /** ms, when this last changed. */
  at: number;
}

export interface AudiobookLibraryDto {
  /** Changes whenever anything here does; audiobooks-changed carries it too. */
  version: number;
  /** The folders books are looked for in, in the order they were added. */
  folders: string[];
  /** Folders in that list that aren't there now (moved, renamed, a drive unplugged). */
  missing: string[];
  scanning: boolean;
  books: AudiobookDto[];
  /** By book id: only books that were started or finished. */
  state: Record<string, AudiobookStateDto>;
}
