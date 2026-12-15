import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Dictation, parseWhisperOutput } from "../../server/dictation.ts";
import { tempDir } from "../helpers.ts";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fakewhisper.mjs");

function wav(seconds: number): Buffer {
  const n = Math.round(seconds * 16000);
  const b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0, "ascii");
  b.writeUInt32LE(36 + n * 2, 4);
  b.write("WAVEfmt ", 8, "ascii");
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16000, 24);
  b.writeUInt32LE(32000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36, "ascii");
  b.writeUInt32LE(n * 2, 40);
  return b;
}

test("dictation: whisper.cpp's output read into text and timed pieces", () => {
  const r = parseWhisperOutput("whisper_init...\n[00:00:00.000 --> 00:00:02.500]   Hello there.\n[00:00:02.500 --> 00:00:03.000]   [BLANK_AUDIO]\n[00:01:02.000 --> 00:01:04.000]  Second  bit\n");
  assert.equal(r.text, "Hello there. Second bit");
  assert.deepEqual(r.segments.map((s) => s.start), [0, 62]);
});

test("dictation: audio goes through the program; problems are explained", async () => {
  const dir = await tempDir("notes-dictation-");
  const model = path.join(dir, "ggml-tiny.bin");
  fs.writeFileSync(model, "model");
  let cfg = { whisperPath: "", whisperModel: "", language: "en" };
  const d = new Dictation({ config: () => cfg, command: (p, a) => [process.execPath, [p, ...a]] });
  assert.match(d.problem() ?? "", /Choose whisper/);
  cfg = { ...cfg, whisperPath: FAKE };
  assert.match(d.problem() ?? "", /model/);
  cfg = { ...cfg, whisperModel: model };
  assert.equal(d.problem(), null);
  const [a, b] = await Promise.all([d.transcribe(wav(4)), d.transcribe(wav(1), "de")]); // one at a time, both answered
  assert.equal(a.text, "Hello from the meeting (en). We decided to ship on Friday.");
  assert.match(b.text, /\(de\)/);
  await assert.rejects(d.transcribe(Buffer.from("not audio")), /isn't WAV/);
  cfg = { ...cfg, whisperModel: path.join(dir, "gone.bin") };
  await assert.rejects(d.transcribe(wav(1)), /model isn't at/);
});
