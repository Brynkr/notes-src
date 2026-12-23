// The main area: a CSS grid of 1-4 panes, each with a header and an editor.

import { EditorView } from "@codemirror/view";
import { conflictInfo, originalOf } from "../../shared/conflicts.ts";
import { extractTitle } from "../../shared/markdown.ts";
import { baseName, isNotePath, languageName } from "../../shared/files.ts";
import type { Backlink } from "../../shared/types.ts";
import { api, ApiError } from "../api.ts";
import { applyEditorPrefs, createEditor, indentOfView, minimalChange, type EditorPrefs, type PaneEditor } from "../editor/cm.ts";
import type { HistoryTarget } from "./history.ts";
import { refreshLinks, type LinkHost } from "../editor/wikilinks.ts";
import type { BufferStore, NoteBuffer } from "../state/buffers.ts";
import { clampSplit, type PaneState, type Workspace } from "../state/workspace.ts";
import { h, icons, modKey } from "./dom.ts";
import { shortcutLabel } from "../keys/keys.ts";
import { dragKind, NOTE_DRAG, PANE_DRAG, makeNoteDraggable } from "./dnd.ts";
import { insertImages } from "../editor/images.ts";

/** The pane being dragged by its title bar, if any (dragover can't read the data). */
let draggingPane: string | null = null;

const AREAS = ["a", "b", "c", "d"];

export interface PaneDeps {
  workspace: Workspace;
  buffers: BufferStore;
  deleteNote: (path: string) => Promise<void>;
  newNote: () => void;
  extraKeys: (paneId: string) => { key: string; run: () => boolean }[];
  links: LinkHost;
  openNote: (path: string, toSide: boolean) => void;
  /** A note dragged onto a pane: open it there. */
  openInPane: (path: string, paneId: string) => void;
  showHistory: (target: HistoryTarget) => void;
  editorPrefs: () => EditorPrefs;
  /** IDE mode's breadcrumbs: show this folder (full path) in the file tree. */
  reveal: (folder: string) => void;
  /** An outside folder's name, for breadcrumbs ("@ab12cd34/…"). */
  outsideName: (id: string) => string;
  /** Obsidian extras: show "Unlinked mentions" under the backlinks. */
  unlinkedOn: () => boolean;
  /** Turn the first unlinked mention of note `target` in note `path` into a link. */
  linkMention: (path: string, target: string) => Promise<void>;
  /** A note linked to a Confluence page came into view, or its chip was clicked. */
  confluence?: { opened: (path: string) => void; menu: (path: string, url: string, anchor: HTMLElement) => void };
  /** The calculator (beside the image button). */
  calculator?: (view: EditorView, anchor: HTMLElement) => void;
  /** The dictation add-on's microphone button (shown while the add-on is on). */
  dictate?: { on: () => boolean; toggle: (view: EditorView) => void };
  /** A right-click on a tab (IDE mode): show its menu at (x, y). */
  tabMenu?: (paneId: string, path: string, x: number, y: number) => void;
  /** What a tooltip says a file is: its real place for one in an outside folder, not the app's "@ab12cd34/…" name for it. */
  pathTitle?: (path: string) => string;
}

/** The `confluence:` line in a note's front matter (looked for in its first 2,000 characters). */
const CONFLUENCE_RE = /^\uFEFF?---[ \t]*\r?\n(?:[^\n]*\n)*?confluence:[ \t]*["']?([^"'\r\n]+?)["']?[ \t]*\r?\n/;

const BACKLINKS_KEY = "notes-app:backlinks-open";
const MENTIONS_KEY = "notes-app:mentions-open";

function storedOpen(key: string, dflt: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v === null ? dflt : v !== "0";
  } catch {
    return dflt;
  }
}
function storeOpen(key: string, open: boolean): void {
  try {
    localStorage.setItem(key, open ? "1" : "0");
  } catch {
    /* ignore */
  }
}

/** A range for Pane.selectAt to select: 1-based line, 0-based column. `done` once it has been. */
interface SelectWanted {
  path: string;
  line: number;
  col: number;
  len: number;
  done: boolean;
}

class Pane {
  readonly id: string;
  readonly el: HTMLElement;
  private readonly titleEl: HTMLElement;
  private readonly dotEl: HTMLElement;
  private readonly langEl: HTMLElement;
  /** Folder path of the open file, shown in IDE mode only (CSS). */
  private readonly crumbsEl: HTMLElement;
  /** This pane's tabs, shown in IDE mode only (CSS). */
  private readonly tabsEl: HTMLElement;
  private tabsDrawn = "";
  private crumbsFor = "";
  private readonly body: HTMLElement;
  private readonly deleteBtn: HTMLButtonElement;
  /** Red square over the delete button, shown while a note is dragged over this pane. */
  private readonly trashZone: HTMLElement;
  private readonly historyBtn: HTMLButtonElement;
  private readonly imageBtn: HTMLButtonElement;
  private readonly calcBtn: HTMLButtonElement;
  private readonly micBtn: HTMLButtonElement;
  /** Shown when the note is linked to a Confluence page: its sync state; click for its menu. */
  private readonly confluenceEl: HTMLButtonElement;
  private confluenceUrl = "";
  private confluenceFor = "";
  private readonly backlinksEl: HTMLElement;
  private readonly conflictEl: HTMLElement;
  private backlinkSeq = 0;
  private editor: PaneEditor | null = null;
  private buffer: NoteBuffer | null = null;

