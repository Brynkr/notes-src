// The dictation add-on (its own chunk, loaded when the switch is on and it's
// first used): speech to text into a note, and project logs.
//
// Two ways to turn speech into words:
// - "whisper": a Whisper on this computer (server/dictation.ts). The page
//   records the microphone, cuts the sound into pieces at pauses (15-30 s), and
//   sends each as 16 kHz WAV; its words go into the note while recording goes
//   on. Also used to transcribe a recording from a file. Nothing leaves the computer.
// - "browser": the browser's own speech recognition (Chrome, Edge, Android),
//   live, where the page has it. The desktop windows don't, so Whisper is the
//   way there.
// Words go in where the cursor was when dictation started, and keep going in
// after each other there, wherever else the cursor goes meanwhile.

import { StateEffect, StateField, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { extractTitle } from "../../shared/markdown.ts";
import { modeOf } from "../../shared/modes.ts";
import { applyLog, isProjectLog, meetingNote, meetingOf, parseMeeting, renderLog, setProjectLog, transcriptPos } from "../../shared/projectlog.ts";
import type { DictationConfigDto, TranscriptDto } from "../../shared/types.ts";
import { api, ApiError } from "../api.ts";
import type { BufferStore } from "../state/buffers.ts";
import { h, icons, toast } from "./dom.ts";
import type { MenuItem } from "./notemenu.ts";

export interface DictationDeps {
  buffers: BufferStore;
  /** The editor showing `path` (the active pane's first), if one does. */
  viewFor: (path: string) => EditorView | null;
  pathOf: (view: EditorView) => string;
  openNote: (path: string) => void;
  /** This server can run a Whisper (desktop). */
  whisperHere: () => boolean;
}

type Engine = "whisper" | "browser";
const ENGINE_KEY = "notes-app:dictation-engine:v1";

// --- where the words go ---------------------------------------------------------------------------

const setMark = StateEffect.define<number | null>();
/** The place dictated words go next, kept in step with edits. */
const markField = StateField.define<number | null>({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setMark)) return e.value;
    return v === null || !tr.docChanged ? v : tr.changes.mapPos(v, 1);
  },
});

function placeMark(view: EditorView, pos: number): void {
  if (view.state.field(markField, false) === undefined) view.dispatch({ effects: StateEffect.appendConfig.of(markField) });
  view.dispatch({ effects: setMark.of(pos) });
}

// --- recording ------------------------------------------------------------------------------------

const RATE = 16000;

function wavOf(pcm: Int16Array): Blob {
  const head = new DataView(new ArrayBuffer(44));
  const w = (at: number, s: string) => [...s].forEach((c, i) => head.setUint8(at + i, c.charCodeAt(0)));
  w(0, "RIFF");
  head.setUint32(4, 36 + pcm.length * 2, true);
  w(8, "WAVEfmt ");
  head.setUint32(16, 16, true);
  head.setUint16(20, 1, true);
  head.setUint16(22, 1, true);
  head.setUint32(24, RATE, true);
  head.setUint32(28, RATE * 2, true);
  head.setUint16(32, 2, true);
  head.setUint16(34, 16, true);
  w(36, "data");
  head.setUint32(40, pcm.length * 2, true);
  return new Blob([head.buffer, pcm.buffer as ArrayBuffer], { type: "audio/wav" });
}

/** Cuts 16 kHz sound into pieces at pauses: at least `min` s, at most `max` s. Silent pieces are dropped. */
class Chunker {
  private parts: Int16Array[] = [];
  private length = 0;
  private quietRun = 0;
  private loud = false;
  private floor = 0.01;
  /** Seconds of sound before the current piece. */
  private offset = 0;
  private readonly emit: (pcm: Int16Array, startSec: number) => void;
  private readonly min: number;
  private readonly max: number;
  constructor(emit: (pcm: Int16Array, startSec: number) => void, min = 15, max = 30) {
    this.emit = emit;
    this.min = min;
    this.max = max;
  }

