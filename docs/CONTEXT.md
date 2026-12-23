# Context: catch up quickly

The short version of this project, for a new session. Read this first. It replaces reading `HANDOVER.md` end to end: HANDOVER is about 35,000 tokens, mostly a dated decision log. Read HANDOVER by section when a task needs it (the table at the end says which). Keep this file current: when a change adds a module, moves a responsibility or adds a rule, update the map below in the same commit. Keep it under about 250 lines.

## What it is

A Git-backed Markdown notes app for one owner on Windows, Linux, macOS and a Raspberry Pi 2.
- A Node/TypeScript server (`server/`), with no runtime npm dependencies, serves a CodeMirror web UI (`web/`).
- Notes are `.md` files in a git repo. The server syncs them by running the system `git` binary.
- The desktop opens a small native window (`desktop/`: WebView2, WebKitGTK, WKWebView). The phone uses the Pi's web UI over Tailscale. KindleHub (a KOReader plugin) talks to `docs/API.md`.
- Two modes: notes in `Home/` and `Work/`. IDE mode turns the sidebar into a file tree for code, including "outside folders" that aren't in the repo.
- IDE mode has two levels (Settings → IDE mode, per device): **Basic**, the fast editor, and **Comprehensive**, which adds language servers (clangd, Pyright) for C, C++ and Python: problems, completions, go to definition, references, rename, formatting, quick fixes. Desktop only. Nothing of Comprehensive is loaded or run in Basic or in notes mode.
- Two viewer modes beside IDE mode in the top bar (desktop only, read-only): an image viewer in the spirit of FastStone (folders, thumbnails, one picture over the window) and a PDF viewer in the spirit of SumatraPDF (tabs, bookmarks, find; pdf.js). They browse any folder on this computer.
- Optional add-ons, all desktop only: terminal, music player, podcast player, audiobook player.
- Jama reader add-on (per device, off by default, Work mode only): Ctrl+click a Jama ID to read the whole item in a panel beside the note (text, fields, path, children, trace links), or walk down from the list of projects; read-only, through Jama's REST API with the API client the hover previews use.
- Image viewer add-on (per device, off by default, works everywhere): click a picture in a note to see it over the window, hold to zoom.
- Dictation and project logs (per device, off by default): speech into a note through a local Whisper (whisper.cpp on the desktop) or the browser's own recognition; words may trail behind the speaker (a slow computer, or "Transcribe after I stop") and survive a closed window; a project log note gathers its meeting notes' decisions and actions.
- Confluence links (any device; account per computer): right-click a note to link it to a Confluence page, then saves go to the page and page edits come back. Separate from git sync.
- Obsidian extras (per device, off by default): link previews, heading links, #tags, unlinked mentions, link updates on rename, templates, callouts, word count, folding, random note.

## The running picture

```
desktop window / browser / phone ──HTTP+SSE──> server/http.ts ──> NotesRuntime (one notes folder)
                                     (WebSocket: terminal)            NoteStore (all note writes)
                                                                      SyncEngine + Scheduler ──> git.ts ──> git
                                                                      Watcher, SearchIndex (SQLite FTS5)
                                   main.ts also owns: MusicLibrary, Podcasts, Audiobooks, Terminals, OutsideFolders, GlobalKeys,
                                                                      ConfluenceSync, Dictation
```
- `exposed()` (other machines can reach the server, e.g. the Pi) turns off the desktop-only features. Their routes answer 403.
- `NotesRuntime` (`server/runtime.ts`) holds everything tied to one notes folder. Settings can stop it and start another without restarting the process.
- Events go to pages over SSE (`GET /api/events`), typed as `ServerEvent` in `shared/types.ts`.

## Where state lives

| What | Where |
|---|---|
| Notes, `.trash/`, each mode's `.notes-order` (pins, order), `images/`, `.podcasts/<machine>.json`, `.music/<machine>.json` (artists' genres) | the notes repo, committed by sync |
| Settings (`config.json`) | `configDir()`: `%APPDATA%\notes-app`, `~/.config/notes-app` |
| Search index, note cache, logs (`logs/notes.log`), music cache, `confluence.json` (which notes are linked to which page, per computer), `podcasts/` (state, feeds, downloads, art), `audiobooks/` (its folders, where each book got to, the tag and chapter cache; per computer, not synced) | `dataDir()`: `%LOCALAPPDATA%\notes-app`, `~/.local/share/notes-app` |
| Jama items the reader has read (`jama-cache/<site>/`: one file per item, `meta.json` for field names, pick lists and people; never in the notes repo; Settings → Links can switch it off) | `dataDir()`, per computer |
| Secrets (Jama API secret, Confluence API token) | the OS credential store (`server/secrets.ts`) |
| Layout, open panes, appearance prefs, players' "now playing" | the page's `localStorage` (`notes-app:*:v1` keys), per device |

