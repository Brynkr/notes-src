import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { isOutputEvent, isSilent, parseAmixer, parseHelperLine, parseOsascript, parsePactl, parseWpctl, SystemVolume, type VolumeReading } from "../../server/sysvolume.ts";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("system volume: reading the audio tools' output", () => {
  test("wpctl (PipeWire)", () => {
    assert.deepEqual(parseWpctl("Volume: 0.48\n"), { level: 0.48, muted: false });
    assert.deepEqual(parseWpctl("Volume: 0.40 [MUTED]\n"), { level: 0.4, muted: true });
    assert.deepEqual(parseWpctl("Volume: 0.00\n"), { level: 0, muted: false });
    assert.deepEqual(parseWpctl("Volume: 1.30\n"), { level: 1, muted: false }, "over 100% counts as full");
    assert.equal(parseWpctl("Object not found\n"), null);
  });
  test("pactl (PulseAudio): the loudest channel; Mute: yes", () => {
    const vol = "Volume: front-left: 26214 /  40% / -23.88 dB,   front-right: 19661 /  30% / -31.37 dB\n        balance -0.25\n";
    assert.deepEqual(parsePactl(vol, "Mute: no\n"), { level: 0.4, muted: false });
    assert.deepEqual(parsePactl(vol, "Mute: yes\n"), { level: 0.4, muted: true });
    assert.equal(parsePactl("", "Mute: no"), null);
  });
  test("amixer (ALSA): [off] on every channel is muted", () => {
    const on = "Simple mixer control 'Master',0\n  Mono:\n  Front Left: Playback 31456 [48%] [on]\n  Front Right: Playback 31456 [48%] [on]\n";
    assert.deepEqual(parseAmixer(on), { level: 0.48, muted: false });
    assert.deepEqual(parseAmixer(on.replaceAll("[on]", "[off]")), { level: 0.48, muted: true });
    assert.deepEqual(parseAmixer("  Mono: Playback 0 [0%] [-64.00dB] [on]\n"), { level: 0, muted: false });
    assert.equal(parseAmixer("amixer: Unable to find simple control 'Master',0\n"), null);
  });
  test("osascript (macOS)", () => {
    assert.deepEqual(parseOsascript("output volume:50, input volume:75, alert volume:100, output muted:false\n"), { level: 0.5, muted: false });
    assert.deepEqual(parseOsascript("output volume:50, input volume:75, alert volume:100, output muted:true\n"), { level: 0.5, muted: true });
    assert.deepEqual(parseOsascript("output volume:missing value, input volume:missing value, alert volume:100, output muted:false\n"), { level: 1, muted: false }, "an output without a volume: only mute counts");
    assert.equal(parseOsascript("execution error"), null);
  });
  test("pactl subscribe's events: a sink, the server or a card changing means read again; streams and clients don't", () => {
    // As `LC_ALL=C pactl subscribe` prints them (PulseAudio's pactl; pipewire-pulse answers the same).
    for (const line of ["Event 'change' on sink #53", "Event 'new' on sink #61", "Event 'remove' on sink #61", "Event 'change' on server #4294967295", "Event 'change' on card #42"]) {
      assert.equal(isOutputEvent(line), true, line);
    }
    for (const line of ["Event 'new' on sink-input #120", "Event 'change' on sink-input #120", "Event 'remove' on sink-input #120", "Event 'change' on source #3", "Event 'new' on source-output #9", "Event 'new' on client #57", "Event 'new' on module #30", "Connection failure: Connection refused", ""]) {
      assert.equal(isOutputEvent(line), false, line);
    }
  });
  test("the Windows helper's lines", () => {
    assert.deepEqual(parseHelperLine("0.42 0"), { level: 0.42, muted: false });
    assert.deepEqual(parseHelperLine("0 1"), { level: 0, muted: true });
    assert.equal(parseHelperLine("garbage"), null);
  });
  test("silent: muted, or under half a percent", () => {
    assert.equal(isSilent({ level: 0, muted: false }), true);
    assert.equal(isSilent({ level: 0.004, muted: false }), true);
    assert.equal(isSilent({ level: 0.4, muted: true }), true);
    assert.equal(isSilent({ level: 0.01, muted: false }), false);
  });
});

