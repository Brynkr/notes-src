// Quick switcher (Ctrl/Cmd+P): fuzzy-find a note by title and open it, or
// create a note with the typed title.

import { fuzzyRank, fuzzyRankPaths } from "../../shared/fuzzy.ts";
import type { NoteMeta } from "../../shared/types.ts";
import { h, modKey, relativeTime } from "./dom.ts";

export interface SwitcherDeps {
  notes: () => NoteMeta[];
  /**
   * IDE mode: the files to match by name and folder (the mode's files and the outside
   * folders'), each with the path to show; null in notes mode.
   */
  files?: () => { meta: NoteMeta; shown: string }[] | null;
  /** Called on show: load more files (outside folders not opened yet). True when the list changed. */
  prepare?: () => Promise<boolean>;
  /** Paths shown lately, the latest first: listed first while nothing is typed. */
  recent: () => string[];
  /** The path showing now: Enter with nothing typed goes to another one. */
  current: () => string | null;
  open: (path: string, toSide: boolean) => void;
  create: (title: string, toSide: boolean) => void;
  /** Called when the switcher closes without opening anything, to restore focus. */
  cancel: () => void;
}

interface Row {
  kind: "note" | "create";
  path?: string;
  title: string;
  positions?: number[];
  /** A file's folder, shown after its name. */
  dir?: string;
  dirPositions?: number[];
  sub: string;
}

export class QuickSwitcher {
  readonly el: HTMLElement;
  private readonly input: HTMLInputElement;
  private readonly list: HTMLElement;
  private rows: Row[] = [];
  private cursor = 0;
  private readonly deps: SwitcherDeps;

