// Top bar (go-to-note, text zoom, Appearance button). The Appearance panel
// itself is its own chunk (appearancepanel.ts), loaded the first time it opens.

import type { AppearanceStore } from "../appearance/prefs.ts";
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
  /** IDE mode only: show/hide the minimap. */
  readonly minimapBtn: HTMLButtonElement;
  /** Performance mode on/off (same switch as Settings → Performance). */
  readonly perfBtn: HTMLButtonElement;

  constructor(store: AppearanceStore, opts: { goto: () => void; settings: () => void; ide: { value: boolean; set(on: boolean): void; onChange(fn: (on: boolean) => void): void } }) {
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
      "aria-pressed": String(opts.ide.value),
      html: icons.code,
      onclick: () => opts.ide.set(!opts.ide.value),
    });
    opts.ide.onChange((on) => this.ideBtn.setAttribute("aria-pressed", String(on)));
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
      h(
        "button",
        { class: "goto", title: `Go to a note (${modKey}+P)`, "aria-label": "Go to a note", onclick: () => opts.goto() },
        h("span", { class: "goto-icon", html: icons.search }),
        h("span", { class: "goto-text" }, "Go to note…"),
        h("kbd", {}, `${isMac ? "⌘" : "Ctrl+"}P`),
      ),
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
