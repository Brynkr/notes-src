import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { nativeWindow, type WindowSystem } from "../../server/appwindow.ts";

const url = "http://localhost:4747/";
const script = path.join("/opt/notes", "notes-window.py");
const linux: WindowSystem = {
  platform: "linux",
  env: { WAYLAND_DISPLAY: "wayland-0" },
  appDir: "/opt/notes",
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

test("other systems, and builds without the script, use the browser", () => {
  assert.equal(nativeWindow(url, { ...linux, platform: "win32" }), null);
  assert.equal(nativeWindow(url, { ...linux, platform: "darwin" }), null);
  assert.equal(nativeWindow(url, { ...linux, exists: () => false }), null);
});
