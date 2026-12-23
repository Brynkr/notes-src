import assert from "node:assert/strict";
import { test } from "node:test";
import { type AudioStore, Backlog, type BacklogDeps, type Job, type Trouble } from "../../web/ui/dictqueue.ts";

const RATE = 16000;
/** A piece of sound that says which one it is. */
const sound = (n: number, secs = 1): Int16Array => new Int16Array(RATE * secs).fill(n);
const job = (id: string, path = `Home/${id}.md`): Job => ({ id, path, meeting: false, log: null, place: null, pieces: [] });
const settle = (ms = 5) => new Promise((r) => setTimeout(r, ms));
/** Waits for something that takes as long as it takes (retries, on a busy computer). */
const until = async (ok: () => boolean) => {
  for (const t0 = Date.now(); !ok() && Date.now() - t0 < 5000; ) await settle();
};

/** The database's stand-in. `full`: nothing can be kept. */
class FakeStore implements AudioStore {
  saved = new Map<string, Job>();
  sounds = new Map<string, Int16Array>();
  full = false;
  async save(j: Job, audio?: { key: string; pcm: Int16Array }) {
    if (this.full) return false;
    this.saved.set(j.id, j);
    if (audio) this.sounds.set(audio.key, audio.pcm);
    return true;
  }
  async drop(j: Job, keys: string[]) {
    this.saved.set(j.id, j);
    for (const k of keys) this.sounds.delete(k);
  }
  async remove(j: Job) {
    this.saved.delete(j.id);
    for (const k of [...this.sounds.keys()]) if (k.startsWith(`${j.id}:`)) this.sounds.delete(k);
  }
  async audio(key: string) {
    return this.sounds.get(key) ?? null;
  }
  async jobs() {
    return [...this.saved.values()];
  }
}

function setup(over: Partial<BacklogDeps> = {}) {
  const store = new FakeStore();
  const words: string[] = [];
  const done: string[] = [];
  const skipped: string[] = [];
  let open: (() => void)[] = [];
  const state = { gated: false, running: 0, most: 0, calls: 0 };
  const backlog = new Backlog({
    store,
    transcribe: async (pcm) => {
      state.calls++;
      state.most = Math.max(state.most, ++state.running);
      if (state.gated) await new Promise<void>((r) => open.push(r));
      state.running--;
      return `w${pcm[0]}`;
    },
    put: async (j, text, start) => void words.push(`${j.path}@${start}:${text}`),
    trouble: () => "stop",
    changed: () => undefined,
    skipped: (e) => void skipped.push((e as Error).message),
    done: (j) => void done.push(j.id),
    retryMs: 5,
    ...over,
  });
  const next = async () => {
    const o = open;
    open = [];
    for (const f of o) f();
    await settle();
  };
  return { store, words, done, skipped, state, backlog, next };
}

test("dictation queue: slower than speech, the words trail in, in order and one at a time, after the stop too", async () => {
  const t = setup();
  t.state.gated = true;
  t.backlog.begin(job("a"), false);
  for (let i = 1; i <= 4; i++) t.backlog.add("a", sound(i), i, RATE);
  await settle();
  assert.equal(t.backlog.behind, 4);
  await t.next();
  assert.deepEqual(t.words, ["Home/a.md@1:w1"]);
  t.backlog.end("a");
  assert.deepEqual(t.done, []);
  for (let i = 0; i < 3; i++) await t.next();
  assert.deepEqual(t.words.map((w) => w.split(":")[1]), ["w1", "w2", "w3", "w4"]);
  assert.equal(t.state.most, 1);
  assert.deepEqual(t.done, ["a"]);
  assert.equal(t.backlog.behind, 0);
  assert.deepEqual([t.store.saved.size, t.store.sounds.size], [0, 0], "nothing of the recording is left on the disk");
});

test("dictation queue: held, nothing is transcribed until the recording stops", async () => {
  const t = setup();
  t.backlog.begin(job("a"), true);
  t.backlog.add("a", sound(1), 0, RATE);
  t.backlog.add("a", sound(2), 1, RATE);
  await settle();
  assert.equal(t.state.calls, 0);
  assert.equal(t.store.sounds.size, 2, "the sound is on the disk meanwhile");
  t.backlog.end("a");
  await settle();
  assert.deepEqual(t.words.map((w) => w.split(":")[1]), ["w1", "w2"]);
});

