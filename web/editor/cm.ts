// CodeMirror 6 setup. Several panes can show the same NoteBuffer: each pane
// has its own EditorView (own cursor, scroll, undo history), and every local
// edit is replayed into the other views of the same buffer. One document,
// many views, so two panes can never overwrite each other.

import { defaultKeymap, history, historyField, historyKeymap, undoDepth as undoDepthOf } from "@codemirror/commands";
import { ownedRuns } from "./commands.ts";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting, indentOnInput, indentUnit, bracketMatching } from "@codemirror/language";
import { lazySearch, loadSearchWhenIdle, setSearchMatches } from "./searchlazy.ts";
import { pasteLinks } from "./pastelink.ts";
import { urlClicks } from "./urlclick.ts";
import { Annotation, Compartment, EditorSelection, EditorState, Facet, Prec, Transaction, type Extension, type Text } from "@codemirror/state";
import { crosshairCursor, drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, placeholder, dropCursor, rectangularSelection } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import type { BufferStore, BufferView, NoteBuffer } from "../state/buffers.ts";
import type { IndentStyle } from "../../shared/types.ts";
import type { ObsidianEditorOpts, ObsidianHost } from "./obsidian.ts";
import { api } from "../api.ts";
import { isNotePath } from "../../shared/files.ts";
import { codeHighlight, syn } from "./highlight.ts";
import { fenceLanguage, loadLanguageForPath } from "./lazylang.ts";
import { jamaAtCursor, jamaLinks, openJama } from "./jama.ts";
import { noteImages } from "./images.ts";
import { taskCheckboxes } from "./tasks.ts";
import { markdownTables } from "./tables.ts";
import { underscoreRules } from "./rules.ts";
import { colouredHighlights, type HighlightMarkers } from "./highlights.ts";
import { frontMatter, frontMatterTags as fm } from "./frontmatter.ts";
import { tabKey, tabOptions } from "./tabkey.ts";
import { hurryOnKey, linkAtCursor, loadTypingAids, setHeadingCompleter, wikiLinks, type LinkHost } from "./wikilinks.ts";

/** Marks transactions that replay another pane's edit, so they aren't echoed back. */
const fromOtherPane = Annotation.define<boolean>();

const heading = syn("heading", "inherit");
const markdownHighlight = HighlightStyle.define([
  // Sizes and weights follow Appearance → Text styling (CSS variables from prefs.ts).
  { tag: t.heading1, color: heading, fontSize: "calc(1em + 0.55em * var(--h-scale, 1))", fontWeight: "var(--h-weight, 700)", lineHeight: "1.3" },
  { tag: t.heading2, color: heading, fontSize: "calc(1em + 0.3em * var(--h-scale, 1))", fontWeight: "var(--h-weight, 700)" },
  { tag: t.heading3, color: heading, fontSize: "calc(1em + 0.12em * var(--h-scale, 1))", fontWeight: "var(--h-weight, 700)" },
  { tag: [t.heading4, t.heading5, t.heading6], color: heading, fontWeight: "var(--h-weight, 700)" },
  { tag: t.strong, color: syn("strong", "inherit"), fontWeight: "var(--b-weight, 700)" },
  { tag: t.emphasis, color: syn("emphasis", "inherit"), fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: t.link, color: syn("link", "var(--accent)") },
  { tag: t.url, color: syn("url", "var(--muted)"), textDecoration: "var(--link-deco, underline)" },
  { tag: t.monospace, color: syn("code", "inherit"), fontFamily: "var(--mono)", fontSize: "calc(1em * var(--code-scale, 0.9))", backgroundColor: "var(--code-bg)", borderRadius: "3px" },
  { tag: t.quote, color: syn("quote", "var(--muted)"), fontStyle: "var(--quote-style, italic)" },
  { tag: [t.processingInstruction, t.contentSeparator, t.meta], color: syn("meta", "var(--faint)") },
  { tag: [t.keyword, t.atom, t.bool], color: syn("keyword", "var(--accent)") },
  { tag: [t.string, t.number], color: syn("string", "var(--string)") },
  { tag: t.comment, color: syn("comment", "var(--faint)"), fontStyle: "italic" },
  // Front matter (web/editor/frontmatter.ts): quiet metadata, keys and fences fainter still.
  { tag: fm.block, color: "var(--muted)", fontFamily: "var(--mono)", fontSize: "0.82em" },
  { tag: [fm.mark, fm.key], color: syn("meta", "var(--faint)") },
]);

