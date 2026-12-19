// IDE mode's sidebar: a file tree of the current mode's folder (with any
// outside folders below it), and a Changes view (uncommitted files, then
// recent commits) that opens line diffs.

import type { ChangeEntry, CommitEntry, NoteMeta, OutsideFolder, ProjectGitStatus } from "../../shared/types.ts";
import { MODE_FOLDER, pathInMode, type Mode } from "../../shared/modes.ts";
import { baseName } from "../../shared/files.ts";
import { api } from "../api.ts";
import { h, icons, placeChildren, relativeTime, toast } from "./dom.ts";
import { FindPanel } from "./findinfiles.ts";
import { OutlinePanel } from "./outline.ts";
import { refreshGitMarks } from "../editor/cm.ts";
import type { EditorView } from "@codemirror/view";
import { dragKind, FOLDER_DRAG, makeFolderDraggable, makeNoteDraggable, NOTE_DRAG } from "./dnd.ts";

export interface ExplorerDeps {
  mode: () => Mode;
  open: (path: string, toSide: boolean) => void;
  showDiff: (req: DiffRequest) => void;
  /** Ask for a new file or folder name inside `base` (a full path ending in "/"). */
  newIn: (kind: "file" | "folder", base: string) => void;
  /** Ask for an outside folder's full path. */
  addOutside: () => void;
  /** Outside folders are offered only when this server is reachable from this computer alone. */
  local: () => boolean;
  /** Rename or move a file or folder (full paths); true when it worked. */
  move: (from: string, to: string) => Promise<boolean>;
  /** Move a file in the notes folder to the Trash (with Undo). */
  trash: (path: string) => void;
  /** Open a file with a range selected (find in files). */
  openAt: (path: string, line: number, col: number, len: number) => void;
  /** Save open editors (before replacing in files). */
  flush: () => Promise<void>;
  /** The active pane's editor (the Outline tab). */
  activeView: () => EditorView | null;
}

/** The tree a path belongs to: "" for the notes folder, "@<id>/" for an outside folder. */
function treeOf(full: string): string {
  return /^@[0-9a-f]{8}\//.exec(full)?.[0] ?? "";
}

/** One file's change. Each side is a commit ("HEAD" or a hash), "now" (the file as saved), or null (no file). */
export interface DiffRequest {
  path: string;
  status: ChangeEntry["status"];
  title: string;
  before: string | null;
  after: string | null;
}

type Tab = "files" | "changes" | "search" | "outline";

interface TreeDir {
  /** Full path of this folder ("Work/sensor", "@ab12cd34/src"). */
  full: string;
  dirs: Map<string, TreeDir>;
  files: NoteMeta[];
}

/** A file or folder to place in a tree: its full path, and its path inside the tree's root. */
interface TreeItem {
  full: string;
  rel: string;
  file?: NoteMeta;
}

/** What to ask git again: the notes folder, and/or these outside folders. */
export interface ChangesScope {
  notes: boolean;
  ids: string[];
}
/** Redraw only (an open commit, a busy button): ask git nothing. */
const REDRAW: ChangesScope = { notes: false, ids: [] };

/** Tree order: like localeCompare, with one shared collator (thousands of rows sort many times faster). */
const byName = new Intl.Collator(undefined, { numeric: false }).compare;

/** Where open folders are remembered on this device. */
const EXPANDED_KEY = "notes-app:ide-tree:v1";

type OutsideData = { files: NoteMeta[]; folders: string[] } | { error: string };

async function copy(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast("Path copied.", "info", [], 1500);
  } catch {
    toast(text, "info", [], 6000); // no clipboard here (plain http): show it to copy by hand
  }
}

const STATUS_LABEL: Record<ChangeEntry["status"], string> = { A: "Added", M: "Modified", D: "Deleted" };

export class Explorer {
  readonly el: HTMLElement;
  private readonly tabButtons: HTMLButtonElement[];
  private readonly filesEl: HTMLElement;
  private readonly changesEl: HTMLElement;
  private readonly find: FindPanel;
  private readonly outlinePanel: OutlinePanel;
  private filesView!: HTMLElement;
  private tab: Tab = "files";
  private files: NoteMeta[] = [];
  private folders: string[] = [];
  private outside: OutsideFolder[] = [];
  private outsideSeq = 0;
  private readonly outsideData = new Map<string, OutsideData>();
  /** Open folders, by tree key: "m:<path in mode>" or "o:<id>" / "o:<id>:<path>". */
  private readonly expanded = new Set<string>(loadExpanded());
  private activePath: string | null = null;
  private changesSeq = 0;
  /** The Changes tab's last answers from git, per mode. */
  private changesData: { mode: Mode; changes: ChangeEntry[]; commits: CommitEntry[]; projects: Map<string, ProjectGitStatus> } | null = null;
  private openCommit: string | null = null;
  /** Per project folder: files the owner unticked, and the commit message being written. */
  private readonly unticked = new Map<string, Set<string>>();
  private readonly commitMsg = new Map<string, string>();
  private busy: string | null = null;
  private readonly deps: ExplorerDeps;

