// IDE mode's Outline tab: the active file's functions, classes, methods and
// headings as a tree (web/editor/symbols.ts). A click jumps there. It follows
// the active editor and its edits, and marks the symbol the cursor is in.

import type { EditorView } from "@codemirror/view";
import { onEditorDocChange, pathOfView } from "../editor/cm.ts";
import { fileSymbols, KIND_MARK, revealSymbol, symbolAtPos, type CodeSymbol } from "../editor/symbols.ts";
import { baseName } from "../../shared/files.ts";
import { h } from "./dom.ts";

export interface OutlineDeps {
  /** The active pane's editor, if it shows a file. */
  activeView: () => EditorView | null;
  /** The active pane's file (the editor may still be loading it). */
  activePath: () => string | null;
  /** A right-click on a row: true when a menu was shown for that symbol (running a test). */
  symbolMenu?: (path: string, symbol: CodeSymbol, x: number, y: number) => boolean;
}

const MAX_ROWS = 2000;

export class OutlinePanel {
  readonly el: HTMLElement;
  private readonly head: HTMLElement;
  private readonly list: HTMLElement;
  private readonly deps: OutlineDeps;
  private visible = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private tries = 0;
  private view: EditorView | null = null;
  private symbols: CodeSymbol[] = [];
  private current = -1;

  constructor(deps: OutlineDeps) {
    this.deps = deps;
    this.head = h("div", { class: "outline-head" });
    this.list = h("div", { class: "outline-list", role: "tree", "aria-label": "Outline" });
    this.el = h("div", { class: "outline", hidden: true }, this.head, this.list);
    this.list.addEventListener("contextmenu", (e) => {
      const row = (e.target as Element).closest<HTMLElement>(".outline-row");
      const sym = row ? this.symbols[Number(row.dataset.i)] : undefined;
      if (!row || !sym || !this.view || !this.deps.symbolMenu) return;
      const r = row.getBoundingClientRect();
      const byKey = e.clientX === 0 && e.clientY === 0; // the menu key: open it at the row
      if (this.deps.symbolMenu(pathOfView(this.view), sym, byKey ? r.left + 24 : e.clientX, byKey ? r.bottom : e.clientY)) e.preventDefault();
    });
    onEditorDocChange((v) => {
      if (this.visible && v === this.view) this.refreshSoon(300);
    });
    // The cursor moving marks the symbol it's in (cheap: no re-parse).
    document.addEventListener("selectionchange", () => {
      if (this.visible && this.view?.hasFocus) this.markCurrent();
    });
  }

  setVisible(on: boolean): void {
    this.visible = on;
    this.el.hidden = !on;
    if (on) this.refresh();
    else if (this.timer) clearTimeout(this.timer);
  }

  /** Another file or pane became active. */
  activeChanged(): void {
    if (!this.visible) return;
    this.tries = 0;
    this.refreshSoon(0);
  }

  private refreshSoon(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.refresh();
    }, ms);
  }

  refresh(): void {
    const view = this.deps.activeView();
    const path = this.deps.activePath();
    if (view && path && pathOfView(view) !== path && this.tries++ < 20) {
      this.refreshSoon(100); // the pane is still opening the file
      return;
    }
    this.view = view && view.dom.isConnected ? view : null;
    if (!this.view) {
      this.symbols = [];
      this.head.textContent = "";
      this.list.replaceChildren(h("p", { class: "changes-empty" }, "Open a file to see its outline."));
      return;
    }
    const p = pathOfView(this.view);
    this.symbols = fileSymbols(this.view.state, p);
    this.head.textContent = baseName(p);
    // Most edits change no symbol (typing inside a function): the rows are then as they should be already.
    const drawn = `${p}\n${this.symbols.map((s) => `${s.kind} ${s.depth} ${s.name}`).join("\n")}`;
    if (drawn === this.drawn && this.list.firstElementChild?.classList.contains("outline-row")) return this.markCurrent();
    this.drawn = drawn;
    this.render();
  }
  /** What the rows show now (file, then each symbol's kind, depth and name). */
  private drawn = "";

  private render(): void {
    if (!this.symbols.length) {
      this.list.replaceChildren(h("p", { class: "changes-empty" }, /\.(md|markdown)$/i.test(this.head.textContent ?? "") ? "No headings in this note." : "No functions, classes or headings found in this file."));
      this.current = -1;
      return;
    }
    const rows: HTMLElement[] = this.symbols.slice(0, MAX_ROWS).map((s, i) =>
      h(
        "button",
        {
          type: "button",
          class: "outline-row",
          role: "treeitem",
          "data-i": String(i),
          "data-kind": s.kind,
          style: s.depth ? `padding-left: ${8 + s.depth * 14}px` : undefined,
          title: s.container ? `${s.container} › ${s.name}` : s.name,
          onclick: () => this.jump(i),
        },
        h("span", { class: "palette-mark" }, KIND_MARK[s.kind]),
        h("span", { class: "outline-name" }, s.name),
      ),
    );
    if (this.symbols.length > MAX_ROWS) rows.push(h("p", { class: "changes-empty" }, `${this.symbols.length - MAX_ROWS} more: use Go to symbol (Ctrl+R) to find them.`));
    this.list.replaceChildren(...rows);
    this.current = -1;
    this.markCurrent();
  }

  private markCurrent(): void {
    const view = this.view;
    if (!view || !this.symbols.length) return;
    const i = symbolAtPos(this.symbols, view.state.selection.main.head);
    if (i === this.current) return;
    this.list.querySelector(".outline-row.current")?.classList.remove("current");
    this.current = i;
    const row = i >= 0 ? this.list.querySelector<HTMLElement>(`.outline-row[data-i="${i}"]`) : null;
    if (row) {
      row.classList.add("current");
      row.scrollIntoView({ block: "nearest" });
    }
  }

  private jump(i: number): void {
    const view = this.view;
    const sym = this.symbols[i];
    if (!view || !sym || !view.dom.isConnected) return;
    revealSymbol(view, sym);
    view.focus();
    this.markCurrent();
  }
}
