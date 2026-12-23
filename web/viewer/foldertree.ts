// The viewer modes' side of the window: a box to type or paste a path into,
// the usual places, and a tree of this computer's folders that opens a branch
// at a time (each branch is one listing from the server). The PDF mode's tree
// also shows the PDFs in each open folder; pictures show in the grid instead.

import type { ViewerEntry, ViewerListing } from "../../shared/types.ts";
import { joinPath, type ViewerKind } from "../../shared/viewer.ts";
import { api } from "../api.ts";
import { h, icons } from "../ui/dom.ts";

interface Node {
  path: string;
  name: string;
  parent: string | null;
  /** Sub-folder names; null until the folder has been listed. */
  dirs: string[] | null;
  files: ViewerEntry[];
  open: boolean;
}

/** Rows drawn under one folder; a folder of more says so. */
const MAX_ROWS = 1500;

export interface FolderTreeOpts {
  kind: ViewerKind;
  /** Rows for the mode's files under each open folder (PDFs). */
  files: boolean;
  /** A folder was gone to and listed. */
  onFolder: (listing: ViewerListing) => void;
  /** A file's row was clicked, or its path was typed in the box. */
  onFile?: (path: string) => void;
  /** A path typed in the box was gone to: where the keyboard goes next (without this, the tree). */
  onEntered?: () => void;
}

export class FolderTree {
  readonly el: HTMLElement;
  private readonly opts: FolderTreeOpts;
  private readonly pathInput: HTMLInputElement;
  private readonly placesEl: HTMLElement;
  private readonly treeEl: HTMLElement;
  private readonly errorEl: HTMLElement;
  private readonly nodes = new Map<string, Node>();
  private roots: string[] = [];
  private sep = "/";
  private selected: string | null = null;
  private activeFile: string | null = null;
  /** The folder showing in the mode (the last one gone to). */
  current: ViewerListing | null = null;
  /** Bumped by each go(): a slow listing can't land over a later one. */
  private seq = 0;

