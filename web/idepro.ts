// IDE mode's Comprehensive level: language servers (clangd, Pyright…) behind
// the code editors. Its own chunk: web/main.ts imports this only when IDE mode
// is on, the level is Comprehensive and this computer can run language servers.
// Notes mode and the Basic level never download, parse or run any of it, and
// `stop()` leaves nothing behind (no servers, no editor extensions, no tab).

import type { Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { api } from "./api.ts";
import { pathOfView } from "./editor/cm.ts";
import { applyTextEdits, languageOf, rangeToOffsets, symbolMark, uriLabel } from "./pro/lsp/convert.ts";
import { codeActions, format, jump, lspExtension, nextProblem, references, rename, setEditorHost, switchHeaderSource, type Place } from "./pro/lsp/editor.ts";
import { LspManager, NO_BUILD_INFO } from "./pro/lsp/manager.ts";
import type { SymbolInformation, TextEdit, WorkspaceEdit } from "./pro/lsp/protocol.ts";
import { PeekDialog } from "./pro/peek.ts";
import { ProblemsPanel } from "./pro/problems.ts";
import { h, icons, toast } from "./ui/dom.ts";
import { showMenu } from "./ui/notemenu.ts";
import { pickOne, pickSearched } from "./ui/palette.ts";

export interface ProDeps {
  appVersion: string;
  /** Open a file and select there: `line` counts from 1, `col` from 0 (as find in files does). */
  openAt(path: string, line: number, col: number, len: number): void;
  openPath(path: string): void;
  viewFor(path: string): EditorView | null;
  activeView(): EditorView | null;
  activePath(): string | null;
  /** Save every open editor (before files that aren't open are changed on disk). */
  flush(): Promise<void>;
  /** Every file in the tree, outside folders' included. */
  files(): Iterable<string>;
  /** A path as the owner knows it ("Work/a.py", "firmware/src/main.c" for an outside folder). */
  label(path: string): string;
  /** What Comprehensive adds to a code editor, by path; null takes it all away again. */
  setEditorExtension(make: ((path: string) => Extension) | null): void;
  /** Where the Problems panel goes: under the editors, hidden until asked for. */
  bottomSlot: HTMLElement;
  /** Where the language server's state goes in the status bar. */
  statusSlot: HTMLElement;
}

export interface IdePro {
  /** Run one of its commands; false when it doesn't apply here (the key then passes through). */
  run(command: string, view: EditorView | null): boolean;
  /** Files changed on disk (saves, syncs). */
  filesChanged(paths: string[]): void;
  /** Outside folders were added or removed. */
  foldersChanged(): void;
  /** Another file is in front. */
  activeChanged(): void;
  stop(): void;
}

const KIND_LABELS = { cpp: "C / C++", python: "Python" } as const;
/** Whether the Problems panel was left open on this device. */
const PROBLEMS_KEY = "notes-app:ide-problems:v1";
const START = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };

let styles: HTMLLinkElement | null = null;

