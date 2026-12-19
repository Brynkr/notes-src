// What a language server adds to a code editor (IDE mode, Comprehensive level):
// problems underlined and marked in the gutter, documentation on hover,
// completions with documentation and snippets, parameter hints, the other uses
// of the symbol under the cursor, and the commands: go to definition, find
// references, rename, format, quick fixes, header ↔ source.
//
// One extension per editor (`lspExtension`), given the file's path. Everything
// asks the manager for the file's server at the moment it is needed, so an
// editor works plainly until the server is ready, and again if it stops.

import { autocompletion, insertCompletionText, pickedCompletion, snippet, type Completion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { getIndentUnit, indentUnit } from "@codemirror/language";
import { Compartment, EditorSelection, EditorState, Prec, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import { Decoration, EditorView, gutter, GutterMarker, hoverTooltip, keymap, showTooltip, ViewPlugin, type DecorationSet, type Tooltip, type ViewUpdate } from "@codemirror/view";
import { Cancelled, type LspClient } from "./client.ts";
import { blocksText, completionType, convertSnippet, headerOrSource, markupBlocks, offsetsToRange, offsetToPos, posToOffset, rangeToOffsets, severityName, type Block } from "./convert.ts";
import type { DocView, LspManager } from "./manager.ts";
import type { CodeAction, Command, CompletionItem, CompletionList, Diagnostic, DocumentHighlight, Hover, Location, LocationLink, MarkupContent, Range, SignatureHelp, TextEdit, WorkspaceEdit } from "./protocol.ts";

/** A place a command leads to: a file by its address, and where in it. */
export interface Place {
  uri: string;
  range: Range;
}

/** What the editor's language features ask of the rest of the app. */
export interface EditorHost {
  manager: LspManager;
  /** Go to a place: a file in the open folders opens in a tab, any other is shown read-only. */
  goTo(place: Place, from: EditorView): void;
  /** List places to pick from (references, several definitions). */
  pickPlace(title: string, places: Place[], from: EditorView): void;
  applyEdit(edit: WorkspaceEdit): Promise<boolean>;
  menu(x: number, y: number, items: { label: string; run: () => void }[], label: string): void;
  /** A short message in the status bar (nothing found, what was done). */
  hint(text: string): void;
  toast(message: string, kind: "info" | "warn" | "error"): void;
  /** Every file listed in the tree (the header ↔ source fallback). */
  files(): Iterable<string>;
  openPath(path: string): void;
}

let host: EditorHost;
const pathOf = new WeakMap<EditorView, string>();

function serverOf(view: EditorView): { client: LspClient; uri: string; path: string } | null {
  const path = pathOf.get(view);
  const s = path ? host.manager.server(path) : null;
  return s && path ? { ...s, path } : null;
}

const docId = (uri: string) => ({ textDocument: { uri } });
const at = (uri: string, doc: Text, pos: number) => ({ textDocument: { uri }, position: offsetToPos(doc, pos) });
const quiet = (err: unknown) => {
  if (!(err instanceof Cancelled)) host.hint((err as Error).message);
};

// --- drawing documentation -----------------------------------------------------------

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** Documentation blocks as elements. Built node by node: nothing a server sends is ever parsed as HTML. */
function renderBlocks(blocks: Block[]): HTMLElement {
  const box = el("div", "cm-lsp-doc");
  for (const b of blocks) {
    if (b.kind === "code") box.append(el("pre", "cm-lsp-code", b.text));
    else if (b.kind === "rule") box.append(el("hr", ""));
    else {
      const p = el("p", "");
      for (const i of b.inlines) p.append(i.code ? el("code", "", i.text) : i.bold ? el("strong", "", i.text) : i.italic ? el("em", "", i.text) : i.text);
      box.append(p);
    }
  }
  return box;
}

// --- problems ------------------------------------------------------------------------

interface Problem {
  from: number;
  to: number;
  d: Diagnostic;
}

interface Problems {
  list: Problem[];
  marks: DecorationSet;
  /** The worst severity on each line that has a problem, by the line's start, with what to say there. */
  lines: Map<number, { severity: number; text: string }>;
}

const MAX_PROBLEMS = 500;
const NO_PROBLEMS: Problems = { list: [], marks: Decoration.none, lines: new Map() };
const setProblems = StateEffect.define<Diagnostic[]>();

function problemText(d: Diagnostic): string {
  const where = [d.source, d.code !== undefined ? String(d.code) : ""].filter(Boolean).join(" ");
  return where ? `${d.message} (${where})` : d.message;
}

function linesOf(doc: Text, list: Problem[]): Problems["lines"] {
  const lines = new Map<number, { severity: number; text: string }>();
  for (const p of list) {
    const from = doc.lineAt(Math.min(p.from, doc.length)).from;
    const severity = p.d.severity ?? 1;
    const was = lines.get(from);
    if (!was) lines.set(from, { severity, text: problemText(p.d) });
    else lines.set(from, { severity: Math.min(was.severity, severity), text: `${was.text}\n${problemText(p.d)}` });
  }
  return lines;
}

function buildProblems(doc: Text, diagnostics: Diagnostic[]): Problems {
  if (!diagnostics.length) return NO_PROBLEMS;
  const list: Problem[] = [];
  const marks = [];
  for (const d of diagnostics.slice(0, MAX_PROBLEMS)) {
    let { from, to } = rangeToOffsets(doc, d.range);
    if (from === to) {
      // A point: underline the character there (or the one before, at a line's end).
      const line = doc.lineAt(from);
      if (to < line.to) to++;
      else if (from > line.from) from--;
    }
    list.push({ from, to, d });
    if (from < to) {
      const tags = d.tags ?? [];
      marks.push(Decoration.mark({ class: `cm-lsp-problem cm-lsp-${severityName(d.severity)}${tags.includes(1) ? " cm-lsp-unused" : ""}${tags.includes(2) ? " cm-lsp-deprecated" : ""}` }).range(from, to));
    }
  }
  return { list, marks: Decoration.set(marks, true), lines: linesOf(doc, list) };
}

const problemsField = StateField.define<Problems>({
  create: () => NO_PROBLEMS,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setProblems)) return buildProblems(tr.state.doc, e.value);
    if (!tr.docChanged || !value.list.length) return value;
    // While typing they stay on their text; the server's next report replaces them.
    const list = value.list.map((p) => {
      const from = tr.changes.mapPos(p.from, 1);
      return { from, to: Math.max(from, tr.changes.mapPos(p.to, -1)), d: p.d };
    });
    return { list, marks: value.marks.map(tr.changes), lines: linesOf(tr.state.doc, list) };
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.marks),
});

