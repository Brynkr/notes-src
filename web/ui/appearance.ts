// Top bar (go-to-note, text zoom, Appearance button). The Appearance panel
// itself is its own chunk (appearancepanel.ts), loaded the first time it opens.

import type { AppearanceStore } from "../appearance/prefs.ts";
import type { View } from "../state/view.ts";
import { h, icons, isMac, modKey } from "./dom.ts";

const ZOOM_STEP = 0.1;

export class TopBar {
  readonly el: HTMLElement;
  private readonly zoomLabel: HTMLButtonElement;
  /** The Appearance panel, once it has loaded (main.ts closes it on Escape). */
  readonly panel = { isOpen: false, close: (): void => undefined } as { isOpen: boolean; close(): void };
  private loading: Promise<import("./appearancepanel.ts").AppearancePanel> | null = null;
  private readonly anchor: HTMLElement;
  private readonly appearanceBtn: HTMLButtonElement;
  private readonly store: AppearanceStore;

  /** Shows whether IDE mode is on. */
  readonly ideBtn: HTMLButtonElement;
  /** The image viewer and PDF viewer modes (hidden where they can't be used: over the network). */
  readonly imagesBtn: HTMLButtonElement;
  readonly pdfBtn: HTMLButtonElement;
  /** Where a viewer mode puts its own bar (the folder path, a PDF's tabs), in place of "Go to note…". */
  readonly slot: HTMLElement;
  /** IDE mode only: show/hide the minimap. */
  readonly minimapBtn: HTMLButtonElement;
  /** Performance mode on/off (same switch as Settings → Performance). */
  readonly perfBtn: HTMLButtonElement;

