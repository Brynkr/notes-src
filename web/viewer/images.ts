// The image viewer mode (the top bar's picture button; its own chunk). In the
// spirit of FastStone Image Viewer: folders down the side, the folder's
// pictures as thumbnails, and Enter or a double click for the picture itself
// over the whole window (imageview.ts).
//
// Read-only: it shows pictures, it never renames, moves or deletes them.
//
// Speed: only the tiles near the view exist (a folder of thousands is a few
// dozen elements); thumbnails are made off the main thread, three at a time,
// newest request first, and kept in IndexedDB (thumbs.ts).

import type { ViewerListing } from "../../shared/types.ts";
import { formatBytes, joinPath, pathCrumbs, sortFiles, type ViewerSort } from "../../shared/viewer.ts";
import { h, icons } from "../ui/dom.ts";
import { viewerIcons } from "./icons.ts";
import { FolderTree } from "./foldertree.ts";
import { gridKey, gridLayout, scrollToShow, tilePosition, visibleRange, type GridLayout } from "./imagemath.ts";
import { PictureView, type Picture } from "./imageview.ts";
import type { ViewerMode } from "./mode.ts";
import { thumbnails, type Thumb } from "./thumbs.ts";

const KEY = "notes-app:images:v1";
const THUMB_SIZES = { min: 96, max: 320, step: 16, initial: 160 };

interface Saved {
  folder: string | null;
  thumb: number;
  sort: ViewerSort;
  desc: boolean;
}

type Item = { dir: true; name: string; path: string } | (Picture & { dir: false });

function load(): Saved {
  const s: Saved = { folder: null, thumb: THUMB_SIZES.initial, sort: "name", desc: false };
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Saved>;
    if (typeof raw.folder === "string") s.folder = raw.folder;
    if (typeof raw.thumb === "number" && raw.thumb >= THUMB_SIZES.min && raw.thumb <= THUMB_SIZES.max) s.thumb = raw.thumb;
    if (raw.sort === "name" || raw.sort === "date" || raw.sort === "size") s.sort = raw.sort;
    s.desc = raw.desc === true;
  } catch {
    /* storage blocked or damaged: the defaults */
  }
  return s;
}

export class ImagesMode implements ViewerMode {
  readonly el: HTMLElement;
  readonly side: HTMLElement;
  readonly bar: HTMLElement;
  private readonly tree: FolderTree;
  private readonly view: PictureView;
  private readonly scroller: HTMLElement;
  private readonly sizer: HTMLElement;
  private readonly empty: HTMLElement;
  private readonly infoLeft: HTMLElement;
  private readonly infoRight: HTMLElement;
  private readonly crumbs: HTMLElement;
  private readonly upBtn: HTMLButtonElement;
  private readonly sortSelect: HTMLSelectElement;
  private readonly orderBtn: HTMLButtonElement;
  private readonly saved = load();
  private listing: ViewerListing | null = null;
  private items: Item[] = [];
  /** How many of `items` are folders: they come first. */
  private dirCount = 0;
  private selected = -1;
  private layout: GridLayout = gridLayout(0, 0, this.saved.thumb);
  private readonly tiles = new Map<number, HTMLElement>();
  private frame = 0;
  private started = false;
  /** Folders gone through, for Back and Forward (Alt+← and →, the mouse's side buttons). */
  private past: string[] = [];
  private future: string[] = [];
  private stepping = false;

