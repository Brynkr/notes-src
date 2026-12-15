import assert from "node:assert/strict";
import { test } from "node:test";
import { indexAfterMove, QUEUE_KEY, queueText, readSaved, STATE_KEY, stateText } from "../../web/ui/musicstore.ts";
import type { SavedState } from "../../web/ui/musicstore.ts";

const store = (values: Record<string, string>) => (key: string) => values[key] ?? null;
const state: SavedState = { index: 1, position: 12.5, volume: 0.4, muted: true, shuffle: true, repeat: "all", hidden: true, finished: false };

test("nothing saved: an empty queue and the defaults", () => {
  assert.deepEqual(readSaved(store({})), {
    queue: [],
    order: null,
    queueStored: false,
    index: -1,
    position: 0,
    volume: 0.8,
    muted: false,
    shuffle: false,
    repeat: "off",
    hidden: false,
    finished: false,
  });
});

test("the two values come back as they were written", () => {
  const saved = readSaved(store({ [STATE_KEY]: stateText(state, "b"), [QUEUE_KEY]: queueText({ queue: ["a", "b", "c"], order: ["c", "b", "a"] }) }));
  assert.deepEqual(saved, { ...state, queue: ["a", "b", "c"], order: ["c", "b", "a"], queueStored: true });
});

test("the small value has no queue in it, whatever the queue's size", () => {
  const text = stateText(state, "b");
  assert.ok(text.length < 200, text);
  assert.equal("queue" in JSON.parse(text), false);
  assert.equal("order" in JSON.parse(text), false);
});

test("a value from before 15 Dec 2026 (everything in one) still loads, and says the queue isn't stored on its own", () => {
  const old = JSON.stringify({ queue: ["a", "b", "c"], order: ["b", "a", "c"], index: 2, position: 61.25, volume: 0.5, muted: false, shuffle: true, repeat: "one", hidden: false, finished: true });
  assert.deepEqual(readSaved(store({ [STATE_KEY]: old })), {
    queue: ["a", "b", "c"],
    order: ["b", "a", "c"],
    queueStored: false,
    index: 2,
    position: 61.25,
    volume: 0.5,
    muted: false,
    shuffle: true,
    repeat: "one",
    hidden: false,
    finished: true,
  });
});

test("once the queue has its own value, a queue left in the small one is ignored", () => {
  const old = JSON.stringify({ queue: ["x"], order: null, index: 0 });
  const saved = readSaved(store({ [STATE_KEY]: old, [QUEUE_KEY]: queueText({ queue: ["a", "b"], order: null }) }));
  assert.deepEqual([saved.queue, saved.queueStored], [["a", "b"], true]);
});

test("the place follows its song when the two values disagree", () => {
  // Another queue was saved over this one: the song is elsewhere in it.
  let saved = readSaved(store({ [STATE_KEY]: stateText(state, "b"), [QUEUE_KEY]: queueText({ queue: ["b", "x", "y"], order: null }) }));
  assert.deepEqual([saved.index, saved.position], [0, 12.5]);
  // Or not in it at all: the top of the queue, from the start, not "finished".
  saved = readSaved(store({ [STATE_KEY]: stateText({ ...state, finished: true }, "b"), [QUEUE_KEY]: queueText({ queue: ["x", "y"], order: null }) }));
  assert.deepEqual([saved.index, saved.position, saved.finished], [0, 0, false]);
  saved = readSaved(store({ [STATE_KEY]: stateText(state, "b"), [QUEUE_KEY]: queueText({ queue: [], order: null }) }));
  assert.deepEqual([saved.index, saved.position], [-1, 0]);
});

test("broken or odd values fall back to the defaults", () => {
  let saved = readSaved(store({ [STATE_KEY]: "{not json", [QUEUE_KEY]: "[1,2]" }));
  assert.deepEqual([saved.queue, saved.order, saved.index, saved.volume, saved.queueStored], [[], null, -1, 0.8, true]);
  saved = readSaved(store({ [STATE_KEY]: JSON.stringify({ index: "1", position: -3, volume: 7, repeat: "sometimes" }), [QUEUE_KEY]: JSON.stringify({ queue: ["a", 5, null, "b"], order: "no" }) }));
  assert.deepEqual([saved.queue, saved.order, saved.index, saved.position, saved.volume, saved.repeat], [["a", "b"], null, -1, 0, 1, "off"]);
  assert.deepEqual(readSaved(store({ [STATE_KEY]: "null", [QUEUE_KEY]: "null" })).queue, []);
});

test("indexAfterMove: the playing song stays the playing one wherever a moved song lands", () => {
  // The same as doing the move on a list and looking for the playing song.
  for (let n = 1; n <= 6; n++) {
    for (let index = 0; index < n; index++) {
      for (let from = 0; from < n; from++) {
        for (let to = 0; to < n; to++) {
          const list = Array.from({ length: n }, (_, i) => i);
          const [song] = list.splice(from, 1);
          list.splice(to, 0, song);
          assert.equal(indexAfterMove(index, from, to), list.indexOf(index), `${n} songs, playing ${index}, ${from} -> ${to}`);
        }
      }
    }
  }
});
