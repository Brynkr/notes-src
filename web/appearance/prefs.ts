// Appearance preferences: theme, fonts, text layout, borders, corners,
// density, editor options and text zoom. Saved per device (localStorage),
// applied as CSS variables and data attributes on <html>.

import { colorblindColors, DARK_DEFAULT, HIGHLIGHT_COLORS, highlightColors, LIGHT_DEFAULT, scrimOf, SYNTAX_PALETTES, SYNTAX_ROLES, syntaxColors, SYSTEM_THEME, themeById, type HighlightColor, type SyntaxPalette, type Theme } from "./themes.ts";

export const FONTS = {
  serif: { name: "Book serif", stack: 'Charter, "Bitstream Charter", "Iowan Old Style", "Sitka Text", Cambria, Georgia, serif' },
  sans: { name: "Sans", stack: 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif' },
  humanist: { name: "Humanist", stack: 'Seravek, "Gill Sans Nova", "Segoe UI Variable Text", Ubuntu, "Fira Sans", Candara, "DejaVu Sans", sans-serif' },
  slab: { name: "Slab", stack: 'Rockwell, "Roboto Slab", "Zilla Slab", "Museo Slab", "DejaVu Serif", Georgia, serif' },
  mono: { name: "Typewriter", stack: 'ui-monospace, "Cascadia Code", "SF Mono", "JetBrains Mono", Menlo, Consolas, "DejaVu Sans Mono", monospace' },
} as const;
export type EditorFont = keyof typeof FONTS;

/** The code font when no custom one is set (matches --mono in style.css). */
const MONO_STACK = 'ui-monospace, "Cascadia Code", "SF Mono", Menlo, Consolas, monospace';

export const LINE_HEIGHTS = { compact: 1.45, normal: 1.65, relaxed: 1.9 } as const;
export const WIDTHS = { narrow: "60ch", normal: "74ch", wide: "96ch", full: "none" } as const;
export const RADII = {
  sharp: ["0px", "0px", "0px"],
  square: ["2px", "3px", "4px"],
  soft: ["6px", "8px", "14px"],
  round: ["10px", "14px", "22px"],
} as const;

/** Text cursor shapes (CSS in style.css, by html[data-cursor]). */
export const CURSORS = { line: "Line", bold: "Bold line", block: "Block", underline: "Underline" } as const;
export type CursorStyle = keyof typeof CURSORS;

/** How strongly a pane you haven't selected lights up its buttons under the pointer. */
export const HOVERS = { off: "Off", mild: "Mild", normal: "Normal", strong: "Strong" } as const;
export type HoverLevel = keyof typeof HOVERS;

/** Fine-grained text styling (Appearance → Text styling). */
export const HEADING_WEIGHTS = ["500", "600", "700", "800"] as const;
export const BOLD_WEIGHTS = ["600", "700", "800"] as const;
export const TEXT_WEIGHTS = ["300", "400", "500"] as const;

/** Highlight markers (Appearance → Coloured highlights): the pref with each one's colour, and the character it is a pair of. */
export const HIGHLIGHT_MARKERS = { hlDollar: "$", hlBang: "!", hlQuestion: "?", hlAt: "@", hlDots: "." } as const;
export type HighlightPref = keyof typeof HIGHLIGHT_MARKERS;
export type HighlightChoice = HighlightColor | "off";
const HIGHLIGHT_CHOICES = [...(Object.keys(HIGHLIGHT_COLORS) as HighlightColor[]), "off"] as const;

/** The markers that are on, with their colours (for the editor); null when highlighting is off. */
export function highlightMarkers(a: Appearance): Record<string, HighlightColor> | null {
  if (!a.highlights) return null;
  const on: Record<string, HighlightColor> = {};
  for (const pref of Object.keys(HIGHLIGHT_MARKERS) as HighlightPref[]) {
    const color = a[pref];
    if (color !== "off") on[HIGHLIGHT_MARKERS[pref]] = color;
  }
  return on;
}

/** A font name typed by the owner, safe to put in a CSS font-family list ("" if not). */
export function cleanFontName(name: unknown): string {
  if (typeof name !== "string") return "";
  const n = name.trim();
  return /^[\p{L}\p{N} ._-]{1,60}$/u.test(n) ? n : "";
}

export interface Appearance {
  theme: string;
  /** Highlighting colours for code and Markdown, separate from the theme. */
  syntax: SyntaxPalette;
  /** Hover highlight on panes you haven't selected. */
  hover: HoverLevel;
  editorFont: EditorFont;
  uiFont: "system" | "editor";
  lineHeight: keyof typeof LINE_HEIGHTS;
  width: keyof typeof WIDTHS;
  borders: "none" | "subtle" | "strong" | "cards";
  corners: keyof typeof RADII;
  density: "compact" | "comfortable" | "spacious";
  lineNumbers: boolean;
  activeLine: boolean;
  spellcheck: boolean;
  /** Typing ( [ { " ' adds the closing one. */
  closeBrackets: boolean;
  /** Spaces one Tab makes (Settings → Editor). */
  tabSize: (typeof TAB_SIZES)[number];
  /** Tab on a bullet line ("- ", ". ", "1. "…) indents the whole bullet (Settings → Editor). */
  bulletTab: boolean;
  motion: boolean;
  cursor: CursorStyle;
  cursorBlink: boolean;
  /** Status colours that don't rely on red vs green (blue / vermillion / purple). */
  colorblind: boolean;
  /** Soft drop shadows on dialogs, menus and pop-outs (off: plain borders). */
  shadows: boolean;
  /** Section labels in spaced capitals ("RECENT COMMITS") rather than plain text. */
  capsLabels: boolean;
  /** Selected and hovered items tinted with the accent colour (off: neutral grey, bold text). */
  tints: boolean;
  /** The accent: the theme's colour, or the text colour (no colour at all). */
  accent: "theme" | "ink";
  /** Main buttons ("Save", "Play"…) filled with the accent, or outlined. */
  buttons: "filled" | "outline";
  /** Sidebar, status bar and panel headers on a shaded background, or the same as the notes. */
  panels: "shaded" | "flat";
  /** Line weight of the icons. */
  iconWeight: "thin" | "regular" | "bold";
  /** Shortcut hint lines (under the note list, in an empty pane, in the go-to box). */
  hints: boolean;
  /** Dates under note titles in the note list. */
  noteDates: boolean;
  /** Scroll bars: thin, or the system's own. */
  scrollbars: "thin" | "system";
  /** IDE mode's minimap down the right of each editor. */
  minimap: boolean;
  /**
   * How much IDE mode does. Basic: the fast editor (tree, find in files, outline, word
   * completions). Comprehensive adds language servers (problems, completions, go to
   * definition, rename…), loaded only then (web/idepro.ts).
   */
  ideLevel: IdeLevel;
  /**
   * RemoteVnV test runs (IDE mode, Work mode): where the script is on this computer (a full
   * path, or one inside the testware repository; "" looks for RemoteVnV.sh there), the folder
   * names that mark a testware repository, and what a test's name starts with.
   */
  testScript: string;
  testRepos: string;
  testPrefixes: string;
  /** Text zoom for notes, 0.7–2. */
  zoom: number;
  /** Heading size: 0 = as big as body text, 1 = normal, up to 2. */
  headingScale: number;
  headingWeight: (typeof HEADING_WEIGHTS)[number];
  boldWeight: (typeof BOLD_WEIGHTS)[number];
  textWeight: (typeof TEXT_WEIGHTS)[number];
  /** Extra space between letters, in em (-0.02 to 0.08). */
  letterSpacing: number;
  /** Inline code size relative to the text (0.75–1.1). */
  codeScale: number;
  /** Shaded background behind inline code. */
  codeBackground: boolean;
  /** Block quotes in italics. */
  italicQuotes: boolean;
  /** Links and wiki links underlined. */
  linkUnderline: boolean;
  /** A line of three underscores ("___") drawn as a rule across the note. */
  underscoreRules: boolean;
  /** Text between a pair of markers ("!!like this!!") drawn on a colour, in notes. */
  highlights: boolean;
  /** Each marker's colour, or off: !! ?? @@ $$ and two dots. */
  hlBang: HighlightChoice;
  hlQuestion: HighlightChoice;
  hlAt: HighlightChoice;
  hlDollar: HighlightChoice;
  hlDots: HighlightChoice;
  /** A font installed on this device, by name; used for notes instead of the choice above when set. */
  customFont: string;
  /** Same for code (IDE mode, code blocks). */
  customMono: string;
  /** Performance mode: drop the heavier extras (see EditorPrefs.performance, [data-perf] in style.css). */
  performance: boolean;
  /** The app's icon (tab, window, taskbar): one of the bird photos, scripts/icons.mjs. */
  appIcon: (typeof APP_ICONS)[number];
  /** Degrees the drawn birds' colours are turned (0: as drawn). */
  iconHue: number;
  /** Smooth (animated) wheel scrolling, the browser's default. Off = each wheel step scrolls at once (web/ui/scrolling.ts). */
  smoothScroll: boolean;
  /** Show a Jama preview card when hovering an ID (once an API client is set up in Settings). */
  jamaPreview: boolean;
  /** The Jama reader add-on (Work mode): Jama items open in a panel beside the note. Off = none of its code is loaded. */
  jamaReader: boolean;
  /** Obsidian extras: off = none of their code is loaded. Each feature below also has its own switch. */
  obsidian: boolean;
  /** Hovering a [[link]] shows the start of that note. */
  obsHover: boolean;
  /** [[Note#Heading]]: headings complete after "#", and following one opens at that heading. */
  obsHeadings: boolean;
  /** #tags: highlighted (Ctrl+click searches), tag chips over the note list. */
  obsTags: boolean;
  /** The tag buttons under the search box collapsed to just the eye button that toggles them. */
  obsTagChipsHidden: boolean;
  /** "Mentioned in" under the backlinks: notes that write this title without linking it. */
  obsUnlinked: boolean;
  /** After a note's title changes, offer to update the [[links]] to it. */
  obsRenameLinks: boolean;
  /** New notes from a Templates folder; "Daily" there is used for today's note. */
  obsTemplates: boolean;
  /** "> [!note]" style callouts drawn as boxes. */
  obsCallouts: boolean;
  /** Word count in the status bar (the selection's, or the note's). */
  obsWordCount: boolean;
  /** A fold arrow beside each heading in notes. */
  obsFolding: boolean;
  /** The "Open a random note" command. */
  obsRandom: boolean;
  /** The image viewer add-on: clicking a picture in a note opens it over the window. Off = none of its code is loaded. */
  imageViewer: boolean;
  /** The dictation add-on: speech to text into notes, and project logs. Off = none of its code is loaded. */
  dictation: boolean;
  /** The music player add-on (desktop only): off = none of its code is loaded. */
  music: boolean;
  /** Where the now-playing bar sits. */
  musicBar: (typeof MUSIC_BARS)[number];
  /** The music library opens on this view. */
  musicView: (typeof MUSIC_VIEWS)[number];
  /** Sort order in the library. */
  musicSort: (typeof MUSIC_SORTS)[number];
  /** Albums as a grid of covers or as a list. */
  musicLayout: "grid" | "list";
  /** A tag for each music folder at the top of the library; off = only how many (missing ones still show). */
  musicFolderTags: boolean;
  /** Play after the queue has played to its end starts the whole queue again; off = just its last song. */
  musicRestartQueue: boolean;
  /** The playing song stands out boldly in the library's lists (a filled row and a mark), not just its coloured title. */
  musicBoldPlaying: boolean;
  /** The music keys work in other programs too (Windows: system-wide hotkeys). */
  musicGlobalKeys: boolean;
  /** The music and podcast players pause when their volume, or the computer's, is turned to 0 or muted. */
  pauseAtZeroVolume: boolean;
  /** The podcast player add-on (desktop only): off = none of its code is loaded. */
  podcasts: boolean;
  /** Where its playing bar sits. */
  podcastBar: (typeof MUSIC_BARS)[number];
  /** The podcast view opens on this tab. */
  podcastView: (typeof PODCAST_VIEWS)[number];
  /** Seconds the skip-back button goes back. */
  podcastBack: number;
  /** Seconds the skip-forward button goes on. */
  podcastForward: number;
  /** When an episode ends, the next in the playlist plays. */
  podcastContinuous: boolean;
  /** The directory's country for charts and search ("" = from the browser's language). */
  podcastCountry: string;
  /** The audiobook player add-on (desktop only): off = none of its code is loaded. */
  audiobooks: boolean;
  /** Where its playing bar sits. */
  audiobookBar: (typeof MUSIC_BARS)[number];
  /** Its library as covers or a list. */
  audiobookLayout: "grid" | "list";
  /** Seconds the skip-back button goes back. */
  audiobookBack: number;
  /** Seconds the skip-forward button goes on. */
  audiobookForward: number;
}

/** "Plain look" in Appearance: everything that makes the app look generated, turned down at once. */
/** The app icons to choose from (web/static/icons/<name>-*); the first is the default, also icon-32.png etc. */
// Their names as shown are with the picker (web/ui/appearancepanel.ts), which start-up doesn't load.
// After the first five: native birds of Aotearoa, from photographs (credits: installer/assets/ICON-CREDITS.md).
export const APP_ICONS = [
  "violet", "indigo", "green", "photo", "fantail",
  "tui", "kiwi", "kea", "kaka", "kakapo", "kakariki", "kokako", "tieke", "hihi", "korimako", "tauhou", "toutouwai", "miromiro",
  "riroriro", "titipounamu", "ruru", "karearea", "kotare", "pukeko", "takahe", "weka", "whio", "korora", "hoiho", "takapu", "toroa",
] as const;
/** The drawings, whose colour can be changed (the photos' can't). */
export const CARTOON_ICONS: readonly string[] = ["violet", "indigo", "green"];
export const ICON_HUE_STEP = 15;
/** The icon's name under /icons/: "violet", or "violet-hue120" for a drawing in another colour. */
export function iconFile(icon: string, hue: number): string {
  return hue && CARTOON_ICONS.includes(icon) ? `${icon}-hue${hue}` : icon;
}

export const PLAIN_LOOK: Partial<Appearance> = {
  accent: "ink",
  buttons: "outline",
  panels: "flat",
  shadows: false,
  tints: false,
  capsLabels: false,
  hints: false,
  corners: "square",
};
/** The keys "Plain look" changes (and "Default look" puts back). */
export const LOOK_KEYS = Object.keys(PLAIN_LOOK) as (keyof Appearance)[];

export const MUSIC_BARS = ["sidebar", "statusbar", "bottom"] as const;
export const MUSIC_VIEWS = ["albums", "artists", "songs", "folders", "playlists"] as const;
export const MUSIC_SORTS = ["artist", "album", "title", "year"] as const;
export const PODCAST_VIEWS = ["updates", "following", "discover", "downloads", "playlist"] as const;
/** Spaces one Tab makes. */
export const TAB_SIZES = [2, 4, 8] as const;
export const IDE_LEVELS = ["basic", "comprehensive"] as const;
export type IdeLevel = (typeof IDE_LEVELS)[number];
export const PODCAST_BACK = [5, 10, 15, 30] as const;
export const PODCAST_FORWARD = [10, 15, 30, 45, 60] as const;

export const DEFAULTS: Appearance = {
  theme: SYSTEM_THEME,
  syntax: "theme",
  hover: "off",
  editorFont: "serif",
  uiFont: "system",
  lineHeight: "normal",
  width: "full",
  borders: "subtle",
  corners: "soft",
  density: "comfortable",
  lineNumbers: false,
  activeLine: true,
  spellcheck: true,
  closeBrackets: true,
  tabSize: 4,
  bulletTab: true,
  motion: true,
  cursor: "line",
  cursorBlink: true,
  colorblind: false,
  shadows: true,
  capsLabels: true,
  tints: true,
  minimap: true,
  ideLevel: "basic",
  testScript: "",
  testRepos: "pyIntegrationTestFramework",
  testPrefixes: "test_, manual_",
  zoom: 1,
  headingScale: 1,
  headingWeight: "700",
  boldWeight: "700",
  textWeight: "400",
  letterSpacing: 0,
  codeScale: 0.9,
  codeBackground: true,
  italicQuotes: true,
  linkUnderline: true,
  underscoreRules: true,
  highlights: true,
  hlBang: "red",
  hlQuestion: "blue",
  hlAt: "yellow",
  hlDollar: "green",
  hlDots: "purple",
  customFont: "",
  customMono: "",
  performance: false,
  smoothScroll: true,
  appIcon: "violet",
  iconHue: 0,
  jamaPreview: true,
  jamaReader: false,
  obsidian: false,
  obsHover: true,
  obsHeadings: true,
  obsTags: true,
  obsTagChipsHidden: false,
  obsUnlinked: true,
  obsRenameLinks: true,
  obsTemplates: true,
  obsCallouts: true,
  obsWordCount: true,
  obsFolding: true,
  obsRandom: true,
  accent: "theme",
  buttons: "filled",
  panels: "shaded",
  iconWeight: "regular",
  hints: true,
  noteDates: true,
  scrollbars: "system",
  music: false,
  musicBar: "sidebar",
  musicView: "albums",
  musicSort: "artist",
  musicLayout: "grid",
  musicFolderTags: true,
  musicRestartQueue: true,
  musicBoldPlaying: false,
  musicGlobalKeys: true,
  pauseAtZeroVolume: true,
  imageViewer: false,
  dictation: false,
  podcasts: false,
  podcastBar: "sidebar",
  podcastView: "updates",
  podcastBack: 15,
  podcastForward: 30,
  podcastContinuous: true,
  podcastCountry: "",
  audiobooks: false,
  audiobookBar: "sidebar",
  audiobookLayout: "grid",
  audiobookBack: 15,
  audiobookForward: 30,
};

export const ZOOM_MIN = 0.7;
export const ZOOM_MAX = 2;
const KEY = "notes-app:appearance:v1";

function oneOf<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(v as T) ? (v as T) : fallback;
}

