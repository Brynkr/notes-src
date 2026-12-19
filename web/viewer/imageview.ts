// The image viewer mode's full-window view: one picture over the whole app
// window, the next already decoded. Modelled on FastStone Image Viewer:
//   wheel, arrows, Space/Backspace, PgUp/PgDn   next and previous picture
//   hold the left button                         zoom in where the pointer is; let go to fit again
//   Ctrl+wheel, + and -                          zoom; then drag (or the arrows) to move around
//   / or B fit · * or A actual size · L and R turn · S slideshow · I details · F full screen
//   move to the top edge for the film strip, the bottom edge for the buttons, the right edge for details
//   Esc or Enter                                 back to the thumbnails
//
// Speed: the pictures either side are fetched and decoded while this one is
// looked at, so a step is a swap of two elements. Sizing is by layout (the
// browser resamples properly); moving is a transform alone, once per frame.

import { fileName, formatBytes } from "../../shared/viewer.ts";
import { viewerBlob } from "./files.ts";
import { viewerIcons } from "./icons.ts";
import { h, icons, toast } from "../ui/dom.ts";
import { centred, fitScale, stepIndex, zoomOffset, zoomScale, type Size } from "../ui/imagezoom.ts";
import { canPan, clampOffset, MAX_SCALE, MIN_SCALE, turned, wheelZoom, zoomAt, zoomStop } from "./imagemath.ts";
import { thumbnails } from "./thumbs.ts";

export interface Picture {
  name: string;
  path: string;
  size: number;
  mtimeMs: number;
}

const WHEEL_GAP_MS = 90;
const SLIDESHOW_MS = 3000;
/** Decoded pictures kept: this one, two ahead, and the ones just left. */
const KEPT = 7;
const FILM_EACH_SIDE = 24;
const PAN_STEP = 90;

interface Entry {
  img: HTMLImageElement;
  url: string;
  /** null while loading; then whether it decoded. */
  ok: boolean | null;
  ready: Promise<boolean>;
}

/** Pictures fetched and decoded, newest use last. */
class PictureCache {
  private readonly map = new Map<string, Entry>();

  get(p: Picture): Entry {
    const key = `${p.path}\n${p.mtimeMs}`;
    const hit = this.map.get(key);
    if (hit) {
      this.map.delete(key);
      this.map.set(key, hit);
      return hit;
    }
    // decoding=sync: once decoded it is drawn in the frame it is put in, never a blank first.
    const img = h("img", { class: "ivm-img", draggable: "false", alt: "", decoding: "sync" });
    const entry: Entry = { img, url: "", ok: null, ready: Promise.resolve(false) };
    entry.ready = viewerBlob(p.path)
      .then(async (blob) => {
        entry.url = URL.createObjectURL(blob);
        img.src = entry.url;
        await img.decode();
        return true;
      })
      .catch(() => false)
      .then((ok) => (entry.ok = ok));
    this.map.set(key, entry);
    while (this.map.size > KEPT) {
      const [oldest, e] = this.map.entries().next().value as [string, Entry];
      this.map.delete(oldest);
      this.drop(e);
    }
    return entry;
  }

  clear(): void {
    for (const e of this.map.values()) this.drop(e);
    this.map.clear();
  }

  private drop(e: Entry): void {
    // Still loading: let go of its address when it lands.
    void e.ready.then(() => {
      e.img.removeAttribute("src");
      if (e.url) URL.revokeObjectURL(e.url);
    });
  }
}

