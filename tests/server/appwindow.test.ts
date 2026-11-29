import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { nativeWindow, unpackWindow, WINDOW_FILES, type WindowSystem } from "../../server/appwindow.ts";

const url = "http://localhost:4747/";
const script = path.join("/opt/notes", "notes-window.py");
const linux: WindowSystem = {
  platform: "linux",
  env: { WAYLAND_DISPLAY: "wayland-0" },
  appDir: "/opt/notes",
  home: "/Users/me",
  exists: () => true,
  check: () => true,
};

test("Linux opens the Notes window with the system Python", () => {
  assert.deepEqual(nativeWindow(url, linux), { command: ["/usr/bin/python3", [script, url]] });
  assert.deepEqual(nativeWindow(url, { ...linux, env: { DISPLAY: ":0" }, check: (p) => p === "python3" }), { command: ["python3", [script, url]] });
});

test("Linux says why it falls back to a browser", () => {
  const noLibs = nativeWindow(url, { ...linux, check: () => false });
  assert.ok(noLibs && "problem" in noLibs);
  assert.match(noLibs.problem, /gir1\.2-webkit2-4\.1/);
  const noDesktop = nativeWindow(url, { ...linux, env: {} });
  assert.ok(noDesktop && "problem" in noDesktop);
});

test("Windows opens Notes.exe when it was built and WebView2 is there", () => {
  const win = { ...linux, platform: "win32" as const };
  const exe = path.join("/opt/notes", "window", "Notes.exe");
  assert.deepEqual(nativeWindow(url, win), { command: [exe, [url]] });
  const noRuntime = nativeWindow(url, { ...win, check: () => false });
  assert.ok(noRuntime && "problem" in noRuntime);
  assert.match(noRuntime.problem, /WebView2/);
});

test("macOS opens the installed app", () => {
  const app = path.join("/Users/me", "Applications", "Notes.app");
  assert.deepEqual(nativeWindow(url, { ...linux, platform: "darwin" }), { command: ["/usr/bin/open", [app, "--args", url]] });
});

test("installs without a window use the browser", () => {
  for (const platform of ["win32", "darwin", "linux", "freebsd"] as const) assert.equal(nativeWindow(url, { ...linux, platform, exists: () => false }), null);
});

test("the portable exe writes its window out, with relative paths", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "notes-unpack-"));
  try {
    const data = path.join(base, "Notes-data", "data");
    unpackWindow(data, path.join(base, "Notes.exe"), (name) => Buffer.from(name));
    for (const name of WINDOW_FILES) assert.equal(fs.readFileSync(path.join(data, "window", name), "utf8"), name);
    const cfg = fs.readFileSync(path.join(data, "window", "window.cfg"), "utf8");
    assert.ok(cfg.includes(`program=${path.join("..", "..", "..", "Notes.exe")}\r\n`), cfg);
    unpackWindow(path.join(base, "none"), "x", () => null);
    assert.ok(!fs.existsSync(path.join(base, "none")));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
