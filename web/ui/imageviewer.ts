// The image viewer add-on (Appearance → Image viewer; loaded on demand, so off
// costs nothing). Clicking a picture in a note opens it over the whole app
// window. Holding the left button zooms in where the pointer is, and moving the
// pointer travels across the picture; letting go returns to the fitted view.
// Esc closes. Arrow keys, the wheel and the side buttons step through the
// note's other pictures.
//
// Speed: the picture is sized by layout only when the scale changes (press and
// release), so the browser resamples it properly; moving it while held is a
// transform alone, once per frame.

import type { NoteImage } from "../editor/images.ts";
import { h, icons } from "./dom.ts";
import { centred, fitScale, stepIndex, zoomOffset, zoomScale, type Size } from "./imagezoom.ts";

const WHEEL_GAP_MS = 110;

export class ImageViewer {
  readonly el: HTMLElement;
  private readonly img: HTMLImageElement;
  private readonly missing: HTMLElement;
  private readonly count: HTMLElement;
  private readonly prev: HTMLButtonElement;
  private readonly next: HTMLButtonElement;
  private readonly onClosed: () => void;
  private items: NoteImage[] = [];
  private index = 0;
  private natural: Size | null = null;
  private view: Size = { w: 0, h: 0 };
  private held = false;
  private pointerId = -1;
  private px = 0;
  private py = 0;
  private frame = 0;
  private scale = 0;
  /** Bumped on every picture change, so a slow one can't land over a later one. */
  private token = 0;
  private lastWheel = 0;
  private warm: HTMLImageElement[] = [];
  private readonly onResize = (): void => this.measure();

  constructor(onClosed: () => void) {
    this.onClosed = onClosed;
    this.img = h("img", { class: "iv-img", draggable: "false", hidden: true });
    this.missing = h("p", { class: "iv-missing", hidden: true }, "Image not found");
    this.count = h("span", { class: "iv-count", hidden: true });
    this.prev = h("button", { class: "iv-btn iv-prev", type: "button", title: "Previous image (←)", "aria-label": "Previous image", html: icons.chevronDown, onclick: () => this.step(-1) });
    this.next = h("button", { class: "iv-btn iv-next", type: "button", title: "Next image (→)", "aria-label": "Next image", html: icons.chevronDown, onclick: () => this.step(1) });
    const close = h("button", { class: "iv-btn iv-close", type: "button", title: "Close (Esc)", "aria-label": "Close", html: icons.close, onclick: () => this.close() });
    this.el = h("div", { class: "image-viewer", role: "dialog", "aria-modal": "true", "aria-label": "Image viewer", tabindex: "-1", hidden: true }, this.img, this.missing, this.prev, this.next, close, this.count);
    this.el.addEventListener("pointerdown", (e) => this.press(e));
    this.el.addEventListener("pointermove", (e) => this.move(e));
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const) this.el.addEventListener(type, (e) => this.release(e));
    this.el.addEventListener("wheel", (e) => this.wheel(e), { passive: false });
    this.el.addEventListener("contextmenu", (e) => e.preventDefault());
    this.el.addEventListener("dragstart", (e) => e.preventDefault());
    document.body.append(this.el);
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  /** Open on a picture shown in a note, with the note's other pictures either side (from imagesAround). */
  openFromImage(clicked: HTMLImageElement, around: { list: NoteImage[]; index: number }): void {
    // The clicked picture is already loaded, so it shows at once at its own size.
    const known = clicked.complete && clicked.naturalWidth > 0 ? { w: clicked.naturalWidth, h: clicked.naturalHeight } : undefined;
    this.open(around.list, around.index, known);
  }

  open(items: NoteImage[], index: number, known?: Size): void {
    if (!items.length) return;
    this.items = items;
    this.el.dataset.dark = document.documentElement.style.colorScheme === "dark" ? "on" : "off";
    this.el.hidden = false;
    this.measure();
    window.addEventListener("resize", this.onResize);
    this.show(stepIndex(index, 0, items.length), known);
    this.el.focus({ preventScroll: true });
  }

  close(): void {
    if (!this.isOpen) return;
    this.token++;
    this.held = false;
    this.el.classList.remove("held");
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    window.removeEventListener("resize", this.onResize);
    this.el.hidden = true;
    // Let go of the pictures: nothing is kept decoded while the viewer is shut.
    this.img.hidden = true;
    this.img.removeAttribute("src");
    this.natural = null;
    this.items = [];
    this.warm = [];
    this.onClosed();
  }