export class PictureView {
  readonly el: HTMLElement;
  private readonly stage: HTMLElement;
  private readonly missing: HTMLElement;
  private readonly film: HTMLElement;
  private readonly tools: HTMLElement;
  private readonly caption: HTMLElement;
  private readonly zoomLabel: HTMLElement;
  private readonly info: HTMLElement;
  private readonly slideBtn: HTMLButtonElement;
  private readonly infoBtn: HTMLButtonElement;
  private readonly cache = new PictureCache();
  private readonly onClosed: (index: number) => void;
  private files: Picture[] = [];
  private index = 0;
  private img: HTMLImageElement | null = null;
  /** The picture's size at actual size (one picture pixel per screen pixel), in CSS pixels. */
  private base: Size = { w: 1, h: 1 };
  private view: Size = { w: 0, h: 0 };
  private turns = 0;
  /** Fitted to the window (and refitted when the window changes) until a zoom says otherwise. */
  private fitted = true;
  private scale = 1;
  private x = 0;
  private y = 0;
  /** Bumped on every picture change, so a slow one can't land over a later one. */
  private token = 0;
  private lastStep = 1;
  private lastWheel = 0;
  private busyTimer = 0;
  private slideTimer = 0;
  private peekTimer = 0;
  private filmStale = true;
  // Pointer: holding zooms in (fitted), or drags the picture (zoomed).
  private pointerId = -1;
  private held = false;
  private dragging: { px: number; py: number; x: number; y: number } | null = null;
  private px = 0;
  private py = 0;
  private frame = 0;
  private readonly onResize = (): void => this.measure();

  constructor(onClosed: (index: number) => void) {
    this.onClosed = onClosed;
    this.stage = h("div", { class: "ivm-stage" });
    this.missing = h("p", { class: "ivm-missing", hidden: true }, "This picture can't be shown.");
    this.film = h("div", { class: "ivm-film", role: "listbox", "aria-label": "Pictures in this folder" });
    this.film.addEventListener("click", (e) => {
      const i = (e.target as Element).closest<HTMLElement>("[data-i]")?.dataset.i;
      if (i !== undefined) this.go(Number(i));
    });
    this.caption = h("span", { class: "ivm-caption" });
    this.zoomLabel = h("span", { class: "ivm-zoom" });
    const btn = (label: string, keys: string, icon: string, run: () => void, cls = ""): HTMLButtonElement =>
      h("button", { class: `ivm-btn ${cls}`, type: "button", title: `${label} (${keys})`, "aria-label": label, html: icon, onclick: run });
    this.slideBtn = btn("Slideshow", "S", viewerIcons.play, () => this.toggleSlideshow());
    this.infoBtn = btn("Details", "I", viewerIcons.info, () => this.toggleInfo());
    const actual = h("button", { class: "ivm-btn ivm-btn-text", type: "button", title: "Actual size (* or A)", "aria-label": "Actual size", onclick: () => this.actualSize() }, "1:1");
    this.tools = h(
      "div",
      { class: "ivm-tools", role: "toolbar", "aria-label": "Picture" },
      this.caption,
      h("span", { class: "spacer" }),
      btn("Previous picture", "←", icons.chevronDown, () => this.step(-1), "ivm-prev"),
      btn("Next picture", "→", icons.chevronDown, () => this.step(1), "ivm-next"),
      h("span", { class: "ivm-sep" }),
      btn("Zoom out", "−", icons.minus, () => this.zoomBy(-1)),
      this.zoomLabel,
      btn("Zoom in", "+", icons.plus, () => this.zoomBy(1)),
      btn("Fit the window", "/ or B", viewerIcons.fitPage, () => this.fit()),
      actual,
      h("span", { class: "ivm-sep" }),
      btn("Turn left", "L", viewerIcons.rotate, () => this.turn(-1), "ivm-turn-left"),
      btn("Turn right", "R", viewerIcons.rotate, () => this.turn(1)),
      h("span", { class: "ivm-sep" }),
      this.slideBtn,
      this.infoBtn,
      btn("Full screen", "F", viewerIcons.fullscreen, () => this.toggleFullscreen()),
      btn("Back to the thumbnails", "Esc", icons.close, () => this.close()),
    );
    this.info = h("div", { class: "ivm-details", "aria-label": "Details" });
    this.el = h(
      "div",
      { class: "ivm-view viewer-layer", role: "dialog", "aria-modal": "true", "aria-label": "Picture", tabindex: "-1", hidden: true },
      this.stage,
      this.missing,
      // The edges: each zone shows the panel after it while the pointer is over either (the stylesheet does it).
      h("div", { class: "ivm-edge ivm-edge-top", onpointerenter: () => this.drawFilm() }),
      this.film,
      h("div", { class: "ivm-edge ivm-edge-bottom" }),
      this.tools,
      h("div", { class: "ivm-edge ivm-edge-right" }),
      this.info,
    );
    this.stage.addEventListener("pointerdown", (e) => this.press(e));
    this.stage.addEventListener("pointermove", (e) => this.move(e));
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const) this.stage.addEventListener(type, (e) => this.release(e));
    this.el.addEventListener("wheel", (e) => this.wheel(e), { passive: false });
    this.el.addEventListener("contextmenu", (e) => e.preventDefault());
    this.el.addEventListener("dragstart", (e) => e.preventDefault());
    // The mouse's side buttons step too.
    this.el.addEventListener("mouseup", (e) => {
      if (e.button !== 3 && e.button !== 4) return;
      e.preventDefault();
      e.stopPropagation();
      this.step(e.button === 3 ? -1 : 1);
    });
    document.body.append(this.el);
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  open(files: Picture[], index: number): void {
    if (!files.length) return;
    this.files = files;
    this.el.dataset.dark = document.documentElement.style.colorScheme === "dark" ? "on" : "off";
    this.el.hidden = false;
    this.measure();
    window.addEventListener("resize", this.onResize);
    this.filmStale = true;
    this.show(stepIndex(index, 0, files.length));
    this.el.focus({ preventScroll: true });
    // The buttons show for a moment, so it's clear where they are.
    this.el.classList.add("peek");
    clearTimeout(this.peekTimer);
    this.peekTimer = window.setTimeout(() => this.el.classList.remove("peek"), 2200);
  }

