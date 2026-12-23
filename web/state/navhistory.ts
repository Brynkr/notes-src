// Back and forward through the places you've been (Alt+Left / Alt+Right, like a browser or VS Code).
// A place is a note (or file) in a pane, with where the cursor was. Moving between notes in any
// pane adds a place; moving the cursor within a note only updates where that place's cursor is.
// Kept in memory for this page only: it isn't worth persisting.

import type { Workspace, WorkspaceState } from "./workspace.ts";

export interface Place {
  paneId: string;
  path: string;
  at: number;
}

/** Places kept; older ones fall off the back. */
export const MAX_PLACES = 100;
/** Notes remembered as shown lately. */
export const MAX_RECENT = 12;

export class NavHistory {
  private places: Place[] = [];
  /** The place showing now: places[index]. */
  private index = -1;
  /** Set while going back or forward, so that move isn't recorded as a new place. */
  private moving = false;
  /** Every path shown, once each, the latest last (going back counts too): "Go to note" lists these first. */
  private seen: string[] = [];
  private readonly ws: Workspace;
  /** Paths that can't be opened any more (deleted notes) are skipped. */
  private readonly exists: (path: string) => boolean;

  constructor(ws: Workspace, exists: (path: string) => boolean = () => true) {
    this.ws = ws;
    this.exists = exists;
    this.observe(ws.state);
    ws.onChange((s) => this.observe(s));
  }

  get canGoBack(): boolean {
    return this.index > 0;
  }

  get canGoForward(): boolean {
    return this.index < this.places.length - 1;
  }

  /** For tests and the palette. */
  get list(): readonly Place[] {
    return this.places;
  }

  get position(): number {
    return this.index;
  }

  /** The notes shown lately, the latest first, without the one showing now. */
  recent(): string[] {
    const now = this.ws.active.notePath;
    return this.seen.filter((p) => p !== now && this.exists(p)).reverse();
  }

  back(): boolean {
    return this.go(-1);
  }

  forward(): boolean {
    return this.go(1);
  }

  /** A note was renamed or moved: its places follow it. */
  renamed(from: string, to: string): void {
    for (const p of this.places) if (p.path === from) p.path = to;
    this.seen = [...new Set(this.seen.map((p) => (p === from ? to : p)))];
  }

  private observe(s: WorkspaceState): void {
    const pane = s.panes.find((p) => p.id === s.activePaneId);
    if (!pane?.notePath) return;
    if (this.seen[this.seen.length - 1] !== pane.notePath) this.seen = [...this.seen.filter((p) => p !== pane.notePath), pane.notePath].slice(-MAX_RECENT);
    const here = { paneId: pane.id, path: pane.notePath, at: pane.cursor.head };
    const cur = this.places[this.index];
    if (cur && cur.paneId === here.paneId && cur.path === here.path) {
      cur.at = here.at; // same place: just remember where the cursor is now
      return;
    }
    if (this.moving) return;
    // Somewhere new: anything ahead of here is forgotten, as in a browser.
    this.places = this.places.slice(0, this.index + 1);
    // The previous place's cursor is the one it was left at (the pane's views keep it in IDE mode;
    // in notes mode the tab was replaced, so what was last seen stands).
    this.places.push(here);
    if (this.places.length > MAX_PLACES) this.places = this.places.slice(this.places.length - MAX_PLACES);
    this.index = this.places.length - 1;
  }

  private go(step: 1 | -1): boolean {
    let i = this.index + step;
    while (i >= 0 && i < this.places.length && !this.exists(this.places[i].path)) {
      this.places.splice(i, 1);
      if (step < 0) {
        i--;
        this.index--; // the current place moved down one
      }
    }
    if (i < 0 || i >= this.places.length) return false;
    const target = this.places[i];
    this.index = i;
    const pane = this.ws.pane(target.paneId) ? target.paneId : this.ws.state.activePaneId;
    if (pane !== target.paneId) target.paneId = pane; // that pane was closed: use the active one
    this.moving = true;
    try {
      this.ws.open(target.path, pane, target.at);
    } finally {
      this.moving = false;
    }
    return true;
  }
}
