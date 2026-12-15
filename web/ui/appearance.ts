// Top bar (go-to-note, text zoom, Appearance button) and the Appearance
// pop-out panel: themes first, then fonts, text, layout and editor options.
// Every change applies immediately and is remembered on this device.

import { PODCAST_BACK, PODCAST_FORWARD, APP_ICON_NAMES, APP_ICONS, CARTOON_ICONS, ICON_HUE_STEP, iconFile, cleanFontName, CURSORS, DEFAULTS, FONTS, LOOK_KEYS, PLAIN_LOOK, HOVERS, type HoverLevel, type Appearance, type CursorStyle, type AppearanceStore, type EditorFont } from "../appearance/prefs.ts";
import { SYNTAX_PALETTES, syntaxColors, SYSTEM_THEME, THEMES, type SyntaxPalette, type Theme } from "../appearance/themes.ts";
import { h, icons, isMac, modKey } from "./dom.ts";

const ZOOM_STEP = 0.1;

export class TopBar {
  readonly el: HTMLElement;
  private readonly zoomLabel: HTMLButtonElement;
  readonly panel: AppearancePanel;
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
    this.panel = new AppearancePanel(store, () => this.appearanceBtn.focus());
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
      onclick: () => this.panel.toggle(),
    });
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
      h("div", { class: "appearance-anchor" }, this.appearanceBtn, this.panel.el),
      h("button", { class: "icon-btn settings-btn", title: `Settings (${modKey}+,)`, "aria-label": "Settings", html: icons.gear, onclick: () => opts.settings() }),
    );
    this.panel.onToggle = (open) => this.appearanceBtn.setAttribute("aria-expanded", String(open));
    store.onChange(() => this.render());
    this.render();
  }

  private render(): void {
    this.zoomLabel.textContent = `${Math.round(this.store.value.zoom * 100)}%`;
  }
}

type Choice<T extends string> = { value: T; label: string };

/** The music player can be used here (desktop only; set from /api/info at start-up). */
let musicAvailable = false;
export function setMusicAvailable(on: boolean, globalKeys = false): void {
  musicAvailable = on;
  globalKeysAvailable = on && globalKeys;
}
/** Its keys can be made system-wide here (Windows). */
let globalKeysAvailable = false;
/** The podcast player can be used here (desktop only, like the music player). */
let podcastsAvailable = false;
export function setPodcastsAvailable(on: boolean): void {
  podcastsAvailable = on;
}
/** The audiobook player can be used here (desktop only, like the podcast player). */
let audiobooksAvailable = false;
export function setAudiobooksAvailable(on: boolean): void {
  audiobooksAvailable = on;
}

export class AppearancePanel {
  readonly el: HTMLElement;
  private readonly store: AppearanceStore;
  private readonly returnFocus: () => void;
  onToggle: (open: boolean) => void = () => undefined;

  constructor(store: AppearanceStore, returnFocus: () => void) {
    this.store = store;
    this.returnFocus = returnFocus;
    this.el = h("div", {
      class: "appearance-panel",
      role: "dialog",
      "aria-label": "Appearance",
      hidden: true,
      onkeydown: (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          this.close();
        }
      },
    });
    store.onChange(() => {
      if (this.isOpen) this.render();
    });
    // Close when clicking anywhere else.
    document.addEventListener("mousedown", (e) => {
      if (!this.isOpen) return;
      const t = e.target as Node;
      if (!this.el.contains(t) && !(t as HTMLElement).closest?.(".appearance-btn")) this.close(false);
    });
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  toggle(): void {
    if (this.isOpen) this.close();
    else this.open();
  }

  open(): void {
    this.el.hidden = false;
    this.render();
    this.onToggle(true);
    this.el.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus();
  }

  close(restoreFocus = true): void {
    if (!this.isOpen) return;
    this.el.hidden = true;
    this.onToggle(false);
    if (restoreFocus) this.returnFocus();
  }

