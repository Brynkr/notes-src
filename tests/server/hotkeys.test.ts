import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { GlobalKeys, hotkeyOf } from "../../server/hotkeys.ts";

describe("system-wide music keys: key names", () => {
  test("F-keys, modifiers, letters with a modifier, media keys", () => {
    assert.deepEqual(hotkeyOf("F8"), { mods: 0, vk: 0x77 });
    assert.deepEqual(hotkeyOf("F1"), { mods: 0, vk: 0x70 });
    assert.deepEqual(hotkeyOf("F24"), { mods: 0, vk: 0x87 });
    assert.deepEqual(hotkeyOf("Ctrl-F7"), { mods: 2, vk: 0x76 });
    assert.deepEqual(hotkeyOf("Ctrl-Alt-Shift-F12"), { mods: 7, vk: 0x7b });
    assert.deepEqual(hotkeyOf("Ctrl-Alt-p"), { mods: 3, vk: 0x50 });
    assert.deepEqual(hotkeyOf("Meta-Shift-0"), { mods: 12, vk: 0x30 });
    assert.deepEqual(hotkeyOf("Ctrl-ArrowRight"), { mods: 2, vk: 0x27 });
    assert.deepEqual(hotkeyOf("Alt-/"), { mods: 1, vk: 0xbf });
    assert.deepEqual(hotkeyOf("MediaPlayPause"), { mods: 0, vk: 0xb3 });
  });
  test("refused: chords, keys that would stop typing elsewhere, unknown names", () => {
    assert.equal(hotkeyOf("Ctrl-k Ctrl-d"), null, "a chord");
    assert.equal(hotkeyOf("p"), null, "a letter alone");
    assert.equal(hotkeyOf("Shift-p"), null, "Shift + letter is just a capital");
    assert.equal(hotkeyOf("ArrowLeft"), null);
    assert.equal(hotkeyOf("Space"), null);
    assert.equal(hotkeyOf("Ctrl-Wobble"), null);
    assert.equal(hotkeyOf("Hyper-F8"), null);
    assert.equal(hotkeyOf(""), null);
  });
});

/**
 * A stand-in for notes-hotkeys.exe: answers "ok" (or "taken" for F12), and
 * "fire <id>" (written by the test) becomes "press <id>".
 */
const FAKE = `
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (l) => {
  if (l.startsWith("fire ")) return console.log("press " + l.slice(5));
  if (l === "keys" || l.startsWith("keys ")) {
    for (const item of l.slice(5).split(",").filter(Boolean)) {
      const [id, , vk] = item.split(":");
      console.log((vk === "123" ? "taken " : "ok ") + id);
    }
  }
});
rl.on("close", () => process.exit(0));
`;

function harness() {
  const sent: [string, string][] = [];
  const procs: ChildProcess[] = [];
  const gone = new Set<string>();
  const lines: string[] = [];
  const gk = new GlobalKeys({
    helper: "fake",
    send: (client, command) => {
      if (gone.has(client)) return false;
      sent.push([client, command]);
      return true;
    },
    spawnHelper: () => {
      const p = spawn(process.execPath, ["-e", FAKE], { stdio: ["pipe", "pipe", "inherit"] });
      const write = p.stdin!.write.bind(p.stdin!);
      p.stdin!.write = ((chunk: string, ...rest: never[]) => {
        lines.push(String(chunk).trim());
        return write(chunk, ...rest);
      }) as typeof p.stdin.write;
      procs.push(p);
      return p;
    },
  });
  const live = () => procs.filter((p) => p.exitCode === null && !p.killed && p.stdin && !p.stdin.writableEnded);
  /** Press the key registered for this command: ids are 1, 2… in the order of the window's usable keys. */
  let active: string[] = [];
  const press = async (command: string) => {
    live()[0].stdin!.write(`fire ${active.indexOf(command) + 1}\n`);
    await new Promise((r) => setTimeout(r, 150));
  };
  const claim = async (client: string, keys: Record<string, string>, playing: boolean, used = false) => {
    const r = await gk.claim(client, keys, playing, used);
    if (r.active) active = Object.entries(keys).filter(([, s]) => hotkeyOf(s)).map(([c]) => c);
    return r;
  };
  return { gk, sent, lines, live, press, claim, gone };
}

const KEYS = { musicPlay: "F8", musicNext: "F9", musicPrev: "F7", musicVolumeDown: "Ctrl-F7", musicVolumeUp: "Ctrl-F9" };

