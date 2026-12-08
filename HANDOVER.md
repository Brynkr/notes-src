# Handover: Git-backed Markdown Notes App

Purpose of this document: give an AI coding assistant (or a human) everything needed to start building this project without re-deriving the design. Last updated 2 December 2026 (M0–M7 built, plus wiki links, settings, installers, Tailscale access, Trash, history and offline; see **Section 17**).

## 1. How to use this document

- **New session:** start with `docs/CONTEXT.md` (the short version: module map, flows, tests, and which sections here a task needs). Read this document by section, not end to end.
- Treat **Section 3 (Decisions made)** as fixed requirements.
- Treat **Section 4 (Recommended defaults)** as the working plan. Follow it unless the owner says otherwise, and flag it when you deviate.
- Treat **Section 5 (Open questions)** as things to ask the owner before building the parts that depend on them. Do not guess.
- Build in the order given in **Section 12 (Milestones)**. Each milestone has acceptance criteria. Do not start a milestone until the previous one passes.
- Follow the **working agreements in Section 14** at all times.

## 2. Project summary

A lightweight, GUI note-taking app for one person, used across a few of their own machines. Notes are plain Markdown files in a folder that is a git repository hosted on GitHub. The app edits those files and keeps them synced by running git in the background. There is no custom sync server.

Goals:

- Fast to open, pleasant to type in, works fully offline.
- Notes remain ordinary Markdown files that any editor can read. No lock-in.
- Sync is automatic and boring: it should never lose text and never leave conflict markers in a note.
- Optional split-screen editing (up to four panes) for working with several notes at once.

Non-goals (for v1):

- Multi-user accounts, sharing, or real-time collaboration.
- Mobile apps.
- Rich-text (WYSIWYG) editing, end-to-end encryption, plugins. (Attachments were a non-goal; images embedded in notes were added 28 Nov 2026, shrunk on paste: see Section 17.)
- Hosting any server component.

## 3. Decisions made (fixed)

| Area | Decision |
| --- | --- |
| Users | Single user (the owner), several machines they control |
| Platforms | Windows, Linux, macOS desktops; a web UI hosted on the owner's Raspberry Pi (phones, any browser, at home and via Tailscale away from home); later KindleHub, a KOReader plugin on a 7th-gen Kindle (decided 27 Nov 2026) |
| Storage | Markdown files in a folder that is a git repo, hosted on GitHub |
| Sync | Via git, driven by the app. No custom sync server: every machine running the app is a git client of GitHub. Devices that can't run git (phone browser, KindleHub) talk HTTP to a machine running the app, normally the Pi (decided 27 Nov 2026) |
| Interface | GUI, not terminal-based. Desktop: the app's web UI in an installed app window. Pi: the same web UI over the home network |
| Layout | Left sidebar plus one editor pane by default. Optional split screen up to a 2x2 grid of four panes |
| Scope | Lightweight. Prefer fewer features done well |

## 4. Recommended defaults

These were proposed during design discussion. Follow them unless told otherwise. 4.1 was decided on 27 Nov 2026.

### 4.1 Stack (decided 27 Nov 2026; replaces the original Tauri plan)

- **One TypeScript codebase, two deployments.** A small Node.js server (`server/`) serves the web UI and runs git in the background. On a desktop it listens on `127.0.0.1` and the owner uses it as an installed app window (Chrome/Edge "Install app"). On the Raspberry Pi it listens on the LAN behind a password.
  - Why: the owner wants the same UI on the Pi for phones and other devices, and KindleHub later. A web server backend serves all of them with one codebase and one sync engine. Tauri would have needed a second backend for the Pi.
  - A native wrapper (Tauri or Electron pointing at the local server) can be added later without changing the backend.
- **Node.js 22.13+** (24 LTS recommended). The server has **no runtime npm dependencies**: it uses `node:http`, `node:sqlite` (FTS5 included) and `fs.watch`. `npm run build` bundles it into `dist/server.js`, and `dist/` is all that gets deployed.
- **CodeMirror 6** as the editor, with Markdown language support. Frontend is plain TypeScript (no framework), bundled with esbuild.
- **SQLite with FTS5** for the search index, via Node's built-in `node:sqlite`. The index is disposable and rebuilt from the files.
- **Git:** shell out to the system `git` binary (unchanged).
- **Server → UI events:** Server-Sent Events (`/api/events`). UI → server: plain JSON HTTP.

### 4.2 Authentication

Use whatever the machine already has: SSH keys or a credential helper, configured outside the app. The app only needs the remote to be pushable. Do not build token-entry UI for v1. If push fails with an auth error, show a clear message with the git error text.

### 4.3 Note files

- One note per `.md` file, stored inside the repo (a `notes/` subfolder or the repo root, configurable).
- **Stable filenames:** `YYYYMMDD-HHMMSS-slug.md`, generated at creation. The filename never changes when the title changes, which keeps history and merges clean.
- **Title** is derived from the first Markdown H1, falling back to the first non-empty line, falling back to the filename.
- **Optional YAML front matter** for metadata that should travel with the note: `tags`, `created`. Do not require it. Preserve any front matter byte-for-byte when saving.
- Deleting a note moves it to `.trash/` in the notes folder; the auto-commit syncs that move, so the Trash is the same on every device. "Delete forever" removes it from `.trash/` (it stays in git history). (Changed 27 Nov 2026; was `git rm`.)

### 4.4 What lives where

