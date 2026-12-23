// Left column: new note, search box, note list (or search results).

import { MARK_END, MARK_START, type NoteMeta, type SearchHit } from "../../shared/types.ts";
import { MODE_FOLDER, MODE_LABEL, MODES, pathInMode, type Mode } from "../../shared/modes.ts";
import { api } from "../api.ts";
import { dragKind, makeNoteDraggable, NOTE_DRAG } from "./dnd.ts";
import { applyOrder, EMPTY_ORDER, type NoteOrder } from "../../shared/order.ts";
import { h, icons, modKey, placeChildren, relativeTime } from "./dom.ts";
import { onKeysChanged, shortcutLabel } from "../keys/keys.ts";
import { searchTitles, splitQuery, splitSnippet } from "../../shared/searchquery.ts";

/** Note rows made at first, and at least how many more each time the list is scrolled near its last row. */
const FIRST_ROWS = 80;
const MORE_ROWS = 60;
/** The most results the server gives for one search (server/search.ts). */
const MOST_HITS = 50;

/** A note's row, and what it shows (title, line under it, marks) to tell when it needs making again. */
interface Row {
  shows: string;
  el: HTMLElement;
}

export interface SidebarDeps {
  showTrash: () => void;
  today: () => void;
  /** `found`: the search the note was picked from (the results list), so it opens at the match. */
  open: (path: string, toSide: boolean, found?: string) => void;
  create: (title: string) => Promise<void>;
  /** IDE mode: a new (empty) file at a path inside the current mode's folder. */
  createFile: (fullPath: string) => Promise<void>;
  /** IDE mode: a new folder at a full path ("Work/sensor", "@ab12cd34/src"). */
  createFolder: (fullPath: string) => Promise<void>;
  /** IDE mode: show a folder from elsewhere on this computer in the tree. */
  addOutside: (absPath: string) => Promise<void>;
  /** IDE mode's file tree and changes, shown instead of the search box and note list. */
  explorer: HTMLElement;
  /** The image and PDF viewer modes' side of the window (folders, bookmarks), shown instead of everything about notes. */
  viewer: HTMLElement;
  collapse: () => void;
  mode: () => Mode;
  setMode: (mode: Mode) => void;
  /** Save the current mode's pins and order (paths inside the mode folder). */
  saveOrder: (o: NoteOrder) => void;
  /** Obsidian extras: collapse (or show again) the tag buttons under the search box. */
  setTagsHidden: (hidden: boolean) => void;
  /** Right-click on a note: its menu (Confluence link, project log…). */
  noteMenu?: (path: string, x: number, y: number) => void;
}

export class Sidebar {
  readonly el: HTMLElement;
  private readonly list: HTMLElement;
  private readonly searchInput: HTMLInputElement;
  private readonly newForm: HTMLFormElement;
  private readonly newInput: HTMLInputElement;
  private readonly countEl: HTMLElement;
  private readonly modeButtons: HTMLButtonElement[];
  private readonly searchWrap: HTMLElement;
  private readonly footEl: HTMLElement;
  /** Obsidian extras: the mode's tags, as chips that search for them. */
  private readonly tagsEl: HTMLElement;
  private tagChips = false;
  private tagsHidden = false;
  private allTags = false;
  /** The notes' tags, most used first: counted once per list of notes, not on every key typed in the search box. */
  private tagCounts: { name: string; n: number }[] | null = null;
  /** What the chips show now; a redraw that would show the same is skipped. */
  private tagsDrawn = "";
  private ide = false;
  private readonly brand: HTMLElement;
  /** What the "new" box makes, and where (a full folder path ending in "/"). */
  private newKind: "note" | "file" | "folder" | "outside" = "note";
  private newBase = "";
  private blurTimer: ReturnType<typeof setTimeout> | null = null;
  private notes: NoteMeta[] = [];
  private hits: SearchHit[] | null = null;
  /** The search `hits` answers. */
  private hitsQuery = "";
  /** Conflict copies among the notes, for the results' badges (made when results are first drawn for these notes). */
  private conflictPaths: Set<string> | null = null;
  private order: NoteOrder = EMPTY_ORDER;
  private activePath: string | null = null;
  private cursor = -1;
  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  private searchSeq = 0;
  /** The search now being answered: Enter waits for it, so it opens a result of what was typed. */
  private searching: Promise<void> = Promise.resolve();
  /** What the list last drew; refreshes that change nothing visible skip the rebuild. */
  /** What the list last drew: four values per note (path, title, conflict mark, minute changed), the order, and any search. */
  private shown: (string | boolean | number)[] = [];
  private shownOrder: NoteOrder | null = null;
  private shownOrderKey = "";
  private shownSearch = "";
  /** The plain list's rows by path, with what each shows: a redraw reuses the ones that haven't changed. */
  private rows = new Map<string, Row>();
  /** The one row Tab stops at (the open note's, else the first); the arrow keys go to the others. */
  private stop: HTMLElement | null = null;
  // The plain list makes rows only for the notes near the view: the first
  // FIRST_ROWS, then more as the list is scrolled (2,000 rows cost about 1 ms
  // on every key typed in a note, and 40 ms at start-up). A spacer below
  // stands for the rest, so the scrollbar shows the whole list.
  /** The notes in the order shown (pinned first), and how many of them are pinned. */
  private listed: NoteMeta[] = [];
  private pinnedCount = 0;
  /** How many of `listed` have rows. */
  private made = 0;
  private readonly spacer = h("div", { class: "note-list-more", "aria-hidden": "true" });
  private fillFrame = 0;
  private labelMade = false;
  private readonly deps: SidebarDeps;