  /** A key pressed while open. True when the viewer used it. */
  key(e: KeyboardEvent): boolean {
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    switch (e.key) {
      case "Escape":
        this.close();
        return true;
      case "ArrowRight":
      case "ArrowDown":
      case "PageDown":
      case " ":
        this.step(1);
        return true;
      case "ArrowLeft":
      case "ArrowUp":
      case "PageUp":
      case "Backspace":
        this.step(-1);
        return true;
      case "Home":
        this.step(-this.items.length);
        return true;
      case "End":
        this.step(this.items.length);
        return true;
    }
    return false;
  }

  dispose(): void {
    this.close();
    this.el.remove();
  }

  private step(by: number): void {
    const to = stepIndex(this.index, by, this.items.length);
    if (to !== this.index) this.show(to);
  }

  private show(index: number, known?: Size): void {
    this.index = index;
    const item = this.items[index];
    const token = ++this.token;
    this.drop();
    const many = this.items.length > 1;
    this.count.hidden = !many;
    this.count.textContent = `${index + 1} / ${this.items.length}`;
    this.prev.hidden = this.next.hidden = !many;
    this.prev.disabled = index === 0;
    this.next.disabled = index === this.items.length - 1;
    const put = (size: Size): void => {
      this.natural = size;
      this.missing.hidden = true;
      this.img.src = item.url;
      this.img.alt = item.alt;
      this.img.hidden = false;
      this.scale = 0;
      this.layout();
    };
    if (known) put(known);
    else {
      // Decode off screen first: the picture before stays up until this one is ready (no flash).
      const loading = new Image();
      loading.src = item.url;
      loading.decode().then(
        () => token === this.token && put({ w: loading.naturalWidth, h: loading.naturalHeight }),
        () => {
          if (token !== this.token) return;
          this.natural = null;
          this.img.hidden = true;
          this.missing.hidden = false;
        },
      );
    }
    // The pictures either side, so stepping is immediate.
    this.warm = [index - 1, index + 1]
      .filter((i) => i >= 0 && i < this.items.length)
      .map((i) => {
        const w = new Image();
        w.src = this.items[i].url;
        return w;
      });
  }

  private measure(): void {
    this.view = { w: this.el.clientWidth, h: this.el.clientHeight };
    this.scale = 0;
    this.layout();
  }

  /** Size (only when the scale changed) and place the picture. */
  private layout(): void {
    this.frame = 0;
    const n = this.natural;
    if (!n) return;
    const fit = fitScale(n, this.view);
    const scale = this.held ? zoomScale(fit) : fit;
    if (scale !== this.scale) {
      this.scale = scale;
      this.img.style.width = `${n.w * scale}px`;
      this.img.style.height = `${n.h * scale}px`;
    }
    const fx = centred(n.w, fit, this.view.w);
    const fy = centred(n.h, fit, this.view.h);
    const x = this.held ? zoomOffset(this.px, fx, fit, scale, n.w, this.view.w) : fx;
    const y = this.held ? zoomOffset(this.py, fy, fit, scale, n.h, this.view.h) : fy;
    this.img.style.transform = `translate3d(${Math.round(x)}px,${Math.round(y)}px,0)`;
  }

  private press(e: PointerEvent): void {
    if (e.button !== 0 || this.held || !this.natural || (e.target as Element).closest("button")) return;
    e.preventDefault();
    this.el.focus({ preventScroll: true });
    this.held = true;
    this.pointerId = e.pointerId;
    this.px = e.clientX;
    this.py = e.clientY;
    try {
      this.el.setPointerCapture(e.pointerId);
    } catch {
      // No capture (the pointer has already gone): moves over the viewer still arrive.
    }
    this.el.classList.add("held");
    this.layout();
  }

  private move(e: PointerEvent): void {
    if (!this.held || e.pointerId !== this.pointerId) return;
    this.px = e.clientX;
    this.py = e.clientY;
    this.frame ||= requestAnimationFrame(() => this.layout());
  }

  private release(e: PointerEvent): void {
    if (e.pointerId === this.pointerId) this.drop();
  }

  /** Back to the fitted view. */
  private drop(): void {
    if (!this.held) return;
    this.held = false;
    this.el.classList.remove("held");
    cancelAnimationFrame(this.frame);
    this.layout();
  }

  private wheel(e: WheelEvent): void {
    e.preventDefault();
    const d = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    // One picture per notch; a touchpad's stream of small moves doesn't race through them.
    if (this.held || Math.abs(d) < 4 || e.timeStamp - this.lastWheel < WHEEL_GAP_MS) return;
    this.lastWheel = e.timeStamp;
    this.step(d > 0 ? 1 : -1);
  }
}