const theme = EditorView.theme({
  "&": { height: "100%", backgroundColor: "transparent", color: "var(--ink)" },
  ".cm-scroller": { fontFamily: "var(--editor-font)", lineHeight: "var(--editor-lh)", overflow: "auto", fontWeight: "var(--text-weight, 400)", letterSpacing: "var(--letter-spacing, 0)" },
  ".cm-content": { maxWidth: "var(--editor-width)", margin: "0 auto", padding: "var(--editor-pad) var(--editor-pad) 40vh", caretColor: "var(--accent)" },
  ".cm-gutters": { backgroundColor: "transparent", border: "none", color: "var(--faint)", fontFamily: "var(--ui-font)", fontSize: "0.72em" },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 6px 0 14px", minWidth: "3ch" },
  // Lines changed since the last commit (web/editor/codeextras.ts).
  ".cm-changeGutter .cm-gutterElement": { width: "3px", marginLeft: "2px" },
  ".cm-changeGutter .cm-change-add": { background: "var(--ok)" },
  ".cm-changeGutter .cm-change-mod": { background: "var(--warn)" },
  ".cm-changeGutter .cm-change-del": { boxShadow: "inset 0 2px 0 var(--bad)" },
  ".cm-foldGutter .cm-gutterElement": { padding: "0 4px", cursor: "pointer", opacity: "0.7" },
  ".cm-foldGutter .cm-gutterElement:hover": { color: "var(--accent)", opacity: "1" },
  ".cm-foldPlaceholder": { background: "var(--accent-soft)", border: "none", color: "var(--accent)", padding: "0 6px", borderRadius: "var(--r-sm)" },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--muted)" },
  ".cm-line": { padding: "0" },
  "&.cm-focused": { outline: "none" },
  ".cm-cursor": { borderLeftColor: "var(--accent)", borderLeftWidth: "2px" },
  ".cm-activeLine": { backgroundColor: "var(--active-line)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "var(--selection) !important" },
  ".cm-placeholder": { color: "var(--faint)" },
  // The Ctrl+F panel. CodeMirror's own styles are light-only (grey gradient
  // buttons, white fields), so every part follows the theme here.
  ".cm-panels": { backgroundColor: "var(--panel)", color: "var(--ink)", borderColor: "var(--divider, var(--line))" },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--divider, var(--line))" },
  ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--divider, var(--line))" },
  ".cm-panel.cm-search": { padding: "6px 34px 6px 10px", fontFamily: "var(--ui-font)", fontSize: "13px", display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 6px" },
  // Find on one line, replace on the next (a <br> can't break a flex row, an empty item can).
  ".cm-panel.cm-search br": { display: "none" },
  ".cm-panel.cm-search::before": { content: '""', order: "1", flexBasis: "100%", height: "0" },
  ".cm-panel.cm-search [name^=replace]": { order: "2" },
  ".cm-panel.cm-search label": { fontSize: "12.5px", color: "var(--muted)", display: "inline-flex", alignItems: "center", gap: "4px", margin: "0 2px" },
  ".cm-panel.cm-search input[type=checkbox]": { accentColor: "var(--accent)", margin: "0" },
  ".cm-panel.cm-search [name=close]": { color: "var(--muted)", fontSize: "18px", top: "50%", transform: "translateY(-50%)", right: "8px", padding: "0 6px", borderRadius: "var(--r-sm)", background: "transparent" },
  ".cm-panel.cm-search [name=close]:hover": { color: "var(--ink)", background: "var(--hover, var(--accent-soft))" },
  ".cm-textfield": { fontFamily: "var(--ui-font)", fontSize: "13px", color: "var(--ink)", backgroundColor: "var(--bg)", border: "1px solid var(--line)", borderRadius: "var(--r-sm)", padding: "4px 8px", margin: "0", outline: "none", minWidth: "14em" },
  ".cm-textfield:focus": { borderColor: "var(--accent)", boxShadow: "0 0 0 2px var(--accent-soft)" },
  ".cm-textfield::placeholder": { color: "var(--faint)" },
  ".cm-button": { fontFamily: "var(--ui-font)", fontSize: "12.5px", color: "var(--ink)", backgroundColor: "var(--bg)", backgroundImage: "none", border: "1px solid var(--line)", borderRadius: "var(--r-sm)", padding: "3px 10px", margin: "0", cursor: "pointer" },
  ".cm-button:hover": { borderColor: "var(--accent)", color: "var(--accent)" },
  ".cm-button:active": { backgroundImage: "none", backgroundColor: "var(--accent-soft)" },
  ".cm-searchMatch": { backgroundColor: "var(--mark)", outline: "1px solid color-mix(in srgb, var(--accent) 45%, transparent)" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "var(--accent)", color: "var(--on-accent)" },
  ".cm-searchMatch.cm-searchMatch-selected *": { color: "var(--on-accent) !important" },
  ".cm-task": { display: "inline-block", verticalAlign: "-2px", marginRight: "1px" },
  ".cm-task-box": { width: "15px", height: "15px", margin: "0", accentColor: "var(--accent)", cursor: "pointer" },
  ".cm-wikilink": { color: syn("link", "var(--accent)"), textDecoration: "var(--link-deco, underline)", textDecorationColor: "var(--accent-soft)", textUnderlineOffset: "3px" },
  ".cm-wikilink-missing": { color: "var(--muted)", textDecorationStyle: "dashed", textDecorationColor: "var(--faint)" },
  ".cm-tooltip.cm-tooltip-autocomplete": {
    border: "1px solid var(--line)",
    background: "var(--bg)",
    borderRadius: "8px",
    boxShadow: "var(--shadow)",
    fontFamily: "var(--ui-font)",
    fontSize: "14px",
    overflow: "hidden",
  },
  ".cm-tooltip-autocomplete > ul > li": { padding: "5px 12px !important", lineHeight: "1.4" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { background: "var(--accent-soft)", color: "var(--ink)" },
  ".cm-completionMatchedText": { textDecoration: "none", color: "var(--accent)", fontWeight: "700" },
  ".cm-completionDetail": { color: "var(--faint)", marginLeft: "8px", fontStyle: "normal" },
  ".cm-tooltip.cm-tooltip-hover": { border: "1px solid var(--line)", background: "var(--bg)", color: "var(--ink)", borderRadius: "var(--r-md)", boxShadow: "var(--shadow)" },
  ".cm-jama-tip": { display: "grid", gap: "4px", maxWidth: "380px", padding: "10px 12px", fontFamily: "var(--ui-font)", fontSize: "13px", lineHeight: "1.4" },
  ".cm-jama-tip-head": { display: "flex", gap: "12px", justifyContent: "space-between", fontSize: "11.5px", color: "var(--muted)" },
  ".cm-jama-tip-name": { fontWeight: "600", fontSize: "14px" },
  ".cm-jama-tip-muted": { color: "var(--muted)", fontSize: "12px" },
  ".cm-jama-tip-desc": { color: "var(--ink)", whiteSpace: "pre-line", display: "-webkit-box", WebkitLineClamp: "5", WebkitBoxOrient: "vertical", overflow: "hidden" },
  ".cm-jama-tip-open": { color: "var(--accent)", fontSize: "12.5px", textDecoration: "none", justifySelf: "start", marginTop: "2px" },
});