  constructor(
    store: AppearanceStore,
    opts: {
      goto: () => void;
      settings: () => void;
      ide: { value: boolean; set(on: boolean): void; onChange(fn: (on: boolean) => void): void };
      view: { value: View; set(view: View): void; onChange(fn: (view: View) => void): void };
    },
  ) {
    this.store = store;
    this.minimapBtn = h("button", {
      class: "icon-btn minimap-btn",
      title: "Minimap: a map of the text down the right-hand side (IDE mode)",
      "aria-label": "Minimap",
      "aria-pressed": String(store.value.minimap),
      html: icons.minimap,
      onclick: () => store.set({ minimap: !store.value.minimap }),
    });
    store.onChange((a) => this.minimapBtn.setAttribute("aria-pressed", String(a.minimap)));
    this.perfBtn = h("button", {
      class: "icon-btn perf-btn",
      title: "Performance mode: drop the heavier extras so typing stays light",
      "aria-label": "Performance mode",
      "aria-pressed": String(store.value.performance),
      html: icons.bolt,
      onclick: () => store.set({ performance: !store.value.performance }),
    });
    store.onChange((a) => this.perfBtn.setAttribute("aria-pressed", String(a.performance)));
    this.ideBtn = h("button", {
      class: "icon-btn ide-btn",
      title: "IDE mode: file tree, code highlighting, git changes",
      "aria-label": "IDE mode",
      html: icons.code,
      onclick: () => {
        // From a viewer, the button goes to IDE mode; in the editor it switches IDE mode on or off.
        if (opts.view.value !== "editor") {
          opts.view.set("editor");
          opts.ide.set(true);
        } else opts.ide.set(!opts.ide.value);
      },
    });
    const viewBtn = (view: "images" | "pdf", cls: string, label: string, title: string, icon: string): HTMLButtonElement =>
      h("button", {
        class: `icon-btn ${cls}`,
        title,
        "aria-label": label,
        hidden: true,
        html: icon,
        onclick: () => opts.view.set(opts.view.value === view ? "editor" : view),
      });
    this.imagesBtn = viewBtn("images", "images-btn", "Image viewer mode", "Image viewer: browse folders of pictures, full screen, zoom", icons.image);
    this.pdfBtn = viewBtn("pdf", "pdf-btn", "PDF viewer mode", "PDF viewer: read PDFs, bookmarks, find", icons.pdf);
    this.slot = h("div", { class: "topbar-slot", hidden: true });
    // One of the three is lit at most: none means notes.
    const gotoText = h("span", { class: "goto-text" }, "Go to note…");
    const gotoBtn = h("button", { class: "goto", onclick: () => opts.goto() }, h("span", { class: "goto-icon", html: icons.search }), gotoText, h("kbd", {}, `${isMac ? "⌘" : "Ctrl+"}P`));
    const showModes = (): void => {
      const v = opts.view.value;
      // IDE mode goes to files (notes among them): the box says so.
      const what = opts.ide.value ? "file" : "note";
      gotoText.textContent = `Go to ${what}…`;
      gotoBtn.title = `Go to a ${what} (${modKey}+P)`;
      gotoBtn.setAttribute("aria-label", `Go to a ${what}`);
      this.ideBtn.setAttribute("aria-pressed", String(v === "editor" && opts.ide.value));
      this.imagesBtn.setAttribute("aria-pressed", String(v === "images"));
      this.pdfBtn.setAttribute("aria-pressed", String(v === "pdf"));
    };
    opts.ide.onChange(showModes);
    opts.view.onChange(showModes);
    showModes();
    this.zoomLabel = h("button", {
      class: "zoom-value",
      title: `Text size: click to reset (${modKey}+0)`,
      "aria-label": "Reset text size",
      onclick: () => store.set({ zoom: 1 }),
    });
    this.appearanceBtn = h("button", {
      class: "icon-btn appearance-btn",
      title: "Appearance: themes, fonts, layout",
      "aria-label": "Appearance",
      "aria-haspopup": "dialog",
      "aria-expanded": "false",
      html: icons.palette,
      onclick: () => void this.loadPanel().then((p) => p.toggle()),
      // Fetch the panel's code as the pointer arrives, so the click opens it at once.
      onpointerenter: () => void this.loadPanel(),
    });
    this.anchor = h("div", { class: "appearance-anchor" }, this.appearanceBtn);
    this.el = h(
      "header",
      { class: "topbar" },
      gotoBtn,
      this.slot,
      h("span", { class: "spacer" }),
      h(
        "div",
        { class: "zoom", role: "group", "aria-label": "Text size" },
        h("button", { class: "icon-btn", title: `Smaller text (${modKey}+−)`, "aria-label": "Smaller text", html: icons.minus, onclick: () => store.zoomBy(-ZOOM_STEP) }),
        this.zoomLabel,
        h("button", { class: "icon-btn", title: `Larger text (${modKey}++)`, "aria-label": "Larger text", html: icons.plus, onclick: () => store.zoomBy(ZOOM_STEP) }),
      ),
      this.minimapBtn,
      this.perfBtn,
      this.ideBtn,
      this.imagesBtn,
      this.pdfBtn,
      this.anchor,
      h("button", { class: "icon-btn settings-btn", title: `Settings (${modKey}+,)`, "aria-label": "Settings", html: icons.gear, onclick: () => opts.settings() }),
    );
    store.onChange(() => this.render());
    this.render();
  }

  private loadPanel(): Promise<import("./appearancepanel.ts").AppearancePanel> {
    this.loading ??= import("./appearancepanel.ts").then(({ AppearancePanel }) => {
      const p = new AppearancePanel(this.store, () => this.appearanceBtn.focus(), available);
      p.onToggle = (open) => this.appearanceBtn.setAttribute("aria-expanded", String(open));
      this.anchor.append(p.el);
      Object.defineProperty(this.panel, "isOpen", { get: () => p.isOpen });
      this.panel.close = () => p.close();
      return p;
    });
    return this.loading;
  }

  private render(): void {
    this.zoomLabel.textContent = `${Math.round(this.store.value.zoom * 100)}%`;
  }
}

/** Which add-ons can be used here (desktop only; set from /api/info at start-up). */
export interface Available {
  music: boolean;
  /** The music keys can be made system-wide here (Windows). */
  globalKeys: boolean;
  podcasts: boolean;
  audiobooks: boolean;
}
const available: Available = { music: false, globalKeys: false, podcasts: false, audiobooks: false };
export function setMusicAvailable(on: boolean, globalKeys = false): void {
  available.music = on;
  available.globalKeys = on && globalKeys;
}
export function setPodcastsAvailable(on: boolean): void {
  available.podcasts = on;
}
export function setAudiobooksAvailable(on: boolean): void {
  available.audiobooks = on;
}