  /** The editor showing now, if any. */
  get view(): EditorView | null {
    return this.editor?.view ?? null;
  }
  notePath: string | null = null;
  private loadSeq = 0;
  private titleFrame = 0;
  /** What the header shows now (path, title, save state), to skip redundant redraws. */
  private headerDrawn = "";
  private readonly deps: PaneDeps;

  constructor(id: string, deps: PaneDeps) {
    this.id = id;
    this.deps = deps;
    this.titleEl = h("span", { class: "pane-title" });
    // Its tooltip is the file's place. Worked out as the pointer arrives: an outside folder's
    // real path may not be known yet when the header is first drawn (a file restored at start-up).
    this.titleEl.addEventListener("pointerenter", () => {
      const path = this.buffer?.path;
      if (path) this.titleEl.title = deps.pathTitle?.(path) ?? path;
    });
    this.dotEl = h("span", { class: "dirty-dot", "aria-hidden": "true" });
    this.langEl = h("span", { class: "pane-lang", hidden: true });
    this.crumbsEl = h("span", { class: "pane-crumbs" });
    this.tabsEl = h("div", { class: "pane-tabs", role: "tablist", "aria-label": "Open files" });
    // A right-click on a tab: close others, copy its path, show it in the tree (the menu loads then).
    this.tabsEl.addEventListener("contextmenu", (e) => {
      const tab = (e.target as Element).closest<HTMLElement>(".pane-tab");
      const path = tab?.dataset.path;
      if (!tab || !path || !deps.tabMenu) return;
      e.preventDefault();
      const r = tab.getBoundingClientRect();
      const byKey = e.clientX === 0 && e.clientY === 0; // the menu key: open it under the tab
      deps.tabMenu(this.id, path, byKey ? r.left : e.clientX, byKey ? r.bottom : e.clientY);
    });
    // More tabs than fit: the wheel moves along them (the strip has no scroll bar of its own).
    this.tabsEl.addEventListener(
      "wheel",
      (e) => {
        if (!e.deltaY || e.deltaX || this.tabsEl.scrollWidth <= this.tabsEl.clientWidth) return;
        e.preventDefault();
        this.tabsEl.scrollLeft += e.deltaY;
      },
      { passive: false },
    );
    this.historyBtn = h("button", {
      class: "icon-btn",
      title: "History",
      "aria-label": "History",
      html: icons.history,
      onclick: () => this.openHistory(),
    });
    // Notes only: pick an image to embed (pasting or dropping one works too).
    const picker = h("input", {
      type: "file",
      accept: "image/*",
      multiple: true,
      hidden: true,
      onchange: () => {
        const files = [...(picker.files ?? [])];
        picker.value = "";
        if (files.length && this.editor) void insertImages(this.editor.view, files);
      },
    }) as HTMLInputElement;
    this.imageBtn = h("button", {
      class: "icon-btn pane-image",
      title: "Insert image (or paste / drop one)",
      "aria-label": "Insert image",
      html: icons.image,
      hidden: true,
      onclick: () => picker.click(),
    });
    this.imageBtn.append(picker);
    this.calcBtn = h("button", {
      class: "icon-btn pane-calc",
      title: "Calculator (decimal, hex, binary)",
      "aria-label": "Calculator",
      html: icons.calculator,
      hidden: true,
      onclick: () => this.editor && this.deps.calculator?.(this.editor.view, this.calcBtn),
    }) as HTMLButtonElement;
    this.micBtn = h("button", {
      class: "icon-btn pane-mic",
      title: "Dictate into this note (again to stop)",
      "aria-label": "Dictate",
      "aria-pressed": "false",
      html: icons.mic,
      hidden: true,
      onclick: () => this.editor && this.deps.dictate?.toggle(this.editor.view),
    }) as HTMLButtonElement;
    this.confluenceEl = h(
      "button",
      {
        class: "pane-confluence",
        hidden: true,
        onclick: () => this.notePath && this.deps.confluence?.menu(this.notePath, this.confluenceUrl, this.confluenceEl),
      },
      h("span", { class: "pane-confluence-dot", "aria-hidden": "true" }),
      "Confluence",
    ) as HTMLButtonElement;
    this.deleteBtn = h("button", {
      class: "icon-btn pane-delete",
      title: "Move to Trash",
      "aria-label": "Move to Trash",
      html: icons.trash,
      onclick: () => this.onDelete(),
    });
    this.trashZone = h("div", { class: "pane-trash-zone", hidden: true, "aria-hidden": "true", html: icons.trash });
    this.body = h("div", { class: "pane-body" });
    this.backlinksEl = h("footer", { class: "backlinks", hidden: true });
    this.conflictEl = h("div", { class: "conflict-strip", hidden: true });
    this.el = h(
      "section",
      { class: "pane", "data-pane": id, onpointerdown: () => deps.workspace.setActive(id) },
      this.tabsEl,
      h(
        "header",
        {
          class: "pane-head",
          draggable: "true",
          title: "Drag to move this pane",
          ondragstart: (e: DragEvent) => {
            if (!e.dataTransfer) return;
            e.dataTransfer.setData(PANE_DRAG, id);
            e.dataTransfer.effectAllowed = "move";
            draggingPane = id;
            this.el.classList.add("dragging");
          },
          ondragend: () => {
            draggingPane = null;
            this.el.classList.remove("dragging");
            for (const el of document.querySelectorAll(".pane.drop-target")) el.classList.remove("drop-target");
          },
        },
        this.crumbsEl,
        this.titleEl,
        this.dotEl,
        h("span", { class: "spacer" }),
        this.langEl,
        this.confluenceEl,
        this.micBtn,
        this.imageBtn,
        this.calcBtn,
        this.historyBtn,
        this.deleteBtn,
        h("button", {
          class: "icon-btn",
          title: `Open this note to the side (${modKey}+\\)`,
          "aria-label": "Split",
          html: icons.split,
          onclick: (e: Event) => {
            e.stopPropagation();
            deps.workspace.setActive(id);
            deps.workspace.openToSide(this.notePath);
          },
        }),
        h("button", {
          class: "icon-btn",
          title: "Close pane (Alt+W)",
          "aria-label": "Close pane",
          html: icons.close,
          onclick: (e: Event) => {
            e.stopPropagation();
            deps.workspace.close(id);
          },
        }),
      ),
      this.conflictEl,
      this.body,
      this.backlinksEl,
      this.trashZone,
    );
    // Capture phase, so the editor never sees our drops (it would insert them as text).
    this.el.addEventListener("dragover", (e) => this.onDragOver(e), true);
    // "dragleave" fires every time the pointer crosses from one element to another inside the pane, and its
    // relatedTarget is often null (WebKitGTK, WebView2), so it can't say whether the pointer left the pane.
    // Hiding at once made the trash square and the pane's outline flicker on and off, and the square
    // vanish from under the pointer. Instead: hide a moment later, unless a dragover says the pointer is
    // still here (one follows straight away when it is).
    this.el.addEventListener("dragleave", (e) => {
      if (this.el.contains(e.relatedTarget as Node | null)) return;
      this.hideDropUiSoon();
    });
    this.el.addEventListener("drop", (e) => this.onDrop(e), true);
    // A drag that ends anywhere (dropped elsewhere, or Esc) takes the drop UI away.
    document.addEventListener("dragend", this.onDragEnd);
  }
  private readonly onDragEnd = (): void => this.hideDropUi();