class ProblemMarker extends GutterMarker {
  readonly severity: number;
  readonly text: string;
  constructor(severity: number, text: string) {
    super();
    this.severity = severity;
    this.text = text;
  }
  eq(other: GutterMarker): boolean {
    return other instanceof ProblemMarker && other.severity === this.severity && other.text === this.text;
  }
  toDOM(): Node {
    const dot = el("span", `cm-lsp-dot cm-lsp-dot-${severityName(this.severity)}`);
    dot.title = this.text;
    return dot;
  }
}

const problemGutter = gutter({
  class: "cm-lsp-gutter",
  lineMarker(view, line) {
    const p = view.state.field(problemsField).lines.get(line.from);
    return p ? new ProblemMarker(p.severity, p.text) : null;
  },
  lineMarkerChange: (u) => u.startState.field(problemsField) !== u.state.field(problemsField),
});

/** The problems in an editor, in order (the Problems list reads the manager's; this is for the cursor's commands). */
function problemsOf(view: EditorView): Problem[] {
  return view.state.field(problemsField, false)?.list ?? [];
}

// --- hover ---------------------------------------------------------------------------

const hover = hoverTooltip(
  async (view, pos): Promise<Tooltip | null> => {
    const here = problemsOf(view).filter((p) => p.from <= pos && pos <= p.to);
    const s = serverOf(view);
    let answer: Hover | null = null;
    if (s?.client.capabilities.hoverProvider) {
      try {
        answer = await s.client.request<Hover | null>("textDocument/hover", at(s.uri, view.state.doc, pos));
      } catch {
        answer = null; // no documentation is not worth a message
      }
    }
    const blocks = markupBlocks(answer?.contents);
    if (!here.length && !blocks.length) return null;
    const doc = view.state.doc;
    let range = answer?.range ? rangeToOffsets(doc, answer.range) : null;
    if (!range && here.length) range = { from: here[0].from, to: here[0].to };
    return {
      pos: Math.min(range?.from ?? pos, doc.length),
      end: Math.min(range?.to ?? pos, doc.length),
      above: true,
      create: () => {
        const dom = el("div", "cm-lsp-tip");
        for (const p of here) dom.append(el("div", `cm-lsp-tip-problem cm-lsp-tip-${severityName(p.d.severity)}`, problemText(p.d)));
        if (blocks.length) dom.append(renderBlocks(blocks));
        return { dom };
      },
    };
  },
  { hoverTime: 350 },
);

// --- completion ----------------------------------------------------------------------

function applyAdditional(view: EditorView, edits: TextEdit[] | undefined, before: number): void {
  if (!edits?.length) return;
  const doc = view.state.doc;
  const changes = edits.map((e) => ({ ...rangeToOffsets(doc, e.range), insert: e.newText }));
  // Only edits that sit wholly before the completion (imports, #includes at the top): their places haven't moved.
  if (changes.some((c) => c.to > before)) return;
  view.dispatch({ changes, userEvent: "input.complete" });
}