function num(v: unknown, min: number, max: number, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.round(Math.min(max, Math.max(min, v)) * 1000) / 1000 : fallback;
}

/** A short line of text the owner typed (a path, a list of names): trimmed, nothing but printable characters. */
function oneLine(v: unknown, max: number, fallback: string): string {
  if (typeof v !== "string") return fallback;
  const t = v.trim();
  return t.length <= max && !/[\u0000-\u001f\u007f]/.test(t) ? t : fallback;
}

/** The Obsidian extras' own switches. */
export type ObsidianFeature = "obsHover" | "obsHeadings" | "obsTags" | "obsUnlinked" | "obsRenameLinks" | "obsTemplates" | "obsCallouts" | "obsWordCount" | "obsFolding" | "obsRandom";

/** True when Obsidian extras are on and so is this one of them. */
export function obsidianOn(a: Appearance, f: ObsidianFeature): boolean {
  return a.obsidian && a[f];
}

export function clampZoom(z: number): number {
  return Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z)) * 100) / 100;
}

export function validate(raw: unknown): Appearance {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<Appearance>;
  const d = DEFAULTS;
  return {
    theme: typeof r.theme === "string" && (r.theme === SYSTEM_THEME || themeById(r.theme)) ? r.theme : d.theme,
    syntax: oneOf(r.syntax, Object.keys(SYNTAX_PALETTES) as SyntaxPalette[], d.syntax),
    hover: oneOf(r.hover, Object.keys(HOVERS) as HoverLevel[], d.hover),
    editorFont: oneOf(r.editorFont, Object.keys(FONTS) as EditorFont[], d.editorFont),
    uiFont: oneOf(r.uiFont, ["system", "editor"] as const, d.uiFont),
    lineHeight: oneOf(r.lineHeight, Object.keys(LINE_HEIGHTS) as Appearance["lineHeight"][], d.lineHeight),
    width: oneOf(r.width, Object.keys(WIDTHS) as Appearance["width"][], d.width),
    borders: oneOf(r.borders, ["none", "subtle", "strong", "cards"] as const, d.borders),
    corners: oneOf(r.corners, Object.keys(RADII) as Appearance["corners"][], d.corners),
    density: oneOf(r.density, ["compact", "comfortable", "spacious"] as const, d.density),
    lineNumbers: typeof r.lineNumbers === "boolean" ? r.lineNumbers : d.lineNumbers,
    activeLine: typeof r.activeLine === "boolean" ? r.activeLine : d.activeLine,
    spellcheck: typeof r.spellcheck === "boolean" ? r.spellcheck : d.spellcheck,
    closeBrackets: typeof r.closeBrackets === "boolean" ? r.closeBrackets : d.closeBrackets,
    tabSize: (TAB_SIZES as readonly unknown[]).includes(r.tabSize) ? (r.tabSize as Appearance["tabSize"]) : d.tabSize,
    bulletTab: typeof r.bulletTab === "boolean" ? r.bulletTab : d.bulletTab,
    motion: typeof r.motion === "boolean" ? r.motion : d.motion,
    cursor: oneOf(r.cursor, Object.keys(CURSORS) as CursorStyle[], d.cursor),
    cursorBlink: typeof r.cursorBlink === "boolean" ? r.cursorBlink : d.cursorBlink,
    colorblind: typeof r.colorblind === "boolean" ? r.colorblind : d.colorblind,
    shadows: typeof r.shadows === "boolean" ? r.shadows : d.shadows,
    capsLabels: typeof r.capsLabels === "boolean" ? r.capsLabels : d.capsLabels,
    tints: typeof r.tints === "boolean" ? r.tints : d.tints,
    accent: oneOf(r.accent, ["theme", "ink"] as const, d.accent),
    buttons: oneOf(r.buttons, ["filled", "outline"] as const, d.buttons),
    panels: oneOf(r.panels, ["shaded", "flat"] as const, d.panels),
    iconWeight: oneOf(r.iconWeight, ["thin", "regular", "bold"] as const, d.iconWeight),
    hints: typeof r.hints === "boolean" ? r.hints : d.hints,
    noteDates: typeof r.noteDates === "boolean" ? r.noteDates : d.noteDates,
    scrollbars: oneOf(r.scrollbars, ["thin", "system"] as const, d.scrollbars),
    minimap: typeof r.minimap === "boolean" ? r.minimap : d.minimap,
    ideLevel: oneOf(r.ideLevel, IDE_LEVELS, d.ideLevel),
    testScript: oneLine(r.testScript, 500, d.testScript),
    testRepos: oneLine(r.testRepos, 300, d.testRepos),
    testPrefixes: oneLine(r.testPrefixes, 200, d.testPrefixes),
    zoom: typeof r.zoom === "number" && Number.isFinite(r.zoom) ? clampZoom(r.zoom) : d.zoom,
    headingScale: num(r.headingScale, 0, 2, d.headingScale),
    headingWeight: oneOf(r.headingWeight, HEADING_WEIGHTS, d.headingWeight),
    boldWeight: oneOf(r.boldWeight, BOLD_WEIGHTS, d.boldWeight),
    textWeight: oneOf(r.textWeight, TEXT_WEIGHTS, d.textWeight),
    letterSpacing: num(r.letterSpacing, -0.02, 0.08, d.letterSpacing),
    codeScale: num(r.codeScale, 0.75, 1.1, d.codeScale),
    codeBackground: typeof r.codeBackground === "boolean" ? r.codeBackground : d.codeBackground,
    italicQuotes: typeof r.italicQuotes === "boolean" ? r.italicQuotes : d.italicQuotes,
    linkUnderline: typeof r.linkUnderline === "boolean" ? r.linkUnderline : d.linkUnderline,
    underscoreRules: typeof r.underscoreRules === "boolean" ? r.underscoreRules : d.underscoreRules,
    highlights: typeof r.highlights === "boolean" ? r.highlights : d.highlights,
    hlBang: oneOf(r.hlBang, HIGHLIGHT_CHOICES, d.hlBang),
    hlQuestion: oneOf(r.hlQuestion, HIGHLIGHT_CHOICES, d.hlQuestion),
    hlAt: oneOf(r.hlAt, HIGHLIGHT_CHOICES, d.hlAt),
    hlDollar: oneOf(r.hlDollar, HIGHLIGHT_CHOICES, d.hlDollar),
    hlDots: oneOf(r.hlDots, HIGHLIGHT_CHOICES, d.hlDots),
    customFont: cleanFontName(r.customFont),
    customMono: cleanFontName(r.customMono),
    performance: typeof r.performance === "boolean" ? r.performance : d.performance,
    smoothScroll: typeof r.smoothScroll === "boolean" ? r.smoothScroll : d.smoothScroll,
    appIcon: oneOf(r.appIcon, APP_ICONS, d.appIcon),
    iconHue: Math.round(num(r.iconHue, 0, 360 - ICON_HUE_STEP, d.iconHue)),
    jamaPreview: typeof r.jamaPreview === "boolean" ? r.jamaPreview : d.jamaPreview,
    jamaReader: typeof r.jamaReader === "boolean" ? r.jamaReader : d.jamaReader,
    obsidian: typeof r.obsidian === "boolean" ? r.obsidian : d.obsidian,
    obsHover: typeof r.obsHover === "boolean" ? r.obsHover : d.obsHover,
    obsHeadings: typeof r.obsHeadings === "boolean" ? r.obsHeadings : d.obsHeadings,
    obsTags: typeof r.obsTags === "boolean" ? r.obsTags : d.obsTags,
    obsTagChipsHidden: typeof r.obsTagChipsHidden === "boolean" ? r.obsTagChipsHidden : d.obsTagChipsHidden,
    obsUnlinked: typeof r.obsUnlinked === "boolean" ? r.obsUnlinked : d.obsUnlinked,
    obsRenameLinks: typeof r.obsRenameLinks === "boolean" ? r.obsRenameLinks : d.obsRenameLinks,
    obsTemplates: typeof r.obsTemplates === "boolean" ? r.obsTemplates : d.obsTemplates,
    obsCallouts: typeof r.obsCallouts === "boolean" ? r.obsCallouts : d.obsCallouts,
    obsWordCount: typeof r.obsWordCount === "boolean" ? r.obsWordCount : d.obsWordCount,
    obsFolding: typeof r.obsFolding === "boolean" ? r.obsFolding : d.obsFolding,
    obsRandom: typeof r.obsRandom === "boolean" ? r.obsRandom : d.obsRandom,
    imageViewer: typeof r.imageViewer === "boolean" ? r.imageViewer : d.imageViewer,
    dictation: typeof r.dictation === "boolean" ? r.dictation : d.dictation,
    music: typeof r.music === "boolean" ? r.music : d.music,
    musicBar: oneOf(r.musicBar, MUSIC_BARS, d.musicBar),
    musicView: oneOf(r.musicView, MUSIC_VIEWS, d.musicView),
    musicSort: oneOf(r.musicSort, MUSIC_SORTS, d.musicSort),
    musicLayout: oneOf(r.musicLayout, ["grid", "list"] as const, d.musicLayout),
    musicFolderTags: typeof r.musicFolderTags === "boolean" ? r.musicFolderTags : d.musicFolderTags,
    musicRestartQueue: typeof r.musicRestartQueue === "boolean" ? r.musicRestartQueue : d.musicRestartQueue,
    musicBoldPlaying: typeof r.musicBoldPlaying === "boolean" ? r.musicBoldPlaying : d.musicBoldPlaying,
    musicGlobalKeys: typeof r.musicGlobalKeys === "boolean" ? r.musicGlobalKeys : d.musicGlobalKeys,
    pauseAtZeroVolume: typeof r.pauseAtZeroVolume === "boolean" ? r.pauseAtZeroVolume : d.pauseAtZeroVolume,
    podcasts: typeof r.podcasts === "boolean" ? r.podcasts : d.podcasts,
    podcastBar: oneOf(r.podcastBar, MUSIC_BARS, d.podcastBar),
    podcastView: oneOf(r.podcastView, PODCAST_VIEWS, d.podcastView),
    podcastBack: (PODCAST_BACK as readonly unknown[]).includes(r.podcastBack) ? (r.podcastBack as number) : d.podcastBack,
    podcastForward: (PODCAST_FORWARD as readonly unknown[]).includes(r.podcastForward) ? (r.podcastForward as number) : d.podcastForward,
    podcastContinuous: typeof r.podcastContinuous === "boolean" ? r.podcastContinuous : d.podcastContinuous,
    podcastCountry: typeof r.podcastCountry === "string" && /^([a-z]{2})?$/.test(r.podcastCountry) ? r.podcastCountry : d.podcastCountry,
    audiobooks: typeof r.audiobooks === "boolean" ? r.audiobooks : d.audiobooks,
    audiobookBar: oneOf(r.audiobookBar, MUSIC_BARS, d.audiobookBar),
    audiobookLayout: oneOf(r.audiobookLayout, ["grid", "list"] as const, d.audiobookLayout),
    audiobookBack: (PODCAST_BACK as readonly unknown[]).includes(r.audiobookBack) ? (r.audiobookBack as number) : d.audiobookBack,
    audiobookForward: (PODCAST_FORWARD as readonly unknown[]).includes(r.audiobookForward) ? (r.audiobookForward as number) : d.audiobookForward,
  };
}