  constructor() {
    this.tree = new FolderTree({ kind: "images", files: false, onFolder: (l) => this.showFolder(l), onEntered: () => this.scroller.focus({ preventScroll: true }) });
    this.side = this.tree.el;
    this.view = new PictureView((index) => {
      // Back from the picture: the one last looked at is the one selected.
      this.select(this.dirCount + index);
      this.scroller.focus({ preventScroll: true });
    });

    this.sizer = h("div", { class: "ivm-sizer" });
    this.scroller = h("div", { class: "ivm-grid", tabindex: "0", role: "listbox", "aria-label": "Pictures" }, this.sizer);
    this.scroller.addEventListener("scroll", () => this.drawSoon(), { passive: true });
    this.scroller.addEventListener("click", (e) => {
      const i = tileIndex(e.target);
      if (i >= 0) this.select(i, false);
    });
    this.scroller.addEventListener("dblclick", (e) => {
      const i = tileIndex(e.target);
      if (i >= 0) this.openItem(i);
    });
    new ResizeObserver(() => this.relayout()).observe(this.scroller);
    this.empty = h("p", { class: "list-empty ivm-empty", hidden: true });
    this.infoLeft = h("span", { class: "ivm-info-left" });
    this.infoRight = h("span", { class: "ivm-info-right" });
    this.el = h("div", { class: "ivm" }, this.scroller, this.empty, h("div", { class: "ivm-info" }, this.infoLeft, this.infoRight));

    this.upBtn = h("button", { class: "icon-btn", type: "button", title: "Up to the folder above (Backspace)", "aria-label": "Up a folder", html: viewerIcons.arrowUp, onclick: () => this.up() });
    this.crumbs = h("nav", { class: "viewer-crumbs", "aria-label": "Folder" });
    this.sortSelect = h(
      "select",
      { class: "viewer-select", "aria-label": "Sort by", title: "Sort by", onchange: () => this.setSort(this.sortSelect.value as ViewerSort, this.saved.desc) },
      h("option", { value: "name" }, "Name"),
      h("option", { value: "date" }, "Date"),
      h("option", { value: "size" }, "Size"),
    );
    this.sortSelect.value = this.saved.sort;
    this.orderBtn = h("button", { class: "icon-btn ivm-order", type: "button", html: icons.chevronDown, onclick: () => this.setSort(this.saved.sort, !this.saved.desc) });
    const size = h("input", {
      class: "ivm-size",
      type: "range",
      min: String(THUMB_SIZES.min),
      max: String(THUMB_SIZES.max),
      step: String(THUMB_SIZES.step),
      value: String(this.saved.thumb),
      title: "Thumbnail size (+ and −)",
      "aria-label": "Thumbnail size",
      oninput: () => this.setThumb(Number(size.value)),
    });
    this.sizeInput = size;
    this.bar = h("div", { class: "viewer-bar" }, this.upBtn, this.crumbs, h("span", { class: "spacer" }), this.sortSelect, this.orderBtn, size);
    this.drawOrder();
  }
  private readonly sizeInput: HTMLInputElement;

  activate(): void {
    if (!this.started) {
      this.started = true;
      // Where it was left; if that folder has gone, where pictures usually are.
      void this.tree.go(this.saved.folder).then((l) => l ?? this.tree.go(null));
    } else this.relayout();
    this.scroller.focus({ preventScroll: true });
  }

  deactivate(): void {
    this.view.close();
  }

  /** Back and forward through the folders visited. */
  history(step: 1 | -1): void {
    if (this.view.isOpen) return;
    const to = (step < 0 ? this.past : this.future).pop();
    const here = this.listing?.path;
    if (!to || !here) return;
    (step < 0 ? this.future : this.past).push(here);
    this.stepping = true;
    void this.tree.go(to).finally(() => (this.stepping = false));
  }

  key(e: KeyboardEvent): boolean {
    if (this.view.isOpen) return this.view.key(e);
    const t = e.target instanceof HTMLElement ? e.target : null;
    const typing = t !== null && (t.tagName === "INPUT" || t.tagName === "SELECT");
    if (e.key === "Escape" && typing) {
      this.scroller.focus({ preventScroll: true });
      return true;
    }
    const mod = e.ctrlKey || e.metaKey;
    // Ctrl+L (as in a file manager or a browser) or Ctrl+O: the path box.
    if (mod && !e.shiftKey && !e.altKey && (e.key.toLowerCase() === "l" || e.key.toLowerCase() === "o")) {
      this.tree.focusPath();
      return true;
    }
    if (typing || t?.closest(".vt-tree")) return false; // the box's and the tree's own keys
    if (e.altKey && !mod) {
      if (e.key === "ArrowUp") return this.up(), true;
      if (e.key === "ArrowLeft") return this.history(-1), true;
      if (e.key === "ArrowRight") return this.history(1), true;
      return false;
    }
    if (mod) {
      // The text-size keys size the thumbnails here (the notes' text isn't on screen).
      if (e.key === "=" || e.key === "+") return this.setThumb(this.saved.thumb + THUMB_SIZES.step), true;
      if (e.key === "-") return this.setThumb(this.saved.thumb - THUMB_SIZES.step), true;
      if (e.key === "0") return this.setThumb(THUMB_SIZES.initial), true;
      return false;
    }
    switch (e.key) {
      case "ArrowLeft":
      case "ArrowRight":
      case "ArrowUp":
      case "ArrowDown":
      case "PageUp":
      case "PageDown":
      case "Home":
      case "End":
        this.select(gridKey(this.selected, e.key, this.layout, this.items.length, this.scroller.clientHeight));
        return true;
      case "Enter":
        if (this.selected >= 0) this.openItem(this.selected);
        return true;
      case "Backspace":
        this.up();
        return true;
      case "+":
      case "=":
        this.setThumb(this.saved.thumb + THUMB_SIZES.step);
        return true;
      case "-":
        this.setThumb(this.saved.thumb - THUMB_SIZES.step);
        return true;
    }
    return false;
  }