/** Code files (IDE mode): monospace, full width, no wrapping, always line numbers. */
const codeTheme = EditorView.theme({
  ".cm-scroller": { fontFamily: "var(--mono)", fontSize: "0.88em", lineHeight: "1.55", fontWeight: "400", letterSpacing: "0" },
  ".cm-content": { maxWidth: "none", margin: "0", padding: "12px 16px 40vh 8px" },
});

/** True in editors showing a code or text file rather than a note. */
const isCodeEditor = Facet.define<boolean, boolean>({ combine: (v) => v.some(Boolean) });
/** The note an editor shows (for image paths when extras come back on). */
const notePathFacet = Facet.define<string, string>({ combine: (v) => v[0] ?? "" });

/** The file every editor shows (go to symbol, the outline). */
const pathFacet = Facet.define<string, string>({ combine: (v) => v[0] ?? "" });

/** The path of the file an editor shows. */
export function pathOfView(view: EditorView): string {
  return view.state.facet(pathFacet);
}

/** Told after any editor's text changes (typed, or replayed from another pane or a sync): the outline. */
const docListeners = new Set<(view: EditorView) => void>();
export function onEditorDocChange(f: (view: EditorView) => void): () => void {
  docListeners.add(f);
  return () => docListeners.delete(f);
}