  constructor(deps: SidebarDeps) {
    this.deps = deps;
    this.searchInput = h("input", {
      type: "search",
      class: "search-input",
      placeholder: "Search notes",
      "aria-label": "Search notes",
      spellcheck: "false",
      oninput: () => this.onSearchInput(),
      onkeydown: (e: KeyboardEvent) => this.onSearchKey(e),
    });
    this.newInput = h("input", {
      type: "text",
      class: "new-input",
      placeholder: "Title for the new note",
      "aria-label": "New note title",
      onkeydown: (e: KeyboardEvent) => {
        if (e.key === "Escape") this.hideNew();
      },
      // Hide when focus moves elsewhere (unless the box is reopened first: see showNew).
      onblur: () => (this.blurTimer = setTimeout(() => this.hideNew(), 150)),
    });
    this.newForm = h(
      "form",
      {
        class: "new-form",
        hidden: true,
        onsubmit: async (e: Event) => {
          e.preventDefault();
          const value = this.newInput.value;
          const name = value.trim().split(String.fromCharCode(92)).join("/").replace(/^\/+/, ""); // Windows "\" → "/", no leading "/"
          const kind = this.newKind;
          this.hideNew();
          if (kind === "note") await this.deps.create(value);
          else if (!name) return;
          else if (kind === "file") await this.deps.createFile(this.newBase + name);
          else if (kind === "folder") await this.deps.createFolder(this.newBase + name);
          else await this.deps.addOutside(value.trim());
        },
      },
      this.newInput,
    );
    this.list = h("div", { class: "note-list", role: "listbox", "aria-label": "Notes" });
    this.list.addEventListener("scroll", () => this.fillSoon(), { passive: true });
    this.list.addEventListener("keydown", (e) => this.onListKey(e));
    this.list.addEventListener("focusin", (e) => this.tabStop((e.target as Element).closest<HTMLElement>(".note-item")));
    // One listener for every row: right-click (or the menu key) opens the note's menu.
    this.list.addEventListener("contextmenu", (e) => {
      const row = (e.target as Element).closest<HTMLElement>(".note-item");
      const path = row?.dataset.path;
      if (!row || !path || !this.deps.noteMenu) return;
      e.preventDefault();
      const r = row.getBoundingClientRect();
      // The menu key has no pointer position: put the menu under the row.
      this.deps.noteMenu(path, e.clientX || r.left + 24, e.clientY || r.bottom);
    });
    this.tagsEl = h("div", { class: "tag-chips", role: "group", "aria-label": "Tags", hidden: true });
    this.countEl = h("span", { class: "note-count", "aria-live": "polite" });
    this.modeButtons = MODES.map((m) =>
      h("button", { type: "button", "data-mode": m, "aria-pressed": "false", title: `${MODE_LABEL[m]} notes (Alt+M switches)`, onclick: () => deps.setMode(m) }, MODE_LABEL[m]),
    );
    this.el = h(
      "aside",
      { class: "sidebar", "aria-label": "Notes sidebar" },
      h(
        "div",
        { class: "sidebar-head" },
        // Top-left: hide the note list (the same spot shows it again; see the top bar).
        (this.hideBtn = h("button", { class: "icon-btn sidebar-hide", title: "Hide the note list", "aria-label": "Hide the note list", html: icons.sidebar, onclick: () => this.deps.collapse() })),
        (this.brand = h("span", { class: "brand" }, "Notes")),
        this.countEl,
        h("button", { class: "icon-btn", title: "Today's note (Alt+D)", "aria-label": "Today's note", html: icons.today, onclick: () => this.deps.today() }),
        h("button", { class: "icon-btn", title: "Trash", "aria-label": "Trash", html: icons.trash, onclick: () => this.deps.showTrash() }),
        (this.newBtn = h("button", { class: "icon-btn", title: `New note (${modKey}+N or Alt+N)`, "aria-label": "New note", html: icons.plus, onclick: () => this.showNew() })),
      ),
      h("div", { class: "segmented mode-switch", role: "group", "aria-label": "Mode" }, ...this.modeButtons),
      (this.searchWrap = h("div", { class: "search-wrap" }, h("span", { class: "search-icon", html: icons.search }), this.searchInput)),
      this.tagsEl,
      this.newForm,
      this.list,
      deps.explorer,
      deps.viewer,
      (this.footEl = h("div", { class: "sidebar-foot" })),
    );
    this.renderFoot();
    onKeysChanged(() => this.renderFoot());
    // "just now" and "5 min ago" go out of date by themselves.
    setInterval(() => this.refreshTimes(), 60_000);
    document.addEventListener("visibilitychange", () => this.refreshTimes());
  }