function option(item: CompletionItem, rank: number, s: { client: LspClient; uri: string }): Completion {
  const shown = item.label.replace(/^[\s•]+/, "");
  const match = item.filterText ?? shown;
  let resolved: Promise<CompletionItem> | null = null;
  const resolve = () =>
    (resolved ??= s.client.capabilities.completionProvider?.resolveProvider ? s.client.request<CompletionItem>("completionItem/resolve", item).then((r) => r ?? item, () => item) : Promise.resolve(item));
  return {
    label: match,
    displayLabel: match === shown ? undefined : shown,
    detail: (item.labelDetails?.description ?? item.detail ?? "").slice(0, 60) || undefined,
    type: completionType(item.kind),
    boost: Math.max(-99, 60 - rank),
    info: async () => {
      const full = item.documentation ? item : await resolve();
      const blocks = markupBlocks(full.documentation as MarkupContent | string | undefined);
      const signature = full.detail && full.detail.length > 60 ? full.detail : "";
      if (!blocks.length && !signature) return null;
      const dom = renderBlocks(blocks);
      if (signature) dom.prepend(el("pre", "cm-lsp-code", signature));
      return dom;
    },
    apply(view, completion, from, to) {
      const doc = view.state.doc;
      const edit = item.textEdit;
      const range = edit ? ("range" in edit ? edit.range : edit.insert) : null;
      const start = range ? Math.min(posToOffset(doc, range.start), from) : from;
      const text = edit?.newText ?? item.insertText ?? shown;
      const extra = item.additionalTextEdits;
      // Edits that came with the item go in first (they are above the cursor), and the completion moves down with them.
      let shift = 0;
      if (extra?.length) {
        const changes = extra.map((e) => ({ ...rangeToOffsets(doc, e.range), insert: e.newText }));
        if (changes.every((c) => c.to <= start)) {
          const tr = view.state.update({ changes, userEvent: "input.complete" });
          shift = tr.changes.mapPos(start, 1) - start;
          view.dispatch(tr);
        }
      }
      if (item.insertTextFormat === 2) snippet(convertSnippet(text))(view, completion, start + shift, to + shift);
      else view.dispatch({ ...insertCompletionText(view.state, text, start + shift, to + shift), annotations: pickedCompletion.of(completion) });
      // Some servers only say which import a completion needs when asked about that one item.
      if (!extra && s.client.capabilities.completionProvider?.resolveProvider) void resolve().then((full) => view.dom.isConnected && applyAdditional(view, full.additionalTextEdits, start + shift));
    },
  };
}

async function complete(ctx: CompletionContext): Promise<CompletionResult | null> {
  const view = ctx.view;
  const s = view ? serverOf(view) : null;
  const provider = s?.client.capabilities.completionProvider;
  if (!s || !provider) return null;
  const word = ctx.matchBefore(/[\w$]+/);
  const before = ctx.state.sliceDoc(Math.max(0, ctx.pos - 3), ctx.pos);
  const trigger = word ? undefined : (provider.triggerCharacters ?? []).find((t) => before.endsWith(t));
  if (!ctx.explicit && !word && !trigger) return null;
  const abort = new AbortController();
  ctx.addEventListener("abort", () => abort.abort());
  let result: CompletionList | CompletionItem[] | null;
  try {
    result = await s.client.request<CompletionList | CompletionItem[] | null>(
      "textDocument/completion",
      { ...at(s.uri, ctx.state.doc, ctx.pos), context: trigger ? { triggerKind: 2, triggerCharacter: trigger } : { triggerKind: 1 } },
      abort.signal,
    );
  } catch {
    return null;
  }
  const items = Array.isArray(result) ? result : (result?.items ?? []);
  if (!items.length) return null;
  const sorted = [...items].sort((a, b) => {
    const x = a.sortText ?? a.label;
    const y = b.sortText ?? b.label;
    return x < y ? -1 : x > y ? 1 : 0;
  });
  return {
    from: word ? word.from : ctx.pos,
    options: sorted.map((item, i) => option(item, i, s)),
    // A complete list is narrowed here as more is typed; an incomplete one is asked for again.
    validFor: Array.isArray(result) || !result?.isIncomplete ? /^[\w$]*$/ : undefined,
  };
}

/**
 * While a file's server offers completions, it is the editor's only source of them:
 * the language package's own names and the words of the open files would list most
 * things twice. Empty until then, and again if the server stops, so completion falls
 * back to what the Basic level has (web/editor/codeextras.ts).
 */
const completionSlot = new Compartment();
const serverCompletion = autocompletion({ override: [complete] });

// --- parameter hints -----------------------------------------------------------------

