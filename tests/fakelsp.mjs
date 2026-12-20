#!/usr/bin/env node
// A stand-in language server for the tests (nothing online, no clangd or Pyright
// needed): JSON-RPC over stdio with Content-Length headers, like the real ones.
// NOTES_LSP_COMMANDS points Notes at it, e.g. {"python":["node","tests/fakelsp.mjs"]}.
//
// What it knows, so tests can predict it:
// - Diagnostics: every "BUG" is an error ("BUG is not defined", code fake-bug),
//   every "WARN_ME" a warning.
// - Completion: alpha_function (a snippet), alpha_value, beta_import (adds
//   "import beta" at the top); after a "." member_one and member_two.
// - Hover, definition, references, rename, highlights: by the word at the place,
//   over the open documents and the .py/.c/.h files in the folder.
// - Definition of "external_thing": the file named by FAKE_LSP_EXTERNAL (outside the folder).
// - Formatting: trailing spaces go, the file ends with one newline.
// - Code actions for a BUG: "Replace BUG with FIXED" (an edit) and "Fix every BUG"
//   (a command, which asks the client to apply an edit).
// - "fake/text" {uri} answers the text it holds (checks the page's incremental sync);
//   "fake/state" answers what the client told it; "fake/crash" exits with code 3.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const docs = new Map(); // uri -> { text, version, languageId }
let rootUri = null;
let nextId = 1;
const waiting = new Map(); // requests this server sent the client
const state = { initialized: false, configuration: null, didSave: [], didClose: [], settings: null, progressToken: null, clientCapabilities: null };

process.stderr.write("fake-lsp ready\n");
if (process.env.FAKE_LSP_FAIL) {
  process.stderr.write("fake-lsp: told to fail at start\n");
  process.exit(7);
}

function send(msg) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...msg }), "utf8");
  process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]));
}
const notify = (method, params) => send({ method, params });
function request(method, params) {
  const id = `s${nextId++}`;
  send({ id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}

let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const end = buf.indexOf("\r\n\r\n");
    if (end < 0) return;
    const len = Number(/content-length:\s*(\d+)/i.exec(buf.toString("ascii", 0, end))?.[1] ?? -1);
    if (len < 0 || buf.length < end + 4 + len) return;
    const msg = JSON.parse(buf.toString("utf8", end + 4, end + 4 + len));
    buf = buf.subarray(end + 4 + len);
    void handle(msg);
  }
});
process.stdin.on("end", () => process.exit(0));

// --- text helpers ---------------------------------------------------------------

const WORD = /[A-Za-z_][A-Za-z0-9_]*/g;
const lineStarts = (text) => {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
};
function offsetOf(text, pos) {
  const starts = lineStarts(text);
  const line = Math.min(pos.line, starts.length - 1);
  const end = line + 1 < starts.length ? starts[line + 1] - 1 : text.length;
  return Math.min(starts[line] + pos.character, end);
}
function posOf(text, offset) {
  const starts = lineStarts(text);
  let line = 0;
  while (line + 1 < starts.length && starts[line + 1] <= offset) line++;
  return { line, character: offset - starts[line] };
}
const rangeOf = (text, from, to) => ({ start: posOf(text, from), end: posOf(text, to) });
function wordAt(text, offset) {
  for (const m of text.matchAll(WORD)) if (m.index <= offset && offset <= m.index + m[0].length) return { word: m[0], from: m.index, to: m.index + m[0].length };
  return null;
}
function occurrences(text, word) {
  const out = [];
  for (const m of text.matchAll(WORD)) if (m[0] === word) out.push([m.index, m.index + m[0].length]);
  return out;
}

/** Every text the server can see: open documents first, then the folder's source files on disk. */
function allTexts() {
  const all = new Map([...docs].map(([uri, d]) => [uri, d.text]));
  if (rootUri) {
    const root = fileURLToPath(rootUri);
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name.startsWith(".") || e.name === "node_modules") continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (/\.(py|c|h|cpp|hpp)$/.test(e.name)) {
          const uri = pathToFileURL(full).href;
          if (!all.has(uri)) all.set(uri, fs.readFileSync(full, "utf8"));
        }
      }
    };
    try {
      walk(root);
    } catch {
      /* the folder went away */
    }
  }
  return all;
}

