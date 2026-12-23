// Web UI entry point. Wires sidebar, panes, status bar and server events.

import type { NoteMeta, SyncStatusDto } from "../shared/types.ts";
import { linkKey, resolveLink } from "../shared/links.ts";
import { inMode, MODE_FOLDER, MODE_LABEL, modeFolderOf, pathInMode } from "../shared/modes.ts";
import { isNotePath } from "../shared/files.ts";
import { ModeStore } from "./state/mode.ts";
import { IdeStore } from "./state/ide.ts";
import { ViewStore, type View } from "./state/view.ts";
import type { ViewerMode } from "./viewer/mode.ts";
import type { ChangesScope, Explorer } from "./ui/explorer.ts";
import type { DiffDialog } from "./ui/diffview.ts";
import { api, ApiError, subscribe, WINDOW_ID } from "./api.ts";
import { pauseWhenTurnedDown, SystemSilence } from "./pauseatzero.ts";
import { BufferStore } from "./state/buffers.ts";
import { Workspace } from "./state/workspace.ts";
import { NavHistory } from "./state/navhistory.ts";
import { h, icons, isMac, toast } from "./ui/dom.ts";
import { PaneGrid } from "./ui/panes.ts";
import { editorForTarget, pathOfView, refreshGitMarks, setObsidianHost, setProExtension, type EditorPrefs } from "./editor/cm.ts";
import { proHooks } from "./editor/prohooks.ts";
import { imagesAround } from "./editor/images.ts";
import type { ObsidianEditorOpts } from "./editor/obsidian.ts";
import type { ObsidianApp } from "./obsidianapp.ts";
import { extractTitle, fillTemplate, findHeading, findTag, localDate } from "../shared/markdown.ts";
import { findWords, queryWords, splitQuery } from "../shared/searchquery.ts";
import { editorCommands } from "./editor/commands.ts";
import { allCommands, formatSequence, installKeys, keysFor, keysSuspended, onKeysChanged, onSuspend, registerCommands, type KeyCommand } from "./keys/keys.ts";
import { startPerfMonitor } from "./perfmon.ts";
import { installErrorLog } from "./errorlog.ts";

installErrorLog();
startPerfMonitor();
import { JAMA_ID, jamaUrl, setJamaPreview, setJamaReader, setJamaUrl } from "./editor/jama.ts";
import { Sidebar } from "./ui/sidebar.ts";
import { ConflictBanner, originalOf, StatusBar } from "./ui/statusbar.ts";
import { QuickSwitcher } from "./ui/switcher.ts";
import { APP_ICONS, AppearanceStore, highlightMarkers, iconFile, IDE_LEVELS, obsidianOn, TAB_SIZES, type Appearance } from "./appearance/prefs.ts";
import { setWindowIcon } from "./native.ts";
import { explainGitProblem } from "../shared/gitproblems.ts";
import { setAudiobooksAvailable, setMusicAvailable, setPodcastsAvailable, TopBar } from "./ui/appearance.ts";
import { setSmoothScrolling } from "./ui/scrolling.ts";

// Apply the saved look before anything renders (setup screen included).
const appearance = new AppearanceStore();
appearance.apply();

const workspace = new Workspace();
const buffers = new BufferStore();
const mode = new ModeStore();
const ide = new IdeStore();
/** The editor (notes or IDE mode), or one of the viewer modes over it. */
const view = new ViewStore();
/** Every note, both modes (links and conflict copies can cross modes). */
let notes: NoteMeta[] = [];
/** Back and forward through notes visited (Alt+Left / Alt+Right). A deleted note is skipped. */
const nav = new NavHistory(workspace, (p) => !isNotePath(p) || !notes.length || notes.some((n) => n.path === p));
/** IDE mode: notes and code files of the current mode, by path. */
let files: NoteMeta[] = [];
/** The notes of the current mode: what the sidebar, switcher and daily note use. */
function modeNotes(): NoteMeta[] {
  return notes.filter((n) => inMode(n.path, mode.value));
}
let status: SyncStatusDto | null = null;

// --- actions -----------------------------------------------------------------

/** New notes waiting for their first sync, with the sync attempt current when each was made. */
const newNotes = new Map<string, { title: string; attempt: number | null }>();

/** If git refuses a new note, say so: the note itself is saved and stays editable. */
function reportRefusedNotes(s: SyncStatusDto): void {
  for (const [path, n] of newNotes) {
    if (s.skipped.some((f) => f.reason === "ignored" && isOrContains(f.path, path))) {
      newNotes.delete(path);
      toast(`“${n.title}” is saved on this device, but git is ignoring it, so it won't sync. Check .gitignore in the notes folder.`, "warn", [], 0);
    } else if (s.state !== "syncing" && s.lastAttemptMs !== n.attempt) {
      // The first sync attempt since the note was made has finished.
      if (s.state === "error") {
        const why = explainGitProblem(s.message) ?? s.message ?? "";
        toast(`“${n.title}” is saved on this device, but git refused to sync it. ${why}`, "error", [{ label: "Sync now", run: () => void syncNow() }], 0);
        newNotes.clear(); // one message covers them all
      } else if (s.state !== "offline") newNotes.delete(path);
    }
  }
}

/** A skipped entry (repo-relative; folders end "/") that is, or holds, this note. */
function isOrContains(skipped: string, note: string): boolean {
  if (!skipped.endsWith("/")) return skipped === note || skipped.endsWith(`/${note}`);
  return note.startsWith(skipped) || `/${skipped}`.endsWith(`/${note.slice(0, note.lastIndexOf("/") + 1)}`);
}

/** `template`: a template note's path (Obsidian extras), filled in for the new note. `body`: its whole text, title line and all. */
async function createNote(title: string, toSide = false, template: string | null = null, body?: string): Promise<void> {
  try {
    const attempt = status?.lastAttemptMs ?? null;
    const clean = title.trim() || "Untitled";
    const text = template ? fillTemplate(await noteText(template), clean) : body;
    const note = await api.create(title, mode.value, text);
    showEditor();
    newNotes.set(note.path, { title: title.trim() || "Untitled", attempt });
    buffers.adopt(note.path, note.text, note.hash);
    // Cursor after the "# Title" line, ready to type.
    if (toSide) workspace.openToSide(note.path, note.text.length);
    else workspace.open(note.path, undefined, note.text.length);
    await refreshNotes();
    if (isNarrow()) setSidebarOpen(false);
    grid.focusActive();
  } catch (err) {
    toast(`Couldn't create the note: ${(err as Error).message}`, "error");
  }
}

/** IDE mode: make an empty file at a full path ("Work/x.py", "@ab12cd34/src/x.py") and open it. */
async function createFile(path: string): Promise<void> {
  try {
    const file = await api.createFile(path);
    showEditor();
    buffers.adopt(file.path, file.text, file.hash);
    workspace.open(file.path);
    await refreshNotes();
    grid.focusActive();
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) {
      openNote(path, false); // already there: just open it
      return;
    }
    toast(`Couldn't create the file: ${(err as Error).message}`, "error");
  }
}

/** IDE mode: a new folder (it shows in the tree straight away, and syncs if it's in the notes folder). */
async function createFolder(path: string): Promise<void> {
  try {
    await api.createFolder(path);
    await refreshNotes();
  } catch (err) {
    toast(`Couldn't create the folder: ${(err as Error).message}`, "error");
  }
}

/** IDE mode: show a folder from elsewhere on this computer in the tree. */
async function addOutside(absPath: string): Promise<void> {
  try {
    const f = await api.addOutside(absPath);
    toast(`Added ${f.name}. It's on this computer only: Notes doesn't sync it.`, "info");
    await explorer?.refreshOutside();
    idePro?.foldersChanged();
  } catch (err) {
    toast(`Couldn't add that folder: ${(err as Error).message}`, "error");
  }
}

/**
 * Rename or move a file or folder (IDE mode's tree). Open editors follow: their
 * text is saved first, then each pane showing a moved file shows it at its new path.
 */
async function movePath(from: string, to: string): Promise<boolean> {
  await buffers.flushAll();
  try {
    const { moved } = await api.move(from, to);
    for (const [old, now] of moved) {
      buffers.forget(old);
      workspace.renamed(old, now);
      nav.renamed(old, now);
      void dictationLoading?.then((d) => d.renamed(old, now));
    }
    await refreshNotes();
    if (moved.length === 1) explorer?.setActivePath(workspace.active.notePath);
    return true;
  } catch (err) {
    toast(`Couldn't move it: ${(err as Error).message}`, "error");
    return false;
  }
}

/** Move a note to the Trash, with an Undo button. */
async function deleteNote(path: string): Promise<void> {
  // A file in an outside folder isn't the notes repository's to delete: nothing closes, and the reason is said.
  if (path.startsWith("@")) return void toast("Files in outside folders have no Trash here: delete this one in your file manager or with git.", "info", [], 6000);
  const title = notes.find((n) => n.path === path)?.title ?? path;
  // Save any last keystrokes, then close it here first so the server's
  // "deleted" event isn't reported as a remote change.
  const b = buffers.get(path);
  if (b) await buffers.flush(b);
  buffers.forget(path);
  workspace.noteGone(path);
  try {
    const { trashPath } = await api.remove(path);
    await refreshNotes();
    toast(`Moved “${title}” to the Trash.`, "info", [
      {
        label: "Undo",
        run: async () => {
          try {
            const { path: restored } = await api.restoreTrash(trashPath);
            await refreshNotes();
            openNote(restored, false);
          } catch (err) {
            toast(`Couldn't undo: ${(err as Error).message}`, "error");
          }
        },
      },
    ], 10_000);
  } catch (err) {
    toast(`Couldn't delete: ${(err as Error).message}`, "error");
  }
}

/** Alt+Left / Alt+Right, and the mouse's back and forward buttons. */
function goNav(step: 1 | -1): boolean {
  if (jamaReader?.step(step)) return true; // the keyboard is in the Jama reader: back and forward are its own
  if (!(step < 0 ? nav.back() : nav.forward())) return true; // nothing there: still don't let the window go back a page
  showEditor();
  musicAddon?.view.close();
  podcastAddon?.view.close();
  bookAddon?.view.close();
  requestAnimationFrame(() => grid.focusActive());
  return true;
}
// Mouse buttons 4 and 5 (back, forward). On mouseup, and the default stopped on mousedown too, so the window doesn't navigate.
window.addEventListener("mousedown", (e) => (e.button === 3 || e.button === 4) && e.preventDefault());
window.addEventListener("mouseup", (e) => {
  if (e.button !== 3 && e.button !== 4) return;
  e.preventDefault();
  // In a viewer mode the side buttons go back and forward there (folders, places in a document), not through notes.
  if (viewerShown) return viewerShown.history(e.button === 3 ? -1 : 1);
  goNav(e.button === 3 ? -1 : 1);
});

function openNote(path: string, toSide: boolean): void {
  showEditor(); // from a viewer mode: back to the notes
  // The music library and podcasts cover the panes: a note picked in the sidebar (or anywhere) shows instead.
  musicAddon?.view.close();
  podcastAddon?.view.close();
  bookAddon?.view.close();
  if (toSide) workspace.openToSide(path);
  else workspace.open(path);
  if (isNarrow()) setSidebarOpen(false);
  requestAnimationFrame(() => grid.focusActive());
}

/** Open a conflict copy next to its original so they can be compared. */
function compareConflict(copy: string): void {
  const original = originalOf(copy);
  if (notes.some((n) => n.path === original)) {
    workspace.open(original);
    workspace.openToSide(copy);
  } else {
    workspace.open(copy);
  }
}

/**
 * A save (here or elsewhere) changed these notes only: update them in the list we
 * have instead of fetching all of it again (2,000 notes are about 400 KB, per save,
 * per window). False when a full fetch is needed anyway.
 */
