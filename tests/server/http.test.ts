import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import http from "node:http";
import zlib from "node:zlib";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { hashPassword } from "../../server/config.ts";
import { Queue } from "../../server/git.ts";
import { createApp } from "../../server/http.ts";
import { NoteStore } from "../../server/notes.ts";
import { OutsideFolders } from "../../server/folders.ts";
import { ViewerFiles } from "../../server/viewer.ts";
import os from "node:os";
import path from "node:path";
import { SearchIndex } from "../../server/search.ts";
import type { SyncStatusDto } from "../../shared/types.ts";
import { Terminals } from "../../server/terminal.ts";
import { MusicLibrary } from "../../server/music.ts";
import { MusicGenres } from "../../server/musicgenres.ts";
import type { GlobalKeys } from "../../server/hotkeys.ts";
import { SystemVolume } from "../../server/sysvolume.ts";
import { PNG, wav } from "../musicfiles.ts";
import { tempDir } from "../helpers.ts";
import { JamaClient } from "../../server/jama.ts";
import { JamaReader } from "../../server/jamareader.ts";
import type { ConfluenceSync } from "../../server/confluence.ts";
import { Dictation } from "../../server/dictation.ts";
import { Podcasts } from "../../server/podcasts.ts";
import { Audiobooks } from "../../server/audiobooks.ts";
import { m4b } from "../audiobookfiles.ts";
// @ts-expect-error: plain JS helper shared with the UI tests
import { CLIENT_ID, CLIENT_SECRET, startFakeJama } from "../fakejama.mjs";
// @ts-expect-error: plain JS helper shared with the UI tests
import { startFakePodcasts } from "../fakepodcasts.mjs";

const status: SyncStatusDto = { state: "synced", lastSyncMs: 0, lastAttemptMs: 0, message: null, conflicts: [], ahead: 0, skipped: [] };

async function start(passwordHash?: string, opts: { allowedHosts?: string[]; noRuntime?: boolean; onShutdown?: () => void; outside?: OutsideFolders | null; viewer?: ViewerFiles | null; starting?: () => boolean; terminals?: Terminals | null; music?: MusicLibrary | null; musicGenres?: MusicGenres | null; podcasts?: Podcasts | null; audiobooks?: Audiobooks | null; jama?: JamaClient; jamaReader?: JamaReader; jamaUrl?: string; confluence?: (store: NoteStore, saved: (p: string, hash: string) => void) => ConfluenceSync; dictation?: Dictation; globalKeys?: GlobalKeys | null; systemVolume?: SystemVolume | null; pageError?: (line: string) => void } = {}) {
  const dir = await tempDir("notes-http-");
  const store = new NoteStore({ root: dir, worktreeLock: new Queue(), machineName: "t" });
  const saved: string[][] = [];
  const runtime = {
    store,
    search: new SearchIndex(":memory:"),
    status: () => status,
    syncNow: async () => status,
    focus: () => undefined,
    saved: (p: string[]) => void saved.push(p),
  };
  const app = createApp({
    runtime: () => (opts.noRuntime ? null : runtime),
    info: () => ({
      configured: !opts.noRuntime,
      setupError: null,
      machineName: "t",
      repoPath: dir,
      notesDir: ".",
      remote: "origin",
      branch: "main",
      version: "test",
      build: "test",
      defaultRepoPath: dir,
      platform: process.platform,
      local: true,
      terminal: true,
      music: true,
      jamaUrl: "",
      jamaPreview: false,
      confluence: Boolean(opts.confluence),
    }),
    host: "127.0.0.1",
    passwordHash: () => passwordHash,
    allowedHosts: () => opts.allowedHosts ?? [],
    webDir: dir,
    controlToken: "secret-token",
    shutdown: opts.onShutdown,
    pageError: opts.pageError,
    outside: () => opts.outside ?? null,
    viewer: () => opts.viewer ?? null,
    terminals: () => opts.terminals ?? null,
    music: () => opts.music ?? null,
    musicGenres: () => opts.musicGenres ?? null,
    podcasts: () => opts.podcasts ?? null,
    audiobooks: () => opts.audiobooks ?? null,
    globalKeys: () => opts.globalKeys ?? null,
    systemVolume: () => opts.systemVolume ?? null,
    jama: () => opts.jama ?? null,
    jamaReader: () => opts.jamaReader ?? null,
    jamaUrl: () => opts.jamaUrl ?? "",
    confluence: () => confluence,
    dictation: () => opts.dictation ?? null,
    dictationSettings: { get: () => ({ whisperPath: "", whisperModel: "", language: "auto" }), set: (p) => ({ whisperPath: "", whisperModel: "", language: "auto", ...p }) },
    starting: opts.starting,
  });
  const confluence = opts.confluence?.(store, (p) => void saved.push([p])) ?? null;
  await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  return {
    dir,
    base,
    saved,
    app,
    runtime,
    close: () => new Promise<void>((r) => app.server.close(() => r())),
  };
}

describe("HTTP API", () => {
  let s: Awaited<ReturnType<typeof start>>;
  before(async () => {
    s = await start();
  });
  after(async () => {
    await s.close();
    fs.rmSync(s.dir, { recursive: true, force: true });
  });

  const H = { "Content-Type": "application/json", "X-Notes-App": "1" };

  test("create, save, list, read, delete", async () => {
    const created = await (await fetch(`${s.base}/api/notes`, { method: "POST", headers: H, body: JSON.stringify({ title: "Hi" }) })).json();
    assert.match(created.path, /^Home\/\d{8}-\d{6}-hi\.md$/, "new notes go to Home/ unless a mode is given");
    const save = await fetch(`${s.base}/api/note`, {
      method: "PUT",
      headers: H,
      body: JSON.stringify({ path: created.path, text: "# Hi\n\nthere\n", baseHash: created.hash }),
    });
    assert.equal(save.status, 200);
    const list = await (await fetch(`${s.base}/api/notes`)).json();
    assert.equal(list[0].title, "Hi");
    const read = await (await fetch(`${s.base}/api/note?path=${encodeURIComponent(created.path)}`)).json();
    assert.equal(read.text, "# Hi\n\nthere\n");
    const del = await fetch(`${s.base}/api/note?path=${encodeURIComponent(created.path)}`, { method: "DELETE", headers: H });
    assert.equal(del.status, 200);
    assert.equal((await fetch(`${s.base}/api/note?path=${encodeURIComponent(created.path)}`)).status, 404);
  });

  test("DELETE with a stale hash is refused (an edit elsewhere wins)", async () => {
    const n = await (await fetch(`${s.base}/api/notes`, { method: "POST", headers: H, body: JSON.stringify({ title: "Keep" }) })).json();
    await fetch(`${s.base}/api/note`, { method: "PUT", headers: H, body: JSON.stringify({ path: n.path, text: "# Keep\n\nedited\n", baseHash: n.hash }) });
    const r = await fetch(`${s.base}/api/note?path=${encodeURIComponent(n.path)}&hash=${n.hash}`, { method: "DELETE", headers: H });
    assert.equal(r.status, 409);
    assert.equal((await fetch(`${s.base}/api/note?path=${encodeURIComponent(n.path)}`)).status, 200);
  });

  test("modes: POST with a mode, list filtered by mode, bad mode refused", async () => {
    const post = (body: unknown) => fetch(`${s.base}/api/notes`, { method: "POST", headers: H, body: JSON.stringify(body) });
    const w = await (await post({ title: "Standup", mode: "work" })).json();
    assert.match(w.path, /^Work\//);
    const hm = await (await post({ title: "Groceries", mode: "home" })).json();
    assert.match(hm.path, /^Home\//);
    assert.equal((await post({ title: "x", mode: "play" })).status, 400);
    const work = (await (await fetch(`${s.base}/api/notes?mode=work`)).json()) as { path: string }[];
    assert.ok(work.some((n) => n.path === w.path));
    assert.ok(work.every((n) => n.path.startsWith("Work/")));
    const home = (await (await fetch(`${s.base}/api/notes?mode=home`)).json()) as { path: string }[];
    assert.ok(home.some((n) => n.path === hm.path) && !home.some((n) => n.path === w.path));
    assert.equal((await fetch(`${s.base}/api/notes?mode=play`)).status, 400);
    // The list can be kept and asked about: unchanged, it isn't sent again (400 KB for 2,000 notes).
    const first = await fetch(`${s.base}/api/notes`);
    const etag = first.headers.get("etag") ?? "";
    assert.match(etag, /^"[\w-]{20,}"$/);
    assert.equal(first.headers.get("cache-control"), "private, no-cache", "kept, but checked with the server every time");
    const again = await fetch(`${s.base}/api/notes`, { headers: { "If-None-Match": etag } });
    assert.equal(again.status, 304);
    assert.equal(await again.text(), "");
    assert.equal((await fetch(`${s.base}/api/notes`, { headers: { "If-None-Match": `W/${etag}, "other"` } })).status, 304, "a weak tag from a compressing proxy, in a list");
    const byMode = await fetch(`${s.base}/api/notes?mode=work`, { headers: { "If-None-Match": etag } });
    assert.equal(byMode.status, 200, "another list has another tag");
    assert.notEqual(byMode.headers.get("etag"), etag);
    await post({ title: "One more", mode: "work" });
    const changed = await fetch(`${s.base}/api/notes`, { headers: { "If-None-Match": etag } });
    assert.equal(changed.status, 200, "the list changed: sent in full");
    assert.notEqual(changed.headers.get("etag"), etag);
    assert.equal((await fetch(`${s.base}/api/status`)).headers.get("cache-control"), "no-store", "everything else is as before");
    assert.equal((await fetch(`${s.base}/api/search?q=x&mode=play`)).status, 400);
  });

  test("a save to a note's pre-Home/ path lands in Home/ and says so", async () => {
    fs.mkdirSync(`${s.dir}/Home`, { recursive: true });
    fs.writeFileSync(`${s.dir}/Home/old.md`, "# Old\n");
    const read = await (await fetch(`${s.base}/api/note?path=old.md`)).json();
    assert.equal(read.path, "Home/old.md");
    const res = await (await fetch(`${s.base}/api/note`, { method: "PUT", headers: H, body: JSON.stringify({ path: "old.md", text: "# Old\n\nmore\n", baseHash: read.hash }) })).json();
    assert.equal(res.path, "Home/old.md");
    assert.equal(res.conflictCopy, undefined);
    assert.equal(fs.existsSync(`${s.dir}/old.md`), false);
  });

  test("IDE mode: list files by mode, create a file, save code, refuse binaries", async () => {
    const mk = (p: string) => fetch(`${s.base}/api/files`, { method: "POST", headers: H, body: JSON.stringify({ path: p }) });
    const r = await mk("Work/tools/run.py");
    assert.equal(r.status, 201);
    const f = await r.json();
    assert.equal((await mk("Work/tools/run.py")).status, 409, "exists");
    assert.equal((await mk("Work/tools/pic.png")).status, 400, "not a text file");
    const save = await fetch(`${s.base}/api/note`, { method: "PUT", headers: H, body: JSON.stringify({ path: f.path, text: "print('hi')\n", baseHash: f.hash }) });
    assert.equal(save.status, 200);
    const files = (await (await fetch(`${s.base}/api/files?mode=work`)).json()) as { path: string; title: string; size: number }[];
    const run = files.find((x) => x.path === "Work/tools/run.py");
    assert.equal(run?.title, "run.py");
    assert.equal(run?.size, 12);
    assert.ok(files.every((x) => x.path.startsWith("Work/")));
    const notes = (await (await fetch(`${s.base}/api/notes`)).json()) as { path: string }[];
    assert.ok(!notes.some((n) => n.path.endsWith(".py")), "code files aren't notes");
    // The fake runtime has no git: these answer 404 rather than failing.
    assert.equal((await fetch(`${s.base}/api/git/changes`)).status, 404);
  });

  test("mutations need the X-Notes-App header (CSRF)", async () => {
    const r = await fetch(`${s.base}/api/notes`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(r.status, 403);
  });

  test("path traversal is rejected", async () => {
    const r = await fetch(`${s.base}/api/note?path=${encodeURIComponent("../../etc/passwd.md")}`);
    assert.equal(r.status, 400);
  });

  test("foreign Host header is rejected on loopback (DNS rebinding)", async () => {
    assert.equal(await getWithHost(s.base, "evil.example:80"), 421);
  });
});

describe("HTTP API: replies other machines get, and save events", () => {
  let s: Awaited<ReturnType<typeof start>>;
  before(async () => {
    s = await start();
  });
  after(async () => {
    await s.close();
    fs.rmSync(s.dir, { recursive: true, force: true });
  });
  const H = { "Content-Type": "application/json", "X-Notes-App": "1" };

  /** GET with raw bytes back (fetch would undo the gzip itself). */
  const raw = (base: string, p: string, headers: Record<string, string>) =>
    new Promise<{ encoding: string | undefined; vary: string | undefined; body: Buffer }>((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port: new URL(base).port, path: p, headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ encoding: res.headers["content-encoding"], vary: res.headers.vary, body: Buffer.concat(chunks) }));
        })
        .on("error", reject);
    });

  test("big JSON is gzipped for other machines (through tailscale serve), never for this computer", async () => {
    for (let i = 0; i < 120; i++) {
      await fetch(`${s.base}/api/notes`, { method: "POST", headers: H, body: JSON.stringify({ title: `A note with a fairly long title, number ${i}` }) });
    }
    const local = await raw(s.base, "/api/notes", { "Accept-Encoding": "gzip" });
    assert.equal(local.encoding, undefined, "this computer: plain");
    const list = JSON.parse(local.body.toString("utf8"));
    assert.equal(list.length, 120);
    assert.ok(local.body.length > 16 * 1024, "big enough to be worth it");
    const remote = await raw(s.base, "/api/notes", { "Accept-Encoding": "gzip, deflate", "X-Forwarded-For": "100.64.0.7" });
    assert.equal(remote.encoding, "gzip");
    assert.equal(remote.vary, "Accept-Encoding");
    assert.ok(remote.body.length < local.body.length / 3);
    assert.deepEqual(JSON.parse(zlib.gunzipSync(remote.body).toString("utf8")), list);
    const noGzip = await raw(s.base, "/api/notes", { "X-Forwarded-For": "100.64.0.7" });
    assert.equal(noGzip.encoding, undefined, "only when the client accepts it");
    const small = await raw(s.base, "/api/info", { "Accept-Encoding": "gzip", "X-Forwarded-For": "100.64.0.7" });
    assert.equal(small.encoding, undefined, "small replies stay plain");
  });

  test("a save tells other windows the note's new list entry; a conflict copy just says the list changed", async () => {
    const events: { type: string; changed?: { path: string; hash: string; title: string }[] }[] = [];
    const req = http.get({ host: "127.0.0.1", port: new URL(s.base).port, path: "/api/events" }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => {
        buf += c;
        for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = block.split("\n").find((l) => l.startsWith("data: "));
          if (data) events.push(JSON.parse(data.slice(6)));
        }
      });
    });
    try {
      const waitFor = async (ok: () => boolean) => {
        for (let t = 0; !ok(); t++) {
          if (t > 200) throw new Error("no event");
          await new Promise((r) => setTimeout(r, 10));
        }
      };
      await waitFor(() => events.some((e) => e.type === "status"));
      const created = await (await fetch(`${s.base}/api/notes`, { method: "POST", headers: H, body: JSON.stringify({ title: "Evented" }) })).json();
      await waitFor(() => events.some((e) => e.type === "notes-changed")); // the create's own
      events.length = 0;
      const saved = await (await fetch(`${s.base}/api/note`, { method: "PUT", headers: H, body: JSON.stringify({ path: created.path, text: "# Renamed\n\nbody\n", baseHash: created.hash }) })).json();
      await waitFor(() => events.some((e) => e.type === "notes-changed"));
      const ev = events.find((e) => e.type === "notes-changed")!;
      assert.equal(ev.changed?.length, 1);
      assert.equal(ev.changed[0].path, created.path);
      assert.equal(ev.changed[0].hash, saved.hash);
      assert.equal(ev.changed[0].title, "Renamed");

      // Saved over a stale hash: the disk version goes to a conflict copy, a new note, so no patch.
      events.length = 0;
      const clash = await (await fetch(`${s.base}/api/note`, { method: "PUT", headers: H, body: JSON.stringify({ path: created.path, text: "# Other\n", baseHash: created.hash }) })).json();
      assert.ok(clash.conflictCopy);
      await waitFor(() => events.some((e) => e.type === "notes-changed"));
      assert.equal(events.find((e) => e.type === "notes-changed")!.changed, undefined);
    } finally {
      req.destroy();
    }
  });
});

