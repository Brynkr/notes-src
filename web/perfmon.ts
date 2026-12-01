// Lightweight numbers for Settings → Diagnostics, gathered by the browser itself
// (Event Timing and Long Tasks APIs): how long each key press took to show on
// screen, and any work that blocked the page for 50 ms or more. The observers
// are batched by the browser; we keep a small fixed window.

const KEEP = 300;
const keyDurations: number[] = [];
const longTasks: { at: number; ms: number }[] = [];
let started = 0;

export function startPerfMonitor(): void {
  if (started || typeof PerformanceObserver === "undefined") return;
  started = performance.now();
  const supported = PerformanceObserver.supportedEntryTypes ?? [];
  if (supported.includes("event")) {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.name !== "keydown" && e.name !== "keypress" && e.name !== "beforeinput") continue;
        keyDurations.push(e.duration);
        if (keyDurations.length > KEEP) keyDurations.shift();
      }
    }).observe({ type: "event", buffered: true, durationThreshold: 16 } as PerformanceObserverInit);
  }
  if (supported.includes("longtask")) {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        longTasks.push({ at: e.startTime, ms: e.duration });
        if (longTasks.length > 50) longTasks.shift();
      }
    }).observe({ type: "longtask", buffered: true });
  }
}

function pct(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

export interface PerfSnapshot {
  /** Key presses that took 16 ms or more to paint (faster ones aren't reported by the browser). */
  slowKeys: number;
  keyP50: number;
  keyP95: number;
  keyMax: number;
  longTasks: number;
  longestTask: number;
  recentLongTasks: { at: number; ms: number }[];
}

export function perfSnapshot(): PerfSnapshot {
  return {
    slowKeys: keyDurations.length,
    keyP50: pct(keyDurations, 50),
    keyP95: pct(keyDurations, 95),
    keyMax: Math.max(0, ...keyDurations),
    longTasks: longTasks.length,
    longestTask: Math.max(0, ...longTasks.map((t) => t.ms)),
    recentLongTasks: longTasks.slice(-5),
  };
}