  constructor(opts: FolderTreeOpts) {
    this.opts = opts;
    this.pathInput = h("input", {
      class: "text-input vt-path",
      type: "text",
      spellcheck: "false",
      autocomplete: "off",
      "aria-label": opts.files ? "Folder or PDF path" : "Folder path",
      placeholder: opts.files ? "Paste a folder's or PDF's path" : "Paste a folder's path",
    });
    this.pathInput.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      // Once there, the keys belong to what was gone to, not to the box (unless the focus has moved on meanwhile).
      void this.go(this.pathInput.value).then((l) => {
        if (!l || document.activeElement !== this.pathInput) return;
        if (this.opts.onEntered) this.opts.onEntered();
        else this.treeEl.focus({ preventScroll: true });
      });
    });
    this.placesEl = h("div", { class: "vt-places", role: "group", "aria-label": "Places" });
    this.errorEl = h("p", { class: "vt-error", role: "alert", hidden: true });
    this.treeEl = h("div", { class: "vt-tree", role: "tree", tabindex: "0", "aria-label": "Folders" });
    this.treeEl.addEventListener("click", (e) => this.clicked(e));
    this.treeEl.addEventListener("keydown", (e) => this.treeKey(e));
    this.el = h("div", { class: "vt" }, this.pathInput, this.placesEl, this.errorEl, this.treeEl);
  }

  /** Go to a folder (null: where pictures or documents usually are). A file's path goes to its folder and opens the file. */
  async go(path: string | null): Promise<ViewerListing | null> {
    const seq = ++this.seq;
    this.errorEl.hidden = true;
    let listing: ViewerListing;
    try {
      listing = await api.viewerList(this.opts.kind, path);
    } catch (err) {
      if (seq === this.seq) this.fail((err as Error).message);
      return null;
    }
    if (seq !== this.seq) return null;
    this.sep = listing.sep;
    this.adopt(listing).open = true;
    this.selected = listing.path;
    this.current = listing;
    this.pathInput.value = listing.path;
    this.renderPlaces(listing.places);
    await this.reveal(listing);
    if (seq !== this.seq) return null;
    this.render(true);
    this.opts.onFolder(listing);
    if (listing.select) this.opts.onFile?.(joinPath(listing.path, listing.select, listing.sep));
    return listing;
  }

  /** The folder showing, listed again (a file was added or taken away). */
  refresh(): Promise<ViewerListing | null> {
    return this.go(this.selected);
  }

  /** The file open in the mode (PDF mode marks its row). */
  setActiveFile(path: string | null): void {
    if (path === this.activeFile) return;
    this.activeFile = path;
    for (const row of this.treeEl.querySelectorAll<HTMLElement>('.vt-row[data-kind="file"]')) row.classList.toggle("active", row.dataset.path === path);
  }

  focusPath(): void {
    this.pathInput.focus();
    this.pathInput.select();
  }

  private fail(message: string): void {
    this.errorEl.textContent = message;
    this.errorEl.hidden = false;
  }

  private adopt(l: ViewerListing): Node {
    let n = this.nodes.get(l.path);
    if (!n) {
      n = { path: l.path, name: nameOf(l.path, l.sep), parent: l.parent, dirs: null, files: [], open: false };
      this.nodes.set(l.path, n);
    }
    n.parent = l.parent;
    n.dirs = l.dirs;
    n.files = l.files;
    return n;
  }

  /** Open every folder above this one, listing those not seen yet, so the tree shows where it is. */
  private async reveal(listing: ViewerListing): Promise<void> {
    let parent = listing.parent;
    let top = listing.path;
    while (parent) {
      let n = this.nodes.get(parent);
      if (!n || n.dirs === null) {
        try {
          n = this.adopt(await api.viewerList(this.opts.kind, parent, !this.opts.files));
        } catch {
          break; // a folder above can't be read: the tree starts here
        }
      }
      n.open = true;
      top = parent;
      parent = n.parent;
    }
    if (!this.roots.includes(top)) this.roots.push(top);
    // Windows: the other drives are roots too.
    for (const p of listing.places) if (/^[A-Za-z]:\\$/.test(p.path) && !this.roots.includes(p.path)) this.roots.push(p.path);
    this.roots.sort();
  }

  private child(parent: Node, name: string): Node {
    const path = joinPath(parent.path, name, this.sep);
    let n = this.nodes.get(path);
    if (!n) {
      n = { path, name, parent: parent.path, dirs: null, files: [], open: false };
      this.nodes.set(path, n);
    }
    return n;
  }

  private renderPlaces(places: { name: string; path: string }[]): void {
    this.placesEl.replaceChildren(
      ...places.map((p) => h("button", { class: "vt-place", type: "button", title: p.path, onclick: () => void this.go(p.path) }, p.name)),
    );
  }

  private render(showSelected = false): void {
    const rows: HTMLElement[] = [];
    const walk = (n: Node, depth: number): void => {
      rows.push(this.row(n, depth));
      if (!n.open || !n.dirs) return;
      for (const name of n.dirs.slice(0, MAX_ROWS)) walk(this.child(n, name), depth + 1);
      if (this.opts.files) for (const f of n.files.slice(0, MAX_ROWS)) rows.push(this.fileRow(joinPath(n.path, f.name, this.sep), f.name, depth + 1));
      if (n.dirs.length > MAX_ROWS || (this.opts.files && n.files.length > MAX_ROWS)) rows.push(h("div", { class: "vt-more", style: `padding-left:${(depth + 1) * 14 + 26}px` }, "…and more: paste a path above to go straight there"));
    };
    for (const root of this.roots) {
      const n = this.nodes.get(root) ?? { path: root, name: nameOf(root, this.sep), parent: null, dirs: null, files: [], open: false };
      this.nodes.set(root, n);
      walk(n, 0);
    }
    this.treeEl.replaceChildren(...rows);
    if (showSelected) this.treeEl.querySelector(".vt-row.selected")?.scrollIntoView({ block: "nearest" });
  }

  private row(n: Node, depth: number): HTMLElement {
    const leaf = n.dirs !== null && n.dirs.length === 0 && !(this.opts.files && n.files.length);
    return h(
      "div",
      {
        class: `vt-row${n.path === this.selected ? " selected" : ""}`,
        role: "treeitem",
        "aria-expanded": leaf ? undefined : String(n.open),
        "aria-selected": String(n.path === this.selected),
        "data-path": n.path,
        "data-kind": "dir",
        title: n.path,
        style: `padding-left:${depth * 14 + 6}px`,
      },
      h("span", { class: `vt-twist${n.open ? " open" : ""}${leaf ? " leaf" : ""}`, html: icons.chevronDown }),
      h("span", { class: "vt-icon", html: icons.folder }),
      h("span", { class: "vt-name" }, n.name),
    );
  }

  private fileRow(path: string, name: string, depth: number): HTMLElement {
    return h(
      "div",
      { class: `vt-row${path === this.activeFile ? " active" : ""}`, role: "treeitem", "data-path": path, "data-kind": "file", title: path, style: `padding-left:${depth * 14 + 6}px` },
      h("span", { class: "vt-twist leaf" }),
      h("span", { class: "vt-icon", html: icons.pdf }),
      h("span", { class: "vt-name" }, name),
    );
  }

  private clicked(e: MouseEvent): void {
    const target = e.target as Element;
    const row = target.closest<HTMLElement>(".vt-row");
    const path = row?.dataset.path;
    if (!row || !path) return;
    if (row.dataset.kind === "file") this.opts.onFile?.(path);
    else if (target.closest(".vt-twist")) void this.toggle(path);
    else void this.go(path);
  }

  /** Open or close a branch without going to it. */
  private async toggle(path: string): Promise<void> {
    const n = this.nodes.get(path);
    if (!n) return;
    if (!n.open && n.dirs === null) {
      try {
        this.adopt(await api.viewerList(this.opts.kind, path, !this.opts.files));
      } catch (err) {
        this.fail((err as Error).message);
        return;
      }
    }
    n.open = !n.open;
    this.render();
  }

  /** Arrow keys walk the rows; Enter goes to one; Right and Left open and close a branch. */
  private treeKey(e: KeyboardEvent): void {
    const rows = [...this.treeEl.querySelectorAll<HTMLElement>(".vt-row")];
    if (!rows.length) return;
    let at = rows.findIndex((r) => r.classList.contains("cursor"));
    if (at < 0) at = rows.findIndex((r) => r.classList.contains("selected"));
    const row = rows[Math.max(0, at)];
    const move = (to: number): void => {
      const next = rows[Math.min(rows.length - 1, Math.max(0, to))];
      for (const r of rows) r.classList.toggle("cursor", r === next);
      next.scrollIntoView({ block: "nearest" });
    };
    if (e.key === "ArrowDown") move(at + 1);
    else if (e.key === "ArrowUp") move(at - 1);
    else if (e.key === "Enter") {
      if (row.dataset.kind === "file") this.opts.onFile?.(row.dataset.path!);
      else void this.go(row.dataset.path!);
    } else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      const n = this.nodes.get(row.dataset.path ?? "");
      if (!n || row.dataset.kind === "file" || n.open === (e.key === "ArrowRight")) return;
      void this.toggle(n.path).then(() => this.treeEl.querySelector(`.vt-row[data-path="${CSS.escape(n.path)}"]`)?.classList.add("cursor"));
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }
}

/** A folder's own name; a root is its whole path ("/", "C:"). */
function nameOf(path: string, sep: string): string {
  const trimmed = path.endsWith(sep) && path.length > 1 ? path.slice(0, -1) : path;
  const at = trimmed.lastIndexOf(sep);
  return at < 0 || trimmed === sep ? trimmed : trimmed.slice(at + 1) || trimmed;
}
