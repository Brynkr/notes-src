// Settings → Keyboard shortcuts: every command in the key table, its keys, and
// a way to change them. Changes apply at once and are kept on this device.
// Loaded the first time it is opened.

import {
  allCommands,
  conflicts,
  defaultKeys,
  formatSequence,
  isCustomised,
  keysFor,
  normalizeSequence,
  resetKeys,
  setKeys,
  strokeOf,
  suspendKeys,
  type KeyCommand,
} from "../keys/keys.ts";
import { h, icons, toast } from "./dom.ts";

const GROUP_ORDER = ["App", "Selection and cursors", "Lines", "Text", "Find and go to", "Folding"];

export class KeyboardDialog {
  readonly el: HTMLElement;
  private readonly list: HTMLElement;
  private readonly filter: HTMLInputElement;
  private readonly onClosed: () => void;
  /** Recording a new shortcut: the command, strokes so far, and the button showing them. */
  private recording: { id: string; strokes: string[]; chip: HTMLElement; timer: ReturnType<typeof setTimeout> | null } | null = null;

  constructor(opts: { onClosed: () => void }) {
    this.onClosed = opts.onClosed;
    this.filter = h("input", {
      class: "text-input",
      type: "search",
      placeholder: "Filter by name or key (e.g. duplicate, Ctrl+D)",
      spellcheck: "false",
      oninput: () => this.render(),
    }) as HTMLInputElement;
    this.list = h("div", { class: "keys-list" });
    const panel = h(
      "div",
      { class: "dialog keys-dialog", role: "dialog", "aria-label": "Keyboard shortcuts" },
      h("header", { class: "dialog-head" }, h("h2", {}, "Keyboard shortcuts"), h("button", { type: "button", class: "icon-btn", "aria-label": "Close", html: icons.close, onclick: () => this.close() })),
      h("div", { class: "dialog-body" }, this.filter, this.list),
      h(
        "footer",
        { class: "dialog-foot" },
        h("span", { class: "dialog-status" }, "Defaults follow Sublime Text. Changes are saved on this device."),
        h("span", { class: "spacer" }),
        h("button", { type: "button", class: "btn", onclick: () => this.resetAll() }, "Reset all"),
        h("button", { type: "button", class: "btn btn-primary", onclick: () => this.close() }, "Done"),
      ),
    );
    this.el = h("div", { class: "dialog-backdrop", hidden: true, onmousedown: (e: MouseEvent) => e.target === this.el && this.close() }, panel);
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  show(): void {
    this.el.hidden = false;
    this.filter.value = "";
    this.render();
    this.filter.focus();
  }

  /** Escape while recording cancels the recording, not the dialog. */
  close(): void {
    if (this.recording) {
      this.stopRecording(false);
      return;
    }
    if (this.el.hidden) return;
    this.el.hidden = true;
    this.onClosed();
  }

  private render(): void {
    const q = this.filter.value.trim().toLowerCase();
    const matches = (c: KeyCommand) =>
      !q || c.label.toLowerCase().includes(q) || c.group.toLowerCase().includes(q) || keysFor(c.id).some((k) => formatSequence(k).toLowerCase().includes(q));
    const groups = new Map<string, KeyCommand[]>();
    for (const c of allCommands().filter(matches)) {
      const g = groups.get(c.group) ?? [];
      g.push(c);
      groups.set(c.group, g);
    }
    const names = [...groups.keys()].sort((a, b) => (GROUP_ORDER.indexOf(a) + 99) % 99 - (GROUP_ORDER.indexOf(b) + 99) % 99);
    this.list.replaceChildren(
      ...names.map((g) => h("section", { class: "keys-group" }, h("h3", {}, g), ...groups.get(g)!.map((c) => this.row(c)))),
    );
    if (!groups.size) this.list.append(h("p", { class: "muted" }, "No commands match."));
  }

  private row(c: KeyCommand): HTMLElement {
    const keys = keysFor(c.id);
    const chips = keys.map((k) =>
      h(
        "span",
        { class: "key-chip" },
        h("kbd", {}, formatSequence(k)),
        h("button", { type: "button", class: "key-remove", title: "Remove this shortcut", "aria-label": `Remove ${formatSequence(k)}`, onclick: () => this.update(c.id, keysFor(c.id).filter((x) => x !== k)) }, "×"),
      ),
    );
    const add = h("button", { type: "button", class: "btn btn-small key-add", title: "Press the new keys (two in a row for a chord, like Ctrl+K then Ctrl+B)" }, keys.length ? "+" : "Add") as HTMLButtonElement;
    add.onclick = () => this.startRecording(c.id, add);
    const changed = isCustomised(c.id);
    return h(
      "div",
      { class: `key-row${changed ? " changed" : ""}`, "data-command": c.id },
      h("span", { class: "key-label" }, c.label, c.scope === "editor" ? null : h("span", { class: "key-scope" }, " anywhere")),
      h("span", { class: "key-chips" }, ...chips, add),
      changed
        ? h("button", { type: "button", class: "icon-btn key-reset", title: `Back to the default (${defaultKeys(c).map((k) => formatSequence(k)).join(" or ") || "none"})`, "aria-label": "Reset", html: icons.history, onclick: () => this.reset(c.id) })
        : h("span", { class: "key-reset-space" }),
    );
  }

  private startRecording(id: string, chip: HTMLElement): void {
    if (this.recording) this.stopRecording(false);
    chip.textContent = "Press keys…";
    chip.classList.add("recording");
    this.recording = { id, strokes: [], chip, timer: null };
    suspendKeys(true);
    window.addEventListener("keydown", this.onRecordKey, { capture: true });
  }

  private readonly onRecordKey = (e: KeyboardEvent): void => {
    const r = this.recording;
    if (!r) return;
    if (e.key === "Escape" && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) return; // handled by close()
    e.preventDefault();
    e.stopPropagation();
    const stroke = strokeOf(e);
    if (!stroke) return;
    r.strokes.push(stroke);
    r.chip.textContent = formatSequence(r.strokes.join(" ")) + (r.strokes.length === 1 ? " …" : "");
    if (r.timer) clearTimeout(r.timer);
    // A second key soon after makes a chord; otherwise the single key is it.
    if (r.strokes.length >= 2) this.stopRecording(true);
    else r.timer = setTimeout(() => this.stopRecording(true), 1000);
  };

  private stopRecording(keep: boolean): void {
    const r = this.recording;
    if (!r) return;
    if (r.timer) clearTimeout(r.timer);
    this.recording = null;
    window.removeEventListener("keydown", this.onRecordKey, { capture: true });
    suspendKeys(false);
    if (keep && r.strokes.length) {
      const seq = normalizeSequence(r.strokes.join(" "));
      // The new key moves here: take it off any command that had exactly it.
      const taken = conflicts(seq, r.id);
      for (const other of taken) {
        const exact = keysFor(other.id).filter((k) => k !== seq);
        if (exact.length !== keysFor(other.id).length) setKeys(other.id, exact);
      }
      const clash = taken.filter((o) => keysFor(o.id).some((k) => k.startsWith(seq + " ") || seq.startsWith(k + " ")));
      if (!keysFor(r.id).includes(seq)) setKeys(r.id, [...keysFor(r.id), seq]);
      const moved = taken.filter((o) => !clash.includes(o));
      if (moved.length) toast(`${formatSequence(seq)} was used by “${moved.map((o) => o.label).join("”, “")}”; it now does this instead.`, "info", [], 5000);
      if (clash.length) toast(`${formatSequence(seq)} overlaps a two-key shortcut of “${clash.map((o) => o.label).join("”, “")}”. One of them won't be reachable.`, "error", [], 7000);
    }
    this.render();
  }

  private update(id: string, keys: string[]): void {
    setKeys(id, keys);
    this.render();
  }

  private reset(id: string): void {
    resetKeys(id);
    this.render();
  }

  private resetAll(): void {
    resetKeys();
    this.render();
    toast("All shortcuts are back to their defaults.", "info", [], 3000);
  }
}
