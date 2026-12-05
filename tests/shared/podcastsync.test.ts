import assert from "node:assert/strict";
import { test } from "node:test";
import { emptySynced, formatSynced, isPodcastSyncPath, mergeSynced, parseSynced, syncFileName, type SyncedPodcasts } from "../../shared/podcastsync.ts";

const FEED = "https://example.com/feed.xml";
const OTHER = "https://example.org/other.rss";

function state(o: Partial<SyncedPodcasts>): SyncedPodcasts {
  return { ...emptySynced(), ...o };
}

test("podcast sync file: one line, the same text for the same state, read back as written", () => {
  const s = state({
    follows: { [OTHER]: { added: 20, title: "Other", image: "" }, [FEED]: { added: 10, title: "Feed", image: "https://example.com/a.jpg" } },
    unfollows: { "https://example.net/gone": 30 },
    episodes: { "abcDEF123_-x": { pos: 61.26, dur: 3600, played: false, at: 40 }, zzz: { pos: 0, dur: null, played: true, at: 50 } },
    queue: { ids: ["zzz", "abcDEF123_-x"], at: 60 },
  });
  const text = formatSynced(s);
  assert.equal(text.split("\n").length, 2, "one line (and a newline)");
  assert.ok(text.endsWith("\n"));
  const back = parseSynced(text);
  assert.deepEqual(back.follows, s.follows);
  assert.deepEqual(back.unfollows, s.unfollows);
  assert.deepEqual(back.episodes["abcDEF123_-x"], { pos: 61.3, dur: 3600, played: false, at: 40 });
  assert.deepEqual(back.episodes.zzz, { pos: 0, dur: null, played: true, at: 50 });
  assert.deepEqual(back.queue, s.queue);
  // Key order doesn't change the text: a file is only rewritten when something really changed.
  const shuffled = state({ ...s, follows: { [FEED]: s.follows[FEED], [OTHER]: s.follows[OTHER] } });
  assert.equal(formatSynced(shuffled), text);
});

test("podcast sync file: anything broken reads as nothing, bad entries are skipped", () => {
  for (const bad of ["", "not json", "[1,2]", "null", "<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> x\n"]) assert.deepEqual(parseSynced(bad), emptySynced(), bad);
  const s = parseSynced(
    JSON.stringify({
      follow: { "javascript:alert(1)": { added: 1, title: "x" }, [FEED]: { added: "soon" }, [OTHER]: { added: 5, title: 7, image: "file:///etc/passwd" } },
      unfollow: { [FEED]: -1 },
      ep: { "../x": [1, 2, 0, 3], ok: [1, 2, 0], good: [12, 0, 1, 9] },
      queue: [5, ["good", "good", 3, "../y"]],
    }),
  );
  assert.deepEqual(Object.keys(s.follows), [OTHER]);
  assert.deepEqual(s.follows[OTHER], { added: 5, title: "", image: "" });
  assert.deepEqual(s.unfollows, {});
  assert.deepEqual(Object.keys(s.episodes), ["good"]);
  assert.deepEqual(s.episodes.good, { pos: 12, dur: null, played: true, at: 9 });
  assert.deepEqual(s.queue, { at: 5, ids: ["good"] });
});

test("podcast sync merge: the latest change to each thing wins, whichever way round", () => {
  const a = state({
    follows: { [FEED]: { added: 10, title: "Feed", image: "" } },
    episodes: { e1: { pos: 100, dur: 600, played: false, at: 50 }, e2: { pos: 0, dur: 600, played: true, at: 20 } },
    queue: { ids: ["e1"], at: 30 },
  });
  const b = state({
    follows: { [OTHER]: { added: 15, title: "Other", image: "" } },
    unfollows: { [FEED]: 12 },
    episodes: { e1: { pos: 40, dur: 600, played: false, at: 45 }, e2: { pos: 0, dur: 600, played: false, at: 25 } },
    queue: { ids: ["e2", "e1"], at: 35 },
  });
  const m = mergeSynced(a, b);
  assert.deepEqual(m, mergeSynced(b, a), "the same either way round");
  assert.deepEqual(Object.keys(m.follows), [OTHER], "unfollowed after it was followed: gone");
  assert.equal(m.unfollows[FEED], 12, "the unfollow is kept");
  assert.equal(m.episodes.e1.pos, 100, "the later position");
  assert.equal(m.episodes.e2.played, false, "marked unplayed later: unplayed");
  assert.deepEqual(m.queue.ids, ["e2", "e1"], "the later playlist");
  // Followed again later: the follow stands and the old unfollow goes.
  const again = mergeSynced(m, state({ follows: { [FEED]: { added: 13, title: "Feed", image: "" } } }));
  assert.ok(again.follows[FEED]);
  assert.equal(again.unfollows[FEED], undefined);
  // Merging with itself changes nothing.
  assert.deepEqual(mergeSynced(again, again), again);
});

test("podcast sync file names and paths", () => {
  assert.equal(syncFileName("DESKTOP-TSPFG4O"), "DESKTOP-TSPFG4O.json");
  assert.equal(syncFileName("Bryn's laptop"), "Bryn-s-laptop.json");
  assert.equal(syncFileName("../.."), "computer.json");
  assert.equal(syncFileName(""), "computer.json");
  assert.ok(isPodcastSyncPath(".podcasts/pi.json"));
  assert.ok(isPodcastSyncPath("notes/.podcasts/pi.json"));
  assert.ok(!isPodcastSyncPath("Home/.podcasts.md"));
  assert.ok(!isPodcastSyncPath(".podcasts/readme.md"));
  assert.ok(!isPodcastSyncPath("pi.json"));
});