  /** Shortcut reminder at the foot of the list, from the current key bindings. */
  private renderFoot(): void {
    const k = (id: string, what: string) => (shortcutLabel(id) ? `${shortcutLabel(id)} ${what}` : "");
    const parts = this.ide ? [k("app.quickOpen", "go to file"), "Ctrl+click opens to the side"] : [k("app.quickOpen", "go to note"), k("app.search", "search")];
    this.footEl.textContent = parts.filter(Boolean).join(" · ");
  }

  /** IDE mode: file tree instead of the note list; + makes a file instead of a note. */
  setIde(on: boolean): void {
    this.ide = on;
    this.el.classList.toggle("is-ide", on);
    this.searchWrap.hidden = on;
    this.list.hidden = on;
    this.countEl.hidden = on;
    this.renderTags();
    this.deps.explorer.hidden = !on;
    this.renderFoot();
    // The two buttons at the top act on files there: they say so.
    const hide = on ? "Hide the file tree" : "Hide the note list";
    this.hideBtn.title = hide;
    this.hideBtn.setAttribute("aria-label", hide);
    this.newBtn.title = on ? "New file" : `New note (${modKey}+N or Alt+N)`;
    this.newBtn.setAttribute("aria-label", on ? "New file" : "New note");
  }
  private hideBtn!: HTMLButtonElement;
  private newBtn!: HTMLButtonElement;

  /**
   * A viewer mode is showing (or null: the editor is back). Everything about notes
   * leaves the sidebar (the stylesheet hides it by `is-viewer`), and the viewer's
   * own side shows: folders for pictures, bookmarks and folders for PDFs.
   */
  setViewer(kind: "images" | "pdf" | null): void {
    this.el.classList.toggle("is-viewer", kind !== null);
    this.brand.textContent = kind === "images" ? "Pictures" : kind === "pdf" ? "PDF" : "Notes";
    this.deps.viewer.hidden = kind === null;
    this.el.setAttribute("aria-label", kind === null ? "Notes sidebar" : kind === "images" ? "Folders of pictures" : "PDF bookmarks and folders");
  }

  /** Show which mode is on; results from the other mode are re-queried. */
  modeChanged(): void {
    const mode = this.deps.mode();
    for (const b of this.modeButtons) b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
    this.searchInput.placeholder = `Search ${MODE_LABEL[mode]}`;
  }

  /** `sameTags`: only notes' text and times changed (an autosave), so the tag chips and the count stand. */
  setNotes(notes: NoteMeta[], sameTags = false): void {
    this.notes = notes;
    if (!sameTags) {
      this.tagCounts = null;
      this.conflictPaths = null;
    }
    if (this.tagChips && !sameTags) this.renderTags();
    if (!sameTags) this.showCount();
    if (this.hits === null) this.render();
    else void this.runSearch(); // results may have changed
  }

  /** How many notes there are, or how many a search found. */
  private showCount(): void {
    const n = this.hits?.length;
    this.countEl.textContent = n === undefined ? String(this.notes.length) : `${n}${n >= MOST_HITS ? "+" : ""} found`;
  }

  /** The current mode's pinned notes and hand-made order. */
  setOrder(o: NoteOrder): void {
    this.order = o;
    if (this.hits === null) this.render();
  }

  isPinned(path: string): boolean {
    return this.order.pinned.includes(pathInMode(path));
  }

