import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { NotesRuntime } from "../../server/runtime.ts";
import { defaults } from "../../server/config.ts";
import { getRemoteUrl, nonNoteFiles, setRemoteUrl, setupRepo, testRemote, validateHosts, validateMusicFolders, validateNotesDir, validateRemoteUrl } from "../../server/settings.ts";
import { sh, tempDir } from "../helpers.ts";

process.env.NOTES_APP_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), "notes-data-"));

describe("validation", () => {
  test("remote URLs", () => {
    for (const ok of ["https://github.com/you/notes.git", "git@github.com:you/notes.git", "ssh://git@host:22/x.git", "/srv/git/notes.git", "file:///srv/notes.git"]) {
      assert.equal(validateRemoteUrl(ok), ok);
    }
    for (const bad of ["", "--upload-pack=touch /tmp/x", "ext::sh -c touch% /tmp/pwned", "http://insecure/x.git", "notes.git", "https://a b/c"]) {
      assert.throws(() => validateRemoteUrl(bad), `should reject ${bad}`);
    }
  });

  test("notes dir and hosts", () => {
    assert.equal(validateNotesDir(""), ".");
    assert.equal(validateNotesDir("notes/"), "notes/");
    assert.throws(() => validateNotesDir("../x"));
    assert.throws(() => validateNotesDir(".git"));
    assert.deepEqual(validateHosts("pi.tail1234.ts.net, PI.tail1234.ts.net"), ["pi.tail1234.ts.net"]);
    assert.throws(() => validateHosts(["bad host"]));
  });

  test("music folders: existing folders, each once", async () => {
    const a = await tempDir("notes-musicdirs-");
    try {
      const b = path.join(a, "b");
      fs.mkdirSync(b);
      assert.deepEqual(validateMusicFolders([a, b, a, ""]), [path.resolve(a), path.resolve(b)]);
      assert.deepEqual(validateMusicFolders([]), []);
      assert.throws(() => validateMusicFolders(a), /list/);
      assert.throws(() => validateMusicFolders([path.join(a, "missing")]), /isn't a folder/);
      assert.throws(() => validateMusicFolders(["relative/music"]), /full folder path/);
      // A saved folder that's since been moved stays in the list (shown as missing), so adding
      // another folder or taking one out still works; a new folder still has to exist.
      const gone = path.join(a, "Tyler The Creator - DON'T TAP THE GLASS (2025) [24Bit-44.1kHz] FLAC [PMEDIA] ⭐️");
      const moved = path.join(a, "Tyler the Creator", path.basename(gone));
      fs.mkdirSync(moved, { recursive: true });
      assert.deepEqual(validateMusicFolders([moved]), [path.resolve(moved)], "emoji and brackets in a folder name");
      assert.deepEqual(validateMusicFolders([a, gone, b], [a, gone]), [path.resolve(a), path.resolve(gone), path.resolve(b)], "add next to a missing saved folder");
      assert.deepEqual(validateMusicFolders([gone], [a, gone]), [path.resolve(gone)], "take the others out");
      assert.deepEqual(validateMusicFolders([a, moved], [a, gone]), [path.resolve(a), path.resolve(moved)], "point it at its new place");
      assert.throws(() => validateMusicFolders([a, gone], [a]), /isn't a folder/, "a new folder must exist");
      if (process.platform === "win32") assert.deepEqual(validateMusicFolders([gone.toUpperCase()], [gone]), [path.resolve(gone)], "Windows paths ignore case");
    } finally {
      fs.rmSync(a, { recursive: true, force: true });
    }
  });

  test("default machine name always passes validation", async () => {
    const { defaultMachineName } = await import("../../server/config.ts");
    const { validateMachineName } = await import("../../server/settings.ts");
    for (const host of ["sat12-bq165-b1a8ca41-a352-46a4-b7c6-a6e85b5920b9-1685F9428D1A", "Bryn's MacBook Air.local", "--weird--", "", "pi"]) {
      const name = defaultMachineName(host);
      assert.equal(validateMachineName(name), name, host);
    }
    assert.equal(defaultMachineName("Bryn's MacBook Air.local"), "Bryn-s MacBook Air");
  });

  test("nonNoteFiles", async () => {
    const d = await tempDir("notes-nn-");
    fs.writeFileSync(path.join(d, "a.md"), "");
    fs.mkdirSync(path.join(d, "sub"));
    fs.writeFileSync(path.join(d, "sub", "b.txt"), "");
    fs.writeFileSync(path.join(d, ".DS_Store"), "");
    // Code is fine too (IDE mode), and dependency caches are ignored.
    fs.writeFileSync(path.join(d, "sub", "main.py"), "");
    fs.writeFileSync(path.join(d, "sub", "driver.c"), "");
    fs.mkdirSync(path.join(d, "sub", "node_modules", "x"), { recursive: true });
    fs.writeFileSync(path.join(d, "sub", "node_modules", "x", "logo.png"), "");
    assert.deepEqual(nonNoteFiles(d), []);
    fs.writeFileSync(path.join(d, "sub", "tax-return.pdf"), "");
    fs.writeFileSync(path.join(d, "budget.xlsx"), "");
    assert.deepEqual(nonNoteFiles(d).sort(), ["budget.xlsx", "sub/tax-return.pdf"]);
  });
});

describe("setupRepo", () => {
  test("fresh start: clones an empty remote and the first sync pushes to it", async () => {
    const root = await tempDir("notes-setup-");
    const remote = path.join(root, "remote.git");
    sh(root, "init", "-q", "--bare", "-b", "main", remote);
    assert.equal((await testRemote(remote, false)).empty, true);
    const repoPath = path.join(root, "Notes");
    const msg = await setupRepo({ repoPath, remoteUrl: remote, remote: "origin", branch: "main", interactive: false });
    assert.match(msg, /Cloned/);
    assert.equal(await getRemoteUrl(repoPath, "origin"), remote);
    const rt = await NotesRuntime.start({ ...defaults(), repoPath, sync: false, machineName: "desk" });
    try {
      await rt.store.create("First note");
      const st = await rt.engine.request();
      assert.equal(st.state, "synced");
      assert.match(sh(remote, "ls-tree", "--name-only", "main"), /first-note\.md/);
    } finally {
      await rt.stop(0);
    }
  });

  test("clones an existing remote with notes", async () => {
    const root = await tempDir("notes-setup-");
    const remote = path.join(root, "remote.git");
    sh(root, "init", "-q", "--bare", "-b", "main", remote);
    const seed = path.join(root, "seed");
    sh(root, "clone", "-q", remote, seed);
    fs.writeFileSync(path.join(seed, "x.md"), "# X\n");
    sh(seed, "add", "-A");
    sh(seed, "commit", "-qm", "seed");
    sh(seed, "push", "-q", "origin", "main");
    const repoPath = path.join(root, "Notes");
    await setupRepo({ repoPath, remoteUrl: remote, remote: "origin", branch: "main", interactive: false });
    assert.equal(fs.readFileSync(path.join(repoPath, "x.md"), "utf8"), "# X\n");
  });

  test("adopts a folder of notes, refuses a folder of other files", async () => {
    const root = await tempDir("notes-setup-");
    const notes = path.join(root, "notes");
    fs.mkdirSync(notes);
    fs.writeFileSync(path.join(notes, "old.md"), "# Old\n");
    assert.match(await setupRepo({ repoPath: notes, remoteUrl: null, remote: "origin", branch: "main", interactive: false }), /Created/);
    assert.ok(fs.existsSync(path.join(notes, ".git")));

    const docs = path.join(root, "Documents");
    fs.mkdirSync(docs);
    fs.writeFileSync(path.join(docs, "passport.jpg"), "");
    await assert.rejects(setupRepo({ repoPath: docs, remoteUrl: null, remote: "origin", branch: "main", interactive: false }), /other files/);
    assert.equal(fs.existsSync(path.join(docs, ".git")), false);
  });

  test("unreachable or missing remotes get a plain-language message", async () => {
    const r = await testRemote("/nonexistent/repo.git", false);
    assert.equal(r.ok, false);
    assert.match(r.message, /No repository at that address/);
  });

  test("setRemoteUrl adds, changes and removes", async () => {
    const root = await tempDir("notes-remote-");
    sh(root, "init", "-q", "-b", "main");
    await setRemoteUrl(root, "origin", "git@github.com:a/b.git");
    assert.equal(await getRemoteUrl(root, "origin"), "git@github.com:a/b.git");
    await setRemoteUrl(root, "origin", "https://github.com/a/c.git");
    assert.equal(await getRemoteUrl(root, "origin"), "https://github.com/a/c.git");
    await setRemoteUrl(root, "origin", null);
    assert.equal(await getRemoteUrl(root, "origin"), null);
  });
});

describe("Jama address", () => {
  test("accepts a site address (adding https://), strips trailing slashes; refuses junk", async () => {
    const { validateJamaUrl } = await import("../../server/settings.ts");
    assert.equal(validateJamaUrl(""), "");
    assert.equal(validateJamaUrl("  "), "");
    assert.equal(validateJamaUrl("https://acme.jamacloud.com/"), "https://acme.jamacloud.com");
    assert.equal(validateJamaUrl("acme.jamacloud.com"), "https://acme.jamacloud.com");
    assert.equal(validateJamaUrl("https://jama.example.org/contour/"), "https://jama.example.org/contour");
    assert.equal(validateJamaUrl("http://jama"), "http://jama", "intranet names are fine");
    for (const bad of ["javascript:alert(1)", "ftp://x.y", "https://a.b/?q=1", "https://user@a.b", "not a url at all"]) {
      assert.throws(() => validateJamaUrl(bad), /Jama address/, bad);
    }
  });
});
