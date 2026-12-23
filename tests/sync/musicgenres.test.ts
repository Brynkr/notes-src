// The music player's genres travel with the notes (shared/musicgenres.ts): each
// computer writes .music/<name>.json, sync carries it, the others take in what's
// newer. Two computers with one name are merged, never left as a conflict copy.

import assert from "node:assert/strict";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { NoteStore } from "../../server/notes.ts";
import { MusicGenres, type GenreRepo } from "../../server/musicgenres.ts";
import { MUSIC_SYNC_DIR, parseGenres } from "../../shared/musicgenres.ts";
import { syncFileName } from "../../shared/podcastsync.ts";
import { hasConflictMarkers, makeWorld, type Machine, type World } from "../helpers.ts";

let world: World;
const libraries: MusicGenres[] = [];
beforeEach(async () => {
  world = await makeWorld();
});
afterEach(async () => {
  for (const g of libraries.splice(0)) await g.stop();
  await world.cleanup();
});

/** A computer's genres, kept in its clone of the notes (as NotesRuntime.musicRepo does). */
async function genres(m: Machine, name = m.name): Promise<MusicGenres> {
  const store = new NoteStore({ root: m.dir, worktreeLock: m.lock, machineName: name });
  const repo: GenreRepo = {
    name: syncFileName(name),
    synced: true,
    readAll: () => store.readSyncedFiles(MUSIC_SYNC_DIR),
    write: (text) => store.writeSyncedFile(MUSIC_SYNC_DIR, syncFileName(name), text),
  };
  const g = new MusicGenres({ writeDelay: 10 });
  libraries.push(g);
  await g.setRepo(repo);
  return g;
}

test("music genres: given on one computer, they reach the other; taken off there, they go here too", async () => {
  const A = world.machine("A");
  A.write("Home/a.md", "# A\n");
  await A.sync();
  const B = world.machine("B");
  await B.sync();
  const a = await genres(A);
  const b = await genres(B);
  await a.list();
  assert.equal(A.exists(".music/A.json"), false, "nothing written while there's nothing to say");

  await a.set({ Radiohead: ["Rock", "Electronic"], Lorde: ["Pop"] });
  await a.flush();
  assert.ok(A.exists(".music/A.json"));
  assert.equal(A.read(".music/A.json").trim().split("\n").length, 1, "one line");
  assert.equal((await A.sync()).state, "synced");

  assert.equal((await B.sync()).state, "synced");
  await b.pulled(); // nobody asked on B yet: nothing read
  assert.deepEqual((await b.list()).artists, { Lorde: ["Pop"], Radiohead: ["Rock", "Electronic"] });

  // B takes Lorde's off and gives Radiohead another; A gets both.
  await b.set({ Lorde: [], Radiohead: ["Rock", "Electronic", "Alt rock"] });
  await b.flush();
  assert.equal((await B.sync()).state, "synced");
  assert.equal((await A.sync()).state, "synced");
  await a.pulled();
  assert.deepEqual((await a.list()).artists, { Lorde: [], Radiohead: ["Rock", "Electronic", "Alt rock"] });

  // Each wrote only its own file; no conflict copies, no markers, nothing in the note list's folders.
  for (const m of [A, B]) {
    assert.deepEqual(m.files().filter((f) => f.includes("music")).map((f) => f.split(path.sep).join("/")), [".music/A.json", ".music/B.json"]);
    for (const f of [".music/A.json", ".music/B.json"]) assert.ok(!hasConflictMarkers(m.read(f)));
  }
});

test("music genres: two computers with the same name change their file at once: merged, no conflict copy", async () => {
  const A = world.machine("A");
  A.write("Home/a.md", "# A\n");
  await A.sync();
  const resolved: string[] = [];
  const B = world.machine("B", { duringResolve: (p) => void resolved.push(p) });
  await B.sync();
  const a = await genres(A, "laptop");
  const b = await genres(B, "laptop");
  await a.set({ Radiohead: ["Rock"] });
  await b.set({ Lorde: ["Pop"] });
  await a.flush();
  await b.flush();
  assert.equal((await A.sync()).state, "synced");
  const s = await B.sync();
  assert.equal(s.state, "synced", s.message ?? "");
  assert.equal((await A.sync()).state, "synced");
  assert.deepEqual(resolved, [".music/laptop.json"], "git really conflicted on it, and the app merged it");
  for (const m of [A, B]) {
    assert.ok(!m.files().some((f) => f.includes("conflict")), `${m.name}: no conflict copy`);
    assert.deepEqual(Object.keys(parseGenres(m.read(".music/laptop.json"))).sort(), ["Lorde", "Radiohead"], `${m.name}: both kept`);
  }
  await a.pulled();
  await b.pulled();
  assert.deepEqual((await a.list()).artists, { Lorde: ["Pop"], Radiohead: ["Rock"] });
  assert.deepEqual((await b.list()).artists, { Lorde: ["Pop"], Radiohead: ["Rock"] });
});

test("music genres: a .music folder that isn't at the top of the notes is an ordinary file in a conflict (a conflict copy, not merged as genres)", async () => {
  const A = world.machine("A");
  A.write("Home/a.md", "# A\n");
  await A.sync();
  const B = world.machine("B");
  await B.sync();
  A.write("Home/.music/laptop.json", '{"mine":"A"}\n');
  B.write("Home/.music/laptop.json", '{"mine":"B"}\n');
  assert.equal((await A.sync()).state, "synced");
  assert.equal((await B.sync()).state, "conflict", "kept as a conflict copy, as any file would be");
  const files = B.files().map((f) => f.split(path.sep).join("/"));
  assert.ok(files.some((f) => f.startsWith("Home/.music/laptop (conflict")), `a conflict copy: ${files.join(", ")}`);
  for (const f of files.filter((f) => f.startsWith("Home/.music/"))) assert.ok(!B.read(f).includes("music player"), `${f} wasn't rewritten as genres`);
});
