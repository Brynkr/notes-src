// The command palette (Ctrl+Shift+P: every command in the key table, with its
// shortcut) and go to symbol (Ctrl+R / Ctrl+Shift+O: the file's functions,
// classes and headings, previewed as you move). One pick list serves both.
// Loaded the first time either opens.

import type { EditorView } from "@codemirror/view";
import { fuzzyRank } from "../../shared/fuzzy.ts";
import { pathOfView } from "../editor/cm.ts";
import { fileSymbols, KIND_MARK, revealSymbol, type CodeSymbol } from "../editor/symbols.ts";
import { allCommands, shortcutLabel, type KeyCommand } from "../keys/keys.ts";
import { h } from "./dom.ts";
import { highlight } from "./switcher.ts";

interface Entry {
  label: string;
  /** Dim text after the label (a command's group, a method's class). */
  detail?: string;
  /** Right-hand text (a shortcut). */
  hint?: string;
  /** A short kind mark before the label. */
  mark?: string;
  /** Indent level when listed unfiltered. */
  depth?: number;
}

interface PickOptions<T extends Entry> {
  kind: "commands" | "symbols";
  placeholder: string;
  entries: T[];
  /** Order for an empty query is the list's own; typed queries rank by fuzzy score, then this (higher first). */
  recency?: (e: T) => number;
  /** The entry the cursor starts on when nothing is typed (symbols: the one the editor's cursor is in). */
  start?: number;
  /** Shown when there's nothing to list. */
  empty: string;
  onPick: (e: T) => void;
  /** The cursor moved to another entry (symbols: preview it). */
  onMove?: (e: T) => void;
  onCancel: () => void;
  /** The list comes from a search of what is typed (every symbol in a project), not from filtering `entries`. */
  search?: (query: string) => Promise<T[]>;
}

/** Most rows drawn at once: a big file can have thousands of symbols; typing narrows them. */
const MAX_ROWS = 300;

class PickList {
  readonly el: HTMLElement;
  private readonly panel: HTMLElement;
  private readonly input: HTMLInputElement;
  private readonly list: HTMLElement;
  private opts: PickOptions<Entry> | null = null;
  private shown: { e: Entry; positions?: number[] }[] = [];
  private cursor = 0;
  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  private searchSeq = 0;

