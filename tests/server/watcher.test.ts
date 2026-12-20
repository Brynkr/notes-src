import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { Queue } from "../../server/git.ts";
import { NoteStore } from "../../server/notes.ts";
import { NoteWatcher, TreeWatcher } from "../../server/watcher.ts";
import { tempDir } from "../helpers.ts";

const linux = process.platform === "linux";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function world() {
  const dir = await tempDir("notes-watch-");
  const put = (rel: string, text = "x\n") => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  put("Home/a.md", "# a\n");
  put("Work/proj/src/main.py", "x = 1\n");
  put(".git/objects/ab/cdef", "blob");
  put(".trash/old.md", "# old\n");
  put("Work/proj/node_modules/pkg/index.js", "module.exports = 1;\n");
  put("Work/proj/venv/bin/python", "#!\n");
  const store = new NoteStore({ root: dir, worktreeLock: new Queue(), machineName: "t" });
  await store.scan();
  const watcher = new NoteWatcher(store, { debounceMs: 40, rescanMs: 0 });
  const changed: string[] = [];
  const deleted: string[] = [];
  watcher.on("changed", (p) => changed.push(...p));
  watcher.on("deleted", (p) => deleted.push(...p));
  const settle = async () => {
    await sleep(300);
    await watcher.idle();
  };
  return { dir, put, store, watcher, changed, deleted, settle };
}