/** Editor options from the Appearance panel, switchable on live editors. */
export interface EditorPrefs {
  lineNumbers: boolean;
  activeLine: boolean;
  spellcheck: boolean;
  /** Show the minimap (IDE mode, when turned on). */
  minimap: boolean;
  /** Typing an opening bracket or quote adds the closing one. */
  closeBrackets: boolean;
  /** Spaces one Tab makes (code files: unless .editorconfig or the file itself says otherwise). */
  tabSize: number;
  /** Notes: Tab on a bullet line indents the whole bullet. */
  bulletTab: boolean;
  /** Notes: a line of three underscores is drawn as a rule. */
  underscoreRules: boolean;
  /** Notes: the colour of each highlight marker that is on ("!!text!!"); null = highlighting off. */
  highlights: HighlightMarkers | null;
  /** Obsidian extras for notes' editors (web/editor/obsidian.ts, loaded on demand); null = off. */
  obsidian: ObsidianEditorOpts | null;
  /**
   * Performance mode: no image previews, code-fence highlighting, Jama links,
   * matching-word highlights, current-line highlight or spell check.
   */
  performance: boolean;
}

/** The optional extras performance mode drops (notes get images and fence highlighting too). */
const extrasSlot = new Compartment();
function extrasExtension(perf: boolean, notePath: string | null): Extension {
  if (perf) return notePath ? markdownLang(false) : [];
  return [jamaLinks, notePath ? [markdownLang(true), noteImages(notePath)] : []];
}
/**
 * No indented code blocks: Tab makes four spaces, and a paragraph indented by
 * one Tab would otherwise be drawn as code. Fenced blocks (```) are the way.
 */
const noIndentedCode = { remove: ["IndentedCode"] };
const noteMarkdown = [noIndentedCode, frontMatter];
function markdownLang(fences: boolean): Extension {
  return markdown({ base: markdownLanguage, codeLanguages: fences ? fenceLanguage : undefined, extensions: noteMarkdown });
}
/** The buffer each editor shows. */
const bufferOfView = new WeakMap<EditorView, NoteBuffer>();
/** Last performance setting applied to each editor, so other option changes don't re-parse. */
const perfApplied = new WeakMap<EditorView, boolean>();

/**
 * CodeMirror's own keys, minus every command the key table (web/keys) owns:
 * those are dispatched by the table, so rebinding one really moves it.
 */
const basicKeys = [...defaultKeymap, ...historyKeymap].filter((b) => !ownedRuns.has(b.run));

