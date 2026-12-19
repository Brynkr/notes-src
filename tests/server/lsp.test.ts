import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Queue } from "../../server/git.ts";
import { createApp } from "../../server/http.ts";
import { buildKnown, findProgram, findServer, folderUri, frameMessage, LanguageServers, LspError, MessageReader, projectPython, realSystem, searchDirs, type LspSystem } from "../../server/lsp.ts";
import { NoteStore } from "../../server/notes.ts";
import { OutsideFolders } from "../../server/folders.ts";
import { SearchIndex } from "../../server/search.ts";
import type { LspInfoDto, LspSessionDto, SyncStatusDto } from "../../shared/types.ts";
import { tempDir } from "../helpers.ts";

const FAKE = fileURLToPath(new URL("../fakelsp.mjs", import.meta.url));

/** A made-up computer: these files exist, nothing else does. */
function fakeSystem(files: string[], over: Partial<LspSystem> = {}): LspSystem {
  const set = new Set(files);
  return {
    platform: "linux",
    env: { PATH: "/usr/bin:/opt/tools" },
    home: "/home/me",
    isFile: (f) => set.has(f),
    list: (d) => files.filter((f) => path.posix.dirname(f) === d).map((f) => path.posix.basename(f)),
    ...over,
  };
}

describe("language servers: pieces", () => {
  test("frameMessage counts bytes, not characters", () => {
    const f = frameMessage('{"a":"hé"}');
    assert.equal(f.toString("utf8"), 'Content-Length: 11\r\n\r\n{"a":"hé"}');
  });

  test("MessageReader: messages split anywhere, several in one chunk, multi-byte text", () => {
    const got: string[] = [];
    const r = new MessageReader((m) => got.push(m));
    const all = Buffer.concat([frameMessage('{"n":1}'), frameMessage('{"text":"pīwakawaka"}'), frameMessage('{"n":3}')]);
    // One byte at a time: every split point there is, including inside a header and inside "ī".
    for (const b of all) r.push(Buffer.from([b]));
    assert.deepEqual(got, ['{"n":1}', '{"text":"pīwakawaka"}', '{"n":3}']);
    got.length = 0;
    r.push(all);
    assert.equal(got.length, 3, "all three from one chunk");
  });

  test("MessageReader refuses a header without a length, and one that never ends", () => {
    assert.throws(() => new MessageReader(() => undefined).push(Buffer.from("Content-Type: x\r\n\r\n{}")), LspError);
    assert.throws(() => new MessageReader(() => undefined).push(Buffer.alloc(9000, 65)), LspError);
  });

  test("searchDirs: the project's virtual environment first, then PATH, then the per-user places", () => {
    const dirs = searchDirs(fakeSystem([]), "/work/proj");
    assert.deepEqual(dirs.slice(0, 5), ["/work/proj/.venv/bin", "/work/proj/venv/bin", "/work/proj/env/bin", "/usr/bin", "/opt/tools"]);
    assert.ok(dirs.includes("/home/me/.local/bin") && dirs.includes("/home/me/.npm-global/bin") && dirs.includes("/opt/homebrew/bin"));
    assert.equal(searchDirs(fakeSystem([]), null)[0], "/usr/bin", "no project: PATH first");
  });

  test("findProgram: PATH order; a plain name beats a versioned one; else the newest version", () => {
    const sys = fakeSystem(["/opt/tools/clangd", "/usr/bin/clangd-15", "/usr/bin/clangd-18", "/usr/bin/clangd-9"]);
    assert.equal(findProgram(sys, "clangd", ["/usr/bin", "/opt/tools"], true), "/opt/tools/clangd");
    const versioned = fakeSystem(["/usr/bin/clangd-15", "/usr/bin/clangd-18", "/usr/bin/clangd-9", "/usr/bin/clangd-tidy"]);
    assert.equal(findProgram(versioned, "clangd", ["/usr/bin"], true), "/usr/bin/clangd-18", "18 is newer than 9, as a number");
    assert.equal(findProgram(versioned, "clangd", ["/usr/bin"]), null, "versions only count when asked for");
  });

  test("findProgram on Windows tries the program extensions", () => {
    const sys = fakeSystem(["C:\\npm\\pyright-langserver.cmd"], { platform: "win32", env: { PATH: "C:\\npm", PATHEXT: ".EXE;.CMD" }, home: "C:\\Users\\me" });
    assert.equal(findProgram(sys, "pyright-langserver", ["C:\\npm"]), "C:\\npm\\pyright-langserver.cmd");
  });

  test("findServer: Python servers in order of preference, from the project's own environment too", () => {
    assert.equal(findServer(fakeSystem([]), "python", null, false), null);
    assert.equal(findServer(fakeSystem(["/usr/bin/pylsp", "/usr/bin/pyright-langserver"]), "python", null, false)?.name, "pyright");
    const inVenv = findServer(fakeSystem(["/work/proj/.venv/bin/pylsp"]), "python", "/work/proj", false);
    assert.deepEqual([inVenv?.name, inVenv?.file], ["pylsp", "/work/proj/.venv/bin/pylsp"]);
    assert.equal(projectPython(fakeSystem(["/work/proj/venv/bin/python"]), "/work/proj"), "/work/proj/venv/bin/python");
    assert.equal(projectPython(fakeSystem([]), "/work/proj"), null);
  });

  test("clangd keeps its index in a project folder, never in the notes folder; cross compilers are allowed", () => {
    const sys = fakeSystem(["/usr/bin/clangd"]);
    const inProject = findServer(sys, "cpp", "/work/fw", true)!.args;
    const inNotes = findServer(sys, "cpp", "/notes", false)!.args;
    assert.ok(inProject.includes("--background-index"));
    assert.ok(inNotes.includes("--background-index=false") && !inNotes.includes("--background-index"));
    assert.ok(inProject.find((a) => a.startsWith("--query-driver="))?.includes("**/*-none-eabi-g*"), "arm-none-eabi-gcc may be asked for its include folders");
  });

  test("buildKnown: a compilation database at the top, in build/, or one folder down; else clangd is guessing", () => {
    assert.equal(buildKnown(fakeSystem(["/fw/compile_commands.json"]), "/fw"), true);
    assert.equal(buildKnown(fakeSystem(["/fw/build/compile_commands.json"]), "/fw"), true);
    assert.equal(buildKnown(fakeSystem(["/fw/compile_flags.txt"]), "/fw"), true);
    assert.equal(buildKnown(fakeSystem(["/fw/.clangd"]), "/fw"), true);
    const nested = fakeSystem(["/fw/app/build/compile_commands.json", "/fw/app/main.c"], { list: (d) => (d === "/fw" ? ["app", ".git"] : []) });
    assert.equal(buildKnown(nested, "/fw"), true, "one folder down");
    assert.equal(buildKnown(fakeSystem(["/fw/src/main.c", "/fw/Makefile"]), "/fw"), false);
  });

  test("NOTES_LSP_COMMANDS names a server outright; nonsense in it is ignored", () => {
    const sys = fakeSystem([], { env: { NOTES_LSP_COMMANDS: JSON.stringify({ cpp: ["/opt/llvm/bin/clangd", "--log=verbose"], python: [] }) } });
    assert.deepEqual(findServer(sys, "cpp", null, true), { name: "clangd", file: "/opt/llvm/bin/clangd", args: ["--log=verbose"] });
    assert.equal(findServer(sys, "python", null, true), null, "an empty command isn't one");
    assert.equal(findServer(fakeSystem([], { env: { NOTES_LSP_COMMANDS: "{not json" } }), "cpp", null, true), null);
  });
});

