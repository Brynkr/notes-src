// The Jama reader's tree view (its own chunk, fetched the first time the tree
// is shown): Jama's projects, and under each what is in it, a level at a time,
// beside the item being read. It follows the reader: whatever item is showing
// is found in the tree, its branch opened and its row marked, so the items
// around it are a click away.
//
// Kept light:
// - A level is asked for only when it is opened, through the reader's own
//   lists (drawn from memory at once, checked quietly when old), so the tree
//   and the item pages share what has been read and nothing is read twice.
// - Jama can't say whether an item has anything under it without being asked.
//   Sets and folders always open; an item gets an arrow once it is known to
//   have children (its own page has listed them), and Right on its row asks.
// - Each row is made once and kept, and one that hasn't changed isn't touched;
//   a change moves only what is out of place, and rows out of sight aren't
//   laid out (content-visibility).
//
// A level is kept as the pages Jama gave of it (50 rows each), each replaced
// by itself when it arrives again: the reader gives a page from memory first
// and Jama's own answer after, and an answer for the first page must not cost
// the pages after it.
//
// Like web/ui/jamareader.ts, this imports no values from modules only start-up
// uses.

import type { JamaListDto, JamaRowDto } from "../../shared/types.ts";
import { h, placeChildren } from "./dom.ts";

/** Pages of 50 looked through for the item being shown before giving up finding it under its parent. */
const REVEAL_PAGES = 6;
/** A level that doesn't hold what Jama says is in it is read again from Jama, but not more often than this. */
const FRESH_GAP_MS = 60_000;
/** What the arrow keys stop on: the rows, and the lines that do something ("Show more", "Try again"). */
const STOPS = ".jt-row, .jt-extra[data-act]";

type TreeKind = "projects" | "roots" | "children";

export interface JamaTreeDeps {
  /** The tree's element (role "tree"), inside the reader's panel. */
  el: HTMLElement;
  /**
   * Ask for a list the reader's way: `draw` gets what's in memory at once, and again if Jama has
   * something different; `fail` is told whether something was given first. `fresh`: Jama is asked
   * whatever is in memory. `done`: nothing more will come of this asking.
   */
  list(id: number, kind: TreeKind, startAt: number, fresh: boolean, draw: (l: JamaListDto) => void, fail: (err: Error, showing: boolean) => void, done: () => void): void;
  /** How many children an item is known to have (its own page has listed them), or null. */
  known(id: number): number | null;
  /** Show an item, or a project's top level, in the reader. */
  open(row: JamaRowDto): void;
  /** The same in Jama itself (Shift or a middle click). */
  outside(row: JamaRowDto): void;
  /** Lets the reader fetch an item ahead when the pointer rests on its row. */
  register(el: Element, row: JamaRowDto): void;
  /** For a screen reader: something couldn't be read. */
  say(text: string): void;
  /** Markup for the folder icon (a fixed string of the reader's). */
  folderIcon: string;
}

/** What the reader is showing, for the tree to find. */
export interface JamaTreeTarget {
  projectId: number | null;
  /** From the top of the project down to the item's parent. */
  path: readonly JamaRowDto[];
  /** Null: the project's own page. */
  item: JamaRowDto | null;
}

interface Node {
  key: string;
  row: JamaRowDto;
  parent: Node | null;
  level: number;
  open: boolean;
  /** What Jama has listed under it, by the row each page starts at. */
  pages: Map<number, { hash: string; rows: JamaRowDto[] }>;
  /** Its children, from those pages in order (null: not read yet). */
  children: Node[] | null;
  total: number;
  /** Askings that haven't been answered yet. */
  pending: number;
  /** Why it couldn't be read at all. */
  error: string | null;
  /** Why no more of it could be read (what was read stays). */
  moreError: string | null;
}

const CARET = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5L10.5 8 6 12.5"/></svg>';

const keyOf = (row: JamaRowDto): string => `${row.isProject ? "p" : "i"}:${row.jamaId}`;