- **In the repo:** the notes, a `.gitignore`, each mode's `.notes-order`, and the podcast player's `.podcasts/<machine>.json` (follows, positions, playlist; added 5 Dec 2026).
- **Not in the repo:** the search index and app settings (OS app-data and config directories), and window/layout state (the browser's `localStorage`, so each device keeps its own layout).

## 5. Open questions (ask the owner)

Answered on 27 Nov 2026:

1. ~~Final stack~~: TypeScript/Node server + web UI (see 4.1).
2. ~~Operating systems~~: Windows, Linux, macOS, plus the Pi web UI and KindleHub later.
3. ~~Phone access~~: yes, through the web UI hosted on the Pi.
4. ~~Notes location / existing repo~~: starting fresh with a new empty GitHub repo. Notes live at the repo root by default (`notesDir` setting).
6. ~~Wiki links~~: built (title-based `[[links]]`, backlinks).
8. ~~KindleHub~~: KindleHub is the owner's KOReader plugin (repo `Brynkr/KindleHub`) on a Kindle the owner believes is 7th gen. Plan: a Lua client using the HTTP sync recipe in `docs/API.md`, talking to the Pi on the home LAN. Owner to share more device detail later; the repo couldn't be read from the 27 Nov session.
9. ~~Pi access from outside the home~~: wanted. Done via Tailscale (`tailscale serve`, HTTPS on the tailnet); see README.

Still open (current behaviour in brackets):

5. **Subfolders:** partly answered 28 Nov: top-level `Home/` and `Work/` folders are the two modes (Section 17). [folders inside a mode are listed with a folder prefix; new notes go to the mode's folder; no folder UI]
7. **Default branch and remote name** [`main` and `origin`, configurable in Settings]
10. **Which Pi?** The owner has a Raspberry Pi 2 (armv7, 1 GB) that already runs other services. If that's the notes host, Node must stay on 22 (Node 24 has no armv7 build); the installer handles this. [supported]
11. ~~**Link renames:**~~ Answered 6 Dec 2026: with Obsidian extras on, the app offers to update them after a title changes (Section 17). Off: old links show as missing.
12. ~~**Podcasts and the Google account:**~~ Answered 5 Dec 2026: (a), kept in the notes repo (Section 17). Was: the owner wants the podcast player to sync with their Google account (5 Dec 2026, a bonus). Not built: it needs an OAuth client in a Google Cloud project, which only the owner can create. Options to put to them: (a) keep podcast state in the notes repo so git sync carries it to every machine (no Google needed); (b) Google Drive's hidden app folder with the owner's own OAuth client ID; (c) OPML export/import only. [OPML import/export; state is per computer]

## 6. Architecture overview

```
+---------------------------------------------------------------+
|  Frontend (web UI)                                            |
|  Sidebar | PaneGrid (1-4 panes of CodeMirror) | StatusBar     |
|  workspace state + buffer store                               |
+-------------------------^-------------------------------------+
                          | commands / events
+-------------------------v-------------------------------------+
|  Backend                                                      |
|  fs (read/write notes)   watcher (file events)                |
|  index (SQLite FTS5)     sync (git queue + policy)            |
|  config (settings)                                            |
+-------------------------^-------------------------------------+
                          |
                  Local clone (folder of .md files)  <->  GitHub remote
```

Principles:

1. **Files are the source of truth.** Everything else (index, UI state) can be deleted and rebuilt.
2. **The editor never waits on git.** Sync runs on a background thread. Typing and saving must stay responsive.
3. **One writer per file.** All writes to note files go through a single function in the backend.
4. **One git operation at a time.** All git commands go through a single queue with a mutex to avoid `index.lock` errors.
5. **Never lose text.** When in doubt, keep both versions.

## 7. Project structure (as built)

```
notes-app/
  server/
    main.ts          entry point: wires everything, CLI, shutdown
    config.ts        settings file + CLI flags, password hashing, OS dirs
    git.ts           the ONLY place git is spawned; serialised queue; error classification
    sync.ts          SyncEngine (10.2/10.3) and SyncScheduler (10.1)
    notes.ts         NoteStore: list/read/create/delete and the single write path
    watcher.ts       debounced fs.watch + periodic rescan
    search.ts        SQLite FTS5 index
    http.ts          JSON API, SSE, static files, auth/CSRF/Host checks, local shutdown
    runtime.ts       NotesRuntime: everything tied to one notes folder; restartable for settings changes
    settings.ts      validation, remote test, first-run clone/adopt, remote URL changes
    quiet.ts         hides node:sqlite's experimental warning
  shared/
    types.ts         API types used by server and UI
    markdown.ts      title/front-matter helpers used by both
    links.ts         [[wiki link]] parsing and resolution
    fuzzy.ts         quick-switcher matching
    modes.ts         Home/Work modes: which folder a path belongs to
    files.ts         which text/code files the app opens (IDE mode), language names
  web/
    main.ts          UI wiring, shortcuts, server events
    api.ts           fetch wrappers + EventSource
    state/
      workspace.ts   layout preset, panes, active pane (localStorage)
      buffers.ts     shared buffers, autosave, crash stash
    editor/cm.ts     CodeMirror setup; replays edits between panes sharing a buffer
    editor/wikilinks.ts  link styling, Ctrl/Cmd+click, [[ completion
    editor/languages.ts  code highlighting for IDE mode and code fences
    ui/              sidebar, panes (+ backlinks), status bar, conflict banner, quick switcher, settings + setup, explorer + diff view (IDE mode)
    static/          index.html, style.css, manifest, icons
  tests/
    sync/            Section 13 scenarios against temp git repos
    server/          note store, watcher, search, HTTP, settings/setup
    shared/          fuzzy matching, wiki links
    ui/smoke.mjs     end-to-end in headless Chrome with a second "machine"
    ui/features.mjs  first-run setup, switcher, links/backlinks, settings
  installer/         install/uninstall for Windows (.ps1 + .cmd) and macOS/Linux/Pi (.sh), icons
  docs/API.md        HTTP API and sync protocol for non-git clients (KindleHub)
  scripts/           build (esbuild), package (release zips), build-exe + test-exe (portable executable), icons, screenshot
```

## 8. Data model

Backend note record (derived, not stored in the repo):

```ts
interface NoteMeta {
  path: string;        // relative to notes root, e.g. "20261125-221000-git-notes.md"
  title: string;       // derived (see 4.3)
  modifiedMs: number;  // file mtime
  tags: string[];      // from front matter, if present
}
```

(As built, `NoteMeta` also has `conflict: boolean` and `hash: string`; see `shared/types.ts`.)

Frontend workspace state (persisted locally, restored on launch):

```ts
type LayoutPreset = "1" | "2v" | "2h" | "3" | "2x2";

interface PaneState {
  id: string;
  notePath: string | null;
  cursor: { anchor: number; head: number };
  scrollTop: number;
}

interface WorkspaceState {
  layout: LayoutPreset;       // "1" is the default
  panes: PaneState[];         // length matches the preset (1, 2, 3 or 4)
  activePaneId: string;
  sidebarWidth: number;
  sidebarCollapsed: boolean;
}
```

Shared buffer store (one entry per open file, regardless of how many panes show it):

```ts
interface Buffer {
  path: string;
  text: string;
  dirty: boolean;
  diskHash: string;   // hash of content last read from or written to disk
  views: number;      // number of panes currently showing this buffer
}
```

## 9. Layout and panes

The owner sketched a layout: a narrow left column (the note list) and a main area that is one pane normally, or split into up to four panes in a 2x2 grid.

- Render the main area with CSS Grid and switch `grid-template-areas` per preset:
  - `1`: one pane
  - `2v`: two panes side by side
  - `2h`: two panes stacked
  - `3`: one large pane on the left, two stacked on the right
  - `2x2`: four equal panes
- **Shared buffers are required.** If the same note is open in two panes, both panes must edit the same buffer. In CodeMirror 6, share one document state across editor instances (or synchronise edits between them). Two independent buffers that both autosave will overwrite each other.
- **Active pane:** exactly one pane is active. Clicking a note in the sidebar opens it in the active pane. A modifier-click (or menu item "Open to the side") opens it in a new split.
- **Closing a pane** collapses the layout to the next smaller preset. No empty slots.
- **Narrow windows:** below a width threshold, show one pane and a collapsible sidebar.
- **Nice to have (later):** draggable dividers that adjust grid track sizes, shortcuts such as split and focus-pane-N, a pane header showing title and dirty marker.
- **Write the code for N panes from the start.** Even in milestone 2 the state is an array of length one. Do not assume a single global editor anywhere.

## 10. Sync design

### 10.1 When sync runs

- After a save, once the editor has been idle for a few seconds (debounce, default 5 to 10 seconds).
- On app start, on window focus, on a timer (default every few minutes), and on a final attempt at quit (with a short timeout).
- Manual "Sync now" action.

### 10.2 Algorithm (merge-based, no history rewriting)

Use merge rather than rebase. It does not rewrite history and keeps "ours" (local) and "theirs" (remote) unambiguous.

```
sync():
  take git mutex
  flush all dirty buffers to disk
  if working tree has changes:
      git add -A
      git commit -m "auto: <ISO timestamp> <hostname>"
  git fetch <remote>
  if remote branch has commits we lack:
      git merge --no-edit <remote>/<branch>
      if merge reports conflicts:
          resolve_conflicts()        # see 10.3
          git commit (merge commit)
  git push <remote> <branch>
  if push is rejected (remote moved): repeat from fetch, max 3 attempts
  update status; release mutex
```

### 10.3 Conflict policy (must never leave conflict markers in a note)

For each unmerged path:

- **Both modified:** save the remote version as `<name> (conflict <YYYY-MM-DD> <host>).md` using `git show <remote>/<branch>:<path>`. Restore the local version with `git checkout --ours <path>`. Stage both files.
- **Deleted on one side, modified on the other:** keep the modified file.
- **Both added with the same name:** keep local as is, save remote as a conflict copy.

Then complete the merge commit. Show a banner in the UI listing the conflict copies, each clickable. The owner resolves them by hand and deletes the copy.

Safety rule: if anything in this process fails halfway, run `git merge --abort` and report the error. Never leave the repo in a mid-merge state and never discard local changes.

### 10.4 Status states

`synced`, `syncing`, `offline` (fetch or push failed with a network error), `conflict` (conflict copies exist), `error` (auth, missing git, other). Show state and last successful sync time in the status bar.

### 10.5 Handling files that change under the editor

A merge can rewrite files that are open. The file watcher must tell the buffer store:

- If the buffer is clean: reload from disk silently, preserving cursor position where possible.
- If the buffer is dirty: do not overwrite. Treat it as a conflict: keep the in-memory text, save the disk version as a conflict copy, and notify the user.
- Compare against `diskHash` so the app ignores watcher events caused by its own writes.

## 11. Search

- FTS5 table over `(path, title, body)`.
- Build at startup by comparing file mtimes to the index, updating only what changed. Update incrementally on watcher events.
- The index lives in the app-data directory and is never committed. If it is missing or corrupt, rebuild it.
- Query from the sidebar search box. Show results as a ranked list with a short snippet. Debounce input.

## 12. Milestones and acceptance criteria

**M0. Repo and sync prototype (do before any UI).** A script or small CLI that runs the algorithm in 10.2 and 10.3 against a folder. Acceptance: passes the test scenarios in Section 13 using temporary repos.

**M1. App skeleton.** Window, choose or configure the notes folder, list notes in the sidebar, open one note in a single CodeMirror pane, edit it, autosave to disk. Acceptance: edits persist to the file; app restarts into the same note; new note and delete note work.

**M2. Buffer layer and pane model.** Shared buffer store and the pane-array workspace state, still showing one pane. Watcher integrated. Acceptance: editing a file externally updates a clean buffer; a dirty buffer is never overwritten.

**M3. Search.** FTS5 index with incremental updates and the sidebar search box. Acceptance: new, edited, renamed-externally and deleted notes are reflected in results within a couple of seconds; deleting the index file and relaunching rebuilds it.

**M4. In-app sync.** Background sync using the M0 logic, status bar, git queue, graceful handling of missing git, no network, and auth failure. Acceptance: typing is never blocked during sync; two machines converge after edits on each.

**M5. Conflict handling UI.** Conflict copies, banner, click-through. Acceptance: forced conflict produces both files and no markers in either.

**M6. Split screen.** `2v` first (it exercises every hard case: same note in two panes, focus, close), then `2h`, `3`, `2x2`. Acceptance: same note in two panes stays in sync; closing panes collapses the layout; layout restores on relaunch.

**M7. Polish.** Settings screen (repo path, remote, branch, intervals), quick-switch fuzzy finder, keyboard shortcuts, sensible errors, packaging for the owner's operating systems.

**Later (not planned):** wiki links and backlinks, tags UI, Markdown preview, per-note history from `git log`, draggable dividers.

### Status (27 Nov 2026)

| Milestone | Status |
| --- | --- |
| M0 sync prototype | Done. All 10 Section 13 scenarios plus extras pass (`tests/sync`) |
| M1 skeleton | Done. First-run setup screen picks the folder and remote |
| M2 buffers + panes + watcher | Done |
| M3 search | Done |
| M4 in-app sync | Done. "Two machines converge" is tested with real git; not yet tried on two physical machines |
| M5 conflict UI | Done (banner, chips open the copy beside the original, toast on save conflicts) |
| M6 split screen | Done, all five presets, restore on reload. Draggable dividers not built |
| M7 polish | Done: settings screen, fuzzy quick switcher (Ctrl/Cmd+P), shortcuts, phone layout, dark mode, installers for Windows/macOS/Linux/Pi |
| Later: wiki links + backlinks | Done (27 Nov) |
| Later: per-note history | Done (27 Nov): history dialog with diff and restore |
| Appearance (themes, fonts, zoom) | Done (28 Nov) |
| Portable Windows exe | Done (28 Nov); `npm run test:exe` passed on the owner's Windows PC (28 Nov), and earlier in CI and on Linux. `npm run release` builds it with the archives |
| Later: tags UI, Markdown preview, draggable dividers | Not built |

## 13. Testing

Sync is the riskiest part. Test it with real git against temporary directories, never against the owner's actual notes repo.

Test harness: create a bare repo as the "remote" and two clones ("machine A" and "machine B"), all in a temp folder.

Scenarios that must pass:

1. A edits and syncs, then B syncs and sees the change.
2. A and B edit different notes offline, then both sync. Both changes survive.
3. A and B edit different parts of the same note. Git merges cleanly.
4. A and B edit the same lines of the same note. Both versions are kept, with a conflict copy and no markers.
5. A deletes a note while B edits it. The edited note is kept.
6. A creates a note while B creates a different one at the same moment. Both survive.
7. Push rejected because the remote moved between fetch and push. Retry succeeds.
8. No network or unreachable remote. State becomes `offline`, local commits are kept, a later sync pushes them.
9. A sync is requested while another is running. Operations are serialised.
10. Mid-merge failure triggers abort and leaves the working tree and local commits intact.

Other tests: filename generation, title extraction, front matter round-trip (byte-for-byte), buffer reload and conflict logic, workspace state restore.

## 14. Working agreements for the AI assistant

- Ask before making changes that touch Section 3. Flag deviations from Section 4.
- Prefer small, reviewable steps and commits. One milestone at a time.
- Do not add dependencies without saying why. Prefer the standard library and the crates and packages named here.
- Never run destructive git commands (`reset --hard`, `clean`, force push) in code paths that touch the real notes repo. Tests use temporary repos only.
- Every sync code path needs a test from Section 13 before it is considered done.
- Keep git operations behind the single `git.rs` wrapper (or equivalent). No ad hoc `git` calls elsewhere.
- Keep all file writes behind one function. No direct writes from UI code.
- Do not store secrets (tokens, keys) in the repo or in plain-text app settings.
- When something in this document is ambiguous or conflicts with the code, say so and ask rather than assume.
- Update this document when a decision is made, so it stays the source of truth.
- Merging (owner, 29 Nov 2026): if no other branches are in progress in the background (no unmerged branches, worktrees with uncommitted work, or open PRs), merge finished work straight into `main` and push, without a PR. If something else is in progress, ask first.

## 15. Risks and gotchas

- **Shared buffers across panes** are the most common source of data-loss bugs. Build and test them before adding more layouts.
- **Watcher feedback loops:** the app's own writes trigger watcher events. Use content hashes to ignore them.
- **Git index locks:** concurrent git commands fail. Use one queue.
- **Auth failures** look like network failures. Distinguish them in the UI.
- **Large files** (pasted images, binaries) bloat the repo. Warn on large files. Images in notes (added 28 Nov 2026) are shrunk to 1600 px WebP on paste and refused over 5 MB; other attachments are still not supported.
- **Line endings and encoding:** keep UTF-8 and preserve the file’s existing line endings. Set `.gitattributes` text handling deliberately if machines mix Windows and Unix.
- **Clock skew** does not matter for git merges, but conflict copy names use local time. That is fine.
- **Quit handling:** a final commit and push on exit must have a timeout so the app never hangs on close.

## 16. Glossary

- **Pane:** one editor view in the main area.
- **Layout preset:** one of the five fixed arrangements of panes.
- **Buffer:** the in-memory text of an open note, shared by every pane showing it.
- **Conflict copy:** a saved duplicate of the other side’s version of a note, created when automatic merging cannot reconcile edits.
- **Notes root:** the folder inside the repo that holds the Markdown files.

## 17. Decision log and notes for the next session

**27 Nov 2026: stack and topology (owner delegated the call).**

- The owner wants a web UI on their Raspberry Pi and, eventually, KindleHub (their own Kindle software) reading and writing notes, syncing automatically on wifi.
- Chosen topology: **every machine that runs the app is a git client of GitHub**, and the Pi is one of them. Devices that can't run git talk HTTP to the Pi using the protocol in `docs/API.md`. Conflicts are resolved the same way on both paths (keep both, conflict copy).
- Rejected: desktops syncing through a custom Pi protocol. It would need a second sync design and conflict layer, and desktops would stop syncing whenever the Pi is off. If the owner later wants the Pi as the hub for desktops too, point their `origin` at a bare repo on the Pi and have the Pi mirror it to GitHub. That's configuration, not code.
- Stack moved from Tauri to TypeScript/Node so the desktop and the Pi share one backend (4.1).

**Behaviour worth knowing**

- Autosave runs about 0.6 s after typing stops. Sync runs 8 s after the last save (`--sync-idle`), every 3 min, on window focus (at most every 30 s), on demand, and once at shutdown (max 10 s).
- Every save carries the hash the editor's text was based on. If the file changed on disk in the meantime (a merge, another editor, another browser), the server saves the disk version as a conflict copy and keeps the editor's text. This is how 10.5 is enforced, and it protects HTTP clients like KindleHub the same way.
- Unsaved editor text is also kept in `localStorage` until the server confirms the save, and replayed on the next launch.
- Deleting a note removes the file; the next auto-commit records the deletion (equivalent to `git rm` + commit).
- Sync refuses to touch a repo that is mid-merge/rebase or on another branch, and says so in the status bar.
- Push rejections caused by the remote moving (including two pushes landing at the same moment) are retried up to 3 times with fetch + merge.
- Line endings: the editor works in LF. When saving, if the file on disk contains any CRLF, the whole file is written with CRLF; otherwise LF. New notes use LF.
- Conflict copies are named `<stem> (conflict YYYY-MM-DD <host>).md`, where `<host>` is the other machine (from its auto-commit message) for git merges, or this machine for save-time conflicts.

**27 Nov 2026 (second session): settings, switcher, wiki links, installers, remote access.**

- The server can start with no notes folder and shows a setup screen. Setup clones an empty or missing folder from the remote, or adopts a folder of notes. It **refuses folders holding anything other than .md/.txt files**, so e.g. Documents can never be pushed to GitHub.
- Everything tied to a notes folder lives in `NotesRuntime`; Settings changes stop it (after a final sync) and start a new one, then tell clients to reload (`reconfigured` event). Listening address/port need a restart.
- Remote URLs are validated (https, ssh, scp-style, absolute paths only) and every git call runs with `protocol.ext.allow=never`. "Repository not found" is an error, not "offline".
- "Test connection" and first-time clone may show Git Credential Manager's sign-in on a desktop (`interactiveAuth`); background syncs never prompt.
- Wiki links are title-based (`[[Title]]`, `[[Title|alias]]`, `[[Title#heading]]`), resolved title first, then filename/slug. The search index (schema v2) stores links for backlinks. Missing targets are dashed; following one creates the note.
- `notes-app launch` = background server + chromeless app window (Edge/Chrome/Chromium `--app`). Installers are per-user scripts rather than signed native installers. (Linux now has its own window: see 29 Nov below.) Signed MSI/DMG would need certificates and build machines for little gain at this stage.
- Pi: `install.sh --server` sets a password, listens on the LAN, makes an SSH key for a GitHub deploy key, enables linger; `--tailscale` runs `tailscale serve --bg 4747` and adds the ts.net name to `allowedHosts` (password still required).
- Local tools stop the server with a per-start token in `<dataDir>/control-<port>.token` (mode 600), accepted only from loopback.

**27 Nov 2026 (third batch): Trash, history, offline, guards, small wins.**

- **Trash** (`NoteStore.trash/restore/purge/emptyTrash`, `.trash/` inside the notes root, hidden from the list and watcher). The pane's bin button moves notes to the Trash in one click with Undo; the Trash dialog previews/restores/deletes forever.
- **Merge safety net:** git 2.43's default (ort) merge follows renames even with `-X no-renames`, so an edit made on B while A trashed the note would land in `.trash/`. After every merge, `SyncEngine.keepEditedNotes` restores any path modified on either side since the merge base but missing from the result, and commits that. Tests 5b/5c.
- **History:** `NotesRuntime.history/version` (`git log --follow`, `cat-file`), history dialog with a line diff (`shared/diff.ts`) and restore as an undoable editor change. Empty when sync is off (no commits).
- **Offline:** `web/static/sw.js` (network-first, 4 s timeout, caches the shell and GET info/notes/note/status/backlinks). The app warms the cache with every note's latest version. Unsaved text is stashed in localStorage, preferred when a note is opened, and saved when the server is reachable. On unload the stash is written synchronously and the "leave page?" prompt only appears if that fails. Service workers need https or localhost.
- **Guards:** notes over 2 MB are refused (413); files over 5 MB are unstaged before every commit and reported in `status.skipped`; 5 wrong passwords per address then 30 s lockout doubling to 15 min (429, `X-Forwarded-For` behind `tailscale serve`).
- **Small:** `.gitattributes` (`eol=lf`) for repos the app creates; Markdown stripped from search snippets; Alt+D today's note (`YYYY-MM-DD` title); GFM task checkboxes toggle on click (`web/editor/tasks.ts`); conflict copies get a strip with "Open original" and "Done, move copy to Trash"; banner chips say "Title (from machine)"; Escape closes any dialog.

**28 Nov 2026: appearance.** A top bar holds "Go to note…", a text-zoom control and an Appearance pop-out (themes first, then fonts, text, layout, editor). 16 themes (8 light, 8 dark incl. high contrast) live as data in `web/appearance/themes.ts`, applied as CSS variables, with tints derived via `color-mix`; a unit test enforces WCAG contrast (body text ≥ 12:1, secondary text and accents ≥ 4.5:1). Other options: note font (5 system font stacks; no web fonts, so it works offline), interface font, line spacing, line width, borders (none/subtle/strong/cards via `--divider` and `[data-borders]`), corners (`--r-*`), spacing (`[data-density]`), line numbers / current line / spell check (a CodeMirror compartment, switched live), animations. Text zoom scales note text only (Ctrl/Cmd +/−/0). All per device in localStorage (`notes-app:appearance:v1`).

**28 Nov 2026: portable Windows exe.** `npm run exe` (`scripts/build-exe.mjs`) makes a Node SEA: the server bundled to CommonJS (SEA entry points must be CJS on Node 22; `import.meta.url` is defined from `__filename`), `dist/web/**` embedded as `web/<path>` assets and served through `AppContext.readStatic`, injected into a copy of `node.exe` with `postject`, icon/version via `rcedit`, PE subsystem patched to GUI (2) so no console window opens. `server/sea.ts` wraps `node:sea`. In the exe: no command means `launch` (double-click), `launch` respawns the exe itself with the explicit `serve` command, settings/data go to `<exe dir>/Notes-data/{settings,data}` when writable (env vars still win), and fatal errors show a message box via hidden PowerShell since there's no console. Size is about 80–120 MB (it's the whole Node runtime). Git is still a system dependency. Not code-signed, so SmartScreen warns once. CLI output from the windowed exe isn't visible in a terminal; use the installer's `notes` or `node dist/server.js` for CLI work. `scripts/test-exe.mjs` (`npm run test:exe`) checks the subsystem byte, launches it, does setup against a local bare repo, creates a note, syncs and checks the push landed, then stops it.

**28 Nov 2026: no CI.** The owner doesn't want GitHub Actions used, for builds or tests, in any project. `.github/workflows/` (ci.yml, release.yml) was removed; testing is manual (`typecheck`, `test`, `test:ui`, `test:exe`), and release files are built locally (`npm run package`; `npm run exe` on Windows). What CI used to cover that now needs the owner's machines: tests on Windows/macOS, real installer runs there, and the Windows exe build.

**Feedback (28 Nov 2026)**

Baseline before changes: typecheck, build and all 74 unit tests pass on the owner's Windows PC (Node 26).

- *Standing preference:* keep the current minimalist interface; change its look only when the owner explicitly asks.
- *Toggle for underlining/spell check*: already built. The spell check toggle and the 16 themes are in the Appearance pop-out (top right); the owner had missed it and wants no change. No link-underline toggle (no preference given).
- *16 themes choosable in settings*: already built (Appearance pop-out), as above.
- *Programming-language highlighting and an "IDE mode"* (change; relaxes the .md/.txt-only folder guard): **decided: light IDE.** Notes mode stays the default; a toggle at the top right switches to IDE mode, which adds syntax highlighting per language (Python, C, C++, JS…), a file-tree sidebar and a git changes/diff panel. No real linters: stays dependency-free and works on the Pi. Code files are allowed in the folder. **Built (28 Nov)**, see below.
- *Home and Work modes* (change; answers open question 5): **decided:** `Home/` and `Work/` subfolders of the notes root, switched from the sidebar under the "Notes" heading. Existing root notes move into `Home/` in one commit (git keeps their history). Search, daily note, Trash and the quick switcher are scoped to the current mode. **Built (28 Nov)**, see below.
- *UI tests on Windows* (bug found while testing): `test:ui` only looked for Chrome in Linux/macOS locations, so it never ran on Windows without `CHROME=...`. `tests/ui/chrome.mjs` now also finds Chrome and Edge under Program Files / LocalAppData. Running it on Windows showed two things that were already there before the modes change (checked against the old code): the features test saw brief 409s on `GET /api/notes` and `/api/note` while Settings restarts the runtime (the UI retries; the test now allows them), and the smoke test read files mid-merge (it now waits for the merge to finish).

- *Offline saving: with no connection, notes should be kept locally (Ctrl+S included, with no prompts) and sync on reconnect* (change; mostly built already). What was already true: desktops save to disk with no internet and sync later; the browser keeps unsaved text in localStorage and saves it when the server is back. Gaps fixed: (1) while offline the server retried sync only every 3 min; it now retries every 30 s (`SyncScheduler.offlineRetryMs`; test 8b). (2) In a browser that can't reach the server (phone ↔ Pi), Ctrl+S showed a red error toast and a red "Not saved" dot. Now Ctrl+S writes the browser copy at once (`stashNow`), and an unreachable server (no response, or 502/503/504 from `tailscale serve`) counts as "offline", not an error: no toast, a hollow amber dot on the note, "Offline · saved on this device" in the status bar. Saves are retried on the browser's `online` event as well as with backoff. Real save errors (400/413, disk) still show as errors. Tests: `tests/sync/sync.test.ts` 8b, `tests/ui/offline.mjs`.

- *A Windows exe for each release* (change; the portable exe already existed but had never been built on the owner's PC). Built and smoke-tested on the owner's Windows 10 PC: `Notes.exe` 84 MB, Node 22.23.5 embedded, `npm run test:exe` passes (windowed, setup, UI from inside the exe, portable `Notes-data`, sync, push, stop). Fixed on the way: `test:exe` looked for the note at the repo root (now in `Home/`); a failed `test:exe` exited before stopping the exe, leaving it on port 4799 (it now always stops it, and refuses to start if the port is taken); `npm run package` deleted all of `release/`, including `Notes.exe` (now only its own files), and failed on Windows for lack of `zip` (uses Windows' built-in `tar -a` there). New: `npm run release` = package + exe + test:exe. Publishing to GitHub Releases: not done; asked the owner.

- *Text cursor: an option to stop it blinking, and a few cursor shapes* (change): built. Appearance → Editor has "Cursor" (Line, Bold line, Block, Underline) and "Blinking cursor" (on by default). Per device like the other appearance options; pure CSS on CodeMirror's drawn cursor via `html[data-cursor]` / `html[data-cursor-blink]`, so live editors switch instantly. Test: `tests/ui/appearance.mjs`.
- *Drag a note from the sidebar onto a pane in split view* (change): built. Note-list rows and IDE file-tree rows are draggable; dropping on a pane (anywhere, including its text) opens the note there and makes it active. Uses its own MIME type (`web/ui/dnd.ts`) and capture-phase handlers, so the editor never pastes the path as text.
- *Drag pane title bars to rearrange panes* (change): built. Dropping a pane's title bar on another pane swaps their places (`Workspace.swap`); the editors aren't rebuilt (grid areas change), so cursor, scroll and undo history survive. Tests: `tests/web/workspace.test.ts`, `tests/ui/features.mjs` (real DragEvents in the page).
- Not built: dropping between panes to insert a new split, or dragging onto the layout buttons; drag and drop needs a mouse (touch devices use the existing open/split buttons).

- *Updating the installed app on the owner's PC* found a **startup bug (fixed)**. `serve()` wrote its stop token and opened the notes folder (pre-move sync, move into `Home/`, watcher) *before* `listen`. So the owner's `node dist/server.js --open`, run while the installed copy was already serving, synced and moved the real notes and replaced the running copy's stop token, then quit with `EADDRINUSE`. The notes came through intact (a clean, pushed rename commit; checked), but `notes-app stop` then couldn't stop the running copy, so the installer's update silently left the old version running. Now `serve()` claims the port first, then writes the token, then opens the notes folder. Until then every `/api/` call gets `503 Retry-After: 1` (the UI shows "Starting Notes…" and retries; `launch`/`running` treat 503 as running). A second copy now stops with "port … is already in use by another copy of Notes. Nothing was changed." Test: `tests/server/single-instance.test.ts` (real processes; fails on the old code with the exact output the owner saw). The installers (`install.ps1`, `install.sh`, `uninstall.ps1`) now wait until the old copy has really exited, and refuse to continue (or warn, when uninstalling) if it won't stop. On the owner's PC the stuck old process was stopped by hand (it had nothing unsynced) and the updated install started: synced, notes in `Home/`.
- *IDE mode: add directories to navigate* (change). Asked; the owner wanted both:
  - **Folders in Home/Work:** a "New folder" button in the explorer bar, plus a "+"/"new folder" pair on each folder row (shown on hover) that make a file or folder inside it. A new folder gets a hidden `.gitkeep` so it syncs. `GET`/`POST /api/folders`; the tree shows empty folders.
  - **Outside folders:** project folders elsewhere on the computer, under "Outside folders" in the Files tab ("Add folder…" takes the absolute path; × forgets it). `server/folders.ts`: one NoteStore + watcher per folder (same baseHash conflict copies; `followMoves: false`), files addressed as `@<8-hex id>/<path>`. They're never committed or synced, there's no delete, history or backlinks, and the list is saved in the config file (`outsideFolders`). Missing folders are skipped at start. Refused: drives, the home folder itself, anything overlapping the notes folder, duplicates. **Only when the server listens on loopback with no allowedHosts** (`AppContext.outside` returns null otherwise → 403), so the Pi/phone setup can never browse the disk. Tests: `tests/server/folders.test.ts`, `http.test.ts`, `tests/ui/ide.mjs`.

- *Git/GitHub integration for the IDE* (change). Asked; the owner chose **git for project folders**, not GitHub PRs/issues, branch switching or cloning. For an outside folder inside a git repository, the Changes tab has a section with the branch, ↑/↓ commits, Pull and Push, the changed text/code files with tick boxes (click for a diff against HEAD), and a commit message box (Ctrl+Enter). `server/projectgit.ts`, with every git call through `Git`. It commits only the ticked files (`git add` for new ones, then `commit -- paths`; anything staged elsewhere stays staged). Pull is `--ff-only`: a diverged branch is refused with an explanation, never merged or rebased. Push is never forced (`-u` on a first push). Pull and push may show Git Credential Manager's sign-in (user-initiated). Nothing resets or cleans. Endpoints `/api/outside/git*` (docs/API.md). Tests: `tests/server/projectgit.test.ts` (real repos: ticked files only, a folder inside a bigger repo, ff pull, diverged pull refused and not mid-merge, push refused not forced), `tests/ui/ide.mjs`.
- *Double the themes, some pastels, and a colour-blind toggle* (change). Now 32 themes (16 light, 16 dark). The new ones are pastel lights Mint, Peach, Lilac, Butter, Powder and Blush; lights Linen and Slate; pastel-accent darks Dusk, Aurora and Candy; darks Ocean, Ember, Pine, Charcoal and Mulberry. They were generated from hues with `fit()` (in `themes.ts`), which nudges lightness until every contrast rule passes; the result is stored as plain data. Appearance → Theme has **"Colour-blind friendly colours"**: it swaps `--ok`/`--bad`/`--warn` for Okabe–Ito-style blue / vermillion / reddish purple, fitted per theme for contrast (`colorblindColors()`). This covers sync dots, diff +/−, A/M/D, conflicts and save states, which also have letters or symbols, never colour alone. Tests: `tests/shared/themes.test.ts` (32 themes; colour-blind colours pass the same rules in every theme and stay distinct), `tests/ui/appearance.mjs`.

- *Performance pass; stay light; load IDE things only when needed* (change). Measured first. Server: with 4,000 files (2,000 notes + 2,000 code), `list()`/`files()` re-walked and re-statted the whole tree on **every** call (each save → `notes-changed` → every client refetches): about 1.1 s per call. Now a store watched live by `NoteWatcher` (`store.watched`) trusts `known` (watcher events plus its own writes), giving 1.4 ms per call. Without a live watcher it still rescans each time. Scans no longer read code/text files (size+mtime stand in for their hash, `m:<size>:<mtime>`, until opened or saved), taking the cold scan from 57 s to 5.7 s on the owner's busy PC. Web: esbuild code splitting. `app.js` is 180 KB at start; it also loads a shared CodeMirror chunk and the HTML/CSS/JS parsers that `@codemirror/lang-markdown` imports unconditionally, about 690 KB in all (was 1.08 MB, all of it at start). The 28 language parsers (`web/editor/languages.ts`, loaded via `lazylang.ts`; code fences in notes load a parser the first time they need it), the IDE panels (`web/ide.ts`) and the minimap load on demand. `scripts/build.mjs` writes the chunk list and a per-build cache name into `sw.js`, so everything still works offline. Also: the pane title is computed from the note's first 4 KB, not the whole text per keystroke; the note list and file tree skip redraws when nothing visible changed. Test: `tests/ui/extras.mjs` checks notes mode requests no IDE/language/minimap chunks.
- *IDE minimap, toggleable, IDE only* (change): built with `@replit/codemirror-minimap` 0.5.2 (MIT, dev dependency, bundled into its own on-demand chunk). Button in the top bar, shown only in IDE mode, remembered per device (on by default); applies to every pane in IDE mode.
- *"AI look" appearance options* (change). Corners gain **Sharp** (0 px). New switches: **Shadows** (off → flat panels with 1 px borders), **Tinted highlights** (off → neutral grey and bold instead of accent fills), **Capital-letter section labels** (off → plain text). Pill-shaped chips only with Round corners. All via `html[data-*]` and CSS variables.
- *Jama links* (change). Asked; the owner uses document keys and Global IDs, linked to Jama's search. **Settings → Links → Jama address** (server config `jamaUrl`, per machine, in `/api/info`; validated: http(s) only, no query or credentials, intranet names allowed). `web/editor/jama.ts` decorates `PROJ-TYPE-123` and `GID-123` in visible text; Ctrl/Cmd+click or Alt+Enter opens `<jamaUrl>/perspective.req#/search?term=<ID>`. Bug fixed on the way: settings that don't reopen the notes folder were saved but not applied until restart (only `allowedHosts` was copied into the running config).
- *Images in notes, tracked in git* (change; **reverses the v1 "no attachments" non-goal** in Sections 2 and 15, with the mitigation chosen by the owner: shrink on paste). Paste, drop, or the pane's image button. The browser shrinks to a longest side of 1600 px and re-encodes as WebP (q 0.82, JPEG fallback; GIFs under 2 MB kept). `POST /api/images?note=` saves `<mode>/images/<date-time>-<random>.<ext>` under the worktree lock, and the note gets `![](images/…)` relative to it. The editor shows images under their lines (a StateField that rescans only changed lines). `GET /api/file` serves them, cached offline by the service worker. Over 5 MB is refused (same as the sync limit), and an oversized upload gets a clean 413 instead of a reset connection. Deleting a note doesn't delete its images (they stay, and sync).
- *Sidebar toggle at the top left; Ctrl+N; Ctrl+Alt+Up/Down cursors* (change). The list's own hide button sits top-left in the sidebar; while hidden, a show button takes the same spot in the top bar (the status-bar button is gone). Ctrl/Cmd+N = new note (Alt+N still works). In a plain browser tab, Chrome keeps Ctrl+N for a new window; it works in the installed app window and the exe. Multiple cursors: `EditorState.allowMultipleSelections`, Ctrl/Cmd+Alt+Up/Down (`addCursorAbove/Below`), Alt+drag column selection; Esc returns to one cursor. On some Windows PCs, Intel graphics drivers use Ctrl+Alt+arrows to rotate the screen; if so, turn that hotkey off in the driver.
- Bug found while testing: the new-file box could close right after opening (the previous use's 150 ms "hide on blur" timer fired after it reopened). `showNew` now cancels it.
- *"Install Notes (Windows).cmd" from the source folder failed* (bug, reported by the owner): the launcher only looked for `installerinstall.ps1` beside itself (the release-zip layout), so from the source tree it asked for `installerinstallerinstall.ps1`. It now also finds `install.ps1` next to itself, and `install.ps1` uses the built `dist` when run from a source checkout (it says to run `npm run build` if that hasn't been done; source maps aren't installed). Checked both layouts with a stub installer; a real install from source still has to be run by the owner.
- *Bump the version automatically on each release* (change, 29 Nov). `npm run release` is now `scripts/release.mjs`. It refuses to start with uncommitted changes, bumps the patch version (`-- minor`/`-- major`/`-- --no-bump`) in package.json, package-lock.json and shared/version.ts (`scripts/bump.mjs`, tested in `tests/shared/bump.test.ts`), then builds the archives and exe and smoke-tests the exe. If all of that passes it commits "Release vX.Y.Z" and tags `vX.Y.Z` (never pushes); on failure it restores the version files.
- Outstanding items finished (29 Nov): Ctrl+K in IDE mode opens the file switcher (the search box is hidden there); tests for the start-up 503 window (`http.test.ts`) and the UI's "Starting Notes…" screen (`extras.mjs`, in a fresh browser profile so the service worker doesn't answer instead); the features test's "pushed under the new machine name" wait now reports the status bar text if it times out (it failed once, only under full-suite load; the sync queueing was checked and is correct); README "Using it" covers everything new.
- Release build made on the owner's PC from 58c6f8a (`npm run release`: Notes.exe 84 MB, smoke test passes). Version still 0.4.0, nothing published.

**29 Nov 2026: the Pi is set up (verified).** Raspberry Pi 2 (`bryn@192.168.1.64`, Raspbian 13 trixie, armv7, Node 22.23.5 already in /usr/local/bin) runs Notes 0.4.1 in server mode: systemd user service with linger (starts at boot), listening on 0.0.0.0:4747 with a password, notes cloned to `/home/bryn/Notes` from `git@github.com:Brynkr/notes.git` (machine name `raspberrypi`), in sync with GitHub. Tailscale: tailnet `tail5889ac.ts.net`, `tailscale serve` publishes `https://raspberrypi.tail5889ac.ts.net` (tailnet only) → 127.0.0.1:4747; Serve/HTTPS had to be enabled for the tailnet first. Other services on the Pi: nginx and Pi-hole (ports 80/443), tennis-mms; no clash. GitHub access: the Pi's key (`rpi`) is an **account** SSH key on Brynkr (so it can reach every repo). Suggested to the owner: move it to a deploy key on the notes repo only. This PC's key (`notes-pc`) can SSH to the Pi. Desktop Notes (this PC) had a password set (only listens on localhost); removed at the owner's request. Not done yet: the phone (Tailscale app + Add to Home screen) and KindleHub.

**29 Nov 2026: installer and packaging bugs found on the Pi (fixed).** (1) `install.sh` arrived with Windows line endings: the Windows checkout has core.autocrlf=true and the repo had no .gitattributes. Added `.gitattributes` (`*.sh eol=lf`, `*.cmd`/`*.bat eol=crlf`), and the packager normalises them anyway. (2) It arrived without the run flag: Windows' tar can't record Unix modes. `scripts/archive.mjs` now writes both the .tar.gz (ustar) and the .zip (deflate, Unix modes in the central directory) with Node only, so the shell scripts are 755 in both. That also fixes (3): run from Git Bash, `tar -a -cf x.zip` hit GNU tar, which wrote an uncompressed tar named .zip. README-INSTALL now says `bash install.sh` (works even without the flag) and "not as root or with sudo". (4) `install.sh --tailscale` hid `tailscale serve`'s output, so its "Serve is not enabled, visit …" link was invisible and the installer seemed to hang; now its output shows, with a line saying what to do. Checked: unit tests that read both archives back (`tests/shared/archive.test.ts`), and the real package unpacked on the Pi with its own tar and unzip (`-rwxr-xr-x`, LF, `bash -n` ok). The published v0.4.1 .tar.gz still has (1) and (2); its .zip is fine. The next release fixes it.

**28 Nov 2026: Home and Work modes (built).**

- `shared/modes.ts`: a note's mode is its first path segment (`Home/`, `Work/`, matched case-insensitively); anything else counts as Home. Mode choice is per device (`notes-app:mode:v1`), like the layout. Switch: the Home | Work control under "Notes" in the sidebar, or Alt+M.
- Scoped to the mode: sidebar list, search (`?mode=`), quick switcher, daily note (each mode has its own), new notes (`POST /api/notes {mode}`, default Home), Trash dialog (Empty Trash only empties this mode's). Not scoped: open panes stay open when switching; wiki links resolve in the current mode first, then the other; the conflict banner lists both modes.
- **Moving existing notes:** at startup `NotesRuntime` moves notes outside both folders into `Home/` (`NoteStore.moveIntoModes`, under the worktree lock), and the next sync commits it (git sees renames; `--follow` history works). Only when there's something to move, it syncs first (max 15 s) so other machines' edits at the old paths are moved too.
- Merges run with `-X no-renames`, so a machine that moved before pulling another machine's edit to `a.md` gets `a.md` back at the root beside a stale `Home/a.md`. On the next move: same bytes → the root file is removed; `Home/` copy is an earlier version of the root file in git history (`isEarlierVersion`) → the newer text replaces it; otherwise both were edited → the root file becomes a conflict copy in `Home/` (shows in the banner). Until the next start such a note shows in Home at its root path. Tests: `tests/sync/modes.test.ts`.
- Reads and saves at a note's old root path go to `Home/<path>` when the root file is gone (`NoteStore.followMove`; the response's `path` says so), so a tab left open across the update, the unsaved-text stash and offline clients never recreate a moved note at the root. The UI also repoints restored panes on boot.

**28 Nov 2026: IDE mode (built).**

- Toggle: the `</>` button in the top bar, left of Appearance; per device (`notes-app:ide:v1`). Notes mode is unchanged and stays the default.
- **Which files:** `shared/files.ts` is the one list, by extension (`CODE_LANGUAGES`: Python, C/C++, JS/TS, JSON, Rust, Java, Go, SQL, YAML, HTML, CSS, shell, PowerShell, TOML, Lua, plus plain-text types like `.txt`, `.csv`, `.ini`). No extensionless files (Makefile etc.): conflict copies need an extension. Code files over 2 MB, hidden folders and `node_modules`/`__pycache__`/`venv`/`target` are never listed, opened or written. Everything else (images, Office files, PDFs) stays refused, and first-run setup still refuses folders holding those.
- **Server:** `NoteStore` tracks notes and code files together (watcher events, baseHash conflict copies and Trash all work the same; a code conflict copy keeps its extension, e.g. `main (conflict … A).py`). `list()`, search and backlinks stay notes-only; `files()` is everything. Code files are not moved into `Home/` (moving a project could break it); at the root they show under Home. New endpoints: `/api/files` (GET, POST), `/api/git/changes`, `/api/git/commits`, `/api/git/file` (docs/API.md). Git is read through `Git.run` in `NotesRuntime` as before.
- **UI:** the sidebar swaps search + note list for an Explorer with Files (tree of the current mode's folder) and Changes (files not committed yet, then recent commits; each file opens a line diff, `web/ui/diffview.ts`). `+` asks for a file path inside the mode folder. Ctrl+P searches files as well as notes. Code panes: language-specific highlighting (`web/editor/languages.ts`, CodeMirror language packages, colours from theme variables), monospace, full width, no wrapping, line numbers always, spell check off, language name in the pane header. Code fences in notes (```` ```python ````) are highlighted in both modes.
- **Changes vs sync:** with sync on, saves are committed within seconds, so "Not synced yet" is usually empty for long and "Recent commits" is the useful part. With sync off there are no commits (same as History).
- Bundle: the language parsers take `dist/web/app.js` from about 650 KB to 1.0 MB (served gzipped). Server still has no runtime dependencies; the language packages are dev dependencies bundled into the web UI.
- Not built (the owner chose the light version): linters, running code, (a terminal came later, 2 Dec 2026), renaming/moving files from the tree, folder creation other than by typing a path.
- "Never put source code in `Brynkr/notes`" means this app's source. The owner's own code in IDE mode is fine.

**Repos:** the owner's notes live in `Brynkr/notes` (private, empty at the start; never put source code there). This source lives in `Brynkr/notes-src`.

**Verified in CI (27–28 Nov 2026, before CI was removed):** unit tests on Linux/Windows/macOS × Node 22/24, browser tests, and install → launch → uninstall on Windows (PowerShell installer, shortcuts, Apps & features entry), macOS (LaunchAgent, app bundle) and Linux. The first run found a Windows-only bug (corrupt index file locked while deleting) and an over-long default machine name; both are fixed.

**Still not verified:** the private Node download (nodejs.org unreachable from the dev sandbox; the Pi already had Node 22) and Git Credential Manager sign-in. (A real Raspberry Pi 2 and `tailscale serve` were verified on 29 Nov 2026.)

**Next steps (suggested order)**

1. Build locally (`npm run package`; on the Windows PC `npm run exe && npm run test:exe`); install on the Windows PC and the Pi.
2. KindleHub client (Lua, `docs/API.md`), once the KindleHub repo and device details are available.
3. Tags UI, Markdown preview, draggable dividers. Optional: auto-empty Trash after N days.
4. Optional: rewrite `[[links]]` when a title changes (open question 11).

**29 Nov 2026: appearance, git refusals, one-step update.** Requested by the owner.

- *"Linting colours"* (the app has no linter; asked, the owner meant highlighting colours for **code and Markdown**): Appearance → **Syntax colours**, separate from the theme: Match theme (default, unchanged look), Vivid, Ocean, Sunset, Forest, Berry, Greyscale. `syntaxColors()` in `themes.ts` fits each to the current theme (text 4.5:1, comments and markup 3:1; tested on all 32). Applied as `--syn-*` variables; unset for Match theme, so the highlight styles fall back to theme colours.
- *"If git refuses to create a new note"* (sentence was cut off; asked, the owner chose **keep the note and explain why**). Creating a note never depended on git. Added: commit failures report "git refused to commit: …" and show as an error (even if a hook's words look like a network failure); `shared/gitproblems.ts` turns known refusals into a plain explanation and fix (status bar); a toast names a new note that git refused to sync; notes hidden by an ignore rule are listed in `status.skipped` with `reason: "ignored"`. Notes never deletes lock files or repairs the repo (the owner didn't choose auto-repair). Tests: `tests/sync/refused.test.ts`, `tests/ui/smoke.mjs`. Bug fixed on the way: a long status message widened the whole window.
- *Hover highlight*: Appearance → Layout, Off (default) / Mild / Normal / Strong. It controls how the title-bar buttons of an **unselected** pane react to the pointer; Normal is the old behaviour.
- *One-step install and launch*: `update.cmd` / `update.sh` / `npm run update` (`scripts/update.mjs`): `git pull --ff-only` (skipped, with a message, if tracked files are edited, offline or diverged), `npm ci` only when the lock file changed, build, run the OS installer (which stops the old copy, installs, launches). Keeps Windows `-NoStartup` and Linux `--server` choices. Installing from the source folder puts **Update Notes** on the desktop. `install.sh` can now install from a source checkout.
- Test fix: the features test now waits for "Sync now" to be enabled before clicking it (it failed twice when the click landed during a sync).
- Checked: updater pull + build from `update.cmd` and `update.sh` in a throwaway clone (`--no-install`); `install.sh`/`uninstall.sh` from source in a temporary home under Git Bash with a stub Node. **Not yet run for real:** the Windows installer's desktop shortcut, a Linux/macOS desktop double-click, and a build on the Pi (armv7 `npm ci`).

**29 Nov 2026: "Notes is still running and did not stop" (fixed).** The owner's first `update.cmd` run failed: the running server had no `control-4747.token`. Cause: `stop()` closed the port first, synced for up to 10 s, then deleted the token file, so a copy started in that gap (the log shows one at 9:36) had its token deleted by the old one. Now the port is held until the final sync ends (503 with `X-Notes-Stopping`), the token is removed before the port is released, and `launch` waits for a stopping copy. Both installers also wait for the old process (not just the port), since older versions still have the race, and on Windows name the process to end if it won't stop. A copy already stuck has to be ended by hand once.

**29 Nov 2026: Linux gets its own window.** The owner, testing on an Ubuntu laptop, wants Notes to be a standalone app, not opened through Firefox or another browser.

- `desktop/notes-window.py`: a GTK 3 + WebKitGTK window (system Python, `gir1.2-webkit2-4.1`, falling back to 4.0) showing the local server. The server and web UI are unchanged. This is the "native wrapper" 4.1 allowed for, but **not Tauri or Electron** (a deviation from 4.1's wording): no npm dependency, no compile step, nothing large to download.
- One window per port (a second launch raises it); dock name and icon match `notes-app.desktop`; links to other sites (Jama) go to the default browser; closing runs the page's `beforeunload` save first; window size is remembered; localStorage lives in `~/.local/share/notes-app/webview`.
- `server/appwindow.ts` chooses it on Linux; if the libraries or a desktop session are missing it falls back to the old browser behaviour and says why. `install.sh` offers to `apt-get install` the packages (desktop mode only) and closes an open window before replacing the app. Windows and macOS are unchanged; the Linux single executable (`npm run exe`) still uses a browser.

**29 Nov 2026: own windows on Windows and macOS.** The owner wants each to be a desktop app of its own that can be pinned to the taskbar / Dock, as on Linux. Same shape everywhere: a thin system-web-view window over the unchanged local server (again not Tauri or Electron).

- **Windows:** `desktop/windows/NotesWindow.cs` (WinForms + WebView2) becomes `dist/window/Notes.exe`. Started with no arguments (a pinned icon) it runs `launch --no-window` as `window.cfg` says, reads the printed address and shows it. One window per exe path. Closing navigates away first so unsaved text is saved. Built by `scripts/build-window.mjs` with the C# 5 compiler in Windows (keep the source to C# 5) and the pinned, checksummed `Microsoft.Web.WebView2` NuGet package: a build-time download of Microsoft's SDK DLLs (BSD-style licence), because there is no way to host WebView2 without them. The server still has no npm dependencies. x64 only.
- The installer points the Start menu at that exe and writes `window.cfg`; the portable exe carries the window as assets and unpacks it to `<data>/window`.
- **macOS:** `desktop/macos/NotesWindow.swift` (AppKit + WKWebView), compiled by `install.sh` into `~/Applications/Notes.app` (no longer `LSUIElement`, so it has a Dock icon). If it can't be compiled, the old browser launcher is written. WebKit doesn't fire `beforeunload` on quit, so the app dispatches it itself. The portable macOS binary uses the installed app if there is one, else a browser.
- **Verified:** `test:window` and `test:exe` on the owner's Windows PC. **Not verified:** the real Windows installer run and taskbar pinning; anything on macOS (the Swift file has never been compiled).

**2 Dec 2026: next round of requests (owner's wish list; decisions asked and answered).**

- *Pinned notes and drag-to-reorder in the sidebar*: **synced through the repo.** A hidden file per mode (`<Mode>/.notes-order.json`: `{ "pinned": [...], "order": [...] }`, paths relative to the mode) written through `NoteStore`, committed like a note. When both sides change it, the merge resolves it automatically (union of pins, local order first then any new remote entries) instead of a conflict copy. Notes not in `order` keep the current newest-first order.
- *IDE → Add folder*: **native folder dialog with an in-app fallback.** The app windows (WebView2, WebKitGTK, WKWebView) expose a "pick folder" bridge that opens the OS dialog; in a plain browser tab a Notes-drawn folder browser (server lists directories; loopback only, same guard as outside folders) is shown. Typing a path still works.
- *Configurable hotkeys*: **Sublime Text 3 defaults**, every editor and app command rebindable in Settings, per device (localStorage). App shortcuts that clash move (listed in the README).
- *IDE mode, VS Code/JetBrains inspired, minimal*: owner picked **find in files (with replace), editor tabs per pane, file tree actions (rename, move, delete, reveal, collapse all, breadcrumbs)**. Not picked then: command palette, go to symbol (the owner added both on 3 Dec 2026, "between Sublime Text and VS Code": see the log entry of that date). All of it in the on-demand IDE chunk; notes mode must not load it (`tests/ui/extras.mjs`).
- *Performance mode* (Settings): turns off the heavier extras in one switch (image previews, code-fence highlighting in notes, wiki-link/Jama decorations, selection-match highlighting, active-line highlight, minimap, shadows/animations/`color-mix` tints) and a diagnostics view (start-up timings, bundle sizes loaded, list/save/sync durations, index size).
- *Auto-closing brackets*: CodeMirror `closeBrackets`, toggle in Appearance → Editor.
- *More granular text styling*: per-heading size/weight, bold/italic/code/quote styling, letter and paragraph spacing, custom font family by name.
- *GitHub rate limits*: current load is roughly 20 fetches an hour per machine plus a push per burst of edits, far below anything GitHub throttles for git traffic. Hardening: recognise "rate limit"/429/"Too Many Requests" responses as their own state, and back off exponentially (30 s → 10 min) on repeated offline/rate-limited failures instead of retrying every 30 s for ever.

**2 Dec 2026: built so far in this round.**

- *Sync backoff:* offline retries double from 30 s to every 10 min (`SyncScheduler.retryDelay`); `classifyGitError` has a `rate-limited` kind (429, "rate limit", "too many requests"), shown as offline with a plain message, and it pauses automatic syncs (save, timer, focus) for at least 5 min, including one already queued when the 429 came back. "Sync now" still goes through. Tests 8c, 8d, 8e (a local HTTP server answering 429).
- *Keys:* `web/keys/keys.ts` is the one key table and dispatcher (window, capture phase; chords; per-device overrides in `notes-app:keys:v1`). Editor commands live in `web/editor/commands.ts` with Sublime defaults; CodeMirror keeps only the keys of commands the table doesn't own (`ownedRuns`), so a rebind really moves a command. App shortcuts are registered in `web/main.ts`. **Ctrl+K is now a chord prefix**; note search moved to Ctrl+Shift+F (it was already a second key for it). Settings → Keyboard shortcuts (`web/ui/keyboard.ts`, loaded on first open; Ctrl+K Ctrl+S) lists, filters, records and resets shortcuts; recording an exact key that another command had moves it here (with a message). Not rebindable: Escape (dialogs, one cursor), Alt+Enter (follow link), Tab.
- *Auto-close brackets:* Appearance → Editor, on by default (`closeBrackets` in the prefs compartment).
- Note: the `[[` link completion briefly runs after each keystroke, and Escape closes it first, so a very quick Escape right after typing doesn't yet collapse multiple cursors (as before).
- Test fix: smoke's "merge conflict" step clicked a banner chip that could redraw mid-click (failed on the old code too); it now uses `clickSafe`.
- *Pins and order:* `shared/order.ts` (line format, parse, three-way `mergeOrder`, `applyOrder`), `NoteStore.readOrder/writeOrder` (worktree lock), `GET`/`PUT /api/order`, `order-changed` event (also after a merge touching the file), and `SyncEngine.resolveConflicts` merges `.notes-order` instead of making a conflict copy (`tests/sync/order.test.ts` checks git really conflicted and the app merged it). Sidebar: pinned group, drop line while dragging, "Newest first" reset; Alt+P pins the open note. Once dragged, every unpinned note gets a place; notes not yet placed (new ones) show above the placed ones, newest first.
- *Performance mode* (Settings → Performance, per device, `Appearance.performance`): an editor compartment (`extrasSlot`) drops Jama links, matching-word highlights, image previews and code-fence parsing (re-parses only when the switch changes); no current-line highlight or spell check; no minimap; `html[data-perf]` stops animations/transitions/blur and forces the Shadows-off styles. *Diagnostics* (`web/ui/diagnostics.ts`, on demand): navigation timing, `notes:list-shown` mark, loaded JS/CSS, Event Timing for key presses ≥16 ms and Long Tasks (`web/perfmon.ts`, browser observers, fixed windows), and `GET /api/diagnostics` (`server/diagnostics.ts`: last 50 durations per API route and per sync run, recorded in `http.ts` and `runtime.ts`).
- *Performance pass (2 Dec):* measured with esbuild's metafile. `@codemirror/lang-markdown` created the full HTML language at import (pulling `@lezer/html`, `@lezer/css`, `@lezer/javascript`, `@lezer/lr`: about 165 KB) just for raw HTML inside notes. `scripts/build.mjs` now redirects that one import to `web/editor/htmllite.ts` (a small stream highlighter for tags, attributes, strings, comments). Start-up JavaScript in notes mode went from about 717 KB to about 555 KB; code fences and IDE mode still get the real parsers from the on-demand languages chunk. Lost: `<` tag-name completion inside notes. `tests/ui/extras.mjs` now fails if start-up JS passes 620 KB. Also: the offline cache warm-up ran 3 s after every save (info + list + the note being typed in); it now waits until 15 s after the last change.
- *Text styling* (Appearance → Text styling, per device): heading size (slider, 0 = body size … 2), heading/text/bold weight, letter spacing, inline-code size and shading, italic quotes, link underlines, and a custom installed font for notes and for code (`cleanFontName` allows letters, digits, space, `._-` only, so a name can't inject CSS). All CSS variables read by `markdownHighlight` and the editor theme (`--h-scale`, `--h-weight`, `--b-weight`, `--text-weight`, `--letter-spacing`, `--code-scale`, `--quote-style`, `--link-deco`, `--code-bg`, `--editor-font`, `--mono`), so changes apply live without rebuilding editors. Sliders preview through their variable while dragging and save on release (saving redraws the panel).
- *IDE → Add folder* opens a folder chooser instead of a path box. Notes' own windows show the OS dialog through one tiny bridge (`web/native.ts`): the page posts `pickFolder:<id>`; Linux (`notes-window.py`, a WebKit `UserContentManager` handler, `Gtk.FileChooserNative`), macOS (`WKScriptMessageHandler`, `NSOpenPanel` sheet) answer with `window.__notesNative.reply(id, path)`, Windows (`WebMessageReceived`, WinForms `FolderBrowserDialog`, chosen because it compiles with C# 5 without COM interop; the newer Explorer-style chooser would need `IFileOpenDialog` interop) with a `{type:"pickedFolder"}` web message. Each checks the message came from the app's own origin. A plain browser tab gets `web/ui/folderpicker.ts`, backed by `GET /api/outside/browse` (folder names only, loopback only). **Not verified:** the three native dialogs (no display automation here, and no C#/Swift compiler on this Linux box): owner to try Add folder… in the Windows window (`npm run test:window` then click it), the Linux window, and macOS.
- *IDE tree actions:* `NoteStore.move` (file or folder, under the worktree lock, never overwrites, re-scans the new paths) and `POST /api/move` (same tree only; `Home`/`Work` themselves can't move; pins/order follow moved notes). Explorer: right-click menu (`.context-menu`), F2 rename in place (the row is swapped for a plain row holding the field, since inputs inside `<button>` rows don't take typing everywhere), Delete → Trash (notes folder only), drag files/folders onto folders (`FOLDER_DRAG`, which panes ignore) or onto empty tree space (top of the mode folder), Collapse all, Show the open file. Panes show folder breadcrumbs before the file name in IDE mode (`.pane-crumbs`, CSS-hidden otherwise); a crumb reveals its folder. A rename on one machine while another edits the same file ends like a Trash move: "an edit wins over a delete" brings the edited file back at its old path beside the renamed one.
- *Find and replace in files* (IDE mode's **Search** tab; Ctrl+Shift+F there, starting with the selected text): `shared/grep.ts` (literal / case / whole word / regex with the `u` flag; empty matches skipped; lines over 4,000 characters skipped so a runaway regex can't stall the server for long), `GET /api/grep` (per scope: a mode or an outside folder; capped at 200 per file, 2,000 total, ~3 s), `POST /api/replace` (each file read fresh and saved with `NoteStore.write` and its hash, so the conflict check applies and notes-folder changes sync like edits). The panel searches the current mode plus every outside folder, shows matches by file, opens a match with it selected (`PaneGrid.selectInActive`), and Replace all asks once ("Replace 12 in 4 files?") after saving open editors. The tree's three buttons moved into a slim row inside the Files view to make room for the third tab.
- *Editor tabs per pane (IDE mode):* `PaneState.tabs` (max 20, oldest dropped) and `views` (cursor and scroll of each background tab) in `web/state/workspace.ts`; `Workspace.tabsEnabled` follows IDE mode. In IDE mode opening a file adds a tab after the current one; in notes mode it replaces the current tab, so notes mode works exactly as before (and the tab row is CSS-hidden there). `closeTab` shows a neighbour, `cycleTab` wraps, `renamed`/`noteGone` follow tabs too. Panes draw a tab row (`.pane-tabs`); tabs drag onto other panes like note rows. Shortcuts: Ctrl+PageDown/PageUp, Ctrl+F4 (rebindable). Not kept across tab switches: undo history (the editor is rebuilt per file, as before). Tests: `tests/web/workspace.test.ts`, `tests/ui/ide.mjs`.

**2 Dec 2026: state at the end of this round.** All of the owner's list is built and tested: typecheck, 166 unit tests and all six UI suites pass on Linux. Commits are on local `main`; **pushing failed from this machine (no GitHub credentials for the remote)**, so the owner needs to push. Still to try by hand on the owner's machines: the native folder dialogs (Windows window, Linux window, macOS), the Windows window build with the new C# (`npm run test:window`), and the new shortcuts in the Windows/Linux windows (the Linux window keeps Ctrl+W/Ctrl+Q for closing the window).

**2 Dec 2026: Windows window stuck on "Starting Notes…" (fixed); installed copy can no longer lag main.** The native "Starting Notes…" label sat above the WebView and was never hidden, so the app loaded behind it (`NotesWindow.cs`). The installed copy was also still the old build because merging to `main` doesn't install. Owner chose: auto-install after merge (`scripts/git-hooks/post-merge`, enabled with `git config core.hooksPath scripts/git-hooks`; main checkout only; `update.mjs` sets `NOTES_UPDATING` so its own pull doesn't re-trigger it) and removal of stray `%TEMP%
otes-exe-test-*` copies.

- *Build label* (owner asked, 2 Dec 2026): the version now moves by itself. `scripts/buildinfo.mjs` works it out from git at build time (package.json version, plus commits since the last `Release v` commit, plus the short commit, plus `edited` if tracked files are modified): `0.4.2+19 54e4443`. esbuild `define`s `__BUILD__` into server and web; `shared/version.ts` exports `BUILD` ("dev" when run from source, as in tests). Shown in Settings → About, Diagnostics, `GET /api/info` and `/api/settings` (`build`), and the Windows window title (assembly informational version). `npm run release` still sets the base version. Known: `tests/sync` 8d (HTTP 429 recovery) fails on clean main on this PC (fixed 3 Dec: a test timing bug, see below), and the UI drag-and-swap step is flaky.

**2 Dec 2026 (later): scrolling, ⚡ button, performance pass, icon options.** Requested by the owner.

- *Smooth scrolling toggle* (change): **Settings → Performance → Smooth scrolling**, on by default, per device (`Appearance.smoothScroll`). The glide is the browser's own (Chrome, Edge/WebView2, Firefox, WebKitGTK) and a page can't switch it off, so with the option off `web/ui/scrolling.ts` installs one non-passive `wheel` listener that scrolls the nearest scrollable element by the whole step at once and cancels the browser's scroll. Ctrl/Cmd+wheel (zoom, pinch), sliders/selects, and anything another handler already cancelled are left alone. With it on, no listener exists. Test: `tests/ui/extras.mjs`.
- *Performance mode in the top bar* (change): ⚡ button directly left of `</>`, same switch as Settings (`aria-pressed`). Test: `tests/ui/extras.mjs`.
- *Performance pass* (change). New `tests/ui/perf.mjs` (`npm run test:perf`, also the last step of `test:ui`): 2,000 notes plus an 8,000-line note; measures start-up, opening notes, main-thread time per typed character (small note, and the extra in the big one), slow key presses, wheel-scrolling frames, search, and server list/save, each against a budget, and writes `screenshots/perf.json`. `PROFILE=1` / `TRACE=1` / `SERVER_PROF=1` save CPU profiles and a Chrome trace. Measured on the owner's Windows PC, before → after:
  - Typing in the big note: rendering per key was ~9 ms paint + ~7 ms layout, because every keystroke re-laid-out the 2,000-row note list (21,000 layout objects) and repainted the whole window. `contain: layout paint style` on the sidebar and panes, `content-visibility: auto` on list/tree rows, and the pane header now skipping DOM writes when nothing changed: paint ~1.4 ms, layout ~2 ms. Main thread per character 29 → ~18 ms, of which ~12.5 ms is the same for a tiny note (mostly headless Chrome's own per-key work); the long note adds ~5.5 ms (budget 12).
  - Code blocks: one ```` ```python ```` block downloaded all 28 parsers (530 KB). `web/editor/languages.ts` now imports each language on demand (own chunk): ~46 KB for Python.
  - **Bug fixed:** code-fence language matching split on the letter "s" (`/s+/` instead of `/\s+/`), so ```` ```js ````, `ts`, `css`, `rust`, `sql`, `shell` blocks were never highlighted in notes.
  - Search: SQLite's `snippet()` ran on up to 5,000 hits before the mode filter, and on a long note full of matches it alone took 1.4 s. Now rank and filter first, snippets only for the 50 shown, and notes over 20 KB get `quickSnippet` (JS, one pass). Search 1.8–2.6 s → ~0.18 s in the UI.
  - Start-up indexing: every note was its own fsync'd commit; 2,000 notes took 12 s of CPU before the first search. Now one transaction (`SearchIndex.batch`) and `synchronous = NORMAL` (the index is disposable): 0.3 s.
  - Saving: re-indexing ran inside `PUT /api/note` (~55 ms for the big note). Now queued and done 1.5 s later, once per burst (`NotesRuntime.flushIndex`); search and backlinks flush first, so results are never stale. Save 135 → ~25 ms.
  - The unsaved-text copy in localStorage is written every 300 ms for normal notes, up to every 2 s for very long ones (Ctrl+S and closing still write at once). `notes:list-shown` is now marked after the list is drawn.
  - Keeping it fast: the budgets above, a rule in CLAUDE.md (run `test:perf` after touching start-up, typing, list, search or saving; explain any raised budget here), and Settings → Diagnostics for real-world numbers on each device.
- *Known, not mine:* sync test 8d (rate limited) fails on this Windows PC on unchanged `main` too (times out waiting for the push after the hold). Fixed 3 Dec: a test timing bug, see below.
- *New icon* (decided 2 Dec 2026): of six drafts the owner chose the notebook (option F) **without** its bookmark ribbon: cream notebook with a spine and two lines on a plum (`#6b3f6e`) rounded square. `web/static/icon.svg`, `icon-maskable.svg` (full bleed, content in the safe zone), manifest `theme_color`, and `installer/assets` (PNG + ICO, regenerated with `npm run icons`, which now calls `python` on Windows). The app's own accent colours are unchanged.
- *Asked next, decided 2 Dec 2026:*
  - **Terminal:** a panel under the panes (several tabs), which can pop out into its own window. Real terminal (colours, vim, htop) with no npm runtime dependency: Python's `pty` module on macOS/Linux, a small ConPTY helper (`notes-pty.exe`, C# 5, built beside the window exe) on Windows; Git Bash if Git for Windows is installed, else PowerShell. Desktop only: same guard as outside folders (loopback, no allowedHosts), never on the Pi. Rejected: `node-pty` (native module: breaks the no-dependencies rule, the single exe and the Pi build); pop-out-only.
  - **Music player:** plays a chosen folder (subfolders included): play/pause, previous/next, shuffle, seek, volume, media keys; **plus** browsing by artist and album from tags read by the server (ID3, MP4, FLAC/Ogg Vorbis comments; no libraries). Desktop only (same guard). Rejected for now: playing the Pi's music from the phone. **Refined by the owner (2 Dec):** a toggleable add-on like IDE/performance mode (off = nothing loaded or shown); a button at the bottom left of the status bar opens a player view where you choose what to play, simple like Resonance/MusicBee (VLC also cited); Appearance settings for where the now-playing control bar sits, and for sorting/listing.
  - **Jama hover previews:** Jama's REST API with an **API client ID and secret** (OAuth client credentials, works with SSO). The ID is in the config file; the secret only in the OS credential store (Windows Credential Manager, macOS Keychain, Linux Secret Service via `secret-tool`). Lookups: `GET /rest/v1/abstractitems?documentKey=` for keys; Jama has no global-ID filter, so `GID-…` uses `contains=` and then matches `globalId` exactly.


**2 Dec 2026: terminal panel** (as decided above).

- *Server:* `server/terminal.ts` (sessions, shells, launching) and `server/ws.ts` (a minimal RFC 6455 server: Node has a WebSocket client but no server, and the server takes no npm dependencies). Wire format and routes in `docs/API.md`. `AppContext.terminals()` returns null when `exposed()`, so the routes and the upgrade answer `403` on the Pi or with Tailscale names; `AppInfo.terminal` tells the UI. The WebSocket needs a one-time ticket from a POST with `X-Notes-App` (browsers can't set headers on a WebSocket, so this is the CSRF guard), plus the usual Host and password checks.
- *A real terminal without node-pty:* macOS/Linux run `python3 -c <PY_HELPER>` (the `pty` module; framed stdin so resizes get through); without Python, `script` (no resizing), then plain pipes (says so at the top). Windows runs `notes-pty.exe` (`desktop/windows/NotesPty.cs`, C# 5, ConPTY, compiled by `scripts/build-window.mjs` next to Notes.exe, in `WINDOW_FILES` so the portable exe unpacks it). Same framing: one kind byte (`d` input, `r` "cols,rows"), 4-byte big-endian length, payload. Closing its stdin ends the shell, so a server that dies leaves no shells behind (checked). Without the helper (a build on another OS), plain pipes with a note. Needs Windows 10 1809+.
- *Shells:* Windows: Git Bash (found from git on PATH, Program Files, or LocalAppData; `--login -i`), PowerShell 7, Windows PowerShell, Command Prompt. Elsewhere: `$SHELL -l`, then zsh/bash/fish/sh. `TERM=xterm-256color`.
- *UI:* `web/ui/terminal.ts`, its own chunk with xterm.js 6 (`@xterm/xterm`, `@xterm/addon-fit`, MIT, dev dependencies bundled into the chunk; `xterm.css` copied to dist/web and loaded first, since xterm measures cells when it opens). Notes mode never downloads it (checked in extras). Panel row between the panes and the status bar, height dragged and remembered, open state remembered (reopened after start-up, not during). Tabs, shell picker, pop-out, close, hide. Colours from the theme variables (ANSI colours mapped to theme roles, dark/light aware). Keys: inside the terminal only `inTerminal` app commands run (Ctrl+`, Settings); everything else (Ctrl+K, Alt+D…) goes to the shell. Ctrl+C copies with a selection, Ctrl+V pastes.
- *Pop-out:* `terminal.html` + `web/terminal-window.ts` attach to the same session (the panel shows "open in its own window"); when the window closes the panel re-attaches. Native windows now open Notes' own pages as windows instead of sending them to the browser: WebView2 (`NotesWindow.cs`, default popup), WebKitGTK (`notes-window.py`, related view in a Gtk.Window) and WKWebView (`NotesWindow.swift`, popups kept until closed). **The Linux and macOS window changes are untested here** (no machine): owner to try pop-out there.
- *Tests:* `tests/server/terminal.test.ts` (framing, quoting, shell detection, cwd, WebSocket server, a real session through notes-pty or python with take-over and single-use tickets), `tests/server/http.test.ts` (403 when exposed, CSRF, ticket, Host), `tests/ui/extras.mjs` (panel position, commands run in the note's folder, theme background, pop-out and back, Ctrl+`, Ctrl+K goes to the shell, closing ends the session).

**2 Dec 2026: music player add-on** (as decided above, with the owner's refinement).

- *Server:* `server/musictags.ts` reads tags by hand (no npm dependency): ID3v2.2–2.4 (Latin-1/UTF-16/UTF-8, genre codes, APIC; unsynchronised tags are not decoded, rare in practice) and ID3v1; MP3 length from Xing/Info or VBRI frame counts, else the bit rate; FLAC STREAMINFO + Vorbis comments + PICTURE; Ogg Vorbis/Opus (comments may span pages; length from the last granule, Opus minus pre-skip; base64 `METADATA_BLOCK_PICTURE`); MP4 `mvhd` and `ilst` (moov before or after mdat); WAV RIFF INFO. Every reader stops at the end of the data instead of throwing (truncated files give what they have). `server/music.ts` (`MusicLibrary`) walks the folder (hidden folders skipped, 100k files max), caches tags by size+mtime in `dataDir/music-library.json`, fills gaps from `Artist/Album/NN - Title`, finds covers (embedded, else cover/folder/front .jpg/.png/.webp beside the file), and broadcasts `music-changed` while scanning. `musicFolder` is a config setting (validated as an existing absolute folder). Routes in `docs/API.md`; the file route supports Range for seeking. `AppContext.music()` is null when `exposed()` (403), `AppInfo.music` tells the UI.
- *UI:* `web/ui/music.ts`, its own chunk, loaded only when the add-on is switched on in Appearance (checked in extras: no music chunk while it's off). `Player` wraps one `<audio>` element: queue, shuffle (keeps the unshuffled order to go back to), repeat off/all/one, volume and mute, previous goes to the start first, skips unplayable files (stops after 3 in a row), Media Session (media keys, OS controls), queue/position/volume kept in localStorage `notes-app:music:v1` (also on `pagehide`). `NowPlaying` has three layouts for Appearance → Playing bar: sidebar (above the shortcut line), status bar (compact, beside the music button) and a full-width row above the status bar (`.main` has six rows now; every `.main` child is pinned to column 1, otherwise the library overlay pushes the others into an implicit column). `LibraryView` covers the panes (rows 2–3, under the top bar): Albums (covers or list), Artists, Songs, Folders, Queue; search; sort by artist/album/title/year ("The" ignored); album/artist/folder detail with Play, Shuffle, Add to queue; double-click/Enter plays a list from that song, row buttons play next or add to the queue; Esc goes back, then closes. Choosing the folder uses the native picker in the app window, else the FolderPicker with its own labels. Commands `app.music`, `app.musicPlay`, `app.musicNext` (no default keys). Prefs: `music`, `musicBar`, `musicView`, `musicSort`, `musicLayout` (per device).
- *Tests:* `tests/server/music.test.ts` (each format from byte-built fixtures in `tests/musicfiles.ts`, truncated files, names as fallback, scan/cache/covers/rescan, missing folder), `tests/server/http.test.ts` (403 when exposed, Range 206/416, HEAD, covers, settings), `tests/ui/extras.mjs` (off by default and not loaded, button at the bottom left, library covers the panes, album order, plays and moves on, songs sorted by title, search, sort kept, Esc, full-width bar, queue kept across reload, switching off removes it). Start-up JS went from 569 to 572 KB (the glue in main.ts).
- *Not done:* playlists you save, editing tags, gapless playback, a separate player window.

**2 Dec 2026: Jama hover previews** (as decided above).

- *Secrets:* `server/secrets.ts`, no npm dependency, the secret always on stdin/stdout, never in a command line: Windows Credential Manager through PowerShell + `Add-Type` (CredRead/CredWrite/CredDelete, generic credential `notes-app:jama-client-secret`, UTF-16 blob; about 0.7 s a call, so the server reads it once and caches it), macOS Keychain through `security -i` (commands on stdin; **untested here**), Linux Secret Service through `secret-tool` (`available()` false if it isn't installed: Settings says so; the Pi usually has no keyring, so previews are off there unless one is set up). `NOTES_APP_SECRETS=memory` keeps secrets in memory: tests only.
- *Server:* `server/jama.ts` (`JamaClient`): token from `/rest/oauth/token` (Basic client:secret, cached until 30 s before expiry, one retry on a 401), lookups as in docs/API.md with `include=data.itemType&include=data.project` so type and project names come in the same answer; description HTML to a short plain-text snippet; 5-minute cache (500 entries) and one request per ID at a time. Messages say what to fix (wrong secret, address, permissions, unreachable, 10 s timeout). Settings: `jamaClientId` in the config file; `jamaClientSecret` write-only, saved to the store before the config file; `jamaSecretSet`/`jamaSecretStore` back. `AppInfo.jamaPreview` (optimistic while the secret is still being read at start-up). The secret is tied to the address it was saved for (`jamaSecretUrl` in the config): change the address and it is not used (nor reported as set) until entered again, so editing settings can't send it elsewhere; `POST /api/jama/test` likewise refuses another address unless the secret is typed again. Routes are allowed on any machine (they need a usable store anyway).
- *UI:* `web/editor/jama.ts` adds a CodeMirror `hoverTooltip` (350 ms) to the existing Jama links extension, so performance mode drops it with them; the card loads through `GET /api/jama/item` (cached per page for 5 minutes, failures retried next hover); the marks lose their "Ctrl+click" title while previews are on. Ctrl+click and Alt+Enter still open Jama's search. Settings → Links: client ID, secret (password field, placeholder says where it's saved), Test (uses the unsaved values), Remove secret, and the per-device "Show a preview when hovering" switch (appearance pref `jamaPreview`, default on). Start-up JS 572 → 583 KB (budget 620): the settings section and the preview code are in the start-up bundles, as Jama links and Settings already were. Typing in the 8,000-line note measured 6–9 ms extra per character across runs (3.9 before; budget 12): the hover only runs on mouse moves, so this looks like run-to-run noise, but worth watching.
- *Tests:* `tests/server/jama.test.ts` against `tests/fakejama.mjs` (a fake Jama REST API: token, lookups, linked names; plain JS so the UI tests use it too): document key, exact Global ID match, cache, unknown ID, expired token, wrong secret, not set up, unreachable, test(), plainText; `tests/server/http.test.ts` (routes, 404/400/409, test endpoint refusing another address without the secret and without `X-Notes-App`); `tests/ui/extras.mjs` (secret not echoed nor in config.json, hover card contents and link, no title on top, Settings placeholder and Test, per-device switch off). The real Windows store was checked by hand with a throwaway key (set, read back with non-ASCII text, deleted).
- *Not checked against a real Jama:* there's no Jama here. Owner: put the client ID and secret in Settings → Links, press Test, then hover an ID. If Global IDs don't resolve (`contains` may not search that field on some Jama versions), say so and it can fall back to a search request.

**2 Dec 2026: "Plain look", more appearance options, music player refinements.** Requested by the owner (who also set a standing rule: performance is a priority; improve it whenever possible, behind performance mode if need be; now in CLAUDE.md).
- *Look section (Appearance):* new per-device prefs `accent` (theme/ink: the text colour does the accent's job, `--on-accent` becomes `--bg`), `buttons` (filled/outline), `panels` (shaded/flat: sidebar, status bar, panel headers, backlinks, and the card layout's surround on `--bg`), `iconWeight` (stroke 1.1/default/2 on `svg[stroke="currentColor"]`), `hints` (sidebar foot line, empty-pane hint, go-to key chips); Shadows, Tinted highlights and Capital-letter labels moved here from Layout. `PLAIN_LOOK` in `web/appearance/prefs.ts` is the preset; "Default look" resets only `LOOK_KEYS`. Layout gained `scrollbars` (system/thin) and `noteDates`. All CSS is attribute-gated at the end of style.css (no cost when off).
- *Bug fixed:* the music and terminal CSS used `var(--panel2)`, which doesn't exist (`--panel-2`), so cover tiles, row hover, the progress track and terminal tab hover had no background.
- *Music:* × on the playing bar (`Player.dismiss()`: pauses and sets `hidden`, saved; playing anything shows it again); play button on each album cover (a sibling of the card button, so no nested buttons); Shuffle all; the bar's song opens its album; Space plays/pauses in the library; wheel on the volume.
- *Performance:* the playing bar only writes values that changed, and in performance mode time updates are throttled to about once a second; the library re-marks the playing row only when the track changes, not on every timeupdate. Start-up JS about the same (app.js 202 KB).
- *Tests:* appearance.mjs (Plain look, Default look, icon lines, note dates, scroll bars; screenshot 49-plain-look), extras.mjs (cover play, open album from the bar, Space, ×, Shuffle all).
- *Line width default:* now **Full** (owner's choice; was Normal, 74ch). Devices that already saved appearance settings keep their saved width (prefs are stored whole), so pick Full once there.

**3 Dec 2026: music player: several folders, volume everywhere, keys, faster.** Requested by the owner.
- *Library and notes:* picking a note anywhere (sidebar, Go to, explorer) closes the music library (`openNote` in main.ts closes it), so the note shows.
- *Volume:* mute button and slider in all three playing-bar layouts (sidebar: beside the controls; status bar: a small slider; full width: as before). The wheel over either turns it up or down 5%.
- *Keys (owner's defaults):* F8 play/pause, F9 next, F7 previous, Ctrl+F7 volume down, Ctrl+F9 volume up (5%, shown for a moment in the status bar). New `KeyCommand.beforeEditor`: these app commands come before editor commands, because F9/Ctrl+F9 are also Sort lines (Sublime). While the player is off they return false and the key still sorts lines. Not in the terminal (F-keys mean things to programs there). Rebindable in Settings → Keyboard as usual.
- *Several music folders:* `musicFolders` (list) replaces `musicFolder` in the config and settings; an old config's `musicFolder` is read into the list and dropped on the next save, and `PUT musicFolder` still works (replaces the list). The library shows the folders as chips with × (when more than one), "Change folder…" (play only the chosen one), "Add folder…" (FolderPicker titled "Add a music folder", or the native picker). Tracks carry `root` (index into `folders`); the Folders view prefixes the music folder's name when there are several. **Track ids changed** to a hash of the full path (were the path inside the one folder), so ids stay the same whichever folders are listed; a queue saved before this is lost once. The tag cache is per folder (`{ version: 2, roots }`); the old one-folder cache is still read.
- *Performance (measured with a new music section in `tests/ui/perf.mjs`: 10,000 tagged WAVs; owner's PC, before → after):* open the library on Songs 2,431 → 55 ms, switch to Albums 436 → 54 ms, search 231 → 79 ms (60 ms of it the typing debounce, was 120), first scan 9.8 → 2.2–2.7 s, rescan with nothing changed 2.3 → 0.6–0.7 s, `GET /api/music` 8.5 → 1.3 ms. How: long lists (songs, albums, artists, folders, queue) make the first 150 rows and the rest as the end scrolls near (`LibraryView.lazy`, IntersectionObserver; scroll position kept across re-renders); grouping, sorting and search text are made once per library and kept (`made()`); `content-visibility` on song rows. Server: folders read and files statted/tagged 16 at a time; JSON made once per library `version` with an ETag (304 when unchanged); `music-changed` carries the version and the page skips fetches it doesn't need (and re-fetches if a change came in mid-fetch); a rescan no longer shows a half-empty library while it runs (progress only on a first scan, about once a second). Page: the library loads when the app is idle (`requestIdleCallback`), not during start-up; the playing bar skips position updates while the window is hidden; the status-bar progress uses a transform. Budgets added: scan 8 s, rescan 2.5 s, open Songs/Albums 400 ms, search 400 ms, server list 30 ms. Start-up JS 585 KB, unchanged.
- *Tests:* `tests/server/music.test.ts` (several folders, nested folder listed once, same id across folder lists, old cache, versions, unreadable folder), `settings.test.ts` (`validateMusicFolders`), `http.test.ts` (`folders`, ETag/304), `tests/ui/extras.mjs` (Add folder through the picker, folder chips and ×, Folders view names, a sidebar note closes the library, F8/F9/F7/Ctrl+F7/Ctrl+F9 inside a note without sorting it, volume slider in the sidebar and status bar layouts; screenshots 43, 44).
- *Not ours:* `tests/sync/sync.test.ts` "8d. rate limited (HTTP 429)" fails on this PC on the unchanged code too (times out waiting for the push after the hold). Fixed 3 Dec: a test timing bug, see below.

**3 Dec 2026: sync test 8d (HTTP 429) fixed; the bug was in the test.**
- *What was wrong:* the scheduler and engine were fine. With the 429 server swapped for the real remote, A pushed and reported `synced`, `ahead 0` about 3.5 s in. But 8d runs the timer every 100 ms, and on Windows a sync takes about 700 ms (git processes are slow to start), so a timer request was always queued and the next sync began in the same tick that `synced` was emitted. `synced` never lasted, so `waitUntil` (polling every 50 ms) never saw it and timed out. On Linux/macOS a sync is quicker than the interval, so there were gaps and it passed.
- *Fix:* `waitForStatus` in `tests/sync/sync.test.ts` listens for the engine's `status` events instead of polling; 8d and 8b use it for "synced". The wait for "offline" in 8d stays polled on purpose: it needs an offline that has settled (no queued sync about to hit the server), or "no requests while held" could count a request that was queued before the 429. No product code changed. 8d passed 6 runs in a row here; full `npm test` passes.
- *Then fixed (owner said yes):* a sync already queued when a 429 came back still ran straight away (one more request to a throttling remote), because the hold only stopped new automatic requests. The hold now lives on the engine (`SyncEngine.holdUntil`, set by the scheduler); automatic requests pass `request({ auto: true })`, and when a queued sync's turn comes it is dropped (returns the current status, no "syncing") if the hold is on and nobody asked for it directly. Start-up, "Sync now", the retry after the hold, shutdown and the Home/Work move pull still always run, and a direct request joining a queued automatic one makes it run. Test 8e (checked to fail without the fix).

**3 Dec 2026: general performance pass.** Requested by the owner ("do all of them" on a list of seven). Measured on the owner's PC with `npm run test:perf` (2,000 notes), the unchanged code run with the same test for the "before" numbers.
- *Saves don't refetch the list:* `notes-changed` can carry `changed` (the edited or new notes' list entries). `PUT /api/note` sends it for a plain save (not for a conflict copy or a move into `Home/`), and the folder watcher sends it when every changed file is a note it has an entry for. The page patches its list (`patchNotes` in main.ts) and falls back to fetching it in IDE mode, before the order has loaded, or while a fetch is already coming. Every other open window (and the phone) used to fetch the whole list (about 420 KB at 2,000 notes) on each autosave anywhere.
- *Sidebar list:* rows are kept by path and reused when what they show hasn't changed (`Sidebar.rows`), and a redraw moves only rows that are out of place (`place()`): after a save, one move instead of re-inserting 2,000 rows. The active row is marked without touching the others (was a `setAttribute` on every row). `modeFolderOf` no longer splits and lower-cases each path. List shown after load 650–780 → 315–440 ms; this window's main thread after a save elsewhere 29–35 ms (plus the list fetch) → 22–25 ms; search results 158–180 → 103–126 ms (with the debounce cut from 120 to 60 ms).
- *Server start-up:* note hashes and list entries are cached in `<data dir>/index/<hash of the notes folder>.notes.json` (tagged with the build, so a new version starts afresh); a file whose mtime and size match isn't read. Files are read 16 at a time. Scanning 2,000 notes: 2.9 → 1.6 s with a cold disk and no cache, about 260 → 66–90 ms from the cache. The cache is written after a scan that read anything and on shutdown (atomically: temp file then rename).
- *Gzip for other machines:* JSON over 16 KB is gzipped (level 4, off the main loop) when the client accepts it and isn't this computer (`tailscale serve` counts as another machine: it forwards from loopback with `X-Forwarded-For`). Local windows get plain JSON: compressing would cost more than it saves.
- *Offline warm-up:* saves its progress every 50 notes (and on an error) instead of only at the end, and keeps entries already warm, so an interrupted warm-up doesn't start over.
- *Start-up JS:* Settings, History and Trash load the first time they open (like Diagnostics and Keyboard): 585 → 566 KB.
- *Budgets:* new "main thread after a save elsewhere" 40 ms; the test also checks that no list fetch happens and the saved note goes to the top. The music search now looks for a song that exists at any `PERF_TRACKS`.
- *Tests:* `tests/server/notes.test.ts` "start-up cache" (cache used, changed file re-read, deleted file gone, other folder or build ignored); `http.test.ts` (gzip only for other machines that accept it and only for big replies; a save's event carries the entry, a conflict copy's doesn't).

**3 Dec 2026: flaky IDE UI test fixed; two real races behind it.** Requested by the owner. `tests/ui/ide.mjs` failed about 2 runs in 3 on unchanged code, at its folder steps.
- *Folder picker:* the picker is reused, and its path box kept the last folder. The test's "first listing arrived" check passed at once; the path it then typed was replaced by the late start listing. A user typing while the first listing loads lost their path the same way. Now `pick()` clears the box, list and places, and a listing that arrives after the user changed the box leaves the box alone (`FolderPicker.go`).
- *Outside folders in the tree:* every list refresh in IDE mode re-reads them (`Explorer.refreshOutside`), unordered. A save in an outside folder starts one; if its reply came after "Remove from the list"'s own refresh, the removed folder was drawn back. Now only the latest refresh applies.
- *Test:* `pickerReady()` waits for the visible picker and its first listing. 6 runs in a row passed (one under extra load).

**3 Dec 2026: music keys system-wide (on by default).** Requested by the owner: a tickbox to make the music player's keys global, on by default. Appearance → Music player → "Music keys work in other programs too" (`musicGlobalKeys`, per device), shown on Windows when the helper is built.
- *How:* `desktop/windows/NotesHotkeys.cs` → `notes-hotkeys.exe`, built beside the window by `scripts/build-window.mjs` (C# 5, no window). It's a console-free helper: `RegisterHotKey` on its own thread, told the keys on stdin, reports `ok`/`taken`/`press` on stdout, and ends when stdin closes (the server stopped). `server/hotkeys.ts` (`GlobalKeys`) runs it only while some window wants keys, maps strokes to Windows key codes (`hotkeyOf`), and sends each press to one window over its own event stream (`GET /api/events?client=`, `sendTo`). Which window: one that's playing; else the one that played last (pause with F8, press again: the same window resumes, even after using another window); else the latest focused. The page (`syncGlobalKeys` in main.ts) sends its current bindings (rebinding in Settings → Keyboard applies at once; while Settings records a shortcut the keys are let go so F8 can be recorded), and re-sends on focus, play/pause and reconnect. API in `docs/API.md` ("System-wide music keys").
- *Rules:* chords can't be system-wide; letters, digits, arrows and the like need Ctrl, Alt or Win (alone they would stop typing in every program); F-keys and media keys can go alone. A key another program already has is reported once in a toast and still works inside Notes. Volume keys repeat while held; the others fire once per press. While on, other programs don't get those keys (F8 etc.); the tickbox turns that off.
- *Not done:* macOS and Linux (no helper; the tickbox doesn't show). macOS would need an accessibility permission; Linux differs between X11 and Wayland.
- *Install:* `installer/install.ps1` now waits for the server's helpers (`notes-hotkeys.exe`, `notes-pty.exe`) to end before copying, and ends any left over, since a running .exe can't be replaced.
- *Tests:* `tests/server/hotkeys.test.ts` (key names; which window gets presses, using a stand-in helper; the real helper registering a key and a second copy told it's taken, when built), `http.test.ts` (claims, presses to one window only, release on close, not available, 403 over the network), `tests/ui/extras.mjs` (keys handed over, a press from outside plays/pauses, the tickbox is on by default and turns them off and on; screenshot 45). UI tests never take the PC's real keys: `NOTES_HOTKEYS_HELPER` is `off` in perf and a stand-in (`tests/ui/fake-hotkeys.mjs`) in extras. Checked by hand once here: an OS-level Ctrl+Alt+Shift+F12 bound to volume up raised the volume of a page that wasn't in front.

**3 Dec 2026: IDE mode, faster and Sublime-tier.** Requested by the owner ("make IDE mode more useful and performative… between Sublime Text and VS Code"); the owner chose **speed first, then the Sublime tier**. That brings in the command palette and go to symbol, which were "not picked" in the first IDE round (above).
- *Find in files (server):* `GET /api/grep` reads 16 files at a time, skips a file at once when the pattern can't match it (one multiline test before the per-line search), and keeps the text of searched files in memory (48 MB, least recently used out, re-read when mtime or size changes; `NoteStore.searchText`). Results are put together in path order, so a capped search always returns the same files. On a 4,290-file folder (a copy of `node_modules`): a word that isn't there 3,010 ms and truncated after 817 files → 193 ms the first time and 30–41 ms after, all 3,383 text files searched. The search box waits 150 ms after typing (was 250).
- *Outside folders that are git repositories:* the file list comes from `git ls-files --cached --others --exclude-standard` (through `ProjectGit.files`), so `.gitignore` is respected: `dist/`, build output and the like are no longer listed, searched or watched. A file the watcher reports is checked with `git check-ignore` before it's added. Without git's answer (not a repo, git fails) the folder is walked as before. This repo as an outside folder: 196 → 144 files.
- *Lists kept:* `NoteStore.folders()` is cached while the store is watched and dropped when a scan deletes something or finds a file in a new folder, and on create folder, move and a save that makes a file. Outside folders: 4,290-file list 495 ms first, 12–14 ms after; folders 54 → 2 ms.
- *Saves don't refetch in IDE mode:* the `notes-changed` event's `changed` entries now carry `size` and include code files and outside folders' files (`@id/…`, from the watcher and from `PUT /api/note`). The page patches its file list and the explorer's outside lists (`Explorer.patchOutside`; a file in a folder the tree doesn't have reloads that one outside folder). The Changes tab asks git again only for the notes folder or the outside folder that changed (`ChangesScope`), and keeps the last answers for the others.
- *Tree:* rows are reused by key and only misplaced ones are moved (`placeChildren`, shared with the sidebar). Open folders are remembered per device (`notes-app:ide-tree:v1`, at most 1,000).
- *Undo across tab switches:* the editor is rebuilt per file, so a closed editor's state (text, selection, undo history) is kept by path (`keptStates` in cm.ts, 30 files, only when there's something to undo) and restored when the text is unchanged.
- *Quick open (Ctrl+P) in IDE mode:* matches the file name first, then the whole path (a query with "/" matches the path only: `sens/drv` finds `sensor/driver.c`), shows each file's folder after its name, and includes the outside folders' files (their lists load when quick open opens). Enter with nothing matched does nothing in IDE mode (it used to create a note named after the typed file name); Shift+Enter still makes a note. `fuzzyRankPaths` in shared/fuzzy.ts; the query is folded once per search, with an ASCII fast path.
- *Command palette (Ctrl+Shift+P, F1):* every command in the key table with its shortcut, recently used first (`notes-app:palette:v1`). Editor commands run in the editor that had the focus (or the active pane's) and are left out when there's none. Works from the terminal too. `web/ui/palette.ts`, loaded the first time.
- *Go to symbol (Ctrl+R, Ctrl+Shift+O):* the file's functions, classes, methods, types and so on, from the language's syntax tree (Lezer: JS/TS, Python, Rust, Go, Java, C/C++, CSS), line patterns for shell, PowerShell, Lua, TOML, YAML, INI, SQL, Makefile targets and Dockerfile stages, and headings in notes. Moving through the list previews the spot; Esc goes back; the cursor starts on the symbol you're in. Ctrl+R inside an editor no longer reloads the page (Sublime's key; rebindable). `web/editor/symbols.ts`.
- *Outline tab* in the explorer: the same symbols as a tree, following the active editor and its edits (300 ms after typing), with the symbol the cursor is in marked. A click jumps there.
- *Editor extras for code files* (`web/editor/codeextras.ts`, loaded with the first code file): fold gutter; completions (the language's own, plus words in this file and the other open files); change marks in the gutter (added, modified, removed lines since the last commit, against `GET /api/git/file?commit=HEAD`, a Myers diff a moment after typing stops, re-read after a sync, a project commit or pull, and when the editor gets the focus after 15 s). Performance mode leaves out the fold gutter, completions and change marks.
- *Indentation:* `GET /api/note` adds `indent` for code files when an `.editorconfig` sets it (`server/editorconfig.ts`: `indent_style`, `indent_size`, `tab_width`; globs with `*`, `**`, `?`, `[…]`, `{a,b}`, `{1..3}`; nearest file wins; stops at `root = true` or the folder's root; parsed files cached by mtime). Otherwise the editor detects it from the file (the most common step between indented lines, or tabs). The pane header shows it ("Python · 4 spaces", "C · Tabs") with where it came from as a tooltip. Other `.editorconfig` properties (final newline, trailing spaces, charset) aren't applied.
- *More files open:* `Makefile`, `Dockerfile` (`Dockerfile.*`), `CMakeLists.txt`, `LICENSE` and the like by name, `.mk`, `.cmake`, `.dockerfile`, and a few dot files: `.gitignore`, `.gitattributes`, `.gitmodules`, `.editorconfig`, `.dockerignore`, `.npmrc`, `.nvmrc`, `.prettierrc`, `.eslintrc`, `.prettierignore`, `.eslintignore` (`NAMED_FILES` in shared/files.ts). Every "hidden path" check now goes through `isHiddenPath` (resolveSafe, the walk, the watcher, project git changes, notes git changes), so other hidden files (`.env`) and hidden folders stay out. Highlighting for Dockerfile, CMake, and INI-style files (`.ini`, `.cfg`, `.conf`, `.editorconfig`, `.gitattributes`). Sync is untouched (its ignored-notes check only looks at notes).
- *Not done:* image preview in the tree (needs image files listed through the store, watcher and tree; a follow-up).
- *Budgets:* new IDE section in `tests/ui/perf.mjs` with a 3,000-file outside folder (`PERF_PROJECT`): tree shown after load 2,500 ms, open the outside folder 600, find in files 900 (first) and 600 (again; includes the 150 ms typing pause), quick open a project file 300, main thread after a project file is saved elsewhere 40 (and no list is fetched). Measured on the owner's PC: tree shown 1,078 ms, open the folder 64 ms, find in files 466 / 214 ms, quick open 58 ms, main thread after a save elsewhere 5 ms. Start-up JavaScript 566 → 576 KB (quick open by path, the editor hooks for the code extras, the file-name table); everything else here loads on demand. Seen once: `tests/ui/extras.mjs` timed out waiting for server timings in Diagnostics, passed when run again (nothing here touches it).
- *Tests:* `tests/server/folders.test.ts` (`.gitignore` respected; without git's answer; folder list cache; search text re-read; dot files and build files listed, `.env` and `.vscode/` not), `tests/server/editorconfig.test.ts`, `tests/server/http.test.ts` (grep in path order when capped), `tests/shared/fuzzy.test.ts` (paths), `tests/shared/diff.test.ts` (change marks), `tests/shared/files.test.ts`, `tests/web/symbols.test.ts` (every grammar and pattern), `tests/web/indent.test.ts`, and `tests/ui/ide.mjs` (quick open by folder, indentation, folding, completions, undo after a tab switch, go to symbol with preview and Esc, Outline, command palette, `.editorconfig`, Makefile, change marks; screenshots 32–37). Its find-in-files step now waits for the regex search before confirming Replace all (a search arriving between the two clicks resets the confirm, as it should).

**4 Dec 2026: installer fooled by an empty installed copy.** `update.sh` failed with "Notes is still running and did not stop when asked" while nothing was running. Cause: an install ran minutes before an unclean shutdown, and ext4's delayed writes left every installed file at 0 bytes; an empty `server.js` exits 0 for any command, so `server.js running` said yes. Fix in `installer/install.sh`: the "still running" check uses the new build's `server.js` (same config and port), `stop` uses the installed copy only if it isn't empty, and the installer runs `sync` after copying. (`install.ps1` left alone: NTFS doesn't zero files this way.)

**4 Dec 2026: one way in to installing and updating.** Requested by the owner: "a single entry for updating/installing… less chance of user error… update notes to the latest version and overwrite any existing, older versions". `update.sh` / `update.cmd` (`scripts/update.mjs`) is now the only way to install from a source folder, first time or any time:
- *Installers hand over.* `installer/install.sh`, `installer/install.ps1` and `Install Notes (Windows).cmd`, run from a source checkout, run the updater (pull, build, install) instead of installing whatever `dist/` holds. The updater sets `NOTES_UPDATING`, so when it calls the installer, that one installs. (`install.ps1` hands over after its Node/git checks, so a fresh PC still gets Node from winget first; it calls `node scripts/update.mjs`, not `update.cmd`, to avoid `cmd /c` quoting.)
- *Main only.* The updater refuses on another branch or in a linked worktree, naming the main folder's updater; `--this-branch` overrides. `--no-install` (build only) isn't checked.
- *No downgrades.* `scripts/build.mjs` writes `dist/build.json` (`version`, `commit`, `ahead`, `dirty`), installed with the app. Both installers refuse when the installed `build.json` is newer (version, then commits since that release), saying what's installed; `--force` / `-Force` (the updater maps `--force` on Windows). Copies with no `build.json` (anything before this) are replaced as before.
- *Stale login entry.* With a systemd user service, `install.sh` removes `~/.config/autostart/notes-app.desktop` left by an install from a session without systemd, which would start a second copy.
- Tests: `tests/shared/install.test.ts` (handover, refusal message, comparison cases, `--force`, branch and worktree guards); every case stops before installing anything. **Not run for real on Windows:** `install.ps1`'s handover and `-Force` check; the owner should run `installer\Install Notes (Windows).cmd` from the source folder once, and expect it to pull, build and install.

**4 Dec 2026: an event log, so crashes can be looked into (and a restart loop fixed).** Requested by the owner: "the notes app just crashed. Do we have logs…? If not, let's set it up". What there was: the journal (systemd service only, no stack for a page or window problem), `notes-app.log` (only for copies started by `launch`, no timestamps), nothing from the Linux window (stdio ignored; a crashed renderer was silently reloaded) or the page.
- *That "crash":* nothing crashed. The previous task's end-to-end installer run stopped the server and closed the window at 11:04:30 (by design: the installer closes the window before replacing the app). The owner reopened Notes from the menu 4 s later, mid-install; `launch` saw no server and started its own, outside systemd. The service then failed every 5 s for ever ("port in use", exit 1, `Restart=on-failure`). Also seen: the machine had run out of inotify watches (VS Code held ~63,600 of 65,536). Notes copes (it rescans every minute) but said nothing; the `NoteWatcher` test fails for the same reason.
- *Event log* (`server/log.ts`): `<data folder>/logs/notes.log`, timestamped lines tagged `[server]`, `[window]`, `[page]`; about 2 MB, then `notes.log.1`. Server: start (build, pid, Node, platform, and who started it: systemd via `INVOCATION_ID`, `launch` via `NOTES_STARTED_BY`, a terminal or another program), listening, stopping and why (signal or stop request), a refused start, crashes (`uncaughtException`/`unhandledRejection` handlers log the stack then exit 1, as Node would), and `exit <code> after <s> (memory)`. So a start with no exit means killed from outside. File watching failing is logged, with the `max_user_watches` fix for `ENOSPC`. Window (`notes-window.py`): start (WebKitGTK version), exit, SIGTERM, Python crashes (`sys.excepthook`), and `web-process-terminated` with its reason (it still reloads). Its stderr (GTK/WebKit fatal messages; the server starts it with stdio discarded) goes to `logs/window-stderr.log` (1 MB, then `.1`), with `faulthandler` tracebacks for native crashes; a `logs/window-<port>.running` marker (written by the instance that owns the window) makes the next start log `the last window (pid N) ended without saying so`, with that run's last stderr lines. Page: `web/errorlog.ts` posts uncaught errors and unhandled rejections (not network failures) to `POST /api/log`, at most 10 per page load, deduplicated; the server trims them and allows 20 a minute. Diagnostics shows the path and last 40 lines, and *Copy as text* includes them. Not covered: the Windows (WebView2) and macOS windows' own crashes; their pages' errors are logged.
- *Restart loop fixed:* a copy turned away because another Notes has the port exits with **3**, and the systemd unit has `RestartPreventExitStatus=3`. `launch` (no extra options, Linux, not the exe) starts the `notes-app` user service when that unit runs this same `server.js`, instead of a second unsupervised copy.
- Tests: `tests/server/log.test.ts`; `single-instance.test.ts` checks exit 3 and the log's story (two starts, a refusal, a clean stop) and a real crash (a preloaded module throws from a timer: logged with its stack, exit 1); `http.test.ts` for `POST /api/log` (trimming, CSRF header, rate limit) and the diagnostics field.
- *For the owner, once:* raise the inotify limit (VS Code uses nearly all of it): `echo fs.inotify.max_user_watches=524288 | sudo tee /etc/sysctl.d/60-notes-inotify.conf && sudo sysctl --system`.

**4 Dec 2026: quick open missed files that appeared while it was open (fixed); the inotify limit raised.** The owner raised `fs.inotify.max_user_watches` to 524,288 (`/etc/sysctl.d/60-notes-inotify.conf`, applied after Ubuntu's `30-localsearch.conf`, which sets 65,536). With that, `npm test` (255/255), and the smoke and features UI suites pass again; their failures had been the watcher running out of watches. The event log showed the installed server had fallen back at 11:46; restarted.
- *Quick open* (`tests/ui/ide.mjs` "quick open matches folders in the path", failing since e2d6d25 on this PC): a file created on disk and searched for at once wasn't found, because the search ran before the watcher's event arrived, and an open switcher never searched again. Real bug: Ctrl+P right after a sync or another program adds a file. `QuickSwitcher.listChanged()` searches again while it's open, keeping the selected row; `main.ts` calls it whenever the notes or files list is patched or refetched.
- *Test helper:* `tests/ui/files.mjs` read the notes folder with a recursive `readdirSync`, which entered `.trash` and threw `ENOENT` when the app moved a note out of it mid-scan (smoke, delete/Undo step, once). It now skips hidden folders without entering them, and skips a folder that vanishes while being read.
- Full `npm run test:ui` passes, all perf budgets within.

**4 Dec 2026: the icon is now a photo of a pīwakawaka (fantail).** Requested by the owner: "I want a .ico of this to be the notes icon", with a photo of a fantail on a branch. Replaces the notebook icon from 2 Dec everywhere. The photo is kept as `installer/assets/icon-source.webp` and `npm run icons` (`scripts/icons.mjs`, Pillow only now, no Chrome) renders everything from it: the same rounded-square shape as before (56/64 square, corner radius 14/64, transparent margin), a crop with some of the fanned tail for large sizes and a tighter face crop at 32 px and below. Outputs: `installer/assets/icon.ico` (16–256), `icon-256.png`, `icon-512.png`; `web/static/icon-32.png` (favicon), `icon-192.webp`, `icon-512.webp`, `icon-maskable.webp` (manifest; also the setup screen and `apple-touch-icon`). The web ones are WebP because a photo as PNG is 350–400 KB at 512 px; the service worker pre-caches only `icon-32.png` and `icon-192.webp` (about 10 KB together). `icon.svg` and `icon-maskable.svg` are gone; the server now serves `.webp` as `image/webp`. The manifest `theme_color` stays plum. UI suite passes; the perf budgets that were over in that run (typing, music scan, IDE folder open and search) are on code this doesn't touch, with the machine busy (music first scan 24 s).

**4 Dec 2026: a moved music folder blocked adding another (fixed).** Reported by the owner with a screenshot: "I'm getting some error after I moved a music folder and am now trying to add music to library", toast `Music folder: C:\Users\Bryn\Desktop\Tyler The Creator - DON'T TAP THE GLASS (2025) [24Bit-44.1kHz] FLAC [PMEDIA] ⭐ isn't a folder on this computer.` Not an encoding problem: the folder had really moved, into `Desktop\Tyler the Creator\` (the ⭐️ and brackets are intact on disk and in the path; the toast just doesn't draw the U+FE0F after the star). Cause: Add folder… sends the whole list again, and `validateMusicFolders` required every folder in it to exist, so one moved folder made every add fail (only removing it worked, which is what the owner then did).
- `validateMusicFolders(raw, saved)`: a folder new to the list must exist; one already saved (`cfg.musicFolders`) may be missing and keeps its place.
- `MusicLibrary` lists missing folders in `missing` (new in `GET /api/music`) instead of an `error` ("can't be read"), and keeps their cached tags, so a drive plugged back in doesn't re-read every file. `error` is now only set by the page when the fetch fails.
- Music view: a missing folder's chip is dashed, struck through and says *missing*, with **Find…** (pick where it went; it replaces the old path in place, or is just dropped if the new place is already listed) and × (take it out). A single folder that's missing shows as a chip too; with every folder missing the library says so instead of "No music found".
- Tests: `tests/server/settings.test.ts` (missing saved folder kept, new missing one refused, emoji and brackets in the name, Windows case), `tests/server/music.test.ts` (a folder with an emoji and brackets moved away: missing, the others play, cache kept, back after pointing at the new place), `tests/ui/extras.mjs` (missing chip with no error, Add folder next to it, Find…; screenshot `44-music-missing-folder`). `docs/API.md` updated.

**4 Dec 2026: music volume in 2.5% steps, Ctrl+M for the library, several music folders at once, smooth scrolling in Appearance.** Requested by the owner: "double the granularity for music volume adjustment (e.g. when I use a hotkey)"; "add hotkey ctrl+m to open music player if it isn't open, and for all cases go to the menu"; "add multiple folders at once when adding music to the library"; "smooth scrolling should also be moved to appearance settings".
- *Volume:* Ctrl+F7/Ctrl+F9 (and system-wide), and the mouse wheel over the volume, now step 2.5% (was 5%). `Player.nudgeVolume` rounds to half a percent; the slider has `step="0.5"`; the hint reads e.g. "Volume 77.5%".
- *Ctrl+M* (`app.musicOpen`, "Music: open the library", before the editor): opens the library whatever is showing (it stays open if it already is), switching the add-on on first if it's off. Not in the terminal (Ctrl+M is Enter there). Ctrl+M was the editor's *Go to matching bracket*, which moves to **Ctrl+Shift+\** (VS Code's key; CodeMirror's default too); its old macOS key Ctrl+M is dropped.
- *Several folders at once:* Music → Add folder… asks the window for `pickFolders:<id>` (web/native.ts), answered with a list of paths in the same reply as `pickFolder`. Windows: `FolderDialog.PickMany` in NotesWindow.cs, the Explorer-style IFileOpenDialog (COM, `FOS_PICKFOLDERS | FOS_ALLOWMULTISELECT`), Ctrl+click for several; FolderBrowserDialog (IDE → Add folder) can only pick one and is unchanged. Linux: `Gtk.FileChooserNative` with `set_select_multiple`. macOS: `NSOpenPanel.allowsMultipleSelection`. In a browser, the FolderPicker with `many` has tick boxes beside the folders (kept while moving around; the button says "Add 2 folders"); with none ticked it adds the folder shown, as before. Folders already in the library are skipped. **Not run by hand:** the Windows dialog (compiles; the owner should try Add folder… in the app window), Linux and macOS windows (macOS not compiled here).
- *Smooth scrolling:* moved from Settings → Performance to **Appearance → Layout** (same `smoothScroll` pref, still per device).
- Tests: `tests/ui/extras.mjs` (Ctrl+F7 by 2.5, smooth scrolling from Appearance, ticking two folders in the picker adds both).

**4 Dec 2026: the icon is now a kererū, with the fantail as a choice in Appearance.** Requested by the owner: "change icon to" (a photo of a kererū), then "have icon selectable in the appearance settings. both ones so far".
- *Photos:* `installer/assets/icon-kereru.png` (322×239, a screenshot, so 256 and 512 px are upscaled about 2× and a little soft; a bigger photo would sharpen them) and `icon-fantail.webp` (was `icon-source.webp`). `scripts/icons.mjs` has a `BIRDS` table (photo, wide crop, face crop for ≤32 px) and renders, per bird, `web/static/icons/<bird>-32.png`, `-192.webp`, `-256.png` and `<bird>.ico`; the default (kererū) also gets the old names (`installer/assets/icon.ico`, `icon-256/512.png`, `web/static/icon-32.png`, `icon-192/512.webp`, `icon-maskable.webp`), so installers, the exe, the manifest and the setup screen use it. The fantail's files come out byte-identical to the 4 Dec fantail icon.
- *Choice:* `Appearance.appIcon` (`APP_ICONS` in `web/appearance/prefs.ts`, the first is the default), per device, in a new **Appearance → App icon** section with a picture of each. `main.ts` points `<link rel="icon">` at `/icons/<bird>-32.png` and tells the app window `setIcon:<bird>` (web/native.ts; sent at start only when it isn't the default, since the windows start with the default). The server serves `.ico` as `image/x-icon`.
- *Windows:* `NotesWindow.cs` downloads `/icons/<bird>.ico` from its server and sets `Form.Icon` (title bar, Alt+Tab, taskbar button). A shortcut pinned to the taskbar or Start keeps the icon it was installed with (the exe's); the owner would re-pin to change that. *Linux:* `notes-window.py` sets the GTK window icon from `/icons/<bird>-256.png` (GNOME on Wayland shows the `.desktop` file's icon in the dock instead). *macOS:* `NSApp.applicationIconImage` (the Dock icon while running). Linux and macOS not run here.
- Tests: `tests/ui/appearance.mjs` (default, choosing the fantail changes the tab icon, remembered after a reload, `.ico` served; screenshot `29-appearance-app-icon`), `tests/ui/window.mjs` (in the real Windows window: choosing the fantail changes the window's icon, WM_GETICON compared before and after, and it's back after a restart).

**5 Dec 2026: the taskbar kept the old icon after reinstalling (Windows).** Reported by the owner: the new kererū in the window's title bar, the old icon on the taskbar, after a restart and a reinstall. Windows caches icons by path, and the shortcuts the taskbar takes its icon from all pointed at `icon.ico` whatever picture it held. The installer now also copies it to `icon-<first 8 of its SHA-256>.ico` and points the Start menu, startup and Update Notes shortcuts, any pinned taskbar shortcut of ours, and the Settings > Apps entry at that. A pinned button therefore follows the default icon on install; the **Appearance → App icon** choice still doesn't change a pinned button.

**5 Dec 2026: a violet kererū drawing is the default icon; indigo and green drawings added as choices.** Requested by the owner: three pictures, "this is to be the new default icon" and "these are two additional options to choose from".
- *Icons:* `APP_ICONS` is now violet (default), indigo, green, photo (the 4 Dec kererū photo), fantail. Pictures: `installer/assets/icon-violet.webp`, `icon-indigo.webp`, `icon-green.webp` (about 1050 px, white background kept).
- *Saved choices:* the photo's id changed from `kereru` to `photo` on purpose. Appearance saves every setting at once, so a stored `kereru` usually only meant "the default"; it is now unknown and falls back to violet. A stored `fantail` is kept.

**5 Dec 2026: a podcast player add-on.** Requested by the owner: "a toggleable podcast player, toggleable underneath the music player enable toggle … podcast sources are from online by default, and the user can subscribe to podcasts by browsing the online options. Local downloading, and syncing with google accounts is a bonus … something that can replace Podbean for when I'm using the desktop". Built the same way as music: off by default, **Appearance → Music and podcasts → Podcast player (add-on)** right under the music switch, desktop only (403 when other machines can reach the server), its own chunk loaded only when it's on.
- *Server:* `server/feeds.ts` reads feeds by hand (no npm dependency): a forgiving XML parser (CDATA, comments, DOCTYPE, mismatched tags), RSS 2.0 with the iTunes tags, RDF and Atom, durations in every shape seen, the charset from the BOM / XML declaration / HTTP header, OPML in and out. `server/podcasts.ts` (`Podcasts`, in `server/main.ts` beside music, not in `NotesRuntime` since it doesn't belong to a notes folder): follow/unfollow, feeds read again hourly (4 at a time, `ETag`/`If-Modified-Since`), progress, played, the playlist, downloads (2 at a time, streamed to `.part` then renamed, `podcast-download` events), Apple's directory (search, lookup, top charts by genre and country; no key; charts kept 6 hours), pictures through `GET /api/podcasts/art` (only addresses the server handed out, images only, 8 MB cap, cached on disk). Everything in `dataDir/podcasts/` (`state.json`, `feeds/`, `downloads/`, `art/`), written atomically. Episode ids hash the feed address and the guid. "Download new episodes" per podcast fetches at most 3 per refresh, only ones published since following. Routes and events in `docs/API.md` ("Podcasts"). `NOTES_PODCAST_DIRECTORY` points the directory elsewhere (tests).
- *UI:* `web/ui/podcasts.ts`, modelled on Podbean's tabs: **Updates** (new episodes from followed podcasts, "Carry on listening" first, Unplayed/All), **Following** (covers, a badge for episodes from the last week), **Discover** (charts per country and genre, search from the header box; follow from a cover's + button), **Downloads** (delete played ones in one go), **Playlist** (reorder, clear, play). A podcast's page (follow, download new episodes, refresh, newest/oldest, mark all played) and an episode's page (show notes cleaned with DOMParser and an allowlist: links open outside, times like 12:34 play from there). Also: add by address (feed, or an Apple Podcasts page), OPML import (how to move from Podbean or any other app) and export. The playing bar uses the music bar's layout, in the sidebar, status bar or a full-width row (`.main` has seven rows now): skip back/forward (Appearance: 5–30 s back, 10–60 s forward), speed 0.5–3×, a sleep timer (minutes or end of episode), time left at the chosen speed. Episodes stream from the podcast's server (CSP `media-src` now allows `https:`/`http:`) unless downloaded. Where you're up to is saved every 10 s while playing, on pause and on leaving, so another window or a restart carries on from there; it's also kept in localStorage `notes-app:podcasts:v1`. Playing one player pauses the other; F8/F9/F7 (and the system-wide keys and media keys) work whichever played last. **Ctrl+Shift+M** opens podcasts (switching the add-on on first). Prefs (per device): `podcasts`, `podcastBar`, `podcastView`, `podcastBack`, `podcastForward`, `podcastContinuous`, `podcastCountry`.
- *Not done:* Google account sync (open question 12; answered: the notes repo instead, next entry). The Windows window hasn't been tried by the owner with this: Export OPML is a download (WebView2 should offer to save it) and show-note links open in the default browser.
- *Tests:* `tests/server/podcasts.test.ts` against `tests/fakepodcasts.mjs` (feeds, audio with Range, pictures and the directory on this computer; plain JS so the UI tests use it too); `tests/server/http.test.ts` (403 when exposed, ETag/304, progress and playlist, download then Range, the directory and pictures, OPML); `tests/ui/extras.mjs` (off and not loaded by default, switch under the music one, charts and a genre, search, follow, play, playlist carries on, F8, show notes cleaned with a working time, download lands on disk, kept across a reload, switching off removes it; screenshots 50–53). Checked by hand against the real directory and a real feed (RNZ): charts with artwork, search, follow, streaming, skip, speed, a 29 MB download, resuming after a reload.
- *Performance:* nothing loads at start-up while it's off; while it's on, the library is fetched when idle, the saved episode isn't loaded until played (no network at start-up), episode rows are drawn 80 then 200 at a time and redrawn only when something they show changed, and the server answers `GET /api/podcasts` from a cached JSON per version (304 when unchanged). app.js 77.6 → 81.2 KB (the glue in main.ts); the podcasts chunk is 47.5 KB.
- *Also:* the extras step "diagnostics show timings" waited for `GET /api/notes` in Server timings, but only the 12 routes with the most time in all are listed, and on this machine `GET /api/settings` (about 150 ms) and the Jama and image routes pushed it off, so it failed most runs. It now accepts any listed route. Perf on the merged build: start-up JS 586.7 KB (budget 620); every budget in, except music first scan and, once, IDE find in files. That code isn't touched here, and the numbers swing between runs (scan 8.8 s, then 17.8 s; find 1,146 ms, then 440 ms).

**5 Dec 2026: the drawn icons can be recoloured.** Requested by the owner: "I'd like to be able to change the colour of the cartoon variants of the icon".
- *Choice:* Appearance → App icon → **Icon colour**, a hue slider in 15° steps (`Appearance.iconHue`, per device, one setting for violet, indigo and green; hidden for the photos). White, grey and black stay as they are.
- *Made by the server* (`server/iconcolour.ts`, loaded on demand, no dependencies: it reads and writes the 8-bit RGBA PNGs and PNG-in-ICO files that `scripts/icons.mjs` makes), at `/icons/<bird>-hue<degrees>.ico`, `-32.png`, `-256.png`, so the desktop windows get it by name as before (`setIcon:violet-hue120`). macOS and Linux windows not run here.
- A shortcut pinned to the taskbar or Start, and the shortcuts' own icons, stay as drawn.

**5 Dec 2026: podcasts sync through the notes repo.** The owner chose option (a) for open question 12 ("Notes repo (a)") over a Google account. Follows, where you're up to, played marks and the playlist travel with the notes; downloads and "Download new episodes" stay on each computer.
- *Format:* `shared/podcastsync.ts`. Each computer writes only its own file, `.podcasts/<machine name>.json` in the notes folder (hidden, so the note list, search and watcher skip it), and reads all of them. One writer per file means git never has to merge them. Each file holds everything its computer knows (its own changes and what it read), so files converge. Merging is latest-change-wins per item: each follow (`added`) and unfollow (kept as a time, so an older follow elsewhere doesn't bring a podcast back), each episode's `{pos, dur, played, at}` (a reset to unplayed is kept as `pos 0, played false`, not deleted), and the playlist as a whole (`queueAt`). Local times always move forward past the entry they replace (`Podcasts.after`), so a computer whose clock is behind still wins with a later change. The file is one line of JSON so two versions never merge line by line into broken JSON: if two computers share a name, git conflicts and `server/sync.ts` merges it with `mergeSynced` (beside the `.notes-order` merge), with no conflict copy.
- *When it's written:* `Podcasts.repoSoon`: 3 s after a follow, mark or playlist change; a position 20 s after the last one (so a pause), but at least every 5 minutes while playing, which keeps the notes history from getting a commit every 10 s. On stop, and before Settings switches notes folders, what's waiting is written first (`setRepo(null)`); `main.ts` stops podcasts before the final sync. Nothing is written for someone who never used podcasts.
- *When it's read:* when the runtime starts (`setRepo(rt.podcastRepo())` in `main.ts`), and after a sync brings changes to `.podcasts/` (`NotesRuntime` emits `podcasts`). Newly followed podcasts are read at once. The page's bar carries on from a newer position from another computer for the episode it shows when it isn't playing (`PodcastPlayer.carryOn`, comparing with `movedAt`, which is kept in localStorage). "Carry on listening" now puts the most recently listened first. The status row says "synced with your notes" when sync is on.
- *Tests:* `tests/shared/podcastsync.test.ts` (format, broken files, merge in either order); `tests/sync/podcasts.test.ts` (real git, two clones: a follow, a position, a played mark and the playlist go across and back; an unfollow; two computers with one name merged with no conflict copy; positions held back until playing stops, written on stop); `tests/ui/extras.mjs` (following in the app writes the file in the notes folder; no "synced" with sync off).

**5 Dec 2026: podcasts wouldn't play in the Linux window ("The podcast's server didn't send it").** Reported by the owner for every episode. The window's WebKitGTK had `index.html` cached from before the podcast change; the page itself hadn't changed, so its ETag matched and the server answered 304, and WebKit kept the cached copy's old `Content-Security-Policy` (no `https:` in `media-src`), refusing every episode address. Reproduced with a copy of the window's own data folder. Fix (`server/http.ts`): a page's ETag now hashes its security policy too (`PAGE_CSP`), so a policy change sends the page again in full, and a 304 carries the policy as well. Test in `tests/server/http.test.ts`. Any future header change for pages reaches cached windows the same way.

**5 Dec 2026: "___" drawn as a line.** Requested by the owner: "an appearance checkbox option for enabling/disabling three '_' creating a full line across the window". **Appearance → Text styling → Draw ___ as a line** (`Appearance.underscoreRules`, on by default, per device; `EditorPrefs.underscoreRules`). `web/editor/rules.ts`: a line of three or more underscores (Markdown's thematic break, up to three spaces in front, spaces between allowed) gets a 1px `--faint` rule across the text column (the whole window with Width → Full); the underscores are hidden except while the cursor is on that line. Notes only, not code files. Only visible lines are looked at, with a one-character check before the regex, so typing cost is negligible. `---` and `***` are left alone (`---` under a line is a heading, and front matter). Tests: `tests/web/rules.test.ts`, a step in `tests/ui/appearance.mjs` (the seed note gained a `___`).

**5 Dec 2026: the IDE suite's "git for a project folder … push" step fixed (it was the test, plus a redundant status call).** It timed out at "pushed" on the owner's PC, on `main` too, more often when the PC was busy. Not git: a local push through `server/projectgit.ts` takes 0.6–2.5 s here (30 in a row, no stalls; no prompts, hooks or credential helpers are involved with the test's isolated config). Cause, caught with request timings in the test: while the commit runs, the Changes view can send another `GET /api/outside/git` (a refresh), and the commit's own answer then waits behind it, because `POST …/commit` reads the status again after committing. So that other answer, already showing ↑1, arrived about 0.2 s before the commit finished on the client, while the Push button was still disabled. The test waited only for "↑1", clicked the disabled Push, nothing happened, and it waited 20 s for a push that was never asked for (the failures' toasts show "Committed …" and no push toast). Fixes: the test now waits for ↑1 *and* an enabled Push (`tests/ui/ide.mjs`); and `web/ui/explorer.ts` draws the status that commit/pull/push answers already carry instead of asking git again (one `git status` + ahead/behind fewer per action; it asks again only after a failure). Rule for UI tests: wait for the control to be usable, not just for the text next to it.

**5 Dec 2026: music folder tags can be hidden; play after the queue ends starts it again.** Both asked for by the owner, both per-device prefs, on by default: `musicFolderTags` (off: only the **N folders** button, which also toggles it, plus chips for missing folders) and `musicRestartQueue` (off: the old behaviour, the last song again). Seeking, picking a song or adding songs after the end carries on from there instead (`Player.resume`).

**5 Dec 2026: stronger playing-song highlight, and editing song tags.** Both asked for by the owner. `musicBoldPlaying` (off by default) fills the playing row. **Edit details…** (song ✎/F2, album, folder) and **Rename artist…** write into the files, so other players see it (not a Notes-only override).
Rule for `server/musicwrite.ts` (the owner's own files): change only the edited fields, write beside, read back, then swap; refuse what doesn't parse cleanly. No dependency added. Tests: `tests/server/musicwrite.test.ts`.

**6 Dec 2026: Obsidian extras.** Asked for by the owner, all behind one Appearance switch (`obsidian`, off by default) with a switch each: link hover preview, `[[Note#Heading]]` completion and jump, #tags (inline tags join `NoteMeta.tags`; `tag:x` search; chips over the list), unlinked mentions, offer to update links after a title change (answers open question 11), templates (`<Mode>/Templates/`, "Daily" for today's note), callouts, word count, heading folding, random note.
Off = no extra code loads: `web/editor/obsidian.ts` and `web/obsidianapp.ts` are on-demand chunks (~5 KB each). Link rewrites go through `NoteStore.write` on the server (`POST /api/links/rename`, `/api/unlinked/link`); the page flushes its buffers first. Tests: `tests/shared/obsidian.test.ts`, the "Obsidian extras' routes" test in `tests/server/http.test.ts`.

**6 Dec 2026: podcast played nothing, and the next episode kept its time.** Reported by the owner (BBC Global News). BBC episodes go through three redirects and take 2–10 s to start, while the bar already showed Pause at 0:00. A seek made before loading became Chromium's "default playback start position", which survives a `src` change, so the next episode started there and saved it as its own place (both episodes had 378.2 s). Fix (`web/ui/podcasts.ts`): before `HAVE_METADATA` the position lives only in `restorePosition`, never `audio.currentTime`; the bar shows "Loading…" and a ring while there isn't enough audio, plus a toast after 12 s. Test in `tests/ui/extras.mjs` (`fakePods.hold`).

**7 Dec 2026: "Notes crashed while playing music" was the PC running out of memory; the window now leaves evidence.** The owner's window died twice (11:04 and 11:05) with no `exit` line. The server was fine. Cause: another Claude session installed two Python ML venvs (torch + NVIDIA CUDA, 7.4 GB and 3.6 GB) into its scratchpad under `/tmp`, which on this PC is a **tmpfs (RAM)**. Free memory went to ~2 GB, swap filled, and the kernel OOM killer fired at 10:59 and 11:02 (Claude desktop, VS Code). Notes was never chosen by the OOM killer, but its window died silently in the aftermath. The page process measured 460 MB going to 660 MB under that pressure. A reboot cleared `/tmp`. Checked and ruled out: the music player's 2 s position save (it re-encodes the whole queue each time, but the owner's queue is 29 songs; worth trimming for very large queues). Muted playback runs on a healthy system (the real GTK window, the owner's prefs and queue, their FLAC library) found no leak: the page process went 253 → 257 MB over 5½ min of plain playback (server steady at 135 MB), and 261 → 275 MB over ~18 skipped songs (under 1 MB a song, possibly GC lag; not chased). The window couldn't say why it died because the server spawns it with `stdio: "ignore"`, so `notes-window.py` now keeps its own stderr log, `faulthandler` output and a run marker (see the event log item above). It also uses `GLibUnix.signal_add` where available (the old name warned on every start). If it happens again: `notes.log` will say `ended without saying so`; check `journalctl -k | grep -i oom` and `du -sh /tmp`.

**8 Dec 2026: feedback round: type-to-search in music, steadier trash drop, back/forward, hiding #tags, the playing row, duplicate songs.** All asked for by the owner.
- *Music, type to search:* a printable key pressed anywhere in the library (not in a field; Space still plays/pauses) starts a fresh search with it and moves the focus to the search box. Searching from an album, artist or folder page, or the queue, shows the results (they don't search).
- *Trash square flicker:* `dragleave` fires on every element boundary inside the pane, and in WebKitGTK and WebView2 its `relatedTarget` is often null, so the drop UI hid and came back as the pointer moved, and the square vanished from under the pointer. Now hidden 120 ms after a dragleave unless a dragover follows (one always does while the pointer is still over the pane), and at once on drop or `dragend`. "Over the square" is decided by position, with 8 px of slack, not by which element is the target. UI test: features "drag a note onto the red trash square" now also sends a dragleave with no relatedTarget and checks the square stays.
- *Back and forward:* `web/state/navhistory.ts` (`NavHistory`, unit-tested in `tests/web/navhistory.test.ts`). A place is a note in a pane plus its cursor; opening another note (any pane) adds one, cursor moves update the current one. Back/forward reopen the place in its pane (the active pane if that pane is closed), skip deleted notes, follow renames; a new place drops the ones ahead (as a browser). In memory only, 100 places. Keys `app.navBack` Alt+Left / `app.navForward` Alt+Right (macOS Ctrl+- / Ctrl+Shift+-, since Alt+arrows move by word there), plus the mouse's back/forward buttons. App keys run before CodeMirror, so its Alt+Left (cursorSyntaxLeft) is shadowed in notes; the owner asked for this.
- *Hide #tags:* first built as hiding the #tags in the note text; **corrected by the owner the same day**: the eye button at the start of the tag chips collapses the chips themselves (the per-tag filter buttons) to just the eye, labelled "Tags N", plus the chip of the tag being searched for, if any. `Appearance.obsTagChipsHidden`, per device, off by default. Tags in the note text are left as they are. UI test: appearance suite, Obsidian extras step.
- *Playing row text vanishing ("Make the playing song stand out more"):* not reproduced, in Chromium or WebKitGTK (offscreen, with the owner's Aurora settings), in Songs, Queue or an album page. Likely cause: rows have `content-visibility: auto`; a row that had the focus (double-clicked to play) is "relevant" and painted, and when the focus left, its contents could be skipped while its own filled background stayed. The playing/current row is now always `content-visibility: visible`, and its fill and text colour are pinned for hover/focus/active. Ask the owner whether it still happens; if so, get which view, theme and window.
- *Duplicate songs:* the owner's library has about 205 songs twice (mostly "Album - Copy" folders; also an album copied into another album's folder, and FLAC + MP3 of one release). **Duplicates…** in the library finds them (`shared/musicdupes.ts`: same artist/album artist, album, title, disc and track after normalising case, accents and punctuation, and lengths within 2 s) and suggests which to keep (not in a folder named like a copy, lossless over lossy, the first music folder, the shorter path); each group can keep another copy or all of them. **Removal takes songs out of the library only, never the files** (the drive is the owner's; deleting there is destructive and can't be undone from Notes). `MusicLibrary.hide/showHidden`, stored by track id in `music-library.hidden.json` beside the tag cache, applied after every scan; `POST /api/music/hide` and `/api/music/unhide`; `hidden` count in `GET /api/music`; **Show N hidden songs** brings them all back. Tests: `tests/shared/musicdupes.test.ts`, the hidden-songs test in `tests/server/music.test.ts`, the HTTP music test. If the owner wants the copies off the disk too, that's a separate decision (move to the system Trash, say).
- *Tests run:* typecheck, `npm test` (317 pass), UI smoke/features/offline/appearance/ide pass, perf all within budget (start-up JS 603 KB of 620). **Pre-existing, not from this change:** the extras music step fails at "the queue is remembered" on this PC, on an untouched `main` too: after the strong-highlight step the 1-second test song "Beep" stays playing and never moves on to "Boop" in headless Chrome. The rest of extras passes with that one wait skipped. Worth a look on its own.