  private dropHideTimer: ReturnType<typeof setTimeout> | null = null;
  private hideDropUiSoon(): void {
    if (this.dropHideTimer) clearTimeout(this.dropHideTimer);
    this.dropHideTimer = setTimeout(() => this.hideDropUi(), 120);
  }

  private onDragOver(e: DragEvent): void {
    const kind = dragKind(e);
    if (!kind || kind === "folder" || (kind === "pane" && draggingPane === this.id)) return;
    e.preventDefault();
    e.stopPropagation();
    if (this.dropHideTimer) clearTimeout(this.dropHideTimer);
    this.dropHideTimer = null;
    if (kind === "note") {
      // Notes can also be dropped on the red trash square to move them to the Trash.
      this.trashZone.hidden = false;
      const over = this.overTrash(e);
      if (over !== this.trashZone.classList.contains("over")) this.trashZone.classList.toggle("over", over);
      // Must match the drag's effectAllowed ("copy", see dnd.ts), or the browser refuses the drop.
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      this.el.classList.toggle("drop-target", !over);
      return;
    }
    if (e.dataTransfer) e.dataTransfer.dropEffect = kind === "pane" ? "move" : "copy";
    this.el.classList.add("drop-target");
  }

  /**
   * Whether the pointer is over the trash square, by position rather than by which element is under it:
   * the target flips between the square, the editor's lines and the pane head as it moves. A few pixels
   * of slack round the square, so it's easy to hit and doesn't flicker at its edge.
   */
  private overTrash(e: DragEvent): boolean {
    if (this.trashZone.hidden) return false;
    const r = this.trashZone.getBoundingClientRect();
    const slack = 8;
    return e.clientX >= r.left - slack && e.clientX <= r.right + slack && e.clientY >= r.top - slack && e.clientY <= r.bottom + slack;
  }

  private hideDropUi(): void {
    if (this.dropHideTimer) clearTimeout(this.dropHideTimer);
    this.dropHideTimer = null;
    this.el.classList.remove("drop-target");
    this.trashZone.hidden = true;
    this.trashZone.classList.remove("over");
  }

  /** A note dropped here opens here; a pane dropped here swaps places with this one. */
  private onDrop(e: DragEvent): void {
    const kind = dragKind(e);
    if (!kind || kind === "folder") return;
    e.preventDefault();
    e.stopPropagation();
    const toTrash = kind === "note" && this.overTrash(e);
    this.hideDropUi();
    if (kind === "note") {
      const path = e.dataTransfer?.getData(NOTE_DRAG);
      if (!path) return;
      if (toTrash) void this.deps.deleteNote(path);
      else this.deps.openInPane(path, this.id);
    } else {
      const from = e.dataTransfer?.getData(PANE_DRAG);
      if (from && from !== this.id) this.deps.workspace.swap(from, this.id);
    }
  }

  private openHistory(): void {
    const editor = this.editor;
    const path = this.notePath;
    if (!editor || !path) return;
    this.deps.showHistory({
      path,
      title: this.titleEl.textContent ?? path,
      current: () => editor.view.state.doc.toString(),
      // A normal, undoable edit: it saves and syncs like typing does.
      restore: (text) => {
        const change = minimalChange(editor.view.state.doc.toString(), text);
        if (change) editor.view.dispatch({ changes: change, userEvent: "input.restore", scrollIntoView: true });
        editor.view.focus();
      },
    });
  }

  /** For a conflict copy: say what it is, and offer "open original" / "done". */
  private renderConflictStrip(): void {
    const path = this.notePath;
    const info = path ? conflictInfo(path) : null;
    this.conflictEl.hidden = !info;
    if (!path || !info) return;
    const original = originalOf(path);
    const originalNote = this.deps.links.notes().find((n) => n.path === original);
    const openBtn = originalNote
      ? h("button", { type: "button", class: "btn btn-small", onclick: () => this.deps.openNote(original, true) }, "Open original beside it")
      : "";
    this.conflictEl.replaceChildren(
      h(
        "span",
        { class: "conflict-text" },
        `Conflict copy: the version of “${originalNote?.title ?? original}” from ${info.host || "another device"} (${info.date}). Copy anything you want into the original, then:`,
      ),
      openBtn,
      h("button", { type: "button", class: "btn btn-small btn-primary", onclick: () => this.deps.deleteNote(path) }, "Done, move copy to Trash"),
    );
  }