// --- the real thing, with the stand-in server --------------------------------------

const status: SyncStatusDto = { state: "synced", lastSyncMs: 0, lastAttemptMs: 0, message: null, conflicts: [], ahead: 0, skipped: [] };
const H = { "Content-Type": "application/json", "X-Notes-App": "1" };

async function start(opts: { servers?: LanguageServers | null; outside?: OutsideFolders | null } = {}) {
  const dir = await tempDir("notes-lsp-");
  const store = new NoteStore({ root: dir, worktreeLock: new Queue(), machineName: "t" });
  const runtime = { store, search: new SearchIndex(":memory:"), status: () => status, syncNow: async () => status, focus: () => undefined, saved: () => undefined };
  const system = { ...realSystem(), env: { ...process.env, NOTES_LSP_COMMANDS: JSON.stringify({ python: [process.execPath, FAKE], cpp: [process.execPath, FAKE] }) } };
  const servers = opts.servers === undefined ? new LanguageServers({ system }) : opts.servers;
  const app = createApp({
    runtime: () => runtime,
    info: () => ({ configured: true, setupError: null, machineName: "t", repoPath: dir, notesDir: ".", remote: "origin", branch: "main", version: "t", build: "t", defaultRepoPath: dir, platform: process.platform, local: true, terminal: true, music: false, jamaUrl: "", jamaPreview: false, confluence: false }),
    host: "127.0.0.1",
    passwordHash: () => undefined,
    allowedHosts: () => [],
    webDir: dir,
    controlToken: "t",
    outside: () => opts.outside ?? null,
    lsp: () => servers,
  });
  await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
  const port = (app.server.address() as AddressInfo).port;
  return {
    dir,
    servers,
    base: `http://127.0.0.1:${port}`,
    ws: `ws://127.0.0.1:${port}`,
    async stop() {
      servers?.stopAll();
      app.closeClients();
      await new Promise((r) => app.server.close(r));
    },
  };
}