export class JamaTree {
  private readonly deps: JamaTreeDeps;
  private readonly el: HTMLElement;
  /** Above the projects: not drawn itself. */
  private readonly root: Node = this.make("root", { jamaId: 0, documentKey: "", globalId: "", name: "", type: "" }, null);
  private readonly nodes = new Map<string, Node>([["root", this.root]]);
  private readonly rowEls = new Map<string, HTMLElement>();
  /** What each row was last drawn as: one that would be drawn the same again is left alone. */
  private readonly drawn = new Map<string, string>();
  /** The lines that aren't items, by what they are and whose. */
  private extras = new Map<string, HTMLElement>();
  /** Waiting for a node's askings to be answered. */
  private readonly waiting = new Map<string, (() => void)[]>();
  private selected: string | null = null;
  /** The row the arrow keys are on. */
  private current: string | null = null;
  /** The one row Tab reaches. */
  private tabEl: HTMLElement | null = null;
  /** A line was pressed from the keyboard: the keyboard goes on to the first row it brings (`from`: how many there were). */
  private focusNew: { key: string; from: number } | null = null;

  /** What the reader is showing, as last told. */
  private target: JamaTreeTarget | null = null;
  private revealing = 0;
  /** The way down to it, once found (or while being looked for): told the same again, nothing is done, so a branch closed by hand stays closed. */
  private revealed: string | null = null;
  /** The way down to what is being looked for; what has been tried for it, by level. */
  private way = "";
  private readonly tried = new Map<string, { pages: number; again: boolean }>();
  /** When each level was last read again from Jama for not holding what it should. */
  private readonly freshAt = new Map<string, number>();
  /** The level where the looking stopped (it couldn't be read, or didn't hold the next step): looked into again when more of it arrives. */
  private lost: string | null = null;

  /** Goes up when everything is forgotten: answers to what was asked before are dropped. */
  private age = 0;
  private disposed = false;

  constructor(deps: JamaTreeDeps) {
    this.deps = deps;
    this.el = deps.el;
    this.el.addEventListener("click", this.onClick);
    this.el.addEventListener("auxclick", this.onClick);
    this.el.addEventListener("dblclick", this.onDouble);
    this.el.addEventListener("keydown", this.onKey);
    this.ask(this.root, 0);
    this.render();
  }

  /** Forget everything and read the projects again (it's another Jama now). */
  reset(): void {
    this.revealing++;
    this.age++;
    for (const key of [...this.nodes.keys()]) if (key !== "root") this.nodes.delete(key);
    this.rowEls.clear();
    this.drawn.clear();
    this.tried.clear();
    this.freshAt.clear();
    for (const done of [...this.waiting.values()].flat()) done();
    this.waiting.clear();
    this.root.pages.clear();
    Object.assign(this.root, { children: null, total: 0, pending: 0, error: null, moreError: null });
    this.selected = this.current = this.tabEl = this.focusNew = this.target = this.revealed = this.lost = null;
    this.way = "";
    this.ask(this.root, 0);
    this.render();
  }

  dispose(): void {
    this.disposed = true;
    this.revealing++;
    this.el.removeEventListener("click", this.onClick);
    this.el.removeEventListener("auxclick", this.onClick);
    this.el.removeEventListener("dblclick", this.onDouble);
    this.el.removeEventListener("keydown", this.onKey);
    this.el.replaceChildren();
    this.tabEl = null;
    // (Whatever was looking for an item goes on, and stops.)
    for (const done of [...this.waiting.values()].flat()) done();
    this.waiting.clear();
  }

  /** The keyboard to the tree: the row Tab would reach (the tree itself while there are no rows yet; `render` moves it on). */
  focus(): void {
    (this.tabEl?.isConnected ? this.tabEl : this.el).focus({ preventScroll: true });
  }

  /** Mark an item's row, if the tree has it, without looking for it (it's being opened, and where it sits isn't known yet). */
  select(id: number | null): void {
    this.revealing++;
    this.target = this.revealed = this.lost = null;
    this.selected = id === null ? null : `i:${id}`;
    this.render();
  }

  /**
   * The reader has just read a list of its own (an item's children on its page, a project's top
   * level, the projects): the tree takes it too if it shows that level, so what has changed in Jama
   * shows in both, and an item found to have children gets its arrow.
   */
  listed(kind: TreeKind, id: number, startAt: number): void {
    const node = kind === "projects" ? this.root : this.nodes.get(`${kind === "roots" ? "p" : "i"}:${id}`);
    if (!node) return;
    if (startAt === 0 ? node.children !== null || node.open : node.pages.has(startAt)) this.ask(node, startAt);
    else if (startAt === 0) this.render();
  }

