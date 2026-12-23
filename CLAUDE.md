# CLAUDE.md

Git-backed Markdown notes app. TypeScript/Node server (`server/`) serving a CodeMirror web UI (`web/`), syncing a notes folder through the system git binary.

**Read `docs/CONTEXT.md` first** (short: module map, data flow, where state lives, which tests to run, and which HANDOVER sections a task needs). Don't read `HANDOVER.md` end to end: it is about 35k tokens, mostly the dated decision log. It is still the source of truth: read Sections 3 (fixed decisions) and 5 (open questions) for any real change, other sections when the task needs them, and grep Section 17 (decision log) by keyword. Update HANDOVER when a decision is made, and `docs/CONTEXT.md` when the structure changes.

## Commands

```sh
npm install
npm run build        # esbuild -> dist/server.js + dist/web/
npm run typecheck    # tsc --noEmit (TypeScript 7)
npm test             # node:test, runs .ts directly; real git against temp repos (quiet: | grep -E "^ℹ (pass|fail)|^not ok|✖")
npm run test:ui      # builds, then headless Chrome end-to-end: smoke, features, offline, appearance, ide, idepro, extras, viewers, jama, dictation, perf (set CHROME=... if not found; FIREFOX=... runs idepro.mjs or jama.mjs without Chrome)
npm run test:perf    # performance budgets only: start-up, opening, typing, scrolling, search, server (PROFILE=1 / TRACE=1 / SERVER_PROF=1 for profiles)
npm run package      # release/*.zip + *.tar.gz with installers
npm run update       # THE way to install/update from source (update.cmd / update.sh; installers run from source hand over to it): git pull, build, install main, launch
npm run test:window  # Windows only: opens the app window and drives it (port 4798, temp settings)
npm run exe          # portable single executable: release/Notes.exe on Windows, release/notes elsewhere
npm run test:exe     # smoke-test that executable (launch, setup, note, sync, stop)
node dist/server.js --repo /tmp/some-notes --no-sync --open   # try it locally
NOTES_APP_CONFIG_DIR=/tmp/c NOTES_APP_DATA_DIR=/tmp/d node dist/server.js   # fresh, unconfigured (setup screen)
```

## Rules that matter most here

- All git calls go through `server/git.ts` (`Git.run` / `Git.exclusive`). Never spawn git elsewhere.
- All note writes go through `NoteStore.write` in `server/notes.ts`. It holds the worktree lock shared with sync and does the baseHash conflict check.
- Lock order is worktree lock, then git queue. Fetch and push must not hold the worktree lock (typing must never wait on the network).
- Never run `reset --hard`, `clean`, force-push, or anything destructive against a real notes repo. Tests use temp repos only (`tests/helpers.ts` isolates git config).
- Performance is a priority (owner's standing rule): keep it from regressing, and improve it whenever there's a chance, even when the task is about something else. If an improvement would cost features or looks, put it behind the ⚡ performance mode (`data-perf="on"`) rather than skipping it. `tests/ui/perf.mjs` has budgets (2,000 notes, an 8,000-line note). Run `npm run test:perf` after anything that touches start-up, typing, the note list, search or saving; if a change needs a budget raised, say why in HANDOVER. Heavy or rarely used code loads on demand (dynamic `import()`), never at start-up.
- Every sync code path needs a test in `tests/sync/` before it's done. Run the UI suite after UI changes and look at the screenshots.
- The server has no runtime npm dependencies. Keep it that way unless there's a strong reason (say why).
- Source files import with `.ts` extensions and use only erasable TypeScript syntax (no enums or parameter properties), so Node can run tests directly.
- The owner's other clients (phone browser via the Pi, KindleHub later) depend on `docs/API.md`. Keep it in sync with `server/http.ts`.
- When the owner says Notes crashed or misbehaved, read the event log first: `~/.local/share/notes-app/logs/notes.log` (Windows `%LOCALAPPDATA%\notes-app\logs\notes.log`; written by `server/log.ts`, the Linux window and the page via `POST /api/log`), then `journalctl --user -u notes-app`. New events worth knowing after the fact go through `log()` in `server/log.ts`.
- Anything tied to a notes folder belongs in `NotesRuntime` (server/runtime.ts), so Settings can swap it at runtime.
- Keep Node 22 compatibility: the owner's Raspberry Pi 2 is armv7, which has no Node 24 build.
- Colours come from `web/appearance/themes.ts` (checked for contrast by `tests/shared/themes.test.ts`); use the CSS variables, never hard-coded colours. Structural lines use `--divider` (the Borders option), radii use `--r-sm/md/lg` (Corners).
- No GitHub Actions, for builds or tests: everything is run by hand, locally. Don't add workflows.
- Merging (owner's rule): if no other branches are in progress in the background (no unmerged branches, worktrees with uncommitted work, or open PRs), merge finished work straight into `main` and push, without a PR. If something else is in progress, ask first.
- Auto-install: `scripts/git-hooks/post-merge` rebuilds and installs after main changes in the main checkout (not on other branches or worktrees), so the installed Notes matches `main`. Enable once per clone: `git config core.hooksPath scripts/git-hooks`. Skip with `NOTES_NO_AUTO_INSTALL=1`; log in `%TEMP%\notes-auto-install.log`.
- Installers are bash/PowerShell; `bash -n installer/install.sh` at least. Windows/macOS runs have to be done by the owner on those machines; say what to run.