/** A small JSON-RPC client over a WebSocket: what the page's client does, cut down. */
function rpc(ws: WebSocket) {
  let nextId = 1;
  const waiting = new Map<number, (v: { result?: unknown; error?: { message: string } }) => void>();
  const inbox: { method: string; params?: unknown; id?: unknown }[] = [];
  const wakers: (() => void)[] = [];
  ws.addEventListener("message", (e) => {
    const msg = JSON.parse(String(e.data)) as { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message: string } };
    if (msg.method === undefined) {
      waiting.get(msg.id as number)?.(msg);
      waiting.delete(msg.id as number);
      return;
    }
    // Answer what a server asks of its client, as the page does.
    if (msg.id !== undefined) ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: msg.method === "workspace/configuration" ? [{ pythonPath: "/venv/python" }, null] : null }));
    inbox.push(msg as { method: string });
    for (const w of wakers.splice(0)) w();
  });
  return {
    inbox,
    request<T>(method: string, params: unknown): Promise<T> {
      const id = nextId++;
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      return new Promise((resolve, reject) => waiting.set(id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result as T))));
    },
    notify: (method: string, params: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", method, params })),
    /** The next message from the server with this method (already arrived, or when it does). */
    async next<T>(method: string, ms = 5000): Promise<T> {
      const until = Date.now() + ms;
      for (;;) {
        const i = inbox.findIndex((m) => m.method === method);
        if (i >= 0) return inbox.splice(i, 1)[0].params as T;
        if (Date.now() > until) throw new Error(`no ${method} from the server`);
        await new Promise<void>((r) => {
          wakers.push(r);
          setTimeout(r, 100);
        });
      }
    },
  };
}

async function connect(s: { base: string; ws: string }, kind: "python" | "cpp", p = "") {
  const res = await fetch(`${s.base}/api/lsp`, { method: "POST", headers: H, body: JSON.stringify({ kind, path: p }) });
  assert.equal(res.status, 201);
  const dto = (await res.json()) as LspSessionDto;
  const ws = new WebSocket(`${s.ws}/api/lsp/socket?id=${dto.id}&ticket=${dto.ticket}`);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("the socket was refused")), { once: true });
  });
  const client = rpc(ws);
  await client.request("initialize", { processId: null, rootUri: dto.rootUri, capabilities: {} });
  client.notify("initialized", {});
  return { dto, ws, client };
}

const closed = (ws: WebSocket) => new Promise<void>((r) => (ws.readyState === WebSocket.CLOSED ? r() : ws.addEventListener("close", () => r(), { once: true })));