  constructor() {
    this.input = h("input", {
      class: "switcher-input",
      type: "text",
      spellcheck: "false",
      autocomplete: "off",
      oninput: () => this.update(),
      onkeydown: (e: KeyboardEvent) => this.onKey(e),
    });
    this.list = h("div", { class: "switcher-list", role: "listbox" });
    this.panel = h("div", { class: "switcher palette", role: "dialog" }, this.input, this.list);
    this.el = h("div", {
      class: "switcher-backdrop",
      hidden: true,
      onmousedown: (e: MouseEvent) => {
        if (e.target === this.el) this.close(true);
      },
    }, this.panel);
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  show<T extends Entry>(opts: PickOptions<T>): void {
    if (this.isOpen) this.close(true);
    this.opts = opts as unknown as PickOptions<Entry>;
    this.el.dataset.kind = opts.kind;
    this.panel.setAttribute("aria-label", opts.placeholder);
    this.input.placeholder = opts.placeholder;
    this.input.setAttribute("aria-label", opts.placeholder);
    this.input.value = "";
    this.el.hidden = false;
    if (opts.search) this.list.replaceChildren(); // the last list's rows, until the first answer
    this.update();
    this.input.focus();
  }

  close(cancelled: boolean): void {
    if (this.el.hidden) return;
    this.el.hidden = true;
    const o = this.opts;
    this.opts = null;
    if (cancelled) o?.onCancel();
  }

  private update(): void {
    const o = this.opts;
    if (!o) return;
    const q = this.input.value.trim();
    if (o.search) {
      // Asked a moment after typing stops; an answer to an older question is dropped.
      const seq = ++this.searchSeq;
      if (this.searchTimer) clearTimeout(this.searchTimer);
      this.searchTimer = setTimeout(() => {
        void o.search!(q).then((found) => {
          if (seq !== this.searchSeq || this.opts !== o) return;
          this.shown = found.slice(0, MAX_ROWS).map((e) => ({ e }));
          this.cursor = 0;
          this.render(false);
        }, () => undefined);
      }, q ? 150 : 0);
      return;
    }
    if (!q) this.shown = o.entries.slice(0, MAX_ROWS).map((e) => ({ e }));
    else {
      const ranked = fuzzyRank(q, o.entries, (e) => e.label, o.recency ?? (() => 0), MAX_ROWS);
      this.shown = ranked.map((r) => ({ e: r.item, positions: r.match.positions }));
    }
    this.cursor = !q && o.start !== undefined && o.start < this.shown.length ? Math.max(0, o.start) : 0;
    this.render(!q);
    if (q && this.shown[0]) o.onMove?.(this.shown[0].e); // typing previews the best match; opening moves nothing
    this.list.children[this.cursor]?.scrollIntoView({ block: "nearest" });
  }

  private render(tree: boolean): void {
    const rows = this.shown.map(({ e, positions }, i) =>
      h(
        "button",
        {
          type: "button",
          class: `switcher-row${i === this.cursor ? " cursor" : ""}`,
          role: "option",
          "aria-selected": String(i === this.cursor),
          style: tree && e.depth ? `padding-left: ${10 + e.depth * 16}px` : undefined,
          onmousemove: () => this.setCursor(i),
          onclick: () => this.choose(i),
        },
        e.mark ? h("span", { class: "palette-mark", "data-mark": e.mark }, e.mark) : "",
        h("span", { class: "switcher-title" }, highlight(e.label, positions), e.detail ? h("span", { class: "switcher-dir" }, e.detail) : ""),
        e.hint ? h("kbd", { class: "palette-key" }, e.hint) : "",
      ),
    );
    this.list.replaceChildren(...rows);
    if (!rows.length) this.list.append(h("p", { class: "list-empty" }, this.opts?.empty ?? ""));
    else if (this.opts && tree && this.opts.entries.length > MAX_ROWS) {
      this.list.append(h("p", { class: "list-empty" }, `${this.opts.entries.length - MAX_ROWS} more: type to narrow the list.`));
    }
  }

  private setCursor(i: number, move = false): void {
    if (i === this.cursor) return;
    this.cursor = i;
    [...this.list.children].forEach((el, j) => {
      el.classList.toggle("cursor", j === i);
      el.setAttribute("aria-selected", String(j === i));
    });
    if (move) {
      this.list.children[i]?.scrollIntoView({ block: "nearest" });
      const e = this.shown[i]?.e;
      if (e) this.opts?.onMove?.(e);
    }
  }

  private onKey(e: KeyboardEvent): void {
    const n = this.shown.length;
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "PageDown" || e.key === "PageUp") {
      e.preventDefault();
      if (!n) return;
      const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : e.key === "PageDown" ? 10 : -10;
      const next = Math.abs(step) === 1 ? (this.cursor + step + n) % n : Math.max(0, Math.min(n - 1, this.cursor + step));
      this.setCursor(next, true);
    } else if (e.key === "Enter") {
      e.preventDefault();
      this.choose(this.cursor);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      this.close(true);
    }
  }

  private choose(i: number): void {
    const o = this.opts;
    const row = this.shown[i];
    if (!o || !row) return;
    this.close(false);
    o.onPick(row.e);
  }
}

let pick: PickList | null = null;
function pickList(): PickList {
  if (!pick) {
    pick = new PickList();
    (document.querySelector(".app") ?? document.body).append(pick.el);
  }
  return pick;
}

export function paletteOpen(): boolean {
  return pick?.isOpen ?? false;
}

export function closePalette(): void {
  pick?.close(true);
}

// --- command palette -------------------------------------------------------------

const RECENT_KEY = "notes-app:palette:v1";
function loadRecent(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
function saveRecent(id: string): void {
  const list = [id, ...loadRecent().filter((x) => x !== id)].slice(0, 12);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list));
  } catch {
    // private window: no memory of recent commands
  }
}

interface CommandEntry extends Entry {
  command: KeyCommand;
  recent: number;
}

export interface PaletteContext {
  /** The editor that had the focus when the palette opened (editor commands run there). */
  view: EditorView | null;
  /** Put the focus back where it was (Esc). */
  restoreFocus: () => void;
}

