import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { folderId, OutsideFolders, parseOutsidePath } from "../../server/folders.ts";
import { Queue } from "../../server/git.ts";
import { NoteStore } from "../../server/notes.ts";
import type { ServerEvent } from "../../shared/types.ts";
import { sh, tempDir } from "../helpers.ts";

let dir: string;
beforeEach(async () => {
  dir = await tempDir("notes-folders-");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

describe("IDE folders in the notes repo", () => {
  test("createFolder makes the folder with a .gitkeep (so it syncs); folders() lists empty ones too", async () => {
    const store = new NoteStore({ root: dir, worktreeLock: new Queue(), machineName: "t" });
    assert.equal(await store.createFolder("Work/sensor/drivers"), "Work/sensor/drivers");
    assert.equal(fs.existsSync(path.join(dir, "Work", "sensor", "drivers", ".gitkeep")), true);
    fs.mkdirSync(path.join(dir, "Work", "node_modules"));
    assert.deepEqual(await store.folders(), ["Work", "Work/sensor", "Work/sensor/drivers"]);
    await assert.rejects(store.createFolder("Work/sensor"), /already exists/);
    for (const bad of ["../out", "Work/../../x", ".hidden", "Work/.git", ""]) await assert.rejects(store.createFolder(bad), Error, bad);
    assert.deepEqual(await store.files(), [], "the .gitkeep isn't a file the app shows");
  });
});

describe("outside folders", () => {
  const make = (notesRoot: string | null = null) => {
    const events: ServerEvent[] = [];
    const saved: string[][] = [];
    const o = new OutsideFolders({ machineName: "t", notesRoot: () => notesRoot, onEvent: (e) => void events.push(e), onChange: (p) => void saved.push(p) });
    return { o, events, saved };
  };

  test("paths: @<id>/<rel>, ids are stable per folder", () => {
    assert.deepEqual(parseOutsidePath("@ab12cd34/src/main.py"), { id: "ab12cd34", rel: "src/main.py" });
    assert.equal(parseOutsidePath("Work/x.py"), null);
    assert.equal(parseOutsidePath("@nothex!/x.py"), null);
    assert.equal(folderId(dir), folderId(dir + path.sep));
    assert.match(folderId(dir), /^[0-9a-f]{8}$/);
  });

  test("a folder removed while it's still being scanned isn't watched afterwards", async () => {
    const { o } = make();
    const kept = o.store(o.add(dir).id);
    o.remove(folderId(dir));
    await kept.scan();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(kept.watched, false, "nothing started watching it once the scan was done");
  });

  test("add, read and save files, see outside changes, remove; the list is saved", async () => {
    const proj = path.join(dir, "proj");
    fs.mkdirSync(path.join(proj, "src"), { recursive: true });
    fs.writeFileSync(path.join(proj, "src", "main.py"), "print(1)\n");
    fs.writeFileSync(path.join(proj, "photo.png"), "x");
    const { o, events, saved } = make();
    try {
      const f = o.add(proj);
      assert.equal(f.name, "proj");
      assert.deepEqual(saved, [[proj]]);
      const store = o.store(f.id);
      assert.deepEqual((await store.files()).map((x) => x.path), ["src/main.py"], "only text/code files");
      const r = await store.read("src/main.py");
      await store.write("src/main.py", "print(2)\n", r.hash);
      assert.equal(fs.readFileSync(path.join(proj, "src", "main.py"), "utf8"), "print(2)\n");
      // Edited elsewhere (another editor): the change is reported as @id/... for open panes.
      fs.writeFileSync(path.join(proj, "src", "main.py"), "print(3)\n");
      await store.scan();
      assert.ok(events.some((e) => e.type === "note-changed" && e.path === `@${f.id}/src/main.py`), JSON.stringify(events));
      // Not a notes folder: no moving root .md files into Home/.
      fs.writeFileSync(path.join(proj, "README.md"), "# Readme\n");
      fs.mkdirSync(path.join(proj, "Home"));
      fs.writeFileSync(path.join(proj, "Home", "README.md"), "# Other\n");
      assert.equal((await store.read("README.md")).text, "# Readme\n");
      o.remove(f.id);
      assert.deepEqual(saved.at(-1), []);
      assert.throws(() => o.store(f.id), /isn't open/);
      assert.equal(fs.existsSync(path.join(proj, "src", "main.py")), true, "removing only forgets it");
    } finally {
      o.stopAll();
    }
  });

  test("refuses: relative paths, files, missing folders, drives, the home folder, the notes folder, duplicates", () => {
    const notes = path.join(dir, "notes");
    fs.mkdirSync(path.join(notes, "Home"), { recursive: true });
    fs.writeFileSync(path.join(dir, "file.txt"), "x");
    const proj = path.join(dir, "proj");
    fs.mkdirSync(proj);
    const { o } = make(notes);
    try {
      assert.throws(() => o.add("relative/path"), /full path/);
      assert.throws(() => o.add(path.join(dir, "file.txt")), /is a file/);
      assert.throws(() => o.add(path.join(dir, "missing")), /no folder/);
      assert.throws(() => o.add(path.parse(dir).root), /whole drive/);
      assert.throws(() => o.add(os.homedir()), /home folder/);
      assert.throws(() => o.add(notes), /notes folder/);
      assert.throws(() => o.add(path.join(notes, "Home")), /notes folder/);
      assert.throws(() => o.add(dir), /notes folder/, "a folder containing the notes folder");
      o.add(proj);
      assert.throws(() => o.add(proj), /already open/);
    } finally {
      o.stopAll();
    }
  });

  test("open() at startup skips folders that have gone missing", () => {
    const proj = path.join(dir, "proj");
    fs.mkdirSync(proj);
    const { o } = make();
    try {
      o.open([path.join(dir, "unplugged"), proj]);
      assert.deepEqual(o.list().map((f) => f.path), [proj]);
    } finally {
      o.stopAll();
    }
  });
});

describe("outside folders in a git repository", () => {
  test("the tree, folders and search follow .gitignore; files git ignores stay out when they change", async () => {
    const proj = path.join(dir, "repo");
    const w = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(proj, rel)), { recursive: true });
      fs.writeFileSync(path.join(proj, rel), text);
    };
    sh(dir, "init", "-q", "-b", "main", proj);
    w(".gitignore", "build/\n*.log\n");
    w("src/main.py", "print(1)\n");
    w("build/out.js", "var x;\n");
    w("debug.log", "noise\n");
    w("notes/todo.txt", "untracked but not ignored\n");
    sh(proj, "add", "src/main.py", ".gitignore");
    sh(proj, "commit", "-q", "-m", "first");
    const o = new OutsideFolders({ machineName: "t", notesRoot: () => null, onEvent: () => undefined, onChange: () => undefined });
    try {
      const f = o.add(proj);
      const store = o.store(f.id);
      await store.scan();
      assert.deepEqual((await store.files()).map((x) => x.path), [".gitignore", "notes/todo.txt", "src/main.py"], "tracked and new files; build/ and *.log left out");
      assert.deepEqual(await store.folders(), ["notes", "src"]);
      const grep = await store.searchText("build/out.js");
      assert.equal(grep, "var x;\n", "a path asked for directly still reads (the list decides what is searched)");
      // A file appearing in an ignored folder (a rebuild) isn't listed when the watcher reports it.
      w("build/more.js", "var y;\n");
      w("src/extra.py", "print(2)\n");
      await store.scan(["build/more.js", "src/extra.py"]);
      assert.deepEqual((await store.files()).map((x) => x.path), [".gitignore", "notes/todo.txt", "src/extra.py", "src/main.py"]);
    } finally {
      o.stopAll();
    }
  });

  test("without git's answer, a folder lists everything", async () => {
    const proj = path.join(dir, "plain");
    fs.mkdirSync(path.join(proj, "build"), { recursive: true });
    fs.writeFileSync(path.join(proj, "build", "out.js"), "x\n");
    const store = new NoteStore({ root: proj, worktreeLock: new Queue(), machineName: "t", followMoves: false, gitFiles: { list: async () => null, ignored: async () => new Set() } });
    await store.scan();
    assert.deepEqual((await store.files()).map((x) => x.path), ["build/out.js"]);
  });

  test("build files and a few dot files are listed and open; other hidden files and folders don't", async () => {
    const proj = path.join(dir, "dots");
    const w = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(proj, rel)), { recursive: true });
      fs.writeFileSync(path.join(proj, rel), text);
    };
    w(".gitignore", "x\n");
    w(".editorconfig", "[*]\n");
    w(".env", "SECRET=1\n");
    w(".vscode/settings.json", "{}\n");
    w("Makefile", "all:\n");
    w("docker/Dockerfile", "FROM node\n");
    w("src/.hidden.ts", "x\n");
    const store = new NoteStore({ root: proj, worktreeLock: new Queue(), machineName: "t", followMoves: false, gitFiles: { list: async () => null, ignored: async () => new Set() } });
    await store.scan();
    assert.deepEqual((await store.files()).map((x) => x.path), [".editorconfig", ".gitignore", "Makefile", "docker/Dockerfile"]);
    assert.equal((await store.read(".gitignore")).text, "x\n");
    await assert.rejects(store.read(".env"), /Invalid note path/);
    await assert.rejects(store.read(".vscode/settings.json"), /Invalid note path/);
  });
});