type Listener = (a: Appearance, changed: (keyof Appearance)[]) => void;

export class AppearanceStore {
  value: Appearance;
  private listeners: Listener[] = [];
  private readonly darkQuery = matchMedia("(prefers-color-scheme: dark)");

  constructor() {
    let raw: unknown = null;
    try {
      raw = JSON.parse(localStorage.getItem(KEY) ?? "null");
    } catch {
      raw = null;
    }
    this.value = validate(raw);
    this.darkQuery.addEventListener("change", () => {
      if (this.value.theme === SYSTEM_THEME) this.apply();
    });
  }

  onChange(fn: Listener): void {
    this.listeners.push(fn);
  }

  set(patch: Partial<Appearance>): void {
    const next = validate({ ...this.value, ...patch });
    const changed = (Object.keys(next) as (keyof Appearance)[]).filter((k) => next[k] !== this.value[k]);
    if (!changed.length) return;
    this.value = next;
    try {
      localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      /* private mode or full: still applies for this session */
    }
    this.apply();
    for (const fn of this.listeners) fn(next, changed);
  }

  reset(): void {
    this.set({ ...DEFAULTS });
  }

  zoomBy(step: number): void {
    this.set({ zoom: clampZoom(this.value.zoom + step) });
  }

  /** The theme actually shown ("system" resolved to Paper or Ink). */
  resolvedTheme(): Theme {
    const id = this.value.theme === SYSTEM_THEME ? (this.darkQuery.matches ? DARK_DEFAULT : LIGHT_DEFAULT) : this.value.theme;
    return themeById(id) ?? themeById(LIGHT_DEFAULT)!;
  }

