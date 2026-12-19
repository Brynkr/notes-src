// One open PDF: its pages down a scrolling column, drawn by pdf.js. This file
// (and pdf.js with it, about 500 KB, plus its worker) loads when the first
// document is opened: the PDF mode's start page and tabs don't need it.
//
// Speed, in the way of SumatraPDF:
//   - only the pages in view (and one either side) are drawn; pages far from
//     the view give their canvases back;
//   - a page's size is CSS (points x the scale variable), so zooming is one
//     variable: what is drawn stretches at once and is redrawn sharp after;
//   - text is a transparent layer over the page (pdf.js's), sized by the same
//     variable, for selecting, copying and showing what Find found;
//   - the file is read in ranges, so a big document opens at its first page.

import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist/legacy/build/pdf.mjs";
import { api, VIEWER_HEADERS } from "../api.ts";
import { h } from "../ui/dom.ts";
import { findInPage, cleanQuery, type PageMatch, type PageText } from "./pdffind.ts";
import { MAX_ZOOM, MIN_ZOOM, pageAt, pagesInView, pageTops, pdfZoomStep, type PdfPlace, type PdfZoom } from "./pdfstate.ts";
import { canvasBlob, THUMB_PX } from "./thumbs.ts";

pdfjs.GlobalWorkerOptions.workerSrc = "/pdfjs/pdf.worker.js";

/** CSS pixels per PDF point at 100%. */
const CSS_UNITS = 96 / 72;
/** Between pages, and around them. */
const GAP = 8;
/** A page's canvas is never bigger than this many pixels (a big screen at high zoom). */
const MAX_CANVAS_PIXELS = 4096 * 4096;
/** Pages kept drawn: the ones in view and those just left. */
const KEEP_DRAWN = 10;
const LINE = 48;

export interface PdfOutlineItem {
  title: string;
  bold: boolean;
  italic: boolean;
  dest: unknown;
  url: string | null;
  items: PdfOutlineItem[];
}

export interface PdfFindStatus {
  query: string;
  /** Matches found so far, and which one is current (1-based; 0 for none). */
  count: number;
  current: number;
  /** Still reading pages. */
  searching: boolean;
}

export interface PdfDocHost {
  onPage(page: number, pages: number): void;
  onZoom(zoom: PdfZoom, scale: number): void;
  onPlace(place: Omit<PdfPlace, "at">): void;
  onFind(status: PdfFindStatus): void;
  /** The document needs its password (`wrong`: the one given wasn't it). Null to give up. */
  askPassword(wrong: boolean): Promise<string | null>;
}

interface Size {
  w: number;
  h: number;
}

/** What is in the page for one drawn page. */
interface PageView {
  div: HTMLElement;
  holder: HTMLElement;
  textDiv: HTMLElement;
  linksDiv: HTMLElement;
  hitsDiv: HTMLElement;
  /** The scale the canvas was drawn for (0: nothing drawn yet). */
  drawn: number;
  /** The scale being drawn now, and its task. */
  drawing: number;
  task: RenderTask | null;
  text: InstanceType<typeof pdfjs.TextLayer> | null;
  token: number;
  failed: boolean;
}

interface Anchor {
  /** 0-based. */
  page: number;
  /** How far down the page, 0 to 1 (can be a little outside for the gap). */
  offset: number;
}

export class PdfDocView {
  readonly el: HTMLElement;
  private readonly pagesEl: HTMLElement;
  private readonly host: PdfDocHost;
  private readonly path: string;
  private task: PDFDocumentLoadingTask | null = null;
  private doc: PDFDocumentProxy | null = null;
  private readonly pages = new Map<number, Promise<PDFPageProxy>>();
  private divs: HTMLElement[] = [];
  /** Each page's size in points as the document has it (its own rotation included), before our turns. */
  private sizes: Size[] = [];
  private tops: number[] = [];
  private heights: number[] = [];
  private readonly views = new Map<number, PageView>();
  private zoom: PdfZoom = "width";
  private scale = 1;
  private turns = 0;
  private current = 0;
  private frame = 0;
  private sharpTimer = 0;
  private placeTimer = 0;
  private destroyed = false;
  /** Bumped when everything drawn is out of date (a turn): running work for the old state stops. */
  private epoch = 0;
  // Find
  private query = "";
  private matchCase = false;
  private findToken = 0;
  private searching = false;
  private readonly hits = new Map<number, PageMatch[]>();
  private readonly texts = new Map<number, Promise<PageText>>();
  private currentHit: { page: number; index: number } | null = null;
  /** The match to bring into view once its page's text is drawn. */
  private reveal: { page: number; index: number } | null = null;
  // Back and forward after a jump (a link, a bookmark, a match, a typed page number).
  private past: Anchor[] = [];
  private future: Anchor[] = [];

