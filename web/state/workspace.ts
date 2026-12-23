// Workspace state: layout preset, panes, active pane. Always an array of
// panes, never a single global editor. Persisted per browser in localStorage
// (window state is per device, so it never goes into the notes repo).

export type LayoutPreset = "1" | "2v" | "2h" | "3" | "2x2";

export interface TabView {
  cursor: { anchor: number; head: number };
  scrollTop: number;
}

export interface PaneState {
  id: string;
  notePath: string | null;
  cursor: { anchor: number; head: number };
  scrollTop: number;
  /** Files open in this pane as tabs (IDE mode shows them), including notePath. */
  tabs: string[];
  /** Where each background tab was left (cursor, scroll), restored when it's shown again. */
  views: Record<string, TabView>;
}

/** Tabs kept per pane; opening more closes the oldest that isn't showing. */
export const MAX_TABS = 20;

export interface WorkspaceState {
  layout: LayoutPreset;
  panes: PaneState[];
  activePaneId: string;
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  /**
   * Where the split-view dividers sit, as a fraction of the main area: `col`
   * between the left and right columns, `row` between the top and bottom rows
   * (in layout 3, the right column's two panes). 0.5 is the middle.
   */
  split: { col: number; row: number };
}

/** The dividers can't squeeze a pane below this share of the area. */
export const SPLIT_MIN = 0.12;
export function clampSplit(f: number): number {
  return Number.isFinite(f) ? Math.min(1 - SPLIT_MIN, Math.max(SPLIT_MIN, f)) : 0.5;
}

export const PRESET_SIZE: Record<LayoutPreset, number> = { "1": 1, "2v": 2, "2h": 2, "3": 3, "2x2": 4 };
export const PRESETS: LayoutPreset[] = ["1", "2v", "2h", "3", "2x2"];

const KEY = "notes-app:workspace:v1";

let counter = 0;
export function newPane(notePath: string | null = null): PaneState {
  counter++;
  return { id: `p${Date.now().toString(36)}${counter}`, notePath, cursor: { anchor: 0, head: 0 }, scrollTop: 0, tabs: notePath ? [notePath] : [], views: {} };
}

export function defaultState(): WorkspaceState {
  const p = newPane();
  return { layout: "1", panes: [p], activePaneId: p.id, sidebarWidth: 280, sidebarCollapsed: false, split: { col: 0.5, row: 0.5 } };
}

/** Preset for a pane count, preferring the current orientation for two panes. */
export function presetFor(count: number, current: LayoutPreset): LayoutPreset {
  if (count <= 1) return "1";
  if (count === 2) return current === "2h" ? "2h" : "2v";
  if (count === 3) return "3";
  return "2x2";
}

export function validate(raw: unknown): WorkspaceState {
  const d = defaultState();
  if (!raw || typeof raw !== "object") return d;
  const s = raw as Partial<WorkspaceState>;
  const layout = PRESETS.includes(s.layout as LayoutPreset) ? (s.layout as LayoutPreset) : "1";
  let panes = Array.isArray(s.panes)
    ? s.panes
        .filter((p) => p && typeof p.id === "string")
        .map((p) => {
          const notePath = typeof p.notePath === "string" ? p.notePath : null;
          let tabs = Array.isArray(p.tabs) ? [...new Set(p.tabs.filter((t): t is string => typeof t === "string"))].slice(0, MAX_TABS) : [];
          if (notePath && !tabs.includes(notePath)) tabs = [...tabs, notePath];
          const views: Record<string, TabView> = {};
          for (const t of tabs) {
            const v = (p.views as Record<string, Partial<TabView>> | undefined)?.[t];
            if (v && t !== notePath) views[t] = { cursor: { anchor: Number(v.cursor?.anchor) || 0, head: Number(v.cursor?.head) || 0 }, scrollTop: Number(v.scrollTop) || 0 };
          }
          return {
            id: p.id,
            notePath,
            cursor: { anchor: Number(p.cursor?.anchor) || 0, head: Number(p.cursor?.head) || 0 },
            scrollTop: Number(p.scrollTop) || 0,
            tabs,
            views,
          };
        })
    : [];
  const n = PRESET_SIZE[layout];
  panes = panes.slice(0, n);
  while (panes.length < n) panes.push(newPane());
  const activePaneId = panes.some((p) => p.id === s.activePaneId) ? (s.activePaneId as string) : panes[0].id;
  return {
    layout,
    panes,
    activePaneId,
    sidebarWidth: Math.min(600, Math.max(180, Number(s.sidebarWidth) || d.sidebarWidth)),
    sidebarCollapsed: Boolean(s.sidebarCollapsed),
    split: { col: clampSplit(Number(s.split?.col ?? 0.5)), row: clampSplit(Number(s.split?.row ?? 0.5)) },
  };
}