  /** "Linked from" for the open note (and its unlinked mentions, when those are shown). */
  private links: Backlink[] = [];
  /** null: not fetched for this note yet. */
  private mentions: Backlink[] | null = null;
  private mentionsTimer: ReturnType<typeof setTimeout> | null = null;

  /** Re-fetch "Linked from" for the open note. */
  async loadBacklinks(): Promise<void> {
    const path = this.notePath;
    const seq = ++this.backlinkSeq;
    if (!path || !isNotePath(path)) {
      this.backlinksEl.hidden = true;
      return;
    }
    let links: Backlink[];
    try {
      links = await api.backlinks(path);
    } catch {
      return;
    }
    if (seq !== this.backlinkSeq) return;
    if (path !== this.mentionsFor) {
      this.mentions = null;
      this.mentionsFor = path;
    }
    this.links = links;
    this.renderBacklinks();
    // Mentions are only looked for while their list is open; after a change, once things settle.
    if (this.deps.unlinkedOn() && storedOpen(MENTIONS_KEY, false)) {
      if (this.mentions === null) void this.loadMentions();
      else {
        if (this.mentionsTimer) clearTimeout(this.mentionsTimer);
        this.mentionsTimer = setTimeout(() => void this.loadMentions(), 1500);
      }
    }
  }
  private mentionsFor: string | null = null;

  private async loadMentions(): Promise<void> {
    const path = this.notePath;
    if (!path || !isNotePath(path)) return;
    try {
      const m = await api.unlinked(path);
      if (path !== this.notePath) return;
      this.mentions = m;
      this.mentionsFor = path;
      this.renderBacklinks();
    } catch {
      /* offline: keep what's shown */
    }
  }

  private renderBacklinks(): void {
    const links = this.links;
    const unlinked = this.deps.unlinkedOn() && !!this.notePath && isNotePath(this.notePath);
    this.backlinksEl.hidden = links.length === 0 && !unlinked;
    if (this.backlinksEl.hidden) return this.backlinksEl.replaceChildren();
    const parts: Node[] = [];
    if (links.length) {
      const open = storedOpen(BACKLINKS_KEY, true);
      parts.push(
        h(
          "button",
          {
            class: "backlinks-toggle",
            "aria-expanded": String(open),
            onclick: () => {
              storeOpen(BACKLINKS_KEY, !open);
              this.renderBacklinks();
            },
          },
          `Linked from ${links.length} note${links.length === 1 ? "" : "s"}`,
          h("span", { class: "chev" }, open ? "▾" : "▸"),
        ),
      );
      if (open) parts.push(h("div", { class: "backlinks-list" }, ...links.map((b) => this.backlinkRow(b))));
    }
    if (unlinked) {
      const open = storedOpen(MENTIONS_KEY, false);
      const m = this.mentions;
      parts.push(
        h(
          "button",
          {
            class: "backlinks-toggle mentions-toggle",
            "aria-expanded": String(open),
            onclick: () => {
              storeOpen(MENTIONS_KEY, !open);
              if (!open && this.mentions === null) void this.loadMentions();
              this.renderBacklinks();
            },
          },
          m === null ? "Unlinked mentions" : `Unlinked mentions: ${m.length}`,
          h("span", { class: "chev" }, open ? "▾" : "▸"),
        ),
      );
      if (open) {
        const target = this.notePath!;
        parts.push(
          m === null
            ? h("p", { class: "mentions-empty" }, "Looking…")
            : !m.length
              ? h("p", { class: "mentions-empty" }, "No other note mentions this title without linking it.")
              : h(
                  "div",
                  { class: "backlinks-list" },
                  ...m.map((b) =>
                    h(
                      "div",
                      { class: "mention" },
                      this.backlinkRow(b),
                      h(
                        "button",
                        {
                          class: "btn btn-small mention-link",
                          title: `Turn the first mention in “${b.title}” into a [[link]]`,
                          onclick: async () => {
                            await this.deps.linkMention(b.path, target);
                            void this.loadBacklinks();
                            void this.loadMentions();
                          },
                        },
                        "Link",
                      ),
                    ),
                  ),
                ),
        );
      }
    }
    this.backlinksEl.replaceChildren(...parts);
  }

  private backlinkRow(b: Backlink): HTMLElement {
    return h(
      "button",
      {
        class: "backlink",
        title: b.path,
        onclick: (e: MouseEvent) => this.deps.openNote(b.path, e.metaKey || e.ctrlKey),
      },
      h("span", { class: "backlink-title" }, b.title),
      h("span", { class: "backlink-context" }, b.context),
    );
  }

  applyPrefs(p: EditorPrefs): void {
    if (this.editor) applyEditorPrefs(this.editor.view, p);
  }

  /** Fonts or sizes changed: let CodeMirror re-measure lines. */
  remeasure(): void {
    this.editor?.view.requestMeasure();
  }

  refreshLinks(): void {
    this.editor?.view.dispatch({ effects: refreshLinks.of(null) });
  }