  constructor(deps: SwitcherDeps) {
    this.deps = deps;
    this.input = h("input", {
      class: "switcher-input",
      type: "text",
      placeholder: "Go to note…",
      "aria-label": "Go to note",
      spellcheck: "false",
      autocomplete: "off",
      oninput: () => this.update(),
      onkeydown: (e: KeyboardEvent) => this.onKey(e),
    });
    this.list = h("div", { class: "switcher-list", role: "listbox" });
    const panel = h(
      "div",
      { class: "switcher", role: "dialog", "aria-label": "Quick switcher" },
      this.input,
      this.list,
      h("div", { class: "switcher-foot" }, `Enter open · ${modKey}+Enter open to the side · Shift+Enter new note · Esc close`),
    );
    this.el = h("div", {
      class: "switcher-backdrop",
      hidden: true,
      onmousedown: (e: MouseEvent) => {
        if (e.target === this.el) this.close(true);
      },
    }, panel);
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  show(): void {
    // IDE mode goes to files (notes among them): the box says so.
    const what = this.deps.files?.() ? "Go to file" : "Go to note";
    this.input.placeholder = `${what}…`;
    this.input.setAttribute("aria-label", what);
    this.el.hidden = false;
    this.input.value = "";
    this.update();
    this.input.focus();
    void this.deps.prepare?.().then((changed) => {
      if (changed) this.listChanged();
    });
  }

  /**
   * The notes or files changed (a save, a sync, another program). While open, search
   * again so a file that just appeared can be found without retyping; the selected
   * row stays selected if it's still there.
   */
  listChanged(): void {
    if (this.el.hidden) return;
    const selected = this.rows[this.cursor]?.path;
    this.update();
    const i = selected ? this.rows.findIndex((r) => r.path === selected) : -1;
    if (i > 0) this.setCursor(i);
  }

  close(cancelled: boolean): void {
    if (this.el.hidden) return;
    this.el.hidden = true;
    if (cancelled) this.deps.cancel();
  }

  private update(): void {
    const q = this.input.value.trim();
    const files = this.deps.files?.();
    if (files) return this.updateFiles(q, files);
    const notes = this.deps.notes();
    if (!q) {
      this.rows = this.recentFirst(notes, (n) => n.path).map((n) => ({ kind: "note", path: n.path, title: n.title, sub: relativeTime(n.modifiedMs) }));
    } else {
      const ranked = fuzzyRank(q, notes, (n) => n.title, (n) => n.modifiedMs, 50);
      this.rows = ranked.map((r) => ({
        kind: "note",
        path: r.item.path,
        title: r.item.title,
        positions: r.match.positions,
        sub: relativeTime(r.item.modifiedMs),
      }));
      const exact = notes.some((n) => n.title.trim().toLowerCase() === q.toLowerCase());
      if (!exact) this.rows.push({ kind: "create", title: q, sub: "New note" });
    }
    this.cursor = q ? 0 : this.startRow();
    this.render();
  }

  /** The first 50 to offer before anything is typed: what was shown lately, then the rest in their own order (last changed first). */
  private recentFirst<T>(all: T[], path: (t: T) => string): T[] {
    const recent = this.deps.recent();
    if (!recent.length) return all.slice(0, 50);
    const at = new Map(recent.map((p, i) => [p, i]));
    const first: T[] = [];
    const rest: T[] = [];
    for (const t of all) {
      const i = at.get(path(t));
      if (i !== undefined) first[i] = t;
      else if (rest.length < 50) rest.push(t);
    }
    return [...first.filter((t) => t !== undefined), ...rest].slice(0, 50);
  }

  /** The row Enter opens when nothing is typed: the first that isn't already showing, so the shortcut and Enter go back and forth between two notes. */
  private startRow(): number {
    const now = this.deps.current();
    const i = this.rows.findIndex((r) => r.path !== now);
    return Math.max(0, i);
  }

  /** IDE mode: match the file name first, then the whole path ("/" in the query: the path only). */
  private updateFiles(q: string, files: { meta: NoteMeta; shown: string }[]): void {
    const fileRow = (f: { meta: NoteMeta; shown: string }, positions: number[] = [], inName = true): Row => {
      const cut = f.shown.lastIndexOf("/");
      const name = f.shown.slice(cut + 1);
      const at = inName ? 0 : cut + 1;
      return {
        kind: "note",
        path: f.meta.path,
        title: name,
        positions: positions.filter((p) => p >= at).map((p) => p - at),
        dir: cut > 0 ? f.shown.slice(0, cut) : "",
        dirPositions: inName ? [] : positions.filter((p) => p < cut),
        sub: relativeTime(f.meta.modifiedMs),
      };
    };
    if (!q) {
      // The ones shown lately, then the most recently changed.
      const newest = files.slice().sort((a, b) => b.meta.modifiedMs - a.meta.modifiedMs);
      this.rows = this.recentFirst(newest, (f) => f.meta.path).map((f) => fileRow(f));
    } else {
      this.rows = fuzzyRankPaths(q, files, (f) => f.shown, (f) => f.meta.modifiedMs, 50).map((r) => fileRow(r.item, r.match.positions, r.inName));
    }
    this.cursor = q ? 0 : this.startRow();
    this.render();
  }

  private render(): void {
    this.list.replaceChildren(
      ...this.rows.map((r, i) =>
        h(
          "button",
          {
            class: `switcher-row${i === this.cursor ? " cursor" : ""}${r.kind === "create" ? " create" : ""}`,
            role: "option",
            "aria-selected": String(i === this.cursor),
            onmousemove: () => this.setCursor(i),
            onclick: (e: MouseEvent) => this.choose(i, e.metaKey || e.ctrlKey, false),
          },
          h(
            "span",
            { class: "switcher-title" },
            r.kind === "create" ? `Create “${r.title}”` : highlight(r.title, r.positions),
            r.dir ? h("span", { class: "switcher-dir" }, highlight(r.dir, r.dirPositions)) : "",
          ),
          h("span", { class: "switcher-sub" }, r.sub),
        ),
      ),
    );
    if (!this.rows.length) this.list.append(h("p", { class: "list-empty" }, this.deps.files?.() ? "No matching files." : "No notes yet."));
  }

  private setCursor(i: number): void {
    if (i === this.cursor) return;
    this.cursor = i;
    [...this.list.children].forEach((el, j) => el.classList.toggle("cursor", j === i));
  }

  private onKey(e: KeyboardEvent): void {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!this.rows.length) return;
      this.setCursor((this.cursor + (e.key === "ArrowDown" ? 1 : -1) + this.rows.length) % this.rows.length);
      this.list.children[this.cursor]?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      this.choose(this.cursor, e.metaKey || e.ctrlKey, e.shiftKey);
    } else if (e.key === "Escape") {
      e.preventDefault();
      this.close(true);
    }
  }

  private choose(i: number, toSide: boolean, forceCreate: boolean): void {
    const q = this.input.value.trim();
    const row = this.rows[i];
    // IDE mode, nothing matched: Enter does nothing (a typed file name shouldn't become a note; Shift+Enter still makes one).
    if (!row && !forceCreate && this.deps.files?.()) return;
    this.close(false);
    if (forceCreate && q) return this.deps.create(q, toSide);
    if (!row) {
      if (q) this.deps.create(q, toSide);
      return;
    }
    if (row.kind === "create") this.deps.create(row.title, toSide);
    else if (row.path) this.deps.open(row.path, toSide);
  }
}

/** Text with the matched characters in bold. */
export function highlight(text: string, positions: number[] = []): Node {
  const frag = document.createDocumentFragment();
  const set = new Set(positions);
  let run = "";
  let runMarked = false;
  const flush = () => {
    if (!run) return;
    frag.append(runMarked ? h("b", {}, run) : run);
    run = "";
  };
  let offset = 0;
  for (const ch of text) {
    // Iterate by code point so emoji are never split across elements.
    const marked = set.has(offset);
    if (marked !== runMarked) {
      flush();
      runMarked = marked;
    }
    run += ch;
    offset += ch.length;
  }
  flush();
  return frag;
}