/** The editor view a key event came from, for the key table. */
export function editorForTarget(target: EventTarget | null): { view: EditorView; inPanel: boolean } | null {
  if (!(target instanceof Element)) return null;
  const dom = target.closest(".cm-editor");
  if (!(dom instanceof HTMLElement)) return null;
  const view = EditorView.findFromDOM(dom);
  if (!view) return null;
  return { view, inPanel: !target.closest(".cm-content") };
}

const prefsSlot = new Compartment();
/** Code files: indentation, fold gutter and completions (web/editor/codeextras.ts, loaded with the first code file). */
const codeSlot = new Compartment();
let codeExtrasCode: Promise<typeof import("./codeextras.ts")> | null = null;
const loadCodeExtras = () => (codeExtrasCode ??= import("./codeextras.ts"));
/** Live code editors (their words feed each other's completions). */
const codeViews = new Set<EditorView>();
/** The indentation each code editor uses, for the status bar. */
const viewIndent = new WeakMap<EditorView, { indent: IndentStyle | null; from: "editorconfig" | "detected" | "default" }>();

/** HEAD moved (a sync, a commit, a pull): code editors compare with it again. */
export function refreshGitMarks(): void {
  void codeExtrasCode?.then((m) => m.refreshGitBases(), () => undefined);
}

/** How a code editor indents ("from" says where that came from); null for notes or before it's known. */
export function indentOfView(view: EditorView): { indent: IndentStyle | null; from: "editorconfig" | "detected" | "default" } | null {
  return viewIndent.get(view) ?? null;
}

function setCodeExtras(view: EditorView, buffer: NoteBuffer, perf: boolean, onIndentKnown?: () => void): void {
  void loadCodeExtras().then(
    (m) => {
      if (!view.dom.isConnected && !codeViews.has(view)) return;
      let known = viewIndent.get(view);
      if (!known) {
        const detected = buffer.indent ? null : m.detectIndent(view.state.doc);
        known = buffer.indent ? { indent: buffer.indent, from: "editorconfig" } : detected ? { indent: detected, from: "detected" } : { indent: null, from: "default" };
        viewIndent.set(view, known);
        onIndentKnown?.();
      }
      const others = () => [...codeViews].map((v) => v.state.doc);
      const head = () => api.gitFile("HEAD", buffer.path).then((r) => r.text, () => null);
      view.dispatch({ effects: codeSlot.reconfigure([m.indentExtension(known.indent), perf ? [] : m.editingExtras(others, head)]) });
    },
    () => undefined, // offline before it was ever loaded: plain editing still works
  );
}
/**
 * IDE mode's Comprehensive level (web/idepro.ts, loaded on demand): what it adds to a
 * code editor, by the file's path. Null in notes mode and the Basic level, where the
 * slot stays empty and costs nothing.
 */
const proSlot = new Compartment();
let proExtension: ((path: string) => Extension) | null = null;
export function setProExtension(make: ((path: string) => Extension) | null): void {
  proExtension = make;
  for (const view of codeViews) view.dispatch({ effects: proSlot.reconfigure(make ? make(pathOfView(view)) : []) });
}
/** A code file's language: empty at first, filled in once its parser has loaded. */
const langSlot = new Compartment();
/** The IDE minimap: empty unless shown (its code loads the first time). */
const mapSlot = new Compartment();
let minimapCode: Promise<Extension> | null = null;
const loadMinimap = () => (minimapCode ??= import("./minimap.ts").then((m) => m.minimap));

function setMinimap(view: EditorView, on: boolean): void {
  if (!on) {
    view.dispatch({ effects: mapSlot.reconfigure([]) });
    return;
  }
  void loadMinimap().then(
    (ext) => {
      if (view.dom.isConnected) view.dispatch({ effects: mapSlot.reconfigure(ext) });
    },
    () => undefined, // offline before it was ever loaded: no minimap
  );
}

/**
 * Closing brackets and quotes: its code (./typingaids.ts) loads just after
 * start-up, so the slot is empty for the first moments of the first editor.
 */