  async show(state: PaneState): Promise<void> {
    const seq = ++this.loadSeq;
    this.notePath = state.notePath;
    // A place wanted in the note this pane has just left is no longer wanted.
    if (this.selectWanted && this.selectWanted.path !== state.notePath) this.selectWanted = null;
    this.teardown();
    void this.loadBacklinks();
    this.renderConflictStrip();
    if (!state.notePath) return this.showEmpty();
    this.body.replaceChildren(h("div", { class: "pane-loading" }, "Opening…"));
    let buffer: NoteBuffer;
    try {
      buffer = await this.deps.buffers.open(state.notePath);
    } catch (err) {
      if (seq !== this.loadSeq) return;
      if (err instanceof ApiError && (err.status === 404 || err.status === 400)) {
        this.deps.workspace.noteGone(state.notePath);
        return;
      }
      this.body.replaceChildren(
        h("div", { class: "pane-empty" }, h("p", {}, `Couldn't open this note: ${(err as Error).message}`), h("button", { class: "btn", onclick: () => this.show(state) }, "Try again")),
      );
      return;
    }
    if (seq !== this.loadSeq) return; // replaced while loading
    this.buffer = buffer;
    this.body.replaceChildren();
    this.editor = createEditor({
      parent: this.body,
      buffer,
      store: this.deps.buffers,
      cursor: state.cursor,
      onFocus: () => this.deps.workspace.setActive(this.id),
      onViewState: (cursor, scrollTop) => this.deps.workspace.saveView(this.id, cursor, scrollTop),
      onRefresh: () => this.refreshHeader(),
      extraKeys: this.deps.extraKeys(this.id),
      links: this.deps.links,
      prefs: this.deps.editorPrefs(),
    });
    const view = this.editor.view;
    // A place asked for before the note showed (selectAt): gone to now, so the note's first frame is already there.
    if (this.selectWanted) this.selectNow(this.selectWanted);
    requestAnimationFrame(() => {
      // Back where this tab was left, unless selectAt has put it somewhere since (this would undo its scroll).
      if (this.selectedIn !== view) view.scrollDOM.scrollTop = state.scrollTop;
      if (this.deps.workspace.state.activePaneId === this.id) view.focus();
    });
    this.refreshHeader();
  }

  /** What selectAt is waiting to select, and the editor it last selected in. */
  private selectWanted: SelectWanted | null = null;
  private selectedIn: EditorView | null = null;

  /** Select a range (1-based line, 0-based column) once `path` is showing here; false if it never shows. */
  async selectAt(path: string, line: number, col: number, len: number): Promise<boolean> {
    const want: SelectWanted = { path, line, col, len, done: false };
    this.selectWanted = want;
    // show() does it the moment the note's editor is made; this loop is for a note that is slow to come, or never does.
    for (let i = 0; i < 60 && this.selectWanted === want && !this.selectNow(want); i++) await new Promise((r) => setTimeout(r, 50));
    if (this.selectWanted === want) this.selectWanted = null;
    return want.done;
  }

  private selectNow(want: SelectWanted): boolean {
    const view = this.editor?.view;
    if (!view || this.notePath !== want.path || this.buffer?.path !== want.path) return false;
    const doc = view.state.doc;
    const l = doc.line(Math.max(1, Math.min(want.line, doc.lines)));
    const from = Math.min(l.from + want.col, l.to);
    view.dispatch({ selection: { anchor: from, head: Math.min(from + want.len, l.to) }, effects: EditorView.scrollIntoView(from, { y: "center" }) });
    view.focus();
    this.selectedIn = view;
    want.done = true;
    if (this.selectWanted === want) this.selectWanted = null;
    return true;
  }

  focus(): void {
    if (this.editor) this.editor.view.focus();
    else this.el.querySelector<HTMLElement>(".pane-empty button")?.focus();
  }

  private showEmpty(): void {
    this.headerDrawn = "";
    this.titleEl.textContent = "No note";
    this.titleEl.removeAttribute("title");
    this.crumbsEl.replaceChildren();
    this.crumbsFor = "";
    this.confluenceUrl = "";
    this.confluenceFor = "";
    this.dotEl.className = "dirty-dot";
    // Nothing to act on: no buttons but the pane's own (split, close).
    for (const el of [this.langEl, this.confluenceEl, this.micBtn, this.imageBtn, this.calcBtn, this.historyBtn, this.deleteBtn]) el.hidden = true;
    this.body.replaceChildren(
      h(
        "div",
        { class: "pane-empty" },
        h("p", { class: "pane-empty-lead" }, "Pick a note from the list, or start a new one."),
        h("button", { class: "btn", onclick: () => this.deps.newNote() }, "New note"),
        h(
          "p",
          { class: "pane-empty-hint" },
          [["app.quickOpen", "go to note"], ["app.newNote", "new note"], ["app.search", "search"], ["app.openToSide", "split"]]
            .filter(([id]) => shortcutLabel(id))
            .map(([id, what]) => `${shortcutLabel(id)} ${what}`)
            .join(" · "),
        ),
      ),
    );
  }