  constructor(deps: ExplorerDeps) {
    this.deps = deps;
    this.tabButtons = (["files", "search", "changes", "outline"] as Tab[]).map((t) =>
      h("button", { type: "button", "data-tab": t, "aria-pressed": String(t === this.tab), onclick: () => this.setTab(t) }, { files: "Files", search: "Search", changes: "Changes", outline: "Outline" }[t]),
    );
    this.outlinePanel = new OutlinePanel({ activeView: deps.activeView, activePath: () => this.activePath });
    this.find = new FindPanel({ mode: deps.mode, outside: () => (deps.local() ? this.outside : []), openAt: deps.openAt, flush: deps.flush });
    this.filesEl = h("div", { class: "tree", role: "tree", "aria-label": "Files" });
    this.filesEl.addEventListener("contextmenu", (e) => this.onContextMenu(e));
    this.filesEl.addEventListener("keydown", (e) => this.onTreeKey(e));
    // Dropping on empty space in the tree moves a file or folder to the top of the mode's folder.
    this.filesEl.addEventListener("dragover", (e) => {
      if ((e.target as Element).closest(".tree-row") || !dragKind(e)) return;
      e.preventDefault();
    });
    this.filesEl.addEventListener("drop", (e) => {
      if ((e.target as Element).closest(".tree-row")) return;
      const from = e.dataTransfer?.getData(NOTE_DRAG) || e.dataTransfer?.getData(FOLDER_DRAG);
      if (!from || treeOf(from)) return;
      e.preventDefault();
      void this.deps.move(from, `${MODE_FOLDER[this.deps.mode()]}/${baseName(from)}`);
    });
    this.changesEl = h("div", { class: "changes", hidden: true, "aria-label": "Changes" });
    this.el = h(
      "div",
      { class: "explorer" },
      h(
        "div",
        { class: "explorer-bar" },
        h("div", { class: "segmented mode-switch explorer-tabs", role: "group", "aria-label": "Explorer view" }, ...this.tabButtons),
      ),
      (this.filesView = h("div", { class: "files-view" }, h("div", { class: "tree-tools" },
        h("button", {
          type: "button",
          class: "icon-btn explorer-newfolder",
          title: "New folder",
          "aria-label": "New folder",
          html: icons.folderPlus,
          onclick: () => this.deps.newIn("folder", `${MODE_FOLDER[this.deps.mode()]}/`),
        }),
        h("button", {
          type: "button",
          class: "icon-btn explorer-reveal",
          title: "Show the open file in the tree",
          "aria-label": "Show the open file in the tree",
          html: icons.target,
          onclick: () => this.reveal(this.activePath),
        }),
        h("button", {
          type: "button",
          class: "icon-btn explorer-collapse",
          title: "Collapse all folders",
          "aria-label": "Collapse all folders",
          html: icons.collapse,
          onclick: () => {
            this.expanded.clear();
            this.renderTree();
          },
        }),
      ), this.filesEl)),
      this.find.el,
      this.changesEl,
      this.outlinePanel.el,
    );
  }

  get showingChanges(): boolean {
    return this.tab === "changes";
  }

  setTab(t: Tab): void {
    this.tab = t;
    for (const b of this.tabButtons) b.setAttribute("aria-pressed", String(b.dataset.tab === t));
    this.filesView.hidden = t !== "files";
    this.changesEl.hidden = t !== "changes";
    this.find.el.hidden = t !== "search";
    this.outlinePanel.setVisible(t === "outline");
    if (t === "search") this.find.focus();
    if (t === "changes") void this.refreshChanges();
  }

  /** True when the tree already shows this folder of the notes folder (a file saved there needs no folder refresh). */
  hasFolder(dir: string): boolean {
    return this.folders.includes(dir);
  }

  /**
   * Saved or changed files in outside folders ("@id/…", from a save event): update
   * the lists already loaded instead of fetching them again. A file in a folder the
   * tree doesn't have yet reloads just that outside folder.
   */
  patchOutside(changed: NoteMeta[]): void {
    const reload = new Set<string>();
    for (const m of changed) {
      const id = /^@([0-9a-f]{8})\//.exec(m.path)?.[1];
      const data = id ? this.outsideData.get(id) : undefined;
      if (!id || !data || "error" in data) continue; // not loaded: nothing to update
      const dir = m.path.slice(0, m.path.lastIndexOf("/"));
      if (dir !== `@${id}` && !data.folders.includes(dir)) {
        reload.add(id);
        continue;
      }
      const i = data.files.findIndex((f) => f.path === m.path);
      if (i >= 0) data.files[i] = m;
      else data.files = [...data.files, m].sort((a, b) => (a.path < b.path ? -1 : 1));
    }
    if (reload.size) void Promise.all([...reload].map((id) => this.loadOutside(id))).then(() => this.renderTree());
    else this.renderTree();
  }

  setFiles(files: NoteMeta[], folders: string[] = this.folders): void {
    this.files = files;
    this.folders = folders;
    this.renderTree();
  }