const bracketSlot = new Compartment();
let typingAids: typeof import("./typingaids.ts") | null = null;
const wantsBrackets = new WeakMap<EditorView, boolean>();
const bracketsExtension = (on: boolean): Extension => (on && typingAids ? typingAids.brackets() : []);
/** Turns bracket closing on in an editor made before its code had loaded. */
function bracketsWhenLoaded(view: EditorView): void {
  if (typingAids) return;
  loadTypingAids().then(
    (m) => {
      typingAids = m;
      if (wantsBrackets.get(view) && view.dom.isConnected) view.dispatch({ effects: bracketSlot.reconfigure(m.brackets()) });
    },
    () => undefined,
  );
}

function prefsExtension(p: EditorPrefs, code: boolean): Extension {
  const spell = p.spellcheck && !code && !p.performance;
  return [
    p.lineNumbers || code ? [lineNumbers(), highlightActiveLineGutter()] : [],
    p.activeLine && !p.performance ? highlightActiveLine() : [],
    p.underscoreRules && !code ? underscoreRules : [],
    code ? [] : colouredHighlights(p.highlights),
    // Low: a language's own unit (Python) and a code file's known indent come first.
    Prec.low(indentUnit.of(" ".repeat(p.tabSize))),
    tabOptions({ atCursor: !code, bullets: p.bulletTab }),
    EditorView.contentAttributes.of({ spellcheck: String(spell), autocorrect: spell ? "on" : "off", autocapitalize: code ? "off" : "sentences" }),
  ];
}

/** Obsidian extras in notes' editors: empty until turned on (their code loads then). */
const obsSlot = new Compartment();
let obsidianCode: Promise<typeof import("./obsidian.ts")> | null = null;
const loadObsidian = () => (obsidianCode ??= import("./obsidian.ts"));
let obsHost: ObsidianHost | null = null;
/** What the extras ask of the app (resolve links, read notes, search a tag, word counts). */
export function setObsidianHost(host: ObsidianHost): void {
  obsHost = host;
}
/** The extras last applied to each editor (as JSON), so other option changes leave them be. */
const obsApplied = new WeakMap<EditorView, string>();

function setObsidian(view: EditorView, o: ObsidianEditorOpts | null): void {
  if (view.state.facet(isCodeEditor)) return;
  if (!o?.headings) setHeadingCompleter(null);
  const key = JSON.stringify(o);
  if ((obsApplied.get(view) ?? "null") === key) return;
  obsApplied.set(view, key);
  if (!o || !obsHost) {
    view.dispatch({ effects: obsSlot.reconfigure([]) });
    return;
  }
  const host = obsHost;
  void loadObsidian().then(
    (m) => {
      if (obsApplied.get(view) === key && view.dom.isConnected) view.dispatch({ effects: obsSlot.reconfigure(m.obsidianExtension(o, host)) });
    },
    () => undefined, // offline before it was ever loaded: plain notes
  );
}

/** Apply new editor options to an open editor (and re-measure after font changes). */
export function applyEditorPrefs(view: EditorView, p: EditorPrefs): void {
  const code = view.state.facet(isCodeEditor);
  wantsBrackets.set(view, p.closeBrackets);
  const effects = [prefsSlot.reconfigure(prefsExtension(p, code)), bracketSlot.reconfigure(bracketsExtension(p.closeBrackets))];
  const perfChanged = perfApplied.get(view) !== p.performance;
  if (perfChanged) {
    perfApplied.set(view, p.performance);
    setSearchMatches(view, !p.performance);
    effects.push(extrasSlot.reconfigure(extrasExtension(p.performance, code ? null : view.state.facet(notePathFacet))));
  }
  view.dispatch({ effects });
  const buffer = bufferOfView.get(view);
  if (perfChanged && code && buffer) setCodeExtras(view, buffer, p.performance);
  setMinimap(view, p.minimap);
  setObsidian(view, p.obsidian);
}