  constructor(path: string, host: PdfDocHost, place: PdfPlace | null) {
    this.path = path;
    this.host = host;
    if (place) {
      this.zoom = place.zoom;
      this.turns = place.turns;
    }
    this.pagesEl = h("div", { class: "pdf-pages" });
    this.el = h("div", { class: "pdf-scroll", tabindex: "0" }, this.pagesEl);
    this.el.addEventListener("scroll", () => this.drawSoon(), { passive: true });
    this.el.addEventListener("wheel", (e) => this.wheel(e), { passive: false });
    this.pagesEl.addEventListener("click", (e) => this.linkClicked(e));
    new ResizeObserver(() => this.resized()).observe(this.el);
  }

  get pageCount(): number {
    return this.doc?.numPages ?? 0;
  }

  get currentScale(): number {
    return this.scale;
  }

  /** Open the file and show where it was left. Throws with a message for the user when it can't be opened. */
  async load(place: PdfPlace | null): Promise<void> {
    const task = pdfjs.getDocument({
      url: new URL(api.viewerFileUrl(this.path), location.href).href,
      httpHeaders: VIEWER_HEADERS,
      cMapUrl: "/pdfjs/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "/pdfjs/standard_fonts/",
      wasmUrl: "/pdfjs/wasm/",
      iccUrl: "/pdfjs/iccs/",
    });
    this.task = task;
    task.onPassword = (update: (password: string) => void, reason: number) => {
      void this.host.askPassword(reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD).then((password) => {
        if (password === null) void task.destroy();
        else update(password);
      });
    };
    let doc: PDFDocumentProxy;
    try {
      doc = await task.promise;
    } catch (err) {
      throw new Error(explain(err));
    }
    if (this.destroyed) return;
    this.doc = doc;
    // Every page is taken to be the first one's size until it has been looked at (most documents are one size throughout).
    const first = await this.page(0);
    if (this.destroyed) return;
    const size = sizeOf(first);
    this.sizes = Array.from({ length: doc.numPages }, () => size);
    this.divs = this.sizes.map((_, i) => h("div", { class: "pdf-page", "data-page": String(i + 1), "aria-label": `Page ${i + 1}` }));
    this.pagesEl.replaceChildren(...this.divs);
    this.applySizes();
    this.layout(null);
    const page = Math.min(doc.numPages, Math.max(1, place?.page ?? 1));
    this.restore({ page: page - 1, offset: place?.offset ?? 0 });
    this.current = page - 1;
    this.host.onPage(page, doc.numPages);
    this.host.onZoom(this.zoom, this.scale);
    this.draw();
    void this.learnSizes();
  }

  destroy(): void {
    this.savePlace(); // closed straight after moving: where it is now, not where it was a moment ago
    this.destroyed = true;
    this.epoch++;
    this.findToken++;
    cancelAnimationFrame(this.frame);
    clearTimeout(this.sharpTimer);
    clearTimeout(this.placeTimer);
    for (const v of this.views.values()) v.task?.cancel();
    this.views.clear();
    void this.task?.destroy();
    this.el.remove();
  }

  /** The tab is showing again (it was hidden: its size wasn't known). */
  shown(): void {
    this.resized();
    this.draw();
    this.el.focus({ preventScroll: true });
  }

  // --- bookmarks, and going places ---------------------------------------------------

  async outline(): Promise<PdfOutlineItem[]> {
    const raw = (await this.doc?.getOutline()) as unknown as PdfOutlineItem[] | null | undefined;
    return raw ?? [];
  }