function patchNotes(changed: NoteMeta[]): boolean {
  // A fetch already coming would undo the patch.
  if (refreshing || refreshTimer || !orderLoaded) return false;
  if (ide.value) {
    // IDE mode also lists the mode's code files (and outside folders' files): patch those too.
    const mine = changed.filter((m) => !m.path.startsWith("@") && inMode(m.path, mode.value));
    // A file in a folder the tree doesn't have yet: the folders need fetching too.
    if (mine.some((m) => m.path.includes("/") && !explorer?.hasFolder(m.path.slice(0, m.path.lastIndexOf("/"))))) return false;
    if (mine.length) {
      const at = new Map(files.map((f, i) => [f.path, i]));
      const next = files.slice();
      for (const m of mine) {
        const i = at.get(m.path);
        if (i === undefined) next.push(m);
        else next[i] = m;
      }
      files = at.size === next.length ? next : next.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      explorer?.setFiles(files);
    }
    const outside = changed.filter((m) => m.path.startsWith("@"));
    if (outside.length) explorer?.patchOutside(outside);
    if (mine.length || outside.length) switcher.listChanged();
  }
  const at = new Map(notes.map((n, i) => [n.path, i]));
  const next = notes.slice();
  let touched = false;
  // Only the text changed (the usual autosave): same notes, titles, tags and conflict marks.
  let textOnly = true;
  const saved = new Set<string>();
  for (const m of changed) {
    if (!isNotePath(m.path) || m.path.startsWith("@")) continue;
    const i = at.get(m.path);
    if (i === undefined) {
      next.push(m);
      textOnly = false;
    } else if (next[i].hash !== m.hash || next[i].title !== m.title || next[i].modifiedMs !== m.modifiedMs) {
      const was = next[i];
      if (was.title !== m.title || was.conflict !== m.conflict || was.tags.join("\n") !== m.tags.join("\n")) textOnly = false;
      next[i] = m;
    } else continue;
    saved.add(m.path);
    touched = true;
  }
  if (!touched) return true;
  notes = next.sort((a, b) => b.modifiedMs - a.modifiedMs);
  if (textOnly) {
    // Nothing a link, a tab title or a tag chip shows has changed: the list (order, times) is all there is to redo.
    // "Linked from" in panes showing other notes may differ; that waits for a pause in the saves.
    sidebar.setNotes(modeNotes(), true);
    if (!ide.value) switcher.listChanged();
    grid.backlinksSoon(saved);
    return true;
  }
  rebuildLinkKeys();
  sidebar.setNotes(modeNotes());
  if (!ide.value) switcher.listChanged();
  grid.notesChanged();
  obsidianApp?.notesChanged();
  sidebar.setActivePath(workspace.active.notePath);
  return true;
}

