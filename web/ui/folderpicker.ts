// IDE → Add folder, in a plain browser tab (Notes' own windows show the OS
// chooser instead, web/native.ts): browse this computer's folders and pick one.
// With `many` (Music → Add folder), tick boxes beside the folders choose several.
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
  private resolve: ((paths: string[] | null) => void) | null = null;
  private seq = 0;
  private readonly many: boolean;
  /** Ticked folders (with `many`), kept while moving around. */
  private readonly ticked = new Set<string>();
  private readonly chooseBtn: HTMLButtonElement;
  private readonly chooseLabel: string;

  constructor(text: { title?: string; choose?: string; status?: string; many?: boolean } = {}) {
    this.many = text.many === true;
    this.chooseLabel = text.choose ?? "Add this folder";
    this.chooseBtn = h("button", { type: "button", class: "btn btn-primary picker-choose", onclick: () => void this.choose() }, this.chooseLabel) as HTMLButtonElement;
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
        this.chooseBtn,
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
  async pick(start?: string): Promise<string | null> {
    return (await this.pickMany(start))?.[0] ?? null;
  }

  /** Show the chooser; resolves with the chosen folders (the ticked ones, else the one shown), or null. */
  pickMany(start?: string): Promise<string[] | null> {
    // Opened again: nothing from last time shows while the first listing loads.
    this.current = null;
    this.ticked.clear();
    this.updateChoose();
    this.pathInput.value = "";
    this.list.replaceChildren();
    this.placesEl.replaceChildren();
    this.error.hidden = true;
    this.el.hidden = false;
    void this.go(start ?? "");
    return new Promise((resolve) => (this.resolve = resolve));
  }

  private finish(path: string | null): void {
    this.finishMany(path === null ? null : [path]);
  }

  private finishMany(paths: string[] | null): void {
    if (this.el.hidden) return;
    this.el.hidden = true;
    const r = this.resolve;
    this.resolve = null;
    r?.(paths);
  }

  private updateChoose(): void {
    const n = this.ticked.size;
    this.chooseBtn.textContent = n ? `Add ${n} folder${n === 1 ? "" : "s"}` : this.chooseLabel;
  }

  /** "Add this folder": the ticked folders, else the folder shown, or the one typed in the box if it was changed. */
  private async choose(): Promise<void> {
    if (this.ticked.size) return this.finishMany([...this.ticked]);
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
    const row = (d: string) =>
      h(
        "button",
        { type: "button", class: "picker-row", role: "option", "data-name": d, ondblclick: () => this.finish(join(d)), onclick: () => void this.go(join(d)) },
        h("span", { class: "picker-icon", html: icons.folder }),
        d,
      );
    const tickable = (d: string) => {
      const full = join(d);
      const box = h("input", {
        type: "checkbox",
        class: "check picker-tick",
        "aria-label": `Choose ${d}`,
        onchange: () => {
          if (box.checked) this.ticked.add(full);
          else this.ticked.delete(full);
          this.updateChoose();
        },
      }) as HTMLInputElement;
      box.checked = this.ticked.has(full);
      return h("div", { class: "picker-tick-row" }, box, row(d));
    };
    this.list.replaceChildren(...c.dirs.map((d) => (this.many ? tickable(d) : row(d))));
    if (!c.dirs.length) this.list.append(h("p", { class: "list-empty" }, "No folders inside this one."));
    this.list.scrollTop = 0;
  }
}