  // --- the folder -----------------------------------------------------------------

  private showFolder(l: ViewerListing): void {
    if (this.listing && this.listing.path !== l.path && !this.stepping) {
      this.past.push(this.listing.path);
      if (this.past.length > 50) this.past.shift();
      this.future = [];
    }
    this.listing = l;
    this.saved.folder = l.path;
    this.save();
    this.upBtn.disabled = l.parent === null;
    this.crumbs.replaceChildren(
      ...pathCrumbs(l.path, l.sep).map((c, i, all) =>
        h("button", { class: "viewer-crumb", type: "button", title: c.path, "aria-current": i === all.length - 1 ? "location" : undefined, onclick: () => void this.tree.go(c.path) }, c.name),
      ),
    );
    this.crumbs.scrollLeft = this.crumbs.scrollWidth;
    this.build(l.select);
  }

  /** The folder's tiles in the chosen order: folders first, then pictures. `select`: the picture to land on. */
  private build(select: string | null = null): void {
    const l = this.listing;
    if (!l) return;
    const keep = select ?? (this.selected >= this.dirCount ? this.items[this.selected]?.name : null);
    const dirs: Item[] = l.dirs.map((name) => ({ dir: true, name, path: joinPath(l.path, name, l.sep) }));
    const files: Item[] = sortFiles(l.files, this.saved.sort, this.saved.desc).map((f) => ({ dir: false, ...f, path: joinPath(l.path, f.name, l.sep) }));
    this.items = [...dirs, ...files];
    this.dirCount = dirs.length;
    for (const t of this.tiles.values()) t.remove();
    this.tiles.clear();
    const at = keep ? this.items.findIndex((it) => !it.dir && it.name === keep) : -1;
    this.selected = at >= 0 ? at : this.items.length ? Math.min(this.dirCount, this.items.length - 1) : -1;
    this.empty.hidden = this.items.length > 0;
    this.empty.textContent = "No pictures in this folder.";
    this.scroller.scrollTop = 0;
    this.relayout();
    if (this.selected >= 0) this.select(this.selected);
    else this.drawInfo();
  }

  private pictures(): Picture[] {
    return this.items.slice(this.dirCount) as Picture[];
  }

  private up(): void {
    if (this.listing?.parent) void this.tree.go(this.listing.parent);
  }

  private openItem(i: number): void {
    const it = this.items[i];
    if (!it) return;
    if (it.dir) void this.tree.go(it.path);
    else this.view.open(this.pictures(), i - this.dirCount);
  }

  private setSort(sort: ViewerSort, desc: boolean): void {
    this.saved.sort = sort;
    this.saved.desc = desc;
    this.save();
    this.drawOrder();
    this.build();
  }

  private drawOrder(): void {
    const d = this.saved.desc;
    const what = this.saved.sort === "name" ? (d ? "Z to A" : "A to Z") : this.saved.sort === "date" ? (d ? "newest first" : "oldest first") : d ? "largest first" : "smallest first";
    this.orderBtn.title = `Order: ${what} (click to reverse)`;
    this.orderBtn.setAttribute("aria-label", `Order: ${what}`);
    this.orderBtn.classList.toggle("up", !d);
  }

  private setThumb(px: number): void {
    const to = Math.min(THUMB_SIZES.max, Math.max(THUMB_SIZES.min, px));
    if (to === this.saved.thumb) return;
    this.saved.thumb = to;
    this.sizeInput.value = String(to);
    this.save();
    this.relayout();
    if (this.selected >= 0) this.select(this.selected);
  }

  private save(): void {
    try {
      localStorage.setItem(KEY, JSON.stringify(this.saved));
    } catch {
      /* not remembered */
    }
  }

  // --- the grid -------------------------------------------------------------------