  /** A bookmark's or a link's destination. */
  async goToDest(dest: unknown): Promise<void> {
    const doc = this.doc;
    if (!doc) return;
    try {
      const d = typeof dest === "string" ? await doc.getDestination(dest) : dest;
      if (!Array.isArray(d)) return;
      const ref = d[0] as unknown;
      const index = typeof ref === "number" ? ref : await doc.getPageIndex(ref as { num: number; gen: number });
      if (!(index >= 0 && index < doc.numPages)) return;
      // Where on the page, when the destination says (a height from the page's bottom, in points).
      const kind = (d[1] as { name?: string } | undefined)?.name;
      const y = kind === "XYZ" ? d[3] : kind === "FitH" || kind === "FitBH" ? d[2] : null;
      let offset = 0;
      if (typeof y === "number") {
        const page = await this.page(index);
        const vp = page.getViewport({ scale: 1, rotation: this.rotation(page) });
        const at = vp.convertToViewportPoint(0, y) as number[];
        offset = Math.min(1, Math.max(0, (this.turns % 2 ? at[0] / vp.width : at[1] / vp.height) || 0));
        if (this.turns % 2) offset = 0; // on its side: the top of the page will do
      }
      this.jump({ page: index, offset });
    } catch {
      /* a destination that points nowhere */
    }
  }

  /** Go to a page (1-based), remembering where we were for Back. */
  goToPage(page: number): void {
    if (!this.pageCount) return;
    this.jump({ page: Math.min(this.pageCount, Math.max(1, Math.floor(page))) - 1, offset: 0 });
  }

  /** The next or previous page's top. */
  stepPage(by: number): void {
    if (!this.pageCount) return;
    const at = this.anchor();
    // Going back from part-way down a page goes to its top first.
    const to = by < 0 && at.offset > 0.02 ? at.page : at.page + by;
    this.restore({ page: Math.min(this.pageCount - 1, Math.max(0, to)), offset: 0 });
  }

  scrollLines(n: number): void {
    this.el.scrollBy(0, n * LINE);
  }

  scrollScreens(n: number): void {
    this.el.scrollBy(0, n * Math.max(LINE, this.el.clientHeight - LINE));
  }

  scrollSideways(n: number): void {
    this.el.scrollBy(n * LINE, 0);
  }

  scrollToEnd(end: boolean): void {
    this.remember();
    this.el.scrollTop = end ? this.el.scrollHeight : 0;
  }

  back(): boolean {
    const to = this.past.pop();
    if (!to) return false;
    this.future.push(this.anchor());
    this.restore(to);
    return true;
  }

  forward(): boolean {
    const to = this.future.pop();
    if (!to) return false;
    this.past.push(this.anchor());
    this.restore(to);
    return true;
  }

  private jump(to: Anchor): void {
    this.remember();
    this.restore(to);
  }

  private remember(): void {
    this.past.push(this.anchor());
    if (this.past.length > 50) this.past.shift();
    this.future = [];
  }

  // --- zoom and turns -----------------------------------------------------------------

