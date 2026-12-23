# HTTP API and sync protocol

The server that runs the web UI also exposes a small JSON API. The web UI uses it, and so can any client that can't run git: a script, a phone app, or **KindleHub** (a KOReader plugin on a Kindle). Such clients normally talk to the Raspberry Pi, and the Pi syncs with GitHub through git.

```
Windows / macOS / Linux desktops ──git──┐
                                        ├── GitHub (notes repo)
Raspberry Pi (web UI + API) ──────git───┘
   ▲            ▲
   │ HTTP       │ HTTP
 phone       KindleHub
 browser     (offline-capable client)
```

## Basics

- Base URL: `http://<pi-address>:4747` (port configurable).
- **Auth:** when a password is set (required when listening on the network), send HTTP Basic auth on every request. The username is ignored.
- **Mutating requests** (`POST`, `PUT`, `DELETE`) must send the header `X-Notes-App: 1`. Bodies are JSON (`Content-Type: application/json`). So must the few `GET`s that make the server fetch something from the internet (`/api/podcasts/feed`, `/search` and `/top`, marked below): without it, `403`. Every other `GET`, and `HEAD` (only the audio file routes have one), needs no header. Sending it on every request is fine, and is what the web UI does.
- **Paths** are relative to the notes folder, use `/`, and can't contain `..` or hidden segments (except the dot files below). URL-encode them in query strings. Notes end in `.md`. The note endpoints (`GET`/`PUT`/`DELETE /api/note`, history) also accept the text and code files that IDE mode opens, chosen by extension: `.py`, `.c`, `.cpp`, `.h`, `.js`, `.ts`, `.json`, `.rs`, `.go`, `.java`, `.sql`, `.yaml`, `.html`, `.css`, `.sh`, `.ps1`, `.toml`, `.lua`, `.txt` and a few more (the full list is `CODE_LANGUAGES` in `shared/files.ts`), plus files known by name: `Makefile`, `Dockerfile` (and `Dockerfile.*`), `CMakeLists.txt`, `LICENSE` and the like, and the dot files `.gitignore`, `.gitattributes`, `.editorconfig`, `.dockerignore`, `.npmrc` and a few more (`NAMED_FILES`). Other hidden files and anything in a hidden folder stay out. Anything else is refused with `400`. `GET /api/notes` and search only ever return notes.
- **Hashes** are lowercase hex SHA-256 of the file's exact bytes. They identify a version of a note.
- Errors: JSON `{ "error": "message" }` with status `400` (bad input), `401` (password), `403` (missing header), `404` (no such note), `409` (changed since you saw it), `413` (note over 2 MB), `429` (too many wrong passwords; see `Retry-After`), `5xx`.
- **Home and Work:** notes live in two top-level folders, `Home/` and `Work/` (the app's two modes). A note's mode is its first path segment, matched case-insensitively; anything else counts as Home. At startup the server moves notes outside both folders into `Home/` (keeping subfolders). A read or save at a note's old pre-`Home/` path is served from, and written to, its new place, and the response's `path` says where it now is. So an offline client that last saw `x.md` keeps working. Switch to the new path when you see it.
- **Compression:** JSON replies over 16 KB are gzipped (`Content-Encoding: gzip`, `Vary: Accept-Encoding`) when the request says `Accept-Encoding: gzip` and comes from another machine (including through `tailscale serve`, i.e. with `X-Forwarded-For`). Requests from the server's own computer always get plain JSON (compressing costs more than it saves there).
- **Starting up:** for a few seconds after it starts (longer on the first sync), the server answers every `/api/` request with `503` and `Retry-After: 1` while it opens the notes folder. Retry.
- **Shutting down:** during its final sync (up to about 10 s) it answers `/api/` requests the same way, with `X-Notes-Stopping: 1`. Keep unsaved text and retry later.
- **Outside folders (IDE mode, desktop only):** folders elsewhere on the computer, added by their absolute path. Their files are addressed as `@<id>/<path>` (`id` is 8 hex characters) and work with `GET`/`PUT /api/note` and `POST /api/files`/`/api/folders`. They are never committed or synced, can't be deleted through the API (`400`), and have no history or backlinks. They exist only when the server can't be reached from other machines (it listens on 127.0.0.1 with no Tailscale name). Otherwise every outside-folder request gets `403`, so a Pi never exposes its disk. KindleHub won't see them.
- **Images in notes** are ordinary Markdown, `![](images/20261128-101500-a1b2c3.webp)`, relative to the note, with the files under `Home/images/` or `Work/images/`. They sync through git like notes. A client that can't show images can leave the line as text.
- **Jama IDs** in notes are plain text (document keys like `PROJ-REQ-123`, Global IDs like `GID-4567`). The web UI links them to `<jamaUrl>/perspective.req#/search?term=<ID>` when `jamaUrl` is set.
- **Trash:** deleting a note moves it to `.trash/` inside the notes folder, which syncs like everything else, so a client should treat a note that disappeared from `/api/notes` as deleted.

## Endpoints

| Method and path | Body / query | Returns |
| --- | --- | --- |
| `GET /api/info` | | `{ machineName, repoPath, notesDir, remote, branch, version, build, local, jamaUrl, jamaPreview, terminal, lsp, music, podcasts, audiobooks, globalKeys, systemVolume, confluence, dictation, whisperReady }` (`jamaUrl` is the Jama address from Settings, `""` when not set; `jamaPreview` says an API client is set up for hover previews; `terminal`, `music`, `podcasts` and `audiobooks` say whether those desktop-only features can be used; `globalKeys` whether the music keys can be made system-wide here: Windows, with `notes-hotkeys.exe` built; `confluence` whether a Confluence account is set up on this computer; `dictation` whether Whisper dictation can be offered (desktop only); `whisperReady` whether it is set up; `systemVolume` whether the server can watch the computer's volume, for the players' pause at 0: desktop only, Windows with `notes-volume.exe` built, Linux and macOS with their audio tools) |
| `GET /api/status` | | sync status (see below) |
| `GET /api/notes[?mode=home\|work]` | | `NoteMeta[]`, newest first; optionally only one mode. Comes with an `ETag` (and `Cache-Control: private, no-cache`): send it back as `If-None-Match` and an unchanged list is answered `304` with no body (the list is about 400 KB for 2,000 notes). A client that ignores this gets the list as before |
| `GET /api/note?path=P` | | `{ path, text, hash, indent? }` (`path` is where the note is now; see Home and Work). Code files only: `indent: { style: "tab"\|"space", size, tabWidth }` when an `.editorconfig` in the file's folder or above it (up to the notes or outside folder, or one with `root = true`) sets `indent_style`, `indent_size` or `tab_width` |
| `PUT /api/note` | `{ path, text, baseHash }` | `{ hash, conflictCopy?, path? }`; `path` is set when the note had moved into `Home/` and was saved there |
| `POST /api/notes` | `{ title, mode?, text? }` | `{ path, text, hash }` (server picks the filename, in `Home/` or `Work/`; `mode` defaults to `"home"`; `text`, e.g. a filled-in template, replaces the plain `# title` start) |
| `DELETE /api/note?path=P[&hash=H]` | | moves the note to the Trash: `{ ok: true, trashPath }`, or `409` if `hash` given and the note changed |
| `GET /api/trash` | | `[{ path, title, deletedMs, size }]`, most recently deleted first |
| `GET /api/trash/note?path=P` | | `{ path, text }` of a note in the Trash |
| `POST /api/trash/restore` | `{ path }` | `{ path }`: where it was restored (a "(restored)" name if the old one is taken) |
| `DELETE /api/trash?path=P` | | delete one note from the Trash for good |
| `POST /api/trash/empty` | `{}` | `{ count }` |
| `GET /api/history?path=P` | | `[{ commit, timeMs, machine, message, file }]`: synced versions, newest first |
| `GET /api/history/version?commit=C&file=F` | | `{ text }` of that version (`file` as returned by history) |
| `GET /api/files[?mode=home\|work]` | | `NoteMeta[]` plus `size`, for notes and text/code files, sorted by path (IDE mode's file tree; a code file's `title` is its filename) |
| `POST /api/files` | `{ path }` | `{ path, text: "", hash }`: a new empty file at that path; `409` if it exists, `400` if the type isn't allowed |
| `POST /api/images?note=P` | raw image bytes, `Content-Type: image/webp\|png\|jpeg\|gif` | `{ path, markdown }`: saved as `<Home\|Work>/images/<date-time>-<random>.<ext>`. `markdown` is `![](…)` relative to note P. Images over 5 MB are refused (`413`). The web UI shrinks images (to 1600 px WebP) before sending |
| `GET /api/file?path=P` | | the image's bytes with its type. Names never change, so it may be cached indefinitely |
| `GET /api/diagnostics` | | `{ server, folder, timings, log }`: version, Node, memory, uptime; note/file counts and index size; average and worst time of the last 50 calls per API route and per sync; `log: { file, recent }`, the event log's path and its last 40 lines (starts, stops, crashes, page errors). Read-only, for Settings → Diagnostics |
| `POST /api/log` | `{ kind?, message, stack?, where? }` | `{ ok: true, logged }`: write an error from the client into the server's event log (`logs/notes.log` in the data folder), so a crash in a client leaves a trace. Strings only, trimmed (message 1,000 characters, stack 4,000); at most 20 a minute across all clients (`logged: false` past that). The web UI sends uncaught errors and unhandled promise rejections, up to 10 per page load |
| `GET /api/order[?mode=home\|work]` | | `{ pinned, order }`: pinned notes (top first) and the hand-made sidebar order, as paths inside the mode folder (`"20261201-090000-todo.md"`). Notes in neither list are shown newest first, above the hand-ordered ones. Stored in `<Mode>/.notes-order` and synced; when two machines change it at once, sync merges the lists |
| `PUT /api/order` | `{ mode, pinned, order }` | the saved `{ pinned, order }` (unsafe or non-`.md` paths dropped, duplicates removed) |
| `GET /api/folders[?mode=home\|work]` | | `["Work", "Work/sensor", …]`: folders, including empty ones |
| `POST /api/folders` | `{ path }` | `{ path }`: a new folder; it gets a hidden `.gitkeep` so it syncs. `409` if it exists |
| `GET /api/outside` | | `[{ id, name, path }]`: IDE mode's outside folders (see below) |
| `POST /api/outside` | `{ path }` | `{ id, name, path }`: add a folder by its absolute path. `400` for drives, the home folder, the notes folder, or a missing folder |
| `DELETE /api/outside?id=I` | | forget a folder (its files stay where they are) |
| `GET /api/outside/files?id=I` | | like `/api/files`, with paths `@I/…`. In a git repository, files git ignores (`.gitignore`) are left out; untracked ones that aren't ignored are listed |
| `GET /api/grep?in=S&q=Q[&regex=1][&case=1][&word=1]` | | `{ files: [{ path, matches: [{ line, col, len, text, at }] }], total, truncated, searched }`: find in files (IDE mode). `S` is `home`, `work` or `@I` (an outside folder); notes and text/code files are searched. At most 200 matches per file and 2,000 in all, and about 3 s (`truncated`). Files are searched in path order, so a capped result is always the same files; in a git repository, ignored files aren't searched. `text` is the line (cut around the match if long), `at` where the match starts in it. `400` for a bad regex |
| `POST /api/replace` | `{ in, q, replace, regex?, case?, word?, paths? }` | `{ changed: [{ path, count }], total }`: replace every match, optionally only in `paths`. Each file is read and saved through the normal save (with its hash), so it syncs like an edit. With `regex`, `$1`, `$&` work in `replace` |
| `POST /api/move` | `{ from, to }` | `{ moved: [[old, new], …] }`: rename or move a file or a folder (IDE mode). Both paths in the notes folder, or both in the same outside folder (`@I/…`). Never overwrites (`409`); the `Home`/`Work` folders themselves can't move (`400`); a file keeps an allowed type. Pins and hand-made order follow a moved note (`order-changed`). The next sync commits it as a rename |
| `GET /api/outside/browse[?path=P]` | | `{ path, parent, dirs, places }`: the sub-folder names of `P` (default: the home folder), hidden ones left out, for the in-app folder chooser. Folder names only, never files; `400` if `P` isn't a folder; `403` like every outside-folder call when other machines can reach the server |
| `GET /api/outside/folders?id=I` | | like `/api/folders`, with paths `@I/…` |
| `GET /api/viewer/list?kind=K[&path=P][&only=dirs]` | | `{ path, parent, sep, dirs, files: [{ name, size, mtimeMs }], more, select, places }`: one folder on this computer for the image viewer (`K` = `images`) or PDF viewer (`pdf`) mode: its sub-folder names and that mode's files, in file-manager order, hidden ones left out. No `P`: Pictures or Documents (else the home folder). A file's path lists its folder and names the file in `select`. `only=dirs` leaves the files out. `more` when the folder has over 20,000. Needs the `X-Notes-App` header; `403` when other machines can reach the server (see below) |
| `GET /api/viewer/file?path=P` | | the bytes of a picture or PDF by absolute path, with `Range` (`206`). Only pictures a browser draws (jpg, png, gif, webp, bmp, avif, svg, ico) and `.pdf`: `400` for anything else, `404` if it's gone. Needs the `X-Notes-App` header; `403` when other machines can reach the server |
| `GET /api/outside/git?id=I` | | `{ id, repo, branch, upstream, ahead, behind, changes: [{ path, status }] }` for a folder inside a git repository (`repo: false` otherwise) |
| `POST /api/outside/git/commit` | `{ id, message, paths }` | `{ commit, status }`: commits exactly those `@I/…` files as they are on disk |
| `POST /api/outside/git/pull` | `{ id }` | `{ message, status }`: fast-forward only. If the branches have diverged it answers `400` and changes nothing |
| `POST /api/outside/git/push` | `{ id }` | `{ message, status }`: never forced. Sets the upstream on a first push |
| `GET /api/git/changes[?mode=home\|work]` | | `[{ path, status }]`: files changed since the last commit; `status` is `A`, `M` or `D` |
| `GET /api/git/commits[?mode=home\|work&limit=N]` | | `[{ commit, parent, timeMs, machine, message, files: [{ path, status }] }]`: recent commits touching the notes folder, newest first (default 50) |
| `GET /api/git/file?commit=C&path=P` | | `{ text }` of P at commit C (a hash or `HEAD`); `404` if it wasn't there |
| `GET /api/search?q=Q[&mode=home\|work]` | | `[{ path, title, snippet }]`, optionally only one mode; `snippet` is plain text (Markdown stripped) with matches wrapped in `\u0001`…`\u0002`. Words `tag:x` or `#x` keep only notes tagged `x` (or nested `x/…`); on their own they list those notes, newest first, with their tags as the snippet |
| `GET /api/backlinks?path=P` | | `[{ path, title, context }]`: notes that `[[link]]` to P, with the linking line |
| `GET /api/unlinked?path=P` | | `[{ path, title, context }]`: notes that write P's title without linking it ("unlinked mentions"), with the line |
| `POST /api/unlinked/link` | `{ path, target }` | `{ changed: 0\|1 }`: in note `path`, turns the first unlinked mention of note `target`'s title into `[[Title]]` (`[[Title\|as written]]` if spelled differently) |
| `GET /api/links/count?title=T[&except=P]` | | `{ count }`: notes (other than P) with a `[[link]]` to title T |
| `POST /api/links/rename` | `{ from, to }` | `{ notes, links }`: rewrites every `[[from…]]` link to `[[to…]]`, keeping `#heading` and `\|alias` (after a note's title changed) |
| `POST /api/sync` | `{}` | runs a git sync now (waits for it), returns sync status |
| `POST /api/focus` | `{}` | `{ ok: true }`: a window came to the front; the server syncs soon if the last sync was a while ago (it doesn't wait for it). Sent by the app's pages; other clients needn't |
| `GET /api/events` | | Server-Sent Events stream (see below) |
| `GET /api/terminal` | | `{ shells: [{ id, label }], sessions: [{ id, label, exited, run? }] }`: the terminal panel's shells and its running terminals (desktop only, see below). `run: true` marks a session that is one command rather than a shell (a test run): it ends when the command does, and stays listed with its exit code until it is closed |
| `POST /api/terminal` | `{ shell?, path?, cols?, rows? }` | `201 { id, label, exited: null }`: start a shell (default: the first in `shells`) in the folder of `path` (a note, file, folder, `@I/…`, or `@I` for an outside folder itself; default the notes folder) |
| `GET /api/testrun?path=P&script=S` | | `{ cwd, script }`: where a RemoteVnV test run for the test file `P` would start (the top of the git repository the file is in, the outermost one when that is a submodule; else the folder Notes has open), and the script it would use as the command line names it (`./tools/RemoteVnV.sh`), or `null` when it wasn't found. `S` is the location from Settings: a full path, or a path looked for from that top, from the open folder, from the folders above them, and then as the end of a path in the repository; empty looks for `RemoteVnV.sh` (any letter case) in the repository. Desktop only, like the terminal (`403` otherwise) |
| `POST /api/testrun` | `{ path, script?, product, test, flags?, shell?, cols?, rows? }` | `201 { id, label, exited: null, run: true, command }`: start `bash <script> <product> <test> <flags>` from `cwd` as a terminal session of its own (`label` is `rv <test>`; attach to it like any terminal). `product` and `test` are quoted when they aren't plain words; `flags` go on the command line as written. The command runs in a shell that reads sh syntax (the one asked for, else the first of bash, zsh, sh; Git Bash on Windows), started as a login, interactive shell. `400` when the product or test is missing, anything has a line break, the script wasn't found, or there is no such shell |
| `POST /api/terminal/ticket` | `{ id }` | `{ ticket }`: one-time, 30-second ticket for the terminal's WebSocket; `404` if the terminal has ended |
| `DELETE /api/terminal?id=T` | | end a terminal |
| `GET /api/lsp` | | `{ servers: [{ kind, label, name, path, install }], roots: [{ prefix, uri }] }`: IDE mode's Comprehensive level (desktop only, see below). `kind` is `cpp` or `python`; `name` is the language server found on this computer (`null`: none, and `install` says how to get one); `roots` are the folders servers can work in (`prefix` `""` for the notes folder, `@I/` for an outside folder) as `file:` addresses. `?path=P` looks in that path's folder too (a Python server in its virtual environment) |
| `POST /api/lsp` | `{ kind, path? }` | `201 { id, ticket, kind, name, prefix, rootUri, python, buildKnown }`: a session for that language in the folder of `path` (default the notes folder). Nothing runs until the page connects to the WebSocket with the one-time, 30-second `ticket`. `python`: the folder's own interpreter (a `.venv`), or `null`. `buildKnown`: for `cpp`, whether the folder has a `compile_commands.json`, `compile_flags.txt` or `.clangd`. `404` (with how to install one) when no server is installed for `kind`; `400` for an unknown `kind` |
| `DELETE /api/lsp?id=S` | | stop a session's language server |
| `GET /api/lsp/log?id=S` | | `{ lines }`: the last 200 lines the server wrote to stderr. Needs `X-Notes-App` |
| `GET /api/lsp/file?id=S&uri=U` | | `{ path, text }`: a file to show read-only (where "go to definition" lands outside the open folders). Only a file inside the session's folder, or one the language server itself has named; `403` otherwise, `413` over 2 MB, `400` if it isn't text. Needs `X-Notes-App` |
| `POST /api/lsp/lines` | `{ id, items: [{ uri, line }] }` | `{ lines }`: the text of those lines (0-based), `""` for any that can't be read; the previews in a list of references. Same files as `/api/lsp/file` |
| `GET /api/jama/item?id=ID` | | `{ id, jamaId, documentKey, globalId, name, type, project, description, modified, url }`: a Jama item for a hover preview, looked up through Jama's REST API (see below). Needs the `X-Notes-App` header (since 20 Dec 2026: it makes the server ask Jama for something). `404` if Jama has no such item, `409` if no API client is set up, `502` if Jama refuses or can't be reached, `503` if Jama is busy |
| `GET /api/jama/view?id=ID` | | a whole Jama item for the Jama reader (see below): `{ jamaId, documentKey, globalId, name, type, container, project, status, description, fields, created, createdBy, modified, modifiedBy, locked, parentId, url, problems, fetched, hash, stale? }`. `ID` is a document key, a Global ID, or Jama's own number for the item. `&fresh=1` reads it from Jama now. Needs the `X-Notes-App` header. `404` no such item, `409` no API client, `502` Jama refuses or can't be reached, `503` Jama is busy (its request limit) |
| `GET /api/jama/list?id=N&kind=K` | | `{ items, total, startAt, fetched, hash, stale? }`: the items around item `N` (Jama's number). `kind`: `path` (from the top of the project down to its parent), `children`, `upstream`, `downstream`; or from the top: `projects` (every project, no `id`) and `roots` (the top level of project `N`). Up to 50 at a time: `&startAt=50` for the next page. `&fresh=1` as above. Needs the header |
| `GET /api/jama/search?q=WORDS` | | the same shape: up to 25 items whose text has the words (at least two letters), each with its `project`; `total` says how many there are. Kept a minute; `&fresh=1` asks Jama again. Needs the header |
| `GET /api/jama/file?u=ADDRESS` | | a picture from an item's text, by its address on the Jama site (only that site's; only real pictures: `400`, `415` otherwise; 15 MB at most). Needs the header too, so a page fetches the bytes itself (`fetch` with the header) and shows them; an `<img>` pointed here gets `403` |
| `POST /api/jama/test` | `{ url?, clientId?, secret? }` | `{ message }`: checks the address and API client (unsaved values override the saved ones) |
| `GET /api/confluence/account` | | `{ url, email, tokenSet, tokenStore }`: the Confluence account on this computer (the token is never sent back; `tokenStore` is the OS credential store's name, `null` if there's none) |
| `PUT /api/confluence/account` | `{ url?, email?, token? }` | the account as above plus `name` (who Confluence says you are): checks the address and token with Confluence before saving. `email` is the Atlassian account's (Cloud, Basic auth with an API token); `""` for a Data Center personal access token (Bearer). A new `url` needs a `token` with it; `url: ""` forgets the account and its token. `400`/`401`/`502` with Confluence's reason |
| `GET /api/confluence/status?path=P` | | `ConfluenceStatusDto`: `{ path, state, message, webUrl, at }`, `state` one of `idle` (linked, not synced since the server started), `syncing`, `synced`, `conflict`, `error`, `unlinked` |
| `POST /api/confluence/link` | `{ path, url, start: "page"\|"note" }` | the status: links note P to a Confluence page (its address, any form Confluence shows). `start: "page"` replaces the note with the page; `"note"` replaces the page with the note. Adds `confluence: <page address>` to the note's front matter. Only pages on the account's own site (`400` otherwise) |
| `POST /api/confluence/unlink` | `{ path }` | the status (`unlinked`): removes the front matter line; the page is left as it is |
| `POST /api/confluence/sync` | `{ path, resolve?: "page"\|"note" }` | the status after syncing now. With `conflict` (both changed since they were last in step), `resolve` picks the side to keep |
| `GET /api/dictation/config` | | `{ whisperPath, whisperModel, language, problem }`: the local Whisper (whisper.cpp's `whisper-cli` and a ggml model) used for dictation; `problem` says what's missing, `null` when ready. Desktop only (`403` when other machines can reach the server) |
| `PUT /api/dictation/config` | `{ whisperPath?, whisperModel?, language? }` | the same: paths must be absolute and exist (`400`); `""` clears one |
| `POST /api/dictation/transcribe[?lang=L]` | raw 16 kHz mono WAV, `Content-Type: audio/wav` | `{ text, segments: [{ start, end, text }] }` (seconds): runs Whisper on it, one piece at a time. Over 200 MB is refused (`413`); `409` when Whisper isn't set up. Desktop only |
| `GET /api/music` | | `{ folders, folder, version, scanning, error, missing, hidden, tracks: [{ id, root, path, title, artist, album, albumArtist, track, disc, year, genre, duration, cover, folder }] }`: the music player's library (desktop only, see below). `ETag` is `"music-<version>"`; `If-None-Match` with it gets `304` |
| `POST /api/system-volume` | `{ client, watch }` | `{ available, silent }`: a window that is playing asks for the computer's volume to be watched (`watch: false` when it stops); `silent` is the state now, `null` before the first reading. Changes come as `system-volume` events. Desktop only (403 when other machines can reach the server); see below |
| `POST /api/music/keys` | `{ client, keys: { musicPlay: "F8", … }, playing, used }` | `{ available, active, taken, unsupported }`: this window wants these music keys system-wide (desktop only, Windows; see below). `keys` empty = none |
| `POST /api/music/rescan` | | read the music folders again; answers at once with the library as it is (`scanning: true`) |
| `POST /api/music/tags` | `{ edits: [{ id, tags: { title?, artist?, album?, albumArtist?, genre?, year?, track?, disc? } }] }` (up to 5000) | writes the tags into the songs' files (desktop only). A field left out stays; `""` (text) or `null` (numbers) removes it. Answers `{ tracks, failed: [{ id, path, error }], version }`: `tracks` as they are now; a failed song's file is unchanged |
| `POST /api/music/hide` | `{ ids: [trackId, …] }` | `{ hidden, version }`: takes those songs out of the library (desktop only), e.g. duplicates. The files aren't touched; they stay out after rescans (kept in the data folder's `music-library.hidden.json`). `hidden` is how many are out now |
| `POST /api/music/unhide` | | `{ hidden: 0, version }`: every hidden song back in the library |
| `GET`/`HEAD /api/music/file?id=X` | | the audio file, with `Range` support (`206`/`416`) so players can seek |
| `GET /api/music/genres` | | `{ version, available, synced, artists: { "<artist>": ["<genre>", …] } }`: the genres given to artists, each a playlist (desktop only, see below). `[]` = all taken off; an artist not listed was never given any. `ETag` is `"genres-<version>"`; `If-None-Match` with it gets `304` |
| `PUT /api/music/genres` | `{ artists: { "<artist>": ["<genre>", …] \| null } }` (up to 5000 artists) | sets each listed artist's genres (`[]`: none, whatever their songs' tags say; `null`: not given any, so they aren't listed and their songs' tags count again); the others stay. Answers as `GET`. `409` when there's no notes folder to keep them in (`available: false`) |
| `GET /api/music/cover?id=X[&v=T]` | | the track's picture: embedded, else `cover`/`folder`/`front` `.jpg`/`.png`/`.webp` beside it; `404` if none. Kept an hour by the browser (`max-age=3600`); with any `v` in the address it is served `immutable` (kept for good), so `v` must be a token that changes when pictures may have |
| `GET /api/podcasts` | | `{ version, refreshing, podcasts: [PodcastDto], episodes: [EpisodeDto], state: { [episodeId]: { pos, dur, played, at } }, downloads: { [episodeId]: { done, got, size, error } }, queue: [episodeId], synced }`: the podcast player's library (desktop only, see below). `ETag` is `"podcasts-<version>"`; `If-None-Match` with it gets `304` |
| `GET /api/podcasts/feed?url=U` | | `{ podcast, subscribed, episodes }`: a podcast's page, followed or not (a feed not followed is read and kept 30 minutes). Needs `X-Notes-App: 1` (it reads whatever address it is given) |
| `GET /api/podcasts/notes?id=E` | | `{ notes, link }`: an episode's show notes as the feed had them (HTML, not cleaned: the page cleans it) |
| `POST /api/podcasts/subscribe` | `{ url, image? }` | `{ podcast, subscribed: true, episodes }`: follow a feed. `url` may be a feed address (`feed:`, `pcast:`, `itpc:` and no scheme are accepted) or an Apple Podcasts page address |
| `POST /api/podcasts/unsubscribe` | `{ url }` | `{ ok }`: stop following (its downloads stay, under Downloads, until deleted) |
| `POST /api/podcasts/auto-download` | `{ url, on }` | `{ ok }`: download new episodes of a followed podcast |
| `POST /api/podcasts/refresh` | `{ url? }` | `{ ok }`: read the feeds again: one (answers once it is read) or all (answers at once; `podcasts-changed` follows) |
| `PUT /api/podcasts/progress` | `{ id, pos, dur, played }` | `{ ok }`: where you're up to in an episode (seconds) |
| `POST /api/podcasts/played` | `{ ids, played }` | `{ ok }`: mark episodes played or not |
| `PUT /api/podcasts/queue` | `{ ids }` | `{ queue }`: the playlist, in order (unknown ids are dropped) |
| `POST /api/podcasts/download` | `{ id }` | `{ ok }`: download an episode to this computer (2 at a time; `podcast-download` events report progress) |
| `DELETE /api/podcasts/download?id=E` | | `{ ok }`: delete a download |
| `GET`/`HEAD /api/podcasts/file?id=E` | | a downloaded episode, with `Range` support; `404` if not downloaded |
| `GET /api/podcasts/search?q=Q&country=CC` | | `[{ id, title, author, image, feedUrl, genre, episodes }]`: Apple's podcast directory. Needs `X-Notes-App: 1` |
| `GET /api/podcasts/top?genre=N&country=CC` | | the same shape: the directory's top podcasts, all or one genre (kept 6 hours). Needs `X-Notes-App: 1` |
| `GET /api/podcasts/art?u=URL&s=100\|200\|300\|600` | | a podcast's picture, fetched and cached by the server; only pictures the server has handed out (`404` otherwise) |
| `POST /api/podcasts/import` | `{ opml }` | `{ added, already }`: follow every feed in an OPML file (what other podcast apps export) |
| `GET /api/podcasts/export` | | the followed podcasts as OPML (`Content-Disposition: attachment`) |
| `GET /api/audiobooks` | | `{ version, folders, missing, scanning, books: [AudiobookDto], state: { [bookId]: { part, pos, finished, at } } }`: the audiobook player's library (desktop only, see below). `ETag` is `"audiobooks-<version>"`; `If-None-Match` with it gets `304`. The first request reads what was saved and starts the first scan |
| `PUT /api/audiobooks/folders` | `{ folders }` | the library as above (`scanning: true`): the folders books are looked for in (`[]` for none; repeats are dropped). A folder new to the list must exist on this computer (`400` says why); one already in it may be gone and stays, listed in `missing` |
| `POST /api/audiobooks/rescan` | | the library as above: look through the folders again |
| `PUT /api/audiobooks/progress` | `{ id, part?, pos?, finished? }` | `{ part, pos, finished, at }`: where a book got to (`part`: which file, `pos`: seconds into it). `finished: true` with no `pos` puts it back at the start; not finished at part 0, pos 0 forgets it (not started). `404` for a book that isn't in the library |
| `GET`/`HEAD /api/audiobooks/file?id=B&part=N` | | one of a book's audio files (`part` counts from 0), with `Range` support |
| `GET /api/audiobooks/cover?id=B&v=T` | | the book's picture: embedded in a file, else `cover.jpg` and the like beside it; `404` if none. `v` is `AudiobookDto.cover` (it changes with the picture): with it the answer may be kept for good |

The web UI also uses `GET/PUT /api/settings`, `POST /api/settings/test-remote`, `POST /api/settings/password` and `POST /api/setup`; other clients shouldn't need them. Until a notes folder is set up, note endpoints return `409` and `GET /api/info` has `configured: false`.

`NoteMeta`:

```json
{ "path": "Home/20261127-091500-shopping.md", "title": "Shopping", "modifiedMs": 1795700000000,
  "tags": ["home"], "conflict": false, "hash": "3fd3…" }
```

`tags` are the front matter's `tags:` followed by the note's inline `#tags` (outside code), without the `#`, no repeats.

Sync status:

```json
{ "state": "synced", "lastSyncMs": 1795700000000, "lastAttemptMs": 1795700000000,
  "message": null, "conflicts": ["x (conflict 2026-11-27 laptop).md"], "ahead": 0,
  "skipped": [{ "path": "video.mp4", "size": 52428800 },
              { "path": "Home/private.md", "size": 0, "reason": "ignored" }] }
```

`state` is one of `synced`, `syncing`, `offline`, `conflict`, `error`, `local` (no git remote) or `disabled`.

`skipped` lists what sync leaves on this machine only (repo-relative paths): files over 5 MB, and, with `"reason": "ignored"`, notes or folders (path ending `/`) that a git ignore rule hides. In the `error` state, `message` is git's own text.

### Saving: `baseHash` is what makes this safe

`PUT /api/note` takes the hash of the version your text was based on:

- `baseHash` matches the file on disk → the file is replaced with your text.
- The file changed since (someone else saved, or a git merge brought in edits) → the server **saves the current disk version as a conflict copy**, writes your text, and returns `conflictCopy` with the copy's path. Nothing is lost; the owner merges by hand later.
- `baseHash: null` means "I think this is a new note". If the file already exists with other content, the same conflict-copy rule applies.
- The file was deleted since → it's recreated with your text (an edit wins over a delete).

Line endings: send `\n`. If the file on disk uses CRLF, the server writes CRLF.

### Events

`GET /api/events` streams `data: <json>` lines:

- `{ "type": "status", "status": {…} }`
- `{ "type": "note-changed", "path": "…", "hash": "…" }`: content on disk changed
- `{ "type": "note-deleted", "path": "…" }`
- `{ "type": "notes-changed" }`: the list changed; re-fetch `/api/notes`
- `{ "type": "notes-changed", "changed": [ { path, title, modifiedMs, tags, conflict, hash, size } ] }`: only those files changed (edited or new; nothing removed, moved or renamed). Update them in your copy of the list instead of re-fetching it, or ignore `changed` and re-fetch as above. Sent after a plain save (`PUT /api/note`) and when the folder watcher sees files edited or added (by a sync or another program). `changed` can include code files (for `/api/files`) and outside folders' files (paths `@I/…`, for `/api/outside/files`): a client showing only notes skips paths that aren't notes or start with `@`
- `{ "type": "order-changed" }`: pins or sidebar order changed (here or by a sync); re-fetch `/api/order`
- `{ "type": "reconfigured" }`: settings switched folder or sync setup; start over
- `{ "type": "music-changed", "version": 1764767000123 }`: the music library changed (scan progress, a rescan, other folders); re-fetch `/api/music` unless you already have that `version`
- `{ "type": "music-genres", "version": 1764767000123 }`: the genres given to artists changed (a page, or a sync from another computer); re-fetch `/api/music/genres` unless you already have that `version`
- `{ "type": "music-key", "command": "musicPlay" }`: a system-wide music key was pressed. Sent only to the window that has the keys (`GET /api/events?client=<id>`, the same id as in `POST /api/music/keys`)
- `{ "type": "system-volume", "silent": true }`: the computer's volume was turned to 0 or muted (`silent: true`), or back up. Sent to every window while at least one watches (`POST /api/system-volume`), and once for the first reading after watching starts
- `{ "type": "podcasts-changed", "version": 1764767000123 }`: the podcast library changed (followed, refreshed, a download finished, progress from another window); re-fetch `/api/podcasts` unless you already have that `version`
- `{ "type": "podcast-download", "id": "E", "got": 1048576, "size": 29000000 }`: a download's progress (`size` is `0` when unknown)
- `{ "type": "podcast-progress", "id": "E", "state": { "pos", "dur", "played", "at" } }`: where a window is up to in an episode was saved (other windows move their progress bars)
- `{ "type": "audiobooks-changed", "version": 1764767000123 }`: the audiobook library changed (scan progress, a rescan, other folders); re-fetch `/api/audiobooks` unless you already have that `version`
- `{ "type": "audiobook-progress", "id": "B", "state": { "part", "pos", "finished", "at" } }`: where a window is up to in a book was saved, or it was marked finished or not (other windows follow; all zero and not finished means not started)
- `{ "type": "confluence", "status": ConfluenceStatusDto }`: a note linked to a Confluence page synced, failed, or needs a choice (`conflict`)

Offline-first clients don't need events. Polling `/api/notes` when you sync is enough.

### System-wide music keys (Windows desktop)

A page names itself with a random id (`GET /api/events?client=<id>`). Each window with the music player sends `POST /api/music/keys` with its own bindings for `musicPlay`, `musicNext`, `musicPrev`, `musicVolumeDown` and `musicVolumeUp` (strokes like `F8`, `Ctrl-F7`), whether it is `playing`, and `used: true` when it was just focused. The server registers one window's keys with Windows through `notes-hotkeys.exe` and sends each press to that window as a `music-key` event. The window chosen is one that is playing; else the one that played last (so pausing and pressing again resumes it); else, before any has played, the latest used. A window whose event stream ends gives up its claim, and with none left the keys are released. `taken` lists commands whose key another program already has (they still work inside Notes); `unsupported` lists ones that can't be system-wide: chords, and letters, digits or arrows without Ctrl, Alt or Win (they would stop typing elsewhere). F-keys and media keys can go alone.

### Pause at volume 0 (desktop)

The players pause when their own volume, or the computer's, is turned to 0 or muted (Appearance, on by default, per device). A page can't see the computer's volume, so while a window is playing it sends `POST /api/system-volume` with `watch: true`, and `watch: false` when it stops; a window whose event stream ends stops watching too. While any window watches, the server reads the volume (Windows: `notes-volume.exe`; Linux: `wpctl`, `pactl` or `amixer`, once a second; macOS: `osascript`, once a second) and sends a `system-volume` event when it goes silent or comes back. Only the turn to silent pauses: playing with the volume already at 0 plays, and turning it up starts nothing. `available: false` means there is no way to read it here.

### Terminal (desktop only)

The web UI's terminal panel. Like outside folders, it exists only when the server can't be reached from other machines; otherwise every terminal request, and the WebSocket, gets `403`. KindleHub and the phone won't see it.

The shell's input and output go over a WebSocket at `/api/terminal/socket?id=T&ticket=K` (the ticket from `POST /api/terminal/ticket`, which needs `X-Notes-App` like every change, so another web page can't open a terminal; Host and password are checked as for any request). Text messages, first character is the kind:

- server → page: `o<text>` output (the last 256 K characters are replayed on each attach), `x<code>` the shell ended.
- page → server: `d<text>` keyboard input, `r<cols>,<rows>` the window's size.

A second attach takes the terminal over and closes the first with code `4000` (a pop-out window, or the panel taking it back). A terminal nobody is attached to is ended after 5 minutes (1 minute once its shell has ended).

### Language servers (desktop only)

IDE mode's Comprehensive level (Settings → IDE mode, per device). Same guard as the terminal: every `/api/lsp` request, and the WebSocket, gets `403` when other machines can reach the server, since a language server runs programs and reads files as the person running Notes. KindleHub and the phone never see it.

Notes ships no language server. It looks for the ones installed on the computer: `clangd` (or the newest `clangd-N`) for C and C++; `basedpyright-langserver`, `pyright-langserver`, `pylsp` or `jedi-language-server` for Python, in that order. It looks in the folder's own virtual environment (`.venv`, `venv`, `env`), then `PATH`, then `~/.local/bin`, `~/.npm-global/bin`, Homebrew's and LLVM's folders. `NOTES_LSP_COMMANDS` (a JSON object, e.g. `{"cpp":["/opt/llvm/bin/clangd","--log=verbose"]}`) names a command outright; the tests use it for `tests/fakelsp.mjs`.

The page speaks the Language Server Protocol itself, over a WebSocket at `/api/lsp/socket?id=S&ticket=K`: each text frame is one JSON-RPC message, which the server passes to the language server's stdin with a `Content-Length` header, and back. One language server process per session, started when the socket connects and stopped when it closes. When the process ends, the page gets `{"jsonrpc":"2.0","method":"$/notes/exit","params":{"code","message","log"}}` and the socket closes. At most 8 sessions at once.

clangd is started with `--background-index` in an outside folder (its index goes in that folder's `.cache/clangd`), and with `--background-index=false` in the notes folder, where sync would commit the index. It may ask cross compilers named in `compile_commands.json` for their include folders (`--query-driver`, for `*-none-eabi-g*`, `*-elf-g*`, `avr-g*` and the like), which embedded projects need.

### Jama previews

Optional. With the Jama address plus an API client (`jamaClientId` and the write-only `jamaClientSecret` in `PUT /api/settings`; `null` removes the secret), the server signs in with OAuth client credentials (`POST <jama>/rest/oauth/token`) and looks IDs up with `GET <jama>/rest/v1/abstractitems?documentKey=…` (document keys) or `contains=…` matched exactly against `globalId` (Global IDs; Jama has no filter for them). Answers are cached for 5 minutes. The secret is kept only in the OS credential store (Windows Credential Manager, macOS Keychain, Secret Service via `secret-tool` on Linux), never in the settings file, and never sent back (`GET /api/settings` has `jamaSecretSet` and `jamaSecretStore`). The secret is tied to the address it was saved with (`jamaSecretUrl` in the config file): after the address changes it is not used, and `jamaSecretSet` is false, until it is entered again. Likewise `POST /api/jama/test` with a `url` other than the saved one needs `secret` too. So the saved secret only ever goes to the address it was saved for.

### Jama reader

Optional, with the same Jama address and API client as the previews. Read-only: nothing here changes anything in Jama.

- **An item** (`/api/jama/view`): `fields` are its filled-in fields in the item type's order, `[{ label, kind, value, rich? }]`, with pick-list values, people, releases and projects already turned into names. `kind` is `text`, `date` (an ISO date), `link` (a web address) or `rich`. `status` is its Status field, taken out of `fields`. `container` is true for a set or a folder. `projectId` is its project's number (for `kind=roots`). `problems` lists parts Jama wouldn't give (the item is still returned).
- **Rich text** (`description`, and a field's `rich`) is not HTML. It is a small tree of `"text"` and `{ t, c?, href?, src?, alt?, cs?, rs?, l? }`, where `t` is one of `p br hr b i u s sub sup code pre quote a ul ol li table tr th td h img` (`shared/jamarich.ts`). `href` is only ever `http:`, `https:` or `mailto:`; `src` is the picture's address on the Jama site (fetch it through `/api/jama/file?u=`) or a small `data:image/…` picture. A client builds its own elements from the tree. A test case's steps arrive as a `rich` table.
- **A row** in `items`: `{ jamaId, documentKey, globalId, name, type, container?, isProject?, project?, relation?, suspect? }`. In `projects`, a row is a project (`isProject`, `jamaId` its number, `documentKey` its key, `project` the folder of projects it is in). For `upstream` and `downstream`, `relation` is the relationship's name ("Verified by") and `suspect` is true when Jama marks the link suspect.
- **Kept answers.** What has been read is kept in memory and, unless `jamaCacheOnDisk` (in `GET`/`PUT /api/settings`) is false, in the data folder's `jama-cache/`; never in the notes folder. A kept answer comes back at once. `stale: true` means it is older than a minute (an item) or five minutes (a list): show it, then ask again with `fresh=1` and redraw only if `hash` differs. If that second request fails, what was shown is still the last that was read. A `404` to it means Jama no longer has the item: the server has then dropped what it kept. Setting `jamaCacheOnDisk` to false deletes what was kept on disk and makes pictures `Cache-Control: no-store`. A document key is remembered as naming its item; a Global ID is looked up each time (items synchronised between projects share one: Jama's first match is given).
- **Jama's limits.** Jama allows 10 requests a second for a whole company's site. The server has at most four exchanges with Jama at a time; a first ten requests go at once and after that four a second; one sign-in is shared by everything waiting for it. On a `429` it waits (as long as Jama's `Retry-After` says if that is 5 s or less, else 1 s, then 2.5 s) and tries twice more, then answers `503`; with a longer `Retry-After` it answers `503` at once, and to everything else until the wait is over, sending Jama nothing meanwhile. An item read by its key costs one request to Jama once its item type is known; each list costs one.

### Confluence links

A note can be linked to one Confluence page (Cloud or Data Center), apart from git sync: the note's front matter has `confluence: <page address>` and the link state (page id, version, last common text) is kept per computer in the data folder's `confluence.json`, so another computer can link the same note again. The server converts Markdown to Confluence's storage format and back; blocks it doesn't understand come through as ```` ```confluence ```` fenced blocks and go back unchanged. A save is sent 3 s after typing stops; the page is checked when a window regains focus and every 2 minutes while a linked note is open. If both sides changed since they were last in step the state is `conflict` until `resolve` picks one. The token is kept in the OS credential store (never in the config file).

### Dictation (desktop)

The web UI records audio, turns it into 16 kHz mono WAV pieces (cut at pauses, 15–30 s) and sends each, one at a time, as they're said or once the recording stops, to `POST /api/dictation/transcribe`, which runs whisper.cpp on this computer: nothing leaves it. Where Whisper isn't set up, the page may use the browser's own speech recognition instead (an option in the web UI). Project logs and meeting notes are plain Markdown front matter (`project-log: true`, `project-log-meeting: <log path>`), handled by the web UI; other clients don't need to know about them.

### Image and PDF viewers (desktop only)

The web UI's image viewer and PDF viewer modes read pictures and PDFs from any folder on this computer through the two `/api/viewer` routes (`server/viewer.ts`). They are read-only: nothing is written, moved or deleted. Same guard as outside folders: `403` when other machines can reach the server, so a phone can never browse the disk. Both routes need the `X-Notes-App` header even though they are GETs, so no other site's page can list a folder or load a file through an `<img>`; the page fetches the bytes itself and shows them from memory (which is why the page's policy allows `img-src blob:`). Thumbnails are made in the page and kept in its IndexedDB; the server has no part in them. `AppInfo.viewers` says whether the modes can be used.

### Music (desktop only)

The web UI's music player add-on. Same guard as the terminal: every `/api/music` request gets `403` when other machines can reach the server. The folders are `musicFolders` in `GET`/`PUT /api/settings` (a list, `[]` for none; repeats are dropped). A folder new to the list must exist on this computer; one already saved may be gone (moved, renamed, a drive unplugged) and stays, so a missing folder never blocks adding, removing or replacing another. `missing` in `GET /api/music` lists the folders in `folders` that aren't there now: none of their songs are listed until they're back (a rescan finds them), and their cached tags are kept. `error` is `null` from the server (a missing folder isn't an error). `musicFolder` (one folder, `""` for none) is still accepted by `PUT` and replaces the list. A track's `root` is its folder's index in `folders`, and `path`/`folder` are inside that folder; a file reachable through two folders (one inside the other) is listed once. The server reads tags itself (ID3v1/v2, MP3 length from Xing/VBRI or the bit rate, FLAC, Ogg Vorbis/Opus, MP4/M4A, WAV INFO) and caches them in the data folder (`music-library.json`, per folder), so later starts only read new or changed files. Missing tags come from the names: `Artist/Album/03 - Title.mp3`. Track ids are stable for a file (a hash of its full path), whichever folders are listed. `version` changes whenever the library does. Hidden folders are skipped; at most 100,000 files in all. `POST /api/music/tags` (`server/musicwrite.ts`) rewrites ID3 (MP3), MP4, FLAC, Ogg Vorbis/Opus and WAV INFO tags: other tags, pictures and the audio are carried over, the new file is checked by reading it back before it replaces the old, and anything that doesn't parse cleanly is refused. WAV can't hold an album artist or disc number; fragmented MP4 and raw AAC are refused. Track ids don't change.

Genres (`GET`/`PUT /api/music/genres`, `server/musicgenres.ts`) are the owner's own, given to artists in the music player; each genre is a playlist of its artists' songs, made by the page from the library. An artist not listed gets broad genres from their songs' tags, on the page only ("Rap/Hip Hop" and "Boom Bap" are both Hip-Hop; `web/ui/genrefamilies.ts`); the server doesn't know them. The song files aren't touched. An artist is named as the library lists them: album artist, else artist; a genre's songs are those listed under its artists or sung by them on another's album. Genre names are one whatever their case (the first spelling is shown), at most 60 characters, 30 to an artist. They're kept in the notes folder so sync takes them to the owner's other computers, the same way as the podcast player's: each computer writes only `.music/<machine name>.json` (one line of JSON, `shared/musicgenres.ts`), about 1.5 s after a change, and reads every computer's file. The latest setting of each artist wins; an artist whose genres were all taken off is kept with none and its time, so an older file doesn't bring them back (one set back to `null` is kept as `null` the same way). Nothing is read until a page asks. Other clients can ignore the folder.

### Podcasts (desktop only)

The web UI's podcast player add-on. Same guard as music: every `/api/podcasts` request gets `403` when other machines can reach the server. Podcasts come from the internet: the server reads RSS and Atom feeds itself (no npm parser), with `ETag`/`If-Modified-Since` so unchanged feeds cost little, and looks podcasts up in Apple's public directory (`itunes.apple.com` search, lookup and the top charts; no key). The page plays episodes straight from the podcast's own server unless they are downloaded. Followed podcasts are read again every hour while Notes runs. Everything is kept in the data folder under `podcasts/`: `state.json` (followed, progress, playlist, downloads), `feeds/` (each feed as read), `downloads/` and `art/`. An episode's `id` is a hash of its feed and its `guid` (else its audio address), so it stays the same across refreshes. Following a podcast with "download new episodes" on downloads at most 3 new ones per refresh. `NOTES_PODCAST_DIRECTORY` points the directory at another address (the tests use a stand-in).

Follows, positions, played marks and the playlist are also kept in the notes folder, so sync takes them to the owner's other computers: each computer writes only `.podcasts/<machine name>.json` (one line of JSON, `shared/podcastsync.ts`) and reads every computer's file after a sync brings changes. The latest change to each thing wins (each follow or unfollow, each episode, the playlist as a whole). Downloads and "download new episodes" stay on each computer. `synced` in `GET /api/podcasts` is `true` when the notes folder is synced. Changes reach the file about 3 s after a follow, mark or playlist change; positions about 20 s after playing stops, and at least every 5 minutes while it goes on. A client that isn't the podcast player (KindleHub, the Pi) can ignore the folder; the Pi only carries it.

### Audiobooks (desktop only)

The web UI's audiobook player add-on. Same guard as music and podcasts: every `/api/audiobooks` request gets `403` when other machines can reach the server. Books are audio files in folders on this computer, chosen in the player (`PUT /api/audiobooks/folders`; not a setting in `/api/settings`). Nothing is read until the first `/api/audiobooks` request, which a page makes only with the add-on switched on. Everything is kept in the data folder under `audiobooks/`: `state.json` (the folders, and where each book got to) and `library.json` (each file's tags and chapters, reused while its size and time are unchanged). Positions are per computer: they are not in the notes folder and do not sync (unlike podcasts).

How files become books (`groupBooks` in `server/audiobooks.ts`): files of one folder with the same album tag are one book ("(Disc 2)", "- Part 3" at the end of the tag aside); an `.m4b` with no album tag is a book by itself; a folder's other untagged files are one book named after the folder (one such file alone is a book). Folders named like `CD 1`, `Disc 2`, `Part 3` count as the folder above. Parts play in natural order of their names (`2` before `10`). Title, author, narrator and year come from the tags (album, artist or album artist, `©nrt` or the composer, year), else from the names: `Author - Title`, or the folder above as the author. A book's `id` is a hash of where it is (the file, or the folder and album), so it stays the same across scans and whichever folders are listed.

`AudiobookDto` is `{ id, title, author, narrator, year, parts, duration, chapters, cover, root, path, added }`: `parts` is each file's length in seconds (`null` if not known), `duration` their sum (`null` if any is not known), `chapters` a list of `{ title, part, start }` (`start` in seconds from the start of that part; a chapter ends where the next one in the same part starts, else with its part), `cover` the token for the cover route (`""` = no picture), `root` an index into `folders`, `path` the file or folder inside it. Chapters come from the files: the Nero chapter list (`chpl`) or the QuickTime chapter track in `.m4b`/`.m4a`, `CHAP` frames in MP3 ID3v2.3/2.4; else each part of a book in several files is a chapter, and a one-file book without any has `[]`. Where a book got to is saved by the part's file name, so parts added or removed later don't move it.

## App icons

Static files, not part of `/api/`: `/icons/<name>-32.png`, `-192.webp`, `-256.png` and `<name>.ico` for `violet`, `indigo`, `green`, `photo`, `fantail`, and 26 native birds from photographs: `tui`, `kiwi`, `kea`, `kaka`, `kakapo`, `kakariki`, `kokako`, `tieke`, `hihi`, `korimako`, `tauhou`, `toutouwai`, `miromiro`, `riroriro`, `titipounamu`, `ruru`, `karearea`, `kotare`, `pukeko`, `takahe`, `weka`, `whio`, `korora`, `hoiho`, `takapu` and `toroa` (their authors and licences are in `installer/assets/ICON-CREDITS.md`). The drawings (`violet`, `indigo`, `green`) also come with their hue turned, as `/icons/<name>-hue<degrees>-32.png`, `-256.png` and `.ico`.

## Sync recipe for an offline client (KindleHub)

Keep, for each note: `path`, `text`, `baseHash` (hash of the server version the local text came from), and a `dirty` flag. Keep a list of local deletions with their `baseHash`.

Run this when the device gets wifi, and when a note is opened while online:

1. `POST /api/sync`: the Pi pulls the latest from GitHub first (optional but recommended; takes a second or two).
2. **Push local edits.** For each dirty note: `PUT /api/note { path, text, baseHash }`. Set `baseHash` to the returned `hash` and clear `dirty`. If `conflictCopy` came back, the other version now exists on the server and arrives in step 4.
3. **Push local deletions.** `DELETE /api/note?path=P&hash=baseHash` (it goes to the Trash, so it can be restored from any device). `404` means it's already gone, which is fine. `409` means it was edited elsewhere: keep the note and fetch it in step 4.
4. **Pull.** `GET /api/notes`. For every server note whose `hash` differs from the local `baseHash` (or that isn't local yet): `GET /api/note?path=…`, store `text`, and set `baseHash = hash`. A note that's local and clean but missing from the server list was deleted elsewhere: remove it locally.
5. Optionally `POST /api/sync` again so the Pi pushes to GitHub right away. Otherwise it does that within about 8 seconds on its own.

**New notes made offline:** pick the filename yourself, `Home/` or `Work/` followed by `YYYYMMDD-HHMMSS-slug.md` in local time, slug lowercase `a-z0-9-` (max 50 chars, `untitled` if empty). Save with `PUT` and `baseHash: null`. Start the text with `# Title`, which the app uses as the title.

A note that is edited on the Kindle, and also somewhere else before the Kindle syncs, ends up as the Kindle's text in the note plus a conflict copy holding the other text. That matches what git sync does between desktops.

## Notes for a KOReader / Lua client (KindleHub)

KOReader plugins run Lua with LuaSocket and LuaSec available, so the recipe above maps directly:

- **HTTP:** `socket.http` (or `ssl.https` for `https://`) with `ltn12` sources and sinks. Send `Authorization: Basic <base64("notes:" .. password)>` on every request and `X-Notes-App: 1` on `PUT`/`POST`/`DELETE`. LuaSocket's `mime.b64` does the base64.
- **JSON:** KOReader includes `rapidjson` (and `json`). Note text is UTF-8; send it unchanged.
- **Wi-fi:** sync from the plugin's `onNetworkConnected` handler, and when a note is opened while `NetworkMgr:isOnline()`. Keep requests on a short timeout (`socket.http.TIMEOUT`), since Kindle wi-fi wakes slowly.
- **Address:** at home use the Pi's LAN address (`http://192.168.x.y:4747`). The Kindle can't join Tailscale, so it syncs when it's back on the home network. That's fine: offline edits are kept and pushed on the next sync.
- **Hashes:** you never need to compute one. Store the `hash` the server returns and send it back as `baseHash`.
- **Storage:** keep one file per note under the plugin's data folder plus a small JSON index of `{ path, baseHash, dirty }`. Write the index after every successful step, so a sync interrupted by sleep or wi-fi loss resumes cleanly.
- **Display:** titles come from `NoteMeta.title`; the body is Markdown. A plain-text view with the `#` headings is perfectly readable on e-ink.

Minimal request sketch (Lua, untested; check names against the KOReader version on the device):

```lua
local http, ltn12 = require("socket.http"), require("ltn12")
local json = require("rapidjson")
local mime = require("mime")

local BASE, AUTH = "http://192.168.1.20:4747", "Basic " .. mime.b64("notes:" .. password)

local function call(method, path, body)
  local out, payload = {}, body and json.encode(body) or nil
  local _, code = http.request{
    url = BASE .. path, method = method,
    headers = { Authorization = AUTH, ["X-Notes-App"] = "1", ["Content-Type"] = "application/json",
                ["Content-Length"] = payload and #payload or nil },
    source = payload and ltn12.source.string(payload) or nil,
    sink = ltn12.sink.table(out),
  }
  return code, (#out > 0) and json.decode(table.concat(out)) or nil
end

-- push one edited note
local code, res = call("PUT", "/api/note", { path = note.path, text = note.text, baseHash = note.baseHash })
if code == 200 then note.baseHash, note.dirty = res.hash, false end
```
