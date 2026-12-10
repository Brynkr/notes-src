// "Pause when the volume is turned to 0" (Appearance, on by default): the music
// and podcast players pause when their own volume goes to 0 or is muted, or the
// computer's does (the server watches that while something plays:
// server/sysvolume.ts, POST /api/system-volume, the "system-volume" event).
// Only turning it down pauses: pressing play with the volume already at 0 plays
// (silently), and turning it back up doesn't start anything.

export interface AudioLike extends EventTarget {
  muted: boolean;
  volume: number;
  paused: boolean;
}

/** Muted, or the volume at 0 (under half a percent, as the sliders round). */
export function isSilentAudio(a: AudioLike): boolean {
  return a.muted || a.volume < 0.005;
}

/** Pause `audio` when it is playing and its own volume is turned to 0 or muted (if `enabled()`). Returns a stop function. */
export function pauseWhenTurnedDown(audio: AudioLike, enabled: () => boolean, pause: () => void): () => void {
  let was = isSilentAudio(audio);
  const on = () => {
    const now = isSilentAudio(audio);
    if (now && !was && !audio.paused && enabled()) pause();
    was = now;
  };
  audio.addEventListener("volumechange", on);
  return () => audio.removeEventListener("volumechange", on);
}

/**
 * The computer's volume as this window last heard it, while it is watching
 * (playing). `event` says when a reading is the turn to silent, which pauses.
 */
export class SystemSilence {
  private watching = false;
  /** Silent or not; null = not known yet. */
  private last: boolean | null = null;

  /** This window asked the server to watch (it started playing). */
  start(): void {
    this.watching = true;
    this.last = null;
  }

  /** The server's answer: the state it knows now (null if it has no reading yet). An event may have come first. */
  answered(silent: boolean | null): void {
    if (this.watching && this.last === null) this.last = silent;
  }

  /** Stopped playing (or the setting was turned off). */
  stop(): void {
    this.watching = false;
    this.last = null;
  }

  /** A "system-volume" event. True: it was just turned to 0 or muted, so pause. */
  event(silent: boolean): boolean {
    if (!this.watching) return false;
    const was = this.last;
    this.last = silent;
    return silent && was === false;
  }
}