const setSignature = StateEffect.define<{ pos: number; help: SignatureHelp } | null>();

function signatureTip(pos: number, help: SignatureHelp): Tooltip {
  return {
    pos,
    above: true,
    create: () => {
      const dom = el("div", "cm-lsp-tip cm-lsp-signature");
      const sig = help.signatures[Math.min(help.activeSignature ?? 0, help.signatures.length - 1)];
      const active = sig.activeParameter ?? help.activeParameter ?? 0;
      const param = sig.parameters?.[active];
      const line = el("pre", "cm-lsp-code");
      let span: [number, number] | null = null;
      if (param) {
        if (Array.isArray(param.label)) span = param.label;
        else {
          const i = sig.label.indexOf(param.label);
          if (i >= 0) span = [i, i + param.label.length];
        }
      }
      if (span) line.append(sig.label.slice(0, span[0]), el("strong", "cm-lsp-param", sig.label.slice(span[0], span[1])), sig.label.slice(span[1]));
      else line.textContent = sig.label;
      dom.append(line);
      const doc = markupBlocks((param?.documentation ?? sig.documentation) as MarkupContent | string | undefined);
      if (doc.length) dom.append(renderBlocks(doc));
      if (help.signatures.length > 1) dom.append(el("div", "cm-lsp-more", `${(help.activeSignature ?? 0) + 1} of ${help.signatures.length}`));
      return { dom };
    },
  };
}

const signatureField = StateField.define<Tooltip | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setSignature)) return e.value && e.value.help.signatures.length ? signatureTip(e.value.pos, e.value.help) : null;
    return value && tr.docChanged ? { ...value, pos: tr.changes.mapPos(value.pos) } : value;
  },
  provide: (f) => showTooltip.from(f),
});

// --- other uses of the symbol under the cursor ---------------------------------------

const setUses = StateEffect.define<{ from: number; to: number }[]>();
const useMark = Decoration.mark({ class: "cm-lsp-use" });
const usesField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setUses)) return Decoration.set(e.value.filter((r) => r.from < r.to).map((r) => useMark.range(r.from, r.to)), true);
    return tr.docChanged ? Decoration.none : value;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// --- the editor's connection ---------------------------------------------------------

class Connection implements DocView {
  private readonly view: EditorView;
  private readonly path: string;
  private signatureTimer: ReturnType<typeof setTimeout> | null = null;
  private usesTimer: ReturnType<typeof setTimeout> | null = null;
  private usesAbort: AbortController | null = null;
  private pending: Diagnostic[] | null = null;
  private completing = false;

  constructor(view: EditorView, path: string) {
    this.view = view;
    this.path = path;
    pathOf.set(view, path);
    host.manager.attach(path, this);
  }

  text(): Text {
    return this.view.state.doc;
  }

  setDiagnostics(d: Diagnostic[]): void {
    // Never from inside an update: reports arrive from the socket, but an attach can answer at once.
    this.pending = d;
    queueMicrotask(() => {
      const next = this.pending;
      this.pending = null;
      if (next && pathOf.get(this.view) === this.path) this.view.dispatch({ effects: setProblems.of(next) });
    });
  }

  /** The file's server came or went: its completions take over, or hand back. */
  serverChanged(): void {
    queueMicrotask(() => {
      if (pathOf.get(this.view) !== this.path) return;
      const on = Boolean(serverOf(this.view)?.client.capabilities.completionProvider);
      if (on === this.completing) return;
      this.completing = on;
      this.view.dispatch({ effects: completionSlot.reconfigure(on ? serverCompletion : []) });
    });
  }

  update(u: ViewUpdate): void {
    if (u.docChanged) host.manager.edited(this.path, this, u.startState.doc, u.changes, u.state.doc);
    const showing = u.state.field(signatureField) !== null;
    if (u.docChanged && u.transactions.some((tr) => tr.isUserEvent("input.type"))) {
      const s = serverOf(u.view);
      const sig = s?.client.capabilities.signatureHelpProvider;
      const head = u.state.selection.main.head;
      const typed = u.state.sliceDoc(Math.max(0, head - 1), head);
      if (sig && (showing || (sig.triggerCharacters ?? []).includes(typed) || (sig.retriggerCharacters ?? []).includes(typed))) this.askSignature(50);
    } else if (showing && (u.selectionSet || u.docChanged)) this.askSignature(120);
    if (u.selectionSet || u.docChanged) this.askUses();
    if (u.focusChanged && !u.view.hasFocus && showing) queueMicrotask(() => this.view.dispatch({ effects: setSignature.of(null) }));
  }