  private render(): void {
    const a = this.store.value;
    const scroll = this.el.scrollTop;
    this.el.replaceChildren(
      h("div", { class: "ap-head" }, h("h2", {}, "Appearance"), h("button", { class: "icon-btn", "aria-label": "Close", html: icons.close, onclick: () => this.close() })),
      this.section(
        "Theme",
        h(
          "button",
          {
            class: "ap-auto",
            "aria-pressed": String(a.theme === SYSTEM_THEME),
            onclick: () => this.store.set({ theme: SYSTEM_THEME }),
          },
          h("span", { class: "ap-auto-swatch" }, swatch(THEMES[0]), swatch(THEMES[8])),
          h("span", {}, h("strong", {}, "Automatic"), h("small", {}, "Paper by day, Ink at night, following your system")),
        ),
        h("div", { class: "ap-subhead" }, "Light"),
        this.themeGrid(THEMES.filter((t) => !t.dark), a.theme),
        h("div", { class: "ap-subhead" }, "Dark"),
        this.themeGrid(THEMES.filter((t) => t.dark), a.theme),
        this.switchRow("Colour-blind friendly colours", a.colorblind, (v) => this.store.set({ colorblind: v })),
      ),
      this.section(
        "Font",
        h(
          "div",
          { class: "ap-fonts", role: "radiogroup", "aria-label": "Note font" },
          ...(Object.keys(FONTS) as EditorFont[]).map((f) =>
            h(
              "button",
              {
                class: "ap-font",
                role: "radio",
                "aria-checked": String(a.editorFont === f),
                "aria-pressed": String(a.editorFont === f),
                style: `font-family: ${FONTS[f].stack}`,
                onclick: () => this.store.set({ editorFont: f }),
              },
              h("span", { class: "ap-font-sample" }, "Aa"),
              h("span", { class: "ap-font-name" }, FONTS[f].name),
            ),
          ),
        ),
        this.segmented("Interface", a.uiFont, [
          { value: "system", label: "System font" },
          { value: "editor", label: "Same as notes" },
        ], (v) => this.store.set({ uiFont: v })),
      ),
      this.section("Syntax colours", this.syntaxGrid(a.syntax)),
      this.section(
        "Text",
        this.segmented("Line spacing", a.lineHeight, [
          { value: "compact", label: "Tight" },
          { value: "normal", label: "Normal" },
          { value: "relaxed", label: "Airy" },
        ], (v) => this.store.set({ lineHeight: v })),
        this.segmented("Line width", a.width, [
          { value: "narrow", label: "Narrow" },
          { value: "normal", label: "Normal" },
          { value: "wide", label: "Wide" },
          { value: "full", label: "Full" },
        ], (v) => this.store.set({ width: v })),
        h(
          "div",
          { class: "ap-row" },
          h("span", { class: "ap-label" }, "Text size"),
          h(
            "div",
            { class: "ap-zoom" },
            h("button", { class: "btn btn-small", onclick: () => this.store.zoomBy(-0.1) }, "−"),
            h("span", { class: "ap-zoom-value" }, `${Math.round(a.zoom * 100)}%`),
            h("button", { class: "btn btn-small", onclick: () => this.store.zoomBy(0.1) }, "+"),
          ),
        ),
      ),
      this.section(
        "Text styling",
        this.slider("Heading size", a.headingScale, 0, 2, 0.1, (v) => `${Math.round(v * 100)}%`, (v) => this.store.set({ headingScale: v }), "--h-scale"),
        this.segmented("Heading weight", a.headingWeight, [
          { value: "500", label: "Medium" },
          { value: "600", label: "Semi" },
          { value: "700", label: "Bold" },
          { value: "800", label: "Heavy" },
        ], (v) => this.store.set({ headingWeight: v })),
        this.segmented("Text weight", a.textWeight, [
          { value: "300", label: "Light" },
          { value: "400", label: "Regular" },
          { value: "500", label: "Medium" },
        ], (v) => this.store.set({ textWeight: v })),
        this.segmented("Bold text", a.boldWeight, [
          { value: "600", label: "Semi" },
          { value: "700", label: "Bold" },
          { value: "800", label: "Heavy" },
        ], (v) => this.store.set({ boldWeight: v })),
        this.slider("Letter spacing", a.letterSpacing, -0.02, 0.08, 0.005, (v) => (v === 0 ? "Normal" : `${v > 0 ? "+" : ""}${(v * 100).toFixed(1)}%`), (v) => this.store.set({ letterSpacing: v }), "--letter-spacing", "em"),
        this.slider("Inline code size", a.codeScale, 0.75, 1.1, 0.05, (v) => `${Math.round(v * 100)}%`, (v) => this.store.set({ codeScale: v }), "--code-scale"),
        this.switchRow("Shade inline code", a.codeBackground, (v) => this.store.set({ codeBackground: v })),
        this.switchRow("Quotes in italics", a.italicQuotes, (v) => this.store.set({ italicQuotes: v })),
        this.switchRow("Underline links", a.linkUnderline, (v) => this.store.set({ linkUnderline: v })),
        this.switchRow("Draw ___ as a line", a.underscoreRules, (v) => this.store.set({ underscoreRules: v })),
        this.fontField("Your own note font", a.customFont, "e.g. Iowan Old Style", (v) => this.store.set({ customFont: v })),
        this.fontField("Your own code font", a.customMono, "e.g. JetBrains Mono", (v) => this.store.set({ customMono: v })),
        h("p", { class: "ap-hint" }, "A font installed on this device, by name. Leave empty to use the choices above."),
      ),
      this.section(
        "Layout",
        this.segmented("Borders", a.borders, [
          { value: "none", label: "None" },
          { value: "subtle", label: "Subtle" },
          { value: "strong", label: "Strong" },
          { value: "cards", label: "Cards" },
        ], (v) => this.store.set({ borders: v })),
        this.segmented("Corners", a.corners, [
          { value: "sharp", label: "Sharp" },
          { value: "square", label: "Square" },
          { value: "soft", label: "Soft" },
          { value: "round", label: "Round" },
        ], (v) => this.store.set({ corners: v })),
        this.segmented(
          "Hover highlight",
          a.hover,
          (Object.keys(HOVERS) as HoverLevel[]).map((value) => ({ value, label: HOVERS[value] })),
          (v) => this.store.set({ hover: v }),
        ),
        h("p", { class: "ap-hint" }, "How much the buttons of a pane you haven't selected light up under the pointer."),
        this.segmented("Spacing", a.density, [
          { value: "compact", label: "Compact" },
          { value: "comfortable", label: "Comfortable" },
          { value: "spacious", label: "Spacious" },
        ], (v) => this.store.set({ density: v })),
        this.segmented("Scroll bars", a.scrollbars, [
          { value: "system", label: "System" },
          { value: "thin", label: "Thin" },
        ], (v) => this.store.set({ scrollbars: v })),
        this.switchRow("Smooth scrolling", a.smoothScroll, (v) => this.store.set({ smoothScroll: v }), "smooth-toggle"),
        h("p", { class: "ap-hint" }, "Off: each turn of the mouse wheel moves the text at once, with no glide."),
        this.switchRow("Dates under note titles", a.noteDates, (v) => this.store.set({ noteDates: v })),
      ),
      this.section(
        "App icon",
        h(
          "div",
          { class: "ap-icons", role: "radiogroup", "aria-label": "App icon" },
          ...APP_ICONS.map((icon) =>
            h(
              "button",
              { class: "ap-icon-choice", role: "radio", "aria-checked": String(a.appIcon === icon), "aria-pressed": String(a.appIcon === icon), "data-icon": icon, onclick: () => this.store.set({ appIcon: icon }) },
              h("img", { src: iconPicture(icon, a.iconHue), alt: "", width: "40", height: "40", loading: "lazy" }),
              APP_ICON_NAMES[icon],
            ),
          ),
        ),
        ...(CARTOON_ICONS.includes(a.appIcon)
          ? [
              this.slider("Icon colour", a.iconHue, 0, 360 - ICON_HUE_STEP, ICON_HUE_STEP, (v) => (v ? `+${v}°` : "As drawn"), (v) => this.store.set({ iconHue: v }), (v) => {
                for (const icon of CARTOON_ICONS) this.el.querySelector(`.ap-icon-choice[data-icon="${icon}"] img`)?.setAttribute("src", iconPicture(icon, v));
              }),
            ]
          : []),
        h("p", { class: "ap-hint" }, "The tab, the app window and its taskbar button. A shortcut pinned to the taskbar or Start keeps the icon it was made with."),
      ),
      this.section(
        "Look",
        h(
          "div",
          { class: "ap-presets" },
          h("button", { class: "btn btn-small ap-plain", onclick: () => this.store.set(PLAIN_LOOK) }, "Plain look"),
          h("button", { class: "btn btn-small ap-default-look", onclick: () => this.store.set(Object.fromEntries(LOOK_KEYS.map((k) => [k, DEFAULTS[k]]))) }, "Default look"),
        ),
        h("p", { class: "ap-hint" }, "Plain look turns down everything that makes an app look machine-made: no accent colour, flat panels, outlined buttons, no shadows or tints, square corners, no hint lines. Change any of them below."),
        this.segmented("Accent colour", a.accent, [
          { value: "theme", label: "Theme" },
          { value: "ink", label: "None" },
        ], (v) => this.store.set({ accent: v })),
        this.segmented("Main buttons", a.buttons, [
          { value: "filled", label: "Filled" },
          { value: "outline", label: "Outlined" },
        ], (v) => this.store.set({ buttons: v })),
        this.segmented("Panels", a.panels, [
          { value: "shaded", label: "Shaded" },
          { value: "flat", label: "Flat" },
        ], (v) => this.store.set({ panels: v })),
        this.segmented("Icon lines", a.iconWeight, [
          { value: "thin", label: "Thin" },
          { value: "regular", label: "Regular" },
          { value: "bold", label: "Bold" },
        ], (v) => this.store.set({ iconWeight: v })),
        this.switchRow("Shadows", a.shadows, (v) => this.store.set({ shadows: v })),
        this.switchRow("Tinted highlights", a.tints, (v) => this.store.set({ tints: v })),
        this.switchRow("Capital-letter section labels", a.capsLabels, (v) => this.store.set({ capsLabels: v })),
        this.switchRow("Shortcut hints", a.hints, (v) => this.store.set({ hints: v })),
      ),
      this.section(
        "Editor",
        this.switchRow("Line numbers", a.lineNumbers, (v) => this.store.set({ lineNumbers: v })),
        this.switchRow("Highlight the current line", a.activeLine, (v) => this.store.set({ activeLine: v })),
        this.switchRow("Spell check", a.spellcheck, (v) => this.store.set({ spellcheck: v })),
        this.switchRow("Auto-close brackets and quotes", a.closeBrackets, (v) => this.store.set({ closeBrackets: v })),
        this.segmented(
          "Cursor",
          a.cursor,
          (Object.keys(CURSORS) as CursorStyle[]).map((value) => ({ value, label: CURSORS[value] })),
          (v) => this.store.set({ cursor: v }),
        ),
        this.switchRow("Blinking cursor", a.cursorBlink, (v) => this.store.set({ cursorBlink: v })),
        this.switchRow("Animations", a.motion, (v) => this.store.set({ motion: v })),
      ),
      this.section(
        "Obsidian extras",
        this.switchRow("Obsidian extras", a.obsidian, (v) => this.store.set({ obsidian: v }), "ap-obsidian"),
        ...(a.obsidian
          ? [
              this.switchRow("Preview a [[link]] on hover", a.obsHover, (v) => this.store.set({ obsHover: v })),
              this.switchRow("[[Note#Heading]] links", a.obsHeadings, (v) => this.store.set({ obsHeadings: v })),
              this.switchRow("#tags (highlighted, and tags over the note list)", a.obsTags, (v) => this.store.set({ obsTags: v })),
              this.switchRow("Unlinked mentions under the backlinks", a.obsUnlinked, (v) => this.store.set({ obsUnlinked: v })),
              this.switchRow("Offer to update links after a title changes", a.obsRenameLinks, (v) => this.store.set({ obsRenameLinks: v })),
              this.switchRow("Templates (a Templates folder in each mode)", a.obsTemplates, (v) => this.store.set({ obsTemplates: v })),
              this.switchRow("Callouts (> [!note])", a.obsCallouts, (v) => this.store.set({ obsCallouts: v })),
              this.switchRow("Word count in the status bar", a.obsWordCount, (v) => this.store.set({ obsWordCount: v })),
              this.switchRow("Fold notes by heading", a.obsFolding, (v) => this.store.set({ obsFolding: v })),
              this.switchRow("Random note command", a.obsRandom, (v) => this.store.set({ obsRandom: v })),
              h("p", { class: "ap-hint" }, "Templates: notes in Home/Templates or Work/Templates. {{title}}, {{date}} and {{time}} are filled in; one titled “Daily” is used for today's note."),
            ]
          : []),
      ),
      this.section(
        "Image viewer",
        this.switchRow("Image viewer (add-on)", a.imageViewer, (v) => this.store.set({ imageViewer: v }), "ap-image-viewer"),
        h("p", { class: "ap-hint" }, "Click a picture in a note to see it over the whole window. Hold the left button to zoom in, and move the mouse to look around; let go to zoom back out. Arrow keys or the wheel show the note's other pictures. Esc closes."),
      ),
      musicAvailable || podcastsAvailable || audiobooksAvailable
        ? this.section(
            musicAvailable && podcastsAvailable ? (audiobooksAvailable ? "Music, podcasts and audiobooks" : "Music and podcasts") : musicAvailable ? "Music player" : podcastsAvailable ? "Podcasts" : "Audiobooks",
            ...(musicAvailable ? [this.switchRow("Music player (add-on)", a.music, (v) => this.store.set({ music: v }))] : []),
            ...(musicAvailable && a.music
              ? [
                  this.segmented("Playing bar", a.musicBar, [
                    { value: "sidebar", label: "Sidebar" },
                    { value: "statusbar", label: "Status bar" },
                    { value: "bottom", label: "Full width" },
                  ], (v) => this.store.set({ musicBar: v })),
                  this.segmented("Library opens on", a.musicView, [
                    { value: "albums", label: "Albums" },
                    { value: "artists", label: "Artists" },
                    { value: "songs", label: "Songs" },
                    { value: "folders", label: "Folders" },
                  ], (v) => this.store.set({ musicView: v })),
                  this.segmented("Sort by", a.musicSort, [
                    { value: "artist", label: "Artist" },
                    { value: "album", label: "Album" },
                    { value: "title", label: "Title" },
                    { value: "year", label: "Year" },
                  ], (v) => this.store.set({ musicSort: v })),
                  this.segmented("Albums as", a.musicLayout, [
                    { value: "grid", label: "Covers" },
                    { value: "list", label: "List" },
                  ], (v) => this.store.set({ musicLayout: v })),
                  this.switchRow("Show a tag for each music folder", a.musicFolderTags, (v) => this.store.set({ musicFolderTags: v })),
                  this.switchRow("Make the playing song stand out more", a.musicBoldPlaying, (v) => this.store.set({ musicBoldPlaying: v })),
                  this.switchRow("Play at the end of the queue starts it again", a.musicRestartQueue, (v) => this.store.set({ musicRestartQueue: v })),
                ]
              : []),
            // Underneath the music player's switch: podcasts, online (followed and found through the directory).
            ...(podcastsAvailable ? [this.switchRow("Podcast player (add-on)", a.podcasts, (v) => this.store.set({ podcasts: v }), "ap-podcasts")] : []),
            ...(podcastsAvailable && a.podcasts
              ? [
                  this.segmented("Podcast bar", a.podcastBar, [
                    { value: "sidebar", label: "Sidebar" },
                    { value: "statusbar", label: "Status bar" },
                    { value: "bottom", label: "Full width" },
                  ], (v) => this.store.set({ podcastBar: v })),
                  this.segmented("Podcasts open on", a.podcastView, [
                    { value: "updates", label: "Updates" },
                    { value: "following", label: "Following" },
                    { value: "discover", label: "Discover" },
                    { value: "downloads", label: "Downloads" },
                    { value: "playlist", label: "Playlist" },
                  ], (v) => this.store.set({ podcastView: v })),
                  this.segmented("Skip back", String(a.podcastBack), PODCAST_BACK.map((n) => ({ value: String(n), label: `${n} s` })), (v) => this.store.set({ podcastBack: Number(v) })),
                  this.segmented("Skip forward", String(a.podcastForward), PODCAST_FORWARD.map((n) => ({ value: String(n), label: `${n} s` })), (v) => this.store.set({ podcastForward: Number(v) })),
                  this.switchRow("Play the next episode in the playlist", a.podcastContinuous, (v) => this.store.set({ podcastContinuous: v })),
                ]
              : []),
            // Underneath the podcast player's switch: audiobooks, from folders on this computer.
            ...(audiobooksAvailable ? [this.switchRow("Audiobook player (add-on)", a.audiobooks, (v) => this.store.set({ audiobooks: v }), "ap-audiobooks")] : []),
            ...(audiobooksAvailable && a.audiobooks
              ? [
                  this.segmented("Audiobook bar", a.audiobookBar, [
                    { value: "sidebar", label: "Sidebar" },
                    { value: "statusbar", label: "Status bar" },
                    { value: "bottom", label: "Full width" },
                  ], (v) => this.store.set({ audiobookBar: v })),
                  this.segmented("Books as", a.audiobookLayout, [
                    { value: "grid", label: "Covers" },
                    { value: "list", label: "List" },
                  ], (v) => this.store.set({ audiobookLayout: v })),
                  this.segmented("Skip back", String(a.audiobookBack), PODCAST_BACK.map((n) => ({ value: String(n), label: `${n} s` })), (v) => this.store.set({ audiobookBack: Number(v) })),
                  this.segmented("Skip forward", String(a.audiobookForward), PODCAST_FORWARD.map((n) => ({ value: String(n), label: `${n} s` })), (v) => this.store.set({ audiobookForward: Number(v) })),
                ]
              : []),
            ...(globalKeysAvailable && (a.music || a.podcasts || a.audiobooks)
              ? [
                  this.switchRow("Music keys work in other programs too", a.musicGlobalKeys, (v) => this.store.set({ musicGlobalKeys: v })),
                  h("p", { class: "ap-hint" }, "F8, F9, F7 and Ctrl+F7/F9 (or your own, in Settings → Keyboard) control the music, podcast or audiobook wherever you are. Other programs then can't use those keys."),
                ]
              : []),
            ...((musicAvailable && a.music) || (podcastsAvailable && a.podcasts) || (audiobooksAvailable && a.audiobooks)
              ? [
                  this.switchRow("Pause when the volume is turned to 0", a.pauseAtZeroVolume, (v) => this.store.set({ pauseAtZeroVolume: v })),
                  h("p", { class: "ap-hint" }, "The player's own volume or the computer's, or muting either. Turning it back up doesn't start playing again."),
                ]
              : []),
          )
        : "",
      h(
        "div",
        { class: "ap-foot" },
        h("span", {}, "Saved on this device"),
        h("button", { class: "btn btn-small", onclick: () => this.store.reset() }, "Reset to defaults"),
      ),
    );
    this.el.scrollTop = scroll;
  }