test("dictation queue: a closed window's recording is carried on by the next one, without the pieces already done", async () => {
  const t = setup();
  t.state.gated = true;
  t.backlog.begin(job("a"), false);
  for (let i = 1; i <= 3; i++) t.backlog.add("a", sound(i), i, RATE);
  await settle();
  await t.next(); // the first is done, the second is being done as the window closes
  const left = structuredClone(await t.store.jobs());
  assert.deepEqual(left[0].pieces.map((p) => p.start), [2, 3]);

  const u = setup();
  u.store.saved = new Map(left.map((j) => [j.id, j]));
  u.store.sounds = new Map(t.store.sounds);
  for (const j of left) u.backlog.adopt(j);
  await settle();
  assert.deepEqual(u.words, ["Home/a.md@2:w2", "Home/a.md@3:w3"]);
  assert.deepEqual([u.store.saved.size, u.store.sounds.size], [0, 0]);
});

test("dictation queue: where the sound can't be kept it waits in memory", async () => {
  const t = setup();
  t.store.full = true;
  t.backlog.begin(job("a"), true);
  t.backlog.add("a", sound(7), 0, RATE);
  await settle();
  t.backlog.end("a");
  await settle();
  assert.deepEqual(t.words, ["Home/a.md@0:w7"]);
});

test("dictation queue: the first recording is finished before a second one's words", async () => {
  const t = setup();
  t.state.gated = true;
  t.backlog.begin(job("a"), false);
  t.backlog.add("a", sound(1), 0, RATE);
  t.backlog.add("a", sound(2), 1, RATE);
  t.backlog.end("a");
  t.backlog.begin(job("b"), false);
  t.backlog.add("b", sound(3), 0, RATE);
  for (let i = 0; i < 3; i++) await t.next();
  assert.deepEqual(t.words.map((w) => w.split(":")[1]), ["w1", "w2", "w3"]);
  assert.deepEqual(t.done, ["a"]);
});

test("dictation queue: failures: a second go, then it stops and keeps the sound; the server away is waited for; an unusable piece is passed over", async () => {
  let fail = 1;
  let kind: Trouble = "stop";
  let calls = 0;
  const t = setup({
    transcribe: async (pcm) => {
      calls++;
      if (fail-- > 0) throw new Error("no");
      return `w${pcm[0]}`;
    },
    trouble: () => kind,
  });
  t.backlog.begin(job("a"), false);
  t.backlog.add("a", sound(1), 0, RATE);
  await settle();
  assert.deepEqual([t.words.length, t.backlog.paused, calls], [1, false, 2], "once: tried again by itself");

  fail = 2;
  t.backlog.add("a", sound(2), 1, RATE);
  await settle();
  assert.deepEqual([t.words.length, t.backlog.paused, t.backlog.error, t.backlog.behind], [1, true, "no", 1]);
  assert.equal(t.store.sounds.size, 1);
  t.backlog.go();
  await settle();
  assert.deepEqual([t.words.length, t.backlog.paused, t.backlog.error], [2, false, null]);

  kind = "retry";
  fail = 3;
  t.backlog.add("a", sound(3), 2, RATE);
  await until(() => t.words.length === 3 && t.backlog.error === null);
  assert.deepEqual([t.words.length, t.backlog.paused, t.backlog.error], [3, false, null]);

  kind = "skip";
  fail = 1;
  t.backlog.add("a", sound(4), 3, RATE);
  t.backlog.add("a", sound(5), 4, RATE);
  await settle();
  assert.deepEqual(t.words.map((w) => w.split(":")[1]), ["w1", "w2", "w3", "w5"]);
  assert.deepEqual(t.skipped, ["no"]);
});

test("dictation queue: pause, and throwing away what waits (the piece in hand too, not what's being recorded)", async () => {
  const t = setup();
  t.state.gated = true;
  t.backlog.begin(job("a"), false);
  for (let i = 1; i <= 3; i++) t.backlog.add("a", sound(i), i, RATE);
  t.backlog.end("a");
  await settle();
  t.backlog.pause();
  await t.next();
  await t.next();
  assert.equal(t.words.length, 1, "the piece in hand is finished, no more");
  t.backlog.go();
  await settle();
  t.backlog.begin(job("b"), false);
  t.backlog.add("b", sound(9), 0, RATE);
  const thrown = t.backlog.discard();
  await t.next();
  await thrown;
  await t.next();
  assert.deepEqual(t.words, ["Home/a.md@1:w1", "Home/b.md@0:w9"]);
  assert.equal(t.store.saved.has("a"), false);
});

test("dictation queue: words follow a renamed note, and its project log", async () => {
  const t = setup();
  t.state.gated = true;
  t.backlog.begin({ ...job("a", "Work/old.md"), log: "Work/log.md" }, false);
  t.backlog.add("a", sound(1), 0, RATE);
  await settle();
  t.backlog.renamed("Work/old.md", "Work/new.md");
  t.backlog.renamed("Work/log.md", "Work/log2.md");
  await settle();
  const kept = (await t.store.jobs())[0];
  assert.deepEqual([kept.path, kept.log], ["Work/new.md", "Work/log2.md"]);
  await t.next();
  assert.deepEqual(t.words, ["Work/new.md@0:w1"]);
});