  /** Re-read the outside folders and the contents of the open ones. */
  async refreshOutside(): Promise<void> {
    if (!this.deps.local()) {
      this.outsideSeq++;
      this.outside = [];
      return this.renderTree();
    }
    // Every list refresh calls this; an older reply arriving late (say, from before a
    // folder was removed) must not draw over a newer one.
    const seq = ++this.outsideSeq;
    let list: OutsideFolder[];
    try {
      list = await api.outside();
    } catch {
      list = [];
    }
    if (seq !== this.outsideSeq) return;
    await Promise.all(list.filter((o) => this.expanded.has(`o:${o.id}`)).map((o) => this.loadOutside(o.id)));
    if (seq !== this.outsideSeq) return;
    this.outside = list;
    this.renderTree();
  }

  /** Every loaded outside folder's files ("@id/…"), for quick open. */
  outsideFiles(): NoteMeta[] {
    if (!this.deps.local()) return [];
    const out: NoteMeta[] = [];
    for (const o of this.outside) {
      const data = this.outsideData.get(o.id);
      if (data && !("error" in data)) for (const f of data.files) out.push(f);
    }
    return out;
  }

  /** Load the lists of outside folders not opened yet (quick open searches them all). True if any was loaded. */
  async loadAllOutside(): Promise<boolean> {
    if (!this.deps.local()) return false;
    const missing = this.outside.filter((o) => !this.outsideData.has(o.id));
    if (!missing.length) return false;
    await Promise.all(missing.map((o) => this.loadOutside(o.id)));
    return true;
  }

  private async loadOutside(id: string): Promise<void> {
    try {
      const [files, folders] = await Promise.all([api.outsideFiles(id), api.outsideFolders(id)]);
      this.outsideData.set(id, { files, folders });
    } catch (err) {
      this.outsideData.set(id, { error: (err as Error).message });
    }
  }

  setActivePath(path: string | null): void {
    this.activePath = path;
    this.outlinePanel.activeChanged();
    if (path) {
      // Unfold the folders above the open file.
      const m = /^@([0-9a-f]{8})\/(.*)$/.exec(path);
      const parts = (m ? m[2] : pathInMode(path)).split("/");
      if (m) this.expanded.add(`o:${m[1]}`);
      for (let i = 1; i < parts.length; i++) this.expanded.add(m ? `o:${m[1]}:${parts.slice(0, i).join("/")}` : `m:${parts.slice(0, i).join("/")}`);
    }
    this.renderTree();
  }

  // --- files -------------------------------------------------------------------

  /**
   * Draw the tree. Rows are kept by what they show and reused, and only rows out of
   * place move, so a save or a refresh that changes little touches little (and keeps
   * hovers, focus and clicks in progress).
   */
  private renderTree(): void {
    // A name being typed in place: drawing now would put the row back and take the text box
    // away (a save, a sync or a new file can ask for a redraw at any moment). It waits.
    if (this.renameBox) {
      if (this.renameBox.isConnected && document.activeElement === this.renameBox) {
        this.redrawAfterRename = true;
        return;
      }
      this.renameBox = null;
    }
    this.redrawAfterRename = false;
    this.saveExpanded();
    this.nextRows = new Map();
    const rows: HTMLElement[] = [];
    const items: TreeItem[] = [
      ...this.folders.map((full) => ({ full, rel: pathInMode(`${full}/x`).slice(0, -2) })),
      ...this.files.map((f) => ({ full: f.path, rel: pathInMode(f.path), file: f })),
    ].filter((i) => i.rel);
    if (items.length) rows.push(...this.treeRows(items, "m", 0));
    else rows.push(this.reuse("empty", () => h("p", { class: "list-empty" }, "No files yet. Press + to add one, e.g. scripts/hello.py")));

    if (this.deps.local()) {
      rows.push(
        this.reuse("outside-head", () =>
          h(
            "div",
            { class: "outside-head" },
            h("h3", { class: "changes-head" }, "Outside folders"),
            h("button", { type: "button", class: "btn btn-small outside-add", title: "Show a folder from this computer here (it isn't synced)", onclick: () => this.deps.addOutside() }, "Add folder…"),
          ),
        ),
      );
      if (!this.outside.length) rows.push(this.reuse("outside-empty", () => h("p", { class: "changes-empty" }, "Project folders elsewhere on this computer. Not synced through your notes.")));
      for (const o of this.outside) rows.push(...this.outsideRows(o));
    }
    this.rowCache = this.nextRows;
    this.nextRows = null;
    placeChildren(this.filesEl, rows);
    this.markActive();
  }

  /** The text box of a rename in progress, and whether a redraw was asked for meanwhile. */
  private renameBox: HTMLInputElement | null = null;
  private redrawAfterRename = false;

  /** Rows from the last draw, by what they show; the draw in progress collects the ones it uses. */
  private rowCache = new Map<string, HTMLElement>();
  private nextRows: Map<string, HTMLElement> | null = null;
  private reuse(key: string, make: () => HTMLElement): HTMLElement {
    const el = this.nextRows!.get(key) ?? this.rowCache.get(key) ?? make();
    this.nextRows!.set(key, el);
    return el;
  }

