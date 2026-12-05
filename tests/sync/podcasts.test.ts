// The podcast player's state travels with the notes (shared/podcastsync.ts):
// each computer writes .podcasts/<name>.json, sync carries it, the others take
// in what's newer. Two computers with one name are merged, never left as a
// conflict copy.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { NoteStore } from "../../server/notes.ts";
import { Podcasts, type PodcastRepo } from "../../server/podcasts.ts";
import { parseSynced, syncFileName } from "../../shared/podcastsync.ts";
import { hasConflictMarkers, makeWorld, tempDir, type Machine, type World } from "../helpers.ts";
// @ts-expect-error: plain JS helper shared with the UI tests
import { startFakePodcasts } from "../fakepodcasts.mjs";

let fake: { base: string; feedUrl(key: string): string; close(): Promise<void> };
before(async () => {
  fake = await startFakePodcasts();
});
after(async () => {
  await fake.close();
});

let world: World;
const libraries: Podcasts[] = [];
beforeEach(async () => {
  world = await makeWorld();
});
afterEach(async () => {
  for (const p of libraries.splice(0)) await p.stop();
  await world.cleanup();
});

/** A computer's podcast library, kept in its clone of the notes (as NotesRuntime.podcastRepo does). */
async function library(m: Machine, name = m.name): Promise<Podcasts> {
  const store = new NoteStore({ root: m.dir, worktreeLock: m.lock, machineName: name });
  const repo: PodcastRepo = {
    name: syncFileName(name),
    synced: true,
    readAll: () => store.readPodcastFiles(),
    write: (text) => store.writePodcastFile(syncFileName(name), text),
  };
  const dir = path.join(world.root, `data-${m.name}`);
  fs.mkdirSync(dir, { recursive: true });
  const p = new Podcasts({ dir, directory: fake.base, refreshEvery: 0, repoDelays: { soon: 10, progress: 10, progressMax: 50 } });
  libraries.push(p);
  await p.ready();
  await p.setRepo(repo);
  return p;
}

test("podcasts: follows, positions, played marks and the playlist go to the other computer, and back", async () => {
  const A = world.machine("A");
  A.write("Home/a.md", "# A\n");
  await A.sync();
  const B = world.machine("B");
  await B.sync();
  const a = await library(A);
  const b = await library(B);
  assert.equal(A.exists(".podcasts/A.json"), false, "nothing written while there's nothing to say");

  // A follows a podcast, gets 2 s into one episode, finishes another, queues a third.
  const kiwi = await a.subscribe(fake.feedUrl("kiwi"));
  const [kereru, tui, fantail] = kiwi.episodes;
  a.setProgress(kereru.id, { pos: 2, dur: 4 });
  a.markPlayed([tui.id], true);
  a.setQueue([fantail.id]);
  await a.flushRepo();
  assert.ok(A.exists(".podcasts/A.json"));
  assert.equal(A.read(".podcasts/A.json").trim().split("\n").length, 1, "one line");
  assert.equal((await A.sync()).state, "synced");

  // B syncs: it follows the podcast too (and reads its feed), and knows where A got to.
  assert.equal((await B.sync()).state, "synced");
  await b.pullFromRepo();
  await waitFor(() => b.list().episodes.length === 3, "B read the feed");
  const lb = b.list();
  assert.deepEqual(lb.podcasts.map((p) => p.url), [fake.feedUrl("kiwi")]);
  assert.equal(lb.state[kereru.id].pos, 2);
  assert.equal(lb.state[tui.id].played, true);
  assert.deepEqual(lb.queue, [fantail.id]);
  assert.equal(lb.synced, true);
  assert.equal(lb.podcasts[0].autoDownload, false, "downloading stays per computer");

  // B listens further, marks the tūī unplayed, and unfollows nothing yet; A takes it in.
  b.setProgress(kereru.id, { pos: 3, dur: 4 });
  b.markPlayed([tui.id], false);
  await b.flushRepo();
  assert.equal((await B.sync()).state, "synced");
  assert.equal((await A.sync()).state, "synced");
  await a.pullFromRepo();
  assert.equal(a.list().state[kereru.id].pos, 3, "the later position");
  assert.equal(a.list().state[tui.id], undefined, "unplayed again");

  // B unfollows: A does too.
  await b.unsubscribe(fake.feedUrl("kiwi"));
  await b.flushRepo();
  await B.sync();
  await A.sync();
  await a.pullFromRepo();
  assert.deepEqual(a.list().podcasts, []);

  // Each wrote only its own file; no conflict copies, no markers.
  for (const m of [A, B]) {
    assert.deepEqual(m.files().filter((f) => f.includes("podcasts")).map((f) => f.split(path.sep).join("/")), [".podcasts/A.json", ".podcasts/B.json"]);
    for (const f of [".podcasts/A.json", ".podcasts/B.json"]) assert.ok(!hasConflictMarkers(m.read(f)));
  }
});