  private askSignature(ms: number): void {
    if (this.signatureTimer) clearTimeout(this.signatureTimer);
    this.signatureTimer = setTimeout(() => {
      this.signatureTimer = null;
      const s = serverOf(this.view);
      if (!s) return;
      const pos = this.view.state.selection.main.head;
      s.client.request<SignatureHelp | null>("textDocument/signatureHelp", at(s.uri, this.view.state.doc, pos)).then(
        (help) => {
          if (pathOf.get(this.view) !== this.path) return;
          const shown = this.view.state.field(signatureField) !== null;
          if (help?.signatures.length) this.view.dispatch({ effects: setSignature.of({ pos: this.view.state.selection.main.head, help }) });
          else if (shown) this.view.dispatch({ effects: setSignature.of(null) });
        },
        () => undefined,
      );
    }, ms);
  }

  private askUses(): void {
    if (this.usesTimer) clearTimeout(this.usesTimer);
    this.usesAbort?.abort();
    this.usesTimer = setTimeout(() => {
      this.usesTimer = null;
      const s = serverOf(this.view);
      const sel = this.view.state.selection.main;
      if (!s?.client.capabilities.documentHighlightProvider || !sel.empty || !this.view.hasFocus) return;
      const doc = this.view.state.doc;
      // Only on a name: not in white space or punctuation, where there is nothing to find.
      if (!/[\w$]/.test(doc.sliceString(Math.max(0, sel.head - 1), sel.head + 1))) {
        if (this.view.state.field(usesField).size) this.view.dispatch({ effects: setUses.of([]) });
        return;
      }
      const abort = (this.usesAbort = new AbortController());
      s.client.request<DocumentHighlight[] | null>("textDocument/documentHighlight", at(s.uri, doc, sel.head), abort.signal).then(
        (found) => {
          if (abort.signal.aborted || this.view.state.doc !== doc) return;
          this.view.dispatch({ effects: setUses.of((found ?? []).map((h) => rangeToOffsets(doc, h.range))) });
        },
        () => undefined,
      );
    }, 300);
  }

  destroy(): void {
    if (this.signatureTimer) clearTimeout(this.signatureTimer);
    if (this.usesTimer) clearTimeout(this.usesTimer);
    this.usesAbort?.abort();
    pathOf.delete(this.view);
    host.manager.detach(this.path, this);
  }
}

// --- commands ------------------------------------------------------------------------

type Jump = "definition" | "declaration" | "typeDefinition" | "implementation";
const JUMP_NAMES: Record<Jump, string> = { definition: "definition", declaration: "declaration", typeDefinition: "type definition", implementation: "implementation" };

function places(found: Location | Location[] | LocationLink[] | null): Place[] {
  const list = found ? (Array.isArray(found) ? found : [found]) : [];
  return list.map((l) => ("targetUri" in l ? { uri: l.targetUri, range: l.targetSelectionRange ?? l.targetRange } : { uri: l.uri, range: l.range }));
}

function wordAround(view: EditorView, pos: number): string {
  const w = view.state.wordAt(pos);
  return w ? view.state.sliceDoc(w.from, w.to) : "";
}

/** F12, Ctrl+click: where the symbol is defined. On the definition itself, its uses instead. */
export function jump(view: EditorView, kind: Jump = "definition", pos = view.state.selection.main.head): boolean {
  const s = serverOf(view);
  if (!s) return false;
  if (!s.client.capabilities[`${kind}Provider`]) {
    host.hint(`${s.client.session.name} can't find a ${JUMP_NAMES[kind]}.`);
    return true;
  }
  const doc = view.state.doc;
  s.client.request<Location | Location[] | LocationLink[] | null>(`textDocument/${kind}`, at(s.uri, doc, pos)).then((found) => {
    const list = places(found);
    if (!list.length) return host.hint(`No ${JUMP_NAMES[kind]} found.`);
    if (list.length > 1) return host.pickPlace(`${list.length} ${JUMP_NAMES[kind]}s of ${wordAround(view, pos)}`, list, view);
    const here = list[0].uri === s.uri ? rangeToOffsets(doc, list[0].range) : null;
    if (kind === "definition" && here && here.from <= pos && pos <= here.to && s.client.capabilities.referencesProvider) return void references(view, pos);
    host.goTo(list[0], view);
  }, quiet);
  return true;
}

/** Shift+F12: every use of the symbol under the cursor, across the folder. */
export function references(view: EditorView, pos = view.state.selection.main.head): boolean {
  const s = serverOf(view);
  if (!s) return false;
  if (!s.client.capabilities.referencesProvider) {
    host.hint(`${s.client.session.name} can't find references.`);
    return true;
  }
  const name = wordAround(view, pos);
  s.client.request<Location[] | null>("textDocument/references", { ...at(s.uri, view.state.doc, pos), context: { includeDeclaration: true } }).then((found) => {
    const list = places(found);
    if (!list.length) return host.hint(`No references to ${name || "that"} found.`);
    host.pickPlace(`${list.length} reference${list.length === 1 ? "" : "s"} to ${name}`, list, view);
  }, quiet);
  return true;
}