let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let refreshing: Promise<void> | null = null;
function refreshNotesSoon(): void {
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void refreshNotes();
  }, 200);
}
async function refreshNotes(): Promise<void> {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      notes = await api.list();
      if (ide.value) {
        const [f, folders] = await Promise.all([api.files(mode.value), api.folders(mode.value).catch(() => [] as string[])]);
        files = f;
        explorer?.setFiles(files, folders);
        void explorer?.refreshOutside();
      }
      rebuildLinkKeys();
      const first = !orderLoaded;
      if (first) {
        orderLoaded = true;
        void refreshOrder();
      }
      sidebar.setNotes(modeNotes());
      switcher.listChanged();
      if (first) performance.mark("notes:list-shown"); // after the list is drawn
      grid.notesChanged();
      obsidianApp?.notesChanged();
      sidebar.setActivePath(workspace.active.notePath);
      explorer?.setActivePath(workspace.active.notePath);
    } catch {
      /* server down: status bar already says so */
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

function setStatus(s: SyncStatusDto): void {
  status = s;
  statusbar.setStatus(s);
  banner.set(s.conflicts);
  reportRefusedNotes(s);
}

async function syncNow(): Promise<void> {
  await buffers.flushAll();
  try {
    setStatus(await api.sync());
  } catch (err) {
    toast(`Sync failed: ${(err as Error).message}`, "error");
  }
}

// --- layout ------------------------------------------------------------------

// IDE mode's panels load the first time IDE mode is switched on (web/ide.ts),
// so notes mode never downloads them.
let explorer: Explorer | null = null;
let diffDialog: DiffDialog | null = null;
const explorerSlot = h("div", { class: "explorer-slot", hidden: true });
let ideLoading: Promise<void> | null = null;
function loadIde(): Promise<void> {
  ideLoading ??= import("./ide.ts").then((m) => {
    diffDialog = new m.DiffDialog({ open: (path) => openNote(path, false), onClosed: () => grid.focusActive(), label: shownPath });
    root.append(diffDialog.el);
    explorer = new m.Explorer({
      mode: () => mode.value,
      open: (path, toSide) => openNote(path, toSide),
      showDiff: (req) => void diffDialog?.show(req),
      newIn: (kind, base) => {
        setSidebarOpen(true);
        sidebar.showNew(kind, base);
      },
      addOutside: () => void chooseOutsideFolder(m),
      local: () => serverIsLocal,
      move: movePath,
      trash: (path) => void deleteNote(path),
      openAt: (path, line, col, len) => {
        openNote(path, false);
        void grid.selectInActive(path, line, col, len);
      },
      flush: () => buffers.flushAll(),
      activeView: () => grid.activeView(),
      fileItems: (path) => testRuns?.fileItems(path) ?? [],
      symbolMenu: (path, sym, x, y) => testRuns?.symbolMenu(path, sym.name, x, y) ?? false,
      terminalAt: () => (terminalAvailable ? (path) => void loadTerminal().then((p) => p.openAt(path)) : null),
      focusEditor: () => grid.focusActive(),
      outsideChanged: () => idePro?.foldersChanged(),
    });
    explorerSlot.replaceChildren(explorer.el);
    // RemoteVnV test runs (Work mode): a right-click on a test's def line in a testware file is the app's.
    const ex = explorer;
    testRuns = new m.TestRuns(grid.el, {
      on: () => ide.value && mode.value === "work" && terminalAvailable,
      repos: () => appearance.value.testRepos,
      prefixes: () => appearance.value.testPrefixes,
      script: () => appearance.value.testScript,
      realPath: (path) => ex.realPath(path),
      start: async (create) => (await loadTerminal()).run(create),
      text: noteText,
      focusBack: () => grid.focusActive(),
      activeView: () => grid.activeView(),
    });
    tabMenu = (paneId, path, x, y) =>
      m.showTabMenu(
        {
          tabs: (id) => workspace.state.panes.find((p) => p.id === id)?.tabs ?? [],
          close: (id, paths) => (workspace.closeTabs(id, paths), grid.focusActive()),
          openToSide: (p) => openNote(p, true),
          showInTree: (p) => (setSidebarOpen(true), ex.reveal(p)),
          realPath: (p) => ex.realPath(p),
        },
        paneId,
        path,
        x,
        y,
      );
  });
  return ideLoading;
}

/** A path as it's shown: a file in an outside folder by that folder's name ("sensor/src/x.c"), not the app's "@ab12cd34/src/x.c". */
function shownPath(path: string): string {
  if (!path.startsWith("@")) return path;
  const cut = path.indexOf("/");
  return `${explorer?.outsideName(path.slice(1, cut)) ?? "Outside"}/${path.slice(cut + 1)}`;
}

// IDE mode's own pieces, set when its chunk loads (loadIde): RemoteVnV test runs
// (web/ui/testhook.ts) and a tab's right-click menu (web/ui/tabmenu.ts).
let testRuns: import("./ui/testhook.ts").TestRuns | null = null;
let tabMenu: ((paneId: string, path: string, x: number, y: number) => void) | null = null;

// --- image viewer and PDF viewer modes ---------------------------------------
// Switched to from the top bar, like IDE mode. Desktop only (they browse this computer's
// folders). Each is its own chunk with its own stylesheet, fetched the first time it is shown.
let viewersAvailable = false;
const viewerHost = h("div", { class: "viewer-host", hidden: true });
const viewerSide = h("div", { class: "viewer-side", hidden: true });
const viewerModes: Partial<Record<"images" | "pdf", Promise<ViewerMode>>> = {};
/** The viewer mode on screen now. */
let viewerShown: ViewerMode | null = null;
function loadViewer(kind: "images" | "pdf"): Promise<ViewerMode> {
  let loading = viewerModes[kind];
  if (!loading) {
    if (!document.querySelector('link[href="/viewers.css"]')) document.head.append(h("link", { rel: "stylesheet", href: "/viewers.css" }));
    const made: Promise<ViewerMode> = kind === "images" ? import("./viewer/images.ts").then((m) => new m.ImagesMode()) : import("./viewer/pdf.ts").then((m) => new m.PdfMode());
    made.catch(() => delete viewerModes[kind]); // offline before it was ever loaded: try again next time
    loading = viewerModes[kind] = made;
  }
  return loading;
}
function currentView(): View {
  return viewersAvailable ? view.value : "editor";
}
/** Back to the editor (a note was opened from somewhere while a viewer showed). */
function showEditor(): void {
  view.set("editor");
}
async function applyView(focus = true): Promise<void> {
  const v = currentView();
  document.documentElement.dataset.view = v;
  sidebar.setViewer(v === "editor" ? null : v);
  viewerHost.hidden = topbar.slot.hidden = v === "editor";
  viewerShown?.deactivate();
  viewerShown = null;
  if (v === "editor") {
    // The panes were hidden: let the editors measure themselves again.
    requestAnimationFrame(() => grid.remeasure());
    if (focus) grid.focusActive();
    return;
  }
  musicAddon?.view.close();
  podcastAddon?.view.close();
  bookAddon?.view.close();
  if (!viewerModes[v]) viewerHost.replaceChildren(h("p", { class: "list-empty" }, "Loading…"));
  let shown: ViewerMode;
  try {
    shown = await loadViewer(v);
  } catch {
    viewerHost.replaceChildren(h("p", { class: "list-empty" }, "The viewer couldn't be loaded. Check the connection and try again."));
    return;
  }
  if (currentView() !== v) return; // switched again while it loaded
  viewerHost.replaceChildren(shown.el);
  viewerSide.replaceChildren(shown.side);
  topbar.slot.replaceChildren(shown.bar);
  viewerShown = shown;
  shown.activate();
}
view.onChange(() => void applyView());

// IDE mode's Comprehensive level (language servers: web/idepro.ts). Loaded only when IDE
// mode is on with that level chosen, on the computer running Notes. Notes mode and the
// Basic level never fetch it; leaving it stops its servers and takes its parts away again.
let idePro: import("./idepro.ts").IdePro | null = null;
/** Its Problems panel goes here, under the editors (empty and hidden in notes mode and Basic). */
const ideBottom = h("section", { class: "ide-bottom", hidden: true, "aria-label": "Problems" });
let ideProLoading: Promise<void> | null = null;
let lspAvailable = false;
let appBuild = "";
const ideProWanted = () => ide.value && lspAvailable && appearance.value.ideLevel === "comprehensive" && !appearance.value.performance;
function applyIdePro(): void {
  if (!ideProWanted()) {
    idePro?.stop();
    idePro = null;
    proHooks.run = null;
    return;
  }
  if (idePro || ideProLoading) return;
  ideProLoading = Promise.all([import("./idepro.ts"), loadIde()])
    .then(
      ([m]) => {
        if (!ideProWanted() || !explorer || idePro) return;
        idePro = m.createIdePro({
          appVersion: appBuild,
          openAt: (path, line, col, len) => {
            openNote(path, false);
            void grid.selectInActive(path, line, col, len);
          },
          openPath: (path) => openNote(path, false),
          viewFor: (path) => grid.viewFor(path),
          activeView: () => grid.activeView(),
          activePath: () => workspace.active.notePath,
          flush: () => buffers.flushAll(),
          files: () => [...files.map((f) => f.path), ...(explorer?.outsideFiles() ?? []).map((f) => f.path)],
          label: shownPath,
          setEditorExtension: setProExtension,
          bottomSlot: ideBottom,
          statusSlot: statusbar.ideSlot,
        });
        proHooks.run = idePro.run;
      },
      () => undefined, // offline before it was ever loaded: Basic until it can be fetched
    )
    .finally(() => {
      ideProLoading = null;
    });
}

/**
 * IDE → Add folder: the OS folder chooser in Notes' own windows, or Notes'
 * own folder browser in a plain browser tab (which can't reveal real paths).
 */
let folderPicker: import("./ui/folderpicker.ts").FolderPicker | null = null;
async function chooseOutsideFolder(m: typeof import("./ide.ts")): Promise<void> {
  let path: string | null;
  if (m.hasNativeFolderPicker()) {
    path = await m.pickFolderNatively();
  } else {
    if (!folderPicker) {
      folderPicker = new m.FolderPicker();
      root.append(folderPicker.el);
    }
    path = await folderPicker.pick();
    grid.focusActive();
  }
  if (path) await addOutside(path);
}
/** From /api/info: only this computer can reach the server (outside folders allowed). */
let serverIsLocal = false;

const sidebar = new Sidebar({
  noteMenu: (path, x, y) => void showNoteMenu(path, x, y).catch((err: Error) => toast(err.message, "error")),
  setTagsHidden: (hidden) => appearance.set({ obsTagChipsHidden: hidden }),
  showTrash: () => void showTrash(),
  today: openDailyNote,
  open: (path, toSide, found) => {
    openNote(path, toSide);
    if (found) void showFound(path, found);
  },
  create: (title) => {
    const t = pendingTemplate;
    pendingTemplate = null;
    return createNote(title, false, t);
  },
  collapse: () => setSidebarOpen(false),
  mode: () => mode.value,
  setMode: (m) => mode.set(m),
  createFile,
  createFolder,
  addOutside,
  explorer: explorerSlot,
  viewer: viewerSide,
  saveOrder: (o) => {
    const m = mode.value;
    api.saveOrder(m, o).catch((err: Error) => toast(`Couldn't save the note order: ${err.message}`, "error"));
  },
});

/** Pins and hand-made order of the current mode's notes (synced through the repo). */
let orderSeq = 0;
let orderLoaded = false; // first loaded with the note list (not before setup)
async function refreshOrder(): Promise<void> {
  const seq = ++orderSeq;
  const m = mode.value;
  try {
    const o = await api.order(m);
    if (seq === orderSeq && m === mode.value) sidebar.setOrder(o);
  } catch {
    /* offline and never cached: newest first */
  }
}

mode.onChange(() => {
  jamaReader?.modeChanged();
  void refreshOrder();
  sidebar.modeChanged();
  sidebar.setNotes(modeNotes());
  if (ide.value) {
    void refreshNotes();
    if (explorer?.showingChanges) void explorer.refreshChanges();
    explorer?.modeChanged();
  }
});
/** Editor options; the minimap only in IDE mode. */
function editorPrefs(a = appearance.value): EditorPrefs {
  return {
    lineNumbers: a.lineNumbers,
    activeLine: a.activeLine,
    spellcheck: a.spellcheck,
    closeBrackets: a.closeBrackets,
    tabSize: a.tabSize,
    bulletTab: a.bulletTab,
    underscoreRules: a.underscoreRules,
    highlights: highlightMarkers(a),
    obsidian: obsidianEditor(a),
    minimap: ide.value && a.minimap && !a.performance,
    performance: a.performance,
  };
}

/** IDE mode on/off: file tree and changes in the sidebar, "Go to" includes code files. */
async function applyIde(): Promise<void> {
  document.documentElement.dataset.ide = ide.value ? "on" : "off";
  workspace.tabsEnabled = ide.value; // IDE mode: opening a file adds a tab
  sidebar.setIde(ide.value);
  grid.applyEditorPrefs(editorPrefs()); // minimap on/off with IDE mode
  applyIdePro();
  if (!ide.value) return;
  if (!explorer) {
    explorerSlot.replaceChildren(h("p", { class: "list-empty" }, "Loading…"));
    try {
      await loadIde();
    } catch {
      ideLoading = null; // offline before IDE mode was ever opened: try again next time
      explorerSlot.replaceChildren(h("p", { class: "list-empty" }, "IDE mode needs a connection the first time."));
      return;
    }
  }
  explorer?.setActivePath(workspace.active.notePath);
  void refreshNotes();
}
ide.onChange(() => void applyIde());
sidebar.modeChanged();

/** Today's note, titled YYYY-MM-DD (local date): open it, or create it (from the "Daily" template, with Obsidian extras). */
function openDailyNote(): void {
  const title = localDate(new Date());
  const hit = modeNotes().find((n) => n.title === title && !n.conflict);
  if (hit) openNote(hit.path, false);
  else if (obsidianOn(appearance.value, "obsTemplates")) void loadObsidianApp().then((m) => createNote(title, false, m.dailyTemplate()?.path ?? null), () => createNote(title));
  else void createNote(title);
}

/** Follow a wiki link: open the note, or create it if it doesn't exist yet. */
function followLink(target: string, toSide: boolean, heading: string | null = null): void {
  // Same mode first, so Home and Work can each have a note called "Ideas".
  const hit = resolveLink(target, modeNotes()) ?? resolveLink(target, notes);
  if (!hit) return void createNote(target, toSide);
  openNote(hit.path, toSide);
  if (heading && obsidianOn(appearance.value, "obsHeadings")) void jumpToHeading(hit.path, heading);
}

// --- Obsidian extras (Appearance → Obsidian extras) ----------------------------------

/** A note's text: its open buffer's, else the server's. */
async function noteText(path: string): Promise<string> {
  return buffers.get(path)?.doc.toString() ?? (await api.read(path)).text;
}

/**
 * A note picked from the sidebar's search results opens at what was searched for, selected:
 * the first of the words, else the tag ("tag:x", as a tag button or Ctrl+click on a #tag asks).
 */
async function showFound(path: string, query: string): Promise<void> {
  const buffer = await buffers.open(path).catch(() => null);
  if (!buffer) return;
  const text = buffer.doc.toString();
  const { tags, words } = splitQuery(query);
  let hit = findWords(text, queryWords(words));
  for (let i = 0; !hit && i < tags.length; i++) hit = findTag(text, tags[i]);
  if (!hit) return; // matched by something not written in it as such (an accent the index folds): the note as it was left
  const line = buffer.doc.lineAt(hit.from);
  await grid.selectInActive(path, line.number, hit.from - line.from, hit.to - hit.from);
}

/** [[Note#Heading]]: once the note is open, put the cursor on that heading. */
async function jumpToHeading(path: string, heading: string): Promise<void> {
  const buffer = await buffers.open(path).catch(() => null);
  const hit = buffer && findHeading(buffer.doc.toString(), heading);
  if (hit) await grid.selectInActive(path, hit.line, 0, 0);
  else toast(`No heading “${heading}” in that note.`, "info", [], 2500);
}

/** The editor side's switches (null: none on, nothing loads). */
function obsidianEditor(a: Appearance): ObsidianEditorOpts | null {
  if (!a.obsidian) return null;
  const o = { hover: a.obsHover, headings: a.obsHeadings, tags: a.obsTags, callouts: a.obsCallouts, folding: a.obsFolding, wordCount: a.obsWordCount };
  return Object.values(o).some(Boolean) ? o : null;
}

/** The template the next new note (from the sidebar's title box) is made from. */
let pendingTemplate: string | null = null;
let obsidianApp: ObsidianApp | null = null;
let obsidianLoading: Promise<ObsidianApp> | null = null;
function loadObsidianApp(): Promise<ObsidianApp> {
  obsidianLoading ??= import("./obsidianapp.ts").then((m) => {
    obsidianApp = new m.ObsidianApp({
      prefs: () => appearance.value,
      notes: () => notes,
      modeNotes,
      mode: () => mode.value,
      buffers,
      openPaths: () => workspace.state.panes.flatMap((p) => (p.notePath ? [p.notePath] : [])),
      activeView: () => grid.activeView(),
      activePath: () => workspace.active.notePath,
      openNote,
      askTitle: (t) => {
        setSidebarOpen(true);
        sidebar.showNew();
        pendingTemplate = t.path; // after showNew, which starts a plain note
        toast(`New note from “${t.title}”: type its title.`, "info", [], 2500);
      },
      openNew: (path, text, hash) => {
        buffers.adopt(path, text, hash);
        workspace.open(path, undefined, text.length);
        void refreshNotes();
        grid.focusActive();
      },
      restoreFocus: () => grid.focusActive(),
    });
    statusbar.el.querySelector(".spacer")?.after(obsidianApp.wordsEl);
    obsidianApp.applyPrefs();
    return obsidianApp;
  });
  obsidianLoading.catch(() => (obsidianLoading = null)); // offline before it was ever loaded: try again later
  return obsidianLoading;
}

/** Turn Obsidian extras' app side on or off (the editor side follows editorPrefs). */
function applyObsidian(): void {
  const a = appearance.value;
  sidebar.setTagChips(obsidianOn(a, "obsTags"), a.obsTagChipsHidden);
  if (a.obsidian) void loadObsidianApp().then(() => obsidianApp?.applyPrefs(), () => undefined);
  else obsidianApp?.applyPrefs();
}

/** A command that needs one of the extras: run it, or say where to turn it on. */
function withObsidian(f: Parameters<typeof obsidianOn>[1], name: string, run: (app: ObsidianApp) => void): void {
  if (!obsidianOn(appearance.value, f)) {
    toast(`${name} is one of the Obsidian extras: turn it on in Appearance.`, "info", [], 3500);
    return;
  }
  void loadObsidianApp().then(run, () => toast(`${name} needs a connection the first time.`, "warn"));
}

let linkKeys = new Set<string>();
function rebuildLinkKeys(): void {
  linkKeys = new Set();
  for (const n of notes) {
    linkKeys.add(linkKey(n.title));
    const base = n.path.slice(n.path.lastIndexOf("/") + 1).replace(/\.md$/i, "");
    linkKeys.add(linkKey(base));
    linkKeys.add(linkKey(base.replace(/^\d{8}-\d{6}-/, "")));
    linkKeys.add(linkKey(n.path));
  }
}

const grid = new PaneGrid({
  workspace,
  buffers,
  deleteNote,
  openNote,
  openInPane: (path, paneId) => {
    workspace.open(path, paneId);
    requestAnimationFrame(() => grid.focusActive());
  },
  showHistory: (target) => void showHistory(target),
  reveal: (folder) => {
    setSidebarOpen(true);
    explorer?.reveal(folder);
  },
  outsideName: (id) => explorer?.outsideName(id) ?? "Outside folder",
  pathTitle: (path) => explorer?.realPath(path) ?? path,
  tabMenu: (paneId, path, x, y) => tabMenu?.(paneId, path, x, y),
  editorPrefs: () => editorPrefs(),
  links: {
    notes: () => notes,
    exists: (target) => linkKeys.has(linkKey(target)),
    follow: followLink,
  },
  unlinkedOn: () => obsidianOn(appearance.value, "obsUnlinked"),
  linkMention: async (path, target) => {
    try {
      await buffers.flushAll();
      const r = await api.linkMention(path, target);
      if (!r.changed) toast("That mention isn't there any more.", "info", [], 2500);
    } catch (err) {
      toast(`Couldn't link it: ${(err as Error).message}`, "error");
    }
  },
  newNote: () => showNewNote(),
  extraKeys: () => [],
  confluence: {
    opened: (path) => void confluenceUi().then((c) => c.opened(path)),
    menu: (path, url, anchor) => {
      const r = anchor.getBoundingClientRect();
      void Promise.all([confluenceUi(), import("./ui/notemenu.ts")]).then(([c, m]) => m.showMenu(r.left, r.bottom + 4, c.menuItems(path, url), "Confluence"));
    },
  },
  calculator: (view, anchor) => void import("./ui/calculator.ts").then((m) => m.toggleCalculator(view, anchor)),
  dictate: {
    on: () => appearance.value.dictation,
    toggle: (view) => void dictationUi().then((d) => d.toggle(view)),
  },
});

// The dictation add-on (web/ui/dictation.ts, loaded on first use while its switch is on).
let whisperHere = false;
let dictationLoading: Promise<import("./ui/dictation.ts").DictationUi> | null = null;
function dictationUi(): Promise<import("./ui/dictation.ts").DictationUi> {
  dictationLoading ??= import("./ui/dictation.ts").then((m) => {
    const d = new m.DictationUi({
      buffers,
      viewFor: (path) => grid.viewFor(path),
      pathOf: (view) => pathOfView(view),
      openNote: (path) => openNote(path, false),
      whisperHere: () => whisperHere, // asked when used: the panel can be made before /api/info has answered
    });
    d.onActive((on) => grid.setDictating(on));
    return d;
  });
  dictationLoading.catch(() => (dictationLoading = null));
  return dictationLoading;
}
/** Speech a closed window hadn't finished turning into words (web/ui/dictqueue.ts): carry on. Nothing loads when there's none. */
function resumeDictation(): void {
  if (whisperHere && appearance.value.dictation && localStorage.getItem("notes-app:dictation-waiting:v1")) void dictationUi().then((d) => d.resume(), () => undefined);
}
function withDictation(run: (d: import("./ui/dictation.ts").DictationUi) => unknown): boolean {
  if (!appearance.value.dictation) {
    toast("Dictation is an add-on: switch it on in Appearance → Dictation.", "info", [], 4000);
    return true;
  }
  void dictationUi().then(run, () => toast("Dictation couldn't be loaded. Check the connection and try again.", "warn"));
  return true;
}

// Notes linked to Confluence pages (web/ui/confluence.ts, loaded the first time one is shown or linked).
let confluenceLoading: Promise<import("./ui/confluence.ts").ConfluenceUi> | null = null;
function confluenceUi(): Promise<import("./ui/confluence.ts").ConfluenceUi> {
  confluenceLoading ??= import("./ui/confluence.ts").then((m) => {
    const ui = new m.ConfluenceUi();
    ui.onStatus((st) => grid.confluenceStatus(st, m.STATE_LABEL[st.state]));
    return ui;
  });
  return confluenceLoading;
}
// Back in the window, or every couple of minutes: pull what changed in Confluence for the linked notes on show.
const pullLinked = () => {
  if (!confluenceLoading || document.hidden) return;
  void confluenceUi().then((c) => {
    for (const p of grid.linkedNotes()) c.opened(p, 60_000);
  });
};
window.addEventListener("focus", pullLinked);
setInterval(pullLinked, 120_000);

async function showNoteMenu(path: string, x: number, y: number): Promise<void> {
  const [m, c, dictation] = await Promise.all([import("./ui/notemenu.ts"), confluenceUi(), appearance.value.dictation ? dictationUi() : Promise.resolve(null)]);
  await m.noteMenu(path, x, y, {
    open: openNote,
    text: noteText,
    title: (p) => notes.find((n) => n.path === p)?.title ?? p,
    pinned: (p) => sidebar.isPinned(p),
    togglePin: (p) => sidebar.togglePin(p),
    create: (title, text) => void createNote(title, false, null, text),
    remove: (p) => void deleteNote(p),
    confluence: true,
    linkConfluence: (p) =>
      void noteText(p)
        .catch(() => "")
        .then((text) => {
          const body = text.replace(/^\uFEFF?---[\s\S]*?\n(?:---|\.\.\.)[ \t]*\n/, "").replace(/^\s*# .*\n?/, "");
          void c.linkDialog(p, extractTitle(text, p), !body.trim());
        }),
    confluenceMenu: (p, url) => c.menuItems(p, url),
    projectLog: appearance.value.dictation ? { items: (p, text) => (dictation ? dictation.logItems(p, text) : []) } : null,
  });
}

setObsidianHost({
  resolve: (target) => resolveLink(target, modeNotes()) ?? resolveLink(target, notes),
  read: noteText,
  searchTag: (tag) => {
    setSidebarOpen(true);
    sidebar.searchFor(`tag:${tag}`);
  },
  stats: (view) => obsidianApp?.countSoon(view),
});

/** IDE quick open: the mode's files by their path in the mode, outside folders' as "<folder name>/…". */
function switcherFiles(): { meta: NoteMeta; shown: string }[] {
  const out = files.map((meta) => ({ meta, shown: pathInMode(meta.path) }));
  for (const meta of explorer?.outsideFiles() ?? []) {
    const cut = meta.path.indexOf("/");
    out.push({ meta, shown: `${explorer!.outsideName(meta.path.slice(1, cut)) ?? "Outside"}/${meta.path.slice(cut + 1)}` });
  }
  return out;
}

/** Ctrl+Shift+P: loads the palette the first time. Editor commands run in the editor that had the focus (or the active pane's). */
function showCommandPalette(): void {
  switcher.close(false);
  const focused = document.activeElement;
  const view = editorForTarget(focused)?.view ?? grid.activeView();
  void import("./ui/palette.ts").then((m) => {
    if (m.paletteOpen()) return m.closePalette();
    m.showCommandPalette(
      {
        view,
        restoreFocus: () => (focused instanceof HTMLElement && focused.isConnected ? focused.focus() : grid.focusActive()),
      },
      ["app.commandPalette"],
    );
  });
}

const switcher = new QuickSwitcher({
  notes: () => (ide.value ? files : modeNotes()),
  files: () => (ide.value ? switcherFiles() : null),
  prepare: async () => (ide.value && explorer ? explorer.loadAllOutside() : false),
  recent: () => nav.recent(),
  current: () => workspace.active.notePath,
  open: openNote,
  create: (title, toSide) => void createNote(title, toSide),
  cancel: () => grid.focusActive(),
});

// History, Trash and Settings load the first time they open: none is needed at start-up.
let historyDialog: import("./ui/history.ts").HistoryDialog | null = null;
async function showHistory(target: import("./ui/history.ts").HistoryTarget): Promise<void> {
  if (!historyDialog) {
    const { HistoryDialog } = await import("./ui/history.ts");
    historyDialog ??= new HistoryDialog({ onClosed: () => grid.focusActive() });
    root.append(historyDialog.el);
  }
  await historyDialog.show(target);
}

let trashDialog: import("./ui/trash.ts").TrashDialog | null = null;
async function showTrash(): Promise<void> {
  if (!trashDialog) {
    const { TrashDialog } = await import("./ui/trash.ts");
    trashDialog ??= new TrashDialog({
      onRestored: (path) => void refreshNotes().then(() => openNote(path, false)),
      onClosed: () => grid.focusActive(),
      mode: () => mode.value,
    });
    root.append(trashDialog.el);
  }
  await trashDialog.show();
}

/** Jama hover previews: set up on the server (address, client ID, secret) and wanted on this device. */
let jamaReady = false;
function applyJamaPreview(): void {
  setJamaPreview(jamaReady && appearance.value.jamaPreview ? api.jamaItem : null);
}

let settingsDialog: import("./ui/settings.ts").SettingsDialog | null = null;
async function showSettings(): Promise<void> {
  if (!settingsDialog) {
    const { SettingsDialog } = await import("./ui/settings.ts");
    settingsDialog ??= makeSettings(SettingsDialog);
    root.append(settingsDialog.el);
  }
  await settingsDialog.show();
}
const makeSettings = (SettingsDialog: typeof import("./ui/settings.ts").SettingsDialog) => new SettingsDialog({
  onClosed: () => {
    grid.focusActive();
    // The Jama address may have changed: re-link without a reload.
    void api.info().then((i) => {
      setJamaUrl(i.jamaUrl ?? "");
      jamaReady = i.jamaPreview === true;
      applyJamaPreview();
      jamaReader?.settingsChanged();
      grid.notesChanged(); // redraws links in every pane
    }, () => undefined);
  },
  beforeApply: () => buffers.flushAll(),
  openKeyboard: () => void openKeyboard(),
  device: {
    performance: () => appearance.value.performance,
    setPerformance: (on) => appearance.set({ performance: on }),
    jamaPreview: () => appearance.value.jamaPreview,
    setJamaPreview: (on) => appearance.set({ jamaPreview: on }),
    jamaReader: () => appearance.value.jamaReader,
    setJamaReader: (on) => appearance.set({ jamaReader: on }),
    tabSizes: TAB_SIZES,
    tabSize: () => appearance.value.tabSize,
    setTabSize: (n) => appearance.set({ tabSize: n }),
    bulletTab: () => appearance.value.bulletTab,
    setBulletTab: (on) => appearance.set({ bulletTab: on }),
    ideLevels: IDE_LEVELS,
    ideLevel: () => appearance.value.ideLevel,
    setIdeLevel: (level) => appearance.set({ ideLevel: level }),
    languageServersHere: () => lspAvailable,
    testRun: {
      script: () => appearance.value.testScript,
      repos: () => appearance.value.testRepos,
      prefixes: () => appearance.value.testPrefixes,
      set: (patch) => appearance.set(patch),
      here: () => terminalAvailable,
    },
    openDiagnostics: () => void openDiagnostics(),
  },
});

/** Settings → Diagnostics: loaded the first time it opens. */
let diagnosticsDialog: import("./ui/diagnostics.ts").DiagnosticsDialog | null = null;
async function openDiagnostics(): Promise<void> {
  if (!diagnosticsDialog) {
    const { DiagnosticsDialog } = await import("./ui/diagnostics.ts");
    diagnosticsDialog = new DiagnosticsDialog({
      facts: () => ({
        openPanes: workspace.state.panes.length,
        openBuffers: buffers.all().length,
        largestOpenChars: Math.max(0, ...buffers.all().map((b) => b.doc.length)),
        performanceMode: appearance.value.performance,
      }),
      onClosed: () => (settingsDialog?.isOpen ? undefined : grid.focusActive()),
    });
    root.append(diagnosticsDialog.el);
  }
  diagnosticsDialog.show();
}

/** Settings → Keyboard shortcuts: its code loads the first time it opens. */
let keyboardDialog: import("./ui/keyboard.ts").KeyboardDialog | null = null;
async function openKeyboard(): Promise<void> {
  if (!keyboardDialog) {
    const { KeyboardDialog } = await import("./ui/keyboard.ts");
    keyboardDialog = new KeyboardDialog({ onClosed: () => (settingsDialog?.isOpen ? undefined : grid.focusActive()) });
    root.append(keyboardDialog.el);
  }
  keyboardDialog.show();
}

const statusbar = new StatusBar({ syncNow: () => void syncNow(), setLayout: (l) => workspace.setLayout(l) });
const banner = new ConflictBanner(compareConflict, (path) => notes.find((n) => n.path === path)?.title);
// Shown at the top left only while the note list is hidden (the list's own button hides it).
const sidebarToggle = h("button", {
  class: "icon-btn sidebar-toggle",
  title: "Show the note list",
  "aria-label": "Show the note list",
  html: icons.sidebar,
  onclick: () => setSidebarOpen(!sidebarOpen()),
});
// --- terminal panel (desktop only; its code and xterm.js load on first use) ---
const terminalHost = h("section", { class: "terminal-host", hidden: true, "aria-label": "Terminal" });
const terminalBtn = h("button", {
  class: "icon-btn terminal-btn",
  title: "Terminal (Ctrl+`)",
  "aria-label": "Terminal",
  "aria-pressed": "false",
  hidden: true,
  html: icons.terminal,
  onclick: () => void toggleTerminal(),
});
let terminalAvailable = false;
let terminalPanel: import("./ui/terminal.ts").TerminalPanel | null = null;
let terminalLoading: Promise<import("./ui/terminal.ts").TerminalPanel> | null = null;
function loadTerminal(): Promise<import("./ui/terminal.ts").TerminalPanel> {
  terminalLoading ??= import("./ui/terminal.ts").then(({ TerminalPanel }) => {
    terminalPanel = new TerminalPanel(terminalHost, {
      activePath: () => workspace.active.notePath,
      onHidden: () => grid.focusActive(),
    });
    new MutationObserver(() => terminalBtn.setAttribute("aria-pressed", String(!terminalHost.hidden))).observe(terminalHost, { attributes: true, attributeFilter: ["hidden"] });
    return terminalPanel;
  });
  return terminalLoading;
}
/** Ctrl+`: show and focus the terminal; from inside it, hide it. */
async function toggleTerminal(): Promise<void> {
  if (!terminalAvailable) return;
  const panel = await loadTerminal();
  if (!panel.visible) await panel.show();
  else if (panel.hasFocus()) panel.hide();
  else panel.focus();
}
/** Was the panel open last time? (Read here so the terminal code isn't loaded to find out.) */
function terminalWasOpen(): boolean {
  try {
    return (JSON.parse(localStorage.getItem("notes-app:terminal:v1") ?? "{}") as { open?: boolean }).open === true;
  } catch {
    return false;
  }
}

// --- music player (a desktop-only add-on, switched on in Appearance; its code loads only then) ---
const musicSlots = {
  sidebar: h("div", { class: "music-slot music-slot-sidebar", hidden: true }),
  statusbar: h("div", { class: "music-slot music-slot-statusbar", hidden: true }),
  bottom: h("div", { class: "music-slot music-slot-bottom", hidden: true }),
};
const musicBtn = h("button", {
  class: "icon-btn music-btn",
  title: "Music library",
  "aria-label": "Music library",
  "aria-pressed": "false",
  hidden: true,
  html: icons.music,
  onclick: () => void toggleMusic(),
});
let musicAvailable = false;
let musicAddon: import("./ui/music.ts").MusicAddon | null = null;
let musicLoading: Promise<import("./ui/music.ts").MusicAddon> | null = null;
function musicOn(): boolean {
  return musicAvailable && appearance.value.music;
}
function loadMusic(): Promise<import("./ui/music.ts").MusicAddon> {
  musicLoading ??= import("./ui/music.ts").then(({ MusicAddon }) => {
    const addon = new MusicAddon({
      slots: musicSlots,
      host: main,
      prefs: appearance.value,
      setPrefs: (p) => appearance.set(p),
      onViewClosed: () => grid.focusActive(),
    });
    new MutationObserver(() => {
      musicBtn.setAttribute("aria-pressed", String(!addon.view.el.hidden));
      if (!addon.view.el.hidden) {
        podcastAddon?.view.close(); // one over the panes at a time
        bookAddon?.view.close();
      }
    }).observe(addon.view.el, { attributes: true, attributeFilter: ["hidden"] });
    musicAddon = addon;
    pauseWhenTurnedDown(addon.player.audio, () => appearance.value.pauseAtZeroVolume, () => addon.player.audio.pause());
    addon.player.onChange((kind) => {
      if (kind !== "state") return;
      if (addon.player.playing) {
        lastAudio = "music";
        podcastAddon?.player.pause(); // one thing playing at a time
        bookAddon?.player.pause();
      }
      syncGlobalKeys();
      syncVolumeWatch();
    });
    syncGlobalKeys();
    return addon;
  });
  return musicLoading;
}
async function toggleMusic(): Promise<void> {
  if (musicOn()) (await loadMusic()).toggleView();
}
/** Ctrl+M: the music library, whatever is showing; the add-on is switched on first if it's off. */
function openMusic(): boolean {
  if (!musicAvailable) return false;
  if (!appearance.value.music) appearance.set({ music: true }); // applyMusic() runs and loads it
  void loadMusic().then((m) => m.view.open());
  return true;
}
/** The add-on was switched on or off (or the server says it can't be used here). */
function applyMusic(): void {
  musicBtn.hidden = !musicOn();
  if (musicOn()) void loadMusic();
  else if (musicAddon) {
    musicAddon.dispose();
    musicAddon = null;
    musicLoading = null;
    syncGlobalKeys();
  }
}
statusbar.el.prepend(musicBtn, musicSlots.statusbar);

// --- podcast player (a desktop-only add-on, like the music player; its code loads only when it's on) ---
const podcastSlots = {
  sidebar: h("div", { class: "music-slot pod-slot pod-slot-sidebar", hidden: true }),
  statusbar: h("div", { class: "music-slot pod-slot pod-slot-statusbar", hidden: true }),
  bottom: h("div", { class: "music-slot pod-slot pod-slot-bottom", hidden: true }),
};
const podcastBtn = h("button", {
  class: "icon-btn podcast-btn",
  title: "Podcasts",
  "aria-label": "Podcasts",
  "aria-pressed": "false",
  hidden: true,
  html: icons.podcast,
  onclick: () => void togglePodcasts(),
});
let podcastsAvailable = false;
let podcastAddon: import("./ui/podcasts.ts").PodcastAddon | null = null;
let podcastLoading: Promise<import("./ui/podcasts.ts").PodcastAddon> | null = null;
/** Which played last: F8 and the other music keys work that one. */
let lastAudio: "music" | "podcast" | "book" = "music";
function podcastsOn(): boolean {
  return podcastsAvailable && appearance.value.podcasts;
}
function loadPodcasts(): Promise<import("./ui/podcasts.ts").PodcastAddon> {
  podcastLoading ??= import("./ui/podcasts.ts").then(({ PodcastAddon }) => {
    const addon = new PodcastAddon({
      slots: podcastSlots,
      host: main,
      prefs: appearance.value,
      setPrefs: (p) => appearance.set(p),
      onViewClosed: () => grid.focusActive(),
      onViewOpened: () => (musicAddon?.view.close(), bookAddon?.view.close()),
    });
    new MutationObserver(() => podcastBtn.setAttribute("aria-pressed", String(!addon.view.el.hidden))).observe(addon.view.el, { attributes: true, attributeFilter: ["hidden"] });
    podcastAddon = addon;
    pauseWhenTurnedDown(addon.player.audio, () => appearance.value.pauseAtZeroVolume, () => addon.player.pause());
    addon.player.onChange((kind) => {
      if (kind !== "state") return;
      if (addon.player.playing) {
        lastAudio = "podcast";
        musicAddon?.player.audio.pause();
        bookAddon?.player.pause();
      }
      syncGlobalKeys();
      syncVolumeWatch();
    });
    syncGlobalKeys();
    return addon;
  });
  return podcastLoading;
}
async function togglePodcasts(): Promise<void> {
  if (podcastsOn()) (await loadPodcasts()).toggleView();
}
/** Podcasts: open, whatever is showing; the add-on is switched on first if it's off. */
function openPodcasts(): boolean {
  if (!podcastsAvailable) return false;
  if (!appearance.value.podcasts) appearance.set({ podcasts: true });
  void loadPodcasts().then((p) => p.view.open());
  return true;
}
function applyPodcasts(): void {
  podcastBtn.hidden = !podcastsOn();
  if (podcastsOn()) void loadPodcasts();
  else if (podcastAddon) {
    podcastAddon.dispose();
    podcastAddon = null;
    podcastLoading = null;
    syncGlobalKeys();
  }
}
musicSlots.statusbar.after(podcastBtn, podcastSlots.statusbar);

// --- audiobook player (a desktop-only add-on, like the podcast player; its code loads only when it's on) ---
const bookSlots = {
  sidebar: h("div", { class: "music-slot book-slot-sidebar", hidden: true }),
  statusbar: h("div", { class: "music-slot book-slot-statusbar", hidden: true }),
  bottom: h("div", { class: "music-slot book-slot-bottom", hidden: true }),
};
const bookBtn = h("button", {
  class: "icon-btn audiobook-btn",
  title: "Audiobooks",
  "aria-label": "Audiobooks",
  "aria-pressed": "false",
  hidden: true,
  html: icons.book,
  onclick: () => void toggleBooks(),
});
let booksAvailable = false;
let bookAddon: import("./ui/audiobooks.ts").AudiobookAddon | null = null;
let bookLoading: Promise<import("./ui/audiobooks.ts").AudiobookAddon> | null = null;
function booksOn(): boolean {
  return booksAvailable && appearance.value.audiobooks;
}
function loadBooks(): Promise<import("./ui/audiobooks.ts").AudiobookAddon> {
  bookLoading ??= import("./ui/audiobooks.ts").then(({ AudiobookAddon }) => {
    const addon = new AudiobookAddon({
      slots: bookSlots,
      host: main,
      prefs: appearance.value,
      setPrefs: (p) => appearance.set(p),
      onViewClosed: () => grid.focusActive(),
      onViewOpened: () => (musicAddon?.view.close(), podcastAddon?.view.close()),
    });
    new MutationObserver(() => bookBtn.setAttribute("aria-pressed", String(!addon.view.el.hidden))).observe(addon.view.el, { attributes: true, attributeFilter: ["hidden"] });
    bookAddon = addon;
    pauseWhenTurnedDown(addon.player.audio, () => appearance.value.pauseAtZeroVolume, () => addon.player.pause());
    addon.player.onChange((kind) => {
      if (kind !== "state") return;
      if (addon.player.playing) {
        lastAudio = "book";
        musicAddon?.player.audio.pause(); // one thing playing at a time
        podcastAddon?.player.pause();
      }
      syncGlobalKeys();
      syncVolumeWatch();
    });
    syncGlobalKeys();
    return addon;
  });
  return bookLoading;
}
async function toggleBooks(): Promise<void> {
  if (booksOn()) (await loadBooks()).toggleView();
}
function applyBooks(): void {
  bookBtn.hidden = !booksOn();
  if (booksOn()) void loadBooks();
  else if (bookAddon) {
    bookAddon.dispose();
    bookAddon = null;
    bookLoading = null;
    syncGlobalKeys();
  }
}
// To the right of the podcast button (and of its bar, when that's in the status bar).
podcastSlots.statusbar.after(bookBtn, bookSlots.statusbar);

// --- image viewer (an add-on, switched on in Appearance; off = no listener and none of its code) ---
let imageViewer: import("./ui/imageviewer.ts").ImageViewer | null = null;
let imageViewerLoading: Promise<import("./ui/imageviewer.ts").ImageViewer> | null = null;
function loadImageViewer(): Promise<import("./ui/imageviewer.ts").ImageViewer> {
  imageViewerLoading ??= import("./ui/imageviewer.ts").then((m) => (imageViewer = new m.ImageViewer(() => grid.focusActive())));
  imageViewerLoading.catch(() => (imageViewerLoading = null)); // offline before it was ever loaded: try again later
  return imageViewerLoading;
}
/** Once the app has nothing better to do (an add-on's code, fetched ahead of its first use). */
function whenIdle(run: () => void): void {
  if ("requestIdleCallback" in window) requestIdleCallback(run, { timeout: 3000 });
  else setTimeout(run, 500);
}
/** A plain left click on a picture in a note opens it in the viewer. */
function imageClicked(e: MouseEvent): void {
  if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
  const img = e.target;
  if (!(img instanceof HTMLImageElement) || !img.closest(".cm-image")) return;
  loadImageViewer().then(
    (v) => {
      if (appearance.value.imageViewer && img.isConnected) v.openFromImage(img, imagesAround(img));
    },
    () => toast("The image viewer couldn't be loaded. Check the connection and try again.", "warn"),
  );
}
/** The add-on was switched on or off. */
function applyImageViewer(): void {
  if (appearance.value.imageViewer) {
    grid.el.addEventListener("click", imageClicked);
    // Fetched once the app is idle, so the first click opens at once (and it works offline later).
    whenIdle(() => appearance.value.imageViewer && loadImageViewer().catch(() => undefined));
  } else {
    grid.el.removeEventListener("click", imageClicked);
    imageViewer?.dispose();
    imageViewer = null;
    imageViewerLoading = null;
  }
}

// --- Jama reader (an add-on, switched on in Appearance; off = none of its code is loaded). Everything
// it adds (its panel, its status bar button, what Ctrl+click on an ID does) it adds itself once loaded. ---
type JamaReaderAddon = import("./ui/jamareader.ts").JamaReaderAddon;
let jamaReader: JamaReaderAddon | null = null;
let jamaLoading: Promise<JamaReaderAddon> | null = null;
function loadJama(): Promise<JamaReaderAddon> {
  jamaLoading ??= import("./ui/jamareader.ts")
    .then((m) =>
      m.createJamaReader({
        root,
        bar: statusbar.el,
        work: () => mode.value === "work",
        toWork: () => mode.set("work"),
        jamaUrl,
        ready: () => jamaReady,
        performance: () => appearance.value.performance,
        ids: JAMA_ID,
        hook: setJamaReader,
        editor: () => (currentView() === "editor" ? grid.activeView() : null),
        openSettings: () => void showSettings(),
        focusEditor: () => grid.focusActive(),
        relayout: () => requestAnimationFrame(() => grid.remeasure()),
      }),
    )
    .then((a) => {
      // Switched off again while it loaded.
      if (appearance.value.jamaReader) return (jamaReader = a);
      a.dispose();
      throw new Error("off");
    });
  jamaLoading.catch(() => (jamaLoading = null)); // off, or offline before it was ever loaded: try again later
  return jamaLoading;
}
/** The add-on was switched on or off. */
function applyJamaReader(): void {
  if (appearance.value.jamaReader) {
    // Fetched once the app is idle, so the first Ctrl+click on an ID opens at once. Offline: again when the network is back.
    whenIdle(() => appearance.value.jamaReader && void loadJama().catch(() => window.addEventListener("online", applyJamaReader, { once: true })));
  } else if (jamaReader) {
    jamaReader.dispose();
    jamaReader = null;
    jamaLoading = null; // (still loading: it finds itself switched off when it arrives, and goes)
  }
}
/**
 * The player the music keys (F8, F9, F7, volume) work: the one that played last,
 * else whichever add-on is on.
 */
function keyPlayer(): "music" | "podcast" | "book" | null {
  if (lastAudio === "book" && bookAddon) return "book";
  if (lastAudio === "podcast" && podcastAddon) return "podcast";
  if (musicAddon) return "music";
  return podcastAddon ? "podcast" : bookAddon ? "book" : null;
}
/** The podcast or audiobook player, when the keys work that one (they skip back and forward where music changes song). */
function talkPlayer(): NonNullable<typeof podcastAddon | typeof bookAddon>["player"] | undefined {
  const which = keyPlayer();
  return which === "book" ? bookAddon?.player : which === "podcast" ? podcastAddon?.player : undefined;
}
function mediaKey(what: "play" | "next" | "prev"): boolean {
  const p = talkPlayer();
  if (p) {
    if (what === "play") p.toggle();
    else p.skip(what === "next" ? p.forward : -p.back);
    return true;
  }
  if (!musicAddon) return false;
  if (what === "play") musicAddon.player.toggle();
  else if (what === "next") musicAddon.player.next();
  else musicAddon.player.prev();
  return true;
}

// System-wide music keys (Windows, Appearance → "Music keys work in other programs
// too"). Each window with the player tells the server its keys and whether it's
// playing; the server gives the presses to one window (server/hotkeys.ts).
let globalKeysAvailable = false;
function anyPlaying(): boolean {
  return (musicAddon?.player.playing ?? false) || (podcastAddon?.player.playing ?? false) || (bookAddon?.player.playing ?? false);
}
/** By the names the server knows them by; here they're "app.musicPlay" and so on. */
const MUSIC_KEYS = ["musicPlay", "musicNext", "musicPrev", "musicVolumeDown", "musicVolumeUp"];
let globalKeysSent = "";
let globalKeysTimer: ReturnType<typeof setTimeout> | null = null;
let takenSaid = "";
/** `claim`: ask again even if nothing changed (this window was used last, or the server restarted). */
function syncGlobalKeys(claim = false): void {
  if (!globalKeysAvailable) return;
  if (globalKeysTimer) clearTimeout(globalKeysTimer);
  const wasClaim = claim;
  globalKeysTimer = setTimeout(() => {
    globalKeysTimer = null;
    const want = ((musicAddon !== null && musicOn()) || (podcastAddon !== null && podcastsOn()) || (bookAddon !== null && booksOn())) && appearance.value.musicGlobalKeys && !keysSuspended();
    const keys: Record<string, string> = {};
    if (want) {
      for (const id of MUSIC_KEYS) {
        const k = keysFor(`app.${id}`).find((s) => !s.includes(" ")); // chords can't be system-wide
        if (k) keys[id] = k;
      }
    }
    const playing = anyPlaying();
    const payload = JSON.stringify([keys, playing]);
    if (payload === globalKeysSent && !wasClaim) return;
    globalKeysSent = payload;
    api.musicKeys(WINDOW_ID, keys, playing, wasClaim).then(
      (r) => {
        const taken = r.active ? r.taken : [];
        const said = taken.join();
        if (taken.length && said !== takenSaid) {
          const names = taken.map((c) => formatSequence(keys[c] ?? "")).join(", ");
          toast(`${names} ${taken.length > 1 ? "are" : "is"} already used by another program, so ${taken.length > 1 ? "they only work" : "it only works"} while Notes is in front.`, "warn", [], 8000);
        }
        takenSaid = said;
      },
      () => (globalKeysSent = ""), // try again next time
    );
  }, 50);
}
onKeysChanged(() => syncGlobalKeys());

// "Pause when the volume is turned to 0" for the computer's volume: while this window is
// playing, the server watches it and says when it goes silent (web/pauseatzero.ts; the
// players' own volume is handled where they load).
let systemVolumeAvailable = false;
const systemSilence = new SystemSilence();
let volumeWatching = false;
let volumeWatchTimer: ReturnType<typeof setTimeout> | null = null;
/** `again`: the server restarted, so ask again if this window is watching. */
function syncVolumeWatch(again = false): void {
  if (!systemVolumeAvailable) return;
  if (volumeWatchTimer) clearTimeout(volumeWatchTimer);
  // A short wait, so the pause and play between songs don't stop and start the watching.
  volumeWatchTimer = setTimeout(() => {
    volumeWatchTimer = null;
    const want = appearance.value.pauseAtZeroVolume && anyPlaying();
    if (want === volumeWatching && !(again && want)) return;
    volumeWatching = want;
    if (want) systemSilence.start();
    else systemSilence.stop();
    api.systemVolume(WINDOW_ID, want).then(
      (r) => {
        if (!r.available) systemVolumeAvailable = false;
        else if (want && volumeWatching) systemSilence.answered(r.silent);
      },
      () => {
        // Try again on the next change.
        if (volumeWatching === want) volumeWatching = !want;
        if (want) systemSilence.stop();
      },
    );
  }, 300);
}
onSuspend(() => syncGlobalKeys()); // recording a shortcut in Settings: let F8 and friends through
window.addEventListener("focus", () => syncGlobalKeys(true)); // the window used last gets the keys (unless another is playing)
let volumeHintTimer: ReturnType<typeof setTimeout> | null = null;
/** The volume keys: up or down, shown for a moment in the status bar. */
function musicVolume(by: number): boolean {
  const player = talkPlayer() ?? musicAddon?.player;
  if (!player) return false;
  statusbar.hint(`Volume ${player.nudgeVolume(by)}%`);
  if (volumeHintTimer) clearTimeout(volumeHintTimer);
  volumeHintTimer = setTimeout(() => statusbar.hint(null), 1200);
  return true;
}

statusbar.el.append(terminalBtn);

const resizer = h("div", { class: "resizer", role: "separator", "aria-orientation": "vertical", title: "Drag to resize" });
const scrim = h("div", { class: "scrim", onclick: () => setSidebarOpen(false) });
const topbar = new TopBar(appearance, { goto: () => switcher.show(), settings: () => void showSettings(), ide, view });
topbar.el.prepend(sidebarToggle);
setSmoothScrolling(appearance.value.smoothScroll);
/** Appearance → App icon: the tab's icon, and the app window's (taskbar, title bar, dock). */
function applyAppIcon(a: Appearance, changed: boolean): void {
  const icon = iconFile(a.appIcon, a.iconHue);
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (link) link.href = icon === APP_ICONS[0] ? "/icon-32.png" : `/icons/${icon}-32.png`;
  // The window starts with the default icon (its own): only another one needs saying at start.
  if (changed || icon !== APP_ICONS[0]) setWindowIcon(icon);
}
applyAppIcon(appearance.value, false);
appearance.onChange((a, changed) => {
  if (changed.includes("smoothScroll")) setSmoothScrolling(a.smoothScroll);
  if (changed.includes("appIcon") || changed.includes("iconHue")) applyAppIcon(a, true);
  if (changed.includes("jamaPreview")) {
    applyJamaPreview();
    grid.notesChanged();
  }
  terminalPanel?.retheme();
  if (changed.includes("musicGlobalKeys")) syncGlobalKeys();
  if (changed.includes("pauseAtZeroVolume")) syncVolumeWatch();
  if (changed.includes("music")) applyMusic();
  else if (musicAddon && changed.some((k) => k.startsWith("music"))) musicAddon.applyPrefs(a);
  if (changed.includes("podcasts")) applyPodcasts();
  else if (podcastAddon && changed.some((k) => k.startsWith("podcast"))) podcastAddon.applyPrefs(a);
  if (changed.includes("audiobooks")) applyBooks();
  else if (bookAddon && changed.some((k) => k.startsWith("audiobook"))) bookAddon.applyPrefs(a);
  if (changed.includes("imageViewer")) applyImageViewer();
  if (changed.includes("jamaReader")) applyJamaReader();
  if (changed.includes("ideLevel") || changed.includes("performance")) applyIdePro();
  if (changed.includes("dictation")) {
    if (!a.dictation) void dictationLoading?.then((d) => d.stop());
    else resumeDictation();
    grid.redrawHeaders();
  }
  const obsidian = changed.some((k) => k === "obsidian" || k.startsWith("obs"));
  if (obsidian || changed.some((k) => k === "lineNumbers" || k === "activeLine" || k === "spellcheck" || k === "closeBrackets" || k === "tabSize" || k === "bulletTab" || k === "underscoreRules" || k === "highlights" || k.startsWith("hl") || k === "minimap" || k === "performance")) {
    grid.applyEditorPrefs(editorPrefs(a));
  }
  if (obsidian) {
    applyObsidian();
    grid.notesChanged(); // unlinked mentions on or off
  }
  // Fonts and sizes change line heights: let the editors re-measure.
  requestAnimationFrame(() => grid.remeasure());
});
applyObsidian();
applyImageViewer();
const main = h("main", { class: "main" }, topbar.el, banner.el, grid.el, ideBottom, viewerHost, terminalHost, musicSlots.bottom, podcastSlots.bottom, bookSlots.bottom, statusbar.el);
sidebar.el.querySelector(".sidebar-foot")?.before(musicSlots.sidebar, podcastSlots.sidebar, bookSlots.sidebar);
const root = h("div", { class: "app" }, sidebar.el, resizer, scrim, main, switcher.el);

function showNewNote(): void {
  showEditor();
  pendingTemplate = null;
  setSidebarOpen(true);
  sidebar.showNew();
}

const narrowQuery = matchMedia("(max-width: 760px)");
function isNarrow(): boolean {
  return narrowQuery.matches;
}

/** On phones the sidebar is an overlay with its own, unpersisted open state. */
let narrowSidebarOpen = false;
function setSidebarOpen(open: boolean): void {
  if (isNarrow()) {
    narrowSidebarOpen = open;
    applyChrome();
  } else {
    workspace.setSidebar({ sidebarCollapsed: !open });
  }
}
function sidebarOpen(): boolean {
  return isNarrow() ? narrowSidebarOpen : !workspace.state.sidebarCollapsed;
}

function applyChrome(): void {
  const s = workspace.state;
  root.style.setProperty("--sidebar-w", `${s.sidebarWidth}px`);
  root.classList.toggle("sidebar-collapsed", isNarrow() ? !narrowSidebarOpen : s.sidebarCollapsed);
  root.classList.toggle("narrow", isNarrow());
  statusbar.setLayout(s.layout);
}
narrowQuery.addEventListener("change", () => {
  narrowSidebarOpen = !workspace.active.notePath;
  applyChrome();
});

workspace.onChange((s, structural) => {
  applyChrome();
  obsidianApp?.track();
  obsidianApp?.countSoon(null);
  if (structural) {
    grid.render();
    sidebar.setActivePath(workspace.active.notePath);
    explorer?.setActivePath(workspace.active.notePath);
    idePro?.activeChanged();
  }
});

// Drag to resize the sidebar.
resizer.addEventListener("pointerdown", (e) => {
  resizer.setPointerCapture(e.pointerId);
  root.classList.add("resizing");
  const move = (ev: PointerEvent) => {
    root.style.setProperty("--sidebar-w", `${Math.min(600, Math.max(180, ev.clientX))}px`);
  };
  const up = (ev: PointerEvent) => {
    resizer.removeEventListener("pointermove", move);
    root.classList.remove("resizing");
    workspace.setSidebar({ sidebarWidth: Math.min(600, Math.max(180, ev.clientX)) });
  };
  resizer.addEventListener("pointermove", move);
  resizer.addEventListener("pointerup", up, { once: true });
});

// --- keyboard ----------------------------------------------------------------

window.addEventListener(
  "keydown",
  (e) => {
    if (imageViewer?.isOpen) {
      // The viewer is over everything: keys go to it and nowhere else (reload and the dev tools still work).
      imageViewer.key(e);
      const browsers = /^F(5|11|12)$/.test(e.key) || ((e.ctrlKey || e.metaKey) && /^[ri]$/i.test(e.key));
      if (!browsers) e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    // A viewer mode is showing and the focus is in it (or nowhere): its keys first, then the app's.
    if (viewerShown && viewerKeyTarget(e.target) && viewerShown.key(e)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    if (e.key === "Escape" && topbar.panel.isOpen) {
      e.preventDefault();
      topbar.panel.close();
      return;
    }
    if (e.key === "Escape") {
      // Close whichever dialog is open, wherever the focus is.
      for (const d of [folderPicker, keyboardDialog, diagnosticsDialog, historyDialog, trashDialog, settingsDialog, diffDialog]) {
        if (d?.isOpen) {
          e.preventDefault();
          d.close();
          return;
        }
      }
      if (musicAddon?.view.isOpen) {
        // In the library, or one of its dialogs (song details, duplicates), their own keys decide:
        // a box with text clears, a dialog closes, else back a page, else close. Focus elsewhere: the same, from here.
        const t = e.target instanceof Element ? e.target : null;
        if (t && (musicAddon.view.el.contains(t) || t.closest(".dialog-backdrop"))) return;
        e.preventDefault();
        musicAddon.view.escape();
        return;
      }
      if (podcastAddon?.view.isOpen) {
        e.preventDefault();
        podcastAddon.view.escape(); // back a page, else close
        return;
      }
      if (bookAddon?.view.isOpen) {
        e.preventDefault();
        bookAddon.view.escape();
        return;
      }
      if (switcher.isOpen) {
        e.preventDefault();
        switcher.close(true);
        return;
      }
    }
  },
  { capture: true },
);

/** Keys belong to the viewer mode unless the focus is somewhere else in the app (a dialog, Go to, the music library). */
function viewerKeyTarget(t: EventTarget | null): boolean {
  if (!(t instanceof Element) || t === document.body || t === document.documentElement) return true;
  if (musicAddon?.view.isOpen || podcastAddon?.view.isOpen || bookAddon?.view.isOpen) return false;
  return viewerHost.contains(t) || viewerSide.contains(t) || topbar.slot.contains(t) || t.closest(".viewer-layer") !== null;
}

/** App shortcuts (Sublime-style defaults; all rebindable in Settings → Keyboard). */
const app = (id: string, label: string, keys: string[], run: () => boolean | void, mac?: string[]): KeyCommand => ({
  id: `app.${id}`,
  label,
  group: "App",
  scope: "app",
  keys,
  mac,
  run,
});
registerCommands([
  app("newNote", "New note", ["Mod-n", "Alt-n"], () => showNewNote()),
  app("quickOpen", "Go to note or file", ["Mod-p", "Mod-o"], () => (switcher.isOpen ? switcher.close(true) : switcher.show())),
  { ...app("commandPalette", "Command palette", ["Mod-Shift-p", "F1"], () => showCommandPalette()), inTerminal: true },
  app("search", "Search notes (IDE mode: find in files)", ["Mod-Shift-f"], () => {
    showEditor();
    if (ide.value) {
      // IDE mode: find in files, starting with the selected text.
      switcher.close(false);
      setSidebarOpen(true);
      const sel = document.activeElement?.closest(".cm-editor") ? getSelection()?.toString() : "";
      void loadIde().then(() => explorer?.showSearch(sel || undefined));
      return;
    }
    switcher.close(false);
    setSidebarOpen(true);
    sidebar.focusSearch();
  }),
  app("toggleSidebar", "Show or hide the sidebar", ["Mod-k Mod-b"], () => setSidebarOpen(!sidebarOpen())),
  app("toggleMode", "Switch Home / Work", ["Alt-m"], () => {
    mode.set(mode.value === "home" ? "work" : "home");
    toast(`${MODE_LABEL[mode.value]} notes`, "info", [], 1500);
  }),
  app("toggleIde", "Switch IDE mode on or off", [], () => topbar.ideBtn.click()),
  // IDE mode's sidebar from the keyboard; Escape there comes back to the editor.
  app("revealInTree", "Show the open file in the file tree (IDE mode)", ["Mod-Shift-e"], () => {
    if (!ide.value || !explorer) return false;
    setSidebarOpen(true);
    explorer.reveal(workspace.active.notePath);
    explorer.focusTree();
  }),
  app("showOutline", "Show the outline (IDE mode)", [], () => (ide.value && explorer ? (setSidebarOpen(true), explorer.setTab("outline")) : false)),
  app("showChanges", "Show changes (IDE mode)", [], () => (ide.value && explorer ? (setSidebarOpen(true), explorer.setTab("changes")) : false)),
  // RemoteVnV test runs (IDE mode, Work mode, in a testware file); elsewhere the keys pass through.
  app("testRun", "RemoteVnV: run the test at the cursor", ["Alt-t"], () => testRuns?.atCursor(false) ?? false),
  app("testRunWith", "RemoteVnV: run the test at the cursor, choosing the product and flags", ["Alt-Shift-t"], () => testRuns?.atCursor(true) ?? false),
  app("testRunAgain", "RemoteVnV: run the last test again", ["Alt-Shift-r"], () => testRuns?.again() ?? false),
  app("toggleImages", "Switch image viewer mode on or off", [], () => (viewersAvailable ? view.set(view.value === "images" ? "editor" : "images") : false)),
  app("togglePdf", "Switch PDF viewer mode on or off", [], () => (viewersAvailable ? view.set(view.value === "pdf" ? "editor" : "pdf") : false)),
  // IDE mode's Comprehensive level; without it these do nothing and the keys pass through.
  app("goToProjectSymbol", "Go to symbol in the project (IDE Comprehensive)", ["Mod-Shift-r"], () => proHooks.run?.("symbols", null) ?? false),
  app("showProblems", "Show or hide the Problems panel (IDE Comprehensive)", ["Mod-Alt-p"], () => proHooks.run?.("problems", null) ?? false),
  app("restartLanguageServers", "Restart language servers (IDE Comprehensive)", [], () => proHooks.run?.("restart", null) ?? false),
  app("languageServerLog", "Show the language server's log (IDE Comprehensive)", [], () => proHooks.run?.("log", null) ?? false),
  app("dailyNote", "Today's note", ["Alt-d"], () => openDailyNote()),
  app("newFromTemplate", "New note from template", [], () => withObsidian("obsTemplates", "Templates", (o) => void o.newFromTemplate())),
  app("newTemplate", "New template", [], () => withObsidian("obsTemplates", "Templates", (o) => void o.newTemplate())),
  app("randomNote", "Open a random note", [], () => withObsidian("obsRandom", "Random note", (o) => o.randomNote())),
  app("dictate", "Dictation: start or stop", ["Alt-Shift-d"], () => {
    const view = grid.activeView();
    if (!view || !isNotePath(pathOfView(view))) return false;
    return withDictation((d) => d.toggle(view));
  }),
  app("dictateNew", "Dictation: new note", [], () =>
    withDictation(async (d) => {
      const note = await api.create(`Dictation ${localDate(new Date())}`, mode.value);
      openNote(note.path, false);
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 75));
        const view = grid.viewFor(note.path);
        if (view) return d.start(note.path, view, view.state.doc.length, false);
      }
    }),
  ),
  app("dictateFile", "Dictation: transcribe a recording into this note", [], () => {
    const view = grid.activeView();
    if (!view || !isNotePath(pathOfView(view))) return false;
    return withDictation((d) => d.transcribeFile(view, pathOfView(view), false));
  }),
  app("dictationSetup", "Dictation: set up", [], () => withDictation((d) => d.setup())),
  app("togglePin", "Pin or unpin this note", ["Alt-p"], () => {
    const p = workspace.active.notePath;
    if (!p || !isNotePath(p)) return false;
    sidebar.togglePin(p);
    toast(sidebar.isPinned(p) ? "Pinned to the top of the list." : "Unpinned.", "info", [], 1500);
  }),
  app("navBack", "Go back (previous note)", ["Alt-ArrowLeft"], () => goNav(-1), ["Ctrl--"]),
  app("navForward", "Go forward", ["Alt-ArrowRight"], () => goNav(1), ["Ctrl-Shift--"]),
  app("openToSide", "Open this note to the side", ["Mod-\\"], () => workspace.openToSide(workspace.active.notePath)),
  ...[1, 2, 3, 4].map((n) =>
    app(`focusPane${n}`, `Go to pane ${n}`, [`Alt-${n}`], () => {
      workspace.focusIndex(n - 1);
      grid.focusActive();
    }),
  ),
  app("nextTab", "Next tab (IDE mode)", ["Mod-PageDown"], () => workspace.cycleTab(workspace.state.activePaneId, 1)),
  app("prevTab", "Previous tab (IDE mode)", ["Mod-PageUp"], () => workspace.cycleTab(workspace.state.activePaneId, -1)),
  app("closeTab", "Close tab (IDE mode)", ["Mod-F4"], () => {
    const p = workspace.active;
    if (!p.notePath) return false;
    workspace.closeTab(p.id, p.notePath);
    grid.focusActive();
  }),
  app("reopenTab", "Reopen the last closed tab (IDE mode)", ["Mod-Shift-t"], () => (ide.value ? workspace.reopenTab((p) => files.some((f) => f.path === p) || p.startsWith("@")) : false)),
  app("closePane", "Close pane", ["Alt-w"], () => {
    workspace.close(workspace.state.activePaneId);
    grid.focusActive();
  }),
  app("save", "Save now", ["Mod-s"], () => saveAll()), // also stops the browser's "Save page" dialog
  { ...app("settings", "Settings", ["Mod-,"], () => void showSettings()), inTerminal: true },
  app("keyboardShortcuts", "Keyboard shortcuts", ["Mod-k Mod-s"], () => void openKeyboard()),
  app("performanceMode", "Performance mode on or off", [], () => {
    appearance.set({ performance: !appearance.value.performance });
    toast(`Performance mode ${appearance.value.performance ? "on" : "off"}.`, "info", [], 1500);
  }),
  app("diagnostics", "Diagnostics", [], () => void openDiagnostics()),
  app("music", "Show or hide the music library", [], () => (musicOn() ? void toggleMusic() : false)),
  app("jamaReader", "Jama reader: show or hide (Work mode)", ["Alt-j"], () =>
    appearance.value.jamaReader ? void loadJama().then((a) => a.toggle(), () => toast("The Jama reader couldn't be loaded. Check the connection and try again.", "warn")) : false,
  ),
  { ...app("musicOpen", "Music: open the library", ["Ctrl-m"], openMusic), beforeEditor: true },
  // Music keys work everywhere but the terminal, editors included (F9 is also Sort lines there,
  // which it still is while the player is off).
  // With the podcast player playing (or played last), they play/pause it and skip back and forward.
  { ...app("musicPlay", "Music: play or pause", ["F8"], () => mediaKey("play")), beforeEditor: true },
  { ...app("musicNext", "Music: next song", ["F9"], () => mediaKey("next")), beforeEditor: true },
  { ...app("musicPrev", "Music: previous song", ["F7"], () => mediaKey("prev")), beforeEditor: true },
  app("podcasts", "Show or hide podcasts", [], () => (podcastsOn() ? void togglePodcasts() : false)),
  { ...app("podcastsOpen", "Podcasts: open", ["Ctrl-Shift-m"], openPodcasts), beforeEditor: true },
  app("podcastPlay", "Podcasts: play or pause", [], () => (podcastAddon ? podcastAddon.player.toggle() : false)),
  app("podcastBack", "Podcasts: skip back", [], () => (podcastAddon ? podcastAddon.player.skip(-podcastAddon.player.back) : false)),
  app("podcastForward", "Podcasts: skip forward", [], () => (podcastAddon ? podcastAddon.player.skip(podcastAddon.player.forward) : false)),
  app("audiobooks", "Show or hide audiobooks", [], () => (booksOn() ? void toggleBooks() : false)),
  app("audiobookPlay", "Audiobooks: play or pause", [], () => (bookAddon ? bookAddon.player.toggle() : false)),
  app("audiobookPrevChapter", "Audiobooks: previous chapter", [], () => (bookAddon ? bookAddon.player.prevChapter() : false)),
  app("audiobookNextChapter", "Audiobooks: next chapter", [], () => (bookAddon ? bookAddon.player.nextChapter() : false)),
  { ...app("musicVolumeDown", "Music: volume down", ["Ctrl-F7"], () => musicVolume(-0.025)), beforeEditor: true },
  { ...app("musicVolumeUp", "Music: volume up", ["Ctrl-F9"], () => musicVolume(0.025)), beforeEditor: true },
  { ...app("terminal", "Show or hide the terminal", ["Ctrl-`"], () => (terminalAvailable ? void toggleTerminal() : false), ["Ctrl-`"]), inTerminal: true },
  app("zoomIn", "Zoom in (note text)", ["Mod-=", "Mod-+", "Mod-Shift-="], () => appearance.zoomBy(0.1)),
  app("zoomOut", "Zoom out (note text)", ["Mod--"], () => appearance.zoomBy(-0.1)),
  app("zoomReset", "Reset zoom", ["Mod-0"], () => appearance.set({ zoom: 1 })),
  ...editorCommands,
]);
installKeys({
  editorFor: editorForTarget,
  chordHint: (text) => statusbar.hint(text),
});

// Show links as clickable while Ctrl/Cmd is held.
const setModHeld = (on: boolean) => root.classList.toggle("mod-held", on);
window.addEventListener("keydown", (e) => (e.key === "Control" || e.key === "Meta") && setModHeld(true));
window.addEventListener("keyup", (e) => (e.key === "Control" || e.key === "Meta") && setModHeld(false));
window.addEventListener("blur", () => setModHeld(false));

// --- server events -------------------------------------------------------------

let changesTimer: ReturnType<typeof setTimeout> | null = null;
/** What the next Changes refresh asks git again (null: everything). */
let changesScope: ChangesScope | null = { notes: false, ids: [] };
/** Refresh the Changes tab soon, asking git again only about `paths` (notes or "@id/…"); no paths: everything. */
function refreshChangesSoon(paths?: string[]): void {
  if (!paths) changesScope = null;
  else if (changesScope) {
    for (const p of paths) {
      const id = /^@([0-9a-f]{8})\//.exec(p)?.[1];
      if (!id) changesScope.notes = true;
      else if (!changesScope.ids.includes(id)) changesScope.ids.push(id);
    }
  }
  if (changesTimer) return;
  changesTimer = setTimeout(() => {
    changesTimer = null;
    const scope = changesScope ?? undefined;
    changesScope = { notes: false, ids: [] };
    void explorer?.refreshChanges(scope);
  }, 800);
}

let wasConnected = true;
const connectEvents = () => subscribe(
  (ev) => {
    switch (ev.type) {
      case "status":
        // A finished sync may have committed or pulled: code editors' change marks compare with HEAD again.
        if (ide.value && ev.status.lastSyncMs !== status?.lastSyncMs) refreshGitMarks();
        setStatus(ev.status);
        if (ide.value && explorer?.showingChanges) refreshChangesSoon([""]); // the notes folder (a sync)
        break;
      case "note-changed":
        void buffers.remoteChanged(ev.path, ev.hash);
        break;
      case "confluence":
        void confluenceUi().then((c) => c.update(ev.status));
        break;
      case "note-deleted":
        buffers.remoteDeleted(ev.path);
        break;
      case "notes-changed":
        if (!ev.changed || !patchNotes(ev.changed)) refreshNotesSoon();
        if (ide.value && explorer?.showingChanges) refreshChangesSoon(ev.changed?.map((m) => m.path));
        if (ev.changed) idePro?.filesChanged(ev.changed.map((m) => m.path));
        warmSoon();
        break;
      case "order-changed":
        void refreshOrder();
        break;
      case "music-changed":
        musicAddon?.libraryChanged(ev.version);
        break;
      case "music-genres":
        musicAddon?.view.genresChanged(ev.version);
        break;
      case "podcasts-changed":
        podcastAddon?.libraryChanged(ev.version);
        break;
      case "podcast-download":
        podcastAddon?.downloadProgress(ev.id, ev.got, ev.size);
        break;
      case "podcast-progress":
        podcastAddon?.progressFrom(ev.id, ev.state);
        break;
      case "audiobooks-changed":
        bookAddon?.libraryChanged(ev.version);
        break;
      case "audiobook-progress":
        bookAddon?.progressFrom(ev.id, ev.state);
        break;
      case "system-volume":
        // The computer's volume was turned to 0 or muted while this window was playing.
        if (systemSilence.event(ev.silent)) {
          musicAddon?.player.audio.pause();
          podcastAddon?.player.pause();
          bookAddon?.player.pause();
        }
        break;
      case "music-key":
        // A system-wide music key, pressed in any program (it works the podcast player when that played last).
        if ((musicAddon || podcastAddon || bookAddon) && MUSIC_KEYS.includes(ev.command)) allCommands().find((c) => c.id === `app.${ev.command}`)?.run();
        break;
      case "reconfigured":
        // Another folder or sync setup: save what's open, then start fresh.
        void buffers.flushAll().finally(() => location.reload());
        break;
    }
  },
  (connected) => {
    statusbar.setConnected(connected);
    if (connected) {
      syncGlobalKeys(true); // a restarted server has forgotten the claim
      syncVolumeWatch(true); // and what it was watching
    }
    if (connected && !wasConnected) {
      // Catch up on anything missed while disconnected.
      void refreshNotes();
      void refreshOrder();
      void buffers.revalidate();
      for (const b of buffers.all()) if (b.dirty) buffers.scheduleSave(b, 0);
    }
    wasConnected = connected;
  },
);

buffers.on("deleted", (path) => {
  const title = notes.find((n) => n.path === path)?.title ?? path;
  workspace.noteGone(path);
  toast(`"${title}" was deleted on another device or outside the app.`, "warn");
});
buffers.on("conflictCopy", (path, copy) => {
  toast("This note changed somewhere else while you were editing. Your text was kept; the other version was saved as a copy.", "warn", [
    { label: "Compare", run: () => compareConflict(copy) },
  ], 12_000);
  void path;
});
let lastErrorToast = 0;
buffers.on("error", (msg) => {
  statusbar.setSaveError(msg);
  if (Date.now() - lastErrorToast > 15_000) {
    lastErrorToast = Date.now();
    toast(`${msg}. Your text is kept and will be saved when possible.`, "error");
  }
});
buffers.on("changed", () => {
  if (!buffers.all().some((b) => b.lastError)) statusbar.setSaveError(null);
  statusbar.setSavedOffline(buffers.savedOffline);
});
// No connection: quietly keep the text in this browser (no toast, nothing to click).
buffers.on("offline", () => statusbar.setSavedOffline(true));
// Back online: save what's waiting now, and ask the server to sync.
window.addEventListener("online", () => {
  buffers.retryNow();
  void api.focus().catch(() => undefined);
});

/** Ctrl/Cmd+S: keep a copy in this browser at once, then save to the server (works offline too). */
function saveAll(): void {
  buffers.stashNow();
  void buffers.flushAll();
}

window.addEventListener("focus", () => void api.focus().catch(() => undefined));
window.addEventListener("beforeunload", (e) => {
  if (!buffers.hasUnsaved()) return;
  buffers.saveOnUnload();
  // Unsaved text is kept in this browser and saved next time; only warn if that failed.
  if (!buffers.stashNow()) e.preventDefault();
});
// Phones close pages without "beforeunload", and a closing page's request carries at most 64 KB: keep the text here too.
window.addEventListener("pagehide", () => {
  if (!buffers.hasUnsaved()) return;
  buffers.stashNow();
  buffers.saveOnUnload();
});

// --- boot ----------------------------------------------------------------------

async function boot(): Promise<void> {
  const placeholder = document.getElementById("app")!;
  let info;
  // A server that has just started answers 503 until the notes folder is open (up to ~20 s on the first sync).
  for (let waited = 0; ; waited += 500) {
    try {
      info = await api.info();
      break;
    } catch (err) {
      if (err instanceof ApiError && err.status === 503 && waited < 30_000) {
        placeholder.textContent = "Starting Notes…";
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      placeholder.textContent = "Can't reach the notes server. If it's on this computer, start Notes again; otherwise check your connection.";
      return;
    }
  }
  if (!info.configured) {
    const ssh = await api.settings().then((s) => s.sshPublicKey, () => null);
    placeholder.classList.remove("booting");
    const { renderSetup } = await import("./ui/settings.ts");
    renderSetup(placeholder, info, ssh);
    return;
  }
  placeholder.replaceWith(root);
  connectEvents();
  statusbar.setMachine(info.machineName);
  serverIsLocal = info.local === true;
  setJamaUrl(info.jamaUrl ?? "");
  jamaReady = info.jamaPreview === true;
  applyJamaPreview();
  document.title = `Notes · ${info.machineName}`;
  narrowSidebarOpen = !workspace.active.notePath;
  void applyIde();
  applyChrome();
  const recovered = await buffers.recoverStash();
  if (recovered) toast(`Recovered ${recovered} unsaved note${recovered === 1 ? "" : "s"} from the last session.`, "info");
  // The notes that were open last time first: they're asked for along with the list (2,000 notes are
  // about 400 KB), not after it has arrived and been drawn. Not when a pane's note predates the
  // Home/Work folders: followMovedNotes() needs the list to find where it went.
  if (workspace.state.panes.some((p) => p.notePath) && workspace.state.panes.every((p) => !p.notePath || p.notePath.startsWith("@") || modeFolderOf(p.notePath))) {
    grid.render();
  }
  await refreshNotes();
  followMovedNotes();
  // First run, or nothing was open: show the most recent note.
  if (workspace.state.panes.every((p) => !p.notePath) && notes.length && !isNarrow()) {
    workspace.open(notes[0].path);
  }
  grid.render();
  sidebar.setActivePath(workspace.active.notePath);
  explorer?.setActivePath(workspace.active.notePath);
  if (!status) api.status().then(setStatus, () => undefined);
  registerOffline();
  terminalAvailable = info.terminal === true;
  terminalBtn.hidden = !terminalAvailable;
  lspAvailable = info.lsp === true;
  appBuild = info.build;
  applyIdePro();
  musicAvailable = info.music === true;
  whisperHere = info.dictation === true;
  resumeDictation();
  globalKeysAvailable = musicAvailable && info.globalKeys === true;
  setMusicAvailable(musicAvailable, globalKeysAvailable);
  applyMusic();
  podcastsAvailable = info.podcasts === true;
  systemVolumeAvailable = info.systemVolume === true;
  setPodcastsAvailable(podcastsAvailable);
  applyPodcasts();
  booksAvailable = info.audiobooks === true;
  setAudiobooksAvailable(booksAvailable);
  applyBooks();
  viewersAvailable = info.viewers === true;
  topbar.imagesBtn.hidden = topbar.pdfBtn.hidden = !viewersAvailable;
  void applyView(false); // the mode this window was left in
  // Open last time: bring it back once the notes are showing.
  if (terminalAvailable && terminalWasOpen()) setTimeout(() => void loadTerminal().then((p) => p.show(false)), 300);
  applyJamaReader();
}

/**
 * Notes that were at the root are moved into Home/ by the server. Point panes
 * restored from before the move at the new paths.
 */
function followMovedNotes(): void {
  const have = new Set(notes.map((n) => n.path));
  for (const p of workspace.state.panes) {
    if (!p.notePath || have.has(p.notePath) || modeFolderOf(p.notePath)) continue;
    const moved = `${MODE_FOLDER.home}/${p.notePath}`;
    if (have.has(moved)) workspace.renamed(p.notePath, moved);
  }
}

// --- offline ---------------------------------------------------------------------

const WARM_KEY = "notes-app:offline-warm:v1";

/** Service worker (https/localhost only) + keep every note's latest version in its cache. */
function registerOffline(): void {
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  // On first install the worker takes control a moment after "ready".
  navigator.serviceWorker.addEventListener("controllerchange", () => void warmOfflineCache());
  navigator.serviceWorker.register("/sw.js").then(
    () => void navigator.serviceWorker.ready.then(() => warmOfflineCache()),
    () => undefined,
  );
}

let warming = false;
/** The service worker was in charge when this page started, so what start-up fetched is in its cache. */
let bootWentThroughWorker = "serviceWorker" in navigator && !!navigator.serviceWorker.controller;
/** Re-warm once things go quiet: every save changes the list, and typing shouldn't trigger a fetch each time. */
let warmTimer: ReturnType<typeof setTimeout> | null = null;
function warmSoon(): void {
  if (warmTimer) clearTimeout(warmTimer);
  warmTimer = setTimeout(() => {
    warmTimer = null;
    void warmOfflineCache();
  }, 15_000);
}

async function warmOfflineCache(): Promise<void> {
  if (warming || !navigator.serviceWorker.controller) return;
  warming = true;
  try {
    let warm: Record<string, string> = {};
    try {
      warm = JSON.parse(localStorage.getItem(WARM_KEY) ?? "{}");
    } catch {
      /* start over */
    }
    // App info and the list too, so the app can start with no server at all. Not on the first pass
    // of a page the worker served from the start: start-up has just fetched both through it (the
    // list is about 400 KB for 2,000 notes), so they are in its cache already.
    if (bootWentThroughWorker) bootWentThroughWorker = false;
    else {
      if (!(await api.info().then(() => true, () => false))) return;
      await api.list().catch(() => undefined);
    }
    const next: Record<string, string> = {};
    const keep = () => {
      try {
        localStorage.setItem(WARM_KEY, JSON.stringify(next));
      } catch {
        /* storage full */
      }
    };
    const want = notes.slice(0, 1000);
    const wanted = new Set(want.map((n) => n.path));
    // What's already cached stays counted, so a pass cut short (reload, offline) carries on next time.
    for (const [p, hash] of Object.entries(warm)) if (wanted.has(p)) next[p] = hash;
    let fetched = 0;
    for (const n of want) {
      if (warm[n.path] === n.hash) continue;
      if (!notes.some((m) => m.path === n.path)) continue; // deleted meanwhile
      // Fetching through the service worker stores it in the offline cache.
      const err = await api.read(n.path).then(() => null, (e: unknown) => e as ApiError);
      if (err && err.status === 404) continue;
      if (err) return keep(); // offline or server gone: carry on next time
      next[n.path] = n.hash;
      if (++fetched % 50 === 0) keep();
      await new Promise((r) => setTimeout(r, 20)); // stay out of the way
    }
    keep();
  } finally {
    warming = false;
  }
}

void boot();