  /** The tab row: one per open file; click shows it, × or a middle-click closes it, right-click has more. */
  renderTabs(ps: PaneState): void {
    const notes = this.deps.links.notes();
    const plain = (p: string) => (isNotePath(p) ? (notes.find((n) => n.path === p)?.title ?? baseName(p)) : baseName(p));
    // Two tabs with the same name (__init__.py, conftest.py) also say which folder each is in.
    const names = ps.tabs.map(plain);
    const label = (p: string) => {
      const name = plain(p);
      if (names.indexOf(name) === names.lastIndexOf(name)) return name;
      const dir = p.split("/").slice(0, -1).pop() ?? "";
      return `${name} · ${!dir ? "top" : /^@[0-9a-f]{8}$/.test(dir) ? this.deps.outsideName(dir.slice(1)) : dir}`;
    };
    const tip = (p: string) => this.deps.pathTitle?.(p) ?? p;
    const drawn = JSON.stringify([ps.tabs, ps.notePath, ps.tabs.map(label), ps.tabs.map(tip)]);
    if (drawn === this.tabsDrawn) return;
    this.tabsDrawn = drawn;
    this.tabsEl.replaceChildren(
      ...ps.tabs.map((p) => {
        const on = p === ps.notePath;
        const name = h(
          "button",
          {
            type: "button",
            class: "pane-tab-name",
            role: "tab",
            "aria-selected": String(on),
            title: tip(p),
            onclick: () => this.deps.workspace.open(p, this.id),
            onauxclick: (e: MouseEvent) => {
              if (e.button !== 1) return;
              this.deps.workspace.closeTab(this.id, p);
              if (!on) this.focus(); // the tab that took the click is gone: the typing goes back to the editor
            },
          },
          label(p),
        );
        makeNoteDraggable(name, p); // onto another pane: opens there
        return h(
          "span",
          { class: `pane-tab${on ? " active" : ""}`, "data-path": p },
          name,
          h("button", {
            type: "button",
            class: "pane-tab-close",
            title: "Close tab",
            "aria-label": `Close ${label(p)}`,
            onclick: (e: Event) => {
              e.stopPropagation();
              this.deps.workspace.closeTab(this.id, p);
              if (!on) this.focus();
            },
          }, "×"),
        );
      }),
    );
    this.tabsEl.querySelector<HTMLElement>(".pane-tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  /** "Work › sensor ›" before the file name; each part shows that folder in the tree. */
  private renderCrumbs(path: string): void {
    this.crumbsFor = path;
    const parts = path.split("/").slice(0, -1);
    const out: Node[] = [];
    parts.forEach((part, i) => {
      const full = parts.slice(0, i + 1).join("/");
      const label = i === 0 && /^@[0-9a-f]{8}$/.test(part) ? this.deps.outsideName(part.slice(1)) : part;
      out.push(
        h("button", {
          type: "button",
          class: "crumb",
          title: `Show ${full} in the file tree`,
          draggable: "false",
          onclick: (e: Event) => {
            e.stopPropagation();
            this.deps.reveal(full);
          },
        }, label),
        h("span", { class: "crumb-sep", "aria-hidden": "true" }, "›"),
      );
    });
    this.crumbsEl.replaceChildren(...out);
  }

  private refreshHeader(): void {
    if (this.titleFrame) return;
    this.titleFrame = requestAnimationFrame(() => {
      this.titleFrame = 0;
      const b = this.buffer;
      if (!b) return;
      // Runs after every keystroke: only touch the DOM where something really changed,
      // so typing doesn't make the browser re-lay-out and repaint the header.
      const note = isNotePath(b.path);
      const state = b.lastError ? "error" : b.offline && b.dirty ? "offline" : b.saving ? "saving" : b.dirty ? "dirty" : "clean";
      const title = note ? extractTitle(b.doc.sliceString(0, 4000), b.path) /* the title is near the top: don't copy the whole note per keystroke */ : baseName(b.path);
      const indent = !note && this.editor ? indentOfView(this.editor.view) : null;
      const link = note && this.deps.confluence && b.doc.length > 3 && b.doc.sliceString(0, 3) === "---" ? (CONFLUENCE_RE.exec(b.doc.sliceString(0, 2000))?.[1] ?? "") : "";
      const key = JSON.stringify([b.path, title, state, b.lastError ?? "", indent, link]);
      if (key === this.headerDrawn) return;
      this.headerDrawn = key;
      // A file in an outside folder isn't in the notes repository: it has no Trash and no history here.
      const outside = b.path.startsWith("@");
      this.deleteBtn.hidden = outside;
      this.historyBtn.hidden = outside;
      this.titleEl.textContent = title;
      this.titleEl.title = this.deps.pathTitle?.(b.path) ?? b.path;
      if (this.crumbsFor !== b.path) this.renderCrumbs(b.path);
      this.langEl.hidden = note;
      this.imageBtn.hidden = !note;
      this.calcBtn.hidden = !this.deps.calculator;
      this.micBtn.hidden = !note || !this.deps.dictate?.on();
      const wasLinked = this.confluenceUrl;
      this.confluenceUrl = link;
      this.confluenceEl.hidden = !link;
      if (link && (!wasLinked || this.confluenceFor !== b.path)) this.deps.confluence?.opened(b.path);
      this.confluenceFor = link ? b.path : "";
      const lang = note ? "" : (languageName(b.path) ?? "");
      const ind = indent?.indent;
      this.langEl.textContent = ind ? `${lang} · ${ind.style === "tab" ? "Tabs" : `${ind.size} spaces`}` : lang;
      this.langEl.title = indent
        ? { editorconfig: "Indentation from .editorconfig", detected: "Indentation detected from the file", default: "No .editorconfig and no indentation to go by: the language's default" }[indent.from]
        : "";
      this.dotEl.className = `dirty-dot ${state}`;
      this.dotEl.title = {
        error: `Not saved: ${b.lastError}`,
        offline: "Saved on this device; syncs when the connection is back",
        saving: "Saving…",
        dirty: "Unsaved changes",
        clean: "Saved",
      }[state];
    });
  }

  get linkedNote(): string | null {
    return this.confluenceUrl ? this.confluenceFor || null : null;
  }

  /** Draw the header again (an add-on's button came or went). */
  redrawHeader(): void {
    this.headerDrawn = "";
    this.refreshHeader();
  }

  setDictating(on: boolean): void {
    this.micBtn.classList.toggle("on", on);
    this.micBtn.setAttribute("aria-pressed", String(on));
  }

  /** How the linked page's syncing stands (the chip's colour and tooltip). */
  setConfluence(st: { path: string; state: string; message: string }, label: string): void {
    if (st.path !== this.notePath) return;
    this.confluenceEl.dataset.state = st.state;
    this.confluenceEl.title = [label, st.message].filter(Boolean).join("\n") + "\nClick for Confluence options";
  }

  private async onDelete(): Promise<void> {
    if (this.notePath) await this.deps.deleteNote(this.notePath);
  }

  private teardown(): void {
    this.editor?.destroy();
    this.editor = null;
    this.buffer = null;
    this.selectedIn = null;
  }

  destroy(): void {
    this.loadSeq++;
    this.teardown();
    document.removeEventListener("dragend", this.onDragEnd);
    this.el.remove();
  }
}

export class PaneGrid {
  readonly el: HTMLElement;
  private readonly panes = new Map<string, Pane>();
  private readonly deps: PaneDeps;

  /** The split-view dividers: drag to resize (double-click: back to the middle). */
  private readonly colSplit: HTMLElement;
  private readonly rowSplit: HTMLElement;

  constructor(deps: PaneDeps) {
    this.deps = deps;
    this.colSplit = this.splitter("col");
    this.rowSplit = this.splitter("row");
    this.el = h("div", { class: "pane-grid" }, this.colSplit, this.rowSplit);
    // Read layout only when the grid has panes to split (one pane: nothing to place).
    if (typeof ResizeObserver !== "undefined") new ResizeObserver(() => this.el.classList.contains("multi") && this.placeSplits()).observe(this.el);
  }

  private splitter(axis: "col" | "row"): HTMLElement {
    const el = h("div", {
      class: `pane-split pane-split-${axis}`,
      role: "separator",
      tabindex: "0",
      "aria-orientation": axis === "col" ? "vertical" : "horizontal",
      title: "Drag to resize (double-click: equal sizes)",
    });
    const set = (f: number, save: boolean) => {
      const split = { ...this.deps.workspace.state.split, [axis]: f };
      this.applySplit(split);
      if (save) this.deps.workspace.setSplit({ [axis]: f });
    };
    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      this.el.classList.add("splitting", `splitting-${axis}`);
      let last = this.deps.workspace.state.split[axis];
      const move = (ev: PointerEvent) => {
        const span = this.splitSpan(axis);
        if (!span) return;
        last = clampSplit(((axis === "col" ? ev.clientX : ev.clientY) - span.start) / (span.end - span.start));
        set(last, false);
      };
      const up = () => {
        el.removeEventListener("pointermove", move);
        el.removeEventListener("lostpointercapture", up);
        this.el.classList.remove("splitting", `splitting-${axis}`);
        set(last, true);
        this.remeasure();
      };
      el.addEventListener("pointermove", move);
      el.addEventListener("pointerup", up, { once: true });
      el.addEventListener("lostpointercapture", up, { once: true });
    });
    el.addEventListener("dblclick", () => {
      set(0.5, true);
      this.remeasure();
    });
    el.addEventListener("keydown", (e) => {
      const back = axis === "col" ? "ArrowLeft" : "ArrowUp";
      const fwd = axis === "col" ? "ArrowRight" : "ArrowDown";
      if (e.key !== back && e.key !== fwd) return;
      e.preventDefault();
      const step = e.shiftKey ? 0.1 : 0.02;
      set(clampSplit(this.deps.workspace.state.split[axis] + (e.key === fwd ? step : -step)), true);
    });
    return el;
  }