/** Ctrl+Shift+P: every command, recently used first; editor commands only when an editor had the focus. */
export function showCommandPalette(ctx: PaletteContext, exclude: string[] = []): void {
  const recent = loadRecent();
  const rank = (id: string) => {
    const i = recent.indexOf(id);
    return i < 0 ? 0 : recent.length - i;
  };
  const entries: CommandEntry[] = allCommands()
    .filter((c) => !exclude.includes(c.id) && (c.scope === "app" || ctx.view))
    .map((c) => ({ command: c, label: c.label, detail: c.group, hint: shortcutLabel(c.id), recent: rank(c.id) }));
  // Recently used at the top; the rest in the key table's order.
  entries.sort((a, b) => b.recent - a.recent);
  pickList().show<CommandEntry>({
    kind: "commands",
    placeholder: "Run a command…",
    entries,
    recency: (e) => e.recent,
    empty: "No command matches.",
    onCancel: ctx.restoreFocus,
    onPick: (e) => {
      saveRecent(e.command.id);
      const view = ctx.view;
      if (e.command.scope === "editor") {
        if (!view || !view.dom.isConnected) return;
        view.focus();
        e.command.run(view);
      } else {
        ctx.restoreFocus();
        e.command.run();
      }
    },
  });
}

// --- go to symbol -----------------------------------------------------------------

interface SymbolEntry extends Entry {
  sym: CodeSymbol;
}

/** Ctrl+R / Ctrl+Shift+O: the file's symbols; moving through the list shows each one, Esc goes back. */
export function showSymbols(view: EditorView): void {
  const path = pathOfView(view);
  const symbols = fileSymbols(view.state, path);
  const before = { selection: view.state.selection, top: view.scrollDOM.scrollTop };
  const entries: SymbolEntry[] = symbols.map((s) => ({
    sym: s,
    label: s.name,
    detail: s.container,
    mark: KIND_MARK[s.kind],
    depth: s.depth,
  }));
  const cursorAt = view.state.selection.main.head;
  let start = 0;
  symbols.forEach((s, i) => {
    if (s.from <= cursorAt) start = i;
  });
  pickList().show<SymbolEntry>({
    start,
    kind: "symbols",
    placeholder: symbols.length ? "Go to symbol…" : "Go to symbol: none found in this file",
    entries,
    // Typed queries: equal scores favour the symbol nearest the cursor.
    recency: (e) => -Math.abs(e.sym.from - cursorAt),
    empty: path.endsWith(".md") ? "No headings in this note." : "No functions, classes or headings found.",
    onMove: (e) => revealSymbol(view, e.sym, false),
    onCancel: () => {
      if (!view.dom.isConnected) return;
      view.dispatch({ selection: before.selection });
      view.scrollDOM.scrollTop = before.top;
      view.focus();
    },
    onPick: (e) => {
      if (!view.dom.isConnected) return;
      revealSymbol(view, e.sym);
      view.focus();
    },
  });
}

// --- pick one thing (Obsidian extras: templates) -------------------------------------

/** A pick list filled by searching for what is typed (`search` gets the text; "" at first). Resolves to the one picked, or null. */
export function pickSearched<T>(placeholder: string, search: (query: string) => Promise<{ label: string; detail?: string; mark?: string; value: T }[]>, empty: string, restoreFocus: () => void): Promise<T | null> {
  return new Promise((resolve) => {
    pickList().show<Entry & { value: T }>({
      kind: "symbols",
      placeholder,
      entries: [],
      empty,
      search,
      onCancel: () => {
        restoreFocus();
        resolve(null);
      },
      onPick: (e) => resolve(e.value),
    });
  });
}

/** A plain pick list: `label` (and dim `detail`) per item; resolves to the one picked, or null. */
export function pickOne<T>(placeholder: string, items: { label: string; detail?: string; value: T }[], empty: string, restoreFocus: () => void): Promise<T | null> {
  return new Promise((resolve) => {
    pickList().show<Entry & { value: T }>({
      kind: "commands",
      placeholder,
      entries: items.map((i) => ({ label: i.label, detail: i.detail, value: i.value })),
      empty,
      onCancel: () => {
        restoreFocus();
        resolve(null);
      },
      onPick: (e) => resolve(e.value),
    });
  });
}