  /** Pin a note to the top of the list, or unpin it. */
  togglePin(path: string): void {
    const rel = pathInMode(path);
    const pinned = this.order.pinned.includes(rel) ? this.order.pinned.filter((p) => p !== rel) : [...this.order.pinned, rel];
    this.changeOrder({ pinned, order: this.order.order.filter((p) => p !== rel) });
  }

  private changeOrder(o: NoteOrder): void {
    this.order = o;
    this.render();
    this.deps.saveOrder(o);
  }

  /** Drop `path` before or after `target` (both full paths); dropping among pinned notes pins it. */
  private moveNote(path: string, target: string, after: boolean): void {
    if (path === target) return;
    const { pinned, rest } = applyOrder(this.notes, this.order, (n) => pathInMode(n.path));
    const rel = (n: NoteMeta) => pathInMode(n.path);
    const pins = pinned.map(rel).filter((p) => p !== pathInMode(path));
    // Every unpinned note gets a place, so the order stays as shown from now on.
    const others = rest.map(rel).filter((p) => p !== pathInMode(path));
    const t = pathInMode(target);
    const list = pins.includes(t) ? pins : others;
    list.splice(list.indexOf(t) + (after ? 1 : 0), 0, pathInMode(path));
    this.changeOrder({ pinned: pins, order: others });
  }

  setActivePath(path: string | null): void {
    this.activePath = path;
    this.markActive();
  }

  /** Only the rows that were or are now active change (the list may have thousands). */
  private markActive(): void {
    this.markActiveRow();
    if (!this.stop?.isConnected || !this.list.contains(document.activeElement)) this.tabStop(this.list.querySelector<HTMLElement>(".note-item.active") ?? this.list.querySelector<HTMLElement>(".note-item"));
  }

  private tabStop(el: HTMLElement | null): void {
    if (el === this.stop) return;
    this.stop?.setAttribute("tabindex", "-1");
    el?.setAttribute("tabindex", "0");
    this.stop = el;
  }

  private markActiveRow(): void {
    const path = this.activePath;
    for (const el of [...this.list.getElementsByClassName("active")]) {
      if ((el as HTMLElement).dataset.path === path) continue;
      el.classList.remove("active");
      el.setAttribute("aria-selected", "false");
    }
    if (path === null) return;
    const el = this.hits === null ? this.rows.get(path)?.el : this.list.querySelector<HTMLElement>(`[data-path="${CSS.escape(path)}"]`);
    if (el && !el.classList.contains("active")) {
      el.classList.add("active");
      el.setAttribute("aria-selected", "true");
    }
  }

  focusSearch(): void {
    this.searchInput.focus();
    this.searchInput.select();
  }

  /**
   * Show the "new" box. In notes mode it makes a note; in IDE mode a file
   * (default), a folder, or adds an outside folder. `base` is the folder it
   * goes in (default: the current mode's folder).
   */
  showNew(kind: "file" | "folder" | "outside" | null = null, base: string | null = null): void {
    this.newKind = kind ?? (this.ide ? "file" : "note");
    this.newBase = base ?? `${MODE_FOLDER[this.deps.mode()]}/`;
    const where = this.newBase.startsWith("@") ? this.newBase.slice(10) || "this folder" : this.newBase;
    const text = {
      note: ["Title for the new note", "New note title"],
      file: [`New file in ${where}  e.g. hello.py`, "New file name"],
      folder: [`New folder in ${where}`, "New folder name"],
      outside: ["Full path of a folder, e.g. C:\\code\\project", "Outside folder path"],
    }[this.newKind];
    this.newInput.placeholder = text[0];
    this.newInput.setAttribute("aria-label", text[1]);
    // A pending "hide on blur" from the last use must not close the box we're opening now.
    if (this.blurTimer) clearTimeout(this.blurTimer);
    this.blurTimer = null;
    this.newForm.hidden = false;
    this.newInput.value = "";
    this.newInput.focus();
  }

  private hideNew(): void {
    this.newForm.hidden = true;
  }

  /** Obsidian extras: tag chips under the search box on or off. */
  setTagChips(on: boolean, hidden = this.tagsHidden): void {
    this.tagChips = on;
    this.tagsHidden = hidden;
    this.renderTags();
  }

  /** Search for this (a tag: "tag:x"), showing the list. */
  searchFor(q: string): void {
    this.searchInput.value = q;
    void this.runSearch();
    if (this.tagChips) this.renderTags();
  }

  private static readonly FEW_TAGS = 12;