const setRename = StateEffect.define<{ pos: number; word: string } | null>();
const renameField = StateField.define<Tooltip | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) {
      if (!e.is(setRename)) continue;
      if (!e.value) return null;
      const { pos, word } = e.value;
      return {
        pos,
        above: false,
        create(view) {
          const input = el("input", "cm-lsp-rename-input");
          input.type = "text";
          input.value = word;
          input.spellcheck = false;
          input.setAttribute("aria-label", `New name for ${word}`);
          const close = () => {
            view.dispatch({ effects: setRename.of(null) });
            view.focus();
          };
          input.addEventListener("keydown", (ev) => {
            ev.stopPropagation();
            if (ev.key === "Escape") close();
            else if (ev.key === "Enter") {
              ev.preventDefault();
              const name = input.value.trim();
              close();
              if (name && name !== word) void doRename(view, pos, name);
            }
          });
          input.addEventListener("blur", () => view.state.field(renameField, false) && view.dispatch({ effects: setRename.of(null) }));
          const dom = el("div", "cm-lsp-tip cm-lsp-rename");
          dom.append(input);
          return {
            dom,
            mount: () => {
              input.focus();
              input.select();
            },
          };
        },
      };
    }
    return value && tr.docChanged ? null : value;
  },
  provide: (f) => showTooltip.from(f),
});

async function doRename(view: EditorView, pos: number, newName: string): Promise<void> {
  const s = serverOf(view);
  if (!s) return;
  try {
    const edit = await s.client.request<WorkspaceEdit | null>("textDocument/rename", { ...at(s.uri, view.state.doc, pos), newName });
    if (!edit) return host.hint("Nothing to rename there.");
    if (!(await host.applyEdit(edit))) host.toast("The rename couldn't be applied to every file.", "warn");
  } catch (err) {
    if (!(err instanceof Cancelled)) host.toast(`Couldn't rename: ${(err as Error).message}`, "error");
  }
}

/** F2: rename the symbol under the cursor everywhere it is used. */
export function rename(view: EditorView): boolean {
  const s = serverOf(view);
  if (!s) return false;
  if (!s.client.capabilities.renameProvider) {
    host.hint(`${s.client.session.name} can't rename.`);
    return true;
  }
  const pos = view.state.selection.main.head;
  const w = view.state.wordAt(pos);
  if (!w) {
    host.hint("Put the cursor on a name to rename it.");
    return true;
  }
  view.dispatch({ effects: setRename.of({ pos: w.from, word: view.state.sliceDoc(w.from, w.to) }) });
  return true;
}

/** Shift+Alt+F: format the selection if there is one and the server can, else the whole file. */
export function format(view: EditorView): boolean {
  const s = serverOf(view);
  if (!s) return false;
  const caps = s.client.capabilities;
  const sel = view.state.selection.main;
  const ranged = !sel.empty && Boolean(caps.documentRangeFormattingProvider);
  if (!ranged && !caps.documentFormattingProvider) {
    host.hint(`${s.client.session.name} doesn't format code.`);
    return true;
  }
  const doc = view.state.doc;
  const spaces = !view.state.facet(indentUnit).startsWith("\t");
  const options = { tabSize: spaces ? getIndentUnit(view.state) : view.state.tabSize, insertSpaces: spaces, trimTrailingWhitespace: true, insertFinalNewline: true };
  const req = ranged
    ? s.client.request<TextEdit[] | null>("textDocument/rangeFormatting", { ...docId(s.uri), range: offsetsToRange(doc, sel.from, sel.to), options })
    : s.client.request<TextEdit[] | null>("textDocument/formatting", { ...docId(s.uri), options });
  req.then((edits) => {
    if (view.state.doc !== doc) return host.hint("The file changed while it was being formatted: try again.");
    if (!edits?.length) return host.hint("Already formatted.");
    view.dispatch({ changes: edits.map((e) => ({ ...rangeToOffsets(doc, e.range), insert: e.newText })), userEvent: "input.format" });
    host.hint(ranged ? "Formatted the selection." : "Formatted.");
  }, quiet);
  return true;
}

async function runAction(s: { client: LspClient }, action: CodeAction | Command): Promise<void> {
  try {
    if (typeof action.command === "string") {
      await s.client.request("workspace/executeCommand", { command: action.command, arguments: (action as Command).arguments });
      return;
    }
    let a = action as CodeAction;
    const caps = s.client.capabilities.codeActionProvider;
    if (!a.edit && !a.command && typeof caps === "object" && caps.resolveProvider) a = (await s.client.request<CodeAction>("codeAction/resolve", a)) ?? a;
    if (a.edit && !(await host.applyEdit(a.edit))) host.toast("That fix couldn't be applied to every file.", "warn");
    if (a.command) await s.client.request("workspace/executeCommand", { command: a.command.command, arguments: a.command.arguments });
  } catch (err) {
    if (!(err instanceof Cancelled)) host.toast(`Couldn't apply that: ${(err as Error).message}`, "error");
  }
}

