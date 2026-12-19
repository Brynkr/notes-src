// One connection to one language server: JSON-RPC over the WebSocket that
// Notes' server relays to the language server's stdio (server/lsp.ts).
// Requests, notifications, cancelling, and answering what a server asks of
// its client. What the messages mean is the manager's and the editor's job.

import type { LspSessionDto } from "../../../shared/types.ts";
import type { ExitParams, InitializeResult, ProgressParams, PublishDiagnosticsParams, ServerCapabilities, WorkspaceEdit } from "./protocol.ts";

/** A request that was cancelled (a newer one replaced it), not an error to show. */
export class Cancelled extends Error {}

/** The server answered a request with an error. */
export class LspRequestError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export interface ClientEvents {
  diagnostics(p: PublishDiagnosticsParams): void;
  /** What the server is busy with ("Indexing 40%"), or null when it is idle. */
  progress(text: string | null): void;
  /** The connection ended. `info` says why when the server itself ended; `asked` when this client closed it. */
  exit(info: ExitParams | null, asked: boolean): void;
  /** The server wants an edit applied (a quick fix run as a command). */
  applyEdit(edit: WorkspaceEdit): Promise<boolean>;
  /** A settings section the server asks for ("python"); null when there is nothing to say. */
  configuration(section: string | undefined): unknown;
  /** window/showMessage: 1 error, 2 warning, 3 info. */
  message(type: number, text: string): void;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

const INIT_TIMEOUT_MS = 30_000;

/** What this client can do, so servers send what it can show (snippets, Markdown, edits across files). */
const CAPABILITIES = {
  general: { positionEncodings: ["utf-16"] },
  workspace: {
    applyEdit: true,
    workspaceEdit: { documentChanges: true },
    configuration: true,
    workspaceFolders: true,
    didChangeConfiguration: { dynamicRegistration: false },
    symbol: {},
    executeCommand: {},
  },
  textDocument: {
    synchronization: { didSave: true },
    publishDiagnostics: { relatedInformation: true, versionSupport: true, tagSupport: { valueSet: [1, 2] } },
    completion: {
      contextSupport: true,
      completionItem: {
        snippetSupport: true,
        documentationFormat: ["markdown", "plaintext"],
        deprecatedSupport: true,
        labelDetailsSupport: true,
        resolveSupport: { properties: ["documentation", "detail", "additionalTextEdits"] },
      },
    },
    hover: { contentFormat: ["markdown", "plaintext"] },
    signatureHelp: { signatureInformation: { documentationFormat: ["markdown", "plaintext"], parameterInformation: { labelOffsetSupport: true }, activeParameterSupport: true } },
    definition: { linkSupport: true },
    declaration: { linkSupport: true },
    typeDefinition: { linkSupport: true },
    implementation: { linkSupport: true },
    references: {},
    documentHighlight: {},
    formatting: {},
    rangeFormatting: {},
    rename: { prepareSupport: false },
    codeAction: {
      codeActionLiteralSupport: { codeActionKind: { valueSet: ["", "quickfix", "refactor", "refactor.extract", "refactor.inline", "refactor.rewrite", "source", "source.organizeImports", "source.fixAll"] } },
      isPreferredSupport: true,
      resolveSupport: { properties: ["edit"] },
      dataSupport: true,
    },
  },
  window: { workDoneProgress: true },
};

export class LspClient {
  readonly session: LspSessionDto;
  capabilities: ServerCapabilities = {};
  /** Resolves when the server has answered "initialize"; rejects if it never does. */
  readonly ready: Promise<void>;
  closed = false;
  private readonly ws: WebSocket;
  private readonly events: ClientEvents;
  private readonly pending = new Map<number, Pending>();
  private readonly progress = new Map<string | number, { title: string; message: string; percentage: number | undefined }>();
  private nextId = 1;
  private asked = false;
  private exitInfo: ExitParams | null = null;