  push(samples: Float32Array): number {
    let sum = 0;
    const out = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      sum += s * s;
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    const rms = Math.sqrt(sum / Math.max(1, samples.length));
    // A slowly rising noise floor; speech is well above it.
    this.floor = Math.min(Math.max(this.floor * 0.995 + rms * 0.005, 0.002), rms > 0 ? Math.max(rms, 0.002) : this.floor);
    const quiet = rms < Math.max(0.006, this.floor * 2.5);
    if (!quiet) this.loud = true;
    this.quietRun = quiet ? this.quietRun + samples.length : 0;
    this.parts.push(out);
    this.length += out.length;
    const secs = this.length / RATE;
    if ((secs >= this.min && this.quietRun >= RATE * 0.4) || secs >= this.max) this.flush();
    return rms;
  }

  flush(): void {
    if (!this.length) return;
    const pcm = new Int16Array(this.length);
    let at = 0;
    for (const p of this.parts) {
      pcm.set(p, at);
      at += p.length;
    }
    const start = this.offset;
    this.offset += this.length / RATE;
    const speech = this.loud;
    this.parts = [];
    this.length = 0;
    this.quietRun = 0;
    this.loud = false;
    if (speech && pcm.length > RATE / 2) this.emit(pcm, start);
  }
}

/** The microphone, as 16 kHz samples. */
class Mic {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private node: ScriptProcessorNode | null = null;
  level = 0;

  async start(onSamples: (s: Float32Array) => number): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("This window can't use the microphone (it needs https or localhost).");
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    try {
      this.listen(onSamples);
    } catch (err) {
      this.stop(); // the microphone isn't left on when the rest can't start
      throw err;
    }
  }

  private listen(onSamples: (s: Float32Array) => number): void {
    const ctx = (this.ctx = new AudioContext());
    const src = ctx.createMediaStreamSource(this.stream!);
    // ScriptProcessor works in every window Notes runs in (WebView2, WebKitGTK, WKWebView); worklets don't everywhere.
    const node = (this.node = ctx.createScriptProcessor(4096, 1, 1));
    const ratio = ctx.sampleRate / RATE;
    let carry = 0;
    node.onaudioprocess = (e) => {
      const input = e.inputBuffer.getChannelData(0);
      // Down to 16 kHz, averaging the samples that fall in each output sample (a little low-pass).
      const n = Math.floor((input.length - carry) / ratio);
      const out = new Float32Array(Math.max(0, n));
      for (let i = 0; i < n; i++) {
        const a = Math.floor(carry + i * ratio);
        const b = Math.min(input.length, Math.floor(carry + (i + 1) * ratio));
        let s = 0;
        for (let k = a; k < b; k++) s += input[k];
        out[i] = b > a ? s / (b - a) : input[a] ?? 0;
      }
      carry = carry + n * ratio - input.length;
      if (carry < 0) carry = 0;
      this.level = onSamples(out);
    };
    const mute = ctx.createGain();
    mute.gain.value = 0;
    src.connect(node);
    node.connect(mute);
    mute.connect(ctx.destination);
  }

  stop(): void {
    if (this.node) this.node.onaudioprocess = null;
    this.node?.disconnect();
    for (const t of this.stream?.getTracks() ?? []) t.stop();
    void this.ctx?.close().catch(() => undefined);
    this.ctx = null;
    this.stream = null;
    this.node = null;
  }
}

/**
 * A sound file as 16 kHz mono samples. The browser decodes the whole file at once (an hour of
 * stereo is about 460 MB at 16 kHz): the channels are mixed into the first one where it is, not
 * into a copy (another 230 MB an hour), so only that one is kept once the rest are let go.
 */
async function decodeFile(file: File): Promise<Float32Array> {
  const Offline = window.OfflineAudioContext ?? (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext }).webkitOfflineAudioContext;
  // decodeAudioData resamples to the context's rate (and takes the file's bytes over: they aren't kept).
  const ctx = new Offline(1, 1, RATE);
  const buf = await ctx.decodeAudioData(await file.arrayBuffer());
  const mono = buf.getChannelData(0);
  const n = buf.numberOfChannels;
  if (n > 1) {
    for (let c = 1; c < n; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < mono.length; i++) mono[i] += d[i];
    }
    for (let i = 0; i < mono.length; i++) mono[i] /= n;
  }
  return mono;
}