  /**
   * The reader is showing this item: mark its row, opening the way down to it (each level read as
   * needed) and bringing it into view. A project's page marks and opens the project. With neither
   * (the first page, a search), nothing is marked.
   */
  async reveal(target: JamaTreeTarget | null): Promise<void> {
    const selected = !target ? null : target.item ? keyOf(target.item) : target.projectId === null ? null : `p:${target.projectId}`;
    const chain = !target || target.projectId === null ? [] : [`p:${target.projectId}`, ...target.path.map(keyOf), ...(target.item ? [keyOf(target.item)] : [])];
    const way = chain.join(">");
    // The same again (the item was re-read, or its page redrawn): it has been found, or is being.
    if (way && way === this.revealed && selected === this.selected) return;
    const mine = ++this.revealing;
    const stale = (): boolean => mine !== this.revealing || this.disposed;
    if (way !== this.way) this.tried.clear();
    this.way = way;
    this.target = target;
    this.revealed = way || null;
    this.lost = null;
    this.selected = selected;
    this.render();
    // Everything above the item is opened; a project's own page opens the project (its top level is what the page lists).
    const opened = target?.item ? chain.length - 1 : chain.length;
    let level = this.root;
    for (let i = 0; i < chain.length; i++) {
      const found = await this.within(level, chain[i], stale);
      if (stale()) return;
      if (!found) {
        // Not where Jama said it would be (the level couldn't be read, or it's further down a long one than is
        // looked through): told the same again, or when more of this level arrives, it is looked for again.
        this.lost = level.key;
        this.revealed = null;
        return;
      }
      if (i >= opened) break;
      found.open = true;
      if (found.children === null && !found.pending) this.ask(found, 0);
      this.render();
      level = found;
    }
    this.render();
    const row = this.rowEls.get(selected ?? "");
    if (row?.isConnected) row.scrollIntoView({ block: "nearest" });
  }

  /** The child of `level` with this key, reading the level as needed. Null: it isn't there. */
  private async within(level: Node, key: string, stale: () => boolean): Promise<Node | null> {
    const has = (): Node | null => {
      const n = this.nodes.get(key);
      return n && n.parent === level ? n : null;
    };
    let tried = this.tried.get(level.key);
    if (!tried) this.tried.set(level.key, (tried = { pages: 0, again: false }));
    // Not read yet; or it couldn't be, which is tried once more for each thing looked for.
    if (level.children === null && !level.pending && (!level.error || !tried.again)) {
      if (level.error) tried.again = true;
      this.ask(level, 0);
    }
    await this.wait(level);
    // It may be on a later page of a long level: some of those are looked through.
    while (!stale() && !has() && level.children && !level.moreError && level.children.length < level.total && tried.pages < REVEAL_PAGES) {
      tried.pages++;
      this.ask(level, this.next(level));
      await this.wait(level);
    }
    // Not in a level that was read to its end: it may have been made or moved there since. Jama is asked (now and then).
    if (!stale() && !has() && level.children && level.children.length >= level.total && Date.now() - (this.freshAt.get(level.key) ?? 0) > FRESH_GAP_MS) {
      this.freshAt.set(level.key, Date.now());
      for (const at of [...level.pages.keys()]) this.ask(level, at, true);
      await this.wait(level);
    }
    return stale() ? null : has();
  }

  // --- reading levels ----------------------------------------------------------------------

  private make(key: string, row: JamaRowDto, parent: Node | null): Node {
    return { key, row, parent, level: parent ? parent.level + 1 : 0, open: !parent, pages: new Map(), children: null, total: 0, pending: 0, error: null, moreError: null };
  }

  private kindOf(node: Node): TreeKind {
    return node === this.root ? "projects" : node.row.isProject ? "roots" : "children";
  }

  /** Where the page after the ones it has would start. */
  private next(node: Node): number {
    let at = 0;
    for (const [from, page] of node.pages) at = Math.max(at, from + page.rows.length);
    return at;
  }