  /** The open file's row is marked; only rows that change are touched. */
  private markActive(): void {
    for (const el of [...this.filesEl.getElementsByClassName("active")]) {
      if ((el as HTMLElement).dataset.path !== this.activePath) el.classList.remove("active");
    }
    if (this.activePath) this.filesEl.querySelector(`.tree-file[data-path="${CSS.escape(this.activePath)}"]`)?.classList.add("active");
  }

  /** Open folders are remembered on this device (per tree key), so a reload shows the tree as it was. */
  private saveExpanded(): void {
    const keys = [...this.expanded].sort().slice(0, 1000);
    const s = keys.join("\n");
    if (s === this.expandedSaved) return;
    this.expandedSaved = s;
    try {
      localStorage.setItem(EXPANDED_KEY, JSON.stringify(keys));
    } catch {
      /* private window: just not remembered */
    }
  }
  private expandedSaved = "";

  private outsideRows(o: OutsideFolder): HTMLElement[] {
    const key = `o:${o.id}`;
    const open = this.expanded.has(key);
    const rows: HTMLElement[] = [
      this.reuse(`o|${o.id}|${o.name}|${o.path}|${open}`, () => this.dirLine(
        key,
        o.name,
        0,
        `@${o.id}/`,
        `${o.path} (on this computer, not synced)`,
        h("button", {
          type: "button",
          class: "icon-btn tree-act",
          title: "Remove from the list (the folder and its files stay on disk)",
          "aria-label": `Remove ${o.name} from the list`,
          html: icons.close,
          onclick: async (e: Event) => {
            e.stopPropagation();
            await api.removeOutside(o.id).catch(() => undefined);
            this.outsideData.delete(o.id);
            await this.refreshOutside();
          },
        }),
        true,
      )),
    ];
    if (!open) return rows;
    const data = this.outsideData.get(o.id);
    if (!data) rows.push(this.reuse(`o-loading|${o.id}`, () => h("p", { class: "changes-empty tree-note" }, "Loading…")));
    else if ("error" in data) rows.push(this.reuse(`o-error|${o.id}|${data.error}`, () => h("p", { class: "changes-empty tree-note" }, data.error)));
    else {
      const prefix = `@${o.id}/`;
      const items: TreeItem[] = [
        ...data.folders.map((full) => ({ full, rel: full.slice(prefix.length) })),
        ...data.files.map((f) => ({ full: f.path, rel: f.path.slice(prefix.length), file: f })),
      ];
      if (items.length) rows.push(...this.treeRows(items, key, 1));
      else rows.push(this.reuse(`o-none|${o.id}`, () => h("p", { class: "changes-empty tree-note" }, "No text or code files here.")));
    }
    return rows;
  }

  /** Rows for one tree: folders first (open ones expanded), then files. */
  private treeRows(items: TreeItem[], keyBase: string, baseDepth: number): HTMLElement[] {
    const prefixOf = (i: TreeItem) => i.full.slice(0, i.full.length - i.rel.length);
    const root: TreeDir = { full: prefixOf(items[0]).replace(/\/$/, ""), dirs: new Map(), files: [] };
    for (const it of items) {
      const parts = it.rel.split("/");
      const dirParts = it.file ? parts.slice(0, -1) : parts;
      let dir = root;
      let relSoFar = "";
      for (const p of dirParts) {
        relSoFar = relSoFar ? `${relSoFar}/${p}` : p;
        let next = dir.dirs.get(p);
        if (!next) dir.dirs.set(p, (next = { full: prefixOf(it) + relSoFar, dirs: new Map(), files: [] }));
        dir = next;
      }
      if (it.file) dir.files.push(it.file);
    }
    const rows: HTMLElement[] = [];
    const walk = (dir: TreeDir, relPrefix: string, depth: number) => {
      for (const name of [...dir.dirs.keys()].sort(byName)) {
        const rel = relPrefix ? `${relPrefix}/${name}` : name;
        const key = `${keyBase}:${rel}`;
        const sub = dir.dirs.get(name)!;
        const line = this.reuse(`d|${key}|${depth}|${sub.full}|${this.expanded.has(key)}`, () => {
          const line = this.dirLine(key, name, depth, `${sub.full}/`, sub.full, null, false);
          const dirRow = line.querySelector<HTMLElement>(".tree-dir")!;
          dirRow.dataset.full = sub.full;
          makeFolderDraggable(dirRow, sub.full);
          this.acceptDrops(dirRow, sub.full, key);
          return line;
        });
        rows.push(line);
        if (this.expanded.has(key)) walk(sub, rel, depth + 1);
      }
      for (const f of [...dir.files].sort((a, b) => byName(baseName(a.path), baseName(b.path)))) {
        const row = this.reuse(`f|${f.path}|${depth}|${f.conflict}`, () => this.fileRow(f, depth));
        rows.push(row);
      }
    };
    walk(root, "", baseDepth);
    return rows;
  }