type Listener = (s: WorkspaceState, structural: boolean) => void;

/** `p` showing `path` (null: nothing), with the view it had saved for that tab if there was one. */
function showTab(p: PaneState, path: string | null, at?: number): PaneState {
  if (p.notePath === path && at === undefined) return p; // already showing: stay where it is
  const views = { ...p.views };
  if (p.notePath && p.notePath !== path && p.tabs.includes(p.notePath)) views[p.notePath] = { cursor: p.cursor, scrollTop: p.scrollTop };
  const saved = path ? views[path] : undefined;
  if (path) delete views[path];
  const view = at !== undefined ? { cursor: { anchor: at, head: at }, scrollTop: 0 } : (saved ?? { cursor: { anchor: 0, head: 0 }, scrollTop: 0 });
  return { ...p, notePath: path, ...view, views };
}

export class Workspace {
  state: WorkspaceState;
  /**
   * IDE mode: opening a file adds a tab to the pane. Otherwise (notes mode) it
   * replaces the pane's current tab, so notes mode behaves as it always has.
   */
  tabsEnabled = false;
  /** Tabs closed lately (the latest last), with where the cursor was: reopenTab brings them back. Kept for this page only. */
  private closed: { paneId: string; path: string; at: number }[] = [];
  private listeners: Listener[] = [];
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly storage: Storage | null;

  constructor(storage: Storage | null = typeof localStorage === "undefined" ? null : localStorage) {
    this.storage = storage;
    let raw: unknown = null;
    try {
      raw = JSON.parse(storage?.getItem(KEY) ?? "null");
    } catch {
      raw = null;
    }
    this.state = validate(raw);
  }

  onChange(fn: Listener): void {
    this.listeners.push(fn);
  }

