// Which language server a file belongs to, and keeping each one's copy of the
// open documents in step with the editors. One server per language per folder
// (the notes folder, or an outside folder), started the first time a file of
// that language is shown and stopped when Comprehensive mode is left.
//
// Several panes can show one file; exactly one of them (the "owner") reports
// its edits, so the server hears each change once. A file whose last editor
// closed stays open with the server for a few minutes (switching tabs rebuilds
// the editor, and reopening makes clangd parse the file again), unless the file
// changes on disk meanwhile.

import type { ChangeSet, Text } from "@codemirror/state";
import type { LspInfoDto, LspKind, LspRootDto, LspSessionDto } from "../../../shared/types.ts";
import { LspClient } from "./client.ts";
import { contentChanges, languageOf, pathToUri, rootOfPath, uriToPath } from "./convert.ts";
import type { Diagnostic, ExitParams, PublishDiagnosticsParams, WorkspaceEdit } from "./protocol.ts";

/** An editor showing a file. */
export interface DocView {
  /** The editor's text now. */
  text(): Text;
  /** Show these problems (they are for the text as it is now). */
  setDiagnostics(d: Diagnostic[]): void;
  /** The file's server has just become usable, or has gone. */
  serverChanged(): void;
}

export interface ManagerHost {
  info(): Promise<LspInfoDto>;
  /** Start a session; rejects with an error carrying `status` (404: no server installed for that language). */
  start(kind: LspKind, path: string): Promise<LspSessionDto>;
  stopSession(id: string): void;
  applyEdit(edit: WorkspaceEdit): Promise<boolean>;
  /** Something the status line or the Problems list shows has changed. */
  changed(what: "status" | "problems"): void;
  toast(message: string, kind: "info" | "warn" | "error", actions?: { label: string; run: () => void }[]): void;
  appVersion: string;
}

export interface ServerStatus {
  kind: LspKind;
  /** "clangd", "pyright"; null before one is found (or when none is installed). */
  name: string | null;
  state: "starting" | "ready" | "missing" | "stopped";
  /** What it is busy with ("Indexing 40%"), how to install one, or why it stopped. */
  detail: string;
}

interface Entry {
  key: string;
  kind: LspKind;
  prefix: string;
  client: LspClient | null;
  starting: Promise<LspClient | null> | null;
  status: ServerStatus;
  /** When it ended without being asked to, lately: one that keeps dying isn't restarted for ever. */
  crashes: number[];
  retry: ReturnType<typeof setTimeout> | null;
}

interface Doc {
  path: string;
  languageId: string;
  entry: Entry;
  views: Set<DocView>;
  owner: DocView | null;
  /** Set once the server has been sent the document; null before, and after its server ended. */
  client: LspClient | null;
  uri: string;
  version: number;
  /** The text the server has. */
  synced: Text | null;
  linger: ReturnType<typeof setTimeout> | null;
}

const LINGER_MS = 180_000;
const MAX_LINGERING = 16;
/** Restarts allowed within CRASH_WINDOW_MS before giving up (the owner can still restart it by hand). */
const MAX_CRASHES = 3;
const CRASH_WINDOW_MS = 180_000;
const RETRY_MS = [500, 2000, 6000];

export class LspManager {
  roots: LspRootDto[] = [];
  /** Problems by file (the app's path), as the servers last reported them. */
  readonly diagnostics = new Map<string, Diagnostic[]>();
  private info: LspInfoDto | null = null;
  private loading: Promise<void> | null = null;
  private readonly entries = new Map<string, Entry>();
  private readonly docs = new Map<string, Doc>();
  private readonly host: ManagerHost;
  private stopped = false;
  private readonly toldMissing = new Set<LspKind>();
  private readonly toldBuild = new Set<string>();

  constructor(host: ManagerHost) {
    this.host = host;
  }

  /** The folders and installed servers, asked for once (again after `refresh`). */
  private load(): Promise<void> {
    this.loading ??= this.host.info().then(
      (info) => {
        this.info = info;
        this.roots = info.roots;
      },
      () => {
        this.loading = null; // offline, or refused: try again with the next file
      },
    );
    return this.loading;
  }

  /** Outside folders were added or removed: ask again which folders there are. */
  refresh(): void {
    this.loading = null;
    void this.load();
  }