export interface PaneEditor extends BufferView {
  view: EditorView;
  destroy(): void;
}

export function createEditor(opts: {
  parent: HTMLElement;
  buffer: NoteBuffer;
  store: BufferStore;
  cursor?: { anchor: number; head: number };
  onFocus: () => void;
  onViewState: (cursor: { anchor: number; head: number }, scrollTop: number) => void;
  onRefresh: () => void;
  extraKeys?: { key: string; run: () => boolean }[];
  links: LinkHost;
  prefs: EditorPrefs;
}): PaneEditor {
  const { buffer, store } = opts;
  const len = buffer.doc.length;
  const clamp = (n: number) => Math.max(0, Math.min(len, n));
  const selection = opts.cursor ? EditorSelection.single(clamp(opts.cursor.anchor), clamp(opts.cursor.head)) : undefined;
  const code = !isNotePath(buffer.path);
  // Notes: Markdown (with highlighted code fences), wiki links, checkboxes. Code: its language.
  const kind: Extension = code
    ? [isCodeEditor.of(true), langSlot.of([]), codeSlot.of([]), proSlot.of(proExtension ? proExtension(buffer.path) : []), syntaxHighlighting(codeHighlight), Prec.high(codeTheme)]
    : [
        EditorView.lineWrapping,
        notePathFacet.of(buffer.path),
        syntaxHighlighting(markdownHighlight),
        syntaxHighlighting(codeHighlight),
        placeholder("Start writing…"),
        wikiLinks(opts.links),
        taskCheckboxes(),
        pasteLinks,
        markdownTables(),
        obsSlot.of([]),
      ];

  let paneEditor!: PaneEditor;
  const extensions: Extension[] = [
        pathFacet.of(buffer.path),
        history(),
        drawSelection(),
        // Several cursors, Sublime-style: Ctrl+Alt+Up/Down adds one above/below
        // (web/editor/commands.ts), Alt+drag selects a column; Esc goes back to one cursor.
        EditorState.allowMultipleSelections.of(true),
        rectangularSelection(),
        crosshairCursor(),
        dropCursor(),
        prefsSlot.of(prefsExtension(opts.prefs, code)),
        bracketSlot.of(bracketsExtension(opts.prefs.closeBrackets)),
        hurryOnKey,
        mapSlot.of([]),
        extrasSlot.of(extrasExtension(opts.prefs.performance, code ? null : buffer.path)),
        indentOnInput(),
        bracketMatching(),
        urlClicks,
        kind,
        keymap.of([
          ...(opts.extraKeys ?? []),
          {
            key: "Alt-Enter",
            run: (v) => {
              const jama = jamaAtCursor(v);
              if (jama) return openJama(jama);
              const link = linkAtCursor(v);
              if (!link) return false;
              opts.links.follow(link.target, false, link.heading);
              return true;
            },
          },
          ...basicKeys,
          tabKey,
        ]),
        lazySearch,
        theme,
        EditorView.domEventHandlers({
          focus: () => {
            opts.onFocus();
            return false;
          },
          scroll: () => {
            report();
            return false;
          },
        }),
        EditorView.updateListener.of((u) => {
          if (u.selectionSet) report();
        }),
      ];
  // Shown before with the same text (another tab, another note): undo history and selection carry on.
  const kept = keptStates.get(buffer.path);
  keptStates.delete(buffer.path);
  let state: EditorState | null = null;
  if (kept && kept.doc === buffer.doc.toString()) {
    try {
      state = EditorState.fromJSON(kept.json, { extensions }, { history: historyField });
    } catch {
      state = null; // from an older build: start afresh
    }
  }
  const view = new EditorView({
    parent: opts.parent,
    state: state ?? EditorState.create({ doc: buffer.doc, selection, extensions }),
    dispatchTransactions(trs, v) {
      v.update(trs);
      let local = false;
      for (const tr of trs) {
        if (!tr.docChanged || tr.annotation(fromOtherPane)) continue;
        local = true;
        for (const other of buffer.views) {
          if (other === paneEditor) continue;
          (other as PaneEditor).view.dispatch({
            changes: tr.changes,
            annotations: [fromOtherPane.of(true), Transaction.addToHistory.of(false)],
          });
        }
      }
      if (local) store.localChange(buffer, v.state.doc);
      if (docListeners.size && trs.some((tr) => tr.docChanged)) for (const f of docListeners) f(v);
    },
  });

  wantsBrackets.set(view, opts.prefs.closeBrackets);
  if (!typingAids) bracketsWhenLoaded(view);
  else if (state) view.dispatch({ effects: bracketSlot.reconfigure(bracketsExtension(opts.prefs.closeBrackets)) }); // a kept state may predate the load

  let reportTimer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;
  function report(): void {
    if (reportTimer) return;
    reportTimer = setTimeout(() => {
      reportTimer = null;
      const sel = view.state.selection.main;
      opts.onViewState({ anchor: sel.anchor, head: sel.head }, view.scrollDOM.scrollTop);
    }, 250);
  }

  paneEditor = {
    view,
    replaceDoc(doc: Text) {
      const change = minimalChange(view.state.doc.toString(), doc.toString());
      if (!change) return;
      view.dispatch({ changes: change, annotations: [fromOtherPane.of(true), Transaction.addToHistory.of(false)] });
    },
    refresh: () => opts.onRefresh(),
    destroy() {
      destroyed = true;
      codeViews.delete(view);
      if (reportTimer) clearTimeout(reportTimer);
      keepState(buffer.path, view.state);
      store.detach(buffer, paneEditor);
      view.destroy();
    },
  };
  store.attach(buffer, paneEditor);
  perfApplied.set(view, opts.prefs.performance);
  setSearchMatches(view, !opts.prefs.performance);
  loadSearchWhenIdle();
  if (opts.prefs.minimap) setMinimap(view, true);
  if (!code) setObsidian(view, opts.prefs.obsidian);
  bufferOfView.set(view, buffer);
  if (code) {
    codeViews.add(view);
    setCodeExtras(view, buffer, opts.prefs.performance, () => opts.onRefresh());
    // The editor is usable at once; highlighting appears when the parser arrives.
    void loadLanguageForPath(buffer.path).then(
      (lang) => {
        if (!destroyed) view.dispatch({ effects: langSlot.reconfigure(lang) });
      },
      () => undefined, // offline and never loaded: plain text is fine
    );
  }
  return paneEditor;
}