  private renderTags(): void {
    const on = this.tagChips && !this.ide;
    const tags = on ? (this.tagCounts ??= this.countTags()) : [];
    this.tagsEl.hidden = tags.length === 0;
    if (!tags.length) {
      if (this.tagsDrawn) this.tagsEl.replaceChildren();
      this.tagsDrawn = "";
      return;
    }
    const current = /^tag:(\S+)$/i.exec(this.searchInput.value.trim())?.[1]?.toLowerCase() ?? null;
    const hidden = this.tagsHidden;
    // Hidden: only the eye (and the tag being searched for, so the search can still be cleared from here).
    const shown = hidden ? tags.filter((t) => t.name.toLowerCase() === current) : this.allTags ? tags : tags.slice(0, Sidebar.FEW_TAGS);
    // Typing in the search box asks on every key: the buttons are only made again when they'd differ.
    let drawn = `${hidden}\n${this.allTags}\n${current ?? ""}\n${tags.length}`;
    for (const t of shown) drawn += `\n${t.name}\n${t.n}`;
    if (drawn === this.tagsDrawn) return;
    this.tagsDrawn = drawn;
    this.tagsEl.classList.toggle("tag-chips-hidden", hidden);
    this.tagsEl.replaceChildren(
      h(
        "button",
        {
          type: "button",
          class: "tag-chip tag-eye",
          "aria-expanded": String(!hidden),
          title: hidden ? `Show the tag buttons (${tags.length})` : "Hide the tag buttons",
          "aria-label": hidden ? `Show the tag buttons (${tags.length})` : "Hide the tag buttons",
          onclick: () => this.deps.setTagsHidden(!this.tagsHidden),
        },
        h("span", { html: hidden ? icons.eyeOff : icons.eye }),
        hidden ? h("span", { class: "tag-eye-count" }, `Tags ${tags.length}`) : "",
      ),
      ...shown.map((t) =>
        h(
          "button",
          {
            type: "button",
            class: "tag-chip",
            "aria-pressed": String(current === t.name.toLowerCase()),
            title: `${t.n} note${t.n === 1 ? "" : "s"}`,
            "aria-label": `#${t.name}, ${t.n} note${t.n === 1 ? "" : "s"}`,
            onclick: () => this.searchFor(current === t.name.toLowerCase() ? "" : `tag:${t.name}`),
          },
          `#${t.name}`,
        ),
      ),
      ...(!hidden && tags.length > Sidebar.FEW_TAGS
        ? [
            h(
              "button",
              {
                type: "button",
                class: "tag-chip tag-chip-more",
                onclick: () => {
                  this.allTags = !this.allTags;
                  this.renderTags();
                },
              },
              this.allTags ? "Fewer" : `+${tags.length - Sidebar.FEW_TAGS} more`,
            ),
          ]
        : []),
    );
  }

  private countTags(): { name: string; n: number }[] {
    const counts = new Map<string, { name: string; n: number }>();
    for (const note of this.notes) {
      for (const t of note.tags) {
        const k = t.toLowerCase();
        const c = counts.get(k);
        if (c) c.n++;
        else counts.set(k, { name: t, n: 1 });
      }
    }
    return [...counts.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
  }

  private onSearchInput(): void {
    if (this.tagChips) this.renderTags();
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => this.runSearch(), 60);
  }

  private runSearch(): Promise<void> {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchTimer = null;
    return (this.searching = this.search());
  }

  /** The list answers what is in the search box now: a search about to start is run at once, one under way is waited for. */
  private settled(): Promise<void> {
    return this.searchTimer ? this.runSearch() : this.searching;
  }

  private async search(): Promise<void> {
    const q = this.searchInput.value.trim();
    const seq = ++this.searchSeq;
    if (!q) {
      this.hits = null;
      this.cursor = -1;
      this.render();
      this.showCount();
      return;
    }
    try {
      const hits = await api.search(q, this.deps.mode());
      if (seq !== this.searchSeq) return; // a newer query is in flight
      this.hits = hits;
      this.hitsQuery = q;
      this.cursor = hits.length ? 0 : -1;
      this.render();
      this.showCount();
    } catch {
      if (seq !== this.searchSeq) return;
      // The server can't be reached, and it has the notes' text: their titles and tags are here.
      this.hits = searchTitles(q, this.notes).map((n) => ({ path: n.path, title: n.title, snippet: "Offline: found by its title" }));
      this.hitsQuery = q;
      this.cursor = this.hits.length ? 0 : -1;
      this.render();
      this.showCount();
    }
  }