  private entryFor(path: string): Entry | null {
    const lang = languageOf(path);
    const root = lang && rootOfPath(this.roots, path);
    if (!lang || !root) return null;
    const key = `${lang.kind}|${root.prefix}`;
    let e = this.entries.get(key);
    if (!e) {
      e = { key, kind: lang.kind, prefix: root.prefix, client: null, starting: null, status: { kind: lang.kind, name: null, state: "starting", detail: "" }, crashes: [], retry: null };
      this.entries.set(key, e);
    }
    return e;
  }

  private setStatus(e: Entry, patch: Partial<ServerStatus>): void {
    e.status = { ...e.status, ...patch };
    this.host.changed("status");
  }

  private ensure(e: Entry, path: string): Promise<LspClient | null> {
    if (this.stopped || e.status.state === "missing" || e.status.state === "stopped") return Promise.resolve(null);
    if (e.client && !e.client.closed) return e.client.ready.then(() => e.client, () => null);
    e.starting ??= this.start(e, path);
    return e.starting;
  }

  private async start(e: Entry, path: string): Promise<LspClient | null> {
    this.setStatus(e, { state: "starting", detail: "Starting…" });
    let client: LspClient | null = null;
    try {
      const session = await this.host.start(e.kind, path);
      if (this.stopped) {
        this.host.stopSession(session.id);
        return null;
      }
      client = new LspClient(
        session,
        {
          diagnostics: (p) => this.published(p),
          progress: (text) => e.client === client && this.setStatus(e, { detail: text ?? "" }),
          exit: (info, asked) => this.ended(e, client!, info, asked),
          applyEdit: (edit) => this.host.applyEdit(edit),
          configuration: (section) => settingsFor(session, section),
          message: (type, text) => type <= 2 && this.host.toast(`${session.name}: ${text}`, type === 1 ? "error" : "warn"),
        },
        this.host.appVersion,
      );
      e.client = client;
      e.status = { ...e.status, name: session.name };
      await client.ready;
      if (e.client !== client) return null;
      // Servers that don't ask for settings are told (python-lsp-server reads its environment from here).
      client.notify("workspace/didChangeConfiguration", { settings: { python: settingsFor(session, "python"), pylsp: session.python ? { plugins: { jedi: { environment: session.python.replace(/[\\/](bin|Scripts)[\\/]python(\.exe)?$/, "") } } } : {} } });
      this.setStatus(e, { state: "ready", detail: "" });
      if (session.buildKnown === false && !this.toldBuild.has(e.key)) {
        this.toldBuild.add(e.key);
        this.host.toast(NO_BUILD_INFO, "info");
      }
      return client;
    } catch (err) {
      // The server ended while starting: `ended` has already seen to it (a restart, or giving up).
      if (client && e.client !== client) return null;
      e.client = null;
      const missing = (err as { status?: number }).status === 404;
      this.setStatus(e, { state: missing ? "missing" : "stopped", detail: (err as Error).message });
      if (missing && !this.toldMissing.has(e.kind)) {
        this.toldMissing.add(e.kind);
        this.host.toast((err as Error).message, "info");
      }
      return null;
    } finally {
      e.starting = null;
    }
  }

  /** A server's connection ended: forget what it knew, and start it again unless it was asked to stop or keeps dying. */
  private ended(e: Entry, client: LspClient, info: ExitParams | null, asked: boolean): void {
    if (e.client !== client) return;
    e.client = null;
    for (const d of [...this.docs.values()]) {
      if (d.entry !== e) continue;
      d.client = null;
      d.synced = null;
      if (!d.views.size) this.forget(d);
      else
        for (const v of d.views) {
          v.setDiagnostics([]);
          v.serverChanged();
        }
    }
    for (const p of [...this.diagnostics.keys()]) if (this.entryFor(p) === e) this.diagnostics.delete(p);
    this.host.changed("problems");
    if (asked || this.stopped) return;
    const name = e.status.name ?? "The language server";
    const now = Date.now();
    e.crashes = e.crashes.filter((t) => now - t < CRASH_WINDOW_MS);
    e.crashes.push(now);
    if (e.crashes.length > MAX_CRASHES) {
      const last = info?.log.at(-1);
      this.setStatus(e, { state: "stopped", detail: `${info?.message ?? `${name} stopped`}${last ? `: ${last}` : ""}` });
      this.host.toast(`${name} keeps stopping, so it has been left off. ${last ?? ""}`.trim(), "warn", [{ label: "Restart", run: () => this.restart(e.key) }]);
      return;
    }
    this.setStatus(e, { state: "starting", detail: "Restarting…" });
    e.retry = setTimeout(() => {
      e.retry = null;
      this.reopen(e);
    }, RETRY_MS[e.crashes.length - 1] ?? 6000);
  }

