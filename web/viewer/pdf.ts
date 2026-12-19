// The PDF viewer mode (the top bar's document button; its own chunk). In the
// spirit of SumatraPDF: a tab per document, one plain toolbar (page, zoom,
// find), bookmarks down the side, a start page of the documents read most,
// and every document opening where it was left.
//
//   Ctrl+O open · Ctrl+W close the tab · Ctrl+Tab next tab
//   n / p or ← → page · j / k line · Space, PgUp/PgDn screen · Home / End
//   Ctrl+G go to page · + and − zoom · Ctrl+0 fit page · Ctrl+1 actual size · Ctrl+2 fit width
//   Ctrl+F or / find · F3 and Shift+F3 next and previous · Alt+← → back and forward after a jump
//   Ctrl+Shift++ and Ctrl+Shift+− turn
//
// Read-only: it never changes a PDF. pdf.js (pdfdoc.ts) loads when the first
// document is opened, so the start page appears at once.

import { fileName, joinPath } from "../../shared/viewer.ts";
import { h, icons } from "../ui/dom.ts";
import { viewerIcons } from "./icons.ts";
import { FolderTree } from "./foldertree.ts";
import type { ViewerMode } from "./mode.ts";
import type { PdfDocHost, PdfDocView, PdfFindStatus, PdfOutlineItem } from "./pdfdoc.ts";
import { PdfState, zoomLabel, type PdfZoom } from "./pdfstate.ts";
import { thumbnails } from "./thumbs.ts";

const START_CARDS = 12;
const ZOOMS: [string, PdfZoom][] = [
  ["Fit page", "page"],
  ["Fit width", "width"],
  ["50%", 0.5],
  ["75%", 0.75],
  ["100%", 1],
  ["125%", 1.25],
  ["150%", 1.5],
  ["200%", 2],
  ["300%", 3],
  ["400%", 4],
];

interface Tab {
  path: string;
  name: string;
  button: HTMLElement;
  body: HTMLElement;
  view: PdfDocView | null;
  state: "new" | "loading" | "ready" | "error";
  outline: PdfOutlineItem[];
  page: number;
  pages: number;
  zoom: PdfZoom;
  scale: number;
  findText: string;
  found: PdfFindStatus | null;
}

export class PdfMode implements ViewerMode {
  readonly el: HTMLElement;
  readonly side: HTMLElement;
  readonly bar: HTMLElement;
  private readonly state = new PdfState();
  private readonly tree: FolderTree;
  private readonly tabsEl: HTMLElement;
  private readonly body: HTMLElement;
  private readonly home: HTMLElement;
  private readonly tools: HTMLElement;
  private readonly pageInput: HTMLInputElement;
  private readonly pageCount: HTMLElement;
  private readonly zoomSelect: HTMLSelectElement;
  private readonly findInput: HTMLInputElement;
  private readonly findStatus: HTMLElement;
  private readonly caseBtn: HTMLButtonElement;
  private readonly outlineEl: HTMLElement;
  private readonly sideButtons: Record<"bookmarks" | "files", HTMLButtonElement>;
  private tabs: Tab[] = [];
  private active: Tab | null = null;
  private started = false;
  private findTimer = 0;

