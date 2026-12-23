// Dictation through a local Whisper (whisper.cpp's command-line program): the
// page records the microphone (or decodes a recording), sends 16 kHz mono WAV
// pieces here, and gets the words back. Nothing leaves the computer. The
// program and its model are the owner's own download, set in the dictation
// setup (config.json: whisperPath, whisperModel, dictationLanguage).
// Desktop only (main.ts hands it over only when other machines can't reach the server).

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import type { DictationConfigDto, TranscriptDto } from "../shared/types.ts";
import { log } from "./log.ts";

export class DictationError extends Error {
  readonly status: number;
  constructor(message: string, status = 500) {
    super(message);
    this.status = status;
  }
}

/**
 * whisper.cpp's program as found on the PATH (newest name first; `whisper-cpp` is what some Linux
 * packages call it). Not `main` (too common a name), and not a bare `whisper`: that is usually
 * OpenAI's Python program, whose arguments differ, so every piece would fail.
 */
const ON_PATH = process.platform === "win32" ? ["whisper-cli.exe"] : ["whisper-cli", "whisper-cpp"];

/** whisper-cli on the PATH, if it's there. */
export function findOnPath(env = process.env, names = ON_PATH): string {
  const dirs = (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const d of dirs) {
      const p = path.join(d, name);
      try {
        if (fs.statSync(p).isFile()) return p;
      } catch {
        /* not here */
      }
    }
  }
  return "";
}

/** "[00:01:02.500 --> 00:01:05.000]  text" lines from whisper.cpp. */
export function parseWhisperOutput(out: string): TranscriptDto {
  const segments: TranscriptDto["segments"] = [];
  const t = (h: string, m: string, s: string) => Number(h) * 3600 + Number(m) * 60 + Number(s);
  for (const line of out.split(/\r?\n/)) {
    const m = /^\[(\d+):(\d+):(\d+(?:\.\d+)?)\s*-->\s*(\d+):(\d+):(\d+(?:\.\d+)?)\]\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    const text = m[7].trim();
    // Whisper's notes about the audio rather than words in it.
    if (!text || /^[[(](blank_audio|silence|music|inaudible|no speech|sound|noise)[\])]$/i.test(text)) continue;
    segments.push({ start: t(m[1], m[2], m[3]), end: t(m[4], m[5], m[6]), text });
  }
  const text = segments
    .map((s) => s.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return { text, segments };
}

export class Dictation {
  private readonly config: () => DictationConfigDto;
  private readonly command: (program: string, args: string[]) => [string, string[]];
  private queue: Promise<unknown> = Promise.resolve();

  /** `command` (tests): how to start the program (a stand-in script runs under node). */
  constructor(opts: { config: () => DictationConfigDto; command?: (program: string, args: string[]) => [string, string[]] }) {
    this.config = opts.config;
    this.command = opts.command ?? ((p, a) => [p, a]);
  }

  /** What's missing before Whisper can run (null: ready). */
  problem(c = this.config()): string | null {
    if (!c.whisperPath) return "Choose whisper.cpp's program (whisper-cli) in the dictation setup.";
    if (!fs.existsSync(c.whisperPath)) return `The Whisper program isn't at ${c.whisperPath} any more.`;
    if (!c.whisperModel) return "Choose a Whisper model file (ggml-….bin) in the dictation setup.";
    if (!fs.existsSync(c.whisperModel)) return `The Whisper model isn't at ${c.whisperModel} any more.`;
    return null;
  }

  /**
   * One piece of audio (16-bit WAV) to text. Pieces wait their turn: one Whisper at a time.
   * `signal`: the window that asked has gone (its request closed): the piece is skipped if it
   * hasn't started, and its Whisper stopped if it has, instead of using every core for nobody.
   */
  transcribe(wav: Buffer, language?: string, signal?: AbortSignal): Promise<TranscriptDto> {
    const run = this.queue.then(() => this.run(wav, language, signal));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async run(wav: Buffer, language?: string, signal?: AbortSignal): Promise<TranscriptDto> {
    if (signal?.aborted) throw new DictationError("The window that sent this piece has gone.", 499);
    const c = this.config();
    const why = this.problem(c);
    if (why) throw new DictationError(why, 409);
    if (wav.length < 44 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") throw new DictationError("That isn't WAV audio.", 400);
    const file = path.join(os.tmpdir(), `notes-dictation-${crypto.randomBytes(6).toString("hex")}.wav`);
    await fs.promises.writeFile(file, wav);
    const lang = (language || c.language || "auto").replace(/[^a-z-]/gi, "").slice(0, 10) || "auto";
    const threads = Math.max(1, Math.min(8, (os.availableParallelism?.() ?? os.cpus().length) - 1));
    const args = ["-m", c.whisperModel, "-f", file, "-l", lang, "-t", String(threads), "-np"];
    const started = Date.now();
    try {
      const out = await new Promise<string>((resolve, reject) => {
        const [cmd, argv] = this.command(c.whisperPath, args);
        const child = spawn(cmd, argv, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        try {
          // It takes nearly every core for seconds at a time, for hours on a slow computer: saves come first.
          if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
        } catch {
          /* it ended already, or this system won't: as before */
        }
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
        child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr = (stderr + d).slice(-4000)));
        const timer = setTimeout(() => child.kill(), 30 * 60_000);
        const gone = () => child.kill();
        signal?.addEventListener("abort", gone, { once: true });
        child.on("error", (err) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", gone);
          reject(new DictationError(`Couldn't start Whisper: ${err.message}`));
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", gone);
          if (signal?.aborted) reject(new DictationError("The window that sent this piece has gone.", 499));
          else if (code === 0) resolve(stdout);
          else reject(new DictationError(`Whisper stopped with an error (${code}): ${stderr.trim().split(/\r?\n/).slice(-2).join(" ") || "no message"}`));
        });
      });
      const result = parseWhisperOutput(out);
      log("dictation", `transcribed ${(wav.length / 32000).toFixed(0)} s of audio in ${((Date.now() - started) / 1000).toFixed(1)} s`);
      return result;
    } finally {
      fs.promises.rm(file, { force: true }).catch(() => undefined);
    }
  }
}