  private section(title: string, ...children: Node[]): HTMLElement {
    return h("section", { class: "ap-section", "aria-label": title }, h("h3", {}, title), ...children);
  }

  private themeGrid(themes: Theme[], current: string): HTMLElement {
    return h(
      "div",
      { class: "ap-themes" },
      ...themes.map((t) =>
        h(
          "button",
          {
            class: "ap-theme",
            "aria-pressed": String(current === t.id),
            title: t.name,
            "data-theme-id": t.id,
            onclick: () => this.store.set({ theme: t.id }),
          },
          swatch(t),
          h("span", { class: "ap-theme-name" }, t.name),
        ),
      ),
    );
  }

  /** One button per highlighting palette, each sampling its colours on the current theme. */
  private syntaxGrid(current: SyntaxPalette): HTMLElement {
    const theme = this.store.resolvedTheme();
    const c = theme.colors;
    return h(
      "div",
      { class: "ap-syntax" },
      ...(Object.keys(SYNTAX_PALETTES) as SyntaxPalette[]).map((id) => {
        const s = syntaxColors(theme, id);
        const sample: [string, string][] = [
          ["# Title", s?.heading ?? c.ink],
          ["if", s?.keyword ?? c.accent],
          ['"text"', s?.string ?? c.string],
          ["42", s?.number ?? c.ok],
        ];
        return h(
          "button",
          { class: "ap-syn", "aria-pressed": String(current === id), "data-syntax-id": id, onclick: () => this.store.set({ syntax: id }) },
          h("span", { class: "ap-syn-name" }, SYNTAX_PALETTES[id]),
          h("span", { class: "ap-syn-sample", "aria-hidden": "true" }, ...sample.map(([text, color]) => h("span", { style: `color:${color}` }, text))),
        );
      }),
    );
  }