  constructor(session: LspSessionDto, events: ClientEvents, appVersion: string) {
    this.session = session;
    this.events = events;
    const scheme = location.protocol === "https:" ? "wss:" : "ws:";
    this.ws = new WebSocket(`${scheme}//${location.host}/api/lsp/socket?id=${encodeURIComponent(session.id)}&ticket=${encodeURIComponent(session.ticket)}`);
    this.ws.addEventListener("message", (e) => this.receive(String(e.data)));
    this.ws.addEventListener("close", () => this.ended());
    this.ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${session.name} didn't answer.`)), INIT_TIMEOUT_MS);
      this.ws.addEventListener("error", () => reject(new Error(`Couldn't connect to ${session.name}.`)), { once: true });
      this.ws.addEventListener(
        "open",
        () => {
          const name = session.rootUri.slice(session.rootUri.lastIndexOf("/") + 1);
          this.request<InitializeResult>("initialize", {
            processId: null,
            clientInfo: { name: "Notes", version: appVersion },
            rootUri: session.rootUri,
            workspaceFolders: [{ uri: session.rootUri, name: decodeURIComponent(name) }],
            capabilities: CAPABILITIES,
            initializationOptions: {},
          }).then(
            (r) => {
              clearTimeout(timer);
              this.capabilities = r?.capabilities ?? {};
              this.notify("initialized", {});
              resolve();
            },
            (err: Error) => {
              clearTimeout(timer);
              reject(err);
            },
          );
        },
        { once: true },
      );
    });
    this.ready.catch(() => this.close());
  }

  /** Ask the server something. With a signal, aborting it cancels the request (the promise rejects with Cancelled). */
  request<T>(method: string, params: unknown, signal?: AbortSignal): Promise<T> {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Cancelled("The language server isn't connected."));
    if (signal?.aborted) return Promise.reject(new Cancelled());
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        this.send({ method: "$/cancelRequest", params: { id } });
        reject(new Cancelled());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const done = () => signal?.removeEventListener("abort", onAbort);
      this.pending.set(id, {
        resolve: (v) => {
          done();
          resolve(v as T);
        },
        reject: (e) => {
          done();
          reject(e);
        },
      });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.closed && this.ws.readyState === WebSocket.OPEN) this.send({ method, params });
  }

  /** End the session: a polite shutdown if the server is quick about it, then the socket (Notes' server stops the process). */
  close(): void {
    if (this.closed) return;
    this.asked = true;
    if (this.ws.readyState === WebSocket.OPEN) {
      const bye = () => {
        this.notify("exit", null);
        this.ws.close();
      };
      void Promise.race([this.request("shutdown", null).catch(() => undefined), new Promise((r) => setTimeout(r, 400))]).then(bye);
    } else this.ws.close();
  }

  private send(msg: Record<string, unknown>): void {
    this.ws.send(JSON.stringify({ jsonrpc: "2.0", ...msg }));
  }

  private ended(): void {
    if (this.closed) return;
    this.closed = true;
    const why = this.exitInfo ? [this.exitInfo.message, this.exitInfo.log.at(-1)].filter(Boolean).join(": ") : "The language server has ended.";
    for (const p of this.pending.values()) p.reject(new Cancelled(why));
    this.pending.clear();
    this.progress.clear();
    this.events.exit(this.exitInfo, this.asked);
  }

  private receive(text: string): void {
    let msg: { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string } };
    try {
      msg = JSON.parse(text) as typeof msg;
    } catch {
      return;
    }
    if (msg.method === undefined) {
      const p = this.pending.get(msg.id as number);
      if (!p) return; // cancelled, or not ours
      this.pending.delete(msg.id as number);
      if (msg.error) p.reject(msg.error.code === -32800 ? new Cancelled() : new LspRequestError(msg.error.code, msg.error.message));
      else p.resolve(msg.result);
      return;
    }
    if (msg.id !== undefined) {
      void this.answer(msg.method, msg.params).then(
        (result) => this.send({ id: msg.id, result }),
        (err: Error) => this.send({ id: msg.id, error: { code: err instanceof LspRequestError ? err.code : -32603, message: err.message } }),
      );
      return;
    }
    this.notified(msg.method, msg.params);
  }

  /** What servers ask of a client. Unknown requests get "method not found", as the protocol says. */
  private async answer(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case "workspace/configuration":
        return ((params as { items?: { section?: string }[] }).items ?? []).map((i) => this.events.configuration(i.section) ?? null);
      case "workspace/applyEdit":
        return { applied: await this.events.applyEdit((params as { edit: WorkspaceEdit }).edit) };
      case "workspace/workspaceFolders":
        return [{ uri: this.session.rootUri, name: this.session.rootUri.slice(this.session.rootUri.lastIndexOf("/") + 1) }];
      case "window/showDocument":
        return { success: false };
      case "client/registerCapability":
      case "client/unregisterCapability":
      case "window/workDoneProgress/create":
      case "window/showMessageRequest":
      case "workspace/semanticTokens/refresh":
      case "workspace/inlayHint/refresh":
      case "workspace/codeLens/refresh":
      case "workspace/diagnostic/refresh":
        return null;
      default:
        throw new LspRequestError(-32601, `Notes doesn't handle ${method}.`);
    }
  }

  private notified(method: string, params: unknown): void {
    switch (method) {
      case "textDocument/publishDiagnostics":
        this.events.diagnostics(params as PublishDiagnosticsParams);
        break;
      case "$/progress": {
        const p = params as ProgressParams;
        const v = p.value;
        if (!v || typeof v !== "object") break;
        if (v.kind === "end") this.progress.delete(p.token);
        else {
          const was = this.progress.get(p.token);
          this.progress.set(p.token, { title: v.title ?? was?.title ?? "", message: v.message ?? (v.kind === "begin" ? "" : (was?.message ?? "")), percentage: v.percentage ?? was?.percentage });
        }
        const last = [...this.progress.values()].pop();
        this.events.progress(last ? [last.title, last.message].filter(Boolean).join(": ") + (last.percentage !== undefined ? ` ${Math.round(last.percentage)}%` : "") : null);
        break;
      }
      case "window/showMessage": {
        const p = params as { type?: number; message?: string };
        if (p.message) this.events.message(p.type ?? 3, p.message);
        break;
      }
      case "$/notes/exit":
        this.exitInfo = params as ExitParams;
        break;
      default:
        break; // logs, telemetry, file status: nothing to show
    }
  }
}
