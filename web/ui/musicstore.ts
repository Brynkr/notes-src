// What the music player remembers on this device (the page's localStorage), as two values:
//   STATE_KEY   the place in the queue, the position, volume and modes: small, written every 2 s while playing
//   QUEUE_KEY   the queue itself (and its order from before shuffling): written only when it changes
// One value held both until 15 Dec 2026: "Shuffle all" on 10,000 songs made it 293 KB, written again
// every 2 s. A value in that shape is still read (once: the next save writes the two).
// Pure (no DOM), so it is unit-tested: tests/web/musicstore.test.ts.

export const STATE_KEY = "notes-app:music:v1";
export const QUEUE_KEY = "notes-app:music-queue:v1";

export type Repeat = "off" | "all" | "one";

export interface SavedQueue {
  /** Play order (shuffled when shuffle is on). */
  queue: string[];
  /** The order before shuffling, to go back to. */
  order: string[] | null;
}

export interface SavedState {
  index: number;
  position: number;
  volume: number;
  muted: boolean;
  shuffle: boolean;
  repeat: Repeat;
  /** The playing bar was closed (comes back when something is played). */
  hidden: boolean;
  /** The queue played to its end. */
  finished: boolean;
}

export interface Saved extends SavedQueue, SavedState {
  /** The queue has a value of its own already (false: nothing saved yet, or only the old single value). */
  queueStored: boolean;
}

/** What was saved, read through `get` (localStorage.getItem); defaults for whatever is missing or broken. */
export function readSaved(get: (key: string) => string | null): Saved {
  const parse = (text: string | null): Record<string, unknown> => {
    try {
      const v: unknown = JSON.parse(text ?? "{}");
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };
  const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const raw = parse(get(STATE_KEY));
  const queueText = get(QUEUE_KEY);
  // No queue of its own: the old single value had it beside the rest.
  const q = queueText === null ? raw : parse(queueText);
  const queue = ids(q.queue);
  let index = typeof raw.index === "number" && Number.isInteger(raw.index) ? raw.index : -1;
  let position = typeof raw.position === "number" && raw.position > 0 ? raw.position : 0;
  let finished = raw.finished === true;
  // The place is saved with its song. The two values are written together, but if they ever disagree
  // (another window saved its queue, or the storage filled up between the two): that song's place in
  // this queue, or the top of it.
  if (typeof raw.current === "string" && queue[index] !== raw.current) {
    index = queue.indexOf(raw.current);
    if (index < 0) {
      index = queue.length ? 0 : -1;
      position = 0;
      finished = false;
    }
  }
  return {
    queue,
    order: Array.isArray(q.order) ? ids(q.order) : null,
    queueStored: queueText !== null,
    index,
    position,
    volume: typeof raw.volume === "number" ? Math.max(0, Math.min(1, raw.volume)) : 0.8,
    muted: raw.muted === true,
    shuffle: raw.shuffle === true,
    repeat: raw.repeat === "all" || raw.repeat === "one" ? raw.repeat : "off",
    hidden: raw.hidden === true,
    finished,
  };
}

/** The small value: everything but the queue, and the id of the song the place is in. */
export function stateText(s: SavedState, current: string | null): string {
  const { index, position, volume, muted, shuffle, repeat, hidden, finished } = s;
  return JSON.stringify({ index, position, volume, muted, shuffle, repeat, hidden, finished, current });
}

export function queueText(q: SavedQueue): string {
  return JSON.stringify({ queue: q.queue, order: q.order });
}

/** Where the playing song (at `index`) is after the song at `from` moved to `to`: it stays the playing one wherever it lands. */
export function indexAfterMove(index: number, from: number, to: number): number {
  if (index === from) return to;
  if (from < index && to >= index) return index - 1;
  if (from > index && to <= index) return index + 1;
  return index;
}
