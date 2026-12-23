// The music player's genres on the server (server/musicgenres.ts): read only when
// asked, written to this computer's file a moment after a change, other computers'
// files taken in, and nothing written for someone who never used them.

import assert from "node:assert/strict";
import { test } from "node:test";
import { GenreError, MusicGenres, type GenreRepo } from "../../server/musicgenres.ts";
import { formatGenres, parseGenres } from "../../shared/musicgenres.ts";

/** A notes folder's files, in memory. */
function fakeRepo(files: Record<string, string> = {}, name = "A.json"): GenreRepo & { files: Record<string, string>; reads: number; writes: number } {
  const r = {
    name,
    synced: true,
    files,
    reads: 0,
    writes: 0,
    readAll: async () => {
      r.reads++;
      return Object.entries(r.files).map(([n, text]) => ({ name: n, text }));
    },
    write: async (text: string) => {
      r.writes++;
      r.files[name] = text;
    },
  };
  return r;
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

test("music genres: nothing is read until asked; then every computer's file, merged", async () => {
  const repo = fakeRepo({ "B.json": formatGenres({ Radiohead: { genres: ["Rock"], at: 10 } }), "C.json": formatGenres({ Radiohead: { genres: ["Rock", "Electronic"], at: 20 }, Lorde: { genres: [], at: 5 } }) });
  const events: number[] = [];
  const g = new MusicGenres({ onChange: (v) => events.push(v), writeDelay: 5 });
  await g.setRepo(repo);
  assert.equal(repo.reads, 0, "not read at start-up");
  assert.deepEqual(events, [], "no event for a page that never asked");
  const list = await g.list();
  assert.equal(repo.reads, 1);
  assert.deepEqual(list.artists, { Lorde: [], Radiohead: ["Rock", "Electronic"] }, "the later setting; none given is listed as none");
  assert.equal(list.available, true);
  assert.equal(list.synced, true);
  await g.list();
  assert.equal(repo.reads, 1, "read once");
  await g.stop();
  assert.equal(repo.writes, 0, "nothing changed here: nothing written");
});

test("music genres: a change shows at once, is written a moment later in one write, and its JSON is made once per version", async () => {
  const repo = fakeRepo();
  const events: number[] = [];
  const g = new MusicGenres({ onChange: (v) => events.push(v), writeDelay: 20 });
  await g.setRepo(repo);
  const before = await g.listJson();
  assert.equal((await g.listJson()).body, before.body);
  let list = await g.set({ Radiohead: ["Rock", " rock", "Alt rock"] });
  assert.deepEqual(list.artists, { Radiohead: ["Rock", "Alt rock"] });
  list = await g.set({ Bjork: ["Pop"] });
  assert.equal(events.length, 2);
  assert.ok(events[1] > events[0], "versions go up");
  assert.notEqual((await g.listJson()).version, before.version);
  assert.equal(repo.writes, 0, "not yet");
  await tick(60);
  assert.equal(repo.writes, 1, "two changes, one write");
  const saved = parseGenres(repo.files["A.json"]);
  assert.deepEqual(Object.keys(saved).sort(), ["Bjork", "Radiohead"]);
  // The same genres again: no change, no event, no write.
  await g.set({ Bjork: ["Pop"] });
  assert.equal(events.length, 2);
  // Taking them all off keeps the artist, with none, so an older file elsewhere can't bring them back.
  await g.set({ Bjork: [] });
  await g.stop();
  assert.equal(repo.writes, 2, "stop writes what's waiting");
  assert.deepEqual(parseGenres(repo.files["A.json"]).Bjork.genres, []);
  assert.deepEqual((await g.list()).artists, { Bjork: [], Radiohead: ["Rock", "Alt rock"] });
});

test("music genres: none is kept for an artist never given any (it takes off the ones their songs' tags say)", async () => {
  const repo = fakeRepo({});
  const g = new MusicGenres({ writeDelay: 5 });
  await g.setRepo(repo);
  assert.deepEqual((await g.set({ Lorde: [] })).artists, { Lorde: [] });
  const { version } = await g.list();
  await g.set({ Lorde: [], Nobody: null });
  assert.equal((await g.list()).version, version, "the same again: no change");
  await g.flush();
  assert.deepEqual(parseGenres(repo.files["A.json"]).Lorde.genres, []);
  // Back to not given: no longer listed, and kept as that, so an older file elsewhere doesn't bring "none" back.
  assert.deepEqual((await g.set({ Lorde: null })).artists, {});
  await g.stop();
  assert.equal(parseGenres(repo.files["A.json"]).Lorde.genres, null);
});

test("music genres: a change here beats an older one from another computer, even with that computer's clock ahead", async () => {
  const future = Date.now() + 60_000;
  const repo = fakeRepo({ "B.json": formatGenres({ Radiohead: { genres: ["Rock"], at: future } }) });
  const g = new MusicGenres({ writeDelay: 5 });
  await g.setRepo(repo);
  await g.set({ Radiohead: ["Jazz"] });
  await g.flush();
  const mine = parseGenres(repo.files["A.json"]).Radiohead;
  assert.deepEqual(mine.genres, ["Jazz"]);
  assert.ok(mine.at > future);
  // Another computer's later change comes in with a sync.
  repo.files["B.json"] = formatGenres({ Radiohead: { genres: ["Folk"], at: mine.at + 1 } });
  await g.pulled();
  assert.deepEqual((await g.list()).artists.Radiohead, ["Folk"]);
  await g.stop();
});

test("music genres: bad requests, and no notes folder", async () => {
  const g = new MusicGenres();
  await assert.rejects(g.set(null), (e: GenreError) => e.status === 400);
  await assert.rejects(g.set({}), (e: GenreError) => e.status === 400);
  await assert.rejects(g.set({ "  ": ["Rock"] }), (e: GenreError) => e.status === 400);
  await assert.rejects(g.set({ Radiohead: "Rock" }), (e: GenreError) => e.status === 400);
  // No notes folder (the setup screen): nothing to show, and nothing can be kept.
  assert.equal((await g.list()).available, false);
  await assert.rejects(g.set({ Radiohead: ["Rock"] }), (e: GenreError) => e.status === 409);
});

test("music genres: switching notes folders writes what's waiting to the old one and reads the new one when asked", async () => {
  const oldRepo = fakeRepo();
  const newRepo = fakeRepo({ "B.json": formatGenres({ Lorde: { genres: ["Pop"], at: 5 } }) });
  const events: number[] = [];
  const g = new MusicGenres({ onChange: (v) => events.push(v), writeDelay: 10_000 });
  await g.setRepo(oldRepo);
  await g.set({ Radiohead: ["Rock"] });
  const n = events.length;
  await g.setRepo(newRepo);
  assert.equal(oldRepo.writes, 1, "the waiting change went to the old folder");
  assert.equal(events.length, n + 1, "pages that had them are told to ask again");
  assert.equal(newRepo.reads, 0);
  assert.deepEqual((await g.list()).artists, { Lorde: ["Pop"] }, "only the new folder's");
  await g.stop();
  assert.equal(newRepo.writes, 0);
});

test("music genres: a sync that brings files before anyone asked reads nothing", async () => {
  const repo = fakeRepo();
  const g = new MusicGenres();
  await g.setRepo(repo);
  await g.pulled();
  assert.equal(repo.reads, 0);
  await g.stop();
});