/** Ctrl+.: quick fixes and refactorings for the selection, or the problems on the cursor's line. */
export function codeActions(view: EditorView): boolean {
  const s = serverOf(view);
  if (!s) return false;
  if (!s.client.capabilities.codeActionProvider) {
    host.hint(`${s.client.session.name} has no quick fixes.`);
    return true;
  }
  const doc = view.state.doc;
  const sel = view.state.selection.main;
  const line = doc.lineAt(sel.head);
  const from = sel.empty ? sel.head : sel.from;
  const to = sel.empty ? sel.head : sel.to;
  // Problems under the selection; with just a cursor, any on its line.
  const near = problemsOf(view).filter((p) => (sel.empty ? p.from <= line.to && p.to >= line.from : p.from <= to && p.to >= from));
  const span = sel.empty && near.length ? { from: near[0].from, to: near[0].to } : { from, to };
  s.client
    .request<(CodeAction | Command)[] | null>("textDocument/codeAction", { ...docId(s.uri), range: offsetsToRange(doc, span.from, span.to), context: { diagnostics: near.map((p) => p.d), triggerKind: 1 } })
    .then((found) => {
      const usable = (found ?? []).filter((a) => !(a as CodeAction).disabled);
      if (!usable.length) return host.hint("No quick fixes here.");
      const preferred = usable.filter((a) => (a as CodeAction).isPreferred);
      const ordered = [...preferred, ...usable.filter((a) => !preferred.includes(a))];
      const c = view.coordsAtPos(sel.head) ?? view.dom.getBoundingClientRect();
      host.menu(c.left, c.bottom + 4, ordered.map((a) => ({ label: a.title, run: () => void runAction(s, a).then(() => view.focus()) })), "Quick fixes");
    }, quiet);
  return true;
}

/** Alt+O: a C or C++ file's header or source. clangd knows from the build; otherwise by file name. */
export function switchHeaderSource(view: EditorView): boolean {
  const path = pathOf.get(view);
  if (!path) return false;
  const byName = () => {
    const other = headerOrSource(path, host.files());
    if (other) host.openPath(other);
    else host.hint("No matching header or source file found.");
  };
  const s = serverOf(view);
  if (!s || s.client.session.kind !== "cpp") {
    byName();
    return true;
  }
  s.client.request<string | null>("textDocument/switchSourceHeader", { uri: s.uri }).then(
    (uri) => (uri ? host.goTo({ uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } }, view) : byName()),
    byName,
  );
  return true;
}

/** Alt+F8 / Shift+Alt+F8: the next or previous problem in this file. */
export function nextProblem(view: EditorView, dir: 1 | -1): boolean {
  const list = [...problemsOf(view)].sort((a, b) => a.from - b.from);
  if (!list.length) {
    if (!pathOf.get(view)) return false;
    host.hint("No problems in this file.");
    return true;
  }
  const head = view.state.selection.main.head;
  const next = dir > 0 ? (list.find((p) => p.from > head) ?? list[0]) : ([...list].reverse().find((p) => p.to < head) ?? list[list.length - 1]);
  view.dispatch({ selection: EditorSelection.cursor(next.from), effects: EditorView.scrollIntoView(next.from, { y: "center" }) });
  host.hint(problemText(next.d));
  return true;
}

/** The documentation for a problem list's tooltip or a status line: the first line of a server's Markdown. */
export function firstLine(m: MarkupContent | string | undefined): string {
  return blocksText(markupBlocks(m)).split("\n")[0] ?? "";
}

// --- the extension -------------------------------------------------------------------

