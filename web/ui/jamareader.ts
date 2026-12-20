// The Jama reader (an add-on for Work mode, switched on in Appearance; its own
// chunk, loaded when first used): a panel on the right of the notes that shows
// a whole Jama item for reading. Its text with tables and pictures, its fields,
// where it sits, its children, and what it traces up and down to. Every item
// named in it opens in the same panel, with back and forward; its first page
// lists the projects, so Jama can be walked from the top without an ID to
// start from, and a tree of them can be shown beside the item (web/ui/
// jamatree.ts, a chunk of its own, fetched when the tree is first shown).
// Read-only.
//
// Made to feel instant:
// - What is already known is drawn at once (the row that was clicked, the
//   hover card's answer, anything read before), and the rest fills in as it
//   arrives: the item first, then each list on its own.
// - An item seen in the last minute is drawn from memory with no request at
//   all; an older one is drawn at once and checked quietly, and redrawn only
//   if Jama has something different (the server's `stale` and `hash`). What
//   is showing stays showing when a check fails: the panel says so instead.
// - Resting the pointer on a row fetches that item ahead (not in performance
//   mode), so the click that follows has nothing to wait for.
//
// Jama's markup never reaches the page as HTML: the server sends a small tree
// (shared/jamarich.ts) and every element here is made by hand from it.
//
// This file must not import values from modules only start-up uses (types are
// fine), or esbuild moves them into another chunk that start-up then has to fetch.

import { plainMarkdown, quoteMarkdown, richMarkdown } from "../../shared/jamamd.ts";
import type { JamaRich } from "../../shared/jamarich.ts";
import type { JamaListDto, JamaListKind, JamaRowDto, JamaViewDto } from "../../shared/types.ts";
import type { EditorView } from "@codemirror/view";
import { call, VIEWER_HEADERS } from "../api.ts";
import type { JamaReaderHook } from "../editor/jama.ts";
import { h, icons, isMac, relativeTime, toast } from "./dom.ts";

const q = encodeURIComponent;
/** The reader's own routes (docs/API.md), asked for from here so that none of this is in the start-up code. `fresh` asks Jama again. */
const jama = {
  view: (id: string, fresh = false) => call<JamaViewDto>("GET", `/api/jama/view?id=${q(id)}${fresh ? "&fresh=1" : ""}`),
  list: (id: number, kind: JamaListKind, startAt = 0, fresh = false) => call<JamaListDto>("GET", `/api/jama/list?id=${id}&kind=${kind}&startAt=${startAt}${fresh ? "&fresh=1" : ""}`),
  search: (query: string, fresh = false) => call<JamaListDto>("GET", `/api/jama/search?q=${q(query)}${fresh ? "&fresh=1" : ""}`),
};

const KEY = "notes-app:jama-reader:v1";
const DEFAULT_WIDTH = 440;
const MIN_WIDTH = 300;
/** The notes keep this much beside the panel when the window has it… */
const NOTES_MIN = 360;
/** …and never less than this: in a window too small for both, the panel lies over the notes instead of squeezing them. */
const NOTES_FLOOR = 240;
/** Something drawn from memory isn't asked about again within this. */
const RECHECK_MS = 60_000;
/** Fetching ahead: the pointer has rested on a row this long, and the last fetch ahead was at least a gap ago (Jama's request limit is shared). */
const WARM_DELAY_MS = 220;
const WARM_GAP_MS = 1500;
const MAX_KEPT = 300;
const MAX_HISTORY = 60;
const MAX_RECENT = 12;
/** The tree's column: how much wider the panel is with the tree, until it's dragged (in a panel too narrow for both, the tree goes above the item instead: jamareader.css). */
const TREE_WIDTH = 260;
/** For getList: asked for by the tree, which outlasts the page that's showing. */
const EVER = -1;