  private onSearchKey(e: KeyboardEvent): void {
    // The rows are only asked for by the keys that use them, not by every letter typed.
    const rows = () => [...this.list.querySelectorAll<HTMLElement>("[data-path]")];
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      let items = rows();
      if (!items.length) return;
      // The plain list has rows only near the view: make the ones the cursor is about to reach
      // (Down from the last one made; Up from the top goes round to the very last note).
      if (this.hits === null && this.made < this.listed.length && (e.key === "ArrowDown" ? this.cursor >= items.length - 1 : this.cursor <= 0)) {
        this.makeUpTo(e.key === "ArrowDown" ? this.made + MORE_ROWS : this.listed.length);
        items = rows();
      }
      this.cursor = (this.cursor + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      // Only the row that had the cursor and the one that gets it change (the list may have thousands).
      for (const el of [...this.list.getElementsByClassName("cursor")]) el.classList.remove("cursor");
      items[this.cursor].classList.add("cursor");
      items[this.cursor].scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      const toSide = e.metaKey || e.ctrlKey;
      // Typed and entered in one go: the list may still show the search before (or every note).
      void this.settled().then(() => {
        const el = rows()[Math.max(0, this.cursor)];
        if (el?.dataset.path) this.pick(el.dataset.path, toSide);
      });
    } else if (e.key === "Escape") {
      this.searchInput.value = "";
      void this.runSearch();
      if (this.tagChips) this.renderTags();
    }
  }