  /** Resolves once everything asked of the node has been answered, or has failed. */
  private wait(node: Node): Promise<void> {
    if (!node.pending) return Promise.resolve();
    return new Promise((done) => {
      const list = this.waiting.get(node.key) ?? [];
      list.push(done);
      this.waiting.set(node.key, list);
    });
  }

  private release(node: Node): void {
    for (const done of this.waiting.get(node.key) ?? []) done();
    this.waiting.delete(node.key);
  }

  /**
   * Ask for a page of a node's children (from row `startAt`). Each asking is counted by itself: a
   * late second answer to an earlier one (Jama's, after the reader's memory) changes its page and
   * nothing else. `fresh`: answered only by Jama, not by what the reader remembers.
   */
  private ask(node: Node, startAt: number, fresh = false): void {
    const age = this.age;
    const mine = (): boolean => !this.disposed && age === this.age && this.nodes.get(node.key) === node;
    let open = true;
    const answered = (): void => {
      if (!open) return;
      open = false;
      if (mine() && node.pending > 0 && !--node.pending) this.release(node);
    };
    node.pending++;
    if (startAt === 0) node.error = null;
    node.moreError = null;
    this.deps.list(
      node.row.jamaId,
      this.kindOf(node),
      startAt,
      fresh,
      (l) => {
        if (!mine()) return;
        const further = node.children !== null && node.pages.size > 1;
        const changed = this.page(node, startAt, l);
        // The first page of a level read further on has changed: the pages after it may not start where
        // they did (what the reader remembers of them is as old). Jama is asked for those again.
        if (changed && further && startAt === 0 && !fresh) for (const at of [...node.pages.keys()]) if (at > 0) this.ask(node, at, true);
        if (!fresh) answered();
        if (changed || !node.pending) this.render();
        this.arrived(node);
      },
      (err, showing) => {
        if (!mine()) return;
        // Something of it is showing (the reader's memory, or what the tree had): that stays, unremarked.
        if (!showing) {
          const why = err.message || "Jama couldn't be read.";
          if (node.children === null) node.error = why;
          else if (startAt > 0) node.moreError = why;
          if (node.children === null || startAt > 0) this.deps.say(why);
        }
        answered();
        this.render();
        if (this.focusNew?.key === node.key) {
          // Pressed from the keyboard, and it failed: back on the line that tries again.
          this.focusNew = null;
          const line = this.extras.get(`${node.children === null ? "s" : "m"}:${node.key}`);
          if (line?.dataset.act && this.el.contains(document.activeElement)) this.go(line);
        }
      },
      () => {
        const was = open;
        answered();
        if (was && mine()) this.render();
      },
    );
  }

  /** A page has arrived: the node's children are its pages in order. False if it's the page it already had. */
  private page(node: Node, startAt: number, l: JamaListDto): boolean {
    if (node.children !== null && node.pages.get(startAt)?.hash === l.hash) return false;
    node.pages.set(startAt, { hash: l.hash, rows: l.items });
    const old = node.children ?? [];
    const have = new Set<string>();
    const children: Node[] = [];
    const starts = [...node.pages.keys()].sort((a, b) => a - b);
    let lastAdded = 0;
    for (const at of starts) {
      lastAdded = 0;
      for (const row of node.pages.get(at)!.rows) {
        const key = keyOf(row);
        if (have.has(key)) continue; // (a row that slid from one page to the next between two readings)
        have.add(key);
        let child = this.nodes.get(key);
        if (child && child.parent === node) child.row = row;
        else {
          // One row per item. Listed somewhere else before (it has been moved in Jama): it goes from there.
          if (child) this.forget(child, true);
          child = this.make(key, row, node);
          this.nodes.set(key, child);
        }
        children.push(child);
        lastAdded++;
      }
    }
    node.children = children;
    // In none of its pages any more (deleted or moved in Jama): gone from the tree, with what was under it.
    for (const c of old) if (!have.has(c.key)) this.forget(c, false);
    // A page after the first that brought nothing new: Jama's count was off, or some can't be read by this
    // client. That is all of them.
    node.total = starts.length > 1 && !lastAdded ? children.length : Math.max(l.total, children.length);
    return true;
  }