  private segmented<T extends string>(label: string, value: T, choices: Choice<T>[], set: (v: T) => void): HTMLElement {
    return h(
      "div",
      { class: "ap-row" },
      h("span", { class: "ap-label" }, label),
      h(
        "div",
        { class: "segmented", role: "radiogroup", "aria-label": label },
        ...choices.map((c) =>
          h("button", { role: "radio", "aria-checked": String(c.value === value), "aria-pressed": String(c.value === value), onclick: () => set(c.value) }, c.label),
        ),
      ),
    );
  }

  /**
   * A range slider with its value shown. While dragging it previews through its
   * CSS variable (`preview`, `unit`) or a function; it's saved on release (saving redraws the panel).
   */
  private slider(label: string, value: number, min: number, max: number, step: number, show: (v: number) => string, set: (v: number) => void, preview: string | ((v: number) => void), unit = ""): HTMLElement {
    const out = h("span", { class: "ap-slider-value" }, show(value));
    const input = h("input", {
      type: "range",
      class: "ap-slider",
      min: String(min),
      max: String(max),
      step: String(step),
      value: String(value),
      "aria-label": label,
      oninput: () => {
        const v = Number(input.value);
        out.textContent = show(v);
        if (typeof preview === "string") document.documentElement.style.setProperty(preview, `${v}${unit}`);
        else preview(v);
      },
      onchange: () => set(Number(input.value)),
    }) as HTMLInputElement;
    return h("div", { class: "ap-row" }, h("span", { class: "ap-label" }, label), h("div", { class: "ap-slider-wrap" }, input, out));
  }