  constructor() {
    this.tree = new FolderTree({
      kind: "pdf",
      files: true,
      onFolder: (l) => this.state.setFolder(l.path),
      onFile: (path) => this.open(path),
    });
    this.outlineEl = h("div", { class: "pdf-outline", role: "tree", "aria-label": "Bookmarks" });
    this.outlineEl.addEventListener("click", (e) => this.outlineClicked(e));
    const sideBtn = (side: "bookmarks" | "files", label: string): HTMLButtonElement => h("button", { type: "button", "aria-pressed": "false", onclick: () => this.showSide(side) }, label);
    this.sideButtons = { bookmarks: sideBtn("bookmarks", "Bookmarks"), files: sideBtn("files", "Files") };
    this.side = h("div", { class: "pdf-side" }, h("div", { class: "segmented pdf-side-tabs", role: "group", "aria-label": "Sidebar shows" }, this.sideButtons.bookmarks, this.sideButtons.files), this.outlineEl, this.tree.el);

    this.tabsEl = h("div", { class: "pdf-tabs", role: "tablist", "aria-label": "Open documents" });
    this.bar = h(
      "div",
      { class: "viewer-bar" },
      h("button", { class: "icon-btn pdf-home-btn", type: "button", title: "Start page: the documents you read most", "aria-label": "Start page", html: icons.pdf, onclick: () => this.show(null) }),
      this.tabsEl,
    );

    // The toolbar, in SumatraPDF's order: open, page, zoom, turn, find.
    const btn = (label: string, keys: string, icon: string, run: () => void, cls = ""): HTMLButtonElement =>
      h("button", { class: `icon-btn ${cls}`, type: "button", title: keys ? `${label} (${keys})` : label, "aria-label": label, html: icon, onclick: run });
    this.pageInput = h("input", { class: "text-input pdf-page-input", type: "text", inputmode: "numeric", "aria-label": "Page", title: "Go to page (Ctrl+G)" });
    this.pageInput.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      const n = Number.parseInt(this.pageInput.value, 10);
      if (Number.isFinite(n)) this.active?.view?.goToPage(n);
      this.focusDoc();
    });
    this.pageInput.addEventListener("focus", () => this.pageInput.select());
    this.pageCount = h("span", { class: "pdf-page-count" });
    this.zoomSelect = h("select", { class: "viewer-select pdf-zoom", "aria-label": "Zoom", title: "Zoom", onchange: () => this.zoomChosen() });
    this.findInput = h("input", { class: "text-input pdf-find", type: "search", placeholder: "Find", "aria-label": "Find in the document", title: "Find (Ctrl+F or /)", spellcheck: "false", autocomplete: "off" });
    this.findInput.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      this.find(e.shiftKey ? -1 : 1);
    });
    this.findInput.addEventListener("input", () => {
      // As it is typed, once there's enough to go on; Enter searches at once.
      clearTimeout(this.findTimer);
      const q = this.findInput.value;
      if (this.active) this.active.findText = q;
      if (!q.trim()) this.active?.view?.clearFind();
      else if (q.trim().length >= 3) this.findTimer = window.setTimeout(() => this.find(1), 300);
    });
    this.findStatus = h("span", { class: "pdf-find-status", role: "status" });
    this.caseBtn = h("button", { class: "icon-btn pdf-case", type: "button", title: "Match case", "aria-label": "Match case", "aria-pressed": "false", onclick: () => this.toggleCase() }, "Aa");
    this.tools = h(
      "div",
      { class: "pdf-tools", role: "toolbar", "aria-label": "Document" },
      btn("Open a PDF", "Ctrl+O", icons.folder, () => this.showOpen()),
      h("span", { class: "pdf-sep" }),
      this.pageInput,
      this.pageCount,
      btn("Previous page", "p or ←", icons.chevronDown, () => this.active?.view?.stepPage(-1), "pdf-prev"),
      btn("Next page", "n or →", icons.chevronDown, () => this.active?.view?.stepPage(1), "pdf-next"),
      h("span", { class: "pdf-sep" }),
      btn("Fit width", "Ctrl+2", viewerIcons.fitWidth, () => this.active?.view?.setZoom("width")),
      btn("Fit page", "Ctrl+0", viewerIcons.fitPage, () => this.active?.view?.setZoom("page")),
      btn("Zoom out", "−", icons.minus, () => this.active?.view?.zoomBy(-1)),
      this.zoomSelect,
      btn("Zoom in", "+", icons.plus, () => this.active?.view?.zoomBy(1)),
      btn("Turn clockwise", "Ctrl+Shift++", viewerIcons.rotate, () => this.active?.view?.turn(1)),
      h("span", { class: "spacer" }),
      this.findInput,
      btn("Previous match", "Shift+F3", icons.chevronDown, () => this.find(-1), "pdf-find-prev"),
      btn("Next match", "F3", icons.chevronDown, () => this.find(1)),
      this.caseBtn,
      this.findStatus,
    );
    this.home = h("div", { class: "pdf-home" });
    this.home.addEventListener("click", (e) => this.homeClicked(e));
    this.body = h("div", { class: "pdf-body" }, this.home);
    this.el = h("div", { class: "pdfm" }, this.tools, this.body);
    // The window closing: the document in front is remembered where it is.
    window.addEventListener("pagehide", () => this.active?.view?.savePlace());
  }

  activate(): void {
    if (!this.started) {
      this.started = true;
      // The tabs from last time; only the one in front is opened now, the others when they're clicked.
      for (const path of this.state.tabs) this.addTab(path);
      this.showSide(this.state.side);
      void this.tree.go(this.state.folder).then((l) => l ?? this.tree.go(null));
      this.show(this.tabs.find((t) => t.path === this.state.active) ?? null);
    } else {
      this.active?.view?.shown();
      if (!this.active) this.drawHome();
    }
  }

  deactivate(): void {
    clearTimeout(this.findTimer);
    this.active?.view?.savePlace();
  }

  /** Back and forward (the mouse's side buttons): where the document was before a jump. */
  history(step: 1 | -1): void {
    if (step < 0) this.active?.view?.back();
    else this.active?.view?.forward();
  }

  key(e: KeyboardEvent): boolean {
    const view = this.active?.view ?? null;
    const t = e.target instanceof HTMLElement ? e.target : null;
    const typing = t !== null && (t.tagName === "INPUT" || t.tagName === "SELECT");
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    // These work wherever the focus is.
    if (mod && !e.altKey) {
      if (k === "f") return this.focusFind(), true;
      if (k === "g") return this.pageInput.focus(), true;
      if (k === "o") return this.showOpen(), true;
      if (k === "w") return this.active && this.close(this.active), true;
      if (e.key === "Tab" || e.key === "PageDown" || e.key === "PageUp") return this.stepTab(e.shiftKey || e.key === "PageUp" ? -1 : 1), true;
      if (typing) return false;
      // Ctrl+Shift++ arrives as "+" or "=", Ctrl+Shift+− as "_" or "-".
      if (e.shiftKey && (e.key === "+" || e.key === "=")) return view?.turn(1), true;
      if (e.shiftKey && (e.key === "_" || e.key === "-")) return view?.turn(-1), true;
      if (e.key === "0") return view?.setZoom("page"), true;
      if (e.key === "1") return view?.setZoom(1), true;
      if (e.key === "2") return view?.setZoom("width"), true;
      if (e.key === "+" || e.key === "=") return view?.zoomBy(1), true;
      if (e.key === "-") return view?.zoomBy(-1), true;
      return false; // Ctrl+C, Ctrl+A and the app's own
    }
    if (e.key === "F3") return this.find(e.shiftKey ? -1 : 1), true;
    if (e.key === "Escape") {
      if (typing) return this.focusDoc(), true;
      if (this.active?.found?.query) return this.clearFind(), true;
      return false;
    }
    if (typing || t?.closest(".vt-tree") || t?.closest(".pdf-password")) return false; // the box's and the tree's own keys
    if (e.altKey) {
      if (e.key === "ArrowLeft") return view?.back(), true;
      if (e.key === "ArrowRight") return view?.forward(), true;
      return false;
    }
    if (!view) return false;
    switch (e.key) {
      case "n":
      case "ArrowRight":
        view.stepPage(1);
        return true;
      case "p":
      case "ArrowLeft":
        view.stepPage(-1);
        return true;
      case "j":
      case "ArrowDown":
        view.scrollLines(1);
        return true;
      case "k":
      case "ArrowUp":
        view.scrollLines(-1);
        return true;
      case "h":
        view.scrollSideways(-1);
        return true;
      case "l":
        view.scrollSideways(1);
        return true;
      case " ":
        view.scrollScreens(e.shiftKey ? -1 : 1);
        return true;
      case "PageDown":
        view.scrollScreens(1);
        return true;
      case "PageUp":
        view.scrollScreens(-1);
        return true;
      case "Home":
        view.scrollToEnd(false);
        return true;
      case "End":
        view.scrollToEnd(true);
        return true;
      case "+":
      case "=":
        view.zoomBy(1);
        return true;
      case "-":
        view.zoomBy(-1);
        return true;
      case "/":
        this.focusFind();
        return true;
      case "g":
        this.pageInput.focus();
        return true;
      case "Backspace":
        view.back();
        return true;
    }
    return false;
  }

  // --- tabs ---------------------------------------------------------------------------

  /** Open a PDF by its full path: its tab if it has one, else a new tab. */
  open(path: string): void {
    this.show(this.tabs.find((t) => t.path === path) ?? this.addTab(path));
  }

  private addTab(path: string): Tab {
    const name = fileName(path);
    const label = h("span", { class: "pdf-tab-name" }, name.replace(/\.pdf$/i, ""));
    const close = h("span", { class: "pdf-tab-close", role: "button", "aria-label": `Close ${name}`, title: "Close (Ctrl+W)", html: icons.close });
    const button = h("div", { class: "pdf-tab", role: "tab", tabindex: "0", title: path, "aria-selected": "false" }, label, close);
    const tab: Tab = { path, name, button, body: h("div", { class: "pdf-doc", hidden: true }), view: null, state: "new", outline: [], page: 1, pages: 0, zoom: "width", scale: 1, findText: "", found: null };
    button.addEventListener("click", (e) => ((e.target as Element).closest(".pdf-tab-close") ? this.close(tab) : this.show(tab)));
    button.addEventListener("auxclick", (e) => e.button === 1 && this.close(tab)); // middle click
    button.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), this.show(tab)));
    this.tabs.push(tab);
    this.tabsEl.append(button);
    this.body.append(tab.body);
    return tab;
  }

  private show(tab: Tab | null): void {
    this.active = tab;
    for (const t of this.tabs) {
      t.body.hidden = t !== tab;
      t.button.setAttribute("aria-selected", String(t === tab));
      t.button.classList.toggle("active", t === tab);
    }
    this.home.hidden = tab !== null;
    this.el.classList.toggle("no-doc", tab === null);
    tab?.button.scrollIntoView({ block: "nearest", inline: "nearest" });
    this.tree.setActiveFile(tab?.path ?? null);
    this.state.setTabs(this.tabs.map((t) => t.path), tab?.path ?? null);
    this.drawTools();
    this.drawOutline();
    if (!tab) return this.drawHome();
    if (tab.state === "new") void this.load(tab);
    else tab.view?.shown();
  }

  private close(tab: Tab): void {
    const at = this.tabs.indexOf(tab);
    if (at < 0) return;
    tab.view?.destroy();
    tab.button.remove();
    tab.body.remove();
    this.tabs.splice(at, 1);
    // The tab beside it comes to the front, or the start page after the last one.
    if (this.active === tab) this.show(this.tabs[at] ?? this.tabs[at - 1] ?? null);
    else this.state.setTabs(this.tabs.map((t) => t.path), this.active?.path ?? null);
  }

  private stepTab(by: 1 | -1): void {
    if (!this.tabs.length) return;
    const at = this.active ? this.tabs.indexOf(this.active) : by > 0 ? -1 : 0;
    this.show(this.tabs[(at + by + this.tabs.length) % this.tabs.length]);
  }

  private async load(tab: Tab): Promise<void> {
    tab.state = "loading";
    tab.body.replaceChildren(h("p", { class: "list-empty" }, `Opening ${tab.name}…`));
    const place = this.state.place(tab.path);
    const fail = (message: string): void => {
      tab.state = "error";
      tab.view?.destroy();
      tab.view = null;
      tab.body.replaceChildren(
        h("div", { class: "pdf-failed" }, h("p", {}, message), h("p", { class: "pdf-failed-path" }, tab.path), h("button", { class: "btn btn-small", type: "button", onclick: () => this.close(tab) }, "Close")),
      );
    };
    let view: PdfDocView;
    try {
      const { PdfDocView } = await import("./pdfdoc.ts");
      if (!this.tabs.includes(tab)) return; // closed while the viewer was being fetched
      view = new PdfDocView(tab.path, this.hostFor(tab), place);
    } catch {
      return fail("The PDF viewer couldn't be loaded. Check the connection and try again.");
    }
    tab.view = view;
    tab.body.replaceChildren(view.el);
    try {
      await view.load(place);
    } catch (err) {
      if (this.tabs.includes(tab)) fail((err as Error).message);
      return;
    }
    if (!this.tabs.includes(tab)) return;
    tab.state = "ready";
    tab.pages = view.pageCount;
    tab.outline = await view.outline().catch(() => []);
    const file = this.fileFor(tab.path);
    this.state.opened(file);
    if (this.active === tab) {
      this.drawTools();
      this.drawOutline();
      view.shown();
    }
    // Its first page, for the start page (made once, kept with the pictures' thumbnails).
    if (!(await thumbnails.get(file, async () => null))) {
      const first = await view.firstPage();
      if (first) await thumbnails.store(file, first.blob, first.w, first.h);
    }
  }

  /** The file's size and time, for "Frequently read" and its thumbnail: from the folder showing, else as last seen. */
  private fileFor(path: string): { path: string; name: string; size: number; mtimeMs: number } {
    const l = this.tree.current;
    const listed = l?.files.find((f) => joinPath(l.path, f.name, l.sep) === path);
    const was = this.state.recent(path);
    return { path, name: fileName(path), size: listed?.size ?? was?.size ?? 0, mtimeMs: listed?.mtimeMs ?? was?.mtimeMs ?? 0 };
  }

  private hostFor(tab: Tab): PdfDocHost {
    return {
      onPage: (page, pages) => {
        tab.page = page;
        tab.pages = pages;
        if (this.active === tab) this.drawPage();
      },
      onZoom: (zoom, scale) => {
        tab.zoom = zoom;
        tab.scale = scale;
        if (this.active === tab) this.drawZoom();
      },
      onPlace: (place) => this.state.setPlace(tab.path, place),
      onFind: (found) => {
        tab.found = found;
        if (this.active === tab) this.drawFind();
      },
      askPassword: (wrong) => this.askPassword(tab, wrong),
    };
  }

  /** A locked document: ask over its tab. Resolves with what was typed, or null to give up. */
  private askPassword(tab: Tab, wrong: boolean): Promise<string | null> {
    return new Promise((resolve) => {
      const input = h("input", { class: "text-input", type: "password", "aria-label": "Password", autocomplete: "off" });
      const done = (value: string | null): void => {
        form.remove();
        resolve(value);
      };
      const form = h(
        "form",
        { class: "pdf-password" },
        h("p", {}, wrong ? "That wasn't the password. Try again:" : `${tab.name} is locked. Its password:`),
        input,
        h("div", { class: "pdf-password-buttons" }, h("button", { class: "btn btn-small btn-primary", type: "submit" }, "Open"), h("button", { class: "btn btn-small", type: "button", onclick: () => done(null) }, "Cancel")),
      );
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        done(input.value);
      });
      tab.body.append(form);
      if (this.active === tab) input.focus();
    });
  }

  // --- the toolbar ----------------------------------------------------------------------

  private drawTools(): void {
    const ready = this.active?.state === "ready";
    for (const el of this.tools.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>("button, input, select")) {
      // Open works without a document; the rest need one.
      el.disabled = !ready && el.getAttribute("aria-label") !== "Open a PDF";
    }
    this.findInput.value = this.active?.findText ?? "";
    this.drawPage();
    this.drawZoom();
    this.drawFind();
  }

  private drawPage(): void {
    const t = this.active;
    if (document.activeElement !== this.pageInput) this.pageInput.value = t?.pages ? String(t.page) : "";
    this.pageCount.textContent = t?.pages ? `/ ${t.pages}` : "";
  }

  private drawZoom(): void {
    const t = this.active;
    const options = ZOOMS.map(([label, value]) => h("option", { value: String(value) }, label));
    // A zoom that isn't one of the stops (the wheel, + and −) is listed as itself.
    const custom = t && typeof t.zoom === "number" && !ZOOMS.some(([, v]) => v === t.zoom);
    if (t && custom) options.unshift(h("option", { value: String(t.zoom) }, zoomLabel(t.zoom, t.scale)));
    this.zoomSelect.replaceChildren(...options);
    this.zoomSelect.value = t ? String(t.zoom) : "width";
    this.zoomSelect.title = t ? `Zoom: ${Math.round(t.scale * 100)}%` : "Zoom";
  }

  private zoomChosen(): void {
    const v = this.zoomSelect.value;
    this.active?.view?.setZoom(v === "page" || v === "width" ? v : Number(v));
    this.focusDoc();
  }

  private drawFind(): void {
    const f = this.active?.found;
    this.findStatus.textContent = !f?.query ? "" : f.count ? `${f.current || "–"} of ${f.count}${f.searching ? "…" : ""}` : f.searching ? "Searching…" : "No matches";
    this.findStatus.classList.toggle("none", !!f?.query && !f.count && !f.searching);
  }

  private find(dir: 1 | -1): void {
    clearTimeout(this.findTimer);
    const q = this.findInput.value;
    if (!q.trim()) return this.clearFind();
    this.active?.view?.find(q, this.caseBtn.getAttribute("aria-pressed") === "true", dir);
  }

  private clearFind(): void {
    this.findInput.value = "";
    if (this.active) this.active.findText = "";
    this.active?.view?.clearFind();
  }

  private toggleCase(): void {
    this.caseBtn.setAttribute("aria-pressed", String(this.caseBtn.getAttribute("aria-pressed") !== "true"));
    if (this.findInput.value.trim()) this.find(1);
  }

  private focusFind(): void {
    if (this.active?.state !== "ready") return;
    this.findInput.focus();
    this.findInput.select();
  }

  private focusDoc(): void {
    this.active?.view?.el.focus({ preventScroll: true });
  }

  /** Ctrl+O: the folders, with the path box ready for a pasted path. */
  private showOpen(): void {
    this.showSide("files");
    this.tree.focusPath();
  }

  // --- the sidebar: bookmarks or folders -----------------------------------------------

  private showSide(side: "bookmarks" | "files"): void {
    this.state.setSide(side);
    for (const [name, b] of Object.entries(this.sideButtons)) b.setAttribute("aria-pressed", String(name === side));
    this.outlineEl.hidden = side !== "bookmarks";
    this.tree.el.hidden = side !== "files";
  }

  private drawOutline(): void {
    const t = this.active;
    if (!t || !t.outline.length) {
      const why = !t ? "Open a document to see its bookmarks." : t.state === "ready" ? "This document has no bookmarks." : "";
      this.outlineEl.replaceChildren(h("p", { class: "list-empty" }, why));
      return;
    }
    const count = (items: PdfOutlineItem[]): number => items.reduce((n, it) => n + 1 + count(it.items), 0);
    // A long table of contents starts with its chapters only.
    const openAll = count(t.outline) <= 250;
    const rows: HTMLElement[] = [];
    const walk = (items: PdfOutlineItem[], depth: number, hidden: boolean): void => {
      for (const it of items) {
        const open = it.items.length > 0 && openAll;
        const row = h(
          "div",
          { class: `pdf-ol-row${it.bold ? " bold" : ""}${it.italic ? " italic" : ""}`, role: "treeitem", "data-depth": String(depth), "aria-expanded": it.items.length ? String(open) : undefined, hidden, title: it.title, style: `padding-left:${depth * 14 + 6}px` },
          h("span", { class: `vt-twist${open ? " open" : ""}${it.items.length ? "" : " leaf"}`, html: icons.chevronDown }),
          h("span", { class: "vt-name" }, it.title),
        );
        outlineItems.set(row, it);
        rows.push(row);
        walk(it.items, depth + 1, hidden || !open);
      }
    };
    walk(t.outline, 0, false);
    this.outlineEl.replaceChildren(...rows);
  }

  private outlineClicked(e: MouseEvent): void {
    const row = (e.target as Element).closest<HTMLElement>(".pdf-ol-row");
    const item = row ? outlineItems.get(row) : undefined;
    if (!row || !item) return;
    if ((e.target as Element).closest(".vt-twist") && item.items.length) return this.toggleOutline(row);
    if (item.url) window.open(item.url, "_blank", "noopener,noreferrer");
    else void this.active?.view?.goToDest(item.dest);
  }

  /** Open or close a bookmark's children: the rows under it, down to the next row at its depth. */
  private toggleOutline(row: HTMLElement): void {
    const open = row.getAttribute("aria-expanded") !== "true";
    row.setAttribute("aria-expanded", String(open));
    row.querySelector(".vt-twist")?.classList.toggle("open", open);
    const depth = Number(row.dataset.depth);
    // Closing hides everything beneath; opening shows the children, and theirs where they were left open.
    const closedAt: number[] = [];
    for (let r = row.nextElementSibling as HTMLElement | null; r && Number(r.dataset.depth) > depth; r = r.nextElementSibling as HTMLElement | null) {
      const d = Number(r.dataset.depth);
      while (closedAt.length && closedAt[closedAt.length - 1] >= d) closedAt.pop();
      r.hidden = !open || closedAt.length > 0;
      if (r.getAttribute("aria-expanded") === "false") closedAt.push(d);
    }
  }

  // --- the start page -------------------------------------------------------------------

  private drawHome(): void {
    const recent = this.state.frequent(START_CARDS);
    if (!recent.length) {
      this.home.replaceChildren(
        h("div", { class: "pdf-welcome" }, h("span", { class: "pdf-welcome-icon", html: icons.pdf }), h("h2", {}, "No documents yet"), h("p", {}, "Pick a PDF from Files in the sidebar, or paste its path there (Ctrl+O). The ones you read most will be listed here.")),
      );
      return;
    }
    const cards = recent.map((r) => {
      const thumb = h("div", { class: "pdf-card-thumb", html: icons.pdf });
      void thumbnails.get(r, async () => null).then((t) => t && thumb.isConnected && thumb.replaceChildren(h("img", { src: t.url, alt: "", draggable: "false" })));
      return h(
        "div",
        { class: "pdf-card", "data-path": r.path, role: "button", tabindex: "0", title: r.path },
        thumb,
        h("div", { class: "pdf-card-name" }, r.name.replace(/\.pdf$/i, "")),
        h("button", { class: "pdf-card-forget", type: "button", title: "Take off this page (the file stays where it is)", "aria-label": `Take ${r.name} off this page`, html: icons.close }),
      );
    });
    this.home.replaceChildren(h("h2", { class: "pdf-home-title" }, "Frequently read"), h("div", { class: "pdf-cards" }, ...cards));
    for (const c of cards) c.addEventListener("keydown", (e) => e.key === "Enter" && this.open(c.dataset.path!));
  }

  private homeClicked(e: MouseEvent): void {
    const card = (e.target as Element).closest<HTMLElement>(".pdf-card");
    const path = card?.dataset.path;
    if (!path) return;
    if ((e.target as Element).closest(".pdf-card-forget")) {
      this.state.forget(path);
      this.drawHome();
    } else this.open(path);
  }
}

/** The bookmark each sidebar row stands for. */
const outlineItems = new WeakMap<HTMLElement, PdfOutlineItem>();