export function createIdePro(deps: ProDeps): IdePro {
  if (!styles) {
    styles = h("link", { rel: "stylesheet", href: "/idepro.css" });
    document.head.append(styles);
  }
  let stopped = false;

  const hintEl = h("span", { class: "lsp-hint", hidden: true, "aria-live": "polite" });
  let hintTimer: ReturnType<typeof setTimeout> | null = null;
  const hint = (text: string) => {
    hintEl.textContent = text;
    hintEl.hidden = false;
    if (hintTimer) clearTimeout(hintTimer);
    hintTimer = setTimeout(() => (hintEl.hidden = true), 5000);
  };

  const manager = new LspManager({
    appVersion: deps.appVersion,
    info: () => api.lspInfo(),
    start: (kind, path) => api.lspStart(kind, path),
    stopSession: (id) => void api.lspStop(id).catch(() => undefined),
    applyEdit: (edit) => applyEdit(edit),
    changed: (what) => (what === "status" ? renderStatus() : problemsChanged()),
    toast: (message, kind, actions) => void toast(message, kind, actions ?? []),
  });

  // --- going places ------------------------------------------------------------------

  const peek = new PeekDialog();
  (document.querySelector(".app") ?? document.body).append(peek.el);

  function goTo(place: Place, from: EditorView | null): void {
    const path = manager.pathOf(place.uri);
    const r = place.range;
    if (path) {
      deps.openAt(path, r.start.line + 1, r.start.character, r.end.line === r.start.line ? Math.max(0, r.end.character - r.start.character) : 0);
      return;
    }
    // Outside the open folders (a system header, an installed package): read-only.
    const session = manager.sessionOf((from && pathOfView(from)) || deps.activePath() || "");
    if (!session) return hint("That file is outside the open folders.");
    void peek.show(() => api.lspFile(session.id, place.uri), r, () => (from?.dom.isConnected ? from.focus() : deps.activeView()?.focus()));
  }

  async function pickPlace(title: string, found: Place[], from: EditorView): Promise<void> {
    const label = (p: Place) => {
      const path = manager.pathOf(p.uri);
      return path ? deps.label(path) : uriLabel(p.uri);
    };
    const places = [...found].sort((a, b) => label(a).localeCompare(label(b)) || a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character);
    // Each place's line of text: from an open editor when there is one, else read by the server.
    const texts: (string | null)[] = places.map((p) => {
      const path = manager.pathOf(p.uri);
      const doc = path ? deps.viewFor(path)?.state.doc : undefined;
      return doc && p.range.start.line < doc.lines ? doc.line(p.range.start.line + 1).text : null;
    });
    const unread = places.map((p, i) => ({ p, i })).filter((x) => texts[x.i] === null);
    const session = manager.sessionOf(pathOfView(from));
    if (unread.length && session) {
      try {
        const r = await api.lspLines(session.id, unread.map((x) => ({ uri: x.p.uri, line: x.p.range.start.line })));
        unread.forEach((x, k) => (texts[x.i] = r.lines[k] ?? ""));
      } catch {
        /* no previews: the places still list */
      }
    }
    const items = places.map((p, i) => {
      const where = `${label(p)}:${p.range.start.line + 1}`;
      const text = (texts[i] ?? "").trim();
      return { label: text || where, detail: text ? where : undefined, value: p };
    });
    const picked = await pickOne(title, items, "Nothing found.", () => from.dom.isConnected && from.focus());
    if (picked) goTo(picked, from);
  }

  // --- edits across files ------------------------------------------------------------

  /**
   * Apply a server's edit (a rename, a quick fix). Open editors take it as an
   * ordinary edit (undo works, it autosaves); other files are read, changed and
   * saved through the server like any save. Never a file outside the open folders.
   */
  async function applyEdit(edit: WorkspaceEdit): Promise<boolean> {
    const perUri = new Map<string, TextEdit[]>();
    const add = (uri: string, edits: TextEdit[]) => perUri.set(uri, [...(perUri.get(uri) ?? []), ...edits]);
    for (const [uri, edits] of Object.entries(edit.changes ?? {})) add(uri, edits);
    let whole = true;
    for (const c of edit.documentChanges ?? []) {
      if ("kind" in c) whole = false; // creating, renaming or deleting a file: not done from here
      else add(c.textDocument.uri, c.edits);
    }
    if (!perUri.size) return whole;
    await deps.flush();
    const failed: string[] = [];
    const written: string[] = [];
    let files = 0;
    let count = 0;
    for (const [uri, edits] of perUri) {
      if (!edits.length) continue;
      const path = manager.pathOf(uri);
      if (!path) {
        failed.push(uriLabel(uri));
        continue;
      }
      try {
        const view = deps.viewFor(path);
        if (view) {
          const doc = view.state.doc;
          view.dispatch({ changes: edits.map((e) => ({ ...rangeToOffsets(doc, e.range), insert: e.newText })), userEvent: "input.lsp" });
        } else {
          const file = await api.read(path);
          const text = applyTextEdits(file.text, edits);
          if (text !== file.text) {
            await api.save({ path, text, baseHash: file.hash });
            written.push(path);
          }
        }
        files++;
        count += edits.length;
      } catch {
        failed.push(deps.label(path));
      }
    }
    if (written.length) manager.filesChanged(written);
    if (files > 1 || written.length) hint(`${count} change${count === 1 ? "" : "s"} in ${files} file${files === 1 ? "" : "s"}.`);
    if (failed.length) toast(`Not changed: ${failed.slice(0, 4).join(", ")}${failed.length > 4 ? ` and ${failed.length - 4} more` : ""}.`, "warn");
    return whole && !failed.length;
  }

  // --- the editors -------------------------------------------------------------------

  setEditorHost({
    manager,
    goTo,
    pickPlace: (title, places, from) => void pickPlace(title, places, from),
    applyEdit,
    menu: (x, y, items, label) => showMenu(x, y, items, label),
    hint,
    toast: (message, kind) => void toast(message, kind),
    files: deps.files,
    openPath: deps.openPath,
  });
  deps.setEditorExtension((path) => (languageOf(path) ? lspExtension(path) : []));

  // --- problems ----------------------------------------------------------------------

  const panelClosed = () => deps.bottomSlot.hidden !== false;
  /** How many errors and warnings there are, in the status bar; a click shows the list. */
  const countBtn = h("button", { type: "button", class: "lsp-status lsp-problems", hidden: true, title: "Show or hide the Problems panel", "aria-pressed": "false", onclick: () => showProblems(panelClosed()) });
  const problems = new ProblemsPanel({
    manager,
    label: deps.label,
    open: (path, d) => deps.openAt(path, d.range.start.line + 1, d.range.start.character, d.range.end.line === d.range.start.line ? Math.max(0, d.range.end.character - d.range.start.character) : 0),
    emptyText: () => (manager.anyServer(null) ? "No problems found." : "Problems show here once a C, C++ or Python file is open and its language server is running."),
  });
  const summaryEl = h("span", { class: "problems-summary" });
  deps.bottomSlot.replaceChildren(
    h("header", { class: "problems-head" }, h("h2", {}, "Problems"), summaryEl, h("span", { class: "spacer" }), h("button", { type: "button", class: "icon-btn", title: "Close", "aria-label": "Close the Problems panel", html: icons.close, onclick: () => showProblems(false) })),
    problems.el,
  );
  /** Open or closed, remembered on this device. */
  function showProblems(on: boolean): void {
    deps.bottomSlot.hidden = !on;
    countBtn.setAttribute("aria-pressed", String(on));
    try {
      localStorage.setItem(PROBLEMS_KEY, on ? "1" : "0");
    } catch {
      /* not remembered */
    }
    problemsChanged();
  }
  try {
    if (localStorage.getItem(PROBLEMS_KEY) === "1") showProblems(true);
  } catch {
    /* storage blocked: closed */
  }
  function problemsChanged(): void {
    if (stopped) return;
    const c = problems.counts();
    const count = (n: number, word: string) => (n ? `${n} ${word}${n === 1 ? "" : "s"}` : "");
    const summary = [count(c.errors, "error"), count(c.warnings, "warning")].filter(Boolean).join(", ");
    summaryEl.textContent = summary || "none";
    // The count stays while the panel is open, so the panel can always be closed from where it was opened.
    countBtn.hidden = !summary && panelClosed();
    countBtn.textContent = summary || "No problems";
    countBtn.dataset.worst = c.errors ? "error" : c.warnings ? "warning" : "";
    if (!panelClosed()) problems.refresh();
  }

  // --- the status bar ----------------------------------------------------------------

  const statusBtn = h("button", { type: "button", class: "lsp-status lsp-server", hidden: true, onclick: () => statusMenu() });
  deps.statusSlot.replaceChildren(hintEl, countBtn, statusBtn);

  function renderStatus(): void {
    if (stopped) return;
    const path = deps.activePath();
    const st = path ? manager.statusOf(path) : null;
    statusBtn.hidden = !st;
    if (!st) return;
    const kind = KIND_LABELS[st.kind];
    const name = st.name ?? `${kind} language server`;
    statusBtn.dataset.state = st.state;
    const guessing = path !== null && manager.sessionOf(path)?.buildKnown === false;
    statusBtn.textContent = st.state === "ready" ? (st.detail ? `${name}: ${st.detail}` : guessing ? `${name} (guessing the build)` : name) : st.state === "starting" ? `${name}…` : st.state === "missing" ? `No ${kind} language server` : `${name} stopped`;
    statusBtn.title = st.state === "ready" ? `${name} is running for this folder. Click for options.` : st.detail || "Click for options.";
    if (!panelClosed()) problems.refresh(); // its empty text depends on whether a server is running
  }

  function statusMenu(): void {
    const path = deps.activePath();
    const st = path ? manager.statusOf(path) : null;
    if (!path || !st) return;
    const r = statusBtn.getBoundingClientRect();
    const items: { label: string; run: () => void }[] = [{ label: st.state === "missing" ? "Look for it again" : "Restart language servers", run: () => void run("restart", null) }];
    if (st.state === "missing" || st.state === "stopped") items.push({ label: st.state === "missing" ? "How to install one" : "Why it stopped", run: () => void toast(st.detail, "info", [], 20_000) });
    if (manager.sessionOf(path)) items.push({ label: "Show its log", run: () => void run("log", null) });
    if (manager.sessionOf(path)?.buildKnown === false) items.push({ label: "Why errors may be wrong here", run: () => void toast(NO_BUILD_INFO, "info", [], 30_000) });
    items.push({ label: panelClosed() ? "Show problems" : "Hide problems", run: () => void run("problems", null) });
    showMenu(r.left, r.top - 8 - items.length * 32, items, "Language server");
  }

  // --- commands ----------------------------------------------------------------------

  async function symbols(): Promise<void> {
    const from = deps.activeView();
    const client = manager.anyServer(deps.activePath());
    if (!client?.capabilities.workspaceSymbolProvider) return hint("Open a C, C++ or Python file first: its language server does the searching.");
    const picked = await pickSearched<Place>(
      "Go to symbol in the project…",
      async (query) => {
        if (!query) return []; // clangd answers nothing until something is typed
        const found = await client.request<SymbolInformation[] | null>("workspace/symbol", { query }).catch(() => null);
        const out = [];
        for (const s of (found ?? []).slice(0, 300)) {
          if (!("range" in s.location)) continue;
          const path = manager.pathOf(s.location.uri);
          const where = `${path ? deps.label(path) : uriLabel(s.location.uri)}:${s.location.range.start.line + 1}`;
          out.push({ label: s.name, detail: s.containerName ? `${s.containerName} · ${where}` : where, mark: symbolMark(s.kind), value: { uri: s.location.uri, range: s.location.range } });
        }
        return out;
      },
      "Type a name: functions, classes, variables.",
      () => from?.dom.isConnected && from.focus(),
    );
    if (picked) goTo(picked, from);
  }

  async function showLog(): Promise<void> {
    const path = deps.activePath();
    const session = path ? manager.sessionOf(path) : null;
    if (!session) return hint("No language server is running for this file.");
    const from = deps.activeView();
    await peek.show(async () => ({ path: `${session.name}: what it has reported`, text: (await api.lspLog(session.id)).lines.join("\n") || "Nothing so far." }), START, () => from?.dom.isConnected && from.focus());
  }

  function run(command: string, view: EditorView | null): boolean {
    if (stopped) return false;
    switch (command) {
      case "definition":
      case "declaration":
      case "typeDefinition":
      case "implementation":
        return view ? jump(view, command) : false;
      case "references":
        return view ? references(view) : false;
      case "rename":
        return view ? rename(view) : false;
      case "format":
        return view ? format(view) : false;
      case "codeActions":
        return view ? codeActions(view) : false;
      case "switchHeader":
        return view ? switchHeaderSource(view) : false;
      case "nextProblem":
        return view ? nextProblem(view, 1) : false;
      case "prevProblem":
        return view ? nextProblem(view, -1) : false;
      case "problems":
        showProblems(panelClosed());
        return true;
      case "symbols":
        void symbols();
        return true;
      case "restart":
        manager.refresh();
        manager.restart();
        hint("Language servers restarting…");
        return true;
      case "log":
        void showLog();
        return true;
      default:
        return false;
    }
  }

  renderStatus();

  return {
    run,
    filesChanged: (paths) => manager.filesChanged(paths),
    foldersChanged: () => manager.refresh(),
    activeChanged: renderStatus,
    stop() {
      stopped = true;
      if (hintTimer) clearTimeout(hintTimer);
      deps.setEditorExtension(null);
      manager.stop();
      peek.close();
      peek.el.remove();
      deps.bottomSlot.hidden = true;
      deps.bottomSlot.replaceChildren();
      deps.statusSlot.replaceChildren();
    },
  };
}