  /** More of a node has arrived: the keyboard goes on to it if it was asked for from the keyboard, and what was being looked for there is looked for again. */
  private arrived(node: Node): void {
    if (this.focusNew?.key === node.key && !node.pending) {
      const first = node.children?.[this.focusNew.from];
      this.focusNew = null;
      const row = first && this.rowEls.get(first.key);
      if (row?.isConnected && this.el.contains(document.activeElement)) this.go(row);
    }
    if (this.lost === node.key && this.target) {
      this.lost = null;
      void this.reveal(this.target);
    }
  }

  /** Take a node, and everything under it, out of the tree. `unlist`: out of its parent's children too. */
  private forget(node: Node, unlist: boolean): void {
    if (unlist && node.parent?.children) {
      node.parent.children = node.parent.children.filter((c) => c !== node);
      node.parent.total = Math.max(node.parent.children.length, node.parent.total - 1);
    }
    const drop = (n: Node): void => {
      for (const c of n.children ?? []) drop(c);
      if (this.nodes.get(n.key) === n) {
        this.nodes.delete(n.key);
        if (this.tabEl && this.tabEl === this.rowEls.get(n.key)) this.tabEl = null;
        this.rowEls.delete(n.key);
        this.drawn.delete(n.key);
      }
      // Anything waiting for it (finding the item being read) goes on, and finds it isn't there.
      n.pending = 0;
      this.release(n);
    };
    drop(node);
  }

  /** Can it be opened? A project, a set or a folder always; an item once it's known to have children. */
  private opens(node: Node): boolean {
    if (node.row.isProject || node.row.container) return true;
    if (node.children?.length) return true;
    return (this.deps.known(node.row.jamaId) ?? 0) > 0;
  }

  private toggle(node: Node, open = !node.open): void {
    node.open = open;
    if (open && !node.pending) {
      if (node.children === null) this.ask(node, 0);
      // Opened again: the reader looks again (in its memory, if it read them lately), so what has changed in Jama shows.
      else for (const at of [...node.pages.keys()]) this.ask(node, at);
    }
    this.render();
  }

  // --- drawing -------------------------------------------------------------------------------

  private rowFor(node: Node): HTMLElement {
    let el = this.rowEls.get(node.key);
    if (!el) {
      el = h(
        "div",
        { class: "jt-row", role: "treeitem", tabindex: "-1", "data-key": node.key },
        // The name has the row to itself when there isn't room for the key as well (jamareader.css).
        h("span", { class: "jt-label" }, h("span", { class: "jt-caret", html: CARET }), h("span", { class: "jt-icon", html: this.deps.folderIcon }), h("span", { class: "jt-name" })),
        h("span", { class: "jt-key" }),
      );
      this.rowEls.set(node.key, el);
    }
    const r = node.row;
    const opens = this.opens(node);
    const marked = node.key === this.selected;
    // Drawn a great many times (every arrival, every move of the mark), nearly always the same as before.
    const as = [node.level, opens ? node.open : "", marked, r.container === true, r.name, r.documentKey, r.type, r.project ?? ""].join("\n");
    if (this.drawn.get(node.key) === as) return el;
    this.drawn.set(node.key, as);
    el.style.setProperty("--jt-level", String(node.level - 1));
    el.setAttribute("aria-level", String(node.level));
    if (opens) el.setAttribute("aria-expanded", String(node.open));
    else el.removeAttribute("aria-expanded");
    el.setAttribute("aria-selected", String(marked));
    el.classList.toggle("jt-selected", marked);
    el.classList.toggle("jt-opens", opens);
    el.classList.toggle("jt-folder", r.container === true || r.isProject === true);
    el.title = [r.type, r.documentKey, r.project].filter(Boolean).join(" · ");
    el.firstElementChild!.lastElementChild!.textContent = r.name;
    el.lastElementChild!.textContent = r.isProject ? (r.project ?? "") : r.documentKey;
    // Fetched ahead when the pointer rests on it, like any row of the reader's (not a project: there's nothing to fetch).
    if (!r.isProject) this.deps.register(el, r);
    return el;
  }