describe("language servers: through the app", () => {
  test("refused over the network; a missing server says how to install one", async () => {
    const exposed = await start({ servers: null });
    try {
      assert.equal((await fetch(`${exposed.base}/api/lsp`)).status, 403);
      assert.equal((await fetch(`${exposed.base}/api/lsp`, { method: "POST", headers: H, body: JSON.stringify({ kind: "cpp" }) })).status, 403);
    } finally {
      await exposed.stop();
    }
    // A computer with nothing installed.
    const bare = await start({ servers: new LanguageServers({ system: { ...realSystem(), env: { PATH: "" }, home: "/nonexistent", isFile: () => false, list: () => [] } }) });
    try {
      const info = (await (await fetch(`${bare.base}/api/lsp`)).json()) as LspInfoDto;
      assert.deepEqual(info.servers.map((x) => [x.kind, x.name]), [["cpp", null], ["python", null]]);
      assert.match(info.servers[0].install, /clangd/);
      assert.deepEqual(info.roots, [{ prefix: "", uri: folderUri(bare.dir) }]);
      const res = await fetch(`${bare.base}/api/lsp`, { method: "POST", headers: H, body: JSON.stringify({ kind: "python" }) });
      assert.equal(res.status, 404);
      assert.match(((await res.json()) as { error: string }).error, /No Python language server was found.*pip install pyright/);
      assert.equal((await fetch(`${bare.base}/api/lsp`, { method: "POST", headers: H, body: JSON.stringify({ kind: "cobol" }) })).status, 400);
      assert.equal((await fetch(`${bare.base}/api/lsp`, { method: "POST", body: JSON.stringify({ kind: "python" }) })).status, 403, "needs the app's header");
    } finally {
      await bare.stop();
    }
  });

  test("a session: the server starts on connect, messages go both ways, edits arrive in order, tickets are single use", async () => {
    const s = await start();
    try {
      const { dto, ws, client } = await connect(s, "python");
      assert.equal(dto.name, "node");
      assert.equal(dto.rootUri, folderUri(s.dir));
      assert.equal(dto.prefix, "");
      const uri = `${dto.rootUri}/a.py`;
      client.notify("textDocument/didOpen", { textDocument: { uri, languageId: "python", version: 1, text: "x = BUG\ny = 2\n" } });
      const first = await client.next<{ uri: string; diagnostics: { message: string; range: { start: { line: number; character: number } } }[] }>("textDocument/publishDiagnostics");
      assert.equal(first.uri, uri);
      assert.deepEqual(first.diagnostics.map((d) => [d.message, d.range.start.line, d.range.start.character]), [["BUG is not defined", 0, 4]]);
      // Two incremental changes in one message, later one first (how the page sends several cursors' edits).
      client.notify("textDocument/didChange", {
        textDocument: { uri, version: 2 },
        contentChanges: [
          { range: { start: { line: 1, character: 4 }, end: { line: 1, character: 5 } }, text: "WARN_ME" },
          { range: { start: { line: 0, character: 4 }, end: { line: 0, character: 7 } }, text: "1" },
        ],
      });
      assert.equal(await client.request("fake/text", { uri }), "x = 1\ny = WARN_ME\n");
      // What the server asked its client at the start came through, and the answers went back.
      await client.next("$/progress");
      const state = await client.request<{ configuration: unknown; progressToken: unknown }>("fake/state", {});
      assert.deepEqual(state.configuration, [{ pythonPath: "/venv/python" }, null]);
      // The ticket is spent.
      const again = new WebSocket(`${s.ws}/api/lsp/socket?id=${dto.id}&ticket=${dto.ticket}`);
      await new Promise<void>((r) => again.addEventListener("error", () => r(), { once: true }));
      // Its stderr is kept.
      const logRes = await fetch(`${s.base}/api/lsp/log?id=${dto.id}`, { headers: H });
      assert.deepEqual(((await logRes.json()) as { lines: string[] }).lines, ["fake-lsp ready"]);
      assert.equal((await fetch(`${s.base}/api/lsp/log?id=${dto.id}`)).status, 403, "the log needs the app's header");
      ws.close();
      await closed(ws);
    } finally {
      await s.stop();
    }
  });

  test("a server that dies says so, with its last words", async () => {
    const s = await start();
    try {
      const { ws, client } = await connect(s, "cpp");
      client.notify("fake/crash", {});
      const exit = await client.next<{ code: number; message: string; log: string[] }>("$/notes/exit");
      assert.equal(exit.code, 3);
      assert.match(exit.message, /exited with code 3/);
      assert.ok(exit.log.includes("fake-lsp: crashing as asked"));
      await closed(ws);
    } finally {
      await s.stop();
    }
  });

  test("closing the page's socket stops the server; DELETE does too", async () => {
    const s = await start();
    try {
      const a = await connect(s, "python");
      a.ws.close();
      await closed(a.ws);
      const b = await connect(s, "python");
      assert.equal((await fetch(`${s.base}/api/lsp?id=${b.dto.id}`, { method: "DELETE", headers: H })).status, 200);
      await b.client.next("$/notes/exit");
      await closed(b.ws);
    } finally {
      await s.stop();
    }
  });

  test("reading files: inside the folder, or what the server pointed at; nothing else", async () => {
    const outsideDir = await tempDir("notes-lsp-ext-");
    const external = path.join(outsideDir, "stdlib.py");
    fs.writeFileSync(external, "# a library\nthing = 1\n");
    const secret = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(secret, "do not read\n");
    process.env.FAKE_LSP_EXTERNAL = external;
    const s = await start();
    try {
      fs.writeFileSync(path.join(s.dir, "lib.py"), "def helper():\n    return 1\n");
      fs.writeFileSync(path.join(s.dir, "blob.bin"), Buffer.from([1, 0, 2]));
      const { dto, ws, client } = await connect(s, "python");
      const get = (uri: string, headers: Record<string, string> = H) => fetch(`${s.base}/api/lsp/file?id=${dto.id}&uri=${encodeURIComponent(uri)}`, { headers });
      // Inside the folder.
      const inside = await get(`${dto.rootUri}/lib.py`);
      assert.equal(inside.status, 200);
      assert.equal(((await inside.json()) as { text: string }).text, "def helper():\n    return 1\n");
      assert.equal((await get(`${dto.rootUri}/blob.bin`)).status, 400, "not text");
      assert.equal((await get(`${dto.rootUri}/gone.py`)).status, 404);
      assert.equal((await get(`${dto.rootUri}/lib.py`, {})).status, 403, "needs the app's header");
      // Outside it: refused until the server itself points there.
      const extUri = pathToFileURL(external).href;
      assert.equal((await get(extUri)).status, 403);
      const uri = `${dto.rootUri}/a.py`;
      client.notify("textDocument/didOpen", { textDocument: { uri, languageId: "python", version: 1, text: "external_thing\n" } });
      const def = await client.request<{ uri: string }>("textDocument/definition", { textDocument: { uri }, position: { line: 0, character: 3 } });
      assert.equal(def.uri, extUri);
      const ext = await get(extUri);
      assert.equal(ext.status, 200);
      assert.equal(((await ext.json()) as { path: string }).path, external);
      assert.equal((await get(pathToFileURL(secret).href)).status, 403, "its neighbour was never mentioned");
      assert.equal((await get("https://example.com/x")).status, 400);
      // Line previews for a list of references.
      const lines = await fetch(`${s.base}/api/lsp/lines`, { method: "POST", headers: H, body: JSON.stringify({ id: dto.id, items: [{ uri: `${dto.rootUri}/lib.py`, line: 1 }, { uri: extUri, line: 1 }, { uri: pathToFileURL(secret).href, line: 0 }, { uri: `${dto.rootUri}/lib.py`, line: 99 }] }) });
      assert.deepEqual(((await lines.json()) as { lines: string[] }).lines, ["    return 1", "thing = 1", "", ""]);
      ws.close();
      await closed(ws);
    } finally {
      delete process.env.FAKE_LSP_EXTERNAL;
      await s.stop();
    }
  });

  test("an outside folder is a root of its own", async () => {
    const proj = await tempDir("notes-lsp-proj-");
    fs.writeFileSync(path.join(proj, "main.c"), "int main(void) { return 0; }\n");
    const outside = new OutsideFolders({ machineName: "t", notesRoot: () => null, onEvent: () => undefined, onChange: () => undefined });
    const folder = outside.add(proj);
    const s = await start({ outside });
    try {
      const info = (await (await fetch(`${s.base}/api/lsp`)).json()) as LspInfoDto;
      assert.deepEqual(info.roots, [{ prefix: "", uri: folderUri(s.dir) }, { prefix: `@${folder.id}/`, uri: folderUri(proj) }]);
      assert.deepEqual(info.servers.map((x) => x.name), ["node", "node"]);
      const { dto, ws } = await connect(s, "cpp", `@${folder.id}/main.c`);
      assert.equal(dto.prefix, `@${folder.id}/`);
      assert.equal(dto.rootUri, folderUri(proj));
      assert.equal(dto.buildKnown, false, "no compile_commands.json: the page is told clangd will be guessing");
      ws.close();
      await closed(ws);
    } finally {
      outside.stopAll();
      await s.stop();
    }
  });
});