describe("system-wide music keys: which window gets them", () => {
  test("registers the keys, volume keys repeat, a press goes to the window", async () => {
    const t = harness();
    const r = await t.claim("window-aaaa", KEYS, false);
    assert.deepEqual(r, { active: true, taken: [], unsupported: [] });
    assert.equal(t.lines.at(-1), "keys 1:0:119,2:0:120,3:0:118,4:2:118:r,5:2:120:r");
    await t.press("musicNext");
    assert.deepEqual(t.sent, [["window-aaaa", "musicNext"]]);
    t.gk.stop();
  });

  test("a key another program has is reported; a chord is unsupported", async () => {
    const t = harness();
    const r = await t.claim("window-aaaa", { musicPlay: "F12", musicNext: "Ctrl-k Ctrl-n" }, false);
    assert.deepEqual(r, { active: true, taken: ["musicPlay"], unsupported: ["musicNext"] });
    t.gk.stop();
  });

  test("the playing window gets them; after a pause it still does, even if another was used since", async () => {
    const t = harness();
    await t.claim("window-aaaa", KEYS, false);
    await t.claim("window-bbbb", KEYS, false); // opened later: it's the latest used
    await t.press("musicPlay");
    assert.deepEqual(t.sent.at(-1), ["window-bbbb", "musicPlay"]);
    await t.claim("window-aaaa", KEYS, true); // A starts playing
    await t.claim("window-bbbb", KEYS, false, true); // B focused while A plays
    await t.press("musicPlay");
    assert.deepEqual(t.sent.at(-1), ["window-aaaa", "musicPlay"], "the playing one");
    await t.claim("window-aaaa", KEYS, false); // paused
    await t.press("musicPlay");
    assert.deepEqual(t.sent.at(-1), ["window-aaaa", "musicPlay"], "resume where it was playing");
    t.gk.stop();
  });

  test("a window that closes hands the keys on; none left stops the helper; it starts again when needed", async () => {
    const t = harness();
    await t.claim("window-aaaa", { musicPlay: "F8" }, false);
    await t.claim("window-bbbb", { musicPlay: "Ctrl-Alt-p" }, false);
    assert.equal(t.lines.at(-1), "keys 1:3:80", "the latest window's own keys");
    t.gk.release("window-bbbb");
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(t.lines.at(-1), "keys 1:0:119");
    t.gone.add("window-aaaa");
    await t.press("musicPlay"); // its stream is gone: the press drops its claim
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(t.live().length, 0, "helper stopped");
    const r = await t.claim("window-cccc", { musicPlay: "F8" }, false);
    assert.equal(r.active, true);
    assert.equal(t.live().length, 1, "started again");
    // Turning the option off = no keys.
    await t.claim("window-cccc", {}, false);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(t.live().length, 0);
    t.gk.stop();
  });

  test("not available without the helper", async () => {
    const gk = new GlobalKeys({ helper: null, send: () => true });
    assert.equal(gk.available, false);
    assert.deepEqual(await gk.claim("window-aaaa", KEYS, false), { active: false, taken: [], unsupported: [] });
  });
});

// The real helper, when it has been built (Windows). Registers an unusual key twice:
// the second helper is told it's taken. Nothing is pressed.
const exe = path.resolve("dist", "window", "notes-hotkeys.exe");
describe("notes-hotkeys.exe", { skip: process.platform !== "win32" || !fs.existsSync(exe) ? "not built here" : false }, () => {
  test("registers a key; a second program asking for it is told it's taken; ends with its input", async () => {
    const start = () => {
      const c = spawn(exe, [], { stdio: ["pipe", "pipe", "ignore"] });
      const out: string[] = [];
      c.stdout.setEncoding("utf8").on("data", (d: string) => out.push(...d.trim().split(/\r?\n/)));
      return { c, out };
    };
    const until = async (f: () => boolean) => {
      for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 30));
    };
    const a = start();
    const b = start();
    a.c.stdin.write("keys 4:7:135\n"); // Ctrl+Alt+Shift+F24
    await until(() => a.out.length > 0);
    b.c.stdin.write("keys 6:7:135\n");
    await until(() => b.out.length > 0);
    assert.deepEqual(a.out, ["ok 4"]);
    assert.deepEqual(b.out, ["taken 6"]);
    a.c.stdin.write("keys\n"); // let it go: now the other can have it
    await new Promise((r) => setTimeout(r, 200));
    b.c.stdin.write("keys 6:7:135\n");
    await until(() => b.out.length > 1);
    assert.deepEqual(b.out, ["taken 6", "ok 6"]);
    const exited = (c: ChildProcess) => new Promise<number | null>((r) => c.on("exit", (code) => r(code)));
    const ea = exited(a.c);
    const eb = exited(b.c);
    a.c.stdin.end();
    b.c.stdin.end();
    assert.deepEqual(await Promise.all([ea, eb]), [0, 0]);
  });
});