function publish(uri) {
  const d = docs.get(uri);
  if (!d) return;
  const diagnostics = [];
  for (const [from, to] of occurrences(d.text, "BUG")) diagnostics.push({ range: rangeOf(d.text, from, to), severity: 1, code: "fake-bug", source: "fake", message: "BUG is not defined" });
  for (const [from, to] of occurrences(d.text, "WARN_ME")) diagnostics.push({ range: rangeOf(d.text, from, to), severity: 2, code: "fake-warn", source: "fake", message: "WARN_ME looks suspicious" });
  notify("textDocument/publishDiagnostics", { uri, version: d.version, diagnostics });
}

function applyChange(text, change) {
  if (!change.range) return change.text;
  const from = offsetOf(text, change.range.start);
  const to = offsetOf(text, change.range.end);
  return text.slice(0, from) + change.text + text.slice(to);
}

const editsFor = (word, newText) => {
  const changes = {};
  for (const [uri, text] of allTexts()) {
    const hits = occurrences(text, word);
    if (hits.length) changes[uri] = hits.map(([from, to]) => ({ range: rangeOf(text, from, to), newText }));
  }
  return changes;
};

// --- requests -------------------------------------------------------------------

const handlers = {
  initialize(p) {
    rootUri = p.rootUri ?? p.workspaceFolders?.[0]?.uri ?? null;
    state.clientCapabilities = p.capabilities ?? null;
    return {
      serverInfo: { name: "fake-lsp", version: "1" },
      capabilities: {
        textDocumentSync: { openClose: true, change: 2, save: { includeText: false } },
        completionProvider: { triggerCharacters: ["."], resolveProvider: true },
        hoverProvider: true,
        signatureHelpProvider: { triggerCharacters: ["(", ","] },
        definitionProvider: true,
        referencesProvider: true,
        renameProvider: true,
        documentFormattingProvider: true,
        documentHighlightProvider: true,
        codeActionProvider: true,
        workspaceSymbolProvider: true,
        executeCommandProvider: { commands: ["fake.fixAll"] },
      },
    };
  },
  shutdown: () => null,
  "fake/text": (p) => docs.get(p.uri)?.text ?? null,
  "fake/state": () => ({ ...state, open: [...docs.keys()] }),
  "textDocument/completion"(p) {
    const d = docs.get(p.textDocument.uri);
    if (!d) return null;
    const at = offsetOf(d.text, p.position);
    const before = d.text.slice(Math.max(0, at - 40), at);
    if (/\.\w*$/.test(before)) {
      return { isIncomplete: false, items: ["member_one", "member_two"].map((label, i) => ({ label, kind: 5, detail: "int", sortText: `0${i}` })) };
    }
    return {
      isIncomplete: false,
      items: [
        { label: "alpha_function", kind: 3, detail: "(a, b) -> int", insertTextFormat: 2, insertText: "alpha_function(${1:a}, ${2:b})$0", sortText: "00" },
        { label: "alpha_value", kind: 6, detail: "int", sortText: "01" },
        { label: "beta_import", kind: 9, detail: "module beta", sortText: "02", additionalTextEdits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "import beta\n" }] },
      ],
    };
  },
  "completionItem/resolve": (item) => ({ ...item, documentation: { kind: "markdown", value: `Docs for **${item.label}**.\n\n\`\`\`python\n${item.label}()\n\`\`\`` } }),
  "textDocument/hover"(p) {
    const d = docs.get(p.textDocument.uri);
    const w = d && wordAt(d.text, offsetOf(d.text, p.position));
    if (!w) return null;
    return { contents: { kind: "markdown", value: `**${w.word}**\n\n\`\`\`python\ndef ${w.word}(a, b)\n\`\`\`\nFake docs for \`${w.word}\`.` }, range: rangeOf(d.text, w.from, w.to) };
  },
  "textDocument/signatureHelp"(p) {
    const d = docs.get(p.textDocument.uri);
    if (!d) return null;
    const at = offsetOf(d.text, p.position);
    const m = /([A-Za-z_]\w*)\(([^()\n]*)$/.exec(d.text.slice(0, at));
    if (!m) return null;
    return {
      signatures: [{ label: `${m[1]}(a: int, b: str) -> None`, documentation: "Fake signature.", parameters: [{ label: "a: int" }, { label: "b: str" }] }],
      activeSignature: 0,
      activeParameter: Math.min(1, m[2].split(",").length - 1),
    };
  },
  "textDocument/definition"(p) {
    const d = docs.get(p.textDocument.uri);
    const w = d && wordAt(d.text, offsetOf(d.text, p.position));
    if (!w) return null;
    if (w.word === "external_thing" && process.env.FAKE_LSP_EXTERNAL) {
      return { uri: pathToFileURL(process.env.FAKE_LSP_EXTERNAL).href, range: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } } };
    }
    const decl = new RegExp(`(?:def|class|int|void|char|float|double|struct)\\s+\\*?(${w.word})\\b`);
    for (const [uri, text] of allTexts()) {
      const m = decl.exec(text);
      if (m) {
        const from = m.index + m[0].length - w.word.length;
        return [{ uri, range: rangeOf(text, from, from + w.word.length) }];
      }
    }
    return [];
  },
  "textDocument/references"(p) {
    const d = docs.get(p.textDocument.uri);
    const w = d && wordAt(d.text, offsetOf(d.text, p.position));
    if (!w) return [];
    const out = [];
    for (const [uri, text] of allTexts()) for (const [from, to] of occurrences(text, w.word)) out.push({ uri, range: rangeOf(text, from, to) });
    return out;
  },
  "textDocument/documentHighlight"(p) {
    const d = docs.get(p.textDocument.uri);
    const w = d && wordAt(d.text, offsetOf(d.text, p.position));
    return w ? occurrences(d.text, w.word).map(([from, to]) => ({ range: rangeOf(d.text, from, to), kind: 1 })) : [];
  },
  "textDocument/rename"(p) {
    const d = docs.get(p.textDocument.uri);
    const w = d && wordAt(d.text, offsetOf(d.text, p.position));
    if (!w) return null;
    if (p.newName === "refuse_me") throw { code: -32602, message: "That name is taken." };
    return { changes: editsFor(w.word, p.newName) };
  },
  "textDocument/formatting"(p) {
    const d = docs.get(p.textDocument.uri);
    if (!d) return [];
    const edits = [];
    const starts = lineStarts(d.text);
    starts.forEach((start, i) => {
      const end = i + 1 < starts.length ? starts[i + 1] - 1 : d.text.length;
      const m = /[ \t]+$/.exec(d.text.slice(start, end));
      if (m) edits.push({ range: rangeOf(d.text, start + m.index, end), newText: "" });
    });
    if (d.text.length && !d.text.endsWith("\n")) edits.push({ range: rangeOf(d.text, d.text.length, d.text.length), newText: "\n" });
    return edits;
  },
  "textDocument/codeAction"(p) {
    const uri = p.textDocument.uri;
    const out = [];
    for (const diag of p.context?.diagnostics ?? []) {
      if (diag.code !== "fake-bug") continue;
      out.push({ title: "Replace BUG with FIXED", kind: "quickfix", diagnostics: [diag], isPreferred: true, edit: { changes: { [uri]: [{ range: diag.range, newText: "FIXED" }] } } });
    }
    if (out.length) out.push({ title: "Fix every BUG in this file", kind: "quickfix", command: { title: "Fix every BUG", command: "fake.fixAll", arguments: [uri] } });
    return out;
  },
  async "workspace/executeCommand"(p) {
    if (p.command !== "fake.fixAll") throw { code: -32601, message: "Unknown command" };
    const uri = p.arguments[0];
    const d = docs.get(uri);
    const edits = d ? occurrences(d.text, "BUG").map(([from, to]) => ({ range: rangeOf(d.text, from, to), newText: "FIXED" })) : [];
    const answer = await request("workspace/applyEdit", { label: "Fix every BUG", edit: { documentChanges: [{ textDocument: { uri, version: d?.version ?? null }, edits }] } });
    return { applied: answer?.applied ?? false };
  },
  "workspace/symbol"(p) {
    const q = String(p.query ?? "").toLowerCase();
    const out = [];
    const re = /(?:^|\n)[ \t]*(def|class|int|void)\s+\*?([A-Za-z_]\w*)/g;
    for (const [uri, text] of allTexts()) {
      for (const m of text.matchAll(re)) {
        if (q && !m[2].toLowerCase().includes(q)) continue;
        const from = m.index + m[0].length - m[2].length;
        out.push({ name: m[2], kind: m[1] === "class" ? 5 : 12, location: { uri, range: rangeOf(text, from, from + m[2].length) }, containerName: path.basename(fileURLToPath(uri)) });
      }
    }
    return out;
  },
  "textDocument/switchSourceHeader"(p) {
    const file = fileURLToPath(p.uri);
    const ext = path.extname(file);
    const other = { ".c": [".h"], ".cpp": [".hpp", ".h"], ".h": [".c", ".cpp"], ".hpp": [".cpp"] }[ext] ?? [];
    for (const e of other) {
      const candidate = file.slice(0, -ext.length) + e;
      if (fs.existsSync(candidate)) return pathToFileURL(candidate).href;
    }
    return null;
  },
};