  /** Write everything onto <html>. Safe to call any time. */
  apply(): void {
    const a = this.value;
    const root = document.documentElement;
    const t = this.resolvedTheme();
    const c = a.colorblind ? { ...t.colors, ...colorblindColors(t) } : t.colors;
    const vars: Record<string, string> = {
      "--bg": c.bg,
      "--panel": c.panel,
      "--panel-2": c.panel2,
      "--ink": c.ink,
      "--muted": c.muted,
      "--faint": c.faint,
      "--line": c.line,
      // "No colour": the text colour does the accent's job (its contrast with the background is the theme's best).
      "--accent": a.accent === "ink" ? c.ink : c.accent,
      "--on-accent": a.accent === "ink" ? c.bg : c.onAccent,
      "--mark": c.mark,
      "--string": c.string,
      "--ok": c.ok,
      "--warn": c.warn,
      "--bad": c.bad,
      "--warn-bg": c.warnBg,
      "--shadow": t.dark ? "0 8px 30px rgba(0, 0, 0, 0.5)" : "0 6px 24px rgba(30, 25, 15, 0.14)",
      "--scrim": scrimOf(t).scrim,
      "--scrim-soft": scrimOf(t).soft,
      "--editor-font": a.customFont ? `"${a.customFont}", ${FONTS[a.editorFont].stack}` : FONTS[a.editorFont].stack,
      "--mono": a.customMono ? `"${a.customMono}", ${MONO_STACK}` : MONO_STACK,
      "--h-scale": String(a.headingScale),
      "--h-weight": a.headingWeight,
      "--b-weight": a.boldWeight,
      "--text-weight": a.textWeight,
      "--letter-spacing": `${a.letterSpacing}em`,
      "--code-scale": String(a.codeScale),
      "--quote-style": a.italicQuotes ? "italic" : "normal",
      "--link-deco": a.linkUnderline ? "underline" : "none",
      "--ui-font": a.uiFont === "editor" ? FONTS[a.editorFont].stack : FONTS.sans.stack,
      "--editor-lh": String(LINE_HEIGHTS[a.lineHeight]),
      "--editor-width": WIDTHS[a.width],
      "--zoom": String(a.zoom),
      "--r-sm": RADII[a.corners][0],
      "--r-md": RADII[a.corners][1],
      "--r-lg": RADII[a.corners][2],
    };
    for (const [id, { color, alpha }] of Object.entries(highlightColors(t))) vars[`--hl-${id}`] = `color-mix(in srgb, ${color} ${Math.round(alpha * 100)}%, transparent)`;
    for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
    if (a.codeBackground) root.style.removeProperty("--code-bg");
    else root.style.setProperty("--code-bg", "transparent");
    // Unset for "Match theme": the highlight styles then fall back to theme colours.
    const syntax = syntaxColors(t, a.syntax);
    for (const role of SYNTAX_ROLES) {
      if (syntax) root.style.setProperty(`--syn-${role}`, syntax[role]);
      else root.style.removeProperty(`--syn-${role}`);
    }
    root.dataset.syntax = a.syntax;
    root.dataset.hover = a.hover;
    root.style.colorScheme = t.dark ? "dark" : "light";
    root.dataset.theme = t.id;
    root.dataset.borders = a.borders;
    root.dataset.density = a.density;
    root.dataset.motion = a.motion ? "on" : "off";
    root.dataset.cursor = a.cursor;
    root.dataset.cursorBlink = a.cursorBlink ? "on" : "off";
    root.dataset.colorblind = a.colorblind ? "on" : "off";
    root.dataset.shadows = a.shadows && !a.performance ? "on" : "off";
    root.dataset.labels = a.capsLabels ? "caps" : "plain";
    root.dataset.tints = a.tints ? "on" : "off";
    root.dataset.accent = a.accent;
    root.dataset.buttons = a.buttons;
    root.dataset.panels = a.panels;
    root.dataset.icons = a.iconWeight;
    root.dataset.hints = a.hints ? "on" : "off";
    root.dataset.noteDates = a.noteDates ? "on" : "off";
    root.dataset.scrollbars = a.scrollbars;
    root.dataset.corners = a.corners;
    root.dataset.perf = a.performance ? "on" : "off";
    root.dataset.imageViewer = a.imageViewer ? "on" : "off";
    for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
      meta.content = c.bg;
      meta.removeAttribute("media");
    }
  }
}