const svg = (d: string) =>
  `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICON = {
  back: svg('<path d="M9.8 3.5L5.3 8l4.5 4.5"/>'),
  forward: svg('<path d="M6.2 3.5L10.7 8l-4.5 4.5"/>'),
  folder: svg('<path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.4 1.5h4.8A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z"/>'),
  tree: svg('<path d="M3.5 2.5v9h4M3.5 6h4"/><rect x="8.5" y="4.3" width="5" height="3.4" rx="0.9"/><rect x="8.5" y="9.8" width="5" height="3.4" rx="0.9"/>'),
  /** Three linked items: the reader's button in the status bar. */
  trace: svg('<circle cx="3.8" cy="4" r="1.8"/><circle cx="12.2" cy="8" r="1.8"/><circle cx="3.8" cy="12" r="1.8"/><path d="M5.5 4.8l5 2.4M5.5 11.2l5-2.4"/>'),
};

/** What's known about an item before it has been read: enough for its heading. */
export interface JamaKnown {
  jamaId?: number;
  documentKey?: string;
  globalId?: string;
  name?: string;
  type?: string;
  project?: string;
  /** Plain text (the hover card's), shown until the real text arrives. */
  description?: string;
}

export interface JamaPanelDeps {
  /** The panel's element (in the page already, hidden). */
  host: HTMLElement;
  /** The app's outer element: it gets `jama-open` and `--jama-w` while the panel shows. */
  root: HTMLElement;
  /** The Jama address from Settings ("" when not set). */
  jamaUrl(): string;
  /** An API client is set up, so the server can read Jama. */
  ready(): boolean;
  performance(): boolean;
  /** Finds Jama IDs in running text (a global pattern; the editor's own). */
  idPattern(): RegExp;
  /** The note being written in, if one is (for Insert ID). */
  editor(): EditorView | null;
  openSettings(): void;
  /** Give the keyboard back to the note. */
  focusEditor(): void;
  /** The panes changed width: let the editors measure again. */
  relayout(): void;
  /** Told when the panel shows or hides. */
  onShown?(shown: boolean): void;
}

type Place = ({ kind: "home" } | { kind: "item"; ref: string } | { kind: "search"; q: string } | { kind: "project"; id: number; name: string }) & { scroll?: number };
interface Recent {
  ref: string;
  key: string;
  name: string;
  type: string;
}
interface Saved {
  open: boolean;
  /** The tree shows beside the item. */
  tree: boolean;
  width: number;
  /** Its width while the tree shows, once that has been chosen by dragging (0: the tree's column wider than `width`). */
  wide: number;
  at: Place | null;
  recent: Recent[];
}
type Kept<T> = { v: T; at: number };
/** The lists under an item; and "roots", the one list on a project's page. */
type ItemList = "upstream" | "downstream" | "children";
type ListKey = ItemList | "roots";
/** "draw": from memory at once, checked if old. "force": read from Jama now. "quiet": what's showing is left alone unless Jama has something different. */
type Ask = "draw" | "force" | "quiet";
const LISTS: readonly ItemList[] = ["upstream", "downstream", "children"];
const LIST_TITLE: Record<ListKey, string> = { upstream: "Upstream", downstream: "Downstream", children: "Children", roots: "Top level" };
const LIST_NONE: Record<ListKey, string> = { upstream: "Nothing upstream.", downstream: "Nothing downstream.", children: "Nothing inside it.", roots: "Nothing at the top of this project that this API client can read." };
/** The tags a tree may name besides the ones drawn specially (see JamaRichTag). Anything else is drawn as plain text's container. */
const PLAIN_TAGS = new Set(["br", "hr", "u", "s", "sub", "sup", "code", "pre", "ul", "ol", "li", "tr"]);

function readSaved(): Saved {
  const d: Saved = { open: false, tree: false, width: DEFAULT_WIDTH, wide: 0, at: null, recent: [] };
  try {
    const r = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Saved>;
    const at = r.at as Place | null | undefined;
    const place: Place | null =
      at && at.kind === "item" && typeof at.ref === "string" && at.ref.length < 60
        ? { kind: "item", ref: at.ref }
        : at && at.kind === "search" && typeof at.q === "string"
          ? { kind: "search", q: at.q.slice(0, 200) }
          : at && at.kind === "project" && Number.isSafeInteger(at.id) && at.id > 0 && typeof at.name === "string"
            ? { kind: "project", id: at.id, name: at.name.slice(0, 200) }
            : null;
    return {
      open: r.open === true,
      tree: r.tree === true,
      width: typeof r.width === "number" && r.width >= MIN_WIDTH && r.width <= 2000 ? r.width : d.width,
      wide: typeof r.wide === "number" && r.wide >= MIN_WIDTH && r.wide <= 2000 ? r.wide : 0,
      at: place,
      recent: Array.isArray(r.recent)
        ? r.recent.filter((x): x is Recent => !!x && typeof x.ref === "string" && typeof x.key === "string" && typeof x.name === "string" && typeof x.type === "string").slice(0, MAX_RECENT)
        : [],
    };
  } catch {
    return d; // storage blocked or damaged: start fresh
  }
}

/** Jama's dates ("2026-11-30T09:15:00.000+0000", or just "2026-12-24") as this device writes dates. */
function showDate(iso: string): string {
  const day = /^(\d{4})-(\d\d)-(\d\d)$/.exec(iso);
  const d = day ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])) : new Date(iso.replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
  return Number.isNaN(d.getTime()) ? iso : (dateFormat ??= new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" })).format(d);
}
let dateFormat: Intl.DateTimeFormat | null = null;

/** An error's words without its last full stop, to go inside a sentence of ours. */
function why(err: unknown): string {
  return ((err as Error)?.message || "no answer").replace(/\.$/, "");
}

export class JamaPanel {
  private readonly deps: JamaPanelDeps;
  private readonly el: HTMLElement;
  private readonly body: HTMLElement;
  private readonly find: HTMLInputElement;
  private readonly main: HTMLElement;
  private readonly treeEl: HTMLElement;
  private readonly treeBtn: HTMLButtonElement;
  private tree: import("./jamatree.ts").JamaTree | null = null;
  /** Which Jama the tree was read from (its address, and whether there's a client to read it with). */
  private site = "";
  private treeLoading: Promise<void> | null = null;
  private readonly grip: HTMLElement;
  private readonly status: HTMLElement;
  private readonly backBtn: HTMLButtonElement;
  private readonly forwardBtn: HTMLButtonElement;
  private readonly refreshBtn: HTMLButtonElement;
  private readonly openLink: HTMLAnchorElement;
  private readonly saved: Saved;
  /** Where it has been, starting from its first page (the hint and what was read lately). */
  private stack: Place[] = [];
  private at = -1;
  /** Goes up with every move: an answer for a place that's been left is kept but not drawn. */
  private nav = 0;
  private shown: JamaViewDto | null = null;
  /** Checks what's showing against Jama again, quietly (set by the page that's drawn). */
  private recheck: (() => void) | null = null;
  /** Items by Jama's number, and by each ID they were asked for by. */
  private readonly views = new Map<string, Kept<JamaViewDto>>();
  private readonly lists = new Map<string, Kept<JamaListDto>>();
  private readonly rows = new WeakMap<Element, JamaRowDto>();
  /** Pictures are fetched as they come near the part of the item in view. */
  private readonly nearView: IntersectionObserver;
  private readonly pictures = new WeakMap<Element, () => void>();
  private warmTimer: ReturnType<typeof setTimeout> | null = null;
  private warming = false;
  private warmed = 0;
  /** Settings changed while it was put away: what's drawn is from the old ones. */
  private outdated = false;
  /** Going back or forward through what's been read (which doesn't make an item "recently read" again). */
  private stepping = false;
  private disposed = false;

  constructor(deps: JamaPanelDeps) {
    this.deps = deps;
    this.el = deps.host;
    this.saved = readSaved();

    this.backBtn = h("button", { type: "button", class: "icon-btn jr-back", title: isMac ? "Back" : "Back (Alt+Left)", "aria-label": "Back", html: ICON.back, onclick: () => this.step(-1) });
    this.forwardBtn = h("button", { type: "button", class: "icon-btn jr-forward", title: isMac ? "Forward" : "Forward (Alt+Right)", "aria-label": "Forward", html: ICON.forward, onclick: () => this.step(1) });
    this.find = h("input", {
      type: "search",
      class: "jr-find",
      placeholder: "Find in Jama, or type an ID",
      "aria-label": "Find in Jama, or type an ID",
      autocomplete: "off",
      spellcheck: "false",
      enterkeyhint: "search",
    });
    this.refreshBtn = h("button", { type: "button", class: "icon-btn jr-refresh", title: "Read it from Jama again", "aria-label": "Read it from Jama again", html: icons.sync, onclick: () => this.refresh() });
    this.openLink = h("a", { class: "icon-btn jr-open", title: "Open in Jama", "aria-label": "Open in Jama", target: "_blank", rel: "noopener noreferrer", html: icons.popout });
    const close = h("button", { type: "button", class: "icon-btn jr-close", title: "Close (Esc)", "aria-label": "Close the Jama reader", html: icons.close, onclick: () => this.hide() });
    this.treeBtn = h("button", { type: "button", class: "icon-btn jr-tree-btn", title: "Tree: the projects and what's in them, beside the item", "aria-label": "Tree", "aria-pressed": String(this.saved.tree), html: ICON.tree, onclick: (e: Event) => this.showTree(!this.treeOn, (e as MouseEvent).detail === 0) });
    const bar = h("div", { class: "jr-bar" }, this.treeBtn, this.backBtn, this.forwardBtn, this.find, this.refreshBtn, this.openLink, close);
    // Takes the keyboard when something in it was clicked (so Esc, Back and the scrolling keys stay with the panel).
    this.body = h("div", { class: "jr-body", tabindex: "-1" });
    this.treeEl = h("div", { class: "jr-tree", role: "tree", tabindex: "-1", "aria-label": "Jama: the projects and what's in them", hidden: !this.saved.tree });
    this.main = h("div", { class: this.saved.tree ? "jr-main jr-with-tree" : "jr-main" }, this.treeEl, this.body);
    this.grip = h("div", {
      class: "jr-grip",
      role: "separator",
      "aria-orientation": "vertical",
      "aria-label": "Width of the Jama reader",
      "aria-valuemin": String(MIN_WIDTH),
      tabindex: "0",
      title: "Drag to resize, or use the left and right arrow keys (double-click: the usual width)",
    });
    // Said to a screen reader as things arrive; never seen.
    this.status = h("div", { class: "jr-sr", role: "status" });
    this.site = this.siteNow();
    this.el.replaceChildren(this.grip, bar, this.main, this.status);
    this.setWidth(this.wanted());
    this.nearView = new IntersectionObserver(
      (seen) => {
        for (const s of seen) {
          if (!s.isIntersecting) continue;
          this.nearView.unobserve(s.target);
          this.pictures.get(s.target)?.();
        }
      },
      { root: this.body, rootMargin: "600px 0px" },
    );

    this.find.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this.submit();
      } else if (e.key === "Escape" && this.find.value) {
        // First Esc clears what was typed; the next one closes the panel.
        e.preventDefault();
        e.stopPropagation();
        this.find.value = "";
      }
    });
    this.el.addEventListener("keydown", this.onKey);
    this.el.addEventListener("mouseup", this.onMouseUp);
    this.body.addEventListener("click", this.onClick);
    this.body.addEventListener("auxclick", this.onClick);
    this.body.addEventListener("pointerover", this.onOver);
    this.body.addEventListener("pointerout", this.onOut);
    this.body.addEventListener("scroll", this.onScroll, { passive: true });
    // The tree's rows are fetched ahead like any others.
    this.treeEl.addEventListener("pointerover", this.onOver);
    this.treeEl.addEventListener("pointerout", this.onOut);
    this.treeEl.addEventListener("scroll", this.onScroll, { passive: true });
    this.gripEvents();
    window.addEventListener("resize", this.onResize);
    window.addEventListener("focus", this.onWake);
    const sidebar = deps.root.querySelector(".sidebar");
    if (sidebar) this.sidebarWatch.observe(sidebar);
  }

  // --- showing and hiding --------------------------------------------------------------

  get visible(): boolean {
    return !this.el.hidden;
  }

  /** Open when this device last used it (in Work mode)? */
  get wasOpen(): boolean {
    return this.saved.open;
  }

  hasFocus(): boolean {
    return this.el.contains(document.activeElement);
  }

  focus(): void {
    this.find.focus();
    this.find.select();
  }

  /** Show the panel where it was left. `focus`: put the keyboard in its find box. */
  show(focus = false): void {
    if (this.disposed) return;
    const first = this.start();
    this.reveal();
    // First time since the page loaded: the item it was showing when it was last used.
    if (first) this.go(this.saved.at ?? { kind: "home" });
    else if (this.outdated) this.draw();
    else this.onWake();
    if (focus) this.focus();
  }

  /** Open an item by document key, Global ID or Jama's number. */
  open(ref: string, known?: JamaKnown): void {
    if (this.disposed) return;
    this.start();
    this.reveal();
    this.go({ kind: "item", ref: ref.trim() }, known);
  }

  /** Its history begins at its first page, so Back always leads there. True the first time. */
  private start(): boolean {
    if (this.at >= 0) return false;
    this.stack = [{ kind: "home" }];
    this.at = 0;
    return true;
  }

  private reveal(): void {
    if (this.visible) return;
    this.el.hidden = false;
    this.deps.root.classList.add("jama-open");
    // (Wanted, but its code couldn't be fetched last time: tried again.)
    this.placeTree(this.saved.tree);
    this.setWidth(this.wanted());
    this.save({ open: true });
    this.deps.relayout();
    this.deps.onShown?.(true);
    if (this.saved.tree) this.withTree();
  }

  /** `remember`: false when it's being put away for now (Home mode) and should come back by itself. */
  hide(remember = true): void {
    if (!this.visible) return;
    const hadFocus = this.hasFocus();
    this.keepScroll();
    this.cancelWarm();
    this.el.hidden = true;
    this.deps.root.classList.remove("jama-open", "jama-over");
    if (remember) this.save({ open: false });
    this.deps.relayout();
    this.deps.onShown?.(false);
    if (hadFocus) this.deps.focusEditor();
  }

  /** Alt+J: show it and go to its find box; from inside it, close it. */
  toggle(): void {
    if (!this.visible) this.show(true);
    else if (this.hasFocus()) this.hide();
    else this.focus();
  }

  /** The Jama address or the API client changed: forget what was read with the old ones. */
  settingsChanged(): void {
    this.views.clear();
    this.lists.clear();
    // Settings says this whenever it closes, whatever was changed in it. The tree stays as it was opened
    // unless it's another Jama now (its levels are read again as they're opened, or as the reader reads them).
    const site = this.siteNow();
    if (site !== this.site) this.tree?.reset();
    this.site = site;
    this.outdated = true;
    if (!this.visible) return;
    this.keepScroll();
    this.draw();
  }

  private siteNow(): string {
    return `${this.deps.jamaUrl()}\n${this.deps.ready()}`;
  }

  /** The add-on was switched off. */
  dispose(): void {
    this.hide(false);
    this.disposed = true;
    this.nav++;
    this.recheck = null;
    window.removeEventListener("resize", this.onResize);
    window.removeEventListener("focus", this.onWake);
    this.sidebarWatch.disconnect();
    this.nearView.disconnect();
    this.tree?.dispose();
    this.tree = null;
    this.el.removeEventListener("keydown", this.onKey);
    this.el.removeEventListener("mouseup", this.onMouseUp);
    this.el.replaceChildren();
    this.deps.root.style.removeProperty("--jama-w");
    this.deps.root.classList.remove("jama-over");
  }

  private save(patch: Partial<Saved>): void {
    Object.assign(this.saved, patch);
    try {
      localStorage.setItem(KEY, JSON.stringify(this.saved));
    } catch {
      /* not remembered, still works */
    }
  }

  /** For a screen reader: what has just arrived, or gone wrong. */
  private say(text: string): void {
    this.status.textContent = text;
  }

  /** Back at the window, or shown again: if what's showing hasn't been checked for a while, check it. */
  private readonly onWake = (): void => {
    if (this.visible && !document.hidden) this.recheck?.();
  };

  /** The tree is showing (what's remembered, `saved.tree`, is that it's wanted: its code may not have arrived). */
  private get treeOn(): boolean {
    return !this.treeEl.hidden;
  }

  /** How wide it would like to be: as it was left, with the tree and without. */
  private wanted(): number {
    return this.treeOn ? this.saved.wide || this.saved.width + TREE_WIDTH : this.saved.width;
  }

  /** A width was chosen (dragged, or by the keys): remembered for the way it's showing. */
  private chose(width: number): void {
    this.save(this.treeOn ? { wide: width } : { width });
  }

  // --- the tree ----------------------------------------------------------------------------

  /**
   * Show or hide the tree beside the item (the button in the bar). Its code is fetched the first
   * time it shows. `keys`: the button was pressed from the keyboard, which goes on into the tree.
   */
  private showTree(on: boolean, keys = false): void {
    this.save({ tree: on });
    this.placeTree(on);
    if (this.visible) {
      this.setWidth(this.wanted());
      this.deps.relayout();
    }
    if (on) this.withTree(keys);
  }

  /** The tree's place in the panel: there, or not. */
  private placeTree(on: boolean): void {
    this.treeBtn.setAttribute("aria-pressed", String(on));
    this.treeEl.hidden = !on;
    this.main.classList.toggle("jr-with-tree", on);
  }

  /** The tree is to show: fetch its code if this is the first time, and tell it what's being read. */
  private withTree(keys = false): void {
    void this.loadTree().then(
      () => {
        if (!this.treeOn || !this.tree) return;
        this.follow();
        if (keys) this.tree.focus();
      },
      () => undefined, // said by loadTree
    );
  }

  private loadTree(): Promise<void> {
    if (this.treeLoading) return this.treeLoading;
    const loading = import("./jamatree.ts").then(({ JamaTree }) => {
      if (this.disposed || this.tree) return;
      this.tree = new JamaTree({
        el: this.treeEl,
        // Through the reader's own lists: what the tree reads, the item pages have too, and the other way about.
        list: (id, kind, startAt, fresh, draw, fail, done) => void this.getList(id, kind, startAt, EVER, fresh ? "force" : "draw", draw, fail, done),
        known: (id) => this.lists.get(`${id}:children:0`)?.v.total ?? null,
        open: (row) => (row.isProject ? this.go({ kind: "project", id: row.jamaId, name: row.name }) : this.go({ kind: "item", ref: String(row.jamaId) }, row)),
        outside: (row) => {
          const base = this.deps.jamaUrl();
          if (base) window.open(`${base}/perspective.req#/items/${row.jamaId}`, "_blank", "noopener,noreferrer");
        },
        register: (el, row) => this.rows.set(el, row),
        say: (text) => this.say(text),
        folderIcon: ICON.folder,
      });
    });
    this.treeLoading = loading;
    loading.catch(() => {
      // Offline before it was ever fetched. It is put away for now, and still wanted: the button, or the
      // panel shown again, tries again.
      if (this.treeLoading === loading) this.treeLoading = null;
      if (this.disposed || !this.treeOn) return;
      this.placeTree(false);
      if (this.visible) {
        this.setWidth(this.wanted());
        this.deps.relayout();
      }
      toast("The tree couldn't be loaded. Check the connection and try again.", "warn");
    });
    return loading;
  }

  /** Tell the tree what's showing, so it can open the way down to it and mark it. */
  private follow(): void {
    if (!this.tree || !this.treeOn) return;
    const place = this.stack[this.at];
    if (!place || place.kind === "home" || place.kind === "search" || !this.deps.ready()) return void this.tree.reveal(null);
    if (place.kind === "project") return void this.tree.reveal({ projectId: place.id, path: [], item: null });
    // An item, once it has been read. The way down to it comes separately (and calls this again): until
    // then its row is marked if the tree happens to have it, rather than the last item's.
    const v = this.shown;
    if (!v) return;
    const path = this.lists.get(`${v.jamaId}:path:0`)?.v.items;
    if (!path) return this.tree.select(v.jamaId);
    void this.tree.reveal({ projectId: v.projectId, path, item: { jamaId: v.jamaId, documentKey: v.documentKey, globalId: v.globalId, name: v.name, type: v.type, ...(v.container ? { container: true } : {}) } });
  }

  /** An item is being opened that hasn't been read yet: its row is marked if the tree has it, until `follow` can find it. */
  private mark(id: number | null): void {
    if (this.treeOn) this.tree?.select(id);
  }

  // --- width -----------------------------------------------------------------------------

  /**
   * The widest it may be. Beside the notes it leaves them NOTES_MIN when the window has that
   * much to the right of the sidebar, and NOTES_FLOOR at the least; in a window with no room for
   * both it lies over the notes instead (`jama-over`), as it does on a phone.
   */
  private maxWidth(): number {
    const root = this.deps.root;
    const main = root.querySelector(".main");
    const all = root.clientWidth;
    const room = all - (main ? main.getBoundingClientRect().left : 0);
    const over = this.visible && room < MIN_WIDTH + NOTES_FLOOR;
    root.classList.toggle("jama-over", over);
    return over ? Math.max(MIN_WIDTH, Math.min(1000, all)) : Math.max(MIN_WIDTH, Math.min(1000, room - NOTES_MIN));
  }

  /** Show it `w` wide, or as near as the window allows (what's remembered stays what was chosen). */
  private setWidth(w: number, max = this.maxWidth()): number {
    const width = Math.round(Math.min(max, Math.max(MIN_WIDTH, w)));
    this.deps.root.style.setProperty("--jama-w", `${width}px`);
    this.grip.setAttribute("aria-valuenow", String(width));
    this.grip.setAttribute("aria-valuemax", String(max));
    return width;
  }

  /** The window or the sidebar changed size: give way, or take back what was chosen. */
  private readonly onResize = (): void => {
    if (!this.visible) return;
    this.setWidth(this.wanted());
    this.deps.relayout();
  };
  private readonly sidebarWatch = new ResizeObserver(() => this.onResize());

  private gripEvents(): void {
    const grip = this.grip;
    grip.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      grip.setPointerCapture(e.pointerId);
      this.deps.root.classList.add("resizing");
      let width = this.wanted();
      // While dragging, the room doesn't change: measured once.
      const max = this.maxWidth();
      const right = this.deps.root.getBoundingClientRect().right;
      const move = (ev: PointerEvent): void => {
        width = this.setWidth(right - ev.clientX, max);
      };
      const up = (): void => {
        grip.removeEventListener("pointermove", move);
        grip.removeEventListener("pointerup", up);
        grip.removeEventListener("pointercancel", up);
        this.deps.root.classList.remove("resizing");
        this.chose(width);
        this.deps.relayout();
      };
      grip.addEventListener("pointermove", move);
      grip.addEventListener("pointerup", up);
      grip.addEventListener("pointercancel", up);
    });
    grip.addEventListener("dblclick", () => {
      this.save(this.treeOn ? { wide: 0 } : { width: DEFAULT_WIDTH });
      this.setWidth(this.wanted());
      this.deps.relayout();
    });
    grip.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      e.stopPropagation();
      this.chose(this.setWidth(this.wanted() + (e.key === "ArrowLeft" ? 24 : -24)));
      this.deps.relayout();
    });
  }

  // --- moving about ------------------------------------------------------------------------

  private keepScroll(): void {
    const cur = this.stack[this.at];
    if (cur) cur.scroll = this.body.scrollTop;
  }

  private go(place: Place, known?: JamaKnown): void {
    this.keepScroll();
    const cur = this.stack[this.at];
    const same =
      cur !== undefined &&
      ((place.kind === "home" && cur.kind === "home") ||
        (place.kind === "item" && cur.kind === "item" && this.sameItem(cur.ref, place.ref)) ||
        (place.kind === "search" && cur.kind === "search" && cur.q === place.q) ||
        (place.kind === "project" && cur.kind === "project" && cur.id === place.id));
    if (!same) {
      this.stack.splice(this.at + 1);
      this.stack.push({ ...place, scroll: 0 });
      // The oldest goes, but never the first page.
      if (this.stack.length > MAX_HISTORY) this.stack.splice(1, 1);
      this.at = this.stack.length - 1;
    }
    this.stepping = false;
    this.draw(known);
  }

  /** Two ways of naming the item that's showing? */
  private sameItem(a: string, b: string): boolean {
    if (a === b) return true;
    const va = this.views.get(a)?.v;
    const vb = this.views.get(b)?.v;
    return !!va && !!vb && va.jamaId === vb.jamaId;
  }

  /** Back or forward through what's been read here. */
  step(by: -1 | 1): void {
    const to = this.at + by;
    if (to < 0 || to >= this.stack.length) return;
    this.keepScroll();
    this.at = to;
    this.stepping = true;
    this.draw();
  }

  private submit(): void {
    const text = this.find.value.trim();
    if (!text) return;
    const id = text.toUpperCase();
    const p = this.deps.idPattern();
    p.lastIndex = 0;
    const m = p.exec(id);
    // An ID typed any way, or an item's address pasted from Jama.
    const ref = m && m[0] === id ? id : this.itemOf(text);
    if (ref) {
      // The box has done its job: ready for the next one.
      this.find.value = "";
      this.go({ kind: "item", ref });
    } else this.go({ kind: "search", q: text });
  }

  private refresh(): void {
    const place = this.stack[this.at];
    if (!place) return;
    this.keepScroll();
    this.draw(undefined, true);
  }

  private draw(known?: JamaKnown, force = false): void {
    const place = this.stack[this.at];
    if (!place) return;
    const token = ++this.nav;
    this.outdated = false;
    // Clicking something in the panel replaces it: the keyboard stays with the panel rather than falling to the page.
    const keepKeys = this.body.contains(document.activeElement);
    this.cancelWarm();
    this.nearView.disconnect(); // the pictures being waited for belong to what's being replaced
    this.shown = null;
    this.recheck = null;
    this.backBtn.disabled = this.at <= 0;
    this.forwardBtn.disabled = this.at >= this.stack.length - 1;
    this.openLink.hidden = true;
    if (place.kind === "search") this.find.value = place.q;
    else if (document.activeElement !== this.find) this.find.value = "";
    this.save({ at: place.kind === "home" ? null : place.kind === "item" ? { kind: "item", ref: place.ref } : place.kind === "search" ? { kind: "search", q: place.q } : { kind: "project", id: place.id, name: place.name } });
    this.el.classList.remove("jr-busy");
    this.body.setAttribute("aria-busy", "false");
    if (!this.deps.ready()) this.drawSetup();
    else if (place.kind === "home") this.drawHome(token, force);
    else if (place.kind === "search") this.drawSearch(place, token, force);
    else if (place.kind === "project") this.drawProject(place, token, force);
    else this.drawItem(place, token, known, force);
    // (An item's page tells the tree itself, once it has the item: until then, its row if the tree has one.)
    if (place.kind !== "item" || !this.deps.ready()) this.follow();
    else if (!this.views.has(place.ref)) this.mark(known?.jamaId ?? (/^\d+$/.test(place.ref) ? Number(place.ref) : null));
    if (keepKeys) this.body.focus({ preventScroll: true });
  }

  // --- the pages -----------------------------------------------------------------------------

  private drawSetup(): void {
    this.body.replaceChildren(
      h(
        "div",
        { class: "jr-empty" },
        h(
          "p",
          {},
          this.deps.jamaUrl()
            ? "The Jama reader needs an API client to read Jama with: a client ID and secret from your Jama profile (Set API Credentials). They go in Settings, under Links."
            : "The Jama reader needs your Jama address and an API client to read it with. They go in Settings, under Links.",
        ),
        h("button", { type: "button", class: "btn", onclick: () => this.deps.openSettings() }, "Open Settings"),
      ),
    );
  }

  private drawHome(token: number, force: boolean): void {
    const recent = this.saved.recent;
    const count = h("span", { class: "jr-count" });
    const projects = h("div", { class: "jr-rows" });
    this.body.replaceChildren(
      h(
        "div",
        { class: "jr-empty" },
        h("p", {}, "Ctrl+click a Jama ID in a note to read the item here (with Shift as well, it opens in Jama instead). Or type an ID or some words in the box above, or start from a project below."),
        recent.length ? h("h3", { class: "jr-h" }, "Recently read") : null,
        recent.length ? h("div", { class: "jr-rows jr-recent" }, ...recent.map((r) => this.row({ jamaId: Number(r.ref), documentKey: r.key, globalId: "", name: r.name, type: r.type }))) : null,
        h("section", { class: "jr-list jr-projects" }, h("h3", { class: "jr-h" }, "Projects", count), projects),
      ),
    );
    // Asked for only here, when this page is looked at: from memory if they were listed lately.
    if (!this.lists.has("0:projects:0")) projects.replaceChildren(h("p", { class: "jr-muted jr-loading" }, "…"));
    const load = (ask: Ask): void =>
      void this.getList(
        0,
        "projects",
        0,
        token,
        ask,
        (l) => {
          count.textContent = l.total ? ` ${l.total}` : "";
          projects.replaceChildren(...(l.items.length ? l.items.map((r) => this.row(r)) : [h("p", { class: "jr-muted" }, "No projects that this API client can read.")]));
        },
        (err, showing) => {
          if (!showing) projects.replaceChildren(h("p", { class: "jr-bad" }, err.message || "Jama couldn't be read."), h("button", { type: "button", class: "btn btn-small", onclick: () => load("force") }, "Try again"));
        },
      );
    load(force ? "force" : "draw");
    this.body.scrollTop = this.stack[this.at]?.scroll ?? 0;
  }

  /** A project: what's at its top (its sets and components), from where everything in it can be walked to. */
  private drawProject(place: Place & { kind: "project" }, token: number, force: boolean): void {
    const section = h("section", { class: "jr-list jr-list-roots" });
    this.body.replaceChildren(h("article", { class: "jr-item" }, h("header", { class: "jr-head" }, h("div", { class: "jr-kicker" }, "Project"), h("h2", { class: "jr-name" }, place.name)), section));
    this.loadList(place.id, "roots", token, section, force ? "force" : "draw");
    this.body.scrollTop = place.scroll ?? 0;
  }

  private drawSearch(place: Place & { kind: "search" }, token: number, force: boolean): void {
    const key = `search:${place.q}`;
    const note = h("p", { class: "jr-muted jr-found" });
    const out = h("div", { class: "jr-rows" });
    this.body.replaceChildren(h("div", { class: "jr-item" }, h("h2", { class: "jr-name" }, `“${place.q}” in Jama`), note, out));
    let drawn: JamaListDto | null = null;
    const fill = (l: JamaListDto): void => {
      drawn = l;
      note.classList.remove("jr-bad");
      note.textContent = !l.items.length ? "Jama found nothing for that." : l.total > l.items.length ? `The first ${l.items.length} of ${l.total}.` : `${l.items.length} found.`;
      out.replaceChildren(...l.items.map((r) => this.row(r)));
    };
    const kept = this.lists.get(key);
    if (kept) {
      fill(kept.v);
      this.body.scrollTop = place.scroll ?? 0;
      if (!force && Date.now() - kept.at < RECHECK_MS) return;
    } else note.textContent = "Searching Jama…";
    this.busy(token, true);
    jama.search(place.q, force).then(
      (l) => {
        this.keep(this.lists, key, l);
        if (token !== this.nav) return;
        this.busy(token, false);
        if (!drawn || drawn.hash !== l.hash) fill(l);
        this.say(note.textContent ?? "");
      },
      (err: Error) => {
        if (token !== this.nav) return;
        this.busy(token, false);
        // What was found before stays; the line above it says it couldn't be checked.
        note.textContent = drawn ? `Couldn't search Jama just now: ${why(err)}. These were found ${relativeTime(drawn.fetched)}.` : err.message || "Jama couldn't be searched.";
        note.classList.add("jr-bad");
        this.say(note.textContent);
      },
    );
  }

  private drawItem(place: Place & { kind: "item" }, token: number, known: JamaKnown | undefined, force: boolean): void {
    const ref = place.ref;
    const kept = this.views.get(ref);
    const path = h("nav", { class: "jr-path", "aria-label": "Where it is" });
    const head = h("header", { class: "jr-head" });
    // Above the text, where they're seen: it has changed in Jama since it was read here; or it couldn't be checked.
    const updated = h("p", { class: "jr-updated", hidden: true });
    const unchecked = h("p", { class: "jr-unchecked", hidden: true });
    const text = h("div", { class: "jr-text" });
    const foot = h("footer", { class: "jr-foot" });
    const sections = Object.fromEntries(LISTS.map((k) => [k, h("section", { class: `jr-list jr-list-${k}`, hidden: true })])) as Record<ItemList, HTMLElement>;
    this.body.replaceChildren(h("article", { class: "jr-item" }, path, head, updated, unchecked, text, sections.upstream, sections.downstream, sections.children, foot));

    /** What's drawn now (not what was in memory when this began: an answer may have arrived since). */
    let drawn: JamaViewDto | null = null;
    let listsFor: number | null = null;
    const lists = (id: number, ask: Ask): void => {
      if (listsFor === id && ask === "draw") return;
      const first = listsFor !== id;
      listsFor = id;
      this.loadPath(id, token, path, first && ask === "quiet" ? "draw" : ask);
      for (const k of LISTS) this.loadList(id, k, token, sections[k], first && ask === "quiet" ? "draw" : ask);
    };
    const stamp = (v: JamaViewDto): void => {
      foot.replaceChildren(h("span", { title: new Date(v.fetched).toLocaleString() }, `Read from Jama ${relativeTime(v.fetched)}`));
    };
    const fill = (v: JamaViewDto): void => {
      drawn = this.shown = v;
      this.fillPath(path, v.project, this.lists.get(`${v.jamaId}:path:0`)?.v.items ?? null, v.projectId);
      this.fillHead(head, v);
      this.fillText(text, v);
      // A set or a folder is what's in it: its children come first, and "nothing inside it" is worth saying.
      for (const k of LISTS) sections[k].dataset.container = String(v.container);
      if (v.container) {
        unchecked.after(sections.children);
        sections.children.hidden = false;
      }
      this.openLink.href = v.url;
      this.openLink.hidden = false;
      if (!this.stepping) this.remember(v);
      stamp(v);
      this.follow();
    };
    const got = (v: JamaViewDto): void => {
      this.keepView(ref, v);
      if (token !== this.nav) return;
      if (!drawn || drawn.hash !== v.hash) {
        const top = this.body.scrollTop;
        const was = drawn;
        fill(v);
        this.body.scrollTop = top;
        if (!was) this.say(`${v.name}${v.status ? `, ${v.status}` : ""}`);
        else if (was.modified !== v.modified) {
          // Someone has edited it since the copy that was showing: worth knowing when it's a requirement being worked to.
          updated.textContent = `Changed in Jama${v.modified ? ` on ${showDate(v.modified)}` : ""}${v.modifiedBy ? ` by ${v.modifiedBy}` : ""} since it was read here (${relativeTime(was.fetched)}).`;
          updated.hidden = false;
          this.say("This item has changed in Jama since it was read here.");
        }
      } else {
        drawn = this.shown = v;
        stamp(v);
      }
      unchecked.hidden = true;
      lists(v.jamaId, "draw");
    };
    let checking = false;
    const check = async (fresh: boolean): Promise<void> => {
      if (checking) return;
      checking = true;
      this.busy(token, true);
      try {
        const v = await jama.view(ref, fresh);
        got(v);
        // The server's own copy was old: it gave it at once; now what Jama has (if this is still what's showing).
        if (v.stale && !fresh && token === this.nav) got(await jama.view(ref, true));
      } catch (err) {
        if ((err as { status?: number }).status === 404) {
          // Jama has no such item (any more): nothing kept of it here either, and nothing left showing as if it were there.
          const gone = drawn?.jamaId;
          for (const [k, kv] of this.views) if (k === ref || kv.v.jamaId === gone) this.views.delete(k);
          if (token === this.nav) {
            drawn = this.shown = null;
            this.mark(null);
            for (const k of LISTS) sections[k].hidden = true;
            unchecked.hidden = true;
            foot.replaceChildren();
            this.openLink.hidden = true;
          }
        }
        if (token !== this.nav) return;
        if (drawn) {
          // What's showing is still what was last read: it stays, and says so.
          stamp(drawn);
          unchecked.replaceChildren(
            `Couldn't check Jama just now: ${why(err)}. This is what was read ${relativeTime(drawn.fetched)}. `,
            h("button", { type: "button", class: "jr-link", onclick: () => void check(true) }, "Try again"),
          );
          unchecked.hidden = false;
          this.say("Couldn't check Jama just now.");
        } else {
          text.replaceChildren(h("p", { class: "jr-bad" }, (err as Error).message || "Jama couldn't be read."), h("button", { type: "button", class: "btn btn-small jr-retry", onclick: () => void check(true) }, "Try again"));
          this.say((err as Error).message || "Jama couldn't be read.");
        }
      } finally {
        checking = false;
        this.busy(token, false);
      }
    };

    if (kept) {
      fill(kept.v);
      lists(kept.v.jamaId, force ? "force" : "draw");
      this.body.scrollTop = place.scroll ?? 0;
    } else {
      this.fillKnown(head, text, known, ref);
      const id = known?.jamaId ?? (/^\d+$/.test(ref) ? Number(ref) : null);
      if (id !== null) lists(id, force ? "force" : "draw");
      this.body.scrollTop = 0;
    }
    this.recheck = () => {
      const now = this.views.get(ref);
      if (token !== this.nav || (now && Date.now() - now.at < RECHECK_MS)) return;
      void check(false);
      if (listsFor !== null) lists(listsFor, "quiet");
    };
    if (kept && !force && Date.now() - kept.at < RECHECK_MS) return;
    void check(force);
  }

  private busy(token: number, on: boolean): void {
    if (token !== this.nav) return;
    this.el.classList.toggle("jr-busy", on);
    this.body.setAttribute("aria-busy", String(on));
  }

  private fillKnown(head: HTMLElement, text: HTMLElement, known: JamaKnown | undefined, ref: string): void {
    const ids = [known?.type, known?.documentKey ?? (/^\d+$/.test(ref) ? "" : ref), known?.globalId].filter(Boolean).join(" · ");
    head.replaceChildren(h("div", { class: "jr-kicker" }, ids || "Jama"), h("h2", { class: "jr-name" }, known?.name ?? "…"));
    text.replaceChildren(known?.description ? h("div", { class: "jr-rich jr-waiting" }, known.description) : h("p", { class: "jr-muted" }, "Reading it from Jama…"));
  }

  /** `projectId`: when known, the project's name is a way to its top level. */
  private fillPath(path: HTMLElement, project: string, rows: JamaRowDto[] | null, projectId: number | null = null): void {
    const parts: Node[] = [];
    if (project && projectId !== null) {
      const b = h("button", { type: "button", class: "jr-crumb jr-project jr-crumb-link", title: "Project: its top level" }, project);
      this.rows.set(b, { jamaId: projectId, documentKey: "", globalId: "", name: project, type: "Project", isProject: true });
      parts.push(b);
    } else if (project) parts.push(h("span", { class: "jr-crumb jr-project" }, project));
    for (const r of rows ?? []) {
      const b = h("button", { type: "button", class: "jr-crumb jr-crumb-link", title: [r.type, r.documentKey].filter(Boolean).join(" · ") }, r.name);
      this.rows.set(b, r);
      parts.push(b);
    }
    path.replaceChildren(...parts.flatMap((p, i) => (i ? [h("span", { class: "jr-sep", "aria-hidden": "true" }, "›"), p] : [p])));
    path.hidden = !parts.length;
  }

  private fillHead(head: HTMLElement, v: JamaViewDto): void {
    const id = v.documentKey || v.globalId;
    const changed = v.modified ? `Changed ${showDate(v.modified)}${v.modifiedBy ? ` by ${v.modifiedBy}` : ""}` : "";
    const made = v.created ? `Created ${showDate(v.created)}${v.createdBy ? ` by ${v.createdBy}` : ""}` : "";
    head.replaceChildren(
      h("div", { class: "jr-kicker" }, [v.type, v.documentKey, v.globalId].filter(Boolean).join(" · ") || "Jama"),
      h("h2", { class: "jr-name" }, v.name),
      h(
        "div",
        { class: "jr-meta" },
        v.status ? h("span", { class: "jr-chip jr-status" }, v.status) : null,
        v.locked ? h("span", { class: "jr-chip jr-locked", title: "Someone has this item locked for editing in Jama" }, "Locked") : null,
        changed ? h("span", { class: "jr-when", title: made }, changed) : null,
      ),
      h(
        "div",
        { class: "jr-actions", hidden: !id },
        h("button", { type: "button", class: "btn btn-small jr-copy", onclick: () => void this.copy(id) }, "Copy ID"),
        h("button", { type: "button", class: "btn btn-small jr-insert", title: `Puts ${id} into the note at the cursor`, onclick: () => this.insert(id) }, "Insert ID"),
        h("button", { type: "button", class: "btn btn-small jr-insert-name", title: "Puts the ID and the item's name into the note at the cursor", onclick: () => this.insert(`${id} ${v.name}`) }, "Insert with name"),
        h(
          "button",
          { type: "button", class: "btn btn-small jr-quote", title: "Puts the item's wording into the note as a quote, as it stands now. From then on it is part of your notes, and is synced with them.", onclick: () => this.quote(v) },
          "Insert as quote",
        ),
      ),
    );
  }

  private fillText(text: HTMLElement, v: JamaViewDto): void {
    const plain = v.fields.filter((f) => f.kind !== "rich");
    const rich = v.fields.filter((f) => f.kind === "rich" && f.rich);
    const parts: Node[] = [];
    if (v.description.length) parts.push(this.rich(v.description));
    else if (!v.container) parts.push(h("p", { class: "jr-muted" }, "No description."));
    if (plain.length) {
      const dl = h("dl", { class: "jr-fields" });
      for (const f of plain) {
        const value =
          f.kind === "link" ? h("a", { href: f.value, target: "_blank", rel: "noopener noreferrer" }, f.value) : f.kind === "date" ? showDate(f.value) : f.value;
        dl.append(h("dt", {}, f.label), h("dd", {}, value));
      }
      parts.push(dl);
    }
    for (const f of rich) parts.push(h("section", { class: "jr-field" }, h("h3", { class: "jr-h" }, f.label), this.rich(f.rich!)));
    if (v.problems.length) parts.push(h("p", { class: "jr-problems" }, v.problems.join(" ")));
    text.replaceChildren(...parts);
  }

  // --- the lists around an item --------------------------------------------------------------

  /** `v.stale`: the server's own copy, old enough to be worth checking. Kept as never checked, so the next draw checks it. */
  private keep<T extends { stale?: boolean }>(map: Map<string, Kept<T>>, key: string, v: T): void {
    map.delete(key);
    if (map.size >= MAX_KEPT) map.delete(map.keys().next().value!);
    map.set(key, { v, at: v.stale ? 0 : Date.now() });
  }

  private keepView(ref: string, v: JamaViewDto): void {
    for (const key of new Set([ref, String(v.jamaId), v.documentKey, v.globalId])) if (key) this.keep(this.views, key, v);
  }

  /**
   * Ask for a list the way items are asked for: drawn from memory at once, checked when old.
   * `draw` is given each answer that differs from what it was last given; `fail` is told
   * whether something is showing (then it stays, and the failure is only a remark); `done`, when
   * nothing more will come.
   */
  private async getList(id: number, kind: JamaListKind, startAt: number, token: number, ask: Ask, draw: (l: JamaListDto) => void, fail: (err: Error, showing: boolean) => void, done?: () => void): Promise<void> {
    const key = `${id}:${kind}:${startAt}`;
    const kept = this.lists.get(key);
    let showing: JamaListDto | null = null;
    /** Still wanted: the page it was for is still the one showing (the tree's are wanted for as long as there's a panel). */
    const alive = (): boolean => (token === EVER ? !this.disposed : token === this.nav);
    const give = (l: JamaListDto): void => {
      if (!alive() || (showing && showing.hash === l.hash)) return;
      showing = l;
      draw(l);
      // A level the tree shows too: it takes what was just read (and an item found to have children gets its arrow).
      if (token !== EVER && (kind === "children" || kind === "roots" || kind === "projects")) this.tree?.listed(kind, id, startAt);
    };
    if (kept) {
      if (ask === "quiet") showing = kept.v;
      else give(kept.v);
      if (ask !== "force" && Date.now() - kept.at < RECHECK_MS) return void done?.();
    }
    try {
      const l = await jama.list(id, kind, startAt, ask === "force");
      this.keep(this.lists, key, l);
      give(l);
      if (l.stale && ask !== "force" && alive()) {
        const now = await jama.list(id, kind, startAt, true);
        this.keep(this.lists, key, now);
        give(now);
      }
    } catch (err) {
      if (alive()) fail(err as Error, showing !== null);
    }
    done?.();
  }

  private loadPath(id: number, token: number, path: HTMLElement, ask: Ask): void {
    void this.getList(
      id,
      "path",
      0,
      token,
      ask,
      (l) => {
        this.fillPath(path, this.shown?.project ?? (path.querySelector(".jr-project")?.textContent ?? ""), l.items, this.shown?.projectId ?? null);
        this.follow();
      },
      (_err, showing) => {
        // The item reads fine without knowing where it sits; the tree can only mark it if it's already there.
        if (!showing && token === this.nav && this.shown) this.mark(this.shown.jamaId);
      },
    );
  }

  private loadList(id: number, kind: ListKey, token: number, section: HTMLElement, ask: Ask): void {
    let count: HTMLElement;
    let remark: HTMLElement;
    let out: HTMLElement;
    let more: HTMLElement;
    let shown: JamaRowDto[] = [];
    let total = 0;
    if (ask === "quiet" && section.childElementCount) {
      // Already drawn: only looked at again, and redrawn if Jama has something different.
      [count, remark, out, more] = [".jr-count", ".jr-remark", ".jr-rows", ".jr-more"].map((s) => section.querySelector<HTMLElement>(s)!);
    } else {
      count = h("span", { class: "jr-count" });
      remark = h("span", { class: "jr-remark" });
      out = h("div", { class: "jr-rows" });
      more = h("div", { class: "jr-more" });
      section.replaceChildren(h("h3", { class: "jr-h" }, LIST_TITLE[kind], count, remark), out, more);
    }
    const key = (from: number) => `${id}:${kind}:${from}`;
    const paint = (): void => {
      count.textContent = total ? ` ${total}` : "";
      remark.textContent = "";
      // Children that aren't there aren't worth a heading; "nothing upstream" is worth knowing.
      section.hidden = !total && kind === "children" && section.dataset.container !== "true";
      out.replaceChildren(...(shown.length ? shown.map((r) => this.row(r)) : [h("p", { class: "jr-muted" }, LIST_NONE[kind])]));
      more.replaceChildren(
        ...(shown.length < total
          ? [h("button", { type: "button", class: "btn btn-small jr-more-btn", onclick: (e: Event) => next(e.currentTarget as HTMLButtonElement) }, `Show more (${shown.length} of ${total})`)]
          : []),
      );
    };
    /** Add a page to what's shown from row `from` on (a page given twice replaces itself rather than doubling). */
    const page = (from: number, l: JamaListDto): number => {
      const before = shown.slice(0, from);
      const have = new Set(before.map((r) => r.jamaId));
      shown = [...before, ...l.items.filter((r) => !have.has(r.jamaId))];
      return shown.length - before.length;
    };
    const next = (btn: HTMLButtonElement): void => {
      btn.disabled = true;
      btn.textContent = "Reading…";
      const from = shown.length;
      void this.getList(
        id,
        kind,
        from,
        token,
        "draw",
        (l) => {
          // Fewer than Jama said there would be (its count was off, or some can't be read by this client): that's all of them.
          total = page(from, l) ? Math.max(l.total, shown.length) : shown.length;
          paint();
        },
        (err) => {
          more.replaceChildren(h("p", { class: "jr-bad" }, `Couldn't read more: ${why(err)}.`), h("button", { type: "button", class: "btn btn-small jr-more-btn", onclick: (e: Event) => next(e.currentTarget as HTMLButtonElement) }, "Try again"));
        },
      );
    };
    if (!this.lists.has(key(0)) && ask !== "quiet") {
      section.hidden = kind === "children";
      out.replaceChildren(h("p", { class: "jr-muted jr-loading" }, "…"));
    }
    void this.getList(
      id,
      kind,
      0,
      token,
      ask,
      (l) => {
        shown = [];
        page(0, l);
        total = l.total;
        // Further pages read earlier come back with it, so Back returns to the same long list.
        for (let later = this.lists.get(key(shown.length)); later && shown.length < total && page(shown.length, later.v); later = this.lists.get(key(shown.length)));
        total = Math.max(total, shown.length);
        paint();
      },
      (err, showing) => {
        if (showing) {
          // The rows stay; the heading says they weren't checked.
          remark.textContent = " · not checked just now";
          remark.title = err.message;
          return;
        }
        section.hidden = false;
        out.replaceChildren(h("p", { class: "jr-bad" }, err.message || "Jama couldn't be read."), h("button", { type: "button", class: "btn btn-small", onclick: () => this.loadList(id, kind, token, section, "force") }, "Try again"));
      },
    );
  }

  private row(r: JamaRowDto): HTMLElement {
    const kind = [r.relation, r.type, r.project].filter(Boolean).join(" · ");
    const b = h(
      "button",
      { type: "button", class: "jr-row" },
      h(
        "span",
        { class: "jr-row-top" },
        r.container ? h("span", { class: "jr-row-icon", html: ICON.folder }) : null,
        h("span", { class: "jr-row-key" }, r.documentKey || r.globalId || r.type || "Item"),
        r.suspect ? h("span", { class: "jr-suspect", title: "Jama marks this link suspect: one end has changed since the link was last cleared" }, "suspect") : null,
        kind ? h("span", { class: "jr-row-kind" }, kind) : null,
      ),
      h("span", { class: "jr-row-name" }, r.name),
    );
    this.rows.set(b, r);
    return b;
  }

  // --- rich text -----------------------------------------------------------------------------

  /** Where an address on the Jama site leads, when it's to an item: Jama's number for it. */
  private itemOf(href: string): string | null {
    const base = this.deps.jamaUrl();
    if (!base || !href.startsWith(`${base}/`)) return null;
    return /#\/items\/(\d{1,12})\b/.exec(href)?.[1] ?? /[?&](?:docId|itemId)=(\d{1,12})\b/.exec(href)?.[1] ?? null;
  }

  private rich(nodes: JamaRich[]): HTMLElement {
    const box = h("div", { class: "jr-rich" });
    this.richInto(box, nodes, false);
    return box;
  }

  private richInto(parent: Node, nodes: JamaRich[], inLink: boolean): void {
    for (const n of nodes) {
      if (typeof n === "string") {
        if (inLink) parent.appendChild(document.createTextNode(n));
        else this.words(parent, n);
        continue;
      }
      let el: HTMLElement;
      switch (n.t) {
        case "p":
          el = h("div", { class: "jr-p" });
          break;
        case "h":
          el = h("div", { class: "jr-rh", role: "heading", "aria-level": String(Math.min(6, (n.l ?? 3) + 2)) });
          break;
        case "quote":
          el = document.createElement("blockquote");
          break;
        case "b":
          el = document.createElement("strong");
          break;
        case "i":
          el = document.createElement("em");
          break;
        case "a": {
          const item = n.href ? this.itemOf(n.href) : null;
          el = h("a", { href: n.href ?? "#", target: "_blank", rel: "noopener noreferrer", ...(item ? { "data-jama-ref": item, title: "Opens here (Shift+click: in Jama)" } : {}) });
          break;
        }
        case "img":
          parent.appendChild(this.picture(n.src ?? "", n.alt ?? ""));
          continue;
        case "table": {
          // A wide table scrolls sideways by itself; the panel doesn't.
          const table = document.createElement("table");
          this.richInto(table, n.c ?? [], inLink);
          parent.appendChild(h("div", { class: "jr-table" }, table));
          continue;
        }
        case "td":
        case "th": {
          const cell = document.createElement(n.t);
          if (n.cs) cell.colSpan = n.cs;
          if (n.rs) cell.rowSpan = n.rs;
          el = cell;
          break;
        }
        // br, hr, u, s, sub, sup, code, pre, ul, ol, li, tr: the tag itself. Never a tag the list doesn't have,
        // whatever a tree says (the server only makes these; a damaged copy on disk might say anything).
        default:
          el = document.createElement(PLAIN_TAGS.has(n.t) ? n.t : "span");
      }
      if (n.c) this.richInto(el, n.c, inLink || n.t === "a");
      parent.appendChild(el);
    }
  }

  /** Text, with the Jama IDs in it made into links that open here. */
  private words(parent: Node, text: string): void {
    const p = this.deps.idPattern();
    const base = this.deps.jamaUrl();
    p.lastIndex = 0;
    let from = 0;
    for (let m = p.exec(text); m; m = p.exec(text)) {
      if (m.index > from) parent.appendChild(document.createTextNode(text.slice(from, m.index)));
      parent.appendChild(
        h("a", { class: "jr-id", "data-jama-ref": m[0], href: base ? `${base}/perspective.req#/search?term=${encodeURIComponent(m[0])}` : "#", target: "_blank", rel: "noopener noreferrer", title: "Opens here (Shift+click: in Jama)" }, m[0]),
      );
      from = m.index + m[0].length;
    }
    if (from < text.length) parent.appendChild(document.createTextNode(text.slice(from)));
  }

  /**
   * A picture from the item's text. The page fetches it itself, with the app's header (the route
   * needs it, so that no other site's page can make this computer fetch from Jama), and shows it
   * from memory; not before it is near the part in view.
   */
  private picture(src: string, alt: string): HTMLElement {
    if (!src) return h("span", { class: "jr-muted" }, alt ? `[${alt}]` : "");
    const make = (now: boolean): HTMLElement => {
      const img = h("img", { class: "jr-img", alt, decoding: "async" });
      const broken = (): void => img.replaceWith(h("span", { class: "jr-muted" }, `[A picture that couldn't be shown${alt ? `: ${alt}` : ""}]`));
      img.addEventListener("error", broken, { once: true });
      const load = (): void => {
        if (src.startsWith("data:")) return void (img.src = src);
        fetch(`/api/jama/file?u=${encodeURIComponent(src)}`, { headers: VIEWER_HEADERS })
          .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
          .then((bytes) => {
            const address = URL.createObjectURL(bytes);
            // Once drawn (or refused) the picture no longer needs its address.
            img.addEventListener("load", () => URL.revokeObjectURL(address), { once: true });
            img.addEventListener("error", () => URL.revokeObjectURL(address), { once: true });
            img.src = address;
          }, broken);
      };
      if (now) load();
      else {
        this.pictures.set(img, load);
        this.nearView.observe(img);
      }
      return img;
    };
    // Performance mode: pictures only when asked for.
    if (!this.deps.performance()) return make(false);
    const btn = h("button", { type: "button", class: "btn btn-small jr-show-img" }, alt ? `Show picture: ${alt}` : "Show picture");
    btn.onclick = () => btn.replaceWith(make(true));
    return btn;
  }

  // --- what the item's buttons do --------------------------------------------------------------

  private async copy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      toast(`Copied ${text}`, "info", [], 1800);
    } catch {
      toast("Couldn't copy: the browser wouldn't allow it.", "warn");
    }
  }

  /** The note to insert into, or null with the reason said. */
  private note(): EditorView | null {
    const view = this.deps.editor();
    if (!view) toast("Open a note to insert into first.", "info", [], 3000);
    else if (view.state.readOnly) toast("That note can't be changed, so nothing was inserted.", "info", [], 3000);
    else return view;
    return null;
  }

  private put(view: EditorView, text: string): void {
    view.dispatch(view.state.replaceSelection(text), { scrollIntoView: true, userEvent: "input" });
    // On a phone the reader covers the note: out of the way, so what was inserted can be seen.
    if (this.deps.root.classList.contains("narrow")) this.hide();
    view.focus();
  }

  /** Into the note at the cursor (over the selection, if there is one). */
  private insert(text: string): void {
    const view = this.note();
    if (!view) return;
    const at = view.state.selection.main.from;
    const before = at > 0 ? view.state.sliceDoc(at - 1, at) : "";
    // Straight after a word, a space first: glued to it, the ID wouldn't be an ID any more.
    this.put(view, (before && !/[\s([{"'/-]/.test(before) ? " " : "") + text);
  }

  /**
   * The item's wording into the note as a Markdown quote, headed by its ID and name: how it read on
   * the day. Only ever on this button: nothing of Jama's reaches the notes (and their sync) by itself.
   */
  private quote(v: JamaViewDto): void {
    const view = this.note();
    if (!view) return;
    const about = [v.status, v.modified ? `changed ${showDate(v.modified)}` : ""].filter(Boolean).join(", ");
    const heading = `**${[v.documentKey || v.globalId, plainMarkdown(v.name)].filter(Boolean).join(" ")}**${about ? ` (${plainMarkdown(about)})` : ""}`;
    const text = quoteMarkdown(heading, richMarkdown(v.description));
    // A block of its own: a blank line before it unless it starts the note or follows one, and one after.
    const { from, to } = view.state.selection.main;
    const doc = view.state.doc;
    const line = doc.lineAt(from);
    const lead = from > line.from ? "\n\n" : line.number > 1 && doc.line(line.number - 1).text.trim() ? "\n" : "";
    this.put(view, `${lead}${text}${to < doc.lineAt(to).to ? "\n\n" : "\n"}`);
  }

  private remember(v: JamaViewDto): void {
    const ref = String(v.jamaId);
    const next = [{ ref, key: v.documentKey || v.globalId, name: v.name, type: v.type }, ...this.saved.recent.filter((r) => r.ref !== ref)].slice(0, MAX_RECENT);
    const cur = this.saved.recent[0];
    if (cur && cur.ref === ref && cur.name === v.name && cur.key === next[0].key) return;
    this.save({ recent: next });
  }

  // --- events (one listener each on the panel, whatever is drawn in it) -----------------------

  private target(e: Event, selector: string): HTMLElement | null {
    const t = e.target;
    return t instanceof Element ? (t.closest(selector) as HTMLElement | null) : null;
  }

  private readonly onClick = (e: MouseEvent): void => {
    if (e.button !== 0 && e.button !== 1) return;
    const rowEl = this.target(e, ".jr-row, .jr-crumb-link");
    const row = rowEl && this.rows.get(rowEl);
    const link = row ? null : this.target(e, "a[data-jama-ref]");
    const ref = row ? String(row.jamaId) : link?.dataset.jamaRef;
    if (!ref) return;
    if (row?.isProject) {
      // A project: its top level, here.
      e.preventDefault();
      if (e.button === 0) this.go({ kind: "project", id: row.jamaId, name: row.name });
      return;
    }
    // With Shift, or a middle click: the item in Jama itself. (Ctrl+click reads here, as it does on an ID in a note.)
    if (e.button === 1 || e.shiftKey) {
      if (row) {
        const base = this.deps.jamaUrl();
        if (base) window.open(`${base}/perspective.req#/items/${row.jamaId}`, "_blank", "noopener,noreferrer");
        e.preventDefault();
      }
      return; // a link goes where its address says
    }
    e.preventDefault();
    this.go({ kind: "item", ref }, row ?? undefined);
  };

  /** The mouse's back and forward buttons, over the panel: through what's been read here, not the notes behind. */
  private readonly onMouseUp = (e: MouseEvent): void => {
    if (e.button !== 3 && e.button !== 4) return;
    e.preventDefault();
    e.stopPropagation();
    this.step(e.button === 3 ? -1 : 1);
  };

  private readonly onOver = (e: PointerEvent): void => {
    if (e.pointerType === "touch" || this.deps.performance()) return;
    const rowEl = this.target(e, ".jr-row, .jr-crumb-link, .jt-row");
    const row = rowEl && this.rows.get(rowEl);
    if (!row || row.isProject || (e.relatedTarget instanceof Node && rowEl.contains(e.relatedTarget))) return;
    this.cancelWarm();
    const ref = String(row.jamaId);
    if (this.views.has(ref) || this.warming) return;
    this.warmTimer = setTimeout(
      () => {
        this.warmTimer = null;
        this.warming = true;
        this.warmed = Date.now();
        // One at a time, and quietly: a failure here is found again by the click, which says so.
        jama.view(ref).then(
          (v) => {
            this.warming = false;
            this.keepView(ref, v);
          },
          () => (this.warming = false),
        );
      },
      Math.max(WARM_DELAY_MS, this.warmed + WARM_GAP_MS - Date.now()),
    );
  };

  private readonly onOut = (e: PointerEvent): void => {
    const rowEl = this.target(e, ".jr-row, .jr-crumb-link, .jt-row");
    if (rowEl && !(e.relatedTarget instanceof Node && rowEl.contains(e.relatedTarget))) this.cancelWarm();
  };

  private cancelWarm(): void {
    if (this.warmTimer) clearTimeout(this.warmTimer);
    this.warmTimer = null;
  }

  private readonly onScroll = (): void => {
    // Rows under a pointer that hasn't moved shouldn't be fetched as they scroll past.
    this.cancelWarm();
  };

  private readonly onKey = (e: KeyboardEvent): void => {
    if (e.defaultPrevented) return;
    if (e.key === "Escape") {
      e.preventDefault();
      this.hide(); // gives the keyboard back to the note
      // (Back and forward: the app's own keys for them, whatever they're set to, come here while the
      // keyboard is in the panel. See JamaReaderAddon.step. Nothing is hard-wired: on a Mac Option+arrows
      // move by words in the find box.)
    } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !e.altKey && !e.ctrlKey && !e.metaKey) {
      const active = document.activeElement;
      const all = [...this.body.querySelectorAll<HTMLElement>(".jr-row")];
      if (!all.length) return;
      if (active === this.find && e.key === "ArrowDown") {
        e.preventDefault();
        all[0].focus();
      } else if (active instanceof HTMLElement && active.classList.contains("jr-row")) {
        e.preventDefault();
        const i = all.indexOf(active) + (e.key === "ArrowDown" ? 1 : -1);
        if (i < 0) this.find.focus();
        else all[Math.min(i, all.length - 1)].focus();
      }
    }
  };
}

// --- the add-on: what main.ts loads and talks to -------------------------------------------------------

/** What main.ts hands the add-on. Everything else it brings itself. */
export interface JamaReaderDeps {
  /** The app's outer element: the panel goes in as its last column. */
  root: HTMLElement;
  /** The status bar: the reader's button goes at its end. */
  bar: HTMLElement;
  /** In Work mode now? The reader is only offered there. */
  work(): boolean;
  toWork(): void;
  jamaUrl(): string;
  ready(): boolean;
  performance(): boolean;
  /** Finds Jama IDs in running text (a global pattern; the editor's own). */
  ids: RegExp;
  /** Tells the editor where Ctrl+click on an ID goes (null: back to Jama's site). */
  hook(hook: JamaReaderHook | null): void;
  editor(): EditorView | null;
  openSettings(): void;
  focusEditor(): void;
  relayout(): void;
}

export interface JamaReaderAddon {
  /** Alt+J: show the panel and go to its find box; from inside it, close it. */
  toggle(): void;
  /** The app's back or forward key was pressed: true when the keyboard is in the panel, which then moves through its own history. */
  step(by: -1 | 1): boolean;
  modeChanged(): void;
  /** The Jama address or the API client may have changed. */
  settingsChanged(): void;
  /** Switched off: everything it added is taken out again. */
  dispose(): void;
}

/**
 * A stylesheet that comes with the add-on: there before anything is drawn. Without it the panel would
 * land in the app's layout unstyled and push everything else out, so no stylesheet means no add-on
 * (the load is tried again later).
 */
function stylesheet(href: string): Promise<void> {
  if (document.querySelector(`link[href="${href}"]`)) return Promise.resolve();
  return new Promise((done, failed) => {
    const link = h("link", { rel: "stylesheet", href });
    link.onload = () => done();
    link.onerror = () => {
      link.remove();
      failed(new Error(`${href} couldn't be loaded`));
    };
    document.head.append(link);
  });
}

export async function createJamaReader(deps: JamaReaderDeps): Promise<JamaReaderAddon> {
  await stylesheet("/jamareader.css");
  const host = h("aside", { class: "jama-reader", "aria-label": "Jama reader", hidden: true });
  const btn = h("button", { type: "button", class: "icon-btn jama-btn", title: "Jama reader (Alt+J)", "aria-label": "Jama reader", "aria-pressed": "false", hidden: true, html: ICON.trace });
  deps.root.append(host);
  deps.bar.append(btn);
  const panel = new JamaPanel({
    host,
    root: deps.root,
    jamaUrl: deps.jamaUrl,
    ready: deps.ready,
    performance: deps.performance,
    idPattern: () => deps.ids,
    editor: deps.editor,
    openSettings: deps.openSettings,
    focusEditor: deps.focusEditor,
    relayout: deps.relayout,
    onShown: (shown) => btn.setAttribute("aria-pressed", String(shown)),
  });
  const hook: JamaReaderHook = {
    // Until Jama can be read (no API client yet), an ID still opens on Jama's own site, as it did before.
    open: (id, known) => {
      if (!deps.ready()) return false;
      panel.open(id, known);
      return true;
    },
    // The hover card gets "Read here" beside "Open in Jama": what it already looked up heads the panel at once.
    card: (dom, id, item) => {
      const open = dom.querySelector(".cm-jama-tip-open");
      if (!open) return;
      const row = h("div", { class: "cm-jama-tip-actions" });
      open.replaceWith(row);
      const read = h("button", { type: "button", class: "cm-jama-tip-read", onclick: () => panel.open(id, item) }, "Read here");
      // The note keeps its cursor and the keyboard.
      read.addEventListener("mousedown", (e) => e.preventDefault());
      row.append(read, open);
    },
  };
  let on: boolean | null = null;
  /** Work mode: the button, Ctrl+click and the panel (if it was open). Home mode: none of them. */
  const apply = (): void => {
    const now = deps.work();
    if (now === on) return;
    on = now;
    btn.hidden = !now;
    deps.hook(now ? hook : null);
    if (!now) panel.hide(false);
    else if (panel.wasOpen) panel.show();
  };
  const elsewhere = (): void => {
    toast(
      "The Jama reader is for Work mode.",
      "info",
      [
        {
          label: "Switch to Work",
          run: () => {
            deps.toWork();
            panel.show(true);
          },
        },
      ],
      5000,
    );
  };
  // A click on the button has the keyboard on the button, not in the panel: it simply opens or closes it.
  btn.onclick = () => (panel.visible ? panel.hide() : panel.show(true));
  apply();
  return {
    toggle: () => (deps.work() ? panel.toggle() : elsewhere()),
    step: (by) => {
      if (!panel.visible || !panel.hasFocus()) return false;
      panel.step(by);
      return true;
    },
    modeChanged: apply,
    settingsChanged: () => panel.settingsChanged(),
    dispose: () => {
      deps.hook(null);
      panel.dispose();
      host.remove();
      btn.remove();
    },
  };
}
