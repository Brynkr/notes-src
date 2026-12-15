// What the podcast and audiobook players share (web/ui/podcasts.ts, web/ui/audiobooks.ts):
// icons, how times are written, and the speed and sleep-timer controls. Its own
// module, so that one add-on switched on doesn't fetch the other's code.

import { h } from "./dom.ts";

export const SPEEDS = [0.5, 0.75, 0.8, 0.9, 1, 1.1, 1.2, 1.25, 1.3, 1.5, 1.75, 2, 2.25, 2.5, 3];

const fill = (d: string) => `<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" stroke="none" aria-hidden="true">${d}</svg>`;
const line = (d: string, w = 16) => `<svg width="${w}" height="${w}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
/** A round arrow with the number of seconds in it. */
export const skipIcon = (back: boolean, n: number) =>
  `<svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${
    back ? '<path d="M3.2 5.2A5.6 5.6 0 1 1 2.4 8.6"/><path d="M3 2.2v3.2h3.2"/>' : '<path d="M12.8 5.2A5.6 5.6 0 1 0 13.6 8.6"/><path d="M13 2.2v3.2H9.8"/>'
  }<text x="8" y="10.6" font-size="5.4" font-weight="700" text-anchor="middle" fill="currentColor" stroke="none" font-family="system-ui, sans-serif">${n}</text></svg>`;
/** The players' icons. */
export const ICONS = {
  play: fill('<path d="M5 3.2v9.6c0 .5.5.8.9.5l7.2-4.8c.4-.3.4-.8 0-1L5.9 2.7c-.4-.3-.9 0-.9.5z"/>'),
  pause: fill('<rect x="4" y="3" width="3" height="10" rx="1"/><rect x="9" y="3" width="3" height="10" rx="1"/>'),
  download: line('<path d="M8 2.5v8M4.8 7.5L8 10.7l3.2-3.2M3 13.5h10"/>'),
  downloaded: line('<path d="M3 13.5h10M4.5 7.5l2.5 2.5 4.5-5"/>'),
  add: line('<path d="M8 3v10M3 8h10"/>'),
  queued: line('<path d="M3 4.5h7M3 8h7M3 11.5h4M10.5 11l1.5 1.5 3-3"/>'),
  check: line('<path d="M3 8.5l3 3 7-7"/>'),
  remove: line('<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>', 14),
  up: line('<path d="M4 10l4-4 4 4"/>'),
  down: line('<path d="M4 6l4 4 4-4"/>'),
  back: line('<path d="M10 3.5L5.5 8l4.5 4.5"/>'),
  library: line('<path d="M2.5 2.5v11M5.5 2.5v11M8.5 3l3.5 10.2"/>'),
  close: line('<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>', 14),
  volume: line('<path d="M2.5 6.2h2.2L8 3.5v9L4.7 9.8H2.5z"/><path d="M10.5 5.8a3 3 0 0 1 0 4.4M12.3 4a5.5 5.5 0 0 1 0 8"/>'),
  muted: line('<path d="M2.5 6.2h2.2L8 3.5v9L4.7 9.8H2.5z"/><path d="M10.5 6.2l3 3.6M13.5 6.2l-3 3.6"/>'),
  refresh: line('<path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.5v3h-3"/>'),
};

// --- times -------------------------------------------------------------------------------------

export function formatTime(s: number | null | undefined): string {
  if (s === null || s === undefined || !Number.isFinite(s) || s < 0) return "–:––";
  const t = Math.floor(s);
  const hh = Math.floor(t / 3600);
  const mm = Math.floor((t % 3600) / 60);
  const ss = String(t % 60).padStart(2, "0");
  return hh ? `${hh}:${String(mm).padStart(2, "0")}:${ss}` : `${mm}:${ss}`;
}

/** "1 hr 5 min", "45 min", "40 sec". */
export function formatLength(s: number | null | undefined): string {
  if (!s || !Number.isFinite(s) || s <= 0) return "";
  if (s < 60) return `${Math.round(s)} sec`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} hr${m % 60 ? ` ${m % 60} min` : ""}`;
}

// --- speed and the sleep timer -----------------------------------------------------------------

export function speedSelect(player: { setSpeed(s: number): void }, cls: string): HTMLSelectElement {
  const sel = h(
    "select",
    { class: `pod-speed ${cls}`, title: "Playback speed", "aria-label": "Playback speed" },
    ...SPEEDS.map((s) => h("option", { value: String(s) }, `${s}×`)),
  ) as HTMLSelectElement;
  sel.addEventListener("change", () => player.setSpeed(Number(sel.value)));
  return sel;
}

/** A player with a sleep timer (the audiobook player's stops at the end of the chapter: `end` says which). */
export interface Sleeper {
  sleepAt: number | null;
  sleepAtEnd: boolean;
  setSleep(v: number | "end"): void;
}

export function sleepSelect(player: Sleeper, cls: string, end = "episode"): HTMLSelectElement {
  const sel = h(
    "select",
    { class: `pod-sleep ${cls}`, title: "Sleep timer", "aria-label": "Sleep timer" },
    h("option", { value: "0" }, "Sleep: off"),
    ...[5, 10, 15, 30, 45, 60, 90].map((m) => h("option", { value: String(m) }, `Sleep: ${m} min`)),
    h("option", { value: "end" }, `Sleep: end of ${end}`),
  ) as HTMLSelectElement;
  sel.addEventListener("change", () => player.setSleep(sel.value === "end" ? "end" : Number(sel.value)));
  return sel;
}

/** The sleep timer's select, showing the time left. */
export function showSleep(player: Sleeper, sel: HTMLSelectElement): void {
  const left = player.sleepAt === null ? 0 : Math.max(0, Math.ceil((player.sleepAt - Date.now()) / 60_000));
  const value = player.sleepAtEnd ? "end" : player.sleepAt === null ? "0" : sel.value;
  if (sel.value !== value) sel.value = value;
  const opt = sel.selectedOptions[0];
  if (opt && player.sleepAt !== null) opt.textContent = `Sleep: ${left} min left`;
  else for (const o of Array.from(sel.options)) if (o.value !== "0" && o.value !== "end") o.textContent = `Sleep: ${o.value} min`;
  sel.classList.toggle("on", player.sleepAt !== null || player.sleepAtEnd);
}
