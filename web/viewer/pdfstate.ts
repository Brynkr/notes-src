// What the PDF viewer mode remembers, per device (localStorage, like the
// layout): where each document was left (page, place on it, zoom, turn), the
// documents read most, and the tabs that were open. Apart from the DOM so it
// can be unit-tested (tests/web/pdfstate.test.ts).

const KEY = "notes-app:pdf:v1";
/** Places kept; the documents not opened for longest are forgotten first. */
export const MAX_PLACES = 300;
export const MAX_RECENT = 60;

/** Fit the page, fit the width, or a scale (1 = actual size). */
export type PdfZoom = "page" | "width" | number;

export interface PdfPlace {
  /** 1-based. */
  page: number;
  /** How far down that page the top of the view is, 0 to 1. */
  offset: number;
  zoom: PdfZoom;
  /** Quarter turns clockwise, 0 to 3. */
  turns: number;
  /** When it was saved, for forgetting the oldest. */
  at: number;
}

export interface PdfRecent {
  path: string;
  name: string;
  size: number;
  mtimeMs: number;
  /** Times opened, and when last. */
  count: number;
  opened: number;
}

interface Saved {
  places: Record<string, PdfPlace>;
  recent: PdfRecent[];
  tabs: string[];
  active: string | null;
  side: "bookmarks" | "files";
  folder: string | null;
}

type Store = Pick<Storage, "getItem" | "setItem">;

const isZoom = (z: unknown): z is PdfZoom => z === "page" || z === "width" || (typeof z === "number" && z >= 0.1 && z <= 64);
const num = (x: unknown, min: number, max: number): number | null => (typeof x === "number" && Number.isFinite(x) && x >= min && x <= max ? x : null);

function readPlace(raw: unknown): PdfPlace | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const page = num(r.page, 1, 1e6);
  const offset = num(r.offset, 0, 1);
  if (page === null || offset === null || !isZoom(r.zoom)) return null;
  return { page: Math.floor(page), offset, zoom: r.zoom, turns: Math.floor(num(r.turns, 0, 3) ?? 0), at: num(r.at, 0, Number.MAX_SAFE_INTEGER) ?? 0 };
}

function readRecent(raw: unknown): PdfRecent | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.path !== "string" || !r.path || typeof r.name !== "string") return null;
  return { path: r.path, name: r.name, size: num(r.size, 0, Number.MAX_SAFE_INTEGER) ?? 0, mtimeMs: num(r.mtimeMs, 0, Number.MAX_SAFE_INTEGER) ?? 0, count: Math.floor(num(r.count, 1, 1e9) ?? 1), opened: num(r.opened, 0, Number.MAX_SAFE_INTEGER) ?? 0 };
}

export class PdfState {
  private readonly store: Store | null;
  private readonly now: () => number;
  private s: Saved = { places: {}, recent: [], tabs: [], active: null, side: "files", folder: null };

  constructor(store: Store | null = defaultStore(), now: () => number = Date.now) {
    this.store = store;
    this.now = now;
    try {
      const raw = JSON.parse(store?.getItem(KEY) ?? "{}") as Record<string, unknown>;
      if (raw.places && typeof raw.places === "object") {
        for (const [path, p] of Object.entries(raw.places as object)) {
          const place = readPlace(p);
          if (place) this.s.places[path] = place;
        }
      }
      if (Array.isArray(raw.recent)) this.s.recent = raw.recent.map(readRecent).filter((r): r is PdfRecent => r !== null).slice(0, MAX_RECENT);
      if (Array.isArray(raw.tabs)) this.s.tabs = [...new Set(raw.tabs.filter((t): t is string => typeof t === "string" && t !== ""))].slice(0, 30);
      if (typeof raw.active === "string" && this.s.tabs.includes(raw.active)) this.s.active = raw.active;
      if (raw.side === "bookmarks" || raw.side === "files") this.s.side = raw.side;
      if (typeof raw.folder === "string") this.s.folder = raw.folder;
    } catch {
      /* storage blocked or damaged: start afresh */
    }
  }

  /** Where a document was left, or null for one not seen before. */
  place(path: string): PdfPlace | null {
    return this.s.places[path] ?? null;
  }