test("podcasts: two computers with the same name change their file at once: merged, no conflict copy", async () => {
  const A = world.machine("A");
  A.write("Home/a.md", "# A\n");
  await A.sync();
  const resolved: string[] = [];
  const B = world.machine("B", { duringResolve: (p) => void resolved.push(p) });
  await B.sync();
  const a = await library(A, "laptop");
  const b = await library(B, "laptop");
  await a.subscribe(fake.feedUrl("kiwi"));
  await b.subscribe(fake.feedUrl("code"));
  await a.flushRepo();
  await b.flushRepo();
  assert.equal((await A.sync()).state, "synced");
  const s = await B.sync();
  assert.equal(s.state, "synced", s.message ?? "");
  assert.equal((await A.sync()).state, "synced");
  assert.deepEqual(resolved, [".podcasts/laptop.json"], "git really conflicted on it, and the app merged it");
  for (const m of [A, B]) {
    assert.ok(!m.files().some((f) => f.includes("conflict")), `${m.name}: no conflict copy`);
    const follows = Object.keys(parseSynced(m.read(".podcasts/laptop.json")).follows).sort();
    assert.deepEqual(follows, [fake.feedUrl("code"), fake.feedUrl("kiwi")].sort(), `${m.name}: both follows kept`);
  }
  await a.pullFromRepo();
  await b.pullFromRepo();
  assert.equal(a.list().podcasts.length, 2);
  assert.equal(b.list().podcasts.length, 2);
});

test("podcasts: positions wait a little (a pause), follows don't; stopping writes what's waiting", async () => {
  const A = world.machine("A");
  A.write("Home/a.md", "# A\n");
  await A.sync();
  const dir = await tempDir("notes-pod-delay-");
  const store = new NoteStore({ root: A.dir, worktreeLock: A.lock, machineName: "A" });
  const writes: string[] = [];
  const p = new Podcasts({ dir, directory: fake.base, refreshEvery: 0, repoDelays: { soon: 30, progress: 400, progressMax: 1500 } });
  try {
    await p.setRepo({ name: "A.json", readAll: () => store.readPodcastFiles(), write: async (t) => void writes.push(t) });
    const kiwi = await p.subscribe(fake.feedUrl("kiwi"));
    await waitFor(() => writes.length === 1, "the follow is written soon");
    // Playing: positions every few ms here (every 10 s in the app) are held back until they stop.
    for (let i = 1; i <= 5; i++) {
      p.setProgress(kiwi.episodes[0].id, { pos: i, dur: 4 });
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(writes.length, 1, "not yet");
    await waitFor(() => writes.length === 2, "written once they stopped");
    assert.equal(parseSynced(writes[1]).episodes[kiwi.episodes[0].id].pos, 5);
    // Stopping writes the latest at once.
    p.setProgress(kiwi.episodes[0].id, { pos: 3.5, dur: 4 });
    await p.stop();
    assert.equal(writes.length, 3);
    assert.equal(parseSynced(writes[2]).episodes[kiwi.episodes[0].id].pos, 3.5);
  } finally {
    await p.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function waitFor(fn: () => boolean, what: string, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > until) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