const notifications = {
  async initialized() {
    state.initialized = true;
    // What real servers do at this point: ask for settings, and report indexing.
    state.configuration = await request("workspace/configuration", { items: [{ section: "python" }, { section: "fake.unknown" }] });
    const token = "fake-index";
    state.progressToken = await request("window/workDoneProgress/create", { token });
    notify("$/progress", { token, value: { kind: "begin", title: "Indexing", percentage: 0 } });
    notify("$/progress", { token, value: { kind: "report", message: "1/2 files", percentage: 50 } });
    notify("$/progress", { token, value: { kind: "end" } });
  },
  exit: () => process.exit(0),
  "fake/crash"() {
    process.stderr.write("fake-lsp: crashing as asked\n");
    process.exit(3);
  },
  "workspace/didChangeConfiguration": (p) => {
    state.settings = p.settings ?? null;
  },
  "textDocument/didOpen"(p) {
    const t = p.textDocument;
    docs.set(t.uri, { text: t.text, version: t.version, languageId: t.languageId });
    publish(t.uri);
  },
  "textDocument/didChange"(p) {
    const d = docs.get(p.textDocument.uri);
    if (!d) return;
    for (const c of p.contentChanges) d.text = applyChange(d.text, c);
    d.version = p.textDocument.version;
    publish(p.textDocument.uri);
  },
  "textDocument/didSave": (p) => void state.didSave.push(p.textDocument.uri),
  "textDocument/didClose"(p) {
    docs.delete(p.textDocument.uri);
    state.didClose.push(p.textDocument.uri);
    notify("textDocument/publishDiagnostics", { uri: p.textDocument.uri, diagnostics: [] });
  },
};

async function handle(msg) {
  if (msg.method === undefined) {
    // An answer to something this server asked the client.
    const resolve = waiting.get(msg.id);
    waiting.delete(msg.id);
    resolve?.(msg.error ? null : msg.result);
    return;
  }
  if (msg.id === undefined) {
    await notifications[msg.method]?.(msg.params ?? {});
    return;
  }
  const h = handlers[msg.method];
  if (!h) return send({ id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
  try {
    send({ id: msg.id, result: (await h(msg.params ?? {})) ?? null });
  } catch (err) {
    send({ id: msg.id, error: { code: err?.code ?? -32603, message: err?.message ?? String(err) } });
  }
}