  /**
   * A line that isn't an item: "…", that a level is empty, why it couldn't be read, "Show more".
   * It is kept from one drawing to the next and changed in place, so the keyboard stays on it. One
   * that does something (`act`) is a row to the arrow keys; `does` is what pressing it does, in words.
   */
  private line(into: Map<string, HTMLElement>, key: string, node: Node, says: string, does = "", act: "again" | "more" | "" = "", bad = false): HTMLElement {
    let el = this.extras.get(key);
    if (!el) el = h("div", { class: "jt-extra jt-note", "data-key": key, "data-node": node.key }, h("span", { class: "jt-says" }), h("span", { class: "jt-does" }));
    into.set(key, el);
    const as = [node.level, says, does, act, bad].join("\n");
    if (el.dataset.as === as) return el;
    el.dataset.as = as;
    el.style.setProperty("--jt-level", String(node.level)); // (what's in a node sits one further in than its row)
    el.classList.toggle("jt-bad", bad);
    el.firstElementChild!.textContent = says;
    el.lastElementChild!.textContent = does;
    if (act) {
      el.dataset.act = act;
      el.setAttribute("role", "treeitem");
      el.setAttribute("aria-level", String(node.level + 1));
      el.tabIndex = el === this.tabEl ? 0 : -1;
    } else {
      // Only words now ("Try again" became "…"): the keyboard, if it was here, goes to the row it belongs to.
      const here = document.activeElement === el;
      delete el.dataset.act;
      el.setAttribute("role", "presentation");
      el.removeAttribute("aria-level");
      el.removeAttribute("tabindex");
      if (el === this.tabEl) this.tabEl = null;
      if (here) (this.rowEls.get(node.key) ?? this.el).focus({ preventScroll: true });
    }
    return el;
  }

  private render(): void {
    if (this.disposed) return;
    const out: HTMLElement[] = [];
    const extras = new Map<string, HTMLElement>();
    const walk = (node: Node): void => {
      if (node.children === null) {
        if (node.error) out.push(this.line(extras, `s:${node.key}`, node, `${node.error} `, "Try again", "again", true));
        else if (node.pending) out.push(this.line(extras, `s:${node.key}`, node, "…"));
        return;
      }
      if (!node.children.length) {
        out.push(this.line(extras, `s:${node.key}`, node, node === this.root ? "No projects that this API client can read." : "Nothing in it."));
        return;
      }
      for (const child of node.children) {
        out.push(this.rowFor(child));
        // (Open with nothing known under it: asked for by hand, Right on an item, and "…" until it is known.)
        if (child.open && (child.children === null || this.opens(child))) walk(child);
      }
      if (node.moreError) out.push(this.line(extras, `m:${node.key}`, node, `Couldn't read more: ${node.moreError.replace(/\.$/, "")}. `, "Try again", "more", true));
      else if (node.children.length < node.total) out.push(this.line(extras, `m:${node.key}`, node, node.pending ? "Reading…" : "", node.pending ? "" : `Show more (${node.children.length} of ${node.total})`, "more"));
    };
    walk(this.root);
    const inside = this.el.contains(document.activeElement);
    this.extras = extras;
    placeChildren(this.el, out);
    // One stop takes Tab: where the arrow keys were last, else the marked row, else the first.
    const at = (key: string | null): HTMLElement | undefined => {
      const el = key ? (this.rowEls.get(key) ?? extras.get(key)) : undefined;
      return el?.isConnected && el.matches(STOPS) ? el : undefined;
    };
    const tab = at(this.current) ?? at(this.selected) ?? this.el.querySelector<HTMLElement>(STOPS) ?? undefined;
    this.setTab(tab ?? null);
    // The keyboard was in the tree and what it was on has gone (or it was sent here before there were rows): on to that stop.
    if (inside && (document.activeElement === this.el || !this.el.contains(document.activeElement))) (tab ?? this.el).focus({ preventScroll: true });
  }

  private setTab(el: HTMLElement | null): void {
    if (el === this.tabEl) return;
    if (this.tabEl) this.tabEl.tabIndex = -1;
    if (el) el.tabIndex = 0;
    this.tabEl = el;
  }

