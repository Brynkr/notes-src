// Obsidian extras, the app side (loaded the first time any of them is on; the
// editor side is web/editor/obsidian.ts): the word count in the status bar,
// the offer to update [[links]] after a note's title changes, templates
// (notes in a mode's Templates folder) and the random note.

import type { EditorView } from "@codemirror/view";
import { linkKey } from "../shared/links.ts";
import { countWords } from "../shared/markdown.ts";
import { isNotePath } from "../shared/files.ts";
import { MODE_FOLDER, pathInMode, type Mode } from "../shared/modes.ts";
import type { NoteMeta } from "../shared/types.ts";
import { api } from "./api.ts";
import { obsidianOn, type Appearance } from "./appearance/prefs.ts";
import { pathOfView } from "./editor/cm.ts";
import type { BufferStore } from "./state/buffers.ts";
import { h, toast } from "./ui/dom.ts";

export interface ObsidianAppDeps {
  prefs(): Appearance;
  /** Every note (both modes). */
  notes(): NoteMeta[];
  modeNotes(): NoteMeta[];
  mode(): Mode;
  buffers: BufferStore;
  /** Paths of the notes showing in panes now. */
  openPaths(): string[];
  activeView(): EditorView | null;
  activePath(): string | null;
  openNote(path: string, toSide: boolean): void;
  /** Ask for a title, then make a note from this template. */
  askTitle(template: NoteMeta): void;
  /** A new file was made: open it, cursor at the end. */
  openNew(path: string, text: string, hash: string): void;
  restoreFocus(): void;
}

/** Templates live in "<mode folder>/Templates/". */
const TEMPLATES = "Templates";

export function isTemplate(path: string): boolean {
  return pathInMode(path).toLowerCase().startsWith(`${TEMPLATES.toLowerCase()}/`);
}

export class ObsidianApp {
  /** The status bar's word count. */
  readonly wordsEl: HTMLElement;
  private readonly deps: ObsidianAppDeps;

  constructor(deps: ObsidianAppDeps) {
    this.deps = deps;
    this.wordsEl = h("span", { class: "word-count", hidden: true, "aria-live": "off" });
  }

  /** Switches changed: show or hide what depends on them. */
  applyPrefs(): void {
    if (!this.on("obsWordCount")) this.wordsEl.hidden = true;
    else this.countSoon(null);
    if (!this.on("obsRenameLinks")) {
      this.titles.clear();
      this.closeOffer();
    } else this.track();
  }

  private on(f: Parameters<typeof obsidianOn>[1]): boolean {
    return obsidianOn(this.deps.prefs(), f);
  }

  // --- word count ----------------------------------------------------------------

  private countTimer: ReturnType<typeof setTimeout> | null = null;
  private countView: EditorView | null = null;

  /** A note's text or selection changed (or the active pane did: null). Counted once typing pauses. */
  countSoon(view: EditorView | null): void {
    if (view) this.countView = view;
    if (this.countTimer) clearTimeout(this.countTimer);
    const v = view ?? this.deps.activeView();
    // Long notes are counted less often: counting is the only work here.
    const wait = v && v.state.doc.length > 200_000 ? 1000 : 250;
    this.countTimer = setTimeout(() => {
      this.countTimer = null;
      this.count();
    }, wait);
  }

  private count(): void {
    const active = this.deps.activeView();
    const v = this.countView?.hasFocus ? this.countView : active;
    if (!this.on("obsWordCount") || !v || !v.dom.isConnected || !isNotePath(pathOfView(v))) {
      this.wordsEl.hidden = true;
      return;
    }
    const sel = v.state.selection.ranges.filter((r) => !r.empty);
    const n = sel.length ? countWords(sel.map((r) => v.state.sliceDoc(r.from, r.to)).join(" ")) : countWords(v.state.doc.toString());
    this.wordsEl.textContent = sel.length ? `${n.toLocaleString()} word${n === 1 ? "" : "s"} selected` : `${n.toLocaleString()} word${n === 1 ? "" : "s"}`;
    this.wordsEl.hidden = false;
  }

  // --- offer to update links after a title changes ------------------------------------

  /** Each open note's title as last settled (when opened, or after an offer was answered). */
  private readonly titles = new Map<string, string>();
  private readonly checks = new Map<string, ReturnType<typeof setTimeout>>();
  private offer: { path: string; close: () => void } | null = null;

  /** Panes changed: remember the titles of notes just opened; forget closed ones. */
  track(): void {
    if (!this.on("obsRenameLinks")) return;
    const open = new Set(this.deps.openPaths());
    for (const p of [...this.titles.keys()]) if (!open.has(p)) this.titles.delete(p);
    for (const n of this.deps.notes()) {
      if (open.has(n.path) && !this.titles.has(n.path)) this.titles.set(n.path, n.title);
    }
  }