  private fileRow(f: NoteMeta, depth: number): HTMLElement {
        const row = h(
          "button",
          {
            type: "button",
            class: `tree-row tree-file${f.conflict ? " is-conflict" : ""}`,
            role: "treeitem",
            "data-path": f.path,
            "data-full": f.path,
            title: f.path,
            style: `--depth:${depth}`,
            onclick: (e: MouseEvent) => this.deps.open(f.path, e.metaKey || e.ctrlKey),
          },
          h("span", { class: "tree-chevron", "aria-hidden": "true" }),
          h("span", { class: "tree-name" }, baseName(f.path)),
        );
        makeNoteDraggable(row, f.path);
        return row;
  }

  /** A folder row: click to open/close; hover shows "new file here" (and any extra action). */
  private dirLine(key: string, name: string, depth: number, base: string, title: string, extra: HTMLElement | null, outsideRoot: boolean): HTMLElement {
    const open = this.expanded.has(key);
    return h(
      "div",
      { class: "tree-line" },
      h(
        "button",
        {
          type: "button",
          class: `tree-row tree-dir${outsideRoot ? " tree-outside" : ""}`,
          role: "treeitem",
          "aria-expanded": String(open),
          "data-key": key,
          title,
          style: `--depth:${depth}`,
          onclick: async () => {
            if (this.expanded.has(key)) this.expanded.delete(key);
            else {
              this.expanded.add(key);
              const id = /^o:([0-9a-f]{8})$/.exec(key)?.[1];
              if (id && !this.outsideData.has(id)) {
                this.renderTree();
                await this.loadOutside(id);
              }
            }
            this.renderTree();
          },
        },
        h("span", { class: `tree-chevron${open ? " open" : ""}`, "aria-hidden": "true" }, "›"),
        h("span", { class: "tree-icon", html: outsideRoot ? icons.folderLink : icons.folder }),
        h("span", { class: "tree-name" }, name),
      ),
      h(
        "span",
        { class: "tree-acts" },
        h("button", {
          type: "button",
          class: "icon-btn tree-act",
          title: `New file in ${name}`,
          "aria-label": `New file in ${name}`,
          html: icons.plus,
          onclick: (e: Event) => {
            e.stopPropagation();
            this.expanded.add(key);
            this.deps.newIn("file", base);
          },
        }),
        h("button", {
          type: "button",
          class: "icon-btn tree-act",
          title: `New folder in ${name}`,
          "aria-label": `New folder in ${name}`,
          html: icons.folderPlus,
          onclick: (e: Event) => {
            e.stopPropagation();
            this.expanded.add(key);
            this.deps.newIn("folder", base);
          },
        }),
        extra,
      ),
    );
  }

  // --- tree actions ---------------------------------------------------------------

  /** Ctrl+Shift+F in IDE mode: the Search tab, starting with `text` if given. */
  showSearch(text?: string): void {
    this.setTab("search");
    this.find.focus(text);
  }

  /** The mode changed: Search looks there now. */
  modeChanged(): void {
    this.find.modeChanged();
  }

  outsideName(id: string): string | undefined {
    return this.outside.find((o) => o.id === id)?.name;
  }

  /** Unfold the folders above `path`, select it, and scroll it into view. */
  reveal(path: string | null): void {
    if (!path) return;
    if (this.tab !== "files") this.setTab("files");
    const file = this.files.some((f) => f.path === path) || /\.[^/]+$/.test(path);
    if (file) this.setActivePath(path);
    else {
      // A folder: unfold it and the ones above it.
      const m = /^@([0-9a-f]{8})(?:\/(.*))?$/.exec(path);
      const parts = (m ? (m[2] ?? "") : pathInMode(`${path}/x`).slice(0, -2)).split("/").filter(Boolean);
      if (m) this.expanded.add(`o:${m[1]}`);
      for (let i = 1; i <= parts.length; i++) this.expanded.add(m ? `o:${m[1]}:${parts.slice(0, i).join("/")}` : `m:${parts.slice(0, i).join("/")}`);
      this.renderTree();
    }
    requestAnimationFrame(() => this.filesEl.querySelector<HTMLElement>(`.tree-file[data-path="${CSS.escape(path)}"], .tree-dir[data-full="${CSS.escape(path)}"]`)?.scrollIntoView({ block: "nearest" }));
  }

  /** Dropping a file or folder on a folder row moves it inside. */
  private acceptDrops(row: HTMLElement, folder: string, key: string): void {
    row.addEventListener("dragover", (e) => {
      if (!dragKind(e)) return;
      e.preventDefault();
      row.classList.add("drop-target");
    });
    row.addEventListener("dragleave", () => row.classList.remove("drop-target"));
    row.addEventListener("drop", (e) => {
      row.classList.remove("drop-target");
      const from = e.dataTransfer?.getData(NOTE_DRAG) || e.dataTransfer?.getData(FOLDER_DRAG);
      if (!from) return;
      e.preventDefault();
      e.stopPropagation();
      if (treeOf(from) !== treeOf(folder)) return void toast("Files can only move within the same folder tree.", "info", [], 3000);
      if (from === folder || folder.startsWith(`${from}/`)) return;
      const to = `${folder}/${baseName(from)}`;
      if (to === from) return;
      this.expanded.add(key);
      void this.deps.move(from, to);
    });
  }