describe("watching on Linux: one watch per folder", { skip: !linux }, () => {
  test("only the folders the app looks in are watched: not .git, .trash, node_modules or a virtual environment", async () => {
    const w = await world();
    w.watcher.start();
    try {
      // The root, Home, Work, Work/proj, Work/proj/src: five folders, whatever number of files they hold.
      assert.equal(w.watcher.watches, 5);
      for (let i = 0; i < 300; i++) w.put(`Home/n${i}.md`, `# ${i}\n`);
      await w.settle();
      assert.equal(w.watcher.watches, 5, "300 more notes: no more watches");
      assert.equal(w.changed.length, 300);
      // Git at work (a sync) and a package install don't wake the watcher at all.
      w.changed.length = 0;
      w.put(".git/objects/cd/1234", "blob");
      w.put("Work/proj/node_modules/pkg/other.js", "1");
      await w.settle();
      assert.deepEqual(w.changed, []);
    } finally {
      w.watcher.stop();
    }
  });

  test("the dot files the app shows are seen (.editorconfig, .gitignore); other hidden files and folders are not", async () => {
    const w = await world();
    w.watcher.start();
    try {
      w.put("Work/proj/.editorconfig", "root = true\n");
      w.put("Work/proj/.gitignore", "dist/\n");
      w.put("Work/proj/.env", "SECRET=1\n");
      w.put("Work/proj/.vscode/settings.json", "{}\n");
      await w.settle();
      assert.deepEqual([...w.changed].sort(), ["Work/proj/.editorconfig", "Work/proj/.gitignore"]);
      assert.equal(w.watcher.watches, 5, ".vscode isn't watched");
      w.changed.length = 0;
      fs.writeFileSync(path.join(w.dir, "Work/proj/.editorconfig"), "root = true\n[*]\nindent_size = 2\n");
      await w.settle();
      assert.deepEqual(w.changed, ["Work/proj/.editorconfig"]);
    } finally {
      w.watcher.stop();
    }
  });

  test("an edit in a big folder doesn't list the folder again", async () => {
    const w = await world();
    for (let i = 0; i < 400; i++) w.put(`Home/n${i}.md`, `# ${i}\n`);
    await w.store.scan();
    w.changed.length = 0; // the scan's own news of those 400
    w.watcher.start();
    const real = fs.readdirSync;
    let listings = 0;
    // The watcher's only use of readdirSync is setting watches on a folder's subfolders.
    (fs as { readdirSync: unknown }).readdirSync = (...args: unknown[]) => {
      listings++;
      return (real as (...a: unknown[]) => unknown)(...args);
    };
    try {
      for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(w.dir, `Home/n${i}.md`), `# ${i} edited\n`);
      await w.settle();
      assert.equal(w.changed.length, 20);
      assert.equal(listings, 0, "Node's own recursive watching lists the folder on every change; this doesn't");
    } finally {
      (fs as { readdirSync: unknown }).readdirSync = real;
      w.watcher.stop();
    }
  });

  test("a new folder is watched at once: files put in it, and in a folder inside it, are seen", async () => {
    const w = await world();
    w.watcher.start();
    try {
      w.put("Work/new/deep/first.md", "# first\n"); // both folders and the file in one go
      await w.settle();
      assert.deepEqual(w.changed, ["Work/new/deep/first.md"]);
      assert.equal(w.watcher.watches, 7);
      w.put("Work/new/deep/second.md", "# second\n");
      w.put("Work/new/third.md", "# third\n");
      await w.settle();
      assert.deepEqual(w.changed.slice(1).sort(), ["Work/new/deep/second.md", "Work/new/third.md"]);
    } finally {
      w.watcher.stop();
    }
  });

  test("a renamed folder reports under its new name; a deleted one lets its watches go", async () => {
    const w = await world();
    w.watcher.start();
    try {
      fs.renameSync(path.join(w.dir, "Work/proj"), path.join(w.dir, "Work/firmware"));
      await w.settle();
      assert.ok(w.deleted.includes("Work/proj/src/main.py"));
      assert.ok(w.changed.includes("Work/firmware/src/main.py"));
      assert.equal(w.watcher.watches, 5, "the same five folders, under the new name");
      w.changed.length = 0;
      fs.writeFileSync(path.join(w.dir, "Work/firmware/src/main.py"), "x = 2\n");
      await w.settle();
      assert.deepEqual(w.changed, ["Work/firmware/src/main.py"], "not Work/proj/src/main.py: the old watches were let go");
      fs.rmSync(path.join(w.dir, "Work/firmware"), { recursive: true });
      await w.settle();
      assert.equal(w.watcher.watches, 3);
      assert.ok(w.deleted.includes("Work/firmware/src/main.py"));
      // And the same name coming back is watched afresh.
      w.changed.length = 0;
      w.put("Work/firmware/again.md", "# again\n");
      await w.settle();
      assert.deepEqual(w.changed, ["Work/firmware/again.md"]);
    } finally {
      w.watcher.stop();
    }
  });

  test("TreeWatcher: a root that isn't there throws (the app then falls back to rescanning); close is final", async () => {
    const dir = await tempDir("notes-watch-");
    assert.throws(() => new TreeWatcher(path.join(dir, "missing"), () => undefined, () => undefined));
    const seen: (string | null)[] = [];
    const t = new TreeWatcher(dir, (rel) => seen.push(rel), () => undefined);
    t.close();
    assert.equal(t.size, 0);
    fs.writeFileSync(path.join(dir, "late.md"), "x");
    await sleep(150);
    assert.deepEqual(seen, []);
  });
});

describe("watching: Node's own recursive watch still works where it is used", () => {
  test("the same events either way", async () => {
    const dir = await tempDir("notes-watch-");
    const store = new NoteStore({ root: dir, worktreeLock: new Queue(), machineName: "t" });
    await store.scan();
    const watcher = new NoteWatcher(store, { debounceMs: 40, rescanMs: 0, nodeRecursive: true });
    const changed: string[] = [];
    watcher.on("changed", (p) => changed.push(...p));
    watcher.start();
    try {
      assert.equal(watcher.watches, null, "the system's (or Node's) watch on the whole tree");
      fs.mkdirSync(path.join(dir, "sub"));
      fs.writeFileSync(path.join(dir, "sub", "ext.md"), "# external\n");
      await sleep(400);
      await watcher.idle();
      assert.deepEqual(changed, ["sub/ext.md"]);
    } finally {
      watcher.stop();
    }
  });
});
