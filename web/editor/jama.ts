// Jama links: document keys (PROJ-REQ-123) and Global IDs (GID-4567) in the
// text are underlined; Ctrl/Cmd+click (or Alt+Enter) opens Jama's search for
// that ID on the owner's Jama site (Settings → Links). Off until it's set.
// With an API client set up too, hovering an ID shows a preview card (the
// server looks it up: GET /api/jama/item). Performance mode drops all of it.
// With the Jama reader on (an add-on, Work mode), Ctrl/Cmd+click and Alt+Enter
// open the item in the reader beside the note instead; Shift with the click
// still goes to Jama in the browser.

import { RangeSetBuilder } from "@codemirror/state";
import { Decoration, EditorView, hoverTooltip, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import type { JamaItemDto } from "../../shared/types.ts";

/** PROJECT-TYPE-123 (document key) or GID-123 (Global ID). */
export const JAMA_ID = /\b(?:[A-Z][A-Z0-9]{1,15}-[A-Z][A-Z0-9]{0,15}-\d{1,9}|GID-\d{1,12})\b/g;

let base = "";
let version = 0;

/** Set (or clear) the Jama address; open editors pick it up on their next update. */
export function setJamaUrl(url: string): void {
  if (url === base) return;
  base = url.replace(/\/+$/, "");
  version++;
}

/** The Jama address in use ("" when not set). */
export function jamaUrl(): string {
  return base;
}

type Fetcher = (id: string) => Promise<JamaItemDto>;
let fetchItem: Fetcher | null = null;
/** Answers for this page, kept a few minutes (the server caches too). */
const answers = new Map<string, { at: number; p: Promise<JamaItemDto>; item?: JamaItemDto }>();
const ANSWER_MS = 5 * 60_000;

/** Hover previews on (with the function that looks an ID up) or off. */
export function setJamaPreview(fetcher: Fetcher | null): void {
  if ((fetcher === null) === (fetchItem === null)) {
    fetchItem = fetcher;
    return;
  }
  fetchItem = fetcher;
  answers.clear();
  version++; // the marks drop or regain their "Ctrl+click" title
}

/** What the Jama reader gives the editor while it's on: where IDs open, and its button on the hover card. */
export interface JamaReaderHook {
  /** `known`: what a hover has already looked up. False when it can't show the item (Jama not set up yet): the site opens instead. */
  open(id: string, known?: JamaItemDto): boolean;
  card(dom: HTMLElement, id: string, item: JamaItemDto): void;
}
let reader: JamaReaderHook | null = null;
/** The Jama reader on or off. */
export function setJamaReader(hook: JamaReaderHook | null): void {
  const changed = (hook === null) !== (reader === null);
  reader = hook;
  if (changed) version++; // the marks' hints say where a click goes
}

function lookup(id: string): Promise<JamaItemDto> {
  const hit = answers.get(id);
  if (hit && Date.now() - hit.at < ANSWER_MS) return hit.p;
  const p = fetchItem!(id);
  const kept: { at: number; p: Promise<JamaItemDto>; item?: JamaItemDto } = { at: Date.now(), p };
  answers.set(id, kept);
  p.then(
    (item) => (kept.item = item),
    () => answers.delete(id), // try again next time
  );
  return p;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** The preview card: "Loading…", then the item (or why not). */
function card(id: string): HTMLElement {
  const dom = el("div", "cm-jama-tip");
  dom.setAttribute("role", "tooltip");
  dom.append(el("div", "cm-jama-tip-muted", `Looking up ${id} in Jama…`));
  lookup(id).then(
    (it) => {
      const head = el("div", "cm-jama-tip-head");
      head.append(el("span", "cm-jama-tip-type", [it.type, it.documentKey].filter(Boolean).join(" · ")), el("span", "cm-jama-tip-gid", it.globalId));
      const parts: HTMLElement[] = [head, el("div", "cm-jama-tip-name", it.name)];
      const when = it.modified ? new Date(it.modified.replace(/([+-]\d\d)(\d\d)$/, "$1:$2")) : null;
      const meta = [it.project, when && !Number.isNaN(when.getTime()) ? `changed ${when.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}` : ""].filter(Boolean).join(" · ");
      if (meta) parts.push(el("div", "cm-jama-tip-muted", meta));
      if (it.description) parts.push(el("div", "cm-jama-tip-desc", it.description));
      const open = el("a", "cm-jama-tip-open", "Open in Jama ↗");
      open.href = it.url;
      open.target = "_blank";
      open.rel = "noopener noreferrer";
      parts.push(open);
      dom.replaceChildren(...parts);
      reader?.card(dom, id, it);
    },
    (err: Error) => dom.replaceChildren(el("div", "cm-jama-tip-muted", err.message || "Couldn't look that up in Jama.")),
  );
  return dom;
}

const jamaHover = hoverTooltip(
  (view, pos, side) => {
    if (!base || !fetchItem) return null;
    const line = view.state.doc.lineAt(pos);
    JAMA_ID.lastIndex = 0;
    for (let m = JAMA_ID.exec(line.text); m; m = JAMA_ID.exec(line.text)) {
      const from = line.from + m.index;
      const to = from + m[0].length;
      if (pos < from || pos > to || (pos === from && side < 0) || (pos === to && side > 0)) continue;
      const id = m[0];
      return { pos: from, end: to, above: true, create: () => ({ dom: card(id) }) };
    }
    return null;
  },
  { hoverTime: 350 },
);

export function jamaLink(id: string): string | null {
  return base ? `${base}/perspective.req#/search?term=${encodeURIComponent(id)}` : null;
}

/** Jama's own search for the ID, in the browser. */
export function openJamaSite(id: string): boolean {
  const url = jamaLink(id);
  if (!url) return false;
  window.open(url, "_blank", "noopener,noreferrer");
  return true;
}

/** Open an ID: in the Jama reader when it's on, else on the Jama site. */
export function openJama(id: string): boolean {
  if (!base) return false;
  return (reader?.open(id, answers.get(id)?.item) ?? false) || openJamaSite(id);
}

/** The Jama ID under the cursor, if any. */
export function jamaAtCursor(view: EditorView): string | null {
  if (!base) return null;
  const pos = view.state.selection.main.head;
  const line = view.state.doc.lineAt(pos);
  JAMA_ID.lastIndex = 0;
  for (let m = JAMA_ID.exec(line.text); m; m = JAMA_ID.exec(line.text)) {
    const from = line.from + m.index;
    if (pos >= from && pos <= from + m[0].length) return m[0];
  }
  return null;
}

function build(view: EditorView): DecorationSet {
  const b = new RangeSetBuilder<Decoration>();
  if (!base) return b.finish();
  for (const { from, to } of view.visibleRanges) {
    const text = view.state.doc.sliceString(from, to);
    JAMA_ID.lastIndex = 0;
    for (let m = JAMA_ID.exec(text); m; m = JAMA_ID.exec(text)) {
      // With previews the card says it all; a browser title would pop up over it.
      const attributes: Record<string, string> = fetchItem ? {} : { title: `Jama ${m[0]}: Ctrl+click to ${reader ? "read it here" : "open"}` };
      b.add(from + m.index, from + m.index + m[0].length, Decoration.mark({ class: "cm-jama", attributes }));
    }
  }
  return b.finish();
}

export const jamaLinks = [
  jamaHover,
  ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      seen = version;
      constructor(view: EditorView) {
        this.decorations = build(view);
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.viewportChanged || this.seen !== version) {
          this.seen = version;
          this.decorations = build(u.view);
        }
      }
    },
    { decorations: (p) => p.decorations },
  ),
  EditorView.domEventHandlers({
    mousedown(e, view) {
      if (!(e.ctrlKey || e.metaKey) || e.button !== 0) return false;
      const el = (e.target as HTMLElement).closest(".cm-jama");
      if (!el) return false;
      e.preventDefault();
      return (e.shiftKey ? openJamaSite : openJama)(el.textContent ?? "");
    },
  }),
];