  private menu: HTMLElement | null = null;

  private closeMenu = (): void => {
    this.menu?.remove();
    this.menu = null;
    document.removeEventListener("mousedown", this.onOutsideMenu, true);
  };

  private onOutsideMenu = (e: MouseEvent): void => {
    if (this.menu && !this.menu.contains(e.target as Node)) this.closeMenu();
  };

  private onContextMenu(e: MouseEvent): void {
    const row = (e.target as Element).closest<HTMLElement>(".tree-row");
    const full = row?.dataset.full;
    if (!row || !full) return;
    e.preventDefault();
    const isDir = row.classList.contains("tree-dir");
    const inNotes = !treeOf(full);
    const items: [string, () => void][] = isDir
      ? [
          ["New file…", () => this.deps.newIn("file", `${full}/`)],
          ["New folder…", () => this.deps.newIn("folder", `${full}/`)],
          ["Rename…", () => this.startRename(row, full)],
          ["Copy path", () => void copy(full)],
        ]
      : [
          ["Open to the side", () => this.deps.open(full, true)],
          ["Rename…", () => this.startRename(row, full)],
          ...(inNotes ? ([["Move to Trash", () => this.deps.trash(full)]] as [string, () => void][]) : []),
          ["Copy path", () => void copy(full)],
        ];
    this.closeMenu();
    this.menu = h(
      "div",
      { class: "context-menu", role: "menu" },
      ...items.map(([label, run]) =>
        h("button", { type: "button", role: "menuitem", onclick: () => (this.closeMenu(), run()) }, label),
      ),
    );
    document.body.append(this.menu);
    const r = this.menu.getBoundingClientRect();
    this.menu.style.left = `${Math.min(e.clientX, innerWidth - r.width - 4)}px`;
    this.menu.style.top = `${Math.min(e.clientY, innerHeight - r.height - 4)}px`;
    this.menu.querySelector<HTMLElement>("button")?.focus();
    this.menu.addEventListener("keydown", (k) => {
      if (k.key === "Escape") this.closeMenu();
    });
    document.addEventListener("mousedown", this.onOutsideMenu, true);
  }

  /** F2 renames, Delete moves to the Trash (notes folder only). */
  private onTreeKey(e: KeyboardEvent): void {
    const row = (e.target as Element).closest<HTMLElement>(".tree-row");
    const full = row?.dataset.full;
    if (!row || !full || (e.target as Element).tagName === "INPUT") return;
    if (e.key === "F2") {
      e.preventDefault();
      this.startRename(row, full);
    } else if (e.key === "Delete" && row.classList.contains("tree-file") && !treeOf(full)) {
      e.preventDefault();
      this.deps.trash(full);
    }
  }