  private reopen(e: Entry): void {
    for (const d of this.docs.values()) if (d.entry === e && d.views.size) void this.open(d);
  }

  /** Start a stopped (or stuck) server again: every one, or just `key`'s. */
  restart(key?: string): void {
    for (const e of this.entries.values()) {
      if (key && e.key !== key) continue;
      if (e.retry) clearTimeout(e.retry);
      e.retry = null;
      e.crashes = [];
      const old = e.client;
      e.client = null;
      old?.close();
      for (const d of this.docs.values()) {
        if (d.entry !== e) continue;
        d.client = null;
        d.synced = null;
        for (const v of d.views) v.serverChanged();
      }
      e.status = { ...e.status, state: "starting", detail: "" };
      this.reopen(e);
    }
    this.host.changed("status");
  }

  // --- documents -----------------------------------------------------------------

  /** An editor now shows `path`. */
  attach(path: string, view: DocView): void {
    const lang = languageOf(path);
    if (!lang || this.stopped) return;
    this.pendingViews.add(view);
    void this.load().then(() => {
      if (this.stopped || !this.pendingViews.delete(view)) return; // closed again before the folders were known
      let d = this.docs.get(path);
      if (!d) {
        const entry = this.entryFor(path);
        if (!entry) return;
        d = { path, languageId: lang.languageId, entry, views: new Set(), owner: null, client: null, uri: "", version: 0, synced: null, linger: null };
        this.docs.set(path, d);
      }
      if (d.linger) clearTimeout(d.linger);
      d.linger = null;
      d.views.add(view);
      const known = this.diagnostics.get(path);
      if (known) view.setDiagnostics(known);
      if (!d.owner) {
        d.owner = view;
        this.resync(d); // it stayed open with the server while no editor showed it
      }
      if (d.client) view.serverChanged();
      else void this.open(d);
    });
  }
  /** Editors waiting for the folder list before they are attached. */
  private readonly pendingViews = new Set<DocView>();

  private async open(d: Doc): Promise<void> {
    const client = await this.ensure(d.entry, d.path);
    if (!client || client.closed || d.client || !d.owner || this.docs.get(d.path) !== d) return;
    const root = rootOfPath(this.roots, d.path);
    if (!root) return;
    const text = d.owner.text();
    d.client = client;
    d.uri = pathToUri(root, d.path);
    d.version = 1;
    d.synced = text;
    client.notify("textDocument/didOpen", { textDocument: { uri: d.uri, languageId: d.languageId, version: 1, text: text.toString() } });
    for (const v of d.views) v.serverChanged();
  }

  /** The owner's text, whole, when the server's copy may differ (a new owner, a reattached file). */
  private resync(d: Doc): void {
    if (!d.client || !d.owner) return;
    const text = d.owner.text();
    if (d.synced && text.eq(d.synced)) return;
    d.version++;
    d.synced = text;
    d.client.notify("textDocument/didChange", { textDocument: { uri: d.uri, version: d.version }, contentChanges: [{ text: text.toString() }] });
  }

  /** An editor's text changed. Only the owner's report is passed on (every pane showing the file sees the same edit). */
  edited(path: string, view: DocView, before: Text, changes: ChangeSet, after: Text): void {
    const d = this.docs.get(path);
    if (!d || !d.client || d.owner !== view) return;
    const sync = d.client.capabilities.textDocumentSync;
    const how = typeof sync === "number" ? sync : (sync?.change ?? 0);
    if (how === 0) return;
    d.version++;
    // The server has `before` when nothing was missed; otherwise send it all.
    const incremental = how === 2 && d.synced === before;
    d.synced = after;
    d.client.notify("textDocument/didChange", { textDocument: { uri: d.uri, version: d.version }, contentChanges: incremental ? contentChanges(before, changes) : [{ text: after.toString() }] });
  }

  /** An editor showing `path` closed. */
  detach(path: string, view: DocView): void {
    this.pendingViews.delete(view);
    const d = this.docs.get(path);
    if (!d || !d.views.delete(view)) return;
    if (d.owner === view) {
      d.owner = d.views.values().next().value ?? null;
      if (d.owner) this.resync(d);
    }
    if (d.views.size) return;
    if (!d.client) {
      this.docs.delete(path);
      return;
    }
    d.linger = setTimeout(() => this.forget(d), LINGER_MS);
    const lingering = [...this.docs.values()].filter((x) => x.linger);
    if (lingering.length > MAX_LINGERING) this.forget(lingering[0]);
  }