  /** Arrow keys, Home and End move between rows; Up from the first goes back to the search box. */
  private onListKey(e: KeyboardEvent): void {
    const at = (e.target as Element).closest<HTMLElement>(".note-item");
    if (!at || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    if (e.key === "End") this.makeUpTo(this.listed.length);
    let rows = [...this.list.querySelectorAll<HTMLElement>(".note-item")];
    const i = rows.indexOf(at);
    if (e.key === "ArrowDown" && i === rows.length - 1 && this.made < this.listed.length) {
      this.makeUpTo(this.made + MORE_ROWS);
      rows = [...this.list.querySelectorAll<HTMLElement>(".note-item")];
    }
    if (e.key === "ArrowUp" && i === 0) return this.focusSearch();
    rows[e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1 : i + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
  }

  /** Open a row's note. From search results the search goes with it, so the note opens at the match. */
  private pick(path: string, toSide: boolean): void {
    this.deps.open(path, toSide, this.hits !== null ? this.hitsQuery : undefined);
  }

  private item(path: string, title: Node | string, sub: Node | string, conflict: boolean, reorder = false): HTMLElement {
    const pinned = this.isPinned(path);
    const pin = h("span", {
      class: `note-pin${pinned ? " on" : ""}`,
      role: "button",
      title: pinned ? "Unpin" : "Pin to the top",
      "aria-label": pinned ? "Unpin" : "Pin to the top",
      html: icons.pin,
      onclick: (e: MouseEvent) => {
        e.stopPropagation();
        this.togglePin(path);
      },
    });
    const el = h(
      "button",
      {
        class: `note-item${path === this.activePath ? " active" : ""}${conflict ? " is-conflict" : ""}`,
        role: "option",
        tabindex: "-1",
        "aria-selected": String(path === this.activePath),
        "data-path": path,
        title: path,
        onclick: (e: MouseEvent) => this.pick(path, e.metaKey || e.ctrlKey),
        onauxclick: (e: MouseEvent) => {
          if (e.button === 1) this.pick(path, true);
        },
      },
      h("span", { class: "note-title" }, h("span", { class: "note-name" }, title), conflict ? h("span", { class: "badge" }, "conflict") : null, pin),
      h("span", { class: "note-sub" }, sub),
    );
    makeNoteDraggable(el, path); // drop it on a pane to open it there, or on the list to move it
    if (reorder) {
      const side = (e: DragEvent) => e.clientY > el.getBoundingClientRect().top + el.offsetHeight / 2;
      el.addEventListener("dragover", (e) => {
        if (dragKind(e) !== "note") return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
        el.classList.toggle("drop-after", side(e));
        el.classList.toggle("drop-before", !side(e));
      });
      el.addEventListener("dragleave", () => el.classList.remove("drop-before", "drop-after"));
      el.addEventListener("drop", (e) => {
        el.classList.remove("drop-before", "drop-after");
        const from = e.dataTransfer?.getData(NOTE_DRAG);
        if (!from || !this.notes.some((n) => n.path === from)) return;
        e.preventDefault();
        this.moveNote(from, path, side(e));
      });
    }
    return el;
  }

  /** Shown once the list has a hand-made order: go back to newest first. */
  private sortButton(): HTMLElement | null {
    if (!this.order.order.length) return null;
    return h(
      "button",
      { type: "button", class: "list-sort", title: "Forget the order you dragged and sort by last change", onclick: () => this.changeOrder({ pinned: this.order.pinned, order: [] }) },
      "Newest first",
    );
  }

  render(): void {
    if (this.unchanged() && this.list.childElementCount) return this.markActive();
    this.draw();
    this.markActive();
  }

  /**
   * True when the list would be drawn just as it stands. Every autosave asks, with
   * every note: so the notes are compared value by value with what was drawn, and
   * no string is built (one string of 2,000 notes was 185 KB and 0.7 ms a time;
   * this is 0.04 ms). The order and a search's results are small, and only made
   * into text when they are another object than last time.
   */
  private unchanged(): boolean {
    const notes = this.notes;
    const shown = this.shown;
    const search = this.hits === null ? "" : JSON.stringify([this.hits, this.cursor]);
    let same = search === this.shownSearch && shown.length === notes.length * 4;
    if (same && this.order !== this.shownOrder) same = JSON.stringify(this.order) === this.shownOrderKey;
    for (let i = 0, j = 0; same && i < notes.length; i++, j += 4) {
      const n = notes[i];
      same = shown[j] === n.path && shown[j + 1] === n.title && shown[j + 2] === n.conflict && shown[j + 3] === Math.floor(n.modifiedMs / 60000);
    }
    if (same) {
      this.shownOrder = this.order;
      return true;
    }
    this.shownSearch = search;
    this.shownOrder = this.order;
    this.shownOrderKey = JSON.stringify(this.order);
    const next = new Array<string | boolean | number>(notes.length * 4);
    for (let i = 0, j = 0; i < notes.length; i++, j += 4) {
      const n = notes[i];
      next[j] = n.path;
      next[j + 1] = n.title;
      next[j + 2] = n.conflict;
      next[j + 3] = Math.floor(n.modifiedMs / 60000);
    }
    this.shown = next;
    return false;
  }

  private draw(): void {
    if (this.hits !== null) {
      this.list.replaceChildren();
      if (!this.hits.length) {
        this.list.append(this.noMatches());
        return;
      }
      const conflicts = (this.conflictPaths ??= new Set(this.notes.filter((n) => n.conflict).map((n) => n.path)));
      this.hits.forEach((hit, i) => {
        // A match at the start of a note shows its title again: marked in the title instead, with what follows it below.
        const { title, rest } = splitSnippet(hit.snippet, hit.title);
        const el = this.item(hit.path, title === null ? hit.title : renderSnippet(title), renderSnippet(rest), conflicts.has(hit.path));
        if (i === this.cursor) el.classList.add("cursor");
        this.list.append(el);
      });
      return;
    }
    if (!this.notes.length) {
      this.listed = [];
      this.made = 0;
      this.list.replaceChildren(h("p", { class: "list-empty" }, "No notes yet. Press + to write your first one."));
      return;
    }
    const { pinned, rest } = applyOrder(this.notes, this.order, (n) => pathInMode(n.path));
    this.listed = pinned.length ? [...pinned, ...rest] : rest;
    this.pinnedCount = pinned.length;
    // As many rows as before (the list may be scrolled down), but back to the first few once it's at the top again.
    const want = this.list.scrollTop > 0 ? Math.max(this.made, FIRST_ROWS) : FIRST_ROWS;
    const old = this.rows;
    this.rows = new Map(); // rows no longer listed (or no longer near the view) are let go
    this.made = 0;
    this.labelMade = false;
    const els = this.makeRows(Math.min(want, this.listed.length), old);
    if (this.made < this.listed.length) els.push(this.spacer);
    placeChildren(this.list, els);
    this.sizeSpacer();
    this.fillSoon(); // a tall window may show more than the first few
  }

  /** Nothing found: say so, and offer a note with that title (plain words only, not a tag search). */
  private noMatches(): HTMLElement {
    const q = this.hitsQuery;
    const title = splitQuery(q).tags.length ? "" : q;
    return h(
      "div",
      { class: "list-empty" },
      h("p", {}, "No matches."),
      title
        ? h("button", { type: "button", class: "btn btn-small", onclick: () => {
            this.searchFor("");
            void this.deps.create(title);
          } }, `New note “${title}”`)
        : null,
    );
  }

  /** The line under a note's title: its folder in the mode, and when it changed. */
  private subOf(n: NoteMeta): string {
    const shown = pathInMode(n.path);
    return (shown.includes("/") ? shown.slice(0, shown.lastIndexOf("/")) + " · " : "") + relativeTime(n.modifiedMs);
  }

  private shows(n: NoteMeta, sub: string, pinned: boolean): string {
    return `${n.title}\n${sub}\n${n.conflict}\n${pinned}`;
  }

  /** Bring the rows' "5 min ago" up to date, touching only those that say something else now. */
  private refreshTimes(): void {
    if (document.hidden || this.hits !== null || this.ide) return;
    for (let i = 0; i < this.made; i++) {
      const n = this.listed[i];
      const row = this.rows.get(n.path);
      const sub = this.subOf(n);
      const shows = this.shows(n, sub, i < this.pinnedCount);
      if (!row || row.shows === shows) continue;
      row.shows = shows;
      const el = row.el.querySelector(".note-sub");
      if (el) el.textContent = sub;
    }
  }

  /** The rows (and the section labels among them) for `listed[made..upTo)`, reusing `old` rows that show the same. */
  private makeRows(upTo: number, old?: Map<string, Row>): HTMLElement[] {
    const els: HTMLElement[] = [];
    for (let i = this.made; i < upTo; i++) {
      const n = this.listed[i];
      if (i === 0 && this.pinnedCount) els.push(h("div", { class: "list-label" }, "Pinned"));
      if (i === this.pinnedCount) this.notesLabel(els);
      const sub = this.subOf(n);
      const shows = this.shows(n, sub, i < this.pinnedCount);
      const had = old?.get(n.path);
      const r = had?.shows === shows ? had : { shows, el: this.item(n.path, n.title, sub, n.conflict, true) };
      this.rows.set(n.path, r);
      els.push(r.el);
    }
    this.made = Math.max(this.made, upTo);
    if (this.made === this.listed.length) this.notesLabel(els); // every note pinned: the label still closes the list
    return els;
  }

  /** The "Notes" label (with "Newest first") under the pinned notes, or over a hand-ordered list: once per draw. */
  private notesLabel(els: HTMLElement[]): void {
    if (this.labelMade || !(this.pinnedCount || this.order.order.length)) return;
    this.labelMade = true;
    els.push(h("div", { class: "list-label" }, "Notes", this.sortButton()));
  }

  /** Rows up to `upTo` notes are made now (the rest stay a spacer). */
  private makeUpTo(upTo: number): void {
    upTo = Math.min(upTo, this.listed.length);
    if (this.hits !== null || upTo <= this.made) return;
    const els = this.makeRows(upTo);
    if (this.spacer.parentNode === this.list) this.spacer.before(...els);
    else this.list.append(...els);
    if (this.made >= this.listed.length) this.spacer.remove();
    this.sizeSpacer();
    this.markActive();
  }

  /** The spacer is as tall as the rows not made yet would be, going by the ones that are. */
  private sizeSpacer(): void {
    if (this.spacer.parentNode !== this.list) return;
    this.spacer.style.height = `${Math.round((this.listed.length - this.made) * this.rowHeight())}px`;
  }

  private rowHeight(): number {
    const first = this.list.querySelector<HTMLElement>(".note-item");
    const last = this.spacer.previousElementSibling as HTMLElement | null;
    if (!first || !last || !this.made) return 48;
    const h = (last.offsetTop + last.offsetHeight - first.offsetTop) / this.made;
    return h > 8 ? h : 48; // not laid out (the sidebar is hidden): the usual height
  }

  /** After a scroll or a redraw: make the rows the view has reached, and a screenful beyond. */
  private fillSoon(): void {
    if (this.fillFrame || this.hits !== null || this.made >= this.listed.length) return;
    this.fillFrame = requestAnimationFrame(() => {
      this.fillFrame = 0;
      if (this.hits !== null || this.spacer.parentNode !== this.list) return;
      const reach = this.list.scrollTop + this.list.clientHeight * 2;
      const short = reach - this.spacer.offsetTop;
      if (short > 0) this.makeUpTo(this.made + Math.max(MORE_ROWS, Math.ceil(short / this.rowHeight())));
    });
  }

}

/** Snippet text comes from note content: escape it, then turn the markers into <mark>. */
function renderSnippet(s: string): Node {
  const frag = document.createDocumentFragment();
  const parts = s.split(new RegExp(`(${MARK_START}[^${MARK_END}]*${MARK_END})`));
  for (const part of parts) {
    if (part.startsWith(MARK_START)) frag.append(h("mark", {}, part.slice(1, -1)));
    else if (part) frag.append(part.replace(/\s+/g, " "));
  }
  return frag;
}