describe("system volume: watching", () => {
  /** A reader that gives whatever `now` says, counting the reads. */
  function fake() {
    const st = { now: { level: 0.5, muted: false } as VolumeReading | null, reads: 0 };
    return { st, reader: async () => (st.reads++, st.now) };
  }

  test("only while a window watches; tells each change, not each reading", async () => {
    const { st, reader } = fake();
    const said: boolean[] = [];
    const sv = new SystemVolume({ readers: [reader], interval: 10, onChange: (s) => said.push(s) });
    assert.equal(sv.available, true);
    await wait(40);
    assert.equal(st.reads, 0, "nothing read before anyone watches");

    assert.equal(sv.watch("window-aaaa", true), null, "no reading yet");
    await wait(40);
    assert.deepEqual(said, [false], "the first reading is told");
    st.now = { level: 0, muted: false };
    await wait(40);
    st.now = { level: 0, muted: true };
    await wait(40);
    assert.deepEqual(said, [false, true], "0 then muted: one change");
    st.now = { level: 0.3, muted: false };
    await wait(40);
    assert.deepEqual(said, [false, true, false]);
    assert.equal(sv.watch("window-bbbb", true), false, "a second window gets the state now");

    sv.watch("window-aaaa", false);
    const before = st.reads;
    await wait(40);
    assert.ok(st.reads > before, "still read while the other window watches");
    sv.release("window-bbbb");
    const after = st.reads;
    await wait(40);
    assert.ok(st.reads <= after + 1, "stopped once nobody watches");
    assert.equal(sv.silent, null, "forgotten once stopped");
  });

  test("tries each way in turn and keeps the first that works; gives up if none does", async () => {
    const { reader } = fake();
    let broken = 0;
    const said: boolean[] = [];
    const sv = new SystemVolume({ readers: [async () => (broken++, Promise.reject(new Error("no wpctl"))), reader], interval: 10, onChange: (s) => said.push(s) });
    sv.watch("window-aaaa", true);
    await wait(50);
    assert.deepEqual(said, [false]);
    assert.equal(broken, 1, "the missing tool isn't tried again");
    sv.stop();

    const none = new SystemVolume({ readers: [async () => null, async () => Promise.reject(new Error("no amixer"))], interval: 10, onChange: () => assert.fail("no readings") });
    none.watch("window-aaaa", true);
    await wait(30);
    assert.equal(none.available, false, "no audio tools: not offered");
    none.stop();
    assert.equal(new SystemVolume({ readers: [], onChange: () => undefined }).available, false);
  });

  test("a quick stop and start leaves one poll running, not two", async () => {
    const { st, reader } = fake();
    const sv = new SystemVolume({ readers: [reader], interval: 20, onChange: () => undefined });
    sv.watch("window-aaaa", true);
    sv.watch("window-aaaa", false);
    sv.watch("window-aaaa", true);
    await wait(30);
    const from = st.reads;
    await wait(200);
    assert.ok(st.reads - from <= 12, `about one read per 20 ms, got ${st.reads - from}`);
    sv.stop();
  });

  test("the Windows helper: started while watched, its lines read, stopped after", async () => {
    // A stand-in for notes-volume.exe: prints what the test writes to the file it watches.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notes-volume-"));
    const feed = path.join(dir, "feed.txt");
    const script = path.join(dir, "fake-volume.mjs");
    fs.writeFileSync(feed, "");
    fs.writeFileSync(
      script,
      `import fs from "node:fs";
let sent = 0;
setInterval(() => { const lines = fs.readFileSync(${JSON.stringify(feed)}, "utf8").split("\\n").filter(Boolean); for (; sent < lines.length; sent++) console.log(lines[sent]); }, 10);
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));`,
    );
    let spawned = 0;
    const exits: Promise<[number | null, string | null]>[] = [];
    const said: boolean[] = [];
    const sv = new SystemVolume({
      helper: script,
      onChange: (s) => said.push(s),
      spawnHelper: (file) => {
        spawned++;
        const p = spawn(process.execPath, [file], { stdio: ["pipe", "pipe", "ignore"] });
        exits.push(new Promise((resolve) => p.on("exit", (code, signal) => resolve([code, signal]))));
        return p;
      },
    });
    try {
      assert.equal(sv.available, true);
      assert.equal(spawned, 0);
      sv.watch("window-aaaa", true);
      sv.watch("window-bbbb", true);
      assert.equal(spawned, 1, "one helper for every window");
      fs.appendFileSync(feed, "0.5 0\n");
      await wait(400);
      fs.appendFileSync(feed, "0.5 1\n0 1\n");
      await wait(300);
      assert.deepEqual(said, [false, true]);
      sv.release("window-aaaa");
      sv.release("window-bbbb");
      fs.appendFileSync(feed, "0.7 0\n");
      await wait(200);
      assert.deepEqual(said, [false, true], "nothing after it was stopped");
      assert.deepEqual(await exits[0], [0, null], "its stdin closed, it ended by itself (not killed before it could)");
    } finally {
      sv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  /** A stand-in for `pactl subscribe`: prints what the test appends to `feed`; `dieAfterMs` > 0: exits with code 1 by itself. */
  function subscriber(dir: string, dieAfterMs = 0) {
    const feed = path.join(dir, "events.txt");
    const script = path.join(dir, "fake-subscribe.mjs");
    fs.writeFileSync(feed, "");
    fs.writeFileSync(
      script,
      `import fs from "node:fs";
let sent = 0;
setInterval(() => { const lines = fs.readFileSync(${JSON.stringify(feed)}, "utf8").split("\\n").filter(Boolean); for (; sent < lines.length; sent++) console.log(lines[sent]); }, 5);
${dieAfterMs ? `setTimeout(() => process.exit(1), ${dieAfterMs});` : ""}`,
    );
    const procs: ReturnType<typeof spawn>[] = [];
    return {
      procs,
      say: (...lines: string[]) => fs.appendFileSync(feed, lines.join("\n") + "\n"),
      clear: () => fs.writeFileSync(feed, ""),
      start: () => {
        const p = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "ignore"] });
        procs.push(p);
        return p;
      },
    };
  }
  const gone = (p: ReturnType<typeof spawn>) => p.exitCode !== null || p.signalCode !== null;

  test("with change events (pactl subscribe): read once, then only when a sink or the server changes; nothing left running after", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notes-volume-"));
    const { st, reader } = fake();
    const sub = subscriber(dir);
    const said: boolean[] = [];
    const sv = new SystemVolume({ readers: [reader], interval: 10, subscribe: sub.start, onChange: (s) => said.push(s) });
    try {
      await wait(60);
      assert.equal(sub.procs.length, 0, "nothing started before anyone watches");
      sv.watch("window-aaaa", true);
      await wait(250);
      assert.deepEqual(said, [false], "the first reading is told");
      assert.equal(sub.procs.length, 1);
      assert.equal(st.reads, 1, "one reading, then it waits for an event: no reading every interval");

      // Streams starting and stopping (every song does that) and other clients don't make it read.
      st.now = { level: 0, muted: false };
      sub.say("Event 'new' on sink-input #120", "Event 'change' on sink-input #120", "Event 'new' on client #57", "Event 'change' on source #3", "Event 'remove' on sink-input #120");
      await wait(250);
      assert.equal(st.reads, 1);
      assert.deepEqual(said, [false]);
      // The volume keys: a burst of events on the sink is read once or twice, not once each.
      sub.say(...Array.from({ length: 20 }, () => "Event 'change' on sink #53"));
      await wait(300);
      assert.deepEqual(said, [false, true]);
      assert.ok(st.reads >= 2 && st.reads <= 3, `a burst is one reading or two, got ${st.reads - 1}`);
      // Another output chosen: the server changes.
      const before = st.reads;
      st.now = { level: 0.6, muted: false };
      sub.say("Event 'change' on server #4294967295");
      await wait(250);
      assert.deepEqual(said, [false, true, false]);
      assert.equal(st.reads, before + 1);

      sv.release("window-aaaa");
      await wait(150);
      assert.ok(gone(sub.procs[0]), "the subscription ends when nothing plays");
      sub.say("Event 'change' on sink #53");
      await wait(150);
      assert.equal(st.reads, before + 1, "and nothing reads");
      // Playing again: a new subscription, a first reading.
      sub.clear(); // (the stand-in would say its old lines again)
      sv.watch("window-aaaa", true);
      await wait(250);
      assert.equal(sub.procs.length, 2);
      assert.equal(st.reads, before + 2);
    } finally {
      sv.stop();
      for (const p of sub.procs) p.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("no change events here (no pactl, or it can't connect, or it dies): back to reading every interval", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notes-volume-"));
    try {
      // It exits straight away, as pactl does with no PulseAudio to talk to.
      {
        const { st, reader } = fake();
        const sub = subscriber(dir, 1);
        const said: boolean[] = [];
        const sv = new SystemVolume({ readers: [reader], interval: 10, subscribe: sub.start, onChange: (s) => said.push(s) });
        sv.watch("window-aaaa", true);
        await wait(300);
        assert.equal(sub.procs.length, 1, "tried once");
        const reads = st.reads;
        st.now = { level: 0, muted: true };
        await wait(150);
        assert.ok(st.reads > reads + 3, "polling again");
        assert.deepEqual(said, [false, true]);
        sv.stop();
        // The next play tries the events again (PulseAudio may be back).
        sv.watch("window-aaaa", true);
        await wait(200);
        assert.equal(sub.procs.length, 2);
        sv.stop();
      }
      // The program isn't there at all: not tried again until the server restarts.
      {
        const { st, reader } = fake();
        let tries = 0;
        const sv = new SystemVolume({ readers: [reader], interval: 10, subscribe: () => (tries++, spawn(path.join(dir, "no-pactl-here"), ["subscribe"], { stdio: ["ignore", "pipe", "ignore"] })), onChange: () => undefined });
        sv.watch("window-aaaa", true);
        await wait(150);
        assert.ok(st.reads > 3, "polling");
        sv.stop();
        sv.watch("window-aaaa", true);
        await wait(100);
        assert.equal(tries, 1, "a missing program isn't looked for at each play");
        sv.stop();
      }
      // It dies in the middle of a song: polling takes over at once.
      {
        const { st, reader } = fake();
        const sub = subscriber(dir, 150);
        const said: boolean[] = [];
        const sv = new SystemVolume({ readers: [reader], interval: 10, subscribe: sub.start, onChange: (s) => said.push(s) });
        sv.watch("window-aaaa", true);
        await wait(100);
        assert.ok(st.reads <= 2, "event-driven at first");
        await wait(250);
        st.now = { level: 0, muted: false };
        await wait(100);
        assert.deepEqual(said, [false, true], "the change is seen without an event");
        sv.stop();
        const after = st.reads;
        await wait(60);
        assert.ok(st.reads <= after + 1, "stopped");
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  /** A stand-in helper that prints `line` then dies by itself after `liveMs` (0: lives until its stdin closes). */
  function dyingHelper(dir: string, name: string, line: string, liveMs: number): string {
    const script = path.join(dir, name);
    fs.writeFileSync(
      script,
      `${line ? `console.log(${JSON.stringify(line)});` : ""}
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
${liveMs ? `setTimeout(() => process.exit(3), ${liveMs});` : ""}`,
    );
    return script;
  }

  test("a helper that dies while something plays is started again (it used to wait for the next pause or play)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notes-volume-"));
    // The first one dies after a moment; the ones after it stay.
    const first = dyingHelper(dir, "dies.mjs", "0.5 0", 60);
    const later = dyingHelper(dir, "stays.mjs", "0 1", 0);
    let spawned = 0;
    const said: boolean[] = [];
    const sv = new SystemVolume({
      helper: first,
      restartMs: 20,
      onChange: (s) => said.push(s),
      spawnHelper: () => spawn(process.execPath, [spawned++ === 0 ? first : later], { stdio: ["pipe", "pipe", "ignore"] }),
    });
    try {
      sv.watch("window-aaaa", true);
      for (let i = 0; i < 100 && said.length < 2; i++) await wait(30);
      assert.equal(spawned, 2, "started again by itself");
      assert.deepEqual(said, [false, true], "and its readings are told: the volume went to 0 while it was away");
      // Nobody watching when it dies: left alone.
      sv.release("window-aaaa");
      await wait(150);
      assert.equal(spawned, 2);
    } finally {
      sv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a helper that keeps dying is tried a few times, further apart, then left until the next play", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notes-volume-"));
    const broken = dyingHelper(dir, "broken.mjs", "", 1); // never a reading
    const times: number[] = [];
    const sv = new SystemVolume({
      helper: broken,
      restartMs: 20,
      onChange: () => assert.fail("no readings"),
      spawnHelper: (file) => (times.push(Date.now()), spawn(process.execPath, [file], { stdio: ["pipe", "pipe", "ignore"] })),
    });
    try {
      sv.watch("window-aaaa", true);
      // 20 + 40 + 80 + 160 + 320 ms of waiting between six tries, plus each try's start-up.
      for (let i = 0; i < 200 && times.length < 6; i++) await wait(30);
      assert.equal(times.length, 6, "the first start and five more tries");
      const settled = times.length;
      await wait(900);
      assert.equal(times.length, settled, "then it stops trying: a broken helper can't spin");
      assert.ok(times[5] - times[4] > times[1] - times[0], `tries get further apart (${times.map((t, i) => (i ? t - times[i - 1] : 0)).join(", ")} ms)`);
      // A missing helper (spawn fails) is the same: no crash, no spinning.
      sv.watch("window-aaaa", false);
      sv.watch("window-aaaa", true);
      await wait(100);
      assert.ok(times.length > settled, "the next play tries again");
    } finally {
      sv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }

    let tries = 0;
    const missing = new SystemVolume({
      helper: path.join(dir, "not-there.exe"),
      restartMs: 5,
      onChange: () => assert.fail("no readings"),
      spawnHelper: (file) => (tries++, spawn(file, [], { stdio: ["pipe", "pipe", "ignore"] })),
    });
    missing.watch("window-aaaa", true);
    await wait(600);
    assert.equal(tries, 6, "a helper that can't be started: the same few tries");
    missing.stop();
  });
});
