// A file outside the open folders, shown read-only: where "go to definition"
// lands in a system header or an installed package. Notes never edits those
// (and the server only hands over files a language server pointed at).

import { syntaxHighlighting } from "@codemirror/language";
import { EditorState, StateEffect } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { codeHighlight } from "../editor/highlight.ts";
import { loadLanguageForPath } from "../editor/lazylang.ts";
import { h, icons } from "../ui/dom.ts";
import { posToOffset } from "./lsp/convert.ts";
import type { Range } from "./lsp/protocol.ts";

const theme = EditorView.theme({
  "&": { height: "100%", backgroundColor: "transparent", color: "var(--ink)" },
  ".cm-scroller": { fontFamily: "var(--mono)", fontSize: "0.88em", lineHeight: "1.55", overflow: "auto" },
  ".cm-gutters": { backgroundColor: "transparent", border: "none", color: "var(--faint)", fontSize: "0.72em" },
  ".cm-content": { padding: "8px 12px 8px 4px" },
  "&.cm-focused": { outline: "none" },
  ".cm-selectionBackground, ::selection": { backgroundColor: "var(--selection) !important" },
});

export class PeekDialog {
  readonly el: HTMLElement;
  private readonly titleEl: HTMLElement;
  private readonly body: HTMLElement;
  private view: EditorView | null = null;
  private restore: (() => void) | null = null;
  private seq = 0;

  constructor() {
    this.titleEl = h("h2", { class: "peek-title" });
    this.body = h("div", { class: "peek-body" });
    const panel = h(
      "div",
      {
        class: "dialog dialog-wide peek",
        role: "dialog",
        "aria-label": "Read-only file",
        onkeydown: (e: KeyboardEvent) => {
          if (e.key !== "Escape") return;
          e.preventDefault();
          e.stopPropagation();
          this.close();
        },
      },
      h("header", { class: "dialog-head" }, h("div", { class: "peek-titles" }, this.titleEl, h("span", { class: "muted" }, "Read-only: outside the open folders")), h("button", { type: "button", class: "icon-btn", "aria-label": "Close", html: icons.close, onclick: () => this.close() })),
      this.body,
    );
    this.el = h("div", { class: "dialog-backdrop", hidden: true, onmousedown: (e: MouseEvent) => e.target === this.el && this.close() }, panel);
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  /** Show `read()`'s file with `range` selected; `restore` gets the focus back afterwards. */
  async show(read: () => Promise<{ path: string; text: string }>, range: Range, restore: () => void): Promise<void> {
    const seq = ++this.seq;
    this.restore = restore;
    this.el.hidden = false;
    this.titleEl.textContent = "Loading…";
    this.view?.destroy();
    this.view = null;
    this.body.replaceChildren();
    let file: { path: string; text: string };
    try {
      file = await read();
    } catch (err) {
      if (seq !== this.seq) return;
      this.titleEl.textContent = "Couldn't open that file";
      this.body.replaceChildren(h("p", { class: "muted peek-error" }, (err as Error).message));
      return;
    }
    if (seq !== this.seq || this.el.hidden) return;
    this.titleEl.textContent = file.path;
    this.titleEl.title = file.path;
    const state = EditorState.create({
      doc: file.text,
      extensions: [EditorState.readOnly.of(true), EditorView.editable.of(false), lineNumbers(), syntaxHighlighting(codeHighlight), theme],
    });
    const view = (this.view = new EditorView({ parent: this.body, state }));
    const from = posToOffset(state.doc, range.start);
    const to = Math.max(from, posToOffset(state.doc, range.end));
    view.dispatch({ selection: { anchor: from, head: to }, effects: EditorView.scrollIntoView(from, { y: "center" }) });
    view.dom.tabIndex = -1;
    view.dom.focus();
    // Colours arrive with the parser; a standard header with no extension (<vector>) stays plain.
    void loadLanguageForPath(/\.[A-Za-z0-9]+$/.test(file.path) ? file.path : `${file.path}.hpp`).then(
      (lang) => {
        if (this.view === view) view.dispatch({ effects: StateEffect.appendConfig.of(lang) });
      },
      () => undefined,
    );
  }

  close(): void {
    if (this.el.hidden) return;
    this.seq++;
    this.el.hidden = true;
    this.view?.destroy();
    this.view = null;
    this.restore?.();
    this.restore = null;
  }
}