  /** Close a document with its server (it then reads the file from disk again). */
  private forget(d: Doc): void {
    if (d.linger) clearTimeout(d.linger);
    d.linger = null;
    if (this.docs.get(d.path) !== d) return;
    this.docs.delete(d.path);
    if (d.client && !d.client.closed) d.client.notify("textDocument/didClose", { textDocument: { uri: d.uri } });
  }

  /**
   * Files changed on disk (a save, a sync, an edit made outside an editor). One with an
   * editor: its server is told it was saved. One only kept open with its server: closed
   * there, since the server's copy is now out of date.
   */
  filesChanged(paths: string[]): void {
    for (const p of paths) {
      const d = this.docs.get(p);
      if (!d) continue;
      if (!d.views.size) this.forget(d);
      else if (d.client) {
        const sync = d.client.capabilities.textDocumentSync;
        if (typeof sync === "object" && sync.save) d.client.notify("textDocument/didSave", { textDocument: { uri: d.uri } });
      }
    }
  }

  private published(p: PublishDiagnosticsParams): void {
    const path = uriToPath(this.roots, p.uri);
    if (!path) return; // a header outside the open folders: nowhere to list it
    if (p.diagnostics.length) this.diagnostics.set(path, p.diagnostics);
    else this.diagnostics.delete(path);
    const d = this.docs.get(path);
    // Problems for an older version of the text would be drawn in the wrong places; the next report follows.
    if (d && (p.version === undefined || p.version === null || p.version === d.version)) for (const v of d.views) v.setDiagnostics(p.diagnostics);
    this.host.changed("problems");
  }

  // --- for the editor's features ---------------------------------------------------

  /** The connected server holding `path`, and the address it knows it by; null until the document is open there. */
  server(path: string): { client: LspClient; uri: string } | null {
    const d = this.docs.get(path);
    return d?.client && !d.client.closed && d.synced ? { client: d.client, uri: d.uri } : null;
  }

  /** Any connected server (searching every symbol doesn't start from a file); `near`'s own first. */
  anyServer(near: string | null): LspClient | null {
    const own = near ? this.server(near)?.client : null;
    if (own) return own;
    for (const e of this.entries.values()) if (e.client && !e.client.closed && e.status.state === "ready") return e.client;
    return null;
  }

  pathOf(uri: string): string | null {
    return uriToPath(this.roots, uri);
  }

  /** The language server for a file, for the status line; null when no server covers that kind of file. */
  statusOf(path: string): ServerStatus | null {
    if (!languageOf(path)) return null;
    return this.entryFor(path)?.status ?? null;
  }

  sessionOf(path: string): LspSessionDto | null {
    return this.entryFor(path)?.client?.session ?? null;
  }

  /** How to install each language's server, and which were found (asked once). */
  installed(): LspInfoDto["servers"] {
    return this.info?.servers ?? [];
  }

  /** Leave Comprehensive mode: every server stops, nothing is kept. */
  stop(): void {
    this.stopped = true;
    for (const d of this.docs.values()) {
      if (d.linger) clearTimeout(d.linger);
      for (const v of d.views) v.setDiagnostics([]);
    }
    this.docs.clear();
    this.pendingViews.clear();
    for (const e of this.entries.values()) {
      if (e.retry) clearTimeout(e.retry);
      e.client?.close();
      e.client = null;
    }
    this.entries.clear();
    this.diagnostics.clear();
  }
}

/** What to say when a C or C++ folder has nothing telling clangd how it is built. */
export const NO_BUILD_INFO =
  "clangd doesn't know how this project is built (no compile_commands.json), so it is guessing: expect errors that aren't real, above all for embedded code. Make one with CMake (-DCMAKE_EXPORT_COMPILE_COMMANDS=ON), “bear -- make”, or “pio run -t compiledb”, then restart the language server.";

/** Settings a Python server asks for: the project's own interpreter when it has a virtual environment. */
function settingsFor(session: LspSessionDto, section: string | undefined): unknown {
  const analysis = { autoSearchPaths: true, useLibraryCodeForTypes: true, diagnosticMode: "openFilesOnly" };
  switch (section) {
    case "python":
      return { pythonPath: session.python ?? undefined, defaultInterpreterPath: session.python ?? undefined, analysis };
    case "python.analysis":
    case "basedpyright.analysis":
      return analysis;
    case "pyright":
    case "basedpyright":
      return {};
    default:
      return null;
  }
}