  setPlace(path: string, place: Omit<PdfPlace, "at">): void {
    this.s.places[path] = { ...place, at: this.now() };
    const paths = Object.keys(this.s.places);
    if (paths.length > MAX_PLACES) {
      paths.sort((a, b) => this.s.places[a].at - this.s.places[b].at);
      for (const p of paths.slice(0, paths.length - MAX_PLACES)) delete this.s.places[p];
    }
    this.save();
  }

  /** A document was opened: it counts towards "Frequently read". */
  opened(file: { path: string; name: string; size: number; mtimeMs: number }): void {
    const was = this.s.recent.find((r) => r.path === file.path);
    const rec: PdfRecent = { ...file, count: (was?.count ?? 0) + 1, opened: this.now() };
    this.s.recent = [rec, ...this.s.recent.filter((r) => r.path !== file.path)].slice(0, MAX_RECENT);
    this.save();
  }

  /** Take a document off the start page (its file is untouched). */
  forget(path: string): void {
    this.s.recent = this.s.recent.filter((r) => r.path !== path);
    delete this.s.places[path];
    this.save();
  }

  /** The documents opened most, the latest first among equals. */
  frequent(n: number): PdfRecent[] {
    return this.s.recent.slice().sort((a, b) => b.count - a.count || b.opened - a.opened).slice(0, n);
  }

  recent(path: string): PdfRecent | null {
    return this.s.recent.find((r) => r.path === path) ?? null;
  }

  get tabs(): string[] {
    return this.s.tabs.slice();
  }
  get active(): string | null {
    return this.s.active;
  }
  setTabs(tabs: string[], active: string | null): void {
    this.s.tabs = tabs.slice();
    this.s.active = active !== null && tabs.includes(active) ? active : null;
    this.save();
  }

  get side(): "bookmarks" | "files" {
    return this.s.side;
  }
  setSide(side: "bookmarks" | "files"): void {
    this.s.side = side;
    this.save();
  }

  get folder(): string | null {
    return this.s.folder;
  }
  setFolder(folder: string): void {
    if (folder === this.s.folder) return;
    this.s.folder = folder;
    this.save();
  }

  private save(): void {
    try {
      this.store?.setItem(KEY, JSON.stringify(this.s));
    } catch {
      /* not remembered */
    }
  }
}

function defaultStore(): Store | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

/** The next zoom level up or down through tidy stops (Sumatra's), from wherever the fitted zoom left it. */
const ZOOM_STOPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5, 6.4];
export const MIN_ZOOM = ZOOM_STOPS[0];
export const MAX_ZOOM = ZOOM_STOPS[ZOOM_STOPS.length - 1];
export function pdfZoomStep(scale: number, dir: 1 | -1): number {
  if (dir > 0) return ZOOM_STOPS.find((s) => s > scale * 1.01) ?? MAX_ZOOM;
  for (let i = ZOOM_STOPS.length - 1; i >= 0; i--) if (ZOOM_STOPS[i] < scale * 0.99) return ZOOM_STOPS[i];
  return MIN_ZOOM;
}

/** "Fit page", "Fit width" or "125%". */
export function zoomLabel(zoom: PdfZoom, scale: number): string {
  return zoom === "page" ? "Fit page" : zoom === "width" ? "Fit width" : `${Math.round(scale * 100)}%`;
}

// --- page layout: where each page is down the scroll, and which one is in view ---

/** The top of each page, given their heights and the gap between them (and before the first). */
export function pageTops(heights: readonly number[], gap: number): number[] {
  const tops: number[] = [];
  let y = gap;
  for (const h of heights) {
    tops.push(y);
    y += h + gap;
  }
  return tops;
}

/** The page (0-based) at a scroll position: the last one that starts at or above it. */
export function pageAt(tops: readonly number[], y: number): number {
  let lo = 0;
  let hi = tops.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (tops[mid] <= y) lo = mid;
    else hi = mid - 1;
  }
  return Math.max(0, lo);
}

/** The pages (0-based, inclusive) any part of which is between `top` and `bottom`. */
export function pagesInView(tops: readonly number[], heights: readonly number[], top: number, bottom: number): { first: number; last: number } {
  if (!tops.length) return { first: 0, last: -1 };
  let first = pageAt(tops, top);
  if (tops[first] + heights[first] < top && first < tops.length - 1) first++; // in the gap under a page
  let last = pageAt(tops, bottom);
  if (last < first) last = first;
  return { first, last };
}
