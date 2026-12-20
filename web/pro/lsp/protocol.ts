// The parts of the Language Server Protocol (3.17) that IDE mode's Comprehensive
// level uses, as plain types. Written by hand: the official package is far
// larger than what is needed here, and types cost nothing at run time.

export interface Position {
  /** 0-based. */
  line: number;
  /** 0-based, in UTF-16 code units (what JavaScript strings count in). */
  character: number;
}

export interface Range {
  start: Position;
  end: Position;
}

export interface Location {
  uri: string;
  range: Range;
}

export interface LocationLink {
  targetUri: string;
  targetRange: Range;
  targetSelectionRange: Range;
}

export interface TextEdit {
  range: Range;
  newText: string;
}

export interface InsertReplaceEdit {
  newText: string;
  insert: Range;
  replace: Range;
}

export interface TextDocumentEdit {
  textDocument: { uri: string; version?: number | null };
  edits: TextEdit[];
}

/** Creating, renaming and deleting files: asked for by some refactorings, not applied here. */
export interface ResourceOperation {
  kind: "create" | "rename" | "delete";
}

export interface WorkspaceEdit {
  changes?: Record<string, TextEdit[]>;
  documentChanges?: (TextDocumentEdit | ResourceOperation)[];
}

export interface MarkupContent {
  kind: "markdown" | "plaintext";
  value: string;
}

/** Older servers: a string, or a code block with its language. */
export type MarkedString = string | { language: string; value: string };
export type Markup = MarkupContent | MarkedString | MarkedString[];

/** 1 error, 2 warning, 3 information, 4 hint. */
export type Severity = 1 | 2 | 3 | 4;

export interface Diagnostic {
  range: Range;
  severity?: Severity;
  code?: string | number;
  source?: string;
  message: string;
  /** 1 unnecessary (unused), 2 deprecated. */
  tags?: number[];
  relatedInformation?: { location: Location; message: string }[];
  data?: unknown;
}

export interface CompletionItem {
  label: string;
  labelDetails?: { detail?: string; description?: string };
  kind?: number;
  detail?: string;
  documentation?: string | MarkupContent;
  deprecated?: boolean;
  tags?: number[];
  sortText?: string;
  filterText?: string;
  insertText?: string;
  /** 1 plain text, 2 snippet. */
  insertTextFormat?: 1 | 2;
  textEdit?: TextEdit | InsertReplaceEdit;
  additionalTextEdits?: TextEdit[];
  command?: Command;
  data?: unknown;
}

export interface CompletionList {
  isIncomplete: boolean;
  items: CompletionItem[];
}

export interface Hover {
  contents: Markup;
  range?: Range;
}

export interface SignatureHelp {
  signatures: {
    label: string;
    documentation?: string | MarkupContent;
    parameters?: { label: string | [number, number]; documentation?: string | MarkupContent }[];
    activeParameter?: number;
  }[];
  activeSignature?: number;
  activeParameter?: number;
}

export interface Command {
  title: string;
  command: string;
  arguments?: unknown[];
}

export interface CodeAction {
  title: string;
  kind?: string;
  diagnostics?: Diagnostic[];
  isPreferred?: boolean;
  disabled?: { reason: string };
  edit?: WorkspaceEdit;
  command?: Command;
  data?: unknown;
}

export interface DocumentHighlight {
  range: Range;
  kind?: number;
}

export interface SymbolInformation {
  name: string;
  kind: number;
  containerName?: string;
  location: Location | { uri: string };
}

export interface ServerCapabilities {
  /** 0 none, 1 the whole text each time, 2 just what changed. */
  textDocumentSync?: number | { openClose?: boolean; change?: number; save?: boolean | { includeText?: boolean } };
  completionProvider?: { triggerCharacters?: string[]; resolveProvider?: boolean };
  hoverProvider?: boolean | object;
  signatureHelpProvider?: { triggerCharacters?: string[]; retriggerCharacters?: string[] };
  definitionProvider?: boolean | object;
  declarationProvider?: boolean | object;
  typeDefinitionProvider?: boolean | object;
  implementationProvider?: boolean | object;
  referencesProvider?: boolean | object;
  documentHighlightProvider?: boolean | object;
  documentFormattingProvider?: boolean | object;
  documentRangeFormattingProvider?: boolean | object;
  renameProvider?: boolean | object;
  codeActionProvider?: boolean | { resolveProvider?: boolean };
  workspaceSymbolProvider?: boolean | object;
  executeCommandProvider?: { commands?: string[] };
}

export interface InitializeResult {
  capabilities: ServerCapabilities;
  serverInfo?: { name: string; version?: string };
}

export interface PublishDiagnosticsParams {
  uri: string;
  version?: number | null;
  diagnostics: Diagnostic[];
}

export interface ProgressParams {
  token: string | number;
  value: { kind: "begin" | "report" | "end"; title?: string; message?: string; percentage?: number };
}

/** One change to a document; without a range it replaces the whole text. */
export interface ContentChange {
  range?: Range;
  text: string;
}

/** What Notes' server sends when a language server ends (server/lsp.ts). */
export interface ExitParams {
  code: number | null;
  message: string;
  log: string[];
}