describe("folder list and search text, while watched", () => {
  test("folders() is kept, and listed again after a new folder, a save that made one, a move or a full rescan", async () => {
    const store = new NoteStore({ root: dir, worktreeLock: new Queue(), machineName: "t" });
    store.watched = true; // as with a live watcher
    await store.createFolder("Work/a");
    assert.deepEqual(await store.folders(), ["Work", "Work/a"]);
    fs.mkdirSync(path.join(dir, "Work", "quiet")); // no event: still the kept list
    assert.deepEqual(await store.folders(), ["Work", "Work/a"]);
    await store.write("Work/b/new.md", "# New\n", null);
    assert.deepEqual(await store.folders(), ["Work", "Work/a", "Work/b", "Work/quiet"]);
    await store.move("Work/b", "Work/c");
    assert.deepEqual(await store.folders(), ["Work", "Work/a", "Work/c", "Work/quiet"]);
    fs.rmdirSync(path.join(dir, "Work", "quiet"));
    await store.scan(); // what the watcher does when a folder goes
    assert.deepEqual(await store.folders(), ["Work", "Work/a", "Work/c"]);
  });

  test("searchText is kept in memory and read again when the file changes", async () => {
    const store = new NoteStore({ root: dir, worktreeLock: new Queue(), machineName: "t" });
    fs.writeFileSync(path.join(dir, "a.md"), "# One\n");
    assert.equal(await store.searchText("a.md"), "# One\n");
    fs.writeFileSync(path.join(dir, "a.md"), "# Two, longer\n");
    assert.equal(await store.searchText("a.md"), "# Two, longer\n");
    fs.unlinkSync(path.join(dir, "a.md"));
    assert.equal(await store.searchText("a.md"), null);
    assert.equal(await store.searchText("../x.md"), null, "bad paths: nothing");
  });
});