/**
 * Editors of files no longer showing (a tab switched away, another note opened):
 * their text, selection and undo history, by path, newest last. The editor is
 * rebuilt per file, so this is what keeps undo working across tab switches.
 */
const keptStates = new Map<string, { doc: string; json: unknown }>();
const KEPT_MAX = 30;
function keepState(path: string, state: EditorState): void {
  // Nothing to undo: nothing worth keeping (the cursor is remembered by the workspace).
  if (!state.field(historyField, false) || !undoDepthOf(state)) return;
  keptStates.delete(path);
  keptStates.set(path, { doc: state.doc.toString(), json: state.toJSON({ history: historyField }) });
  for (const k of keptStates.keys()) {
    if (keptStates.size <= KEPT_MAX) break;
    keptStates.delete(k);
  }
}

/** Single replace covering only the region that differs, so cursors elsewhere stay put. */
export function minimalChange(a: string, b: string): { from: number; to: number; insert: string } | null {
  if (a === b) return null;
  let start = 0;
  const max = Math.min(a.length, b.length);
  while (start < max && a.charCodeAt(start) === b.charCodeAt(start)) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a.charCodeAt(endA - 1) === b.charCodeAt(endB - 1)) {
    endA--;
    endB--;
  }
  return { from: start, to: endA, insert: b.slice(start, endB) };
}
