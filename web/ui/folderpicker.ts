// IDE → Add folder, in a plain browser tab (Notes' own windows show the OS
// chooser instead, web/native.ts): browse this computer's folders and pick one.
// The server lists folder names only, and only to this computer.

import { api } from "../api.ts";
import { h, icons } from "./dom.ts";

export interface BrowseResult {
  path: string;
  parent: string | null;
  dirs: string[];
  places: { name: string; path: string }[];
}

export class FolderPicker {
  readonly el: HTMLElement;
  private readonly list: HTMLElement;
  private readonly pathInput: HTMLInputElement;
  private readonly placesEl: HTMLElement;
  private readonly error: HTMLElement;
  private current: BrowseResult | null = null;
  private resolve: ((path: string | null) => void) | null = null;
  private seq = 0;

  constructor(text: { title?: string; choose?: string; status?: string } = {}) {
    this.pathInput = h("input", {
      class: "text-input",
      spellcheck: "false",
      "aria-label": "Folder path",
      onkeydown: (e: KeyboardEvent) => {
        if (e.key === "Enter") {
          e.preventDefault();
          void this.go(this.pathInput.value);
        }
      },
    }) as HTMLInputElement;
    this.list = h("div", { class: "picker-list", role: "listbox", "aria-label": "Folders" });
    this.placesEl = h("div", { class: "picker-places" });
    this.error = h("p", { class: "picker-error bad", hidden: true });
    const panel = h(
      "div",
      { class: "dialog picker-dialog", role: "dialog", "aria-label": "Choose a folder" },
      h("header", { class: "dialog-head" }, h("h2", {}, text.title ?? "Choose a project folder"), h("button", { type: "button", class: "icon-btn", "aria-label": "Close", html: icons.close, onclick: () => this.finish(null) })),
      h(
        "div",
        { class: "dialog-body" },
        h("div", { class: "picker-bar" }, h("button", { type: "button", class: "btn btn-small picker-up", title: "Up one folder", onclick: () => this.current?.parent && void this.go(this.current.parent) }, "↑ Up"), this.pathInput),
        this.placesEl,
        this.error,
        this.list,
      ),
      h(
        "footer",
        { class: "dialog-foot" },
        h("span", { class: "dialog-status" }, text.status ?? "Shown in the tree on this computer only; never synced."),
        h("span", { class: "spacer" }),
        h("button", { type: "button", class: "btn", onclick: () => this.finish(null) }, "Cancel"),
        h("button", { type: "button", class: "btn btn-primary picker-choose", onclick: () => void this.choose() }, text.choose ?? "Add this folder"),
      ),
    );
    this.el = h("div", { class: "dialog-backdrop", hidden: true, onmousedown: (e: MouseEvent) => e.target === this.el && this.finish(null) }, panel);
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  close(): void {
    this.finish(null);
  }

  /** Show the chooser; resolves with the chosen folder, or null. */
  pick(start?: string): Promise<string | null> {
    // Opened again: nothing from last time shows while the first listing loads.
    this.current = null;
    this.pathInput.value = "";
    this.list.replaceChildren();
    this.placesEl.replaceChildren();
    this.error.hidden = true;
    this.el.hidden = false;
    void this.go(start ?? "");
    return new Promise((resolve) => (this.resolve = resolve));
  }

  private finish(path: string | null): void {
    if (this.el.hidden) return;
    this.el.hidden = true;
    const r = this.resolve;
    this.resolve = null;
    r?.(path);
  }

  /** "Add this folder": the folder shown, or the one typed in the box if it was changed. */
  private async choose(): Promise<void> {
    const typed = this.pathInput.value.trim();
    if (!this.current || (typed && typed !== this.current.path)) {
      if (!(await this.go(typed))) return;
    }
    if (this.current) this.finish(this.current.path);
  }

  private async go(path: string): Promise<boolean> {
    const seq = ++this.seq;
    const box = this.pathInput.value;
    try {
      const res = await api.browse<BrowseResult>(path);
      if (seq !== this.seq) return false; // a newer click won
      this.current = res;
      this.error.hidden = true;
      // A path typed while this was loading stays in the box (Enter or "Add" goes there).
      this.render(this.pathInput.value === box);
      return true;
    } catch (err) {
      if (seq !== this.seq) return false;
      this.error.textContent = (err as Error).message;
      this.error.hidden = false;
      return false;
    }
  }

  private render(setBox: boolean): void {
    const c = this.current!;
    if (setBox) this.pathInput.value = c.path;
    this.placesEl.replaceChildren(...c.places.map((p) => h("button", { type: "button", class: "chip", onclick: () => void this.go(p.path) }, p.name)));
    const sep = c.path.includes("\\") ? "\\" : "/";
    const join = (name: string) => (c.path.endsWith(sep) ? c.path + name : c.path + sep + name);
    this.list.replaceChildren(
      ...c.dirs.map((d) =>
        h(
          "button",
          { type: "button", class: "picker-row", role: "option", "data-name": d, ondblclick: () => this.finish(join(d)), onclick: () => void this.go(join(d)) },
          h("span", { class: "picker-icon", html: icons.folder }),
          d,
        ),
      ),
    );
    if (!c.dirs.length) this.list.append(h("p", { class: "list-empty" }, "No folders inside this one."));
    this.list.scrollTop = 0;
  }
}