  /** The width, the tile size or the folder changed: place everything again. */
  private relayout(): void {
    const width = this.scroller.clientWidth;
    if (!width) return; // hidden (another mode is showing)
    this.layout = gridLayout(this.items.length, width, this.saved.thumb);
    this.sizer.style.height = `${this.layout.height}px`;
    this.scroller.style.setProperty("--thumb", `${this.saved.thumb}px`);
    for (const [i, t] of this.tiles) this.placeTile(t, i);
    this.draw();
  }

  private drawSoon(): void {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.draw();
    });
  }

  /** Make the tiles near the view; let go of the ones that left it. */
  private draw(): void {
    const { first, last } = visibleRange(this.layout, this.items.length, this.scroller.scrollTop, this.scroller.clientHeight);
    for (const [i, t] of this.tiles) {
      if (i >= first && i < last) continue;
      t.remove();
      this.tiles.delete(i);
      const it = this.items[i];
      if (it && !it.dir) thumbnails.forget(it); // not started yet: don't make it for nobody
    }
    for (let i = first; i < last; i++) {
      if (this.tiles.has(i)) continue;
      const t = this.tile(i);
      this.tiles.set(i, t);
      this.sizer.append(t);
    }
  }

  private placeTile(t: HTMLElement, i: number): void {
    const { x, y } = tilePosition(this.layout, i);
    t.style.transform = `translate(${x}px,${y}px)`;
  }

  private tile(i: number): HTMLElement {
    const it = this.items[i];
    const frame = h("div", { class: "ivm-thumb" });
    const t = h(
      "div",
      { class: `ivm-tile${it.dir ? " is-dir" : ""}${i === this.selected ? " selected" : ""}`, role: "option", "aria-selected": String(i === this.selected), "data-i": String(i), title: it.name },
      frame,
      h("div", { class: "ivm-name" }, it.name),
    );
    this.placeTile(t, i);
    if (it.dir) {
      frame.innerHTML = icons.folder;
      return t;
    }
    const show = (thumb: Thumb | null): void => {
      if (!thumb) {
        frame.classList.add("broken");
        frame.innerHTML = icons.image;
        return;
      }
      frame.replaceChildren(h("img", { src: thumb.url, alt: "", draggable: "false", decoding: "async" }));
      if (i === this.selected) this.drawInfo();
    };
    const hit = thumbnails.peek(it);
    if (hit) show(hit);
    else
      void thumbnails.get(it).then(
        (thumb) => {
          // Null also means "left the view before its turn": that tile is gone, so nothing to mark.
          if (t.isConnected) show(thumb);
        },
        () => t.isConnected && show(null),
      );
    return t;
  }

  private select(i: number, scroll = true): void {
    if (i < 0 || i >= this.items.length) return;
    this.tiles.get(this.selected)?.classList.remove("selected");
    this.tiles.get(this.selected)?.setAttribute("aria-selected", "false");
    this.selected = i;
    if (scroll) {
      const top = scrollToShow(this.layout, i, this.scroller.scrollTop, this.scroller.clientHeight);
      if (top !== this.scroller.scrollTop) {
        this.scroller.scrollTop = top;
        this.draw();
      }
    }
    this.tiles.get(i)?.classList.add("selected");
    this.tiles.get(i)?.setAttribute("aria-selected", "true");
    this.drawInfo();
  }

  /** The line under the grid: the selected picture, and how many there are. */
  private drawInfo(): void {
    const it = this.items[this.selected];
    const count = this.items.length - this.dirCount;
    const l = this.listing;
    this.infoRight.textContent =
      (it && !it.dir ? `${this.selected - this.dirCount + 1} of ${count}` : `${count} picture${count === 1 ? "" : "s"}`) + (l?.more ? " (the first 20,000)" : "");
    if (!it) this.infoLeft.textContent = "";
    else if (it.dir) this.infoLeft.textContent = `${it.name} (folder)`;
    else {
      const thumb = thumbnails.peek(it);
      this.infoLeft.textContent = [it.name, thumb ? `${thumb.w} × ${thumb.h}` : "", formatBytes(it.size), new Date(it.mtimeMs).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })]
        .filter(Boolean)
        .join("   ·   ");
    }
  }
}

function tileIndex(target: EventTarget | null): number {
  const i = (target as Element | null)?.closest<HTMLElement>(".ivm-tile")?.dataset.i;
  return i === undefined ? -1 : Number(i);
}
