import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, test } from "node:test";
import { detectShells, helperFrame, terminalCwd, Terminals, windowsCommandLine } from "../../server/terminal.ts";
import { acceptWebSocket, type WebSocketConn } from "../../server/ws.ts";
import { tempDir } from "../helpers.ts";

describe("terminal: pieces", () => {
  test("helperFrame: kind byte, 4-byte big-endian length, UTF-8 payload", () => {
    const f = helperFrame("d", "hé");
    assert.equal(f[0], "d".charCodeAt(0));
    assert.equal(f.readUInt32BE(1), 3);
    assert.equal(f.subarray(5).toString("utf8"), "hé");
    assert.equal(helperFrame("r", "80,24").subarray(5).toString(), "80,24");
  });

  test("windowsCommandLine quotes like CommandLineToArgvW expects", () => {
    assert.equal(windowsCommandLine(["C:\\Program Files\\Git\\bin\\bash.exe", "--login", "-i"]), '"C:\\Program Files\\Git\\bin\\bash.exe" --login -i');
    assert.equal(windowsCommandLine(["a", ""]), 'a ""');
    assert.equal(windowsCommandLine(['say "hi"']), '"say \\"hi\\""');
    assert.equal(windowsCommandLine(["C:\\dir with space\\"]), '"C:\\dir with space\\\\"', "trailing backslashes are doubled before the closing quote");
  });

  test("detectShells: Git Bash first on Windows, then PowerShell and cmd; the login shell elsewhere", () => {
    const have = new Set([
      "C:\\Git\\cmd\\git.exe",
      "C:\\Git\\bin\\bash.exe",
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      "C:\\Windows\\System32\\cmd.exe",
    ]);
    const win = detectShells({
      platform: "win32",
      env: { PATH: "C:\\Git\\cmd", SystemRoot: "C:\\Windows", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      exists: (f) => have.has(path.win32.normalize(f)) || have.has(f),
    });
    // path.join is the host's; compare ids only on non-Windows hosts.
    if (process.platform === "win32") assert.deepEqual(win.map((s) => s.id), ["bash", "powershell", "cmd"]);
    const unix = detectShells({ platform: "linux", env: { SHELL: "/usr/bin/zsh" }, exists: (f) => ["/usr/bin/zsh", "/bin/bash", "/bin/sh"].includes(f) });
    assert.deepEqual(unix.map((s) => s.command), ["/usr/bin/zsh", "/bin/bash", "/bin/sh"]);
    assert.deepEqual(unix[0].args, ["-l"]);
  });

  test("terminalCwd: a folder, a file's folder, else the root (never outside it)", async () => {
    const root = await tempDir("notes-term-");
    try {
      fs.mkdirSync(path.join(root, "Work", "proj"), { recursive: true });
      fs.writeFileSync(path.join(root, "Work", "a.md"), "x");
      assert.equal(terminalCwd(root, "Work/proj"), path.join(root, "Work", "proj"));
      assert.equal(terminalCwd(root, "Work/a.md"), path.join(root, "Work"));
      assert.equal(terminalCwd(root, "gone/x.md"), root);
      assert.equal(terminalCwd(root, "../.."), root);
      assert.equal(terminalCwd(root, undefined), root);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

/** A WebSocket server on a random port, handing each connection to `onConn`. */
async function wsServer(onConn: (c: WebSocketConn, url: URL) => void) {
  const server = http.createServer((_q, r) => r.end());
  server.on("upgrade", (req, socket, head) => {
    const c = acceptWebSocket(req, socket, head);
    if (c) onConn(c, new URL(req.url ?? "/", "http://x"));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))) };
}

function nextMessage(ws: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    ws.addEventListener("message", (e) => resolve(String(e.data)), { once: true });
    ws.addEventListener("close", () => reject(new Error("closed")), { once: true });
  });
}

describe("terminal: WebSocket server", () => {
  test("text both ways, a large fragment-free message, close", async () => {
    let serverConn: WebSocketConn | null = null;
    const s = await wsServer((c) => {
      serverConn = c;
      c.onMessage = (t) => c.send("echo:" + t);
    });
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${s.port}/`);
      await new Promise((r) => ws.addEventListener("open", r, { once: true }));
      ws.send("héllo");
      assert.equal(await nextMessage(ws), "echo:héllo");
      const big = "x".repeat(200_000); // 64-bit length frames
      ws.send(big);
      assert.equal((await nextMessage(ws)).length, big.length + 5);
      const closed = new Promise<number>((r) => ws.addEventListener("close", (e) => r(e.code), { once: true }));
      serverConn!.close(4000, "moved");
      assert.equal(await closed, 4000);
    } finally {
      await s.close();
    }
  });

  test("a request that isn't a WebSocket upgrade is answered 400", async () => {
    const s = await wsServer(() => assert.fail("no connection expected"));
    try {
      const status = await new Promise<number>((resolve) => {
        const req = http.request({ port: s.port, host: "127.0.0.1", headers: { Connection: "Upgrade", Upgrade: "websocket" } });
        req.on("response", (r) => resolve(r.statusCode ?? 0));
        req.on("upgrade", (r) => resolve(r.statusCode ?? 0));
        req.on("error", () => resolve(-1));
        req.end();
      });
      assert.ok(status === 400 || status === -1, `got ${status}`);
    } finally {
      await s.close();
    }
  });
});

/** The real shell path: notes-pty.exe on Windows (if built), python3's pty elsewhere. */
function realTerminals(): Terminals | null {
  const node = { id: "node", label: "Node", command: process.execPath, args: ["-e", "process.stdin.on('data', (d) => process.stdout.write('got:' + String(d).trim() + '\\n'))"] };
  if (process.platform === "win32") {
    const helper = path.resolve("dist", "window", "notes-pty.exe");
    return fs.existsSync(helper) ? new Terminals({ ptyHelper: helper, shells: () => [node] }) : null;
  }
  return new Terminals({ ptyHelper: null, shells: () => [node] });
}

describe("terminal: sessions", () => {
  test("a session runs, output reaches the window, input reaches the program, tickets are single use", async (t) => {
    const terms = realTerminals();
    if (!terms) return t.skip("notes-pty.exe isn't built (npm run build)");
    const s = await wsServer((c, url) => {
      if (!terms.attach(url.searchParams.get("id") ?? "", url.searchParams.get("ticket") ?? "", () => c)) c.close(4001, "bad ticket");
    });
    try {
      const dto = terms.create({ shell: "node", cwd: process.cwd(), cols: 80, rows: 24 });
      assert.equal(dto.label, "Node");
      assert.equal(terms.list().length, 1);
      const ticket = terms.ticket(dto.id);
      const ws = new WebSocket(`ws://127.0.0.1:${s.port}/?id=${dto.id}&ticket=${ticket}`);
      let out = "";
      ws.addEventListener("message", (e) => (out += String(e.data).slice(1)));
      await new Promise((r) => ws.addEventListener("open", r, { once: true }));
      ws.send("r100,30");
      // Give node a moment to start before typing.
      await new Promise((r) => setTimeout(r, 1500));
      ws.send("dmarker-42\r");
      const deadline = Date.now() + 8000;
      while (!out.includes("got:marker-42") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      assert.ok(out.includes("got:marker-42"), `output was ${JSON.stringify(out)}`);

      // The same ticket again: refused.
      const again = new WebSocket(`ws://127.0.0.1:${s.port}/?id=${dto.id}&ticket=${ticket}`);
      const code = await new Promise<number>((r) => again.addEventListener("close", (e) => r(e.code), { once: true }));
      assert.equal(code, 4001);

      // A second window takes it over (pop-out): the first is told it moved, and gets the scrollback.
      const second = new WebSocket(`ws://127.0.0.1:${s.port}/?id=${dto.id}&ticket=${terms.ticket(dto.id)}`);
      const firstClosed = new Promise<number>((r) => ws.addEventListener("close", (e) => r(e.code), { once: true }));
      const replay = await nextMessage(second);
      assert.equal(await firstClosed, 4000);
      assert.ok(replay.includes("got:marker-42"), "scrollback replayed");

      terms.close(dto.id);
      assert.equal(terms.list().length, 0);
      assert.throws(() => terms.ticket(dto.id));
      second.close();
    } finally {
      terms.stopAll();
      await s.close();
    }
  });
});