  /** Rename in place: Enter keeps it, Escape (or clicking away) doesn't. */
  private startRename(row: HTMLElement, full: string): void {
    const old = baseName(full);
    const input = h("input", { class: "tree-rename", value: old, spellcheck: "false", "aria-label": `New name for ${old}` }) as HTMLInputElement;
    let done = false;
    const finish = async (keep: boolean) => {
      if (done) return;
      done = true;
      if (this.renameBox === input) this.renameBox = null;
      const name = input.value.trim();
      if (keep && name && name !== old && !name.includes("/")) {
        const dir = full.slice(0, full.length - old.length);
        const moved = await this.deps.move(full, dir + name);
        // Not moved, or moved but a redraw that was held back hasn't happened since: draw now.
        if (!moved || this.redrawAfterRename || input.isConnected) {
          this.rowCache.clear(); // the renamed row held the text box: draw it afresh
          this.renderTree();
        }
      } else {
        this.rowCache.clear(); // the renamed row held the text box: draw it afresh
        this.renderTree();
      }
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") {
        e.preventDefault();
        void finish(true);
      } else if (e.key === "Escape") {
        e.preventDefault();
        void finish(false);
      }
    });
    input.addEventListener("blur", () => void finish(false));
    // A text field inside the row's <button> doesn't take typing in every browser: swap the whole row.
    const editRow = h("div", { class: `tree-row tree-renaming ${row.classList.contains("tree-dir") ? "tree-dir" : "tree-file"}`, style: row.getAttribute("style") ?? "" }, h("span", { class: "tree-chevron", "aria-hidden": "true" }), input);
    row.replaceWith(editRow);
    this.renameBox = input;
    input.focus();
    // Select the name without its extension, like other editors.
    const dot = old.lastIndexOf(".");
    input.setSelectionRange(0, dot > 0 && row.classList.contains("tree-file") ? dot : old.length);
  }

  // --- changes -----------------------------------------------------------------

  /**
   * Redraw the Changes tab. With `only`, ask git again just for those: the notes
   * folder and/or some outside folders (a save in one project needn't re-run git
   * status in every other one); the rest comes from the last answers.
   */
  async refreshChanges(only?: ChangesScope): Promise<void> {
    const seq = ++this.changesSeq;
    const mode = this.deps.mode();
    let changes: ChangeEntry[];
    let commits: CommitEntry[];
    let projects: { o: OutsideFolder; s: ProjectGitStatus }[] = [];
    const outside = this.deps.local() ? this.outside : [];
    const last = this.changesData?.mode === mode ? this.changesData : null;
    const partial = only && last ? only : null;
    try {
      const askNotes = !partial || partial.notes;
      const ask = outside.filter((o) => !partial || partial.ids.includes(o.id) || !last!.projects.has(o.id));
      const [c, k, fresh] = await Promise.all([
        askNotes ? api.gitChanges(mode) : last!.changes,
        askNotes ? api.gitCommits(mode) : last!.commits,
        Promise.all(ask.map((o) => api.outsideGit(o.id).then((s) => [o.id, s] as const, () => null))),
      ]);
      changes = c;
      commits = k;
      const known = new Map(partial ? last!.projects : []);
      for (const f of fresh) if (f) known.set(f[0], f[1]);
      for (const id of [...known.keys()]) if (!outside.some((o) => o.id === id)) known.delete(id);
      if (seq === this.changesSeq) this.changesData = { mode, changes, commits, projects: known };
      projects = outside.map((o) => ({ o, s: known.get(o.id)! })).filter((p) => p.s?.repo);
    } catch (err) {
      if (seq === this.changesSeq) this.changesEl.replaceChildren(h("p", { class: "list-empty" }, `Couldn't read git history: ${(err as Error).message}`));
      return;
    }
    if (seq !== this.changesSeq) return;
    const fileRow = (c: ChangeEntry, before: string | null, after: string | null, subtitle: string) =>
      h(
        "button",
        {
          type: "button",
          class: "change-row",
          "data-path": c.path,
          title: `${STATUS_LABEL[c.status]}: ${c.path}`,
          onclick: () => this.deps.showDiff({ path: c.path, status: c.status, title: subtitle, before, after }),
        },
        h("span", { class: `change-status st-${c.status}` }, c.status),
        h("span", { class: "change-path" }, pathInMode(c.path)),
      );
    const out: HTMLElement[] = [h("h3", { class: "changes-head" }, "Not synced yet")];
    if (changes.length) {
      // Compare with the last commit; deleted files have no "now".
      for (const c of changes) out.push(fileRow(c, c.status === "A" ? null : "HEAD", c.status === "D" ? null : "now", "Not synced yet"));
    } else {
      out.push(h("p", { class: "changes-empty" }, "Nothing waiting: every change is committed."));
    }
    out.push(h("h3", { class: "changes-head" }, "Recent commits"));
    if (!commits.length) out.push(h("p", { class: "changes-empty" }, "No commits yet. With sync on, each sync records one."));
    for (const c of commits) {
      const open = this.openCommit === c.commit;
      const label = c.machine ? `${c.machine}` : c.message;
      out.push(
        h(
          "button",
          {
            type: "button",
            class: "commit-row",
            "aria-expanded": String(open),
            title: c.message,
            onclick: () => {
              this.openCommit = open ? null : c.commit;
              void this.refreshChanges(REDRAW);
            },
          },
          h("span", { class: `tree-chevron${open ? " open" : ""}`, "aria-hidden": "true" }, "›"),
          h("span", { class: "commit-label" }, label),
          h("span", { class: "commit-meta" }, `${c.files.length} file${c.files.length === 1 ? "" : "s"} · ${relativeTime(c.timeMs)}`),
        ),
      );
      if (open) {
        const when = new Date(c.timeMs).toLocaleString();
        for (const f of c.files) {
          out.push(fileRow(f, f.status === "A" ? null : c.parent, f.status === "D" ? null : c.commit, `${c.machine ?? "Commit"} · ${when}`));
        }
      }
    }
    for (const p of projects) out.push(...this.projectSection(p.o, p.s));
    // Keep typing in a commit box across a redraw (saves refresh this view).
    const focused = document.activeElement as HTMLInputElement | null;
    const focusId = focused?.classList.contains("commit-msg") ? focused.dataset.id : null;
    const caret = focusId ? focused!.selectionStart : null;
    this.changesEl.replaceChildren(...out);
    if (focusId) {
      const again = this.changesEl.querySelector<HTMLInputElement>(`.commit-msg[data-id="${focusId}"]`);
      again?.focus();
      if (again && caret !== null) again.setSelectionRange(caret, caret);
    }
  }

  /** Git for one outside folder that's a repository: branch, pull/push, changed files to tick, commit. */
  private projectSection(o: OutsideFolder, s: ProjectGitStatus): HTMLElement[] {
    const off = this.unticked.get(o.id) ?? new Set<string>();
    this.unticked.set(o.id, off);
    const busy = this.busy === o.id;
    const run = async (what: string, job: () => Promise<{ message?: string; commit?: string; status?: ProjectGitStatus }>) => {
      this.busy = o.id;
      void this.refreshChanges(REDRAW);
      let status: ProjectGitStatus | undefined;
      try {
        const r = await job();
        status = r.status;
        toast(r.commit ? `Committed ${r.commit} in ${o.name}.` : `${o.name}: ${r.message}`, "info");
      } catch (err) {
        toast(`${what} failed in ${o.name}: ${(err as Error).message}`, "error");
      } finally {
        this.busy = null;
        // The answer carries the folder's status from just after the commit/pull/push: draw that
        // rather than asking git again (a failure, or no earlier answers to patch, asks again).
        const last = this.changesData;
        if (status && last?.projects.has(o.id)) {
          last.projects.set(o.id, status);
          void this.refreshChanges(REDRAW);
        } else void this.refreshChanges({ notes: false, ids: [o.id] });
        refreshGitMarks(); // a commit or pull moved HEAD
      }
    };
    const sync = [s.ahead ? `↑${s.ahead}` : "", s.behind ? `↓${s.behind}` : ""].filter(Boolean).join(" ");
    const head = h(
      "div",
      { class: "project-head", "data-id": o.id },
      h(
        "h3",
        { class: "changes-head project-title", title: `${o.path}${s.upstream ? ` · tracking ${s.upstream}` : " · no upstream yet"}` },
        h("span", { class: "tree-icon", html: icons.folderLink }),
        `${o.name} · ${s.branch ?? "(no branch)"}`,
        sync ? h("span", { class: "project-sync" }, sync) : "",
      ),
      h("button", { type: "button", class: "btn btn-small project-pull", disabled: busy, title: "Pull (fast-forward only: never merges)", onclick: () => run("Pull", () => api.outsidePull(o.id)) }, "Pull"),
      h("button", { type: "button", class: "btn btn-small project-push", disabled: busy, title: "Push (never forced)", onclick: () => run("Push", () => api.outsidePush(o.id)) }, "Push"),
    );
    const rows: HTMLElement[] = [head];
    if (!s.changes.length) {
      rows.push(h("p", { class: "changes-empty" }, "No changes to commit."));
      return rows;
    }
    for (const c of s.changes) {
      const box = h("input", {
        type: "checkbox",
        class: "check commit-pick",
        checked: !off.has(c.path),
        "aria-label": `Include ${c.path} in the commit`,
        onchange: () => {
          if (box.checked) off.delete(c.path);
          else off.add(c.path);
        },
      }) as HTMLInputElement;
      rows.push(
        h(
          "div",
          { class: "change-line" },
          box,
          h(
            "button",
            {
              type: "button",
              class: "change-row",
              "data-path": c.path,
              title: `${STATUS_LABEL[c.status]}: ${c.path.slice(10)}`,
              onclick: () =>
                this.deps.showDiff({ path: c.path, status: c.status, title: `${o.name}, not committed yet`, before: c.status === "A" ? null : "HEAD", after: c.status === "D" ? null : "now" }),
            },
            h("span", { class: `change-status st-${c.status}` }, c.status),
            h("span", { class: "change-path" }, c.path.slice(10)),
          ),
        ),
      );
    }
    const msg = h("input", {
      type: "text",
      class: "commit-msg",
      "data-id": o.id,
      placeholder: "Commit message",
      "aria-label": `Commit message for ${o.name}`,
      value: this.commitMsg.get(o.id) ?? "",
      oninput: () => this.commitMsg.set(o.id, msg.value),
      onkeydown: (e: KeyboardEvent) => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) commit();
      },
    }) as HTMLInputElement;
    const commit = () => {
      const paths = s.changes.map((c) => c.path).filter((p) => !off.has(p));
      void run("Commit", async () => {
        const r = await api.outsideCommit(o.id, msg.value, paths);
        this.commitMsg.delete(o.id);
        off.clear();
        return r;
      });
    };
    rows.push(
      h(
        "div",
        { class: "commit-box" },
        msg,
        h("button", { type: "button", class: "btn btn-small btn-primary project-commit", disabled: busy, title: "Commit the ticked files (Ctrl+Enter)", onclick: commit }, "Commit"),
      ),
    );
    return rows;
  }
}

/** The text on each side of a change (empty where there was no file). */
export async function loadDiffSides(req: DiffRequest): Promise<{ before: string; after: string }> {
  const at = async (side: string | null): Promise<string> => {
    if (side === null) return "";
    if (side === "now") return (await api.read(req.path).catch(() => ({ text: "" }))).text;
    return (await api.gitFile(side, req.path).catch(() => ({ text: "" }))).text;
  };
  const [before, after] = await Promise.all([at(req.before), at(req.after)]);
  return { before: before.replace(/\r\n/g, "\n"), after: after.replace(/\r\n/g, "\n") };
}

function loadExpanded(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(EXPANDED_KEY) ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((k): k is string => typeof k === "string") : [];
  } catch {
    return [];
  }
}