## Module map

The biggest files are marked ⚠. Search them with Grep and read line ranges rather than whole files.

**server/**
- `main.ts` ⚠: entry. CLI, settings, starting and swapping the runtime, wiring add-ons, shutdown (podcasts flush, then final sync).
- `http.ts` ⚠ (1.2k lines): every route is one `case "METHOD /path"` in one switch. Auth, CSRF (`X-Notes-App` header), Host checks, SSE, static files, `sendFile` with Range. `AppContext` is how main.ts hands it things.
- `runtime.ts`: `NotesRuntime`. Start, `saved()` (indexing and sync scheduling), events on merges, `podcastRepo()`, history and diagnostics.
- `notes.ts` ⚠: `NoteStore`, the single write path. Worktree lock, `baseHash` conflict check, `.trash`, images, order file, podcast files, folder list.
- `git.ts`: the only place git is spawned (`Git.run` / `Git.exclusive` queue; `log`, `show`, `cat-file` and `ls-tree` have a second lane so history doesn't wait behind a fetch). A timeout kills git and its transport. Classifies errors.
- `sync.ts`: `SyncEngine` (commit, fetch, merge, conflict copies, merges `.notes-order` and podcast files, push and retry) and `SyncScheduler` (idle, interval, focus, shutdown).
- `watcher.ts` (file watching and rescans: on Linux `TreeWatcher`, one watch per folder, because Node's own recursive watch there lists a folder again on every change; elsewhere the system's recursive watch), `search.ts` (FTS5; snippets for a typed prefix are asked for by the words it stands for, `spelledOut`), `settings.ts` (validate, clone or adopt, remote), `config.ts` (config, flags, dirs, password hash).
- `log.ts` (event log), `diagnostics.ts` (route timings), `appwindow.ts` (opening the native window), `sea.ts` (single-executable mode).
- `confluence.ts`: `ConfluenceClient` (Cloud v2 / Data Center v1 REST, Basic or Bearer) and `ConfluenceSync` (link, pull/push/conflict per note, 3 s after a save; state in `confluence.json`). `dictation.ts`: runs whisper.cpp on posted WAV, one at a time.
- IDE mode: `folders.ts` (outside folders), `projectgit.ts` (git for those: commit, pull, push; never destructive), `editorconfig.ts`, `testrun.ts` (RemoteVnV test runs: the top of the repository a test file is in, where the script is, and the command line; the run itself is a one-command session of `terminal.ts`).
- IDE mode, Comprehensive level: `lsp.ts` (`LanguageServers`: finds clangd / Pyright / pylsp on this computer, starts one per session when a page connects, and relays the Language Server Protocol between a WebSocket and the server's stdio; which files the page may read through it; made only when a page first asks).
- Viewer modes: `viewer.ts` (`ViewerFiles`: list a folder on this computer, name a picture or PDF for `sendFile`; nothing else is ever sent, nothing is written).
- Add-ons: `terminal.ts` and `ws.ts` (PTY helper and WebSocket), `music.ts`, `musictags.ts` (library and tag readers) and `musicwrite.ts` (writes edited tags into the owner's files; loaded on first edit), `musicgenres.ts` (artists' genres, kept in the notes repo; read only when a page asks), `podcasts.ts` ⚠ and `feeds.ts` (podcast library, Apple directory, RSS/Atom/OPML parser), `audiobooks.ts` and `audiobooktags.ts` (audiobook library: files grouped into books, positions, cache; chapters and narrator from M4B and MP3; nothing read until a page asks), `hotkeys.ts` (system-wide keys via `notes-hotkeys.exe`), `sysvolume.ts` (watches the computer's volume while a window plays, for pause at 0: `notes-volume.exe`, `wpctl`/`pactl`/`amixer` (read when `pactl subscribe` says the output changed, else once a second), `osascript`), `jama.ts` (`JamaClient`: Jama's REST API for the hover previews and the reader; every request to Jama goes through it: four at a time, ten at once and then four a second, one sign-in shared, the wait Jama asks for on a 429), `jamareader.ts` (`JamaReader`: whole items, the lists around them, search and pictures for the Jama reader; what it has read is kept in memory and in `jama-cache/`, given at once and marked `stale` when old; each part Jama refuses is left out and named rather than failing the item), `secrets.ts`.

**shared/** (used by both sides; pure, unit-tested)
- `types.ts`: every API and event type. Change this first when an API changes.
- `files.ts` (which files count as notes, text or hidden), `modes.ts` (Home/Work), `markdown.ts` (titles, front matter), `links.ts` (`[[wiki links]]`), `fuzzy.ts`, `tables.ts` (splitting and lining up Markdown tables).
- `viewer.ts` (which files the viewer modes open, file-manager order, joining and splitting paths with either separator).
- `jamarich.ts` (Jama's rich-text HTML parsed into a small safe tree, which is all the page ever gets of it), `jamamd.ts` (that tree as Markdown, for the reader's "Insert as quote").
- `confluence.ts` (Confluence storage XHTML ↔ Markdown; unknown blocks pass through as ```` ```confluence ```` fences), `dictation.ts` (where late words go in a note edited since), `projectlog.ts` (project log front matter, meeting notes, the generated log section), `calc.ts` (the calculator's BigInt expression parser).
- `searchquery.ts` (how a search box query is read: its `tag:` words, its plain words, and where the words are in a text; the server runs the search with it, the page uses it to open a note picked from the results at the match, to take the title out of a result's snippet, and offline to search titles and tags), `notecopy.ts` (what "Duplicate" makes).
- `testrun.ts` (RemoteVnV test runs: which lines of a Python file are tests, which files are testware, the script picked from a file list, the arguments and their quoting).
- `order.ts` (sidebar order file and its merge), `podcastsync.ts` (podcast file and its merge), `musicgenres.ts` (the genres file and its merge), `musicdupes.ts` (finding duplicate songs), `conflicts.ts`, `diff.ts`, `grep.ts`, `gitproblems.ts`, `podcasts.ts` (genres, countries), `version.ts`.

**web/**
- `main.ts` ⚠ (1.4k lines): wires the whole UI. The command and key table (`app(...)` entries), server events, the add-on loaders (`loadMusic`, `loadPodcasts`, `loadBooks`, `loadTerminal`), and dialogs loaded on demand.
- `api.ts`: fetch wrappers, one per route.
- `state/`: `buffers.ts` (one buffer per open file, autosave, crash stash), `workspace.ts` (layout, panes, tabs), `navhistory.ts` (Alt+Left/Right back and forward; the notes shown lately, which "Go to note" lists first), `mode.ts`, `ide.ts`, `view.ts` (the editor, or the image or PDF viewer over it).
- `viewer/` (the two viewer modes; each mode is its own chunk, with `static/viewers.css`, loaded when first switched to; `main.ts` knows them only through `mode.ts`'s `ViewerMode`): `images.ts` (folder grid: only the tiles near the view) and `imageview.ts` (one picture over the window: preloading, zoom, pan, turn; sums in `imagemath.ts`), `thumbs.ts` (thumbnails made in the page, kept in IndexedDB), `foldertree.ts` (the sidebar's path box, places and folder tree, shared by both), `pdf.ts` (tabs, toolbar, bookmarks, start page) and `pdfdoc.ts` ⚠ (one document: pages, zoom, text layer, find, links; the only file that imports pdf.js, loaded on the first open), `pdffind.ts` and `pdfstate.ts` (pure: text search; remembered places, tabs and page layout sums), `files.ts`, `icons.ts`.
- `editor/`: `cm.ts` (CodeMirror setup; panes sharing a buffer replay edits), `wikilinks.ts` (link styling on the lines in view; loads `typingaids.ts`, the `[[` completion and bracket closing, after start-up; `completelite.ts` and `htmllite.ts` are build-time stand-ins for packages lang-markdown imports), `searchlazy.ts` (find, Ctrl+D, match highlighting: everything from `@codemirror/search` is in `searchkit.ts`, a chunk loaded when idle or on first use; nothing else may import that package), `images.ts` (paste, previews, and `imagesAround` for the viewer), `pastelink.ts` (an address pasted over words links them), `tasks.ts` (checkboxes, and the checkbox key), `jama.ts`, `commands.ts`, `symbols.ts`, `codeextras.ts`, `lazylang.ts` and `languages.ts` (parsers load on demand), `minimap.ts`, `tabkey.ts` (the Tab key: spaces at the cursor in notes, bullet lines indent whole; Settings → Editor), `tables.ts` (Markdown table styling and Tab/Enter keys; the editing in `tableedit.ts` loads once a table shows), `frontmatter.ts` (a Markdown parser block for YAML front matter at offset 0, drawn as small muted monospace instead of a setext heading; rule from `splitFrontMatter`), `highlights.ts` (coloured highlights, `!!text!!`: `findHighlights` is pure; the colours are `highlightColors` in `appearance/themes.ts`, which marker has which is in `prefs.ts`).
- `ui/`: `panes.ts`, `sidebar.ts` (the note list makes rows only near the view: 80, then more as it scrolls), `statusbar.ts`, `switcher.ts`, `palette.ts`, `settings.ts`, `appearance.ts` (the top bar with the Appearance and Settings buttons), `appearancepanel.ts` (the Appearance dialog with the add-on switches; its own chunk, loaded on first open), `keyboard.ts`, `history.ts`, `trash.ts`, `diagnostics.ts`, `explorer.ts` and `findinfiles.ts` and `diffview.ts` (IDE mode), `terminal.ts`, `music.ts` ⚠ and `musicstore.ts` (what the player remembers in `localStorage`: the queue under its own key, written when it changes), `musicedit.ts` (the song details / rename artist dialog), `musicdupes.ts` (Duplicates…: take extra copies out of the library), `musicgenres.ts` (genres as playlists: index, songs, changes; the Playlists tab itself is in `music.ts`), `podcasts.ts` ⚠ (1.9k lines), `audiobooks.ts` ⚠ (1.5k lines; the audiobook add-on: player, bar, library and book pages), `playerparts.ts` (what the podcast and audiobook players share: icons, time formats, speed and sleep controls), `imageviewer.ts` (the image viewer add-on, its own chunk; the zoom sums in `imagezoom.ts`), `dom.ts` (the `h()` helper and icons).
- On-demand UI chunks for this group: `ui/notemenu.ts` (a note's right-click menu: side, pin, copy link, duplicate, Confluence, project log, Trash), `ui/confluence.ts` (link dialog, chip menu, account dialog), `ui/calculator.ts` (the title bar's calculator popover), `ui/dictation.ts` (recording, chunking, Whisper or browser speech, project log actions) with `ui/dictqueue.ts` (sound waiting for Whisper, kept in IndexedDB until its words are in the note; `main.ts` resumes it at start-up when `notes-app:dictation-waiting:v1` is set), `ui/jamareader.ts` (the Jama reader add-on: its panel, its status bar button, its own routes through `call`, and the hook that sends the editor's Ctrl+click on an ID to it; `static/jamareader.css` loads with it) and `ui/jamatree.ts` (the reader's tree of projects and what's in them, a chunk of its own that the reader fetches the first time the tree is shown; it reads through the reader's own lists). `editor/urlclick.ts`: Ctrl/Cmd+click a web address opens it. Split-view divider sizes are `split` in `state/workspace.ts`.
- `appearance/prefs.ts` (every per-device pref, with validation) and `themes.ts` (colours, contrast-checked). `keys/keys.ts` is the rebindable key table.
- Obsidian extras (Appearance switch; both load on demand): `editor/obsidian.ts` (hover preview, heading completion, #tags, callouts, folding) and `obsidianapp.ts` (word count, link-rename offer, templates, random note). Pure helpers in `shared/markdown.ts` (tags, headings, templates) and `shared/links.ts` (`renameLinks`, `findMentions`).
- `pauseatzero.ts`: pause at volume 0 for the players (music, podcasts, audiobooks) (their own volume, and the computer's from `system-volume` events; wired in `main.ts`).
- Music genres: `ui/genrefamilies.ts` (reads any genre tag as broad genres, "families": the rules to change when a tag lands in the wrong one) and `ui/musicgenres.ts` (each artist's genres: given by the owner, `[]` = none, else automatic from tags; the genre box's filter, playlists). `ui/episodesearch.ts`: title search on a podcast's page. All pure, tested in `tests/web/`.
- IDE mode's Comprehensive level, all on demand: `idepro.ts` (the chunk's entry: `createIdePro(deps)` gives `IdePro`, with `stop()` undoing everything; going to places, edits across files, the Problems panel, the status bar) and `pro/`: `lsp/client.ts` (JSON-RPC over the WebSocket), `lsp/manager.ts` (one server per language per folder, documents kept in step, restarts, problems by file), `lsp/editor.ts` (the CodeMirror extension and the commands), `lsp/convert.ts` (pure: positions, edits, addresses, snippets, Markdown; unit-tested), `lsp/protocol.ts` (types), `problems.ts`, `peek.ts` (a read-only file). It plugs into start-up code in three places only: `proSlot` / `setProExtension` in `editor/cm.ts`, `editor/prohooks.ts` (the key table's commands call `proHooks.run`, null until loaded), and `applyIdePro()` in `main.ts`. `static/idepro.css` loads with it.
- `native.ts` (requests to the desktop window: folder pickers, the window icon, and the clipboard's image for pastes in the Linux window, whose WebKitGTK hides it from the page), `perfmon.ts`, `errorlog.ts`, `ide.ts` (the IDE chunk's entry).
- RemoteVnV test runs (IDE mode, Work mode): `ui/testhook.ts` (in the IDE chunk: `TestRuns`, which decides at once whether a right-click is on a test and holds the tree's, the Outline's and the keys' entries) and `ui/testrun.ts` (its own chunk, loaded on first use: the menu, the product-and-flags dialog, what was run before). `ui/tabmenu.ts` (a tab's right-click menu) is in the IDE chunk too.

**Elsewhere**
- `desktop/`: `windows/NotesWindow.cs` (WebView2 host), `NotesPty.cs`, `NotesHotkeys.cs`, `NotesVolume.cs` (all C# 5, built by `scripts/build-window.mjs`); `notes-window.py` (GTK); `macos/NotesWindow.swift`.
- `scripts/`: `build.mjs` (esbuild; prints app.js size and chunks; copies pdf.js's worker, fonts and character maps to `dist/web/pdfjs/`), `update.mjs`, `package.mjs`, `build-exe.mjs`, `icons.mjs`, `git-hooks/post-merge` (auto-install after main changes).
- `installer/`: `install.ps1`, `install.sh`, uninstallers, icons.

## How things flow

- **Typing → disk → GitHub:** the page's buffer autosaves through `PUT /api/note` with `baseHash`. `NoteStore.write` takes the worktree lock and checks the hash (409 if the file changed underneath). Then `runtime.saved()` queues indexing and `scheduler.noteSaved()`. The scheduler commits, fetches, merges and pushes after an idle gap. Fetch and push never hold the worktree lock.
- **Changes from elsewhere:** a merge emits `merged(paths)`. The runtime pokes the watcher, which emits `note-changed` and `notes-changed`. A changed `.notes-order` emits `order-changed`; changed `.podcasts/` files make Podcasts re-read the repo.
- **Picking a search result:** the sidebar passes the search along with the path; `showFound` (`web/main.ts`) finds the first of the words (`findWords`), else the tag (`findTag` in `shared/markdown.ts`), and `PaneGrid.selectInActive` selects it. `Pane.selectAt` is the one way to open at a place (find in files, go to definition and heading links use it too).
- **Conflicts:** a conflict copy `name (conflict YYYY-MM-DD host).md` is kept beside the note, never with markers. Order and podcast files are merged instead.
- **Add-on pattern** (music, podcasts and audiobooks; copy it for a new one):
  - A pref switch in `prefs.ts`, plus its row in `ui/appearance.ts`.
  - A lazy `import()` in `main.ts` when the pref is on, so the code is its own chunk.
  - A server object in `main.ts` behind `exposed()`, and routes in `http.ts` that answer 403 when it's missing.
  - An `AppInfo` flag, so the page knows the feature is available.
  - Events with a version number, and `listJson()` with an ETag and 304.
  - Two add-ons sharing code: put it in a module of its own (`ui/playerparts.ts`). One add-on's chunk importing the other's file pulls that whole file in.
  - A viewer mode (`web/viewer/`) is not an add-on: it has no pref, is switched to from the top bar (`ViewStore`), and implements `ViewerMode` (`el`, `side`, `bar`, `activate`, `deactivate`, `key`, `history`). Its files come through `/api/viewer/*`, which need the app's header.
  - An add-on can bring everything itself once loaded (the Jama reader): `main.ts` holds only the loader and a small object of what it needs from the app, and the chunk adds its own panel, button, routes (`call` from `api.ts`) and editor hook, and takes them out again in `dispose()`. That keeps the start-up code to the loader.
  - A page-only add-on (the image viewer) needs just the first two, and must not pull start-up modules' values into its chunk (types only), or esbuild splits extra chunks into start-up.
- **A new API route:**
  - the types in `shared/types.ts`
  - a `case` in `http.ts`
  - a wrapper in `web/api.ts`
  - a row in `docs/API.md` (other clients depend on it)
  - a test in `tests/server/http.test.ts`.
- **Something new in IDE mode's Comprehensive level:** it goes in `web/pro/` (or `web/idepro.ts`), never in a module start-up loads; a command gets a `runPro("name")` entry in `editor/commands.ts` and a `case` in `idepro.ts`'s `run`. After a change, check start-up didn't grow: `tests/ui/idepro.mjs`'s first step fails if Basic fetches any of it.
- **A new command or key:** an `app("id", "Label", ["Ctrl-…"], fn)` entry in `web/main.ts`'s command table (it then shows in the palette and Settings → Keyboard).

## Tests: which, and reading them cheaply

| Command | Covers | Time |
|---|---|---|
| `npm run typecheck` | everything (tsc) | ~20 s |
| `npm test` | `tests/{shared,server,sync,web}` with node:test; real git in temp repos | ~1–2 min |
| `node --test tests/server/podcasts.test.ts` | one file (add `--test-name-pattern=…` for one test) | seconds |
| `npm run test:ui` | build, then headless Chrome: smoke, features, everyday (searching, the note menu, going between notes, small editing keys, phone top bar), offline, appearance, ide, idepro, extras, viewers, jama, dictation (not on Windows), perf | ~8 min |
| `node tests/ui/extras.mjs` (after `node scripts/build.mjs`) | one UI suite (`viewers.mjs`: the two viewer modes) | 2–5 min |
| `FIREFOX=/snap/firefox/current/usr/lib/firefox/firefox node tests/ui/idepro.mjs` | a suite in headless Firefox, on a PC without Chrome (every suite but `perf.mjs` starts its browser with `launchOptions()` from `tests/ui/chrome.mjs`; `ide.mjs`, `idepro.mjs`, `appearance.mjs` and `features.mjs` pass; `smoke.mjs` stops at its dark-mode step, which needs Chrome; `offline.mjs`, `extras.mjs` and `viewers.mjs` stop for reasons in HANDOVER's 20 Dec merge entry) | 1–2 min |
| `npm run test:perf` | budgets (2,000 notes, an 8,000-line note, 10k songs) | ~5 min |

- **Keep output small.** For example, `npm test 2>&1 | grep -E "^ℹ (tests|pass|fail)|^not ok|✖"`. UI suites print one line per step: grep for `FAILED|All .* passed`. Run long suites in the background and write the log to a file.
- **Fakes, nothing online:**
  - `tests/fakejama.mjs` (token, lookups, items, children, relationships, item types, pick lists, files; it can be made slow, busy or unwilling), `tests/fakeconfluence.mjs` (Cloud and Data Center page API), `tests/fakewhisper.mjs` (stands in for whisper-cli)
  - `tests/fakelsp.mjs`: a language server (what it answers is in its header). `NOTES_LSP_COMMANDS` points the app at it.
  - `tests/fakepodcasts.mjs`: feeds, audio, the directory. `NOTES_PODCAST_DIRECTORY` points the app at it.
  - `tests/musicfiles.ts`, `tests/audiobookfiles.ts` (M4B with either kind of chapters, MP3 with CHAP frames)
  - `tests/viewerfiles.mjs`: PNGs of any size, an SVG, and a PDF with text, bookmarks and a link
  - `tests/helpers.ts`: `makeWorld()` gives a bare remote plus clones A and B.
- **Screenshots** go to `tests/ui/screenshots/` (numbered by step). Look only at the ones for what you changed.
- **Known noise on the owner's PC:**
  - The perf budgets for the music first scan and IDE find in files swing two-fold between runs.
  - UI suites have their own ports: after a build, two or three can run side by side (perf must run alone). A failure that only shows then is usually load: rerun it by itself.
  - Don't chase these unless the code you changed is involved; rerun first.

## HANDOVER.md: what to read when

| Task | Read |
|---|---|
| Anything | Section 3 (fixed decisions) and Section 5 (open questions: ask, don't guess). Both are short. |
| Sync, conflicts, git | Section 10 and `tests/sync/`. Grep Section 17 for "sync". |
| Data model, panes, buffers | Sections 8 and 9, and Section 15 (gotchas). |
| A feature with history (music, podcasts, IDE, icons, terminal…) | `grep -n "^\*\*[0-9].*<keyword>" HANDOVER.md`, then read just those entries in Section 17. |
| Recording a decision | Add a dated entry at the end of Section 17. Update Sections 3–5 if they change, and this file if the structure changed. |