const URL_AT = /https?:\/\/[^\s<>"')\]]+/g;

const clickToJump = EditorView.domEventHandlers({
  mousedown(e, view) {
    if (e.button !== 0 || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || !serverOf(view)) return false;
    const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
    if (pos === null) return false;
    // A web address under the pointer keeps its own Ctrl+click (web/editor/urlclick.ts).
    const line = view.state.doc.lineAt(pos);
    for (const m of line.text.matchAll(URL_AT)) if (line.from + m.index <= pos && pos <= line.from + m.index + m[0].length) return false;
    if (!view.state.wordAt(pos)) return false;
    e.preventDefault();
    view.dispatch({ selection: EditorSelection.cursor(pos) });
    jump(view, "definition", pos);
    return true;
  },
});

const theme = EditorView.baseTheme({
  ".cm-lsp-problem": { textDecoration: "underline wavy", textDecorationThickness: "1px", textUnderlineOffset: "3px", textDecorationSkipInk: "none" },
  ".cm-lsp-error": { textDecorationColor: "var(--bad)" },
  ".cm-lsp-warning": { textDecorationColor: "var(--warn)" },
  ".cm-lsp-info, .cm-lsp-hint": { textDecorationColor: "var(--accent)", textDecorationStyle: "dotted" },
  ".cm-lsp-unused": { opacity: "0.6" },
  ".cm-lsp-deprecated": { textDecorationLine: "line-through" },
  ".cm-lsp-use": { backgroundColor: "var(--accent-soft)", borderRadius: "2px" },
  ".cm-lsp-gutter": { width: "12px" },
  ".cm-lsp-dot": { display: "inline-block", width: "7px", height: "7px", borderRadius: "50%", marginLeft: "3px", verticalAlign: "middle" },
  ".cm-lsp-dot-error": { backgroundColor: "var(--bad)" },
  ".cm-lsp-dot-warning": { backgroundColor: "var(--warn)" },
  ".cm-lsp-dot-info, .cm-lsp-dot-hint": { backgroundColor: "var(--accent)" },
  // !important: CodeMirror's own light and dark tooltip colours are more specific than a base theme's.
  ".cm-lsp-tip": { maxWidth: "min(560px, 80vw)", maxHeight: "40vh", overflow: "auto", padding: "8px 10px", fontFamily: "var(--ui-font)", fontSize: "13px", lineHeight: "1.45", border: "1px solid var(--line) !important", backgroundColor: "var(--bg) !important", color: "var(--ink)", borderRadius: "var(--r-md)", boxShadow: "var(--shadow)" },
  // Inside a hover tooltip the box is CodeMirror's (styled in web/editor/cm.ts): no second frame.
  ".cm-tooltip-hover .cm-lsp-tip": { border: "none !important", backgroundColor: "transparent !important", boxShadow: "none", borderRadius: "0" },
  ".cm-lsp-tip-problem": { paddingLeft: "8px", marginBottom: "6px", borderLeft: "3px solid var(--bad)", whiteSpace: "pre-wrap" },
  ".cm-lsp-tip-warning": { borderLeftColor: "var(--warn)" },
  ".cm-lsp-tip-info, .cm-lsp-tip-hint": { borderLeftColor: "var(--accent)" },
  ".cm-lsp-doc p": { margin: "0 0 6px", whiteSpace: "pre-wrap" },
  ".cm-lsp-doc p:last-child, .cm-lsp-doc pre:last-child": { marginBottom: "0" },
  ".cm-lsp-doc hr": { border: "none", borderTop: "1px solid var(--divider, var(--line))", margin: "6px 0" },
  ".cm-lsp-doc code": { fontFamily: "var(--mono)", fontSize: "0.92em", background: "var(--code-bg)", borderRadius: "3px", padding: "0 3px" },
  ".cm-lsp-code": { fontFamily: "var(--mono)", fontSize: "12.5px", margin: "0 0 6px", whiteSpace: "pre-wrap", wordBreak: "break-word" },
  ".cm-lsp-param": { color: "var(--accent)" },
  ".cm-lsp-more": { color: "var(--faint)", fontSize: "11.5px" },
  ".cm-lsp-rename": { padding: "4px" },
  ".cm-lsp-rename-input": { font: "inherit", fontFamily: "var(--mono)", color: "var(--ink)", background: "var(--bg)", border: "1px solid var(--accent)", borderRadius: "var(--r-sm)", padding: "3px 6px", minWidth: "16ch", outline: "none" },
  ".cm-tooltip.cm-completionInfo": { maxWidth: "min(420px, 60vw)", padding: "8px 10px", fontFamily: "var(--ui-font)", fontSize: "13px", border: "1px solid var(--line)", background: "var(--bg)", color: "var(--ink)", borderRadius: "var(--r-md)", boxShadow: "var(--shadow)" },
});

export function setEditorHost(h: EditorHost): void {
  host = h;
}

/** Everything above, for the editor showing `path` (a file some language server covers). */
export function lspExtension(path: string): Extension {
  return [
    ViewPlugin.define((view) => new Connection(view, path)),
    problemsField,
    problemGutter,
    hover,
    signatureField,
    usesField,
    renameField,
    completionSlot.of([]),
    Prec.high(clickToJump),
    Prec.high(
      keymap.of([
        {
          key: "Escape",
          run: (view) => {
            if (!view.state.field(signatureField)) return false;
            view.dispatch({ effects: setSignature.of(null) });
            return true;
          },
        },
      ]),
    ),
    theme,
  ];
}