  /** A font name; applied when the field is left or Enter is pressed. */
  private fontField(label: string, value: string, placeholder: string, set: (v: string) => void): HTMLElement {
    const input = h("input", {
      class: "text-input ap-font-input",
      value,
      placeholder,
      spellcheck: "false",
      "aria-label": label,
      onchange: () => set(cleanFontName(input.value)),
      onkeydown: (e: KeyboardEvent) => {
        if (e.key === "Enter") set(cleanFontName(input.value));
      },
    }) as HTMLInputElement;
    return h("label", { class: "ap-row" }, h("span", { class: "ap-label" }, label), input);
  }

  private switchRow(label: string, on: boolean, set: (v: boolean) => void, cls = ""): HTMLElement {
    const box = h("input", { type: "checkbox", class: cls ? `check ${cls}` : "check", onchange: () => set(box.checked) }) as HTMLInputElement;
    box.checked = on;
    return h("label", { class: "ap-toggle" }, box, label);
  }
}

/** An app icon's picture for its choice button; a recoloured drawing only comes as PNG. */
function iconPicture(icon: string, hue: number): string {
  const file = iconFile(icon, hue);
  return file === icon ? `/icons/${icon}-192.webp` : `/icons/${file}-256.png`;
}

/** A tiny picture of a theme: page, sidebar, text lines and accent. */
function swatch(t: Theme): HTMLElement {
  const c = t.colors;
  return h(
    "span",
    { class: "swatch", style: `background:${c.bg};border-color:${c.line}` },
    h("span", { class: "swatch-side", style: `background:${c.panel}` }),
    h("span", { class: "swatch-line", style: `background:${c.ink};width:58%` }),
    h("span", { class: "swatch-line", style: `background:${c.muted};width:72%;opacity:.7` }),
    h("span", { class: "swatch-dot", style: `background:${c.accent}` }),
  );
}