  /** The note list changed: an open note's title may differ from what it was. */
  notesChanged(): void {
    if (!this.on("obsRenameLinks")) return;
    this.track();
    for (const n of this.deps.notes()) {
      const was = this.titles.get(n.path);
      if (was === undefined || was === n.title) continue;
      // Wait until typing the new title has paused.
      const t = this.checks.get(n.path);
      if (t) clearTimeout(t);
      this.checks.set(
        n.path,
        setTimeout(() => {
          this.checks.delete(n.path);
          void this.check(n.path);
        }, 2500),
      );
    }
  }

  private async check(path: string): Promise<void> {
    const from = this.titles.get(path);
    const to = this.deps.notes().find((n) => n.path === path)?.title;
    if (from === undefined || to === undefined || from === to) return;
    // Same link either way, or another note still has the old title (its links are its own).
    if (linkKey(from) === linkKey(to) || this.deps.notes().some((n) => n.path !== path && linkKey(n.title) === linkKey(from))) {
      this.titles.set(path, to);
      return;
    }
    let count = 0;
    try {
      count = (await api.linkCount(from, path)).count;
    } catch {
      return; // offline: ask next time the title changes
    }
    if (this.deps.notes().find((n) => n.path === path)?.title !== to || this.checks.has(path)) return; // changed again meanwhile
    if (!count) {
      this.titles.set(path, to);
      return;
    }
    this.closeOffer();
    const close = toast(
      `“${from}” is now “${to}”. Update the links to it in ${count === 1 ? "1 other note" : `${count} other notes`}?`,
      "info",
      [
        { label: "Update links", run: () => void this.rename(path, from, to) },
        { label: "Leave them", run: () => this.titles.set(path, to) },
      ],
      0,
    );
    this.offer = { path, close };
  }

  private closeOffer(): void {
    this.offer?.close();
    this.offer = null;
  }

  private async rename(path: string, from: string, to: string): Promise<void> {
    this.offer = null;
    try {
      await this.deps.buffers.flushAll(); // so no open note saves over the change
      const r = await api.renameLinks(from, to);
      this.titles.set(path, to);
      toast(`Updated ${r.links === 1 ? "1 link" : `${r.links} links`} in ${r.notes === 1 ? "1 note" : `${r.notes} notes`}.`, "info", [], 3000);
    } catch (err) {
      toast(`Couldn't update the links: ${(err as Error).message}`, "error");
    }
  }

  // --- templates -------------------------------------------------------------------

  templates(): NoteMeta[] {
    return this.deps
      .modeNotes()
      .filter((n) => !n.conflict && isTemplate(n.path))
      .sort((a, b) => a.title.localeCompare(b.title));
  }

  /** The template for today's note: one titled "Daily" (or "Daily note"). */
  dailyTemplate(): NoteMeta | null {
    if (!this.on("obsTemplates")) return null;
    return this.templates().find((t) => /^daily( note)?$/i.test(t.title.trim())) ?? null;
  }

  /** Pick a template, then ask for the new note's title. */
  async newFromTemplate(): Promise<void> {
    const list = this.templates();
    if (!list.length) {
      toast(`No templates yet. Make one with “New template”: it goes in ${MODE_FOLDER[this.deps.mode()]}/${TEMPLATES}.`, "info", [{ label: "New template", run: () => void this.newTemplate() }]);
      return;
    }
    const { pickOne } = await import("./ui/palette.ts");
    const t = await pickOne(
      "New note from template…",
      list.map((n) => ({ label: n.title, detail: pathInMode(n.path).slice(TEMPLATES.length + 1).replace(/[^/]*$/, ""), value: n })),
      "No template matches.",
      () => this.deps.restoreFocus(),
    );
    if (t) this.deps.askTitle(t);
  }

  /** A new note in the mode's Templates folder, to write a template in. */
  async newTemplate(): Promise<void> {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    const path = `${MODE_FOLDER[this.deps.mode()]}/${TEMPLATES}/${stamp}-template.md`;
    const text = "# New template\n\n{{date}}\n\n";
    try {
      const made = await api.createFile(path);
      const saved = await api.save({ path, text, baseHash: made.hash });
      this.deps.openNew(path, text, saved.hash);
      toast("Write the template, then title it. {{title}}, {{date}} and {{time}} are filled in for each new note.", "info", [], 6000);
    } catch (err) {
      toast(`Couldn't make the template: ${(err as Error).message}`, "error");
    }
  }

  // --- random note ---------------------------------------------------------------

  randomNote(): void {
    const here = this.deps.activePath();
    const pool = this.deps.modeNotes().filter((n) => !n.conflict && n.path !== here && !isTemplate(n.path));
    if (!pool.length) {
      toast("No other notes here yet.", "info", [], 2000);
      return;
    }
    this.deps.openNote(pool[Math.floor(Math.random() * pool.length)].path, false);
  }
}