  /** structural = panes or layout changed (needs re-render), not just a cursor move. */
  private commit(structural: boolean): void {
    for (const fn of this.listeners) fn(this.state, structural);
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.persist(), structural ? 0 : 500);
  }

  persist(): void {
    try {
      this.storage?.setItem(KEY, JSON.stringify(this.state));
    } catch {
      /* ignore */
    }
  }

  get active(): PaneState {
    return this.state.panes.find((p) => p.id === this.state.activePaneId) ?? this.state.panes[0];
  }

  pane(id: string): PaneState | undefined {
    return this.state.panes.find((p) => p.id === id);
  }

  setActive(id: string): void {
    if (this.state.activePaneId === id || !this.pane(id)) return;
    this.state = { ...this.state, activePaneId: id };
    this.commit(true);
  }

  focusIndex(i: number): void {
    const p = this.state.panes[i];
    if (p) this.setActive(p.id);
  }

  /**
   * Open a note in the active pane (or a given pane). A file that already has
   * a tab there comes back where it was left, unless `at` gives a position.
   */
  open(path: string, paneId = this.state.activePaneId, at?: number): void {
    this.state = {
      ...this.state,
      activePaneId: paneId,
      panes: this.state.panes.map((p) => {
        if (p.id !== paneId) return p;
        let tabs = p.tabs;
        if (!tabs.includes(path)) {
          const i = p.notePath ? tabs.indexOf(p.notePath) : -1;
          if (this.tabsEnabled || i < 0) tabs = i < 0 ? [...tabs, path] : [...tabs.slice(0, i + 1), path, ...tabs.slice(i + 1)];
          else tabs = tabs.map((t, j) => (j === i ? path : t)); // notes mode: replace the current tab
          // Too many: drop the oldest ones that aren't showing.
          while (tabs.length > MAX_TABS) tabs = tabs.filter((t, j) => j !== tabs.findIndex((x) => x !== path));
        }
        const next = showTab({ ...p, tabs }, path, at);
        for (const k of Object.keys(next.views)) if (!tabs.includes(k)) delete next.views[k];
        return next;
      }),
    };
    this.commit(true);
  }

  private rememberClosed(p: PaneState, paths: readonly string[]): void {
    if (!this.tabsEnabled) return;
    for (const path of paths) this.closed.push({ paneId: p.id, path, at: (path === p.notePath ? p.cursor : p.views[path]?.cursor)?.head ?? 0 });
    this.closed = this.closed.slice(-MAX_TABS);
  }

  /** Open the tab closed last again, where it was; ones that are open or gone (`exists`) are passed over. False: none left. */
  reopenTab(exists: (path: string) => boolean): boolean {
    for (let c = this.closed.pop(); c; c = this.closed.pop()) {
      const pane = this.pane(c.paneId) ?? this.active;
      if (pane.tabs.includes(c.path) || !exists(c.path)) continue;
      this.open(c.path, pane.id, c.at);
      return true;
    }
    return false;
  }

  /** Close a tab; if it was showing, its neighbour shows instead (or nothing). */
  closeTab(paneId: string, path: string): void {
    const p = this.pane(paneId);
    if (!p || !p.tabs.includes(path)) return;
    this.rememberClosed(p, [path]);
    const i = p.tabs.indexOf(path);
    const tabs = p.tabs.filter((t) => t !== path);
    const views = { ...p.views };
    delete views[path];
    let next: PaneState = { ...p, tabs, views };
    if (p.notePath === path) next = showTab({ ...next, notePath: null }, tabs[i] ?? tabs[i - 1] ?? null);
    this.state = { ...this.state, panes: this.state.panes.map((x) => (x.id === paneId ? next : x)) };
    this.commit(true);
  }

  /** Close several tabs of a pane at once (the tab menu's "Close others" and "Close to the right"). */
  closeTabs(paneId: string, paths: readonly string[]): void {
    const p = this.pane(paneId);
    const gone = new Set(paths.filter((t) => p?.tabs.includes(t)));
    if (!p || !gone.size) return;
    this.rememberClosed(p, [...gone]);
    const tabs = p.tabs.filter((t) => !gone.has(t));
    const views = { ...p.views };
    for (const t of gone) delete views[t];
    let next: PaneState = { ...p, tabs, views };
    if (p.notePath && gone.has(p.notePath)) {
      // The nearest tab that stays: to the right first, as closing one tab does.
      const i = p.tabs.indexOf(p.notePath);
      const near = p.tabs.slice(i + 1).find((t) => !gone.has(t)) ?? p.tabs.slice(0, i).reverse().find((t) => !gone.has(t)) ?? null;
      next = showTab({ ...next, notePath: null }, near);
    }
    this.state = { ...this.state, panes: this.state.panes.map((x) => (x.id === paneId ? next : x)) };
    this.commit(true);
  }

  /** Show the next (or previous) tab of a pane, wrapping round. */
  cycleTab(paneId: string, step: 1 | -1): void {
    const p = this.pane(paneId);
    if (!p || p.tabs.length < 2) return;
    const i = p.notePath ? p.tabs.indexOf(p.notePath) : -1;
    this.open(p.tabs[(i + step + p.tabs.length) % p.tabs.length], paneId);
  }

  /** "Open to the side": add a pane next to the active one, growing the layout. */
  openToSide(path: string | null, at = 0): void {
    const { panes, layout } = this.state;
    const idx = panes.findIndex((p) => p.id === this.state.activePaneId);
    if (panes.length >= 4) {
      const target = panes[(idx + 1) % panes.length];
      if (path) this.open(path, target.id, at);
      else this.setActive(target.id);
      return;
    }
    const p = newPane(path);
    p.cursor = { anchor: at, head: at };
    const next = [...panes.slice(0, idx + 1), p, ...panes.slice(idx + 1)];
    this.state = { ...this.state, panes: next, layout: presetFor(next.length, layout), activePaneId: p.id };
    this.commit(true);
  }

  /** Close a pane and collapse to the next smaller preset. The last pane is just emptied. */
  close(id: string): void {
    const { panes, layout } = this.state;
    if (panes.length === 1) {
      this.state = { ...this.state, panes: [{ ...panes[0], notePath: null, tabs: [], views: {} }] };
      this.commit(true);
      return;
    }
    const idx = panes.findIndex((p) => p.id === id);
    if (idx < 0) return;
    const next = panes.filter((p) => p.id !== id);
    const activePaneId = this.state.activePaneId === id ? next[Math.max(0, idx - 1)].id : this.state.activePaneId;
    this.state = { ...this.state, panes: next, layout: presetFor(next.length, layout), activePaneId };
    this.commit(true);
  }

  setLayout(layout: LayoutPreset): void {
    const n = PRESET_SIZE[layout];
    let panes = this.state.panes;
    if (panes.length > n) {
      // Keep the active pane visible when shrinking.
      const active = this.active;
      const rest = panes.filter((p) => p.id !== active.id);
      panes = [active, ...rest].slice(0, n);
      const order = this.state.panes.filter((p) => panes.includes(p));
      panes = order;
    }
    while (panes.length < n) panes = [...panes, newPane()];
    const activePaneId = panes.some((p) => p.id === this.state.activePaneId) ? this.state.activePaneId : panes[0].id;
    this.state = { ...this.state, layout, panes, activePaneId };
    this.commit(true);
  }

  /** Swap two panes' places in the layout (dragging a pane by its title bar). */
  swap(a: string, b: string): void {
    const panes = [...this.state.panes];
    const i = panes.findIndex((p) => p.id === a);
    const j = panes.findIndex((p) => p.id === b);
    if (i < 0 || j < 0 || i === j) return;
    [panes[i], panes[j]] = [panes[j], panes[i]];
    this.state = { ...this.state, panes, activePaneId: a };
    this.commit(true);
  }

  /** A note moved: every pane showing it (or with a tab for it) follows. */
  renamed(from: string, to: string): void {
    for (const c of this.closed) if (c.path === from) c.path = to;
    if (!this.state.panes.some((p) => p.notePath === from || p.tabs.includes(from))) return;
    this.state = {
      ...this.state,
      panes: this.state.panes.map((p) => {
        if (p.notePath !== from && !p.tabs.includes(from)) return p;
        const views = { ...p.views };
        if (views[from]) {
          views[to] = views[from];
          delete views[from];
        }
        const tabs = [...new Set(p.tabs.map((t) => (t === from ? to : t)))];
        return { ...p, notePath: p.notePath === from ? to : p.notePath, tabs, views };
      }),
    };
    this.commit(true);
  }

  /** A note disappeared: its tabs close; panes showing it show a neighbouring tab, or nothing. */
  noteGone(path: string): void {
    for (const p of this.state.panes) if (p.tabs.includes(path) || p.notePath === path) {
      if (p.tabs.includes(path)) this.closeTab(p.id, path);
      else {
        this.state = { ...this.state, panes: this.state.panes.map((x) => (x.id === p.id ? { ...x, notePath: null } : x)) };
        this.commit(true);
      }
    }
  }

  saveView(id: string, cursor: { anchor: number; head: number }, scrollTop: number): void {
    const p = this.pane(id);
    if (!p) return;
    p.cursor = cursor;
    p.scrollTop = scrollTop;
    this.commit(false);
  }

  /** Move a split-view divider (fractions; see `split`). Not structural: the grid restyles itself. */
  setSplit(patch: Partial<WorkspaceState["split"]>): void {
    const split = { ...this.state.split };
    if (patch.col !== undefined) split.col = clampSplit(patch.col);
    if (patch.row !== undefined) split.row = clampSplit(patch.row);
    this.state = { ...this.state, split };
    this.commit(false);
  }

  setSidebar(patch: Partial<Pick<WorkspaceState, "sidebarWidth" | "sidebarCollapsed">>): void {
    this.state = { ...this.state, ...patch };
    this.commit(false);
  }
}