  setZoom(zoom: PdfZoom, around?: { x: number; y: number }): void {
    if (!this.divs.length) return;
    const z = typeof zoom === "number" ? Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom)) : zoom;
    // The point under the pointer (or the top of the view) stays where it is.
    const box = this.el.getBoundingClientRect();
    const px = around ? around.x - box.left : 0;
    const py = around ? around.y - box.top : 0;
    const i = this.pageUnder(this.el.scrollTop + py);
    const div = this.divs[i];
    const fx = around ? (this.el.scrollLeft + px - div.offsetLeft) / div.offsetWidth : null;
    const fy = (this.el.scrollTop + py - div.offsetTop) / div.offsetHeight;
    this.zoom = z;
    this.layout(null);
    this.el.scrollTop = div.offsetTop + fy * div.offsetHeight - py;
    if (fx !== null) this.el.scrollLeft = div.offsetLeft + fx * div.offsetWidth - px;
    this.zoomed();
  }

  zoomBy(dir: 1 | -1): void {
    this.setZoom(pdfZoomStep(this.scale, dir));
  }

  /** A quarter turn, clockwise or back. */
  turn(by: 1 | -1): void {
    if (!this.divs.length) return;
    const at = this.anchor();
    this.turns = (this.turns + by + 4) % 4;
    // Everything drawn is for the old way up.
    this.epoch++;
    for (const v of this.views.values()) v.task?.cancel();
    for (const [i, v] of this.views) this.clearView(i, v);
    this.views.clear();
    this.applySizes();
    this.layout(null);
    this.restore({ page: at.page, offset: 0 });
    this.draw();
    this.savePlaceSoon();
  }

  private zoomed(): void {
    this.host.onZoom(this.zoom, this.scale);
    this.drawSoon();
    // What is drawn stretches for now; draw it sharp once the zooming has stopped.
    clearTimeout(this.sharpTimer);
    this.sharpTimer = window.setTimeout(() => this.draw(true), 140);
    this.savePlaceSoon();
  }

  private wheel(e: WheelEvent): void {
    if (!(e.ctrlKey || e.metaKey) || !e.deltaY) return;
    e.preventDefault();
    const factor = Math.pow(1.1, -Math.max(-3, Math.min(3, e.deltaY / 100)));
    this.setZoom(this.scale * factor, { x: e.clientX, y: e.clientY });
  }

  private resized(): void {
    if (!this.divs.length || !this.el.clientWidth) return;
    if (typeof this.zoom === "number") {
      this.drawSoon();
      return;
    }
    const at = this.anchor();
    const was = this.scale;
    this.layout(null);
    if (this.scale === was) return;
    this.restore(at);
    this.zoomed();
  }

  // --- layout ---------------------------------------------------------------------------

  private rotation(page: PDFPageProxy): number {
    return (page.rotate + this.turns * 90) % 360;
  }

  private turned(s: Size): Size {
    return this.turns % 2 ? { w: s.h, h: s.w } : s;
  }

  /** Each page's size in points, as variables: the stylesheet multiplies by the scale. */
  private applySizes(only?: number[]): void {
    const set = (i: number): void => {
      const s = this.turned(this.sizes[i]);
      this.divs[i].style.setProperty("--w", String(s.w));
      this.divs[i].style.setProperty("--h", String(s.h));
    };
    if (only) only.forEach(set);
    else this.divs.forEach((_, i) => set(i));
  }

  /** Work out the scale for the zoom and where each page is. `keep`: the place to stay at. */
  private layout(keep: Anchor | null): void {
    this.scale = this.scaleFor(this.zoom);
    const k = this.scale * CSS_UNITS;
    this.pagesEl.style.setProperty("--k", String(k));
    this.heights = this.sizes.map((s) => this.turned(s).h * k);
    this.tops = pageTops(this.heights, GAP);
    if (keep) this.restore(keep);
  }

  private scaleFor(zoom: PdfZoom): number {
    if (typeof zoom === "number") return zoom;
    const w = Math.max(50, this.el.clientWidth - 2 * GAP);
    const hh = Math.max(50, this.el.clientHeight - 2 * GAP);
    const cur = this.turned(this.sizes[this.current] ?? this.sizes[0]);
    let widest = 0;
    for (const s of this.sizes) widest = Math.max(widest, this.turned(s).w);
    const fit = zoom === "width" ? w / (widest * CSS_UNITS) : Math.min(w / (cur.w * CSS_UNITS), hh / (cur.h * CSS_UNITS));
    return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.floor(fit * 1000) / 1000));
  }

  /** The page (0-based) at a height in the scroll, by the real layout. */
  private pageUnder(y: number): number {
    let i = pageAt(this.tops, y);
    // The sums can be a pixel out over hundreds of pages: ask the page itself.
    while (i > 0 && this.divs[i].offsetTop > y) i--;
    while (i < this.divs.length - 1 && this.divs[i + 1].offsetTop <= y) i++;
    return i;
  }

  private anchor(): Anchor {
    if (!this.divs.length) return { page: 0, offset: 0 };
    const page = this.pageUnder(this.el.scrollTop + GAP);
    const div = this.divs[page];
    return { page, offset: Math.max(0, (this.el.scrollTop - div.offsetTop) / Math.max(1, div.offsetHeight)) };
  }

  private restore(a: Anchor): void {
    const div = this.divs[Math.min(this.divs.length - 1, Math.max(0, a.page))];
    if (!div) return;
    this.el.scrollTop = div.offsetTop + a.offset * div.offsetHeight - (a.offset === 0 ? GAP : 0);
    this.drawSoon();
  }

  /** Read every page's real size in the background; pages that differ from the first are resized where they stand. */
  private async learnSizes(): Promise<void> {
    const doc = this.doc;
    if (!doc) return;
    let changed: number[] = [];
    const apply = (): void => {
      if (!changed.length || this.destroyed) return;
      const at = this.anchor();
      this.applySizes(changed);
      this.layout(at);
      changed = [];
    };
    for (let i = 1; i < doc.numPages; i++) {
      if (this.destroyed) return;
      try {
        const s = sizeOf(await this.page(i));
        if (s.w !== this.sizes[i].w || s.h !== this.sizes[i].h) {
          this.sizes[i] = s;
          changed.push(i);
        }
      } catch {
        /* a damaged page keeps the first page's size */
      }
      if (i % 64 === 0) {
        apply();
        await new Promise((r) => setTimeout(r)); // let scrolling and drawing in
      }
    }
    apply();
  }

  private page(i: number): Promise<PDFPageProxy> {
    let p = this.pages.get(i);
    if (!p) {
      p = this.doc!.getPage(i + 1);
      this.pages.set(i, p);
    }
    return p;
  }

  // --- drawing --------------------------------------------------------------------------

  private drawSoon(): void {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.draw();
    });
  }

  /** Draw the pages in view (and one either side); `sharp`: redraw any that are stretched from another zoom. */
  private draw(sharp = false): void {
    if (!this.divs.length || this.destroyed || !this.el.clientHeight) return;
    const top = this.el.scrollTop;
    const { first, last } = pagesInView(this.tops, this.heights, top, top + this.el.clientHeight);
    const k = this.scale * CSS_UNITS;
    for (let i = first; i <= last; i++) this.ensure(i, k, sharp);
    if (last + 1 < this.divs.length) this.ensure(last + 1, k, false);
    if (first > 0) this.ensure(first - 1, k, false);
    this.evict(first, last);
    // The page a third of the way down the view is the one "on".
    const on = this.pageUnder(top + Math.min(this.el.clientHeight / 3, 200));
    if (on !== this.current || sharp) {
      this.current = on;
      this.host.onPage(on + 1, this.divs.length);
    }
    this.savePlaceSoon();
  }

  private ensure(i: number, k: number, sharp: boolean): void {
    let v = this.views.get(i);
    if (!v) {
      const holder = h("div", { class: "pdf-canvas" });
      const textDiv = h("div", { class: "textLayer" });
      const linksDiv = h("div", { class: "pdf-links" });
      const hitsDiv = h("div", { class: "pdf-hits" });
      this.divs[i].replaceChildren(holder, hitsDiv, textDiv, linksDiv);
      v = { div: this.divs[i], holder, textDiv, linksDiv, hitsDiv, drawn: 0, drawing: 0, task: null, text: null, token: 0, failed: false };
      this.views.set(i, v);
    }
    if (v.failed || v.drawing === k || v.drawn === k) return;
    // Stretched from another zoom: fine while zooming, redrawn when asked to be sharp (or never drawn at all).
    if (v.drawn && !sharp && !v.drawing) return;
    void this.render(i, v, k);
  }

  private async render(i: number, v: PageView, k: number): Promise<void> {
    v.task?.cancel();
    const token = ++v.token;
    const epoch = this.epoch;
    v.drawing = k;
    try {
      const page = await this.page(i);
      if (token !== v.token || epoch !== this.epoch) return;
      const rotation = this.rotation(page);
      const at1 = page.getViewport({ scale: 1, rotation });
      let out = k * (window.devicePixelRatio || 1);
      const pixels = at1.width * at1.height * out * out;
      if (pixels > MAX_CANVAS_PIXELS) out *= Math.sqrt(MAX_CANVAS_PIXELS / pixels);
      const viewport = page.getViewport({ scale: out, rotation });
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      const task = page.render({ canvas, viewport });
      v.task = task;
      await task.promise;
      if (token !== v.token || epoch !== this.epoch) return;
      v.task = null;
      v.drawn = k;
      v.drawing = 0;
      v.holder.replaceChildren(canvas); // the stretched one is swapped for the sharp one in one go
      if (!v.text) await this.addText(i, v, page, rotation);
    } catch (err) {
      if (token !== v.token || epoch !== this.epoch || err instanceof pdfjs.RenderingCancelledException) return;
      v.task = null;
      v.drawing = 0;
      v.failed = true;
      v.holder.replaceChildren(h("p", { class: "pdf-page-error" }, "This page couldn't be drawn."));
    }
  }

  /** The page's text as a transparent layer (select, copy, find), and its links. Both scale with the page. */
  private async addText(i: number, v: PageView, page: PDFPageProxy, rotation: number): Promise<void> {
    const epoch = this.epoch;
    const viewport = page.getViewport({ scale: this.scale * CSS_UNITS, rotation });
    const content = await page.getTextContent();
    if (epoch !== this.epoch || this.views.get(i) !== v || v.text) return;
    const layer = new pdfjs.TextLayer({ textContentSource: content, container: v.textDiv, viewport });
    v.text = layer;
    await layer.render();
    if (epoch !== this.epoch || this.views.get(i) !== v) return;
    if (!this.texts.has(i)) this.texts.set(i, Promise.resolve(textOf(content.items)));
    this.drawHits(i);
    const annotations = (await page.getAnnotations()) as { subtype?: string; rect?: number[]; dest?: unknown; url?: string }[];
    if (epoch !== this.epoch || this.views.get(i) !== v) return;
    const links: HTMLElement[] = [];
    annotations.forEach((a) => {
      if (a.subtype !== "Link" || !a.rect || (!a.dest && !a.url)) return;
      const [x1, y1] = viewport.convertToViewportPoint(a.rect[0], a.rect[1]) as number[];
      const [x2, y2] = viewport.convertToViewportPoint(a.rect[2], a.rect[3]) as number[];
      const pct = (n: number, of: number): string => `${(n / of) * 100}%`;
      const link = h("a", {
        class: "pdf-link",
        role: "link",
        tabindex: "-1",
        title: a.url ?? undefined,
        style: `left:${pct(Math.min(x1, x2), viewport.width)};top:${pct(Math.min(y1, y2), viewport.height)};width:${pct(Math.abs(x2 - x1), viewport.width)};height:${pct(Math.abs(y2 - y1), viewport.height)}`,
      });
      linkTargets.set(link, a.url ? { url: a.url } : { dest: a.dest });
      links.push(link);
    });
    v.linksDiv.replaceChildren(...links);
  }

  private linkClicked(e: MouseEvent): void {
    const link = (e.target as Element).closest<HTMLElement>(".pdf-link");
    const to = link ? linkTargets.get(link) : undefined;
    if (!to) return;
    e.preventDefault();
    // The app window opens other sites in the default browser, like links in notes.
    if ("url" in to) window.open(to.url, "_blank", "noopener,noreferrer");
    else void this.goToDest(to.dest);
  }

  /** Give back the canvases of pages far from the view. */
  private evict(first: number, last: number): void {
    if (this.views.size <= KEEP_DRAWN) return;
    const far = [...this.views.keys()].filter((i) => i < first - 1 || i > last + 1).sort((a, b) => Math.abs(b - this.current) - Math.abs(a - this.current));
    for (const i of far) {
      if (this.views.size <= KEEP_DRAWN) break;
      const v = this.views.get(i)!;
      v.task?.cancel();
      v.token++;
      this.clearView(i, v);
      this.views.delete(i);
      void this.pages.get(i)?.then((p) => p.cleanup());
    }
  }

  private clearView(i: number, v: PageView): void {
    v.text?.cancel();
    const canvas = v.holder.querySelector("canvas");
    if (canvas) canvas.width = canvas.height = 0; // let go of its memory now, not when it's collected
    this.divs[i].replaceChildren();
  }

  private savePlaceSoon(): void {
    clearTimeout(this.placeTimer);
    this.placeTimer = window.setTimeout(() => this.savePlace(), 400);
  }

  /** Tell the host where the document is now (it remembers it for next time). */
  savePlace(): void {
    clearTimeout(this.placeTimer);
    // Hidden (another tab, another mode): its scroll position can't be read, and it was saved when it last moved.
    if (this.destroyed || !this.divs.length || !this.el.clientHeight) return;
    const a = this.anchor();
    this.host.onPlace({ page: a.page + 1, offset: Math.min(1, Math.max(0, a.offset)), zoom: this.zoom, turns: this.turns });
  }

  // --- find -----------------------------------------------------------------------------

  /**
   * Find text. A new query searches from the page in view onwards (and round to
   * the start); the same query again steps to the next match, or the previous.
   */
  find(query: string, matchCase: boolean, dir: 1 | -1 = 1): void {
    const q = cleanQuery(query);
    if (!this.doc) return;
    if (!q) return this.clearFind();
    if (q === this.query && matchCase === this.matchCase) return this.stepHit(dir);
    this.query = q;
    this.matchCase = matchCase;
    this.hits.clear();
    this.currentHit = null;
    this.reveal = null;
    for (const i of this.views.keys()) this.drawHits(i);
    void this.search(++this.findToken);
  }

  clearFind(): void {
    this.findToken++;
    this.query = "";
    this.searching = false;
    this.hits.clear();
    this.currentHit = null;
    this.reveal = null;
    for (const i of this.views.keys()) this.drawHits(i);
    this.host.onFind({ query: "", count: 0, current: 0, searching: false });
  }

  private async search(token: number): Promise<void> {
    const n = this.divs.length;
    const start = this.current;
    this.searching = true;
    this.reportFind();
    let last = performance.now();
    for (let step = 0; step < n; step++) {
      const i = (start + step) % n;
      let text: PageText;
      try {
        text = await this.pageText(i);
      } catch {
        continue;
      }
      if (token !== this.findToken) return;
      const found = findInPage(text, this.query, this.matchCase);
      if (found.length) {
        this.hits.set(i, found);
        this.drawHits(i);
        // The first one found (from here on) is where to go.
        if (!this.currentHit) this.setCurrentHit(i, 0, step > 0);
      }
      if (performance.now() - last > 120) {
        last = performance.now();
        this.reportFind();
      }
    }
    this.searching = false;
    this.reportFind();
  }

  private pageText(i: number): Promise<PageText> {
    let t = this.texts.get(i);
    if (!t) {
      t = this.page(i)
        .then((p) => p.getTextContent())
        .then((c) => textOf(c.items));
      this.texts.set(i, t);
    }
    return t;
  }

  private stepHit(dir: 1 | -1): void {
    const pages = [...this.hits.keys()].sort((a, b) => a - b);
    if (!pages.length) return;
    const cur = this.currentHit;
    if (!cur) return this.setCurrentHit(pages[0], 0, true);
    const here = this.hits.get(cur.page) ?? [];
    let page = cur.page;
    let index = cur.index + dir;
    if (index < 0 || index >= here.length) {
      const at = pages.indexOf(cur.page);
      page = pages[(at + dir + pages.length) % pages.length]; // round the document
      index = dir > 0 ? 0 : this.hits.get(page)!.length - 1;
    }
    this.setCurrentHit(page, index, true);
  }

  private setCurrentHit(page: number, index: number, record: boolean): void {
    const was = this.currentHit;
    this.currentHit = { page, index };
    this.reveal = { page, index };
    if (record && was?.page !== page) this.remember();
    if (was && was.page !== page) this.drawHits(was.page);
    // Its page may not be drawn yet: go there, and the match is brought into view when its text arrives.
    const div = this.divs[page];
    const inView = div.offsetTop < this.el.scrollTop + this.el.clientHeight && div.offsetTop + div.offsetHeight > this.el.scrollTop;
    if (!inView) this.restore({ page, offset: 0 });
    this.drawHits(page);
    this.reportFind();
  }

  private reportFind(): void {
    let count = 0;
    let current = 0;
    for (const [page, list] of [...this.hits].sort((a, b) => a[0] - b[0])) {
      if (this.currentHit && page === this.currentHit.page) current = count + this.currentHit.index + 1;
      count += list.length;
    }
    this.host.onFind({ query: this.query, count, current, searching: this.searching });
  }

  /** Mark a drawn page's matches: rectangles from the text layer's own spans, as fractions of the page so they scale with it. */
  private drawHits(i: number): void {
    const v = this.views.get(i);
    if (!v) return;
    const list = this.hits.get(i);
    if (!list?.length || !v.text) {
      v.hitsDiv.replaceChildren();
      return;
    }
    const spans = v.text.textDivs;
    const box = v.div.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const range = document.createRange();
    const marks: HTMLElement[] = [];
    let currentMark: HTMLElement | null = null;
    list.forEach((m, index) => {
      const isCurrent = this.currentHit?.page === i && this.currentHit.index === index;
      for (let item = m.from.item; item <= m.to.item; item++) {
        const node = spans[item]?.firstChild;
        if (!node || node.nodeType !== Node.TEXT_NODE) continue;
        const length = (node as Text).length;
        const a = item === m.from.item ? Math.min(m.from.offset, length) : 0;
        const b = item === m.to.item ? Math.min(m.to.offset, length) : length;
        if (b <= a) continue;
        range.setStart(node, a);
        range.setEnd(node, b);
        for (const r of range.getClientRects()) {
          const mark = h("div", {
            class: `pdf-hit${isCurrent ? " current" : ""}`,
            style: `left:${((r.left - box.left) / box.width) * 100}%;top:${((r.top - box.top) / box.height) * 100}%;width:${(r.width / box.width) * 100}%;height:${(r.height / box.height) * 100}%`,
          });
          marks.push(mark);
          if (isCurrent) currentMark ??= mark;
        }
      }
    });
    v.hitsDiv.replaceChildren(...marks);
    if (currentMark && this.reveal?.page === i) {
      this.reveal = null;
      // Into view with some room above, unless it already is.
      const r = (currentMark as HTMLElement).getBoundingClientRect();
      const view = this.el.getBoundingClientRect();
      if (r.top < view.top + 20 || r.bottom > view.bottom - 20) this.el.scrollTop += r.top - view.top - view.height / 3;
      if (r.left < view.left || r.right > view.right) this.el.scrollLeft += r.left - view.left - view.width / 3;
    }
  }

  // --- the start page's picture of this document ----------------------------------------

  /** The first page, small, for "Frequently read". */
  async firstPage(): Promise<{ blob: Blob; w: number; h: number } | null> {
    try {
      const page = await this.page(0);
      const at1 = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: THUMB_PX / Math.max(at1.width, at1.height) });
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      await page.render({ canvas, viewport }).promise;
      const blob = await canvasBlob(canvas);
      return blob ? { blob, w: canvas.width, h: canvas.height } : null;
    } catch {
      return null;
    }
  }
}

/** Where each link on a drawn page goes. */
const linkTargets = new WeakMap<HTMLElement, { url: string } | { dest: unknown }>();

function sizeOf(page: PDFPageProxy): Size {
  const vp = page.getViewport({ scale: 1 });
  return { w: vp.width, h: vp.height };
}

function textOf(items: readonly unknown[]): PageText {
  const out: PageText = { items: [], eol: [] };
  for (const it of items as { str?: string; hasEOL?: boolean }[]) {
    if (it.str === undefined) continue; // marked-content markers: the text layer skips them too
    out.items.push(it.str);
    out.eol.push(it.hasEOL === true);
  }
  return out;
}

/** Why a document didn't open, in words. */
function explain(err: unknown): string {
  const e = err as { name?: string; message?: string; status?: number };
  if (e?.name === "PasswordException") return "This PDF needs its password.";
  if (e?.name === "InvalidPDFException") return "This file isn't a PDF Notes can read (it may be damaged).";
  if (e?.name === "ResponseException" || e?.name === "MissingPDFException") return e.status === 404 ? "That file is gone." : "The file couldn't be read.";
  return e?.message ? `This PDF couldn't be opened: ${e.message}` : "This PDF couldn't be opened.";
}