  /** The panes either side of a divider, by grid area (layout 3 splits only its right column). */
  private splitPanes(axis: "col" | "row"): [HTMLElement, HTMLElement] | null {
    const { layout, panes } = this.deps.workspace.state;
    const at = (i: number) => this.panes.get(panes[i]?.id ?? "")?.el ?? null;
    let pair: [HTMLElement | null, HTMLElement | null] = [null, null];
    if (axis === "col" && (layout === "2v" || layout === "3" || layout === "2x2")) pair = [at(0), at(1)];
    if (axis === "row" && layout === "2h") pair = [at(0), at(1)];
    if (axis === "row" && layout === "3") pair = [at(1), at(2)];
    if (axis === "row" && layout === "2x2") pair = [at(0), at(2)];
    return pair[0] && pair[1] ? [pair[0], pair[1]] : null;
  }

  /** Screen coordinates the divider moves between (from the first pane's start to the second's end). */
  private splitSpan(axis: "col" | "row"): { start: number; end: number } | null {
    const pair = this.splitPanes(axis);
    if (!pair) return null;
    const [a, b] = [pair[0].getBoundingClientRect(), pair[1].getBoundingClientRect()];
    const span = axis === "col" ? { start: a.left, end: b.right } : { start: a.top, end: b.bottom };
    return span.end - span.start > 20 ? span : null;
  }

  private applySplit(split: { col: number; row: number }): void {
    this.el.style.setProperty("--split-c1", `minmax(0, ${split.col}fr)`);
    this.el.style.setProperty("--split-c2", `minmax(0, ${1 - split.col}fr)`);
    this.el.style.setProperty("--split-r1", `minmax(0, ${split.row}fr)`);
    this.el.style.setProperty("--split-r2", `minmax(0, ${1 - split.row}fr)`);
    if (!this.placing) this.placing = requestAnimationFrame(() => {
      this.placing = 0;
      this.placeSplits();
    });
  }
  private placing = 0;

