import assert from "node:assert/strict";
import { test } from "node:test";
import { isSilentAudio, pauseWhenTurnedDown, SystemSilence } from "../../web/pauseatzero.ts";

/** Enough of an <audio> element: volume, muted, paused, and "volumechange" when they change. */
class FakeAudio extends EventTarget {
  paused = false;
  private v = 0.8;
  private m = false;
  get volume(): number {
    return this.v;
  }
  set volume(v: number) {
    this.v = v;
    this.dispatchEvent(new Event("volumechange"));
  }
  get muted(): boolean {
    return this.m;
  }
  set muted(m: boolean) {
    this.m = m;
    this.dispatchEvent(new Event("volumechange"));
  }
}

test("the player's own volume: turned to 0 or muted while playing pauses it", () => {
  const audio = new FakeAudio();
  let pauses = 0;
  let enabled = true;
  pauseWhenTurnedDown(audio, () => enabled, () => {
    pauses++;
    audio.paused = true;
  });
  audio.volume = 0.3;
  assert.equal(pauses, 0, "turning it down a bit doesn't");
  audio.volume = 0;
  assert.equal(pauses, 1, "to 0 does");

  audio.volume = 0.5;
  audio.paused = false; // played again
  audio.muted = true;
  assert.equal(pauses, 2, "muting does");

  audio.muted = false;
  audio.paused = false;
  audio.volume = 0.004;
  assert.equal(pauses, 3, "under half a percent counts as 0 (the slider rounds)");
  assert.equal(isSilentAudio(audio), true);
});

test("the player's own volume: not when paused, not when already silent, not with the setting off", () => {
  const audio = new FakeAudio();
  let pauses = 0;
  let enabled = true;
  pauseWhenTurnedDown(audio, () => enabled, () => pauses++);
  audio.paused = true;
  audio.volume = 0;
  assert.equal(pauses, 0, "already paused");
  audio.paused = false; // play pressed with the volume at 0: plays, silently
  audio.muted = true;
  assert.equal(pauses, 0, "already silent: muting too isn't a turn down");
  audio.muted = false;
  audio.volume = 0.5;
  enabled = false;
  audio.volume = 0;
  assert.equal(pauses, 0, "setting off");
});

test("the computer's volume: only the turn to silent while watching pauses", () => {
  const s = new SystemSilence();
  assert.equal(s.event(true), false, "not watching (not playing): ignored");
  s.start();
  s.answered(false);
  assert.equal(s.event(false), false);
  assert.equal(s.event(true), true, "turned to 0: pause");
  assert.equal(s.event(true), false, "still 0");
  assert.equal(s.event(false), false, "turned back up: nothing starts");
  s.stop();
  assert.equal(s.event(true), false, "stopped watching");
});

test("the computer's volume: playing while it's already silent doesn't pause", () => {
  const s = new SystemSilence();
  s.start();
  s.answered(null); // the server had no reading yet
  assert.equal(s.event(true), false, "the first reading only says how it is");
  assert.equal(s.event(false), false);
  assert.equal(s.event(true), true);

  const t = new SystemSilence();
  t.start();
  t.answered(true);
  assert.equal(t.event(true), false);

  // The first reading's event can arrive before the answer: the answer doesn't overwrite it.
  const u = new SystemSilence();
  u.start();
  assert.equal(u.event(false), false);
  u.answered(null);
  assert.equal(u.event(true), true);

  // A new start forgets what was heard before (it may have changed while nobody watched).
  const v = new SystemSilence();
  v.start();
  v.event(false);
  v.stop();
  v.start();
  assert.equal(v.event(true), false, "not known since starting again: just recorded");
});
