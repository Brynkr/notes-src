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
//
// Whisper may be slower than the speaker, or be kept for after the recording
// (the setup dialog's choice): the sound waits in dictqueue.ts, through a closed
// window too, and the words trail in behind.

import { StateEffect, StateField, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { extractTitle } from "../../shared/markdown.ts";
import { type DictationPlace, findPlace, placeAt, roughly } from "../../shared/dictation.ts";
import { modeOf } from "../../shared/modes.ts";
import { applyLog, isProjectLog, meetingNote, meetingOf, parseMeeting, renderLog, setProjectLog, transcriptPos } from "../../shared/projectlog.ts";
import type { DictationConfigDto } from "../../shared/types.ts";
import { api, ApiError } from "../api.ts";
import type { BufferStore, NoteBuffer } from "../state/buffers.ts";
import { Backlog, BrowserStore } from "./dictqueue.ts";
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
/** "after": Whisper waits until the recording stops. Otherwise it works while you speak. */
const WHEN_KEY = "notes-app:dictation-when:v1";

// --- where the words go ---------------------------------------------------------------------------

/** Where each recording's next words go (by its id), kept in step with edits: one may still be catching up when the next starts. */
type Marks = Readonly<Record<string, number>>;
const setMark = StateEffect.define<{ id: string; pos: number }>();
const markField = StateField.define<Marks>({
  create: () => ({}),
  update(marks, tr) {
    let out = marks;
    if (tr.docChanged) {
      const moved: Record<string, number> = {};
      for (const id in marks) moved[id] = tr.changes.mapPos(marks[id], 1);
      out = moved;
    }
    for (const e of tr.effects) if (e.is(setMark)) out = { ...out, [e.value.id]: e.value.pos };
    return out;
  },
});

function placeMark(view: EditorView, id: string, pos: number): void {
  if (view.state.field(markField, false) === undefined) view.dispatch({ effects: StateEffect.appendConfig.of(markField) });
  view.dispatch({ effects: setMark.of({ id, pos }) });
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

/** Where one recording's words go. */
interface Target {
  id: string;
  path: string;
  /** A meeting: each piece goes in as its own paragraph with its time. */
  meeting: boolean;
  place: DictationPlace | null;
}

/** What's going on now: the microphone, or a recording being read from a file. */
interface Session {
  target: Target;
  view: EditorView | null;
  engine: Engine;
  file: boolean;
  /** Its words wait until it stops. */
  held: boolean;
  started: number;
  stop: () => void;
}

const newId = (): string => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export class DictationUi {
  private readonly deps: DictationDeps;
  private session: Session | null = null;
  private readonly bar: HTMLElement;
  private readonly barState: HTMLElement;
  private readonly barTime: HTMLElement;
  private readonly barLevel: HTMLElement;
  private readonly barText: HTMLElement;
  private readonly decisionBtn: HTMLButtonElement;
  private readonly stopBtn: HTMLButtonElement;
  private readonly pauseBtn: HTMLButtonElement;
  private readonly discardBtn: HTMLButtonElement;
  private readonly backlog: Backlog;
  private readonly store = new BrowserStore();
  /** The editor each recording started in (its mark is there). */
  private readonly viewOf = new Map<string, EditorView>();
  /** Lets go of a recording's lock: while it's held, no other window picks the recording up. */
  private readonly locks = new Map<string, () => void>();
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
    this.stopBtn = h("button", { type: "button", class: "btn btn-small btn-primary", onclick: () => this.stop() }, "Stop") as HTMLButtonElement;
    this.pauseBtn = h("button", { type: "button", class: "btn btn-small", onclick: () => (this.backlog.paused ? this.backlog.go() : this.backlog.pause()) }, "Pause") as HTMLButtonElement;
    this.discardBtn = h("button", { type: "button", class: "btn btn-small", onclick: () => this.discard() }, "Discard") as HTMLButtonElement;
    this.backlog = new Backlog({
      store: this.store,
      transcribe: async (pcm, signal) => (await api.transcribe(wavOf(pcm), undefined, signal)).text,
      put: (job, text, start) => this.put(job, text, start),
      trouble: (err) => {
        if (!(err instanceof ApiError)) return "stop";
        if (err.status === 0 || err.status === 502 || err.status === 503) return "retry";
        return err.status === 400 || err.status === 413 ? "skip" : "stop";
      },
      changed: () => this.render(),
      skipped: (err) => toast(`A piece of the recording couldn't be transcribed: ${(err as Error).message}`, "error"),
      done: (job) => {
        this.viewOf.delete(job.id);
        this.locks.get(job.id)?.();
        this.locks.delete(job.id);
        if (job.log) void this.refreshLog(job.log, true);
      },
    });
    this.bar = h(
      "div",
      { class: "dict-bar", role: "status", hidden: true },
      h("span", { class: "dict-dot", "aria-hidden": "true" }),
      this.barState,
      this.barTime,
      this.barLevel,
      this.barText,
      this.decisionBtn,
      this.pauseBtn,
      this.discardBtn,
      this.stopBtn,
    );
    document.body.append(this.bar);
    // The window closes while recording: what was said since the last piece is kept if there's time to write it.
    window.addEventListener("pagehide", () => this.session?.stop());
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
    // A note just opened has its cursor before the title: words go to its end, not in front of that.
    const { head } = view.state.selection.main;
    await this.start(this.deps.pathOf(view), view, head || view.state.doc.length, false);
  }

  async start(path: string, view: EditorView | null, at: number, meeting: boolean, log: string | null = null): Promise<void> {
    if (this.session) this.stop();
    const engine = await this.engine();
    if (!engine) {
      this.setup();
      return;
    }
    const target: Target = { id: newId(), path, meeting, place: view ? placeAt(view.state.doc.toString(), at) : null };
    if (view) {
      placeMark(view, target.id, at);
      this.viewOf.set(target.id, view);
    }
    const held = engine === "whisper" && localStorage.getItem(WHEN_KEY) === "after";
    const s: Session = { target, view, engine, file: false, held, started: Date.now(), stop: () => undefined };
    this.session = s;
    if (this.backlog.paused) this.backlog.go(); // else these words would wait too
    try {
      if (engine === "browser") this.startBrowser(s, log);
      else await this.startWhisper(s, log);
    } catch (err) {
      if (this.session === s) this.session = null;
      this.viewOf.delete(target.id);
      this.render();
      const e = err as Error;
      toast(e.name === "NotAllowedError" ? "Notes isn't allowed to use the microphone. Allow it in the window's or browser's settings." : `Couldn't start dictation: ${e.message}`, "error");
      return;
    }
    if (this.session !== s) return s.stop(); // stopped while the microphone was being asked for
    this.barTime.textContent = clock(0);
    this.barText.textContent = "";
    this.tick = window.setInterval(() => {
      this.barTime.textContent = clock((Date.now() - s.started) / 1000);
    }, 500);
    this.render();
    for (const fn of this.listeners) fn(true);
  }

  /** Stop listening. Words still to come go on trailing in. */
  stop(): void {
    const s = this.session;
    if (!s) return;
    this.session = null;
    s.stop();
    clearInterval(this.tick);
    this.render();
    for (const fn of this.listeners) fn(false);
  }

  /** The bar as things are: recording, reading a file, catching up, or nothing (hidden). */
  private render(): void {
    const s = this.session;
    if (s?.file) return; // transcribeFile writes its own progress
    const behind = this.backlog.behind;
    const { paused, error } = this.backlog;
    const waiting = !s && behind > 0;
    this.bar.hidden = !s && !waiting;
    if (this.bar.hidden) return;
    this.bar.classList.toggle("finishing", waiting);
    this.stopBtn.hidden = waiting;
    this.barTime.hidden = this.barLevel.hidden = waiting;
    this.decisionBtn.hidden = !s?.target.meeting;
    this.pauseBtn.hidden = !waiting && !paused;
    this.pauseBtn.textContent = paused ? (error ? "Try again" : "Carry on") : "Pause";
    this.discardBtn.hidden = !waiting || !paused;
    if (s?.engine === "browser") {
      this.barState.textContent = "Listening (browser)";
      return; // its text is the words being heard
    }
    this.barText.title = error ?? "";
    if (waiting) {
      this.barState.textContent = paused ? (error ? "Transcribing stopped" : "Transcribing paused") : "Catching up";
      this.barText.textContent = error ? `${error} (${roughly(behind)} of speech is kept)` : `${roughly(behind)} of speech left`;
      return;
    }
    this.barState.textContent = s!.target.meeting ? "Recording the meeting" : "Listening";
    this.barText.textContent = error
      ? `${error} (the recording is kept)`
      : s!.held
        ? "Words come after you stop."
        : behind > 45
          ? `Words are ${roughly(behind)} behind, and catch up after you stop.`
          : behind
            ? "Transcribing…"
            : "Words appear after each pause.";
  }

  private discard(): void {
    const left = roughly(this.backlog.behind);
    toast(`Throw away ${left} of speech that isn't in your notes yet?`, "warn", [{ label: "Throw it away", run: () => void this.backlog.discard() }], 10_000);
  }

  /** Keep a recording to this window: false when another one has it. */
  private hold(id: string): Promise<boolean> {
    if (!navigator.locks) return Promise.resolve(true);
    return new Promise((resolve) => {
      navigator.locks
        .request(`notes-app:dictation:${id}`, { ifAvailable: true }, (lock) => {
          resolve(lock !== null);
          return lock ? new Promise<void>((free) => this.locks.set(id, free)) : undefined;
        })
        .catch(() => resolve(true));
    });
  }

  /** Speech a closed window left behind: carry on with it (once the server says Whisper can run here). */
  async resume(): Promise<void> {
    if (!this.deps.whisperHere()) return;
    for (const { id } of await this.store.jobs()) {
      if (this.backlog.has(id) || !(await this.hold(id))) continue;
      const job = (await this.store.jobs()).find((j) => j.id === id); // as its window left it
      if (job) this.backlog.adopt(job);
      else this.locks.get(id)?.();
    }
  }

  /** A note was renamed or moved. */
  renamed(from: string, to: string): void {
    if (this.session?.target.path === from) this.session.target.path = to;
    this.backlog.renamed(from, to);
  }

  private startBrowser(s: Session, log: string | null): void {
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
        if (r.isFinal) void this.put(s.target, r[0].transcript.trim(), null);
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
      } else this.viewOf.delete(s.target.id); // after its last words, which come once it's told to stop
    };
    rec.start();
    s.stop = () => {
      alive = false;
      rec.stop();
      if (log) void this.refreshLog(log, true);
    };
  }

  private async startWhisper(s: Session, log: string | null): Promise<void> {
    const mic = new Mic();
    const { id } = s.target;
    const chunker = new Chunker((pcm, start) => this.backlog.add(id, pcm, start, RATE));
    await mic.start((samples) => chunker.push(samples));
    // The job is the session's target itself, so a rename or a new place is seen by both.
    this.backlog.begin(Object.assign(s.target, { log, pieces: [] }), s.held);
    void this.hold(id);
    const meter = window.setInterval(() => {
      (this.barLevel.firstChild as HTMLElement).style.width = `${Math.min(100, Math.round(Math.sqrt(mic.level) * 260))}%`;
    }, 100);
    s.stop = () => {
      clearInterval(meter);
      mic.stop();
      chunker.flush();
      this.backlog.end(id);
    };
  }

  /** Put words into the note: at their mark in the view they started in, or where that was in the note's text (a meeting's transcript). */
  private async put(t: Target, text: string, startSec: number | null): Promise<void> {
    if (!text) return;
    const v = this.viewOf.get(t.id);
    const mark = v && !(v as unknown as { destroyed?: boolean }).destroyed && this.deps.pathOf(v) === t.path ? v.state.field(markField, false)?.[t.id] : undefined;
    const piece = (before: string) => {
      if (t.meeting) {
        const lead = !before || before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
        return `${lead}${startSec !== null ? `**[${clock(startSec)}]** ` : ""}${text}\n\n`;
      }
      const lead = !before || /[\s(]$/.test(before) ? "" : " ";
      const t2 = !before || /[.!?]\s*$|\n\s*$/.test(before) ? text.charAt(0).toUpperCase() + text.slice(1) : text;
      return lead + t2;
    };
    if (v && mark !== undefined) {
      const insert = piece(v.state.sliceDoc(Math.max(0, mark - 2), mark));
      v.dispatch({ changes: { from: mark, insert }, userEvent: "input.dictation" });
      t.place = placeAt(v.state.doc.toString(), mark + insert.length);
      return;
    }
    // The pane moved on to another note, or this is another window: found again by the text it came after.
    const doc = (await this.noteFor(t)).doc.toString();
    const at = t.meeting || !t.place ? (t.meeting ? transcriptPos(doc) : doc.length) : findPlace(doc, t.place);
    const insert = piece(doc.slice(Math.max(0, at - 2), at));
    const next = doc.slice(0, at) + insert + doc.slice(at);
    await this.setDoc(t.path, next);
    t.place = placeAt(next, at + insert.length);
  }

  /** The note the words belong to; a new one when it was deleted while they were on their way. */
  private async noteFor(t: Target): Promise<NoteBuffer> {
    try {
      return await this.deps.buffers.open(t.path);
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 404) throw err;
      const note = await api.create("Dictation", modeOf(t.path));
      t.path = note.path;
      t.place = null;
      toast("The note being dictated into is gone. The rest of its words are in a new note.", "warn", [{ label: "Open it", run: () => this.deps.openNote(note.path) }], 10_000);
      return this.deps.buffers.open(note.path);
    }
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
    const t = s.target;
    const v = s.view;
    const mark = v ? v.state.field(markField, false)?.[t.id] : undefined;
    const line = `${t.meeting ? "" : "\n"}**Decision:** `;
    if (v && mark !== undefined && this.deps.pathOf(v) === t.path) {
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
    if (this.session) this.stop();
    const text = view?.state.doc.toString() ?? "";
    const at = meeting ? transcriptPos(text) : view?.state.selection.main.head ?? 0;
    const target: Target = { id: newId(), path, meeting, place: view ? placeAt(text, at) : null };
    const log = meeting ? meetingOf(text) : null;
    if (view) {
      placeMark(view, target.id, at);
      this.viewOf.set(target.id, view);
    }
    let cancelled = false;
    const s: Session = { target, view, engine: "whisper", file: true, held: false, started: Date.now(), stop: () => (cancelled = true) };
    this.session = s;
    /** The bar goes back to what else is going on (speech catching up), or away. */
    const over = () => {
      if (this.session === s) this.session = null;
      this.viewOf.delete(target.id);
      this.render();
    };
    this.bar.hidden = false;
    this.bar.classList.remove("finishing");
    this.barTime.hidden = this.barLevel.hidden = this.stopBtn.hidden = false;
    this.decisionBtn.hidden = this.pauseBtn.hidden = this.discardBtn.hidden = true;
    this.barState.textContent = `Reading ${file.name}…`;
    this.barTime.textContent = "";
    this.barText.textContent = "";
    let samples: Float32Array;
    try {
      samples = await decodeFile(file);
    } catch {
      over();
      toast("Notes can't read that file's sound. Try an MP3, M4A, WAV or WebM file.", "error");
      return;
    }
    // Pieces are cut as they're sent, one at a time (cutting them all first kept another copy of the recording).
    let piece: { pcm: Int16Array; start: number } | null = null;
    const chunker = new Chunker((pcm, start) => (piece = { pcm, start }), 20, 30);
    let failed = false;
    if (!cancelled) this.barState.textContent = `Transcribing ${file.name}`;
    const total = samples.length;
    const send = async (p: { pcm: Int16Array; start: number }, done: number): Promise<void> => {
      if (this.session === s) {
        this.barTime.textContent = `${clock(p.start)} of ${clock(total / RATE)}`;
        this.barText.textContent = `${Math.round((done / total) * 100)}%`;
      }
      try {
        const r = await api.transcribe(wavOf(p.pcm));
        if (r.text) await this.put(target, r.text, meeting ? p.start : null);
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
    over();
    if (!failed) toast(cancelled ? "Stopped transcribing." : "Recording transcribed.", "info", [], 2500);
    if (log) void this.refreshLog(log, true);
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
    const after = h("input", { type: "checkbox", class: "dict-after" }) as HTMLInputElement;
    after.checked = localStorage.getItem(WHEN_KEY) === "after";
    const close = () => backdrop.remove();
    const save = async () => {
      try {
        if (browserOk) {
          if (useBrowser.checked) localStorage.setItem(ENGINE_KEY, "browser");
          else localStorage.removeItem(ENGINE_KEY);
        }
        if (this.deps.whisperHere()) {
          if (after.checked) localStorage.setItem(WHEN_KEY, "after");
          else localStorage.removeItem(WHEN_KEY);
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
            h("label", { class: "field-inline" }, after, " Transcribe after I stop"),
            h("p", { class: "field-help" }, "For a slow computer: it only records while you speak. Without this the words come as you speak; a computer that can't keep up falls behind and catches up afterwards. Either way the sound is kept on this computer until its words are in the note, then deleted, even if Notes is closed in between."),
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