  /** Put each divider over the gap between its panes (or hide it when this layout has none). */
  private placeSplits(): void {
    const pairs = { col: this.splitPanes("col"), row: this.splitPanes("row") };
    this.colSplit.hidden = !pairs.col;
    this.rowSplit.hidden = !pairs.row;
    if (!pairs.col && !pairs.row) return; // one pane: no layout read
    const grid = this.el.getBoundingClientRect();
    for (const axis of ["col", "row"] as const) {
      const el = axis === "col" ? this.colSplit : this.rowSplit;
      const pair = pairs[axis];
      if (!pair) continue;
      const [a, b] = [pair[0].getBoundingClientRect(), pair[1].getBoundingClientRect()];
      if (axis === "col") {
        el.style.left = `${(a.right + b.left) / 2 - grid.left}px`;
        el.style.top = "0px";
        el.style.height = `${grid.height}px`;
        el.style.width = "";
      } else {
        el.style.top = `${(a.bottom + b.top) / 2 - grid.top}px`;
        // 2x2: one divider across both columns; layout 3: across the right column only.
        const wide = this.deps.workspace.state.layout !== "3";
        el.style.left = wide ? "0px" : `${Math.min(a.left, b.left) - grid.left}px`;
        el.style.width = wide ? `${grid.width}px` : `${Math.max(a.right, b.right) - Math.min(a.left, b.left)}px`;
        el.style.height = "";
      }
    }
  }

  /** Reconcile DOM panes with workspace state. DOM order never changes; grid-area places them. */
  render(): void {
    const { state } = this.deps.workspace;
    this.el.dataset.layout = state.layout;
    const ids = new Set(state.panes.map((p) => p.id));
    for (const [id, pane] of this.panes) {
      if (!ids.has(id)) {
        pane.destroy();
        this.panes.delete(id);
      }
    }
    state.panes.forEach((ps, i) => {
      let pane = this.panes.get(ps.id);
      if (!pane) {
        pane = new Pane(ps.id, this.deps);
        this.panes.set(ps.id, pane);
        this.el.insertBefore(pane.el, this.colSplit); // panes first, dividers last (`.pane:nth-child(n)` stays the n-th pane)
        void pane.show(ps);
      } else if (pane.notePath !== ps.notePath) {
        void pane.show(ps);
      }
      pane.renderTabs(ps);
      pane.el.style.gridArea = AREAS[i];
      pane.el.classList.toggle("active", ps.id === state.activePaneId);
    });
    this.el.classList.toggle("multi", state.panes.length > 1);
    this.applySplit(state.split);
  }

  applyEditorPrefs(p: EditorPrefs): void {
    for (const pane of this.panes.values()) pane.applyPrefs(p);
  }

  remeasure(): void {
    for (const pane of this.panes.values()) pane.remeasure();
  }

  /** Header buttons that depend on add-ons (dictation switched on or off). */
  redrawHeaders(): void {
    for (const pane of this.panes.values()) pane.redrawHeader();
  }

  setDictating(on: boolean): void {
    for (const pane of this.panes.values()) pane.setDictating(on);
  }

  /** The editor showing `path`: the active pane's if it does, else the first that does. */
  viewFor(path: string): EditorView | null {
    const active = this.panes.get(this.deps.workspace.state.activePaneId);
    if (active?.notePath === path && active.view) return active.view;
    for (const p of this.panes.values()) if (p.notePath === path && p.view) return p.view;
    return null;
  }

  /** Notes on show that are linked to Confluence pages. */
  linkedNotes(): string[] {
    return [...new Set([...this.panes.values()].map((p) => p.linkedNote).filter((p): p is string => Boolean(p)))];
  }

  /** A note's Confluence sync state changed. */
  confluenceStatus(st: { path: string; state: string; message: string }, label: string): void {
    for (const pane of this.panes.values()) pane.setConfluence(st, label);
  }

  /** The set of notes changed: restyle links, refresh backlinks. */
  notesChanged(): void {
    for (const ps of this.deps.workspace.state.panes) this.panes.get(ps.id)?.renderTabs(ps); // note titles may have changed
    for (const pane of this.panes.values()) {
      pane.refreshLinks();
      void pane.loadBacklinks();
    }
  }

  private backlinkTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * These notes' text was saved. "Linked from" (and unlinked mentions) of the
   * other notes on show may have changed with it: look again once the saves
   * pause. A pane showing a saved note itself has nothing to re-read, so typing
   * in a single pane asks the server nothing.
   */
  backlinksSoon(saved: ReadonlySet<string>): void {
    const others = [...this.panes.values()].some((p) => p.notePath && !saved.has(p.notePath));
    if (!others && !this.backlinkTimer) return;
    if (this.backlinkTimer) clearTimeout(this.backlinkTimer);
    this.backlinkTimer = setTimeout(() => {
      this.backlinkTimer = null;
      for (const pane of this.panes.values()) void pane.loadBacklinks();
    }, 1500);
  }

  /** In the active pane, select a match once its file has opened (find in files). */
  selectInActive(path: string, line: number, col: number, len: number): Promise<boolean> {
    return this.panes.get(this.deps.workspace.state.activePaneId)?.selectAt(path, line, col, len) ?? Promise.resolve(false);
  }

  focusActive(): void {
    this.panes.get(this.deps.workspace.state.activePaneId)?.focus();
  }

  /** The active pane's editor (the command palette and the outline use it). */
  activeView(): EditorView | null {
    return this.panes.get(this.deps.workspace.state.activePaneId)?.view ?? null;
  }
}