function clock(sec: number): string {
  const s = Math.floor(sec);
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const p = (n: number) => String(n).padStart(2, "0");
  return hh ? `${hh}:${p(mm)}:${p(ss)}` : `${p(mm)}:${p(ss)}`;
}

type SpeechRec = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
};
function speechRecognition(): (new () => SpeechRec) | null {
  const w = window as unknown as { SpeechRecognition?: new () => SpeechRec; webkitSpeechRecognition?: new () => SpeechRec };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

// --- the add-on -----------------------------------------------------------------------------------

interface Session {
  path: string;
  view: EditorView | null;
  /** A meeting: each piece goes in as its own paragraph with its time. */
  meeting: boolean;
  engine: Engine;
  started: number;
  /** Pieces cut and not yet transcribed (waiting or being sent). */
  pending: number;
  /** Pieces waiting to be sent: one is sent at a time, so the window's other requests (saves) never queue behind transcriptions. */
  waiting?: { pcm: Int16Array; start: number }[];
  sending?: boolean;
  stop: () => void;
  /** The log to refresh afterwards (meetings). */
  log: string | null;
}

export class DictationUi {
  private readonly deps: DictationDeps;
  private session: Session | null = null;
  private readonly bar: HTMLElement;
  private readonly barState: HTMLElement;
  private readonly barTime: HTMLElement;
  private readonly barLevel: HTMLElement;
  private readonly barText: HTMLElement;
  private readonly decisionBtn: HTMLButtonElement;
  private tick = 0;
  private config: (DictationConfigDto & { problem: string | null }) | null = null;
  private readonly listeners: ((on: boolean) => void)[] = [];

  constructor(deps: DictationDeps) {
    this.deps = deps;
    this.barState = h("span", { class: "dict-state" }, "Listening");
    this.barTime = h("span", { class: "dict-time" }, "00:00");
    this.barLevel = h("span", { class: "dict-level", "aria-hidden": "true" }, h("span", {}));
    this.barText = h("span", { class: "dict-text", "aria-live": "polite" });
    this.decisionBtn = h("button", { type: "button", class: "btn btn-small", title: "Put a “Decision:” line in the transcript here, to fill in", onclick: () => this.markDecision() }, "Mark decision") as HTMLButtonElement;
    this.bar = h(
      "div",
      { class: "dict-bar", role: "status", hidden: true },
      h("span", { class: "dict-dot", "aria-hidden": "true" }),
      this.barState,
      this.barTime,
      this.barLevel,
      this.barText,
      this.decisionBtn,
      h("button", { type: "button", class: "btn btn-small btn-primary", onclick: () => this.stop() }, "Stop"),
    );
    document.body.append(this.bar);
  }

  get active(): boolean {
    return this.session !== null;
  }

  /** The mic buttons show whether dictation is on. */
  onActive(fn: (on: boolean) => void): void {
    this.listeners.push(fn);
  }

  private async loadConfig(): Promise<DictationConfigDto & { problem: string | null }> {
    this.config = await api.dictationConfig();
    return this.config;
  }

  /** Which way to turn speech into words here (null: neither is possible yet). */
  private async engine(): Promise<Engine | null> {
    const stored = localStorage.getItem(ENGINE_KEY) as Engine | null;
    const browser = Boolean(speechRecognition());
    let whisper = false;
    if (this.deps.whisperHere()) {
      try {
        whisper = (await this.loadConfig()).problem === null;
      } catch {
        whisper = false;
      }
    }
    if (stored === "browser" && browser) return "browser";
    if (whisper) return "whisper";
    if (browser) return "browser";
    return null;
  }

  /** Start dictating into `view` (at its cursor) or stop if already going. */
  async toggle(view: EditorView): Promise<void> {
    if (this.session) return this.stop();
    await this.start(this.deps.pathOf(view), view, view.state.selection.main.head, false);
  }

  async start(path: string, view: EditorView | null, at: number, meeting: boolean, log: string | null = null): Promise<void> {
    if (this.session) this.stop();
    const engine = await this.engine();
    if (!engine) {
      this.setup();
      return;
    }
    if (view) placeMark(view, at);
    const s: Session = { path, view, meeting, engine, started: Date.now(), pending: 0, stop: () => undefined, log };
    this.session = s;
    try {
      if (engine === "browser") this.startBrowser(s);
      else await this.startWhisper(s);
    } catch (err) {
      this.session = null;
      const e = err as Error;
      toast(e.name === "NotAllowedError" ? "Notes isn't allowed to use the microphone. Allow it in the window's or browser's settings." : `Couldn't start dictation: ${e.message}`, "error");
      return;
    }
    this.decisionBtn.hidden = !meeting;
    this.bar.hidden = false;
    this.bar.classList.remove("finishing");
    this.barState.textContent = engine === "whisper" ? (meeting ? "Recording the meeting" : "Listening") : "Listening (browser)";
    this.barText.textContent = engine === "whisper" ? "Words appear after each pause." : "";
    this.tick = window.setInterval(() => {
      this.barTime.textContent = clock((Date.now() - s.started) / 1000);
    }, 500);
    for (const fn of this.listeners) fn(true);
  }

  stop(): void {
    const s = this.session;
    if (!s) return;
    this.session = null;
    s.stop();
    clearInterval(this.tick);
    for (const fn of this.listeners) fn(false);
    if (s.pending > 0) {
      this.bar.classList.add("finishing");
      this.barState.textContent = "Finishing the transcript…";
      this.decisionBtn.hidden = true;
      const wait = window.setInterval(() => {
        if (s.pending > 0) return;
        clearInterval(wait);
        this.finished(s);
      }, 300);
    } else this.finished(s);
  }

  private finished(s: Session): void {
    if (!this.session) this.bar.hidden = true;
    if (s.log) void this.refreshLog(s.log, true);
  }

  private startBrowser(s: Session): void {
    const SR = speechRecognition()!;
    const rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = this.config?.language && this.config.language !== "auto" ? this.config.language : navigator.language || "en-GB";
    let alive = true;
    rec.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) void this.put(s, r[0].transcript.trim(), null);
        else interim += r[0].transcript;
      }
      this.barText.textContent = interim;
    };
    rec.onerror = (e) => {
      if (e.error === "no-speech" || e.error === "aborted") return;
      alive = false;
      toast(e.error === "not-allowed" ? "Notes isn't allowed to use the microphone." : `Speech recognition stopped: ${e.error}`, "error");
      if (this.session === s) this.stop();
    };
    // It stops by itself after a quiet spell: start it again until Stop.
    rec.onend = () => {
      if (alive && this.session === s) {
        try {
          rec.start();
        } catch {
          /* already starting */
        }
      }
    };
    rec.start();
    s.stop = () => {
      alive = false;
      rec.stop();
    };
  }

  private async startWhisper(s: Session): Promise<void> {
    const mic = new Mic();
    const chunker = new Chunker((pcm, start) => this.transcribe(s, pcm, start));
    await mic.start((samples) => chunker.push(samples));
    const meter = window.setInterval(() => {
      (this.barLevel.firstChild as HTMLElement).style.width = `${Math.min(100, Math.round(Math.sqrt(mic.level) * 260))}%`;
    }, 100);
    s.stop = () => {
      clearInterval(meter);
      mic.stop();
      chunker.flush();
    };
  }

  /**
   * A piece cut from the microphone: queued, and sent when the one before has come back. Sending
   * each at once filled the browser's few connections to the server when Whisper is slower than
   * speech, and autosaves waited behind them.
   */
  private transcribe(s: Session, pcm: Int16Array, startSec: number): void {
    (s.waiting ??= []).push({ pcm, start: startSec });
    s.pending++;
    this.showPending(s);
    if (!s.sending) void this.sendWaiting(s);
  }

  private async sendWaiting(s: Session): Promise<void> {
    s.sending = true;
    try {
      for (let next = s.waiting?.shift(); next; next = s.waiting?.shift()) {
        try {
          const r = await api.transcribe(wavOf(next.pcm));
          if (r.text) await this.put(s, r.text, next.start, r);
        } catch (err) {
          toast(`A piece of the recording couldn't be transcribed: ${(err as Error).message}`, "error");
        } finally {
          s.pending--;
          this.showPending(s);
        }
      }
    } finally {
      s.sending = false;
    }
  }

  private showPending(s: Session): void {
    if (s !== this.session && s.pending === 0) return;
    if (s.engine === "whisper") this.barText.textContent = s.pending ? `Transcribing ${s.pending === 1 ? "a piece" : `${s.pending} pieces`}…` : "Words appear after each pause.";
  }

  /** Put words into the note: at the mark in the view it started in, or at the end of the note (its transcript, for meetings). */
  private async put(s: Session, text: string, startSec: number | null, r?: TranscriptDto): Promise<void> {
    if (!text) return;
    void r;
    const v = s.view;
    const mark = v && !(v as unknown as { destroyed?: boolean }).destroyed && this.deps.pathOf(v) === s.path ? v.state.field(markField, false) : undefined;
    const piece = (before: string) => {
      if (s.meeting) {
        const lead = !before || before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
        return `${lead}${startSec !== null ? `**[${clock(startSec)}]** ` : ""}${text}\n\n`;
      }
      const lead = !before || /[\s(]$/.test(before) ? "" : " ";
      const t = !before || /[.!?]\s*$|\n\s*$/.test(before) ? text.charAt(0).toUpperCase() + text.slice(1) : text;
      return lead + t;
    };
    if (v && mark !== undefined && mark !== null) {
      const before = v.state.sliceDoc(Math.max(0, mark - 2), mark);
      const insert = piece(before);
      v.dispatch({ changes: { from: mark, insert }, userEvent: "input.dictation" });
      return;
    }
    // The pane moved on to another note: the words go to the end of this one (its transcript).
    const b = await this.deps.buffers.open(s.path);
    const doc = b.doc.toString();
    const at = s.meeting ? transcriptPos(doc) : doc.length;
    const insert = piece(doc.slice(Math.max(0, at - 2), at));
    this.setDoc(s.path, doc.slice(0, at) + insert + doc.slice(at));
  }

  /** Replace a note's whole text through its buffer (every pane showing it follows). */
  private async setDoc(path: string, text: string): Promise<void> {
    const v = this.deps.viewFor(path);
    if (v) {
      const old = v.state.doc.toString();
      if (old === text) return;
      // Only the part that changed, so the cursor and the undo history stay sensible.
      let a = 0;
      while (a < old.length && a < text.length && old[a] === text[a]) a++;
      let b = 0;
      while (b < old.length - a && b < text.length - a && old[old.length - 1 - b] === text[text.length - 1 - b]) b++;
      v.dispatch({ changes: { from: a, to: old.length - b, insert: text.slice(a, text.length - b) }, userEvent: "input.dictation" });
      return;
    }
    const buf = await this.deps.buffers.open(path);
    const doc = Text.of(text.split("\n"));
    for (const view of buf.views) view.replaceDoc(doc);
    this.deps.buffers.localChange(buf, doc);
    // A note no pane shows (a project log refreshed from its menu): saved now, then let go, so the
    // page doesn't keep it and read it again on every change from elsewhere until a reload.
    if (!buf.views.size) {
      await this.deps.buffers.flush(buf);
      if (!buf.views.size && !buf.dirty && !buf.saving) this.deps.buffers.forget(path);
    }
  }

  /** A note's text: its buffer's if it has one, else read (no buffer is made just to read it). */
  private async textOf(path: string): Promise<string> {
    return this.deps.buffers.get(path)?.doc.toString() ?? (await api.read(path)).text;
  }

  private markDecision(): void {
    const s = this.session;
    if (!s) return;
    const v = s.view;
    const mark = v ? v.state.field(markField, false) : undefined;
    const line = `${s.meeting ? "" : "\n"}**Decision:** `;
    if (v && mark !== undefined && mark !== null && this.deps.pathOf(v) === s.path) {
      const before = v.state.sliceDoc(Math.max(0, mark - 2), mark);
      const lead = before.endsWith("\n\n") || !before ? "" : before.endsWith("\n") ? "\n" : "\n\n";
      const insert = `${lead}${line}\n\n`;
      // The cursor goes after "Decision: " so it can be typed while the meeting goes on; the transcript carries on below.
      v.dispatch({ changes: { from: mark, insert }, selection: { anchor: mark + lead.length + line.length }, userEvent: "input.dictation" });
      v.focus();
    }
  }

  /** Transcribe a recording into `view` at its cursor (or, for a project log, into a new meeting note). */
  async transcribeFile(view: EditorView | null, path: string, meeting: boolean): Promise<void> {
    if (!this.deps.whisperHere()) {
      toast("Recordings are transcribed by a Whisper on the computer running Notes. Use Notes on that computer.", "warn");
      return;
    }
    const cfg = await this.loadConfig().catch(() => null);
    if (!cfg || cfg.problem) {
      this.setup();
      return;
    }
    const file = await new Promise<File | null>((resolve) => {
      const input = h("input", { type: "file", accept: "audio/*,video/*,.m4a,.mp3,.wav,.ogg,.webm,.flac" }) as HTMLInputElement;
      input.onchange = () => resolve(input.files?.[0] ?? null);
      input.click();
    });
    if (!file) return;
    if (view) placeMark(view, meeting ? transcriptPos(view.state.doc.toString()) : view.state.selection.main.head);
    const s: Session = { path, view, meeting, engine: "whisper", started: Date.now(), pending: 0, stop: () => undefined, log: meeting ? meetingOf(view?.state.doc.toString() ?? "") : null };
    this.bar.hidden = false;
    this.decisionBtn.hidden = true;
    this.barState.textContent = `Reading ${file.name}…`;
    this.barTime.textContent = "";
    this.barText.textContent = "";
    let samples: Float32Array;
    try {
      samples = await decodeFile(file);
    } catch {
      this.bar.hidden = true;
      toast("Notes can't read that file's sound. Try an MP3, M4A, WAV or WebM file.", "error");
      return;
    }
    // Pieces are cut as they're sent, one at a time (cutting them all first kept another copy of the recording).
    let piece: { pcm: Int16Array; start: number } | null = null;
    const chunker = new Chunker((pcm, start) => (piece = { pcm, start }), 20, 30);
    let cancelled = false;
    let failed = false;
    this.session = { ...s, stop: () => (cancelled = true) };
    this.barState.textContent = `Transcribing ${file.name}`;
    const total = samples.length;
    const send = async (p: { pcm: Int16Array; start: number }, done: number): Promise<void> => {
      this.barTime.textContent = `${clock(p.start)} of ${clock(total / RATE)}`;
      this.barText.textContent = `${Math.round((done / total) * 100)}%`;
      try {
        const r = await api.transcribe(wavOf(p.pcm));
        if (r.text) await this.put(s, r.text, meeting ? p.start : null, r);
      } catch (err) {
        toast(`Stopped: ${(err as Error).message}`, "error");
        failed = true;
      }
    };
    for (let i = 0; i < total && !cancelled && !failed; i += 4096) {
      chunker.push(samples.subarray(i, i + 4096));
      const p = piece as { pcm: Int16Array; start: number } | null;
      piece = null;
      if (p) await send(p, i);
    }
    if (!cancelled && !failed) {
      chunker.flush();
      const p = piece as { pcm: Int16Array; start: number } | null;
      if (p) await send(p, total);
    }
    this.session = null;
    this.bar.hidden = true;
    if (!failed) toast(cancelled ? "Stopped transcribing." : "Recording transcribed.", "info", [], 2500);
    if (s.log) void this.refreshLog(s.log, true);
  }

  /** Set up Whisper (and say what else there is). */
  setup(): void {
    const prog = h("input", { class: "text-input", spellcheck: "false", placeholder: "C:\\whisper\\whisper-cli.exe", "aria-label": "Whisper program" }) as HTMLInputElement;
    const model = h("input", { class: "text-input", spellcheck: "false", placeholder: "C:\\whisper\\ggml-base.en.bin", "aria-label": "Whisper model" }) as HTMLInputElement;
    const lang = h("input", { class: "text-input", spellcheck: "false", placeholder: "auto, en, de, fr…", "aria-label": "Language", style: "max-width: 10em" }) as HTMLInputElement;
    const status = h("span", { class: "dialog-status", role: "status" });
    const browserOk = Boolean(speechRecognition());
    const useBrowser = h("input", { type: "checkbox" }) as HTMLInputElement;
    useBrowser.checked = localStorage.getItem(ENGINE_KEY) === "browser";
    const close = () => backdrop.remove();
    const save = async () => {
      try {
        if (browserOk) {
          if (useBrowser.checked) localStorage.setItem(ENGINE_KEY, "browser");
          else localStorage.removeItem(ENGINE_KEY);
        }
        if (this.deps.whisperHere()) {
          status.textContent = "Saving…";
          const c = await api.setDictationConfig({ whisperPath: prog.value, whisperModel: model.value, language: lang.value });
          this.config = c;
          if (c.problem && !(browserOk && useBrowser.checked)) {
            status.textContent = c.problem;
            return;
          }
        }
        close();
        toast("Dictation is ready: press the microphone button in a note's title bar.", "info", [], 3500);
      } catch (err) {
        status.textContent = (err as Error).message;
      }
    };
    const body = h(
      "div",
      { class: "dialog-body" },
      this.deps.whisperHere()
        ? h(
            "section",
            {},
            h("h3", {}, "Whisper on this computer"),
            h(
              "p",
              { class: "field-help" },
              "Best for meetings, and nothing leaves this computer. Get whisper.cpp (",
              h("a", { href: "https://github.com/ggml-org/whisper.cpp/releases", target: "_blank", rel: "noopener noreferrer" }, "releases"),
              "; on Windows the whisper-bin-x64 zip) and a model (",
              h("a", { href: "https://huggingface.co/ggerganov/whisper.cpp/tree/main", target: "_blank", rel: "noopener noreferrer" }, "ggml models"),
              ": base.en is quick, small.en more accurate, medium for other languages), then give their paths here.",
            ),
            h("label", { class: "field" }, h("span", { class: "field-label" }, "Program (whisper-cli)"), prog),
            h("label", { class: "field" }, h("span", { class: "field-label" }, "Model file"), model),
            h("label", { class: "field" }, h("span", { class: "field-label" }, "Language"), lang, h("span", { class: "field-help" }, "auto works it out; giving it (en, de…) is quicker and surer. .en models are English only.")),
          )
        : h("section", {}, h("h3", {}, "Whisper"), h("p", { class: "field-help" }, "Transcribing with Whisper works in Notes on the computer that runs it, not from another device.")),
      h(
        "section",
        {},
        h("h3", {}, "The browser's speech recognition"),
        browserOk
          ? h("label", { class: "field-inline" }, useBrowser, " Use it instead of Whisper (live words as you speak; Google or Microsoft does the listening)")
          : h("p", { class: "field-help" }, "This window has none (the desktop app windows don't). Chrome and Edge do, on a computer or a phone."),
      ),
    );
    const backdrop = h(
      "div",
      { class: "dialog-backdrop", onmousedown: (e: MouseEvent) => e.target === backdrop && close() },
      h(
        "form",
        {
          class: "dialog dict-setup",
          role: "dialog",
          "aria-label": "Set up dictation",
          onsubmit: (e: Event) => {
            e.preventDefault();
            void save();
          },
        },
        h("header", { class: "dialog-head" }, h("h2", {}, "Set up dictation"), h("button", { type: "button", class: "icon-btn", "aria-label": "Close", html: icons.close, onclick: close })),
        body,
        h("footer", { class: "dialog-foot" }, status, h("span", { class: "spacer" }), h("button", { type: "button", class: "btn", onclick: close }, "Cancel"), h("button", { type: "submit", class: "btn btn-primary" }, "Save")),
      ),
    );
    backdrop.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
      }
    });
    document.body.append(backdrop);
    if (this.deps.whisperHere())
      void this.loadConfig().then(
        (c) => {
          prog.value = c.whisperPath;
          model.value = c.whisperModel;
          lang.value = c.language === "auto" ? "" : c.language;
          status.textContent = c.problem ?? "Whisper is ready.";
          (c.whisperPath ? model : prog).focus();
        },
        (err: Error) => (status.textContent = err.message),
      );
  }

  // --- project logs ---------------------------------------------------------------------------------

  logItems(path: string, text: string): MenuItem[] {
    const log = meetingOf(text);
    if (log) return [{ label: "Refresh its project log", run: () => void this.refreshLog(log, false) }];
    if (!isProjectLog(text))
      return [{ label: "Make this a project log", run: () => void this.makeLog(path, true) }];
    return [
      { label: "Record a meeting", run: () => void this.recordMeeting(path) },
      { label: "Add a meeting from a recording…", run: () => void this.recordMeeting(path, true) },
      { label: "Refresh the project log", run: () => void this.refreshLog(path, false) },
      { label: "Stop being a project log", run: () => void this.makeLog(path, false) },
    ];
  }

  private async makeLog(path: string, on: boolean): Promise<void> {
    await this.setDoc(path, setProjectLog(await this.textOf(path), on));
    if (on) {
      await this.refreshLog(path, true);
      this.deps.openNote(path);
      toast("This note is now a project log. Record meetings from its menu (right-click it) or with the microphone button.", "info", [], 6000);
    }
  }

  /** A new meeting note for a log, opened, and recording (or a recording from a file transcribed into it). */
  async recordMeeting(logPath: string, fromFile = false): Promise<void> {
    const logText = await this.textOf(logPath);
    const m = meetingNote(extractTitle(logText, logPath), logPath, new Date(), fromFile ? "Recording" : "Meeting");
    const note = await api.create(m.title, modeOf(logPath), m.text);
    this.deps.openNote(note.path);
    // Wait for the pane to show it.
    let view: EditorView | null = null;
    for (let i = 0; i < 40 && !view; i++) {
      await new Promise((r) => setTimeout(r, 75));
      view = this.deps.viewFor(note.path);
    }
    if (fromFile) await this.transcribeFile(view, note.path, true);
    else await this.start(note.path, view, transcriptPos(view?.state.doc.toString() ?? m.text), true, logPath);
    void this.refreshLog(logPath, true);
  }

  /** Rewrite the log's own part from its meeting notes (the notes that link to it and say they're its meetings). */
  async refreshLog(logPath: string, quiet: boolean): Promise<void> {
    try {
      const links = await api.backlinks(logPath);
      const meetings = [];
      for (const l of links) {
        let text: string;
        try {
          text = this.deps.buffers.get(l.path)?.doc.toString() ?? (await api.read(l.path)).text;
        } catch {
          continue;
        }
        if (meetingOf(text) === logPath) meetings.push(parseMeeting(l.path, extractTitle(text, l.path), text));
      }
      await this.setDoc(logPath, applyLog(await this.textOf(logPath), renderLog(meetings, new Date())));
      if (!quiet) toast(`Project log updated: ${meetings.length} meeting${meetings.length === 1 ? "" : "s"}.`, "info", [], 2500);
    } catch (err) {
      if (!quiet || !(err instanceof ApiError)) toast(`Couldn't update the project log: ${(err as Error).message}`, "error");
    }
  }
}