  /** The keyboard to a row (or a line that does something). */
  private go(el: HTMLElement | null | undefined): void {
    if (!el) return;
    this.current = el.dataset.key ?? null;
    this.setTab(el);
    el.focus();
  }

  // --- mouse and keys -------------------------------------------------------------------------

  private nodeAt(target: EventTarget | null): Node | null {
    const el = target instanceof Element ? target.closest<HTMLElement>(".jt-row") : null;
    return (el && this.nodes.get(el.dataset.key ?? "")) || null;
  }

  /** "Show more" or "Try again" was pressed. */
  private act(line: HTMLElement): void {
    const node = this.nodes.get(line.dataset.node ?? "");
    if (!node || node.pending) return;
    // From the keyboard: it goes on to the first row this brings.
    if (document.activeElement === line) this.focusNew = { key: node.key, from: node.children?.length ?? 0 };
    this.ask(node, line.dataset.act === "more" ? this.next(node) : 0);
    this.render();
  }

  private readonly onClick = (e: MouseEvent): void => {
    if (e.button !== 0 && e.button !== 1) return;
    const t = e.target instanceof Element ? e.target : null;
    const line = t?.closest<HTMLElement>(".jt-extra[data-act]");
    if (line) {
      if (e.button === 0) this.act(line);
      return;
    }
    const node = this.nodeAt(t);
    if (!node) return;
    this.current = node.key;
    this.setTab(this.rowEls.get(node.key) ?? null);
    if (t?.closest(".jt-caret") && this.opens(node)) return void this.toggle(node);
    e.preventDefault();
    // With Shift, or a middle click: in Jama itself, as everywhere in the reader.
    if (e.button === 1 || e.shiftKey) return void (node.row.isProject || this.deps.outside(node.row));
    if (node.row.isProject && !node.open) this.toggle(node, true);
    this.deps.open(node.row);
  };

  private readonly onDouble = (e: MouseEvent): void => {
    const node = this.nodeAt(e.target);
    if (node && !node.row.isProject && !(e.target instanceof Element && e.target.closest(".jt-caret"))) this.toggle(node);
  };

  /** The next stop for the arrow keys from `el`, down or up. */
  private beside(el: Element, by: 1 | -1): HTMLElement | null {
    for (let e = by > 0 ? el.nextElementSibling : el.previousElementSibling; e; e = by > 0 ? e.nextElementSibling : e.previousElementSibling) if (e.matches(STOPS)) return e as HTMLElement;
    return null;
  }

  private readonly onKey = (e: KeyboardEvent): void => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const el = document.activeElement instanceof HTMLElement ? document.activeElement.closest<HTMLElement>(STOPS) : null;
    if (!el || !this.el.contains(el)) return;
    const line = el.classList.contains("jt-extra");
    const node = this.nodes.get((line ? el.dataset.node : el.dataset.key) ?? "");
    if (!node) return;
    switch (e.key) {
      case "ArrowDown":
        this.go(this.beside(el, 1));
        break;
      case "ArrowUp":
        this.go(this.beside(el, -1));
        break;
      case "Home":
        this.go(this.el.querySelector<HTMLElement>(STOPS));
        break;
      case "End": {
        const last = this.el.lastElementChild;
        this.go(last && (last.matches(STOPS) ? (last as HTMLElement) : this.beside(last, -1)));
        break;
      }
      case "ArrowRight":
        if (line) break;
        // Opens it; open already, on to what's in it. On an item not known to hold anything, asks.
        if (!node.open || node.children === null) this.toggle(node, true);
        else if (node.children.length) this.go(this.rowEls.get(node.children[0].key));
        break;
      case "ArrowLeft":
        // Closes it; closed, or a line of a level, up to what it's in.
        if (line) this.go(this.rowEls.get(node.key));
        else if (node.open && this.opens(node)) this.toggle(node, false);
        else if (node.parent && node.parent !== this.root) this.go(this.rowEls.get(node.parent.key));
        break;
      case "Enter":
      case " ":
        if (line) this.act(el);
        else {
          if (node.row.isProject && !node.open) this.toggle(node, true);
          this.deps.open(node.row);
        }
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  };
}