  close(): void {
    if (!this.isOpen) return;
    this.stopSlideshow();
    if (document.fullscreenElement === this.el) void document.exitFullscreen().catch(() => undefined);
    window.removeEventListener("resize", this.onResize);
    clearTimeout(this.busyTimer);
    clearTimeout(this.peekTimer);
    cancelAnimationFrame(this.frame);
    this.token++;
    this.el.hidden = true;
    this.el.classList.remove("busy", "held", "dragging", "peek");
    this.stage.replaceChildren();
    this.img = null;
    this.cache.clear();
    this.onClosed(this.index);
  }

  /** A key while the view is open. Everything is the view's, except the browser's own keys. */
  key(e: KeyboardEvent): boolean {
    if (/^F(5|11|12)$/.test(e.key) || ((e.ctrlKey || e.metaKey) && /^[ri]$/i.test(e.key))) return false;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "c") {
      void this.copy();
      return true;
    }
    if (mod || e.altKey) return true;
    const zoomed = !this.fitted && canPan(this.box(), this.scale, this.view);
    switch (e.key) {
      case "Escape":
        if (this.slideTimer) this.stopSlideshow();
        else this.close();
        break;
      case "Enter":
        this.close();
        break;
      case "ArrowRight":
      case "ArrowLeft":
      case "ArrowUp":
      case "ArrowDown": {
        const dx = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
        const dy = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
        // Zoomed in: the arrows move around the picture. Fitted: they step through the folder.
        if (zoomed) this.panBy(-dx * PAN_STEP, -dy * PAN_STEP);
        else this.step(dx || dy);
        break;
      }
      case "PageDown":
      case " ":
        this.step(1);
        break;
      case "PageUp":
      case "Backspace":
        this.step(-1);
        break;
      case "Home":
        this.go(0);
        break;
      case "End":
        this.go(this.files.length - 1);
        break;
      case "+":
      case "=":
        this.zoomBy(1);
        break;
      case "-":
      case "_":
        this.zoomBy(-1);
        break;
      case "/":
      case "0":
      case "b":
      case "B":
        this.fit();
        break;
      case "*":
      case "1":
      case "a":
      case "A":
        this.actualSize();
        break;
      case "l":
      case "L":
        this.turn(-1);
        break;
      case "r":
      case "R":
        this.turn(1);
        break;
      case "s":
      case "S":
        this.toggleSlideshow();
        break;
      case "i":
      case "I":
        this.toggleInfo();
        break;
      case "f":
      case "F":
        this.toggleFullscreen();
        break;
    }
    return true;
  }

  // --- which picture -----------------------------------------------------------

  private step(by: number): void {
    const to = stepIndex(this.index, by, this.files.length);
    if (to === this.index) return;
    this.lastStep = by < 0 ? -1 : 1;
    this.show(to);
  }

  private go(index: number): void {
    const to = stepIndex(index, 0, this.files.length);
    if (to === this.index) return;
    this.lastStep = to < this.index ? -1 : 1;
    this.show(to);
  }

  private show(index: number): void {
    this.index = index;
    const token = ++this.token;
    const entry = this.cache.get(this.files[index]);
    this.drawCaption();
    this.filmStale = true;
    if (this.film.matches(":hover") || this.el.querySelector(".ivm-edge-top:hover")) this.drawFilm();
    if (this.slideTimer) this.armSlideshow();
    const land = (ok: boolean): void => {
      if (token !== this.token || !this.isOpen) return;
      clearTimeout(this.busyTimer);
      this.el.classList.remove("busy");
      this.put(ok ? entry.img : null);
      this.warm();
    };
    if (entry.ok !== null) land(entry.ok); // decoded already: this same frame
    else {
      // The picture before stays until this one is ready; say so if it takes a while.
      clearTimeout(this.busyTimer);
      this.busyTimer = window.setTimeout(() => this.el.classList.add("busy"), 250);
      void entry.ready.then(land);
    }
  }

  /** Fetch and decode the pictures likely to be asked for next: two the way we're going, one behind. */
  private warm(): void {
    for (const by of [this.lastStep, this.lastStep * 2, -this.lastStep]) {
      const i = this.index + by;
      if (i >= 0 && i < this.files.length) this.cache.get(this.files[i]);
    }
    this.cache.get(this.files[this.index]); // this one is the last to be let go
  }

  private put(img: HTMLImageElement | null): void {
    this.img = img;
    this.missing.hidden = img !== null;
    this.turns = 0;
    this.fitted = true;
    if (!img) {
      this.stage.replaceChildren();
      this.drawCaption();
      return;
    }
    // A vector picture with no size of its own gets a sensible one.
    const dpr = window.devicePixelRatio || 1;
    this.base = { w: (img.naturalWidth || 800) / dpr, h: (img.naturalHeight || 600) / dpr };
    this.place();
    this.stage.replaceChildren(img);
    this.drawCaption();
  }

  // --- size and place -----------------------------------------------------------

  /** The picture's box at actual size, on its side when turned. */
  private box(): Size {
    return turned(this.base, this.turns);
  }

  private measure(): void {
    this.view = { w: this.el.clientWidth, h: this.el.clientHeight };
    if (this.img) this.place();
  }

  /** Lay the picture out: fitted and centred, or where the zoom left it (kept inside the window). */
  private place(): void {
    const box = this.box();
    if (this.fitted) {
      this.scale = fitScale(box, this.view);
      this.x = centred(box.w, this.scale, this.view.w);
      this.y = centred(box.h, this.scale, this.view.h);
    } else {
      const at = clampOffset({ x: this.x, y: this.y }, box, this.scale, this.view);
      this.x = at.x;
      this.y = at.y;
    }
    this.apply(this.scale, this.x, this.y, true);
  }

  /** `resize`: the scale changed, so the element is sized again; otherwise only moved. */
  private apply(scale: number, x: number, y: number, resize: boolean): void {
    const img = this.img;
    if (!img) return;
    const box = this.box();
    const w = this.base.w * scale;
    const hh = this.base.h * scale;
    if (resize) {
      img.style.width = `${w}px`;
      img.style.height = `${hh}px`;
      // Far in, show the picture's own pixels rather than a blur.
      img.style.imageRendering = scale >= 4 ? "pixelated" : "";
      this.zoomLabel.textContent = `${Math.round(scale * 100)}%`;
    }
    // (x, y) is the corner of the box on screen; the element turns about its own centre.
    const cx = x + (box.w * scale) / 2;
    const cy = y + (box.h * scale) / 2;
    img.style.transform = `translate(${cx - w / 2}px, ${cy - hh / 2}px) rotate(${this.turns * 90}deg)`;
    this.el.classList.toggle("can-pan", !this.fitted && canPan(box, scale, this.view));
  }

  private zoomTo(next: number, pointer = { x: this.view.w / 2, y: this.view.h / 2 }): void {
    if (!this.img) return;
    const to = Math.min(MAX_SCALE, Math.max(MIN_SCALE, next));
    const at = zoomAt({ x: this.x, y: this.y }, this.scale, to, pointer);
    this.fitted = false;
    this.scale = to;
    this.x = at.x;
    this.y = at.y;
    this.place();
  }

  private zoomBy(dir: 1 | -1): void {
    this.zoomTo(zoomStop(this.scale, dir, fitScale(this.box(), this.view)));
  }

  private fit(): void {
    this.fitted = true;
    this.place();
  }

  private actualSize(): void {
    this.zoomTo(1);
  }

  private panBy(dx: number, dy: number): void {
    this.x += dx;
    this.y += dy;
    this.place();
  }

  private turn(by: 1 | -1): void {
    if (!this.img) return;
    this.turns = (this.turns + by + 4) % 4;
    this.fitted = true;
    this.place();
  }

  // --- pointer ------------------------------------------------------------------

  private press(e: PointerEvent): void {
    if (e.button !== 0 || !this.img || this.pointerId !== -1) return;
    e.preventDefault();
    this.pointerId = e.pointerId;
    this.stage.setPointerCapture(e.pointerId);
    this.px = e.clientX;
    this.py = e.clientY;
    this.stopSlideshow();
    if (!this.fitted && canPan(this.box(), this.scale, this.view)) {
      this.dragging = { px: e.clientX, py: e.clientY, x: this.x, y: this.y };
      this.el.classList.add("dragging");
      return;
    }
    if (!this.fitted) return;
    // Fitted: holding zooms in where the pointer is, and moving travels across the picture.
    this.held = true;
    this.el.classList.add("held");
    this.drawHeld(true);
  }

  private move(e: PointerEvent): void {
    if (e.pointerId !== this.pointerId) return;
    this.px = e.clientX;
    this.py = e.clientY;
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      if (this.held) this.drawHeld(false);
      else if (this.dragging) {
        const at = clampOffset({ x: this.dragging.x + this.px - this.dragging.px, y: this.dragging.y + this.py - this.dragging.py }, this.box(), this.scale, this.view);
        this.x = at.x;
        this.y = at.y;
        this.apply(this.scale, this.x, this.y, false);
      }
    });
  }

  private release(e: PointerEvent): void {
    if (e.pointerId !== this.pointerId) return;
    this.pointerId = -1;
    this.dragging = null;
    this.el.classList.remove("dragging");
    if (this.held) {
      this.held = false;
      this.el.classList.remove("held");
      this.place(); // back to fitted
    }
  }

  /** The picture while the button is held: zoomed, the part under the pointer staying under it. */
  private drawHeld(resize: boolean): void {
    const box = this.box();
    const zoom = zoomScale(this.scale);
    const x = zoomOffset(this.px, this.x, this.scale, zoom, box.w, this.view.w);
    const y = zoomOffset(this.py, this.y, this.scale, zoom, box.h, this.view.h);
    this.apply(zoom, x, y, resize);
  }

  private wheel(e: WheelEvent): void {
    const zooming = e.ctrlKey || e.metaKey;
    if (!zooming && (e.target as Element).closest(".ivm-film")) return; // over the film strip: it scrolls
    e.preventDefault();
    if (this.held || !e.deltaY) return;
    if (zooming) {
      this.zoomTo(this.scale * wheelZoom(e.deltaY), { x: e.clientX, y: e.clientY });
      return;
    }
    // One step per notch; a free-spinning wheel or a touchpad mustn't race through the folder.
    const now = performance.now();
    if (now - this.lastWheel < WHEEL_GAP_MS) return;
    this.lastWheel = now;
    this.stopSlideshow();
    this.step(e.deltaY > 0 ? 1 : -1);
  }

  // --- extras -------------------------------------------------------------------

  private toggleSlideshow(): void {
    if (this.slideTimer) this.stopSlideshow();
    else {
      this.slideBtn.setAttribute("aria-pressed", "true");
      this.armSlideshow();
    }
  }

  private armSlideshow(): void {
    clearTimeout(this.slideTimer);
    this.slideTimer = window.setTimeout(() => {
      // Round to the start at the end.
      if (this.index >= this.files.length - 1) this.go(0);
      else this.step(1);
    }, SLIDESHOW_MS);
  }

  private stopSlideshow(): void {
    if (!this.slideTimer) return;
    clearTimeout(this.slideTimer);
    this.slideTimer = 0;
    this.slideBtn.setAttribute("aria-pressed", "false");
  }

  private toggleInfo(): void {
    const on = !this.el.classList.contains("show-details");
    this.el.classList.toggle("show-details", on);
    this.infoBtn.setAttribute("aria-pressed", String(on));
  }

  private toggleFullscreen(): void {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else void this.el.requestFullscreen?.().catch(() => undefined); // not every window allows it: it stays filling the window
  }

  /** The picture as it is turned, onto the clipboard as a PNG. */
  private async copy(): Promise<void> {
    const img = this.img;
    if (!img) return;
    try {
      const w = img.naturalWidth || 800;
      const hh = img.naturalHeight || 600;
      const canvas = document.createElement("canvas");
      canvas.width = this.turns % 2 ? hh : w;
      canvas.height = this.turns % 2 ? w : hh;
      const ctx = canvas.getContext("2d")!;
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.rotate((this.turns * Math.PI) / 2);
      ctx.drawImage(img, -w / 2, -hh / 2, w, hh);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      if (!blob) throw new Error("no picture");
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      toast("Picture copied.", "info", [], 1500);
    } catch {
      toast("The picture couldn't be copied.", "warn");
    }
  }

  private drawCaption(): void {
    const p = this.files[this.index];
    if (!p) return;
    this.caption.textContent = `${p.name}   ${this.index + 1} / ${this.files.length}`;
    const px = this.img ? `${this.img.naturalWidth} × ${this.img.naturalHeight} pixels` : "";
    const row = (label: string, value: string): HTMLElement | null => (value ? h("div", { class: "ivm-detail" }, h("span", {}, label), h("b", {}, value)) : null);
    this.info.replaceChildren(
      ...[
        row("Name", p.name),
        row("Folder", p.path.slice(0, Math.max(0, p.path.length - fileName(p.path).length - 1)) || p.path),
        row("Size", px),
        row("File", formatBytes(p.size)),
        row("Changed", new Date(p.mtimeMs).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })),
      ].filter((r): r is HTMLElement => r !== null),
    );
  }

  /** The film strip: this picture and a couple of dozen either side, drawn when the top edge is reached. */
  private drawFilm(): void {
    if (!this.filmStale) return;
    this.filmStale = false;
    const first = Math.max(0, this.index - FILM_EACH_SIDE);
    const last = Math.min(this.files.length, this.index + FILM_EACH_SIDE + 1);
    const cells: HTMLElement[] = [];
    for (let i = first; i < last; i++) {
      const p = this.files[i];
      const img = h("img", { alt: "", draggable: "false" });
      const cell = h("button", { class: `ivm-cell${i === this.index ? " current" : ""}`, type: "button", role: "option", "aria-selected": String(i === this.index), "data-i": String(i), title: p.name }, img);
      const hit = thumbnails.peek(p);
      if (hit) img.src = hit.url;
      else void thumbnails.get(p).then((t) => t && cell.isConnected && (img.src = t.url));
      cells.push(cell);
    }
    this.film.replaceChildren(...cells);
    this.film.querySelector(".current")?.scrollIntoView({ inline: "center", block: "nearest" });
  }
}
