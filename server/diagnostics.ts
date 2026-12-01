// Cheap timing for Settings → Diagnostics: how long API calls and syncs take.
// A fixed-size window per name, so it never grows; recording is a few array ops.

const WINDOW = 50;

export interface TimingSummary {
  name: string;
  count: number;
  lastMs: number;
  avgMs: number;
  maxMs: number;
}

export class Timings {
  private readonly samples = new Map<string, { recent: number[]; count: number }>();

  record(name: string, ms: number): void {
    let s = this.samples.get(name);
    if (!s) {
      if (this.samples.size > 200) return; // unknown routes can't grow this without bound
      s = { recent: [], count: 0 };
      this.samples.set(name, s);
    }
    s.count++;
    s.recent.push(ms);
    if (s.recent.length > WINDOW) s.recent.shift();
  }

  summary(): TimingSummary[] {
    const round = (n: number) => Math.round(n * 10) / 10;
    return [...this.samples.entries()]
      .map(([name, s]) => ({
        name,
        count: s.count,
        lastMs: round(s.recent[s.recent.length - 1] ?? 0),
        avgMs: round(s.recent.reduce((a, b) => a + b, 0) / Math.max(1, s.recent.length)),
        maxMs: round(Math.max(0, ...s.recent)),
      }))
      .sort((a, b) => b.avgMs * b.count - a.avgMs * a.count);
  }
}

/** One per process: survives Settings swapping the notes folder. */
export const timings = new Timings();