async function getWithHost(base: string, host: string): Promise<number> {
  const http = await import("node:http");
  return new Promise<number>((resolve) => {
    http.get({ host: "127.0.0.1", port: new URL(base).port, path: "/api/info", headers: { Host: host } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
  });
}

describe("password guessing", () => {
  test("five wrong passwords lock the address out for a while, even with the right one", async () => {
    const s = await start(hashPassword("correct horse"));
    try {
      const get = (pw: string) => fetch(`${s.base}/api/info`, { headers: { Authorization: "Basic " + Buffer.from(`u:${pw}`).toString("base64") } });
      assert.equal((await fetch(`${s.base}/api/info`)).status, 401, "no credentials: not counted");
      for (let i = 0; i < 4; i++) assert.equal((await get("nope")).status, 401);
      assert.equal((await get("correct horse")).status, 200, "a success clears the count");
      for (let i = 0; i < 5; i++) assert.equal((await get("nope")).status, 401);
      const locked = await get("correct horse");
      assert.equal(locked.status, 429);
      assert.ok(Number(locked.headers.get("retry-after")) > 0);
    } finally {
      await s.close();
    }
  });
});

describe("HTTP host names and setup mode", () => {
  test("an allowed host (e.g. Tailscale name) is accepted on loopback", async () => {
    const s = await start(hashPassword("long enough pw"), { allowedHosts: ["pi.tail1234.ts.net"] });
    try {
      assert.equal(await getWithHost(s.base, "pi.tail1234.ts.net"), 401); // reachable, but needs the password
      assert.equal(await getWithHost(s.base, "other.tail1234.ts.net"), 421);
    } finally {
      await s.close();
    }
  });

  test("without a notes folder, note endpoints ask for setup", async () => {
    const s = await start(undefined, { noRuntime: true });
    try {
      const info = await (await fetch(`${s.base}/api/info`)).json();
      assert.equal(info.configured, false);
      const r = await fetch(`${s.base}/api/notes`);
      assert.equal(r.status, 409);
      assert.match((await r.json()).error, /Set up/);
    } finally {
      await s.close();
    }
  });
});

describe("HTTP password", () => {
  test("requires Basic auth when a password is set", async () => {
    const s = await start(hashPassword("correct horse"));
    try {
      assert.equal((await fetch(`${s.base}/api/notes`)).status, 401);
      const bad = "Basic " + Buffer.from("u:wrong").toString("base64");
      assert.equal((await fetch(`${s.base}/api/notes`, { headers: { Authorization: bad } })).status, 401);
      const good = "Basic " + Buffer.from("anything:correct horse").toString("base64");
      assert.equal((await fetch(`${s.base}/api/notes`, { headers: { Authorization: good } })).status, 200);
    } finally {
      await s.close();
    }
  });
});

describe("local shutdown", () => {
  test("needs the control token, works without the password", async () => {
    let stopped = 0;
    const s = await start(hashPassword("long enough pw"), { onShutdown: () => stopped++ });
    try {
      const post = (token?: string) =>
        fetch(`${s.base}/api/shutdown`, { method: "POST", headers: { "X-Notes-App": "1", ...(token ? { "X-Notes-Control": token } : {}) }, body: "{}" });
      assert.equal((await post()).status, 403);
      assert.equal((await post("wrong-token!")).status, 403);
      assert.equal((await post("secret-token")).status, 200);
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(stopped, 1);
    } finally {
      await s.close();
    }
  });
});

describe("HTTP API: IDE folders and outside folders", () => {
  test("folders: create (with .gitkeep), list by mode", async () => {
    const s = await start();
    try {
      const H = { "Content-Type": "application/json", "X-Notes-App": "1" };
      const r = await fetch(`${s.base}/api/folders`, { method: "POST", headers: H, body: JSON.stringify({ path: "Work/sensor" }) });
      assert.equal(r.status, 201);
      assert.equal(fs.existsSync(path.join(s.dir, "Work", "sensor", ".gitkeep")), true);
      assert.deepEqual(await (await fetch(`${s.base}/api/folders?mode=work`)).json(), ["Work", "Work/sensor"]);
      assert.deepEqual(await (await fetch(`${s.base}/api/folders?mode=home`)).json(), []);
      const again = await fetch(`${s.base}/api/folders`, { method: "POST", headers: H, body: JSON.stringify({ path: "Work/sensor" }) });
      assert.equal(again.status, 409);
    } finally {
      await s.close();
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test("order: pins and sidebar order per mode, saved as Home/.notes-order", async () => {
    const s = await start();
    try {
      const H = { "Content-Type": "application/json", "X-Notes-App": "1" };
      assert.deepEqual(await (await fetch(`${s.base}/api/order?mode=home`)).json(), { pinned: [], order: [] });
      const put = await fetch(`${s.base}/api/order`, { method: "PUT", headers: H, body: JSON.stringify({ mode: "work", pinned: ["a.md", "../x.md"], order: ["b.md", "a.md"] }) });
      assert.equal(put.status, 200);
      assert.deepEqual(await put.json(), { pinned: ["a.md"], order: ["b.md"] });
      assert.match(fs.readFileSync(path.join(s.dir, "Work", ".notes-order"), "utf8"), /\[pinned\]\na\.md\n\[order\]\nb\.md/);
      assert.deepEqual(await (await fetch(`${s.base}/api/order?mode=work`)).json(), { pinned: ["a.md"], order: ["b.md"] });
      assert.deepEqual(await (await fetch(`${s.base}/api/order?mode=home`)).json(), { pinned: [], order: [] });
      const bad = await fetch(`${s.base}/api/order`, { method: "PUT", headers: H, body: JSON.stringify({ mode: "play" }) });
      assert.equal(bad.status, 400);
      // The order file is not a note.
      assert.ok(!(await (await fetch(`${s.base}/api/notes`)).json()).some((n: { path: string }) => n.path.includes("notes-order")));
    } finally {
      await s.close();
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test("move: rename a file, move a folder, never overwrite; pins follow the note", async () => {
    const s = await start();
    const H = { "Content-Type": "application/json", "X-Notes-App": "1" };
    const move = (from: string, to: string) => fetch(`${s.base}/api/move`, { method: "POST", headers: H, body: JSON.stringify({ from, to }) });
    try {
      for (const [p, t] of [["Work/sensor/read.py", "print(1)\n"], ["Work/sensor/lib/util.py", "x = 1\n"], ["Work/plan.md", "# Plan\n"], ["Work/other.md", "# Other\n"]] as const) {
        fs.mkdirSync(path.dirname(path.join(s.dir, p)), { recursive: true });
        fs.writeFileSync(path.join(s.dir, p), t);
      }
      await fetch(`${s.base}/api/notes`); // let the store see them
      await fetch(`${s.base}/api/order`, { method: "PUT", headers: H, body: JSON.stringify({ mode: "work", pinned: ["plan.md"], order: ["other.md"] }) });

      const r1 = await move("Work/sensor/read.py", "Work/sensor/reader.py");
      assert.equal(r1.status, 200);
      assert.deepEqual((await r1.json()).moved, [["Work/sensor/read.py", "Work/sensor/reader.py"]]);
      assert.equal(fs.readFileSync(path.join(s.dir, "Work/sensor/reader.py"), "utf8"), "print(1)\n");

      const r2 = await move("Work/sensor", "Work/devices/sensor");
      assert.equal(r2.status, 200);
      assert.deepEqual((await r2.json()).moved.map((m: string[]) => m[1]).sort(), ["Work/devices/sensor/lib/util.py", "Work/devices/sensor/reader.py"]);
      assert.ok(fs.existsSync(path.join(s.dir, "Work/devices/sensor/lib/util.py")));
      const files = (await (await fetch(`${s.base}/api/files?mode=work`)).json()).map((f: { path: string }) => f.path);
      assert.ok(files.includes("Work/devices/sensor/reader.py") && !files.some((f: string) => f.startsWith("Work/sensor/")), files.join(" "));

      assert.equal((await move("Work/plan.md", "Work/other.md")).status, 409, "never overwrites");
      assert.equal((await move("Work/devices", "Work/devices/inner")).status, 400, "not into itself");
      assert.equal((await move("Work", "Home/Work")).status, 400, "mode folders stay");
      assert.equal((await move("Work/plan.md", "Work/plan.exe")).status, 400, "still an allowed file type");
      assert.equal((await move("Work/plan.md", "../plan.md")).status, 400);

      // A pinned note keeps its pin when renamed, and loses it when it moves to Home.
      assert.equal((await move("Work/plan.md", "Work/plans/plan.md")).status, 200);
      assert.deepEqual(await (await fetch(`${s.base}/api/order?mode=work`)).json(), { pinned: ["plans/plan.md"], order: ["other.md"] });
      assert.equal((await move("Work/other.md", "Home/other.md")).status, 200);
      assert.deepEqual(await (await fetch(`${s.base}/api/order?mode=work`)).json(), { pinned: ["plans/plan.md"], order: [] });
    } finally {
      await s.close();
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test("find and replace in files: per mode, options, replace through the normal save", async () => {
    const s = await start();
    const H = { "Content-Type": "application/json", "X-Notes-App": "1" };
    try {
      for (const [p, t] of [["Work/a.py", "pin = 4\nread_pin(pin)\n"], ["Work/b.md", "# B\n\nThe PIN is set.\n"], ["Home/c.md", "# C\n\npin here too\n"]] as const) {
        fs.mkdirSync(path.dirname(path.join(s.dir, p)), { recursive: true });
        fs.writeFileSync(path.join(s.dir, p), t);
      }
      await fetch(`${s.base}/api/notes`);
      const grep = async (q: string, extra = "") => (await fetch(`${s.base}/api/grep?in=work&q=${encodeURIComponent(q)}${extra}`)).json();
      const all = await grep("pin");
      assert.deepEqual(all.files.map((f: { path: string }) => f.path).sort(), ["Work/a.py", "Work/b.md"], "Work only");
      assert.equal(all.total, 4);
      assert.equal((await grep("pin", "&case=1")).total, 3);
      assert.equal((await grep("pin", "&word=1")).total, 3, "not read_pin");
      assert.equal((await grep("read_\\w+", "&regex=1")).total, 1);
      assert.equal((await fetch(`${s.base}/api/grep?in=work&q=(&regex=1`)).status, 400);
      assert.equal((await fetch(`${s.base}/api/grep?in=elsewhere&q=x`)).status, 400);
      // ^ and $ work per line; a match on the last line of a file without a final newline counts.
      assert.equal((await grep("^read_pin\\(pin\\)$", "&regex=1")).total, 1);

      // Over 2,000 matches: always the first ones by path, however the parallel reads finish.
      fs.mkdirSync(path.join(s.dir, "Work", "many"), { recursive: true });
      for (let i = 0; i < 25; i++) fs.writeFileSync(path.join(s.dir, "Work", "many", `f${String(i).padStart(2, "0")}.txt`), "zap\n".repeat(150));
      await fetch(`${s.base}/api/notes`);
      for (let run = 0; run < 3; run++) {
        const capped = await grep("zap");
        assert.equal(capped.total, 2000);
        assert.equal(capped.truncated, true);
        assert.deepEqual(
          capped.files.map((f: { path: string; matches: unknown[] }) => `${f.path}:${f.matches.length}`),
          [...Array.from({ length: 13 }, (_, i) => `Work/many/f${String(i).padStart(2, "0")}.txt:150`), "Work/many/f13.txt:50"],
        );
      }
      for (let i = 0; i < 25; i++) fs.unlinkSync(path.join(s.dir, "Work", "many", `f${String(i).padStart(2, "0")}.txt`));
      await fetch(`${s.base}/api/notes`);

      const rep = await fetch(`${s.base}/api/replace`, { method: "POST", headers: H, body: JSON.stringify({ in: "work", q: "pin", replace: "gpio", word: true, case: true }) });
      assert.equal(rep.status, 200);
      const out = await rep.json();
      assert.equal(out.total, 2);
      assert.equal(fs.readFileSync(path.join(s.dir, "Work/a.py"), "utf8"), "gpio = 4\nread_pin(gpio)\n");
      assert.equal(fs.readFileSync(path.join(s.dir, "Work/b.md"), "utf8"), "# B\n\nThe PIN is set.\n", "case kept it");
      assert.equal(fs.readFileSync(path.join(s.dir, "Home/c.md"), "utf8"), "# C\n\npin here too\n", "other mode untouched");
      assert.ok(s.saved.flat().includes("Work/a.py"), "goes to sync like any save");
      // Only the files asked for.
      const only = await (await fetch(`${s.base}/api/replace`, { method: "POST", headers: H, body: JSON.stringify({ in: "work", q: "the", replace: "A", paths: ["Work/b.md"] }) })).json();
      assert.deepEqual(only.changed, [{ path: "Work/b.md", count: 1 }]);
    } finally {
      await s.close();
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test("outside folders: @id paths read, save and create; no delete; refused when not local", async () => {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), "notes-proj-"));
    fs.writeFileSync(path.join(proj, "main.py"), "print(1)\n");
    const outside = new OutsideFolders({ machineName: "t", notesRoot: () => null, onEvent: () => undefined, onChange: () => undefined });
    const s = await start(undefined, { outside });
    const H = { "Content-Type": "application/json", "X-Notes-App": "1" };
    try {
      const add = await fetch(`${s.base}/api/outside`, { method: "POST", headers: H, body: JSON.stringify({ path: proj }) });
      assert.equal(add.status, 201);
      const { id } = await add.json();
      assert.equal((await fetch(`${s.base}/api/outside`, { method: "POST", headers: H, body: JSON.stringify({ path: "not/absolute" }) })).status, 400);
      const files = await (await fetch(`${s.base}/api/outside/files?id=${id}`)).json();
      assert.deepEqual(files.map((f: { path: string }) => f.path), [`@${id}/main.py`]);
      const p = encodeURIComponent(`@${id}/main.py`);
      const read = await (await fetch(`${s.base}/api/note?path=${p}`)).json();
      assert.equal(read.path, `@${id}/main.py`);
      assert.equal(read.text, "print(1)\n");
      const save = await fetch(`${s.base}/api/note`, { method: "PUT", headers: H, body: JSON.stringify({ path: `@${id}/main.py`, text: "print(2)\n", baseHash: read.hash }) });
      assert.equal(save.status, 200);
      assert.equal(fs.readFileSync(path.join(proj, "main.py"), "utf8"), "print(2)\n");
      assert.deepEqual(s.saved.flat().filter((x) => x.includes("main.py")), [], "outside saves don't trigger a notes sync");
      const made = await fetch(`${s.base}/api/files`, { method: "POST", headers: H, body: JSON.stringify({ path: `@${id}/lib/util.py` }) });
      assert.equal(made.status, 201);
      assert.equal(fs.existsSync(path.join(proj, "lib", "util.py")), true);
      assert.equal((await fetch(`${s.base}/api/note?path=${p}`, { method: "DELETE", headers: H })).status, 400, "no deleting outside");
      assert.deepEqual(await (await fetch(`${s.base}/api/backlinks?path=${p}`)).json(), []);
      assert.equal((await fetch(`${s.base}/api/note?path=${encodeURIComponent(`@${id}/../escape.py`)}`)).status, 400);
      assert.equal((await fetch(`${s.base}/api/note?path=${encodeURIComponent("@00000000/x.py")}`)).status, 400, "unknown folder");
      // Moves stay inside the outside folder.
      const mv = (from: string, to: string) => fetch(`${s.base}/api/move`, { method: "POST", headers: H, body: JSON.stringify({ from, to }) });
      assert.equal((await mv(`@${id}/lib/util.py`, `@${id}/lib/helpers.py`)).status, 200);
      assert.ok(fs.existsSync(path.join(proj, "lib", "helpers.py")));
      assert.equal((await mv(`@${id}/lib/helpers.py`, "Home/helpers.py")).status, 400, "not out of the outside folder");
      // The in-app folder chooser: folder names only, hidden ones left out.
      fs.mkdirSync(path.join(proj, ".hidden"));
      const b = await (await fetch(`${s.base}/api/outside/browse?path=${encodeURIComponent(proj)}`)).json();
      assert.equal(b.path, proj);
      assert.deepEqual(b.dirs, ["lib"]);
      assert.equal(b.parent, path.dirname(proj));
      assert.ok(b.places.some((pl: { name: string }) => pl.name === "Home"));
      const home = await (await fetch(`${s.base}/api/outside/browse`)).json();
      assert.equal(home.path, os.homedir());
      assert.equal((await fetch(`${s.base}/api/outside/browse?path=${encodeURIComponent(path.join(proj, "main.py"))}`)).status, 400, "a file isn't a folder");
    } finally {
      outside.stopAll();
      await s.close();
      fs.rmSync(s.dir, { recursive: true, force: true });
    }

    // Reachable from other machines (Pi, Tailscale): outside folders don't exist.
    const exposed = await start(undefined, { outside: null });
    try {
      assert.equal((await fetch(`${exposed.base}/api/outside`)).status, 403);
      assert.equal((await fetch(`${exposed.base}/api/outside/browse?path=/`)).status, 403, "never lists the disk to other machines");
      assert.equal((await fetch(`${exposed.base}/api/note?path=${encodeURIComponent("@ab12cd34/x.py")}`)).status, 403);
    } finally {
      await exposed.close();
      fs.rmSync(exposed.dir, { recursive: true, force: true });
      fs.rmSync(proj, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("HTTP API: terminal", () => {
  const H = { "Content-Type": "application/json", "X-Notes-App": "1" };
  const node = { id: "node", label: "Node", command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] };

  /** Status line of a WebSocket upgrade attempt. */
  function upgrade(base: string, pathAndQuery: string, host?: string): Promise<string> {
    const u = new URL(base);
    return new Promise((resolve) => {
      const req = http.request({
        host: u.hostname,
        port: u.port,
        path: pathAndQuery,
        headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", ...(host ? { Host: host } : {}) },
      });
      req.on("upgrade", (res, socket) => {
        socket.destroy();
        resolve(String(res.statusCode));
      });
      req.on("response", (res) => resolve(String(res.statusCode)));
      req.on("error", (e) => resolve(e.message));
      req.end();
    });
  }

  test("refused when other machines can reach the server", async () => {
    const s = await start(undefined, { terminals: null });
    try {
      assert.equal((await fetch(`${s.base}/api/terminal`)).status, 403);
      assert.equal((await fetch(`${s.base}/api/terminal`, { method: "POST", headers: H, body: "{}" })).status, 403);
      assert.equal(await upgrade(s.base, "/api/terminal/socket?id=x&ticket=y"), "403");
    } finally {
      await s.close();
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test("create needs the app header; the socket needs a ticket and an allowed Host", async () => {
    const terms = new Terminals({ ptyHelper: null, shells: () => [node] });
    const s = await start(undefined, { terminals: terms });
    try {
      const list = await (await fetch(`${s.base}/api/terminal`)).json();
      assert.deepEqual(list, { shells: [{ id: "node", label: "Node" }], sessions: [] });
      assert.equal((await fetch(`${s.base}/api/terminal`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 403, "CSRF header required");
      const created = await fetch(`${s.base}/api/terminal`, { method: "POST", headers: H, body: JSON.stringify({ shell: "node", cols: 80, rows: 24 }) });
      assert.equal(created.status, 201);
      const { id } = await created.json();
      assert.equal(await upgrade(s.base, `/api/terminal/socket?id=${id}&ticket=wrong`), "403");
      const { ticket } = await (await fetch(`${s.base}/api/terminal/ticket`, { method: "POST", headers: H, body: JSON.stringify({ id }) })).json();
      assert.equal(await upgrade(s.base, `/api/terminal/socket?id=${id}&ticket=${ticket}`, "evil.example"), "421", "DNS rebinding: wrong Host");
      assert.equal(await upgrade(s.base, `/api/terminal/socket?id=${id}&ticket=${ticket}`), "101");
      assert.equal(await upgrade(s.base, `/api/terminal/socket?id=${id}&ticket=${ticket}`), "403", "tickets are single use");
      assert.equal((await fetch(`${s.base}/api/terminal/ticket`, { method: "POST", headers: H, body: JSON.stringify({ id: "nope" }) })).status, 404);
      assert.equal((await fetch(`${s.base}/api/terminal?id=${id}`, { method: "DELETE", headers: H })).status, 200);
      assert.deepEqual((await (await fetch(`${s.base}/api/terminal`)).json()).sessions, []);
    } finally {
      terms.stopAll();
      await s.close();
      // The shell (started in the notes folder) takes a moment to end.
      for (let i = 0; ; i++) {
        try {
          fs.rmSync(s.dir, { recursive: true, force: true });
          break;
        } catch (err) {
          if (i > 50) throw err;
          await new Promise((r) => setTimeout(r, 100));
        }
      }
    }
  });
});

describe("HTTP API: RemoteVnV test runs", () => {
  const H = { "Content-Type": "application/json", "X-Notes-App": "1" };
  const TEST = "Work/pyIntegrationTestFramework/tests/test_pcm.py";

  test("refused when other machines can reach the server (runs happen in the terminal)", async () => {
    const s = await start(undefined, { terminals: null });
    try {
      assert.equal((await fetch(`${s.base}/api/testrun?path=${encodeURIComponent(TEST)}`)).status, 403);
      assert.equal((await fetch(`${s.base}/api/testrun`, { method: "POST", headers: H, body: JSON.stringify({ path: TEST, product: "REMAL", test: "test_one" }) })).status, 403);
    } finally {
      await s.close();
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test("where a run would start, what it needs, and a run started in a terminal session", async (t) => {
    if (process.platform === "win32" || !fs.existsSync("/bin/sh")) return t.skip("needs /bin/sh");
    const terms = new Terminals({ ptyHelper: null, shells: () => [{ id: "sh", label: "sh", command: "/bin/sh", args: [] }] });
    const s = await start(undefined, { terminals: terms });
    try {
      fs.mkdirSync(`${s.dir}/Work/pyIntegrationTestFramework/tests`, { recursive: true });
      fs.mkdirSync(`${s.dir}/Work/pyIntegrationTestFramework/tools`, { recursive: true });
      fs.writeFileSync(`${s.dir}/${TEST}`, "def test_one():\n    pass\n");
      const post = (body: unknown, headers: Record<string, string> = H) => fetch(`${s.base}/api/testrun`, { method: "POST", headers, body: JSON.stringify(body) });

      // No script yet: the info says so, and a run is refused with where it looked.
      const before = await (await fetch(`${s.base}/api/testrun?path=${encodeURIComponent(TEST)}&script=`)).json();
      assert.deepEqual(before, { cwd: s.dir, script: null });
      const refused = await post({ path: TEST, script: "", product: "REMAL", test: "test_one", flags: "" });
      assert.equal(refused.status, 400);
      assert.match((await refused.json()).error, /RemoteVnV\.sh wasn't found/);

      fs.writeFileSync(`${s.dir}/Work/pyIntegrationTestFramework/tools/RemoteVnV.sh`, 'echo "ran:$*"\nexit 4\n');
      const info = await (await fetch(`${s.base}/api/testrun?path=${encodeURIComponent(TEST)}&script=`)).json();
      assert.deepEqual(info, { cwd: s.dir, script: "./Work/pyIntegrationTestFramework/tools/RemoteVnV.sh" });
      const named = await (await fetch(`${s.base}/api/testrun?path=${encodeURIComponent(TEST)}&script=${encodeURIComponent("pyIntegrationTestFramework/tools/RemoteVnV.sh")}`)).json();
      assert.equal(named.script, "./Work/pyIntegrationTestFramework/tools/RemoteVnV.sh", "the Settings location, by the end of its path");

      assert.equal((await post({ path: TEST, product: "REMAL", test: "test_one" }, { "Content-Type": "application/json" })).status, 403, "CSRF header required");
      assert.equal((await post({ path: TEST, product: "", test: "test_one" })).status, 400, "a product is needed");
      assert.equal((await post({ path: TEST, product: "REMAL", test: "" })).status, 400, "a test is needed");
      assert.equal((await post({ path: TEST, product: "REMAL", test: "test_one", flags: "-l\nrm -rf x" })).status, 400, "one line each");
      assert.equal((await post({ path: "../outside.py", product: "REMAL", test: "test_one" })).status, 400, "a path outside the notes folder");
      assert.deepEqual((await (await fetch(`${s.base}/api/terminal`)).json()).sessions, [], "nothing was started by the refused ones");

      const started = await post({ path: TEST, script: "", product: "REMAL", test: "test_one", flags: "-l -i0", cols: 80, rows: 24 });
      assert.equal(started.status, 201);
      const run = await started.json();
      assert.equal(run.command, "bash ./Work/pyIntegrationTestFramework/tools/RemoteVnV.sh REMAL test_one -l -i0");
      assert.equal(run.label, "rv test_one");
      assert.equal(run.run, true);
      const deadline = Date.now() + 10_000;
      let sessions: { id: string; exited: number | null; run?: boolean }[] = [];
      while (Date.now() < deadline) {
        sessions = (await (await fetch(`${s.base}/api/terminal`)).json()).sessions;
        if (sessions[0]?.exited !== null) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.deepEqual(sessions, [{ id: run.id, label: "rv test_one", exited: 4, run: true }], "it ran, and ended with the script's exit code");
    } finally {
      terms.stopAll();
      await s.close();
      fs.rmSync(s.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });
});

describe("HTTP API: music", () => {
  test("refused when other machines can reach the server", async () => {
    const s = await start(undefined, { music: null });
    try {
      for (const u of ["/api/music", "/api/music/file?id=x", "/api/music/cover?id=x"]) assert.equal((await fetch(s.base + u)).status, 403, u);
      for (const u of ["/api/music/hide", "/api/music/unhide"]) assert.equal((await fetch(s.base + u, { method: "POST", headers: { "Content-Type": "application/json", "X-Notes-App": "1" }, body: JSON.stringify({ ids: ["x"] }) })).status, 403, u);
      assert.equal((await fetch(`${s.base}/api/music/tags`, { method: "POST", headers: { "Content-Type": "application/json", "X-Notes-App": "1" }, body: "{}" })).status, 403);
    } finally {
      await s.close();
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test("genres: refused when exposed; read, set (with the app header), ETag and 304, the event, no notes folder", async () => {
    const n = await start(undefined, { musicGenres: null });
    const files: Record<string, string> = {};
    const genres = new MusicGenres({ writeDelay: 5, onChange: (version) => s.app.broadcast({ type: "music-genres", version }) });
    const s = await start(undefined, { musicGenres: genres });
    const H = { "Content-Type": "application/json", "X-Notes-App": "1" };
    try {
      assert.equal((await fetch(`${n.base}/api/music/genres`)).status, 403);
      assert.equal((await fetch(`${n.base}/api/music/genres`, { method: "PUT", headers: H, body: JSON.stringify({ artists: { A: ["Rock"] } }) })).status, 403);

      // No notes folder yet: nothing, and nothing can be set.
      let r = await fetch(`${s.base}/api/music/genres`);
      assert.equal(r.status, 200);
      assert.deepEqual((await r.json()).available, false);
      assert.equal((await fetch(`${s.base}/api/music/genres`, { method: "PUT", headers: H, body: JSON.stringify({ artists: { A: ["Rock"] } }) })).status, 409);

      await genres.setRepo({ name: "t.json", synced: false, readAll: async () => Object.entries(files).map(([name, text]) => ({ name, text })), write: async (t) => void (files["t.json"] = t) });
      r = await fetch(`${s.base}/api/music/genres`);
      const etag = r.headers.get("etag")!;
      assert.match(etag, /^"genres-\d+"$/);
      assert.deepEqual(await r.json(), { version: Number(etag.slice(8, -1)), available: true, synced: false, artists: {} });
      assert.equal((await fetch(`${s.base}/api/music/genres`, { headers: { "If-None-Match": etag } })).status, 304);

      // A change needs the app's header (another site can't make one).
      assert.equal((await fetch(`${s.base}/api/music/genres`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ artists: { A: ["Rock"] } }) })).status, 403);
      assert.equal((await fetch(`${s.base}/api/music/genres`, { method: "PUT", headers: H, body: JSON.stringify({ artists: "Rock" }) })).status, 400);
      const got: string[] = [];
      const req = http.get({ host: "127.0.0.1", port: new URL(s.base).port, path: "/api/events" }, (res) => {
        res.setEncoding("utf8").on("data", (c: string) => {
          for (const line of c.split("\n")) if (line.startsWith("data: ")) got.push(JSON.parse(line.slice(6)).type);
        });
      });
      await new Promise((r) => setTimeout(r, 100));
      r = await fetch(`${s.base}/api/music/genres`, { method: "PUT", headers: H, body: JSON.stringify({ artists: { Radiohead: ["Rock", "rock", "Alt rock"] } }) });
      assert.equal(r.status, 200);
      const body = await r.json();
      assert.deepEqual(body.artists, { Radiohead: ["Rock", "Alt rock"] });
      await new Promise((r) => setTimeout(r, 100));
      req.destroy();
      assert.ok(got.includes("music-genres"), "the music-genres event");
      assert.notEqual((await fetch(`${s.base}/api/music/genres`, { headers: { "If-None-Match": etag } })).status, 304, "a new version");
      await genres.stop();
      assert.ok(files["t.json"].includes("Radiohead"), "written to this computer's file");
    } finally {
      await n.close();
      await s.close();
      fs.rmSync(n.dir, { recursive: true, force: true });
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test("system-wide keys: a window claims them (music commands only); a key press goes to that window alone; closing it releases them", async () => {
    const claims: unknown[][] = [];
    const released: string[] = [];
    const gk = {
      available: true,
      claim: async (...args: unknown[]) => {
        claims.push(args);
        return { active: true, taken: ["musicNext"], unsupported: [] };
      },
      release: (c: string) => void released.push(c),
    } as unknown as GlobalKeys;
    const cache = path.join(os.tmpdir(), `notes-music-keys-${process.pid}.json`);
    const s = await start(undefined, { music: new MusicLibrary({ cacheFile: cache }), globalKeys: gk });
    const H = { "Content-Type": "application/json", "X-Notes-App": "1" };
    const post = (body: unknown) => fetch(`${s.base}/api/music/keys`, { method: "POST", headers: H, body: JSON.stringify(body) });
    // Two windows listening; only one will get the key.
    const listen = (client: string) => {
      const got: string[] = [];
      const req = http.get({ host: "127.0.0.1", port: new URL(s.base).port, path: `/api/events?client=${client}` }, (res) => {
        res.setEncoding("utf8").on("data", (c: string) => {
          for (const line of c.split("\n")) if (line.startsWith("data: ")) got.push(JSON.parse(line.slice(6)).type);
        });
      });
      return { got, req };
    };
    const a = listen("window-aaaa");
    const b = listen("window-bbbb");
    try {
      assert.equal((await post({ keys: {} })).status, 400, "needs a window id");
      const r = await (await post({ client: "window-aaaa", keys: { musicPlay: "F8", musicNext: "F9", zoomIn: "F2" }, playing: true, used: true })).json();
      assert.deepEqual(r, { available: true, active: true, taken: ["musicNext"], unsupported: [] });
      assert.deepEqual(claims[0], ["window-aaaa", { musicPlay: "F8", musicNext: "F9" }, true, true], "other commands are dropped");
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(s.app.sendTo("window-aaaa", { type: "music-key", command: "musicPlay" }), true);
      assert.equal(s.app.sendTo("window-nobody", { type: "music-key", command: "musicPlay" }), false);
      await new Promise((r) => setTimeout(r, 100));
      assert.ok(a.got.includes("music-key"));
      assert.ok(!b.got.includes("music-key"), "the other window doesn't get it");
      a.req.destroy();
      await new Promise((r) => setTimeout(r, 200));
      assert.deepEqual(released, ["window-aaaa"]);
    } finally {
      a.req.destroy();
      b.req.destroy();
      await s.close();
      fs.rmSync(s.dir, { recursive: true, force: true });
      fs.rmSync(cache, { force: true });
    }
  });

  test("system volume: a playing window asks for it to be watched; changes reach every window; a closed window stops it", async () => {
    let now = { level: 0.5, muted: false };
    let s: Awaited<ReturnType<typeof start>> | null = null;
    const sv = new SystemVolume({ readers: [async () => now], interval: 10, onChange: (silent) => s!.app.broadcast({ type: "system-volume", silent }) });
    s = await start(undefined, { systemVolume: sv });
    const n = await start(undefined, { systemVolume: null });
    const H = { "Content-Type": "application/json", "X-Notes-App": "1" };
    const post = (base: string, body: unknown) => fetch(`${base}/api/system-volume`, { method: "POST", headers: H, body: JSON.stringify(body) });
    const got: boolean[] = [];
    const req = http.get({ host: "127.0.0.1", port: new URL(s.base).port, path: `/api/events?client=window-aaaa` }, (res) => {
      res.setEncoding("utf8").on("data", (c: string) => {
        for (const line of c.split("\n")) {
          if (!line.startsWith("data: ")) continue;
          const ev = JSON.parse(line.slice(6));
          if (ev.type === "system-volume") got.push(ev.silent);
        }
      });
    });
    try {
      assert.equal((await post(s.base, { watch: true })).status, 400, "needs a window id");
      assert.equal((await post(n.base, { client: "window-aaaa", watch: true })).status, 403, "refused over the network");
      await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual(await (await post(s.base, { client: "window-aaaa", watch: true })).json(), { available: true, silent: null });
      await new Promise((r) => setTimeout(r, 60));
      now = { level: 0.5, muted: true };
      await new Promise((r) => setTimeout(r, 60));
      assert.deepEqual(got, [false, true]);
      req.destroy();
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(sv.silent, null, "the window closed: no longer watched");
    } finally {
      req.destroy();
      sv.stop();
      await s.close();
      await n.close();
      fs.rmSync(s.dir, { recursive: true, force: true });
      fs.rmSync(n.dir, { recursive: true, force: true });
    }
  });

  test("system-wide keys: not available without the helper; refused over the network", async () => {
    const H = { "Content-Type": "application/json", "X-Notes-App": "1" };
    const cache = path.join(os.tmpdir(), `notes-music-keys2-${process.pid}.json`);
    const s = await start(undefined, { music: new MusicLibrary({ cacheFile: cache }) });
    const n = await start(undefined, { music: null });
    try {
      const r = await (await fetch(`${s.base}/api/music/keys`, { method: "POST", headers: H, body: JSON.stringify({ client: "window-aaaa", keys: { musicPlay: "F8" } }) })).json();
      assert.equal(r.available, false);
      assert.equal((await fetch(`${n.base}/api/music/keys`, { method: "POST", headers: H, body: JSON.stringify({ client: "window-aaaa", keys: {} }) })).status, 403);
    } finally {
      await s.close();
      await n.close();
      fs.rmSync(s.dir, { recursive: true, force: true });
      fs.rmSync(n.dir, { recursive: true, force: true });
      fs.rmSync(cache, { force: true });
    }
  });

  test("library, streaming with Range (seeking), covers", async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "notes-music-http-"));
    fs.mkdirSync(path.join(folder, "Lab"));
    const song = wav(1, { title: "Beep", artist: "Lab", album: "Tests" });
    fs.writeFileSync(path.join(folder, "Lab", "beep.wav"), song);
    fs.writeFileSync(path.join(folder, "Lab", "folder.png"), PNG);
    const music = new MusicLibrary({ cacheFile: folder + "-cache.json" });
    music.setFolder(folder);
    await music.idle();
    const s = await start(undefined, { music });
    try {
      const first = await fetch(`${s.base}/api/music`);
      const lib = await first.json();
      assert.equal(lib.tracks.length, 1);
      assert.deepEqual(lib.folders, [path.resolve(folder)]);
      // Unchanged since the page's copy: 304, nothing sent.
      const etag = first.headers.get("etag")!;
      assert.equal(etag, `"music-${lib.version}"`);
      assert.equal((await fetch(`${s.base}/api/music`, { headers: { "If-None-Match": etag } })).status, 304);
      const id = lib.tracks[0].id;
      assert.equal(lib.tracks[0].title, "Beep");
      const whole = await fetch(`${s.base}/api/music/file?id=${id}`);
      assert.equal(whole.status, 200);
      assert.equal(whole.headers.get("content-type"), "audio/wav");
      assert.equal(whole.headers.get("accept-ranges"), "bytes");
      assert.equal((await whole.arrayBuffer()).byteLength, song.length);
      const part = await fetch(`${s.base}/api/music/file?id=${id}`, { headers: { Range: "bytes=100-199" } });
      assert.equal(part.status, 206);
      assert.equal(part.headers.get("content-range"), `bytes 100-199/${song.length}`);
      assert.deepEqual(Buffer.from(await part.arrayBuffer()), song.subarray(100, 200));
      const tail = await fetch(`${s.base}/api/music/file?id=${id}`, { headers: { Range: "bytes=-10" } });
      assert.deepEqual(Buffer.from(await tail.arrayBuffer()), song.subarray(song.length - 10));
      const open = await fetch(`${s.base}/api/music/file?id=${id}`, { headers: { Range: `bytes=${song.length - 5}-` } });
      assert.equal((await open.arrayBuffer()).byteLength, 5);
      assert.equal((await fetch(`${s.base}/api/music/file?id=${id}`, { headers: { Range: `bytes=${song.length + 5}-` } })).status, 416);
      assert.equal((await fetch(`${s.base}/api/music/file?id=nope`)).status, 404);
      // HEAD is a read like GET (a media element can't add the app's header): the size and type, no body.
      const head = await fetch(`${s.base}/api/music/file?id=${id}`, { method: "HEAD" });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get("content-length"), String(song.length));
      assert.equal(head.headers.get("content-type"), "audio/wav");
      assert.equal((await head.arrayBuffer()).byteLength, 0);
      // …and only where a route says so: it never reaches one that changes something.
      assert.equal((await fetch(`${s.base}/api/music/rescan`, { method: "HEAD" })).status, 404);
      assert.equal((await fetch(`${s.base}/api/music`, { method: "HEAD" })).status, 404);
      const cover = await fetch(`${s.base}/api/music/cover?id=${id}`);
      assert.equal(cover.headers.get("content-type"), "image/png");
      assert.deepEqual(Buffer.from(await cover.arrayBuffer()), PNG);
      // An hour without a token in the address; for good with one (the library's coverVersion, which changes when pictures may have).
      assert.equal(cover.headers.get("cache-control"), "private, max-age=3600");
      const kept = await fetch(`${s.base}/api/music/cover?id=${id}&v=${music.coverVersion.toString(36)}`);
      assert.equal(kept.headers.get("cache-control"), "private, max-age=31536000, immutable");
      assert.deepEqual(Buffer.from(await kept.arrayBuffer()), PNG);
      assert.equal((await fetch(`${s.base}/api/music/rescan`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 403, "CSRF header required");
      assert.equal((await fetch(`${s.base}/api/music/rescan`, { method: "POST", headers: { "Content-Type": "application/json", "X-Notes-App": "1" }, body: "{}" })).status, 200);
      await music.idle();
      // Editing tags writes into the file.
      const tag = (body: unknown, headers: Record<string, string> = { "Content-Type": "application/json", "X-Notes-App": "1" }) => fetch(`${s.base}/api/music/tags`, { method: "POST", headers, body: JSON.stringify(body) });
      assert.equal((await tag({ edits: [{ id, tags: { artist: "X" } }] }, { "Content-Type": "application/json" })).status, 403, "CSRF header required");
      assert.equal((await tag({ edits: [] })).status, 400);
      const edited = await (await tag({ edits: [{ id, tags: { artist: "Renamed" } }, { id, tags: { year: -3 } }] })).json();
      assert.equal(edited.tracks[0].artist, "Renamed");
      assert.match(edited.failed[0].error, /year/);
      assert.equal((await (await fetch(`${s.base}/api/music`)).json()).tracks[0].artist, "Renamed");
      assert.ok(fs.readFileSync(path.join(folder, "Lab", "beep.wav")).includes("Renamed"));
      // Hiding a song (a duplicate): it leaves the library, the file stays; unhide brings it back.
      const post = (u: string, body: unknown, headers: Record<string, string> = { "Content-Type": "application/json", "X-Notes-App": "1" }) => fetch(`${s.base}${u}`, { method: "POST", headers, body: JSON.stringify(body) });
      assert.equal((await post("/api/music/hide", { ids: [id] }, { "Content-Type": "application/json" })).status, 403, "CSRF header required");
      assert.equal((await post("/api/music/hide", { ids: [] })).status, 400);
      assert.equal((await post("/api/music/hide", { ids: [3] })).status, 400);
      const hid = await (await post("/api/music/hide", { ids: [id, "nope"] })).json();
      assert.equal(hid.hidden, 1);
      const after = await (await fetch(`${s.base}/api/music`)).json();
      assert.equal(after.hidden, 1);
      assert.equal(after.tracks.some((t: { id: string }) => t.id === id), false);
      assert.equal((await fetch(`${s.base}/api/music/file?id=${id}`)).status, 404, "a hidden song isn't served");
      assert.ok(fs.existsSync(path.join(folder, "Lab", "beep.wav")), "the file stays");
      assert.equal((await (await post("/api/music/unhide", {})).json()).hidden, 0);
      assert.equal((await (await fetch(`${s.base}/api/music`)).json()).tracks.some((t: { id: string }) => t.id === id), true);
    } finally {
      await s.close();
      fs.rmSync(s.dir, { recursive: true, force: true });
      fs.rmSync(folder, { recursive: true, force: true });
      fs.rmSync(folder + "-cache.json", { force: true });
      fs.rmSync(folder + "-cache.hidden.json", { force: true });
    }
  });
});

describe("HTTP API: Jama previews", () => {
  const H = { "Content-Type": "application/json", "X-Notes-App": "1" };

  test("item lookups, not found, not set up; the test button never sends the saved secret elsewhere", async () => {
    const fake = await startFakeJama();
    let secret: string | null = CLIENT_SECRET;
    const jama = new JamaClient({ creds: async () => ({ url: fake.url, clientId: CLIENT_ID, secret }) });
    const s = await start(undefined, { jama, jamaUrl: fake.url });
    try {
      const ok = await fetch(`${s.base}/api/jama/item?id=PROJ-REQ-123`, { headers: H });
      assert.equal(ok.status, 200);
      const item = await ok.json();
      assert.equal(item.name, "Brake light turns on within 100 ms");
      assert.equal(item.type, "Requirement");
      assert.equal((await fetch(`${s.base}/api/jama/item?id=PROJ-REQ-999`, { headers: H })).status, 404);
      assert.equal((await fetch(`${s.base}/api/jama/item?id=nonsense`, { headers: H })).status, 400);
      // Another site's page (no header) can't make this computer look things up in Jama.
      const lookups = fake.stats.items;
      assert.equal((await fetch(`${s.base}/api/jama/item?id=PROJ-REQ-124`)).status, 403);
      assert.equal(fake.stats.items, lookups);

      const t = await fetch(`${s.base}/api/jama/test`, { method: "POST", headers: H, body: "{}" });
      assert.equal(t.status, 200);
      assert.equal((await t.json()).message, "Connected to Jama.");
      // Another address with no secret typed: refused before anything is sent.
      const tokenCalls = fake.stats.token;
      const elsewhere = await fetch(`${s.base}/api/jama/test`, { method: "POST", headers: H, body: JSON.stringify({ url: "https://evil.example.com" }) });
      assert.equal(elsewhere.status, 400);
      assert.match((await elsewhere.json()).error, /secret again/);
      assert.equal(fake.stats.token, tokenCalls);
      // Without X-Notes-App (another web page): refused like every change.
      assert.equal((await fetch(`${s.base}/api/jama/test`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 403);

      secret = null;
      jama.reset();
      const notSet = await fetch(`${s.base}/api/jama/item?id=PROJ-REQ-123`, { headers: H });
      assert.equal(notSet.status, 409);
    } finally {
      await s.close();
      await fake.close();
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });
});

describe("HTTP API: Jama reader", () => {
  const APP = { "X-Notes-App": "1" };

  test("a whole item, its lists, a search and a picture; only for the app's own page", async () => {
    const fake = await startFakeJama();
    let secret: string | null = CLIENT_SECRET;
    const jama = new JamaClient({ creds: async () => ({ url: fake.url, clientId: CLIENT_ID, secret }), rate: 100_000, burst: 100_000 });
    let keep: string | null = null;
    const jamaReader = new JamaReader({ client: jama, cacheDir: () => keep });
    const s = await start(undefined, { jama, jamaReader, jamaUrl: fake.url });
    const get = (pathAndQuery: string, headers: Record<string, string> = APP) => fetch(`${s.base}${pathAndQuery}`, { headers });
    try {
      const view = await get("/api/jama/view?id=PROJ-REQ-123");
      assert.equal(view.status, 200);
      const item = await view.json();
      assert.equal(item.jamaId, 101);
      assert.equal(item.status, "Approved");
      assert.equal(item.fields[0].label, "Priority");
      assert.equal((await (await get("/api/jama/view?id=101")).json()).hash, item.hash);
      assert.equal((await (await get("/api/jama/view?id=101&fresh=1")).json()).hash, item.hash);
      assert.equal((await get("/api/jama/view?id=PROJ-REQ-999")).status, 404);
      assert.equal((await get("/api/jama/view?id=nonsense")).status, 400);
      assert.equal((await get("/api/jama/view")).status, 400);

      const up = await (await get("/api/jama/list?id=101&kind=upstream")).json();
      assert.deepEqual(up.items.map((i: { documentKey: string; relation: string }) => [i.documentKey, i.relation]), [["PROJ-SYS-12", "Derived from"]]);
      const path = await (await get("/api/jama/list?id=101&kind=path")).json();
      assert.deepEqual(path.items.map((i: { name: string }) => i.name), ["System requirements", "Lighting"]);
      const page2 = await (await get("/api/jama/list?id=92&kind=children&startAt=50")).json();
      assert.deepEqual([page2.items.length, page2.total, page2.startAt], [10, 60, 50]);
      const projects = await (await get("/api/jama/list?kind=projects")).json();
      assert.deepEqual(projects.items.map((i: { name: string }) => i.name), ["Archive", "Brakes", "Steering"]);
      const top = await (await get("/api/jama/list?id=7&kind=roots")).json();
      assert.equal(top.items[0].documentKey, "PROJ-SET-1");
      assert.equal((await get("/api/jama/list?kind=roots")).status, 400);
      assert.equal((await get("/api/jama/list?id=101&kind=sideways")).status, 400);
      assert.equal((await get("/api/jama/list?kind=children")).status, 400);
      assert.equal((await get("/api/jama/list?id=abc&kind=children")).status, 400);
      assert.equal((await get("/api/jama/list?id=101&kind=children&startAt=x")).status, 400);

      const found = await (await get("/api/jama/search?q=lamp")).json();
      assert.equal(found.items.length, 2);
      assert.equal((await get("/api/jama/search?q=a")).status, 400);

      // Another site's page can't make this computer ask Jama for things: no header, no answer.
      const before = fake.stats.rest;
      const picture = `/api/jama/file?u=${encodeURIComponent(`${fake.url}/attachment/65/diagram.png`)}`;
      for (const route of ["/api/jama/view?id=200", "/api/jama/list?id=200&kind=children", "/api/jama/search?q=brake", picture]) {
        assert.equal((await get(route, {})).status, 403, route);
      }
      assert.equal(fake.stats.rest, before);

      // A picture: the page fetches it itself, with the header, and only gets what really is a picture from the Jama site.
      const pic = await get(picture);
      assert.equal(pic.status, 200);
      assert.equal(pic.headers.get("content-type"), "image/png");
      assert.equal(pic.headers.get("x-content-type-options"), "nosniff");
      assert.match(pic.headers.get("content-security-policy") ?? "", /sandbox/);
      assert.equal(pic.headers.get("cache-control"), "no-store", "nothing from Jama is to be kept on this computer: nor by the browser");
      assert.equal((await pic.arrayBuffer()).byteLength, 70);
      keep = s.dir;
      assert.equal((await get(picture)).headers.get("cache-control"), "private, max-age=86400", "kept on this computer: the browser may keep pictures a day");
      keep = null;
      assert.equal((await get(`/api/jama/file?u=${encodeURIComponent("https://evil.example.com/x.png")}`)).status, 400);
      assert.equal((await get(`/api/jama/file?u=${encodeURIComponent(`${fake.url}/attachment/66/notes.txt`)}`)).status, 415);
      assert.equal((await get("/api/jama/file")).status, 400);
      assert.equal((await (await get("/api/jama/search?q=lamp&fresh=1")).json()).items.length, 2);

      secret = null;
      jama.reset();
      jamaReader.reset();
      const notSet = await get("/api/jama/view?id=PROJ-REQ-123");
      assert.equal(notSet.status, 409);
      assert.match((await notSet.json()).error, /Settings/);
    } finally {
      await s.close();
      await fake.close();
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test("without a reader (a build that has none) the routes aren't there", async () => {
    const s = await start();
    try {
      assert.equal((await fetch(`${s.base}/api/jama/view?id=101`, { headers: APP })).status, 404);
      assert.equal((await fetch(`${s.base}/api/jama/file?u=x`, { headers: APP })).status, 404);
    } finally {
      await s.close();
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });
});

describe("HTTP API: images in notes", () => {
  test("upload (raw bytes, needs the CSRF header), then fetch with its type and a long cache", async () => {
    const s = await start();
    try {
      const img = Buffer.from("RIFF0000WEBPVP8 ", "latin1");
      const up = (headers: Record<string, string>, body: Buffer = img) =>
        fetch(`${s.base}/api/images?note=${encodeURIComponent("Work/20261128-090000-plan.md")}`, { method: "POST", headers, body: new Uint8Array(body) });
      assert.equal((await up({ "Content-Type": "image/webp" })).status, 403, "CSRF header required");
      const r = await up({ "Content-Type": "image/webp", "X-Notes-App": "1" });
      assert.equal(r.status, 201);
      const { path: p, markdown } = await r.json();
      assert.match(p, /^Work\/images\/\d{8}-\d{6}-[0-9a-f]{6}\.webp$/);
      assert.equal(markdown, `![](${p.slice("Work/".length)})`);
      const got = await fetch(`${s.base}/api/file?path=${encodeURIComponent(p)}`);
      assert.equal(got.status, 200);
      assert.equal(got.headers.get("content-type"), "image/webp");
      assert.match(got.headers.get("cache-control") ?? "", /immutable/);
      assert.deepEqual(Buffer.from(await got.arrayBuffer()), img);
      assert.equal((await up({ "Content-Type": "text/html", "X-Notes-App": "1" })).status, 400, "not an image type");
      assert.equal((await up({ "Content-Type": "image/png", "X-Notes-App": "1" }, Buffer.alloc(7 * 1024 * 1024))).status, 413);
      assert.equal((await fetch(`${s.base}/api/file?path=${encodeURIComponent("../../etc/passwd.png")}`)).status, 400);
      assert.equal((await fetch(`${s.base}/api/file?path=${encodeURIComponent("Work/x.md")}`)).status, 400, "only images");
    } finally {
      await s.close();
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });
});

test("the page's ETag covers its security headers: a copy cached under an older policy is sent again in full", async () => {
  const s = await start();
  try {
    const page = "<!doctype html><title>Notes</title>";
    fs.writeFileSync(`${s.dir}/index.html`, page);
    const r = await fetch(`${s.base}/`);
    assert.equal(r.status, 200);
    const csp = r.headers.get("content-security-policy") ?? "";
    assert.match(csp, /media-src 'self' https: http:/, "podcasts stream from their own servers");
    const etag = r.headers.get("etag")!;
    // The ETag a content-only hash gave (what a window cached before the policy changed): not a match.
    const contentOnly = `"${createHash("sha1").update(page).digest("base64url")}"`;
    assert.notEqual(etag, contentOnly);
    const stale = await fetch(`${s.base}/`, { headers: { "If-None-Match": contentOnly } });
    assert.equal(stale.status, 200);
    assert.equal(stale.headers.get("content-security-policy"), csp);
    const fresh = await fetch(`${s.base}/`, { headers: { "If-None-Match": etag } });
    assert.equal(fresh.status, 304);
    assert.equal(fresh.headers.get("content-security-policy"), csp, "a 304 carries the policy too");
  } finally {
    await s.close();
    fs.rmSync(s.dir, { recursive: true, force: true });
  }
});

test("the app's files: hashed chunks are kept for good, the rest revalidates; an unchanged file isn't read again", async () => {
  const s = await start();
  const js = "export const x = 1;\n".repeat(200); // over 1 KB: gzipped when asked
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(`${s.dir}/${rel}`), { recursive: true });
    fs.writeFileSync(`${s.dir}/${rel}`, text);
  };
  write("index.html", "<!doctype html><title>Notes</title>");
  write("app.js", js);
  write("sw.js", "// worker\n");
  write("style.css", "body{}\n");
  write("chunks/editor-C7TPOMWH.js", js);
  write("chunks/editor-C7TPOMWH.js.map", "{}");
  write("chunks/notes.js", js); // in the folder, but no hash in its name
  const realRead = fs.readFileSync;
  const reads: string[] = [];
  fs.readFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    reads.push(String(p));
    return (realRead as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof fs.readFileSync;
  const readsOf = (name: string) => reads.filter((p) => p.endsWith(name)).length;
  try {
    // Named by their content (esbuild's chunks/[name]-[hash]): the browser needn't ask again.
    for (const u of ["/chunks/editor-C7TPOMWH.js", "/chunks/editor-C7TPOMWH.js.map"]) {
      const r = await fetch(s.base + u);
      assert.equal(r.status, 200, u);
      assert.equal(r.headers.get("cache-control"), "public, max-age=31536000, immutable", u);
      assert.ok(r.headers.get("etag"), u);
    }
    // Everything whose name stays the same across builds is checked each time.
    const etags: Record<string, string> = {};
    for (const u of ["/", "/app.js", "/sw.js", "/style.css", "/chunks/notes.js"]) {
      const r = await fetch(s.base + u);
      assert.equal(r.status, 200, u);
      assert.equal(r.headers.get("cache-control"), "no-cache", u);
      etags[u] = r.headers.get("etag")!;
      await r.arrayBuffer();
    }
    assert.equal(await (await fetch(`${s.base}/app.js`)).text(), js);

    // The page's copy is current: 304, and the file isn't read (or hashed) to find that out.
    const before = readsOf("app.js");
    for (let i = 0; i < 3; i++) {
      const r = await fetch(`${s.base}/app.js`, { headers: { "If-None-Match": etags["/app.js"] } });
      assert.equal(r.status, 304);
      assert.equal(r.headers.get("etag"), etags["/app.js"]);
      assert.equal(r.headers.get("cache-control"), "no-cache");
    }
    assert.equal(readsOf("app.js"), before, "three revalidations, no read");
    // Sent whole again (gzipped): still no read, the compressed copy is kept.
    assert.equal(await (await fetch(`${s.base}/app.js`)).text(), js);
    assert.equal(readsOf("app.js"), before);

    // A new build: other bytes at the same name (here the same size, a later time) get a new ETag and are sent.
    const next = js.replace("x = 1", "x = 2");
    write("app.js", next);
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(`${s.dir}/app.js`, later, later);
    const changed = await fetch(`${s.base}/app.js`, { headers: { "If-None-Match": etags["/app.js"] } });
    assert.equal(changed.status, 200);
    assert.notEqual(changed.headers.get("etag"), etags["/app.js"]);
    assert.equal(await changed.text(), next);
    // Gone, a folder, or outside the web folder: 404 as before.
    fs.rmSync(`${s.dir}/style.css`);
    assert.equal((await fetch(`${s.base}/style.css`, { headers: { "If-None-Match": etags["/style.css"] } })).status, 404);
    assert.equal((await fetch(`${s.base}/chunks/nope-ABCDEFGH.js`)).status, 404);
    assert.equal((await fetch(`${s.base}/..%2f..%2fetc/passwd.txt`)).status, 404);
    const head = await fetch(`${s.base}/app.js`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal((await head.arrayBuffer()).byteLength, 0);
  } finally {
    fs.readFileSync = realRead;
    await s.close();
    fs.rmSync(s.dir, { recursive: true, force: true });
  }
});

describe("HTTP API: image and PDF viewer modes", () => {
  const APP = { "X-Notes-App": "1" };
  test("list a folder and send a picture or PDF (with Range); the app's header is required; nothing else is sent", async () => {
    const s = await start(undefined, { viewer: new ViewerFiles({ notesRoot: () => null }) });
    const pics = await tempDir("notes-viewer-http-");
    try {
      fs.writeFileSync(path.join(pics, "a.png"), PNG);
      fs.writeFileSync(path.join(pics, "doc.pdf"), "%PDF-1.4 0123456789");
      fs.writeFileSync(path.join(pics, "secret.txt"), "no");
      fs.mkdirSync(path.join(pics, "sub"));
      const q = encodeURIComponent;
      const list = `${s.base}/api/viewer/list?kind=images&path=${q(pics)}`;
      assert.equal((await fetch(list)).status, 403, "no header: another site's page can't list a folder");
      const l = await (await fetch(list, { headers: APP })).json();
      assert.deepEqual(l.files.map((f: { name: string }) => f.name), ["a.png"]);
      assert.deepEqual(l.dirs, ["sub"]);
      assert.equal(l.path, pics);
      assert.equal((await fetch(`${s.base}/api/viewer/list?kind=music&path=${q(pics)}`, { headers: APP })).status, 400);
      assert.equal((await fetch(`${s.base}/api/viewer/list?kind=pdf&path=${q(path.join(pics, "nope"))}`, { headers: APP })).status, 404);
      const opened = await (await fetch(`${s.base}/api/viewer/list?kind=pdf&path=${q(path.join(pics, "doc.pdf"))}`, { headers: APP })).json();
      assert.equal(opened.select, "doc.pdf");

      const file = (name: string, headers: Record<string, string> = APP) => fetch(`${s.base}/api/viewer/file?path=${q(path.join(pics, name))}`, { headers });
      assert.equal((await file("a.png", {})).status, 403, "no header: an <img> on another site can't load it");
      const png = await file("a.png");
      assert.equal(png.status, 200);
      assert.equal(png.headers.get("content-type"), "image/png");
      assert.equal(png.headers.get("x-content-type-options"), "nosniff");
      assert.deepEqual(Buffer.from(await png.arrayBuffer()), PNG);
      // pdf.js reads a PDF in ranges.
      const part = await file("doc.pdf", { ...APP, Range: "bytes=0-7" });
      assert.equal(part.status, 206);
      assert.equal(part.headers.get("content-type"), "application/pdf");
      assert.equal(part.headers.get("content-range"), "bytes 0-7/19");
      assert.equal(await part.text(), "%PDF-1.4");
      assert.equal((await file("secret.txt")).status, 400, "only pictures and PDFs");
      assert.equal((await file("gone.png")).status, 404);
      assert.equal((await fetch(`${s.base}/api/viewer/file?path=a.png`, { headers: APP })).status, 400, "relative");
    } finally {
      await s.close();
      fs.rmSync(s.dir, { recursive: true, force: true });
      fs.rmSync(pics, { recursive: true, force: true });
    }
  });

  test("refused when other machines can reach the server", async () => {
    const s = await start(undefined, { viewer: null });
    try {
      assert.equal((await fetch(`${s.base}/api/viewer/list?kind=images`, { headers: APP })).status, 403);
      assert.equal((await fetch(`${s.base}/api/viewer/file?path=${encodeURIComponent(path.join(s.dir, "a.png"))}`, { headers: APP })).status, 403);
    } finally {
      await s.close();
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });
});

describe("HTTP API: while starting", () => {
  test("API calls get 503 + Retry-After until the notes folder is open; the page itself and stop still work", async () => {
    let starting = true;
    let stopped = false;
    const s = await start(undefined, { starting: () => starting, onShutdown: () => void (stopped = true) });
    try {
      fs.writeFileSync(`${s.dir}/index.html`, "<!doctype html><title>Notes</title>");
      const r = await fetch(`${s.base}/api/notes`);
      assert.equal(r.status, 503);
      assert.equal(r.headers.get("retry-after"), "1");
      assert.match((await r.json()).error, /starting/i);
      assert.equal((await fetch(`${s.base}/api/info`)).status, 503);
      assert.equal((await fetch(`${s.base}/`)).status, 200, "static files are served meanwhile");
      const stop = await fetch(`${s.base}/api/shutdown`, { method: "POST", headers: { "X-Notes-App": "1", "X-Notes-Control": "secret-token" } });
      assert.equal(stop.status, 200, "notes-app stop works while starting");
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(stopped, true);
      starting = false;
      assert.equal((await fetch(`${s.base}/api/notes`)).status, 200);
    } finally {
      await s.close();
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });
});

test("POST /api/log: page errors reach the event log, trimmed and rate-limited; diagnostics shows the log", async () => {
  const lines: string[] = [];
  const s = await start(undefined, { pageError: (l) => lines.push(l) });
  const H = { "Content-Type": "application/json", "X-Notes-App": "1" };
  try {
    const post = (body: unknown) => fetch(`${s.base}/api/log`, { method: "POST", headers: H, body: JSON.stringify(body) }).then((r) => r.json());
    assert.deepEqual(await post({ kind: "error", message: "x is undefined", stack: "at f (app.js:1:2)", where: "app.js:1:2" }), { ok: true, logged: true });
    assert.equal(lines[0], "error: x is undefined (app.js:1:2)\nat f (app.js:1:2)");
    // Not strings, or far too long: made safe.
    await post({ kind: { a: 1 }, message: "m".repeat(5000), stack: 5 });
    assert.equal(lines[1], `error: ${"m".repeat(1000)}`);
    // Like every mutation, it needs the app's header (a page on another site can't write to the log).
    assert.equal((await fetch(`${s.base}/api/log`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 403);
    // A page in an error loop is cut off at 20 a minute.
    for (let i = 0; i < 30; i++) await post({ message: `loop ${i}` });
    assert.equal(lines.length, 20);
    const d = await (await fetch(`${s.base}/api/diagnostics`)).json();
    assert.ok("log" in d && Array.isArray(d.log.recent));
  } finally {
    await s.close();
    fs.rmSync(s.dir, { recursive: true, force: true });
  }
});

describe("HTTP API: podcasts", () => {
  const H = { "Content-Type": "application/json", "X-Notes-App": "1" };
  const APP = { "X-Notes-App": "1" };

  test("not available (a server other machines reach): every route says so", async () => {
    const s = await start(undefined, { podcasts: null });
    try {
      for (const u of ["/api/podcasts", "/api/podcasts/file?id=x", "/api/podcasts/search?q=x", "/api/podcasts/export"]) assert.equal((await fetch(s.base + u)).status, 403, u);
      const r = await fetch(`${s.base}/api/podcasts/subscribe`, { method: "POST", headers: H, body: JSON.stringify({ url: "https://example.com/feed" }) });
      assert.equal(r.status, 403);
    } finally {
      await s.close();
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test("follow, the list with its ETag, progress and the playlist, a download played in parts, OPML out", async () => {
    const fake = await startFakePodcasts();
    const dir = await tempDir("notes-podcasts-http-");
    const podcasts = new Podcasts({ dir, directory: fake.base, refreshEvery: 0 });
    await podcasts.ready();
    const s = await start(undefined, { podcasts });
    const json = (r: Response) => r.json();
    try {
      // Needs the app's header, like every change.
      assert.equal((await fetch(`${s.base}/api/podcasts/subscribe`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 403);
      assert.equal((await fetch(`${s.base}/api/podcasts/subscribe`, { method: "POST", headers: H, body: "{}" })).status, 400);
      const followed = await json(await fetch(`${s.base}/api/podcasts/subscribe`, { method: "POST", headers: H, body: JSON.stringify({ url: fake.feedUrl("kiwi") }) }));
      assert.equal(followed.podcast.title, "Kiwi Birds Weekly");
      const [first, second] = followed.episodes;

      const r1 = await fetch(`${s.base}/api/podcasts`);
      const etag = r1.headers.get("etag");
      const lib = await r1.json();
      assert.equal(etag, `"podcasts-${lib.version}"`);
      assert.equal(lib.podcasts.length, 1);
      assert.equal((await fetch(`${s.base}/api/podcasts`, { headers: { "If-None-Match": etag! } })).status, 304);

      // Where you're up to, and the playlist: the list changes.
      assert.equal((await fetch(`${s.base}/api/podcasts/progress`, { method: "PUT", headers: H, body: JSON.stringify({ id: first.id, pos: 2, dur: 4, played: false }) })).status, 200);
      const q = await json(await fetch(`${s.base}/api/podcasts/queue`, { method: "PUT", headers: H, body: JSON.stringify({ ids: [second.id, "nope"] }) }));
      assert.deepEqual(q.queue, [second.id], "unknown episodes are dropped");
      const r2 = await fetch(`${s.base}/api/podcasts`, { headers: { "If-None-Match": etag! } });
      assert.equal(r2.status, 200);
      const lib2 = await r2.json();
      assert.equal(lib2.state[first.id].pos, 2);

      // Show notes, then the feed again (the followed copy).
      const notes = await json(await fetch(`${s.base}/api/podcasts/notes?id=${first.id}`));
      assert.match(notes.notes, /<b>Big<\/b>/);
      const feed = await json(await fetch(`${s.base}/api/podcasts/feed?url=${encodeURIComponent(fake.feedUrl("kiwi"))}`, { headers: APP }));
      assert.equal(feed.subscribed, true);

      // GETs that make this computer fetch something (any feed address, the directory) need the app's
      // header too: without it another web page could start them with an <img> or a link.
      const before = fake.hits.length;
      for (const u of [`/api/podcasts/feed?url=${encodeURIComponent(fake.feedUrl("code"))}`, "/api/podcasts/search?q=kiwi&country=nz", "/api/podcasts/top?country=nz"]) {
        const r = await fetch(s.base + u);
        assert.equal(r.status, 403, u);
        assert.match((await json(r)).error, /X-Notes-App/);
      }
      assert.equal(fake.hits.length, before, "nothing was fetched for them");
      const preview = await json(await fetch(`${s.base}/api/podcasts/feed?url=${encodeURIComponent(fake.feedUrl("code"))}`, { headers: APP }));
      assert.equal(preview.subscribed, false);
      assert.ok(fake.hits.length > before, "with the header, the feed is read");
      assert.equal((await fetch(`${s.base}/api/podcasts/top?country=nz`, { headers: APP })).status, 200);

      // Not downloaded: 404. Downloaded: the whole file, or a part of it.
      assert.equal((await fetch(`${s.base}/api/podcasts/file?id=${first.id}`)).status, 404);
      await fetch(`${s.base}/api/podcasts/download`, { method: "POST", headers: H, body: JSON.stringify({ id: first.id }) });
      await podcasts.downloadsIdle();
      const whole = await fetch(`${s.base}/api/podcasts/file?id=${first.id}`);
      assert.equal(whole.status, 200);
      assert.equal(whole.headers.get("content-type"), "audio/wav");
      const size = (await whole.arrayBuffer()).byteLength;
      assert.ok(size > 100);
      // HEAD without the app's header, as a media element asks.
      const head = await fetch(`${s.base}/api/podcasts/file?id=${first.id}`, { method: "HEAD" });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get("content-length"), String(size));
      const part = await fetch(`${s.base}/api/podcasts/file?id=${first.id}`, { headers: { Range: "bytes=10-19" } });
      assert.equal(part.status, 206);
      assert.equal((await part.arrayBuffer()).byteLength, 10);
      assert.equal((await fetch(`${s.base}/api/podcasts/download?id=${first.id}`, { method: "DELETE", headers: H })).status, 200);
      assert.equal((await fetch(`${s.base}/api/podcasts/file?id=${first.id}`)).status, 404);

      // The directory through the server; a picture it didn't hand out is refused.
      const found = await json(await fetch(`${s.base}/api/podcasts/search?q=kiwi&country=nz`, { headers: APP }));
      assert.equal(found[0].title, "Kiwi Birds Weekly");
      assert.equal((await fetch(`${s.base}/api/podcasts/art?u=${encodeURIComponent("http://127.0.0.1:1/x.png")}`)).status, 404);
      const art = await fetch(`${s.base}/api/podcasts/art?u=${encodeURIComponent(found[0].image)}&s=100`);
      assert.equal(art.status, 200);
      assert.equal(art.headers.get("content-type"), "image/png");

      // OPML out (as a file to save), and back in on another library.
      const out = await fetch(`${s.base}/api/podcasts/export`);
      assert.match(out.headers.get("content-disposition") ?? "", /attachment; filename="podcasts.opml"/);
      const opml = await out.text();
      assert.ok(opml.includes(fake.feedUrl("kiwi").replace(/&/g, "&amp;")));
      await fetch(`${s.base}/api/podcasts/unsubscribe`, { method: "POST", headers: H, body: JSON.stringify({ url: fake.feedUrl("kiwi") }) });
      assert.equal((await json(await fetch(`${s.base}/api/podcasts`))).podcasts.length, 0);
      const imported = await json(await fetch(`${s.base}/api/podcasts/import`, { method: "POST", headers: H, body: JSON.stringify({ opml }) }));
      assert.equal(imported.added, 1);
    } finally {
      await s.close();
      await podcasts.stop();
      await fake.close();
      fs.rmSync(s.dir, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("HTTP API: audiobooks", () => {
  const H = { "Content-Type": "application/json", "X-Notes-App": "1" };

  test("not available (a server other machines reach): every route says so", async () => {
    const s = await start(undefined, { audiobooks: null });
    try {
      for (const u of ["/api/audiobooks", "/api/audiobooks/file?id=x&part=0", "/api/audiobooks/cover?id=x"]) assert.equal((await fetch(s.base + u)).status, 403, u);
      for (const [method, u] of [["PUT", "/api/audiobooks/folders"], ["POST", "/api/audiobooks/rescan"], ["PUT", "/api/audiobooks/progress"]]) {
        assert.equal((await fetch(s.base + u, { method, headers: H, body: JSON.stringify({ folders: [], id: "x" }) })).status, 403, u);
      }
    } finally {
      await s.close();
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test("folders, the list with its ETag, a part played in pieces (Range), covers, where you got to", async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "notes-audiobooks-http-"));
    fs.mkdirSync(path.join(folder, "lib", "The Trip"), { recursive: true });
    const part = wav(1);
    fs.writeFileSync(path.join(folder, "lib", "The Trip", "01 - Start.wav"), part);
    fs.writeFileSync(path.join(folder, "lib", "The Trip", "02 - End.wav"), wav(2));
    fs.writeFileSync(path.join(folder, "lib", "The Trip", "cover.png"), PNG);
    fs.writeFileSync(path.join(folder, "lib", "Deep.m4b"), m4b(600, { title: "Deep Water", artist: "Bea Diver", nero: [[0, "Down"], [200, "Up"]] }));
    const told: string[] = [];
    const audiobooks = new Audiobooks({ dir: path.join(folder, "data"), onProgress: (id) => void told.push(id) });
    const s = await start(undefined, { audiobooks });
    const json = (r: Response) => r.json();
    const put = (u: string, body: unknown, headers: Record<string, string> = H) => fetch(s.base + u, { method: "PUT", headers, body: JSON.stringify(body) });
    try {
      // Nothing chosen yet (and nothing read until this first request).
      assert.equal(fs.existsSync(path.join(folder, "data")), false);
      assert.deepEqual((await json(await fetch(`${s.base}/api/audiobooks`))).folders, []);
      // Choosing folders needs the app's header; a folder that isn't there is refused with why.
      assert.equal((await put("/api/audiobooks/folders", { folders: [path.join(folder, "lib")] }, { "Content-Type": "application/json" })).status, 403, "CSRF header required");
      const bad = await put("/api/audiobooks/folders", { folders: [path.join(folder, "nope")] });
      assert.equal(bad.status, 400);
      assert.match((await bad.json()).error, /^Audiobook folder: .*isn't a folder on this computer/);
      assert.equal((await put("/api/audiobooks/folders", { folders: "x" })).status, 400);
      const chosen = await json(await put("/api/audiobooks/folders", { folders: [path.join(folder, "lib")] }));
      assert.deepEqual([chosen.folders, chosen.scanning], [[path.resolve(folder, "lib")], true]);
      await audiobooks.idle();

      const first = await fetch(`${s.base}/api/audiobooks`);
      const lib = await first.json();
      const etag = first.headers.get("etag");
      assert.equal(etag, `"audiobooks-${lib.version}"`);
      assert.equal((await fetch(`${s.base}/api/audiobooks`, { headers: { "If-None-Match": etag! } })).status, 304);
      assert.deepEqual(lib.books.map((b: { title: string }) => b.title).sort(), ["Deep Water", "The Trip"]);
      const trip = lib.books.find((b: { title: string }) => b.title === "The Trip");
      const deep = lib.books.find((b: { title: string }) => b.title === "Deep Water");
      assert.deepEqual(deep.chapters, [{ title: "Down", part: 0, start: 0 }, { title: "Up", part: 0, start: 200 }]);

      // A part of the book, whole and in pieces (seeking).
      const whole = await fetch(`${s.base}/api/audiobooks/file?id=${trip.id}&part=0`);
      assert.equal(whole.status, 200);
      assert.equal(whole.headers.get("content-type"), "audio/wav");
      assert.equal(whole.headers.get("accept-ranges"), "bytes");
      assert.equal((await whole.arrayBuffer()).byteLength, part.length);
      const piece = await fetch(`${s.base}/api/audiobooks/file?id=${trip.id}&part=0`, { headers: { Range: "bytes=100-199" } });
      assert.equal(piece.status, 206);
      assert.equal(piece.headers.get("content-range"), `bytes 100-199/${part.length}`);
      assert.equal((await piece.arrayBuffer()).byteLength, 100);
      assert.equal((await fetch(`${s.base}/api/audiobooks/file?id=${trip.id}&part=0`, { headers: { Range: `bytes=${part.length + 5}-` } })).status, 416);
      const head = await fetch(`${s.base}/api/audiobooks/file?id=${trip.id}&part=1`, { method: "HEAD", headers: { "X-Notes-App": "1" } });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get("content-type"), "audio/wav");
      assert.equal((await fetch(`${s.base}/api/audiobooks/file?id=${trip.id}&part=2`)).status, 404, "no such part");
      assert.equal((await fetch(`${s.base}/api/audiobooks/file?id=${deep.id}`)).headers.get("content-type"), "audio/mp4");
      assert.equal((await fetch(`${s.base}/api/audiobooks/file?id=nope&part=0`)).status, 404);

      // The picture: kept for good by pages when asked for with its token.
      const cover = await fetch(`${s.base}/api/audiobooks/cover?id=${trip.id}&v=${trip.cover}`);
      assert.equal(cover.headers.get("content-type"), "image/png");
      assert.match(cover.headers.get("cache-control") ?? "", /immutable/);
      assert.deepEqual(Buffer.from(await cover.arrayBuffer()), PNG);
      assert.equal(deep.cover, "");
      assert.equal((await fetch(`${s.base}/api/audiobooks/cover?id=${deep.id}`)).status, 404);

      // Where you got to: saved, in the list (a new version), and passed on (main.ts tells the other windows).
      assert.equal((await put("/api/audiobooks/progress", { id: trip.id, part: 1, pos: 1.5 }, { "Content-Type": "application/json" })).status, 403);
      assert.equal((await put("/api/audiobooks/progress", { part: 1 })).status, 400);
      assert.equal((await put("/api/audiobooks/progress", { id: "nope", part: 0, pos: 1 })).status, 404);
      const st = await json(await put("/api/audiobooks/progress", { id: trip.id, part: 1, pos: 1.5 }));
      assert.deepEqual([st.part, st.pos, st.finished], [1, 1.5, false]);
      assert.deepEqual(told, [trip.id]);
      const after = await fetch(`${s.base}/api/audiobooks`, { headers: { "If-None-Match": etag! } });
      assert.equal(after.status, 200);
      assert.deepEqual((await after.json()).state[trip.id], st);
      const done = await json(await put("/api/audiobooks/progress", { id: trip.id, finished: true }));
      assert.deepEqual([done.part, done.pos, done.finished], [0, 0, true]);

      // Rescan (needs the header too), and no folders at all.
      assert.equal((await fetch(`${s.base}/api/audiobooks/rescan`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 403, "CSRF header required");
      assert.equal((await fetch(`${s.base}/api/audiobooks/rescan`, { method: "POST", headers: H, body: "{}" })).status, 200);
      await audiobooks.idle();
      assert.deepEqual((await json(await put("/api/audiobooks/folders", { folders: [] }))).folders, []);
      await audiobooks.idle();
      assert.deepEqual((await json(await fetch(`${s.base}/api/audiobooks`))).books, []);
    } finally {
      await s.close();
      await audiobooks.stop();
      fs.rmSync(s.dir, { recursive: true, force: true });
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe("Obsidian extras' routes", () => {
  const H = { "Content-Type": "application/json", "X-Notes-App": "1" };

  test("tags, templates, unlinked mentions and renaming links", async () => {
    const s = await start();
    try {
      const { store, search } = s.runtime;
      const put = async (p: string, text: string) => {
        const { hash } = await store.write(p, text, null);
        search.upsert(p, hash, text);
      };
      await put("Home/a.md", "# Garden plan\n\nSeeds for #garden and #garden/beds.\n");
      await put("Home/b.md", "---\ntags: [work]\n---\n# Beans\n\nThe garden plan says beans. See [[Garden plan#Seeds|seeds]] too.\n");
      await put("Home/c.md", "# Other\n\nAlso the Garden Plan, and `garden plan` in code.\n");
      await put("Work/d.md", "# Work thing\n\n#garden at work\n");

      // Inline #tags are in the note list, after front matter's.
      const list = (await (await fetch(`${s.base}/api/notes`)).json()) as { path: string; tags: string[] }[];
      assert.deepEqual(list.find((n) => n.path === "Home/a.md")?.tags, ["garden", "garden/beds"]);
      assert.deepEqual(list.find((n) => n.path === "Home/b.md")?.tags, ["work"]);

      // tag: search, alone and with words; nested tags count; one mode only.
      const find = async (q: string) => ((await (await fetch(`${s.base}/api/search?q=${encodeURIComponent(q)}&mode=home`)).json()) as { path: string }[]).map((h) => h.path);
      assert.deepEqual(await find("tag:garden"), ["Home/a.md"]);
      assert.deepEqual(await find("tag:garden/beds"), ["Home/a.md"]);
      assert.deepEqual(await find("#work beans"), ["Home/b.md"]);
      assert.deepEqual(await find("tag:garden beans"), []);
      // Tags alone are answered from what the store knows, without waiting for saves to be indexed; words need the index.
      let flushed = 0;
      (s.runtime as { flushIndex?: () => void }).flushIndex = () => void flushed++;
      await put("Home/e.md", "# Just written\n\n#fresh\n");
      assert.deepEqual(await find("tag:fresh"), ["Home/e.md"]);
      assert.equal(flushed, 0);
      assert.deepEqual(await find("tag:fresh written"), ["Home/e.md"]);
      assert.deepEqual(await find("written"), ["Home/e.md"]);
      assert.equal(flushed, 2);

      // Unlinked mentions: b (which also links with a heading) and c; not the code span, not a itself.
      const um = (await (await fetch(`${s.base}/api/unlinked?path=Home/a.md`)).json()) as { path: string; context: string }[];
      assert.deepEqual(um.map((m) => m.path), ["Home/b.md", "Home/c.md"]);
      assert.match(um[1].context, /Garden Plan/);
      const linked = await fetch(`${s.base}/api/unlinked/link`, { method: "POST", headers: H, body: JSON.stringify({ path: "Home/c.md", target: "Home/a.md" }) });
      assert.deepEqual(await linked.json(), { changed: 1 });
      assert.equal((await store.read("Home/c.md")).text, "# Other\n\nAlso the [[Garden plan|Garden Plan]], and `garden plan` in code.\n");

      // Renaming: count the links to the old title, then rewrite them (heading and alias kept).
      const c = await fetch(`${s.base}/api/links/count?title=${encodeURIComponent("Garden plan")}&except=Home/a.md`);
      assert.deepEqual(await c.json(), { count: 1 }); // c.md's new link isn't indexed in this test (no runtime)
      const r = await fetch(`${s.base}/api/links/rename`, { method: "POST", headers: H, body: JSON.stringify({ from: "Garden plan", to: "Vegetable plan" }) });
      assert.deepEqual(await r.json(), { notes: 1, links: 1 });
      assert.match((await store.read("Home/b.md")).text, /\[\[Vegetable plan#Seeds\|seeds\]\]/);
      assert.equal((await fetch(`${s.base}/api/links/rename`, { method: "POST", headers: H, body: JSON.stringify({ from: "", to: "x" }) })).status, 400);

      // A note made from a template keeps the template's text.
      const made = await fetch(`${s.base}/api/notes`, { method: "POST", headers: H, body: JSON.stringify({ title: "Mon", mode: "work", text: "# Mon\n\n- [ ] plan\n" }) });
      assert.equal(made.status, 201);
      const note = (await made.json()) as { path: string; text: string };
      assert.match(note.path, /^Work\/\d{8}-\d{6}-mon\.md$/);
      assert.equal((await store.read(note.path)).text, "# Mon\n\n- [ ] plan\n");
    } finally {
      await s.close();
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });
});

describe("HTTP API: Confluence links", () => {
  test("link, status, sync and unlink a note; 404 without Confluence; bad input refused", async () => {
    // @ts-expect-error: plain JS helper shared with the UI tests
    const { EMAIL, TOKEN, startFakeConfluence } = await import("../fakeconfluence.mjs");
    const { ConfluenceClient, ConfluenceSync } = await import("../../server/confluence.ts");
    const fake = await startFakeConfluence();
    const s = await start(undefined, {
      confluence: (store) =>
        new ConfluenceSync({
          client: new ConfluenceClient({ creds: async () => ({ url: fake.url, email: EMAIL, token: TOKEN }) }),
          store: () => store,
          stateFile: path.join(os.tmpdir(), `notes-confluence-${process.pid}-${Date.now()}.json`),
          written: () => undefined,
          changed: () => undefined,
        }),
    });
    const plain = await start();
    const H = { "Content-Type": "application/json", "X-Notes-App": "1" };
    try {
      const note = (await (await fetch(`${s.base}/api/notes`, { method: "POST", headers: H, body: JSON.stringify({ title: "Linked" }) })).json()) as { path: string };
      const post = (route: string, body: unknown, base = s.base) => fetch(`${base}/api/confluence/${route}`, { method: "POST", headers: H, body: JSON.stringify(body) });
      assert.equal((await post("link", { path: note.path, url: `${fake.url}/pages/viewpage.action?pageId=102`, start: "sideways" })).status, 400);
      assert.equal((await post("link", { path: "../x.md", url: "1", start: "page" })).status, 400);
      const linked = await post("link", { path: note.path, url: `${fake.url}/pages/viewpage.action?pageId=102`, start: "page" });
      assert.equal(linked.status, 200);
      assert.equal(((await linked.json()) as { state: string }).state, "synced");
      const status = (await (await fetch(`${s.base}/api/confluence/status?path=${encodeURIComponent(note.path)}`)).json()) as { state: string; webUrl: string };
      assert.equal(status.state, "synced");
      assert.match(status.webUrl, /pageId=102/);
      assert.equal(((await (await post("sync", { path: note.path })).json()) as { state: string }).state, "synced");
      assert.equal((await post("unlink", { path: note.path })).status, 200);
      assert.equal((await post("sync", { path: note.path }, plain.base)).status, 404);
    } finally {
      await s.close();
      await plain.close();
      await fake.close();
    }
  });
});

describe("HTTP API: dictation", () => {
  test("transcribe WAV through Whisper; 403 where dictation isn't offered", async () => {
    const dir = await tempDir("notes-http-dictation-");
    const model = path.join(dir, "m.bin");
    fs.writeFileSync(model, "m");
    const fake = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "fakewhisper.mjs");
    const dictation = new Dictation({ config: () => ({ whisperPath: fake, whisperModel: model, language: "en" }), command: (p, a) => [process.execPath, [p, ...a]] });
    const s = await start(undefined, { dictation });
    const plain = await start();
    const H = { "X-Notes-App": "1" };
    try {
      const head = Buffer.alloc(44 + 32000);
      head.write("RIFF", 0, "ascii");
      head.write("WAVE", 8, "ascii");
      const r = await fetch(`${s.base}/api/dictation/transcribe?lang=fr`, { method: "POST", headers: { ...H, "Content-Type": "audio/wav" }, body: head });
      assert.equal(r.status, 200);
      assert.match(((await r.json()) as { text: string }).text, /\(fr\)/);
      const c = await fetch(`${s.base}/api/dictation/config`);
      assert.equal(((await c.json()) as { problem: string | null }).problem, null);
      assert.equal((await fetch(`${plain.base}/api/dictation/transcribe`, { method: "POST", headers: H, body: head })).status, 403);
      assert.equal((await fetch(`${plain.base}/api/dictation/config`)).status, 403);
    } finally {
      await s.close();
      await plain.close();
    }
  });
});
