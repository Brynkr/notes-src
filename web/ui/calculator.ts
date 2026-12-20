// The calculator: a small box under the pane's calculator button. Type a sum;
// the answer shows as you type in decimal, hex, binary and octal. Enter puts
// the decimal answer into the note at the cursor; click a row to put that one
// in (or its copy button to copy it). Its own chunk, loaded on the first click.

import type { EditorView } from "@codemirror/view";
import { CalcError, evaluate, formats, plain, shorten, type CalcValue } from "../../shared/calc.ts";
import { h, icons, toast } from "./dom.ts";

const HISTORY_KEY = "notes-app:calc-history:v1";

let box: Calculator | null = null;

export function toggleCalculator(view: EditorView, anchor: HTMLElement): void {
  box ??= new Calculator();
  if (box.isOpenFor(anchor)) box.close();
  else box.open(view, anchor);
}

class Calculator {
  private readonly el: HTMLElement;
  private readonly input: HTMLInputElement;
  private readonly rows: HTMLElement;
  private readonly error: HTMLElement;
  private readonly historyEl: HTMLElement;
  private view: EditorView | null = null;
  private anchor: HTMLElement | null = null;
  private value: CalcValue | null = null;
  private ans: CalcValue = 0n;
  private history: { sum: string; answer: string }[] = [];

  constructor() {
    this.input = h("input", {
      class: "calc-input",
      type: "text",
      spellcheck: "false",
      autocomplete: "off",
      placeholder: "e.g. 0xFF + 0b1010 * 3",
      "aria-label": "Sum",
      oninput: () => this.update(),
    }) as HTMLInputElement;
    this.rows = h("div", { class: "calc-rows", role: "list" });
    this.error = h("div", { class: "calc-error", "aria-live": "polite" });
    this.historyEl = h("div", { class: "calc-history" });
    this.el = h(
      "div",
      { class: "calc-pop", role: "dialog", "aria-label": "Calculator", hidden: true },
      this.input,
      this.rows,
      this.error,
      this.historyEl,
      h("div", { class: "calc-help" }, "Enter: put the answer in the note · click a row for that base · ", h("kbd", {}, "^"), " power, ", h("kbd", {}, "& | xor ~ << >>"), " bits, ", h("kbd", {}, "ans"), " last answer"),
    );
    this.el.addEventListener("keydown", (e) => this.key(e));
    try {
      this.history = (JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "[]") as { sum: string; answer: string }[]).filter((x) => x && typeof x.sum === "string").slice(0, 8);
    } catch {
      this.history = [];
    }
    document.body.append(this.el);
    document.addEventListener("mousedown", (e) => {
      if (this.el.hidden) return;
      const t = e.target as Node;
      if (!this.el.contains(t) && !this.anchor?.contains(t)) this.close(false);
    }, true);
  }

  isOpenFor(anchor: HTMLElement): boolean {
    return !this.el.hidden && this.anchor === anchor;
  }

  open(view: EditorView, anchor: HTMLElement): void {
    this.view = view;
    this.anchor = anchor;
    // A selected number or sum in the note starts the box off.
    const sel = view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to).trim();
    if (sel && sel.length < 200 && !sel.includes("\n")) this.input.value = sel;
    this.el.hidden = false;
    this.place();
    this.update();
    this.renderHistory();
    this.input.focus();
    this.input.select();
  }

  close(refocus = true): void {
    if (this.el.hidden) return;
    this.el.hidden = true;
    if (refocus) this.view?.focus();
  }

  private place(): void {
    const r = this.anchor!.getBoundingClientRect();
    const w = 320;
    this.el.style.left = `${Math.max(8, Math.min(r.right - w, innerWidth - w - 8))}px`;
    this.el.style.top = `${r.bottom + 6}px`;
  }

  private update(): void {
    const src = this.input.value.trim();
    this.error.textContent = "";
    if (!src) {
      this.value = null;
      this.rows.replaceChildren();
      return;
    }
    try {
      this.value = evaluate(src, this.ans);
    } catch (err) {
      this.value = null;
      // Half-typed sums ("3 +") aren't errors worth shouting about: the old answer just dims.
      this.rows.classList.add("stale");
      this.error.textContent = err instanceof CalcError ? err.message : "Can't work that out";
      return;
    }
    this.rows.classList.remove("stale");
    const f = formats(this.value);
    const row = (label: string, text: string | null): HTMLElement | null =>
      text === null
        ? null
        : h(
            "div",
            { class: "calc-row", role: "listitem" },
            h("button", { type: "button", class: "calc-val", title: `Put ${shorten(plain(text), 80)} in the note`, onclick: () => this.insert(plain(text)) }, h("span", { class: "calc-base" }, label), h("span", { class: "calc-num" }, shorten(text))),
            h("button", { type: "button", class: "icon-btn calc-copy", title: "Copy", "aria-label": `Copy ${label}`, html: icons.copy, onclick: () => void this.copy(plain(text)) }),
          );
    this.rows.replaceChildren(...[row("DEC", f.dec), row("HEX", f.hex), row("BIN", f.bin), row("OCT", f.oct)].filter((x): x is HTMLElement => x !== null));
  }

  private remember(): void {
    if (this.value === null) return;
    this.ans = this.value;
    const sum = this.input.value.trim();
    this.history = [{ sum, answer: shorten(formats(this.value).dec, 120) }, ...this.history.filter((x) => x.sum !== sum)].slice(0, 8);
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(this.history));
    } catch {
      /* ignore */
    }
  }

  private renderHistory(): void {
    this.historyEl.replaceChildren(
      ...this.history.slice(0, 5).map((x) =>
        h(
          "button",
          {
            type: "button",
            class: "calc-past",
            title: "Use this sum again",
            onclick: () => {
              this.input.value = x.sum;
              this.update();
              this.input.focus();
            },
          },
          h("span", {}, x.sum),
          h("span", { class: "calc-past-ans" }, `= ${x.answer}`),
        ),
      ),
    );
  }

  private insert(text: string): void {
    const view = this.view;
    if (!view) return;
    this.remember();
    const { from, to } = view.state.selection.main;
    view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length }, scrollIntoView: true, userEvent: "input.calc" });
    this.close();
  }

  private async copy(text: string): Promise<void> {
    this.remember();
    this.renderHistory();
    try {
      await navigator.clipboard.writeText(text);
      toast(`Copied ${text}`, "info", [], 1500);
    } catch {
      toast("Couldn't copy.", "error");
    }
  }

  private key(e: KeyboardEvent): void {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      this.close();
    } else if (e.key === "Enter" && e.target === this.input) {
      e.preventDefault();
      e.stopPropagation();
      if (this.value === null) return;
      const f = formats(this.value);
      // Shift+Enter keeps the box open: the answer becomes "ans" for the next sum.
      if (e.shiftKey) {
        this.remember();
        this.renderHistory();
        this.input.value = plain(f.dec);
        this.update();
        this.input.select();
      } else this.insert(plain(f.dec));
    } else if (e.altKey && /^[hbo]$/i.test(e.key) && this.value !== null) {
      // Alt+H / Alt+B / Alt+O: put the answer in as hex, binary or octal.
      const f = formats(this.value);
      const t = { h: f.hex, b: f.bin, o: f.oct }[e.key.toLowerCase() as "h" | "b" | "o"];
      if (t) {
        e.preventDefault();
        this.insert(plain(t));
      }
    } else e.stopPropagation(); // typing here never reaches the app's own keys
  }
}
