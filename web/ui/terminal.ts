// The terminal panel under the panes (and the pop-out window's terminal).
// Loaded on demand the first time a terminal is opened: xterm.js is large.
//
// The shell runs on the server (server/terminal.ts); each terminal here is a
// WebSocket to it. Output the server kept is replayed on attach, so a reload,
// or moving a terminal to its own window and back, carries on where it was.

import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import type { TerminalSessionDto } from "../../shared/types.ts";
import { api, ApiError } from "../api.ts";
import { h, icons, isMac, toast } from "./dom.ts";

const STORE = "notes-app:terminal:v1";

interface Saved {
  height: number;
  open: boolean;
  shell: string;
}

export function loadSaved(): Saved {
  let raw: Partial<Saved> = {};
  try {
    raw = JSON.parse(localStorage.getItem(STORE) ?? "{}") as Partial<Saved>;
  } catch {
    /* defaults */
  }
  return {
    height: typeof raw.height === "number" && raw.height >= 80 ? raw.height : 260,
    open: raw.open === true,
    shell: typeof raw.shell === "string" ? raw.shell : "",
  };
}

function save(patch: Partial<Saved>): void {
  try {
    localStorage.setItem(STORE, JSON.stringify({ ...loadSaved(), ...patch }));
  } catch {
    /* private mode */
  }
}

let cssLoading: Promise<void> | null = null;
/**
 * xterm's own stylesheet, copied into dist/web by the build. Wait for it before
 * opening a screen: xterm measures its cells when it opens.
 */
export function ensureXtermCss(): Promise<void> {
  cssLoading ??= new Promise<void>((resolve) => {
    const link = h("link", { rel: "stylesheet", href: "/xterm.css" });
    link.addEventListener("load", () => resolve());
    link.addEventListener("error", () => resolve());
    document.head.append(link);
  });
  return cssLoading;
}

/** Terminal colours from the theme's CSS variables (the ANSI colours too, so programs stay readable in light themes). */
export function xtermTheme(): ITheme {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  const dark = document.documentElement.style.colorScheme === "dark";
  const [black, white, brightBlack, brightWhite] = dark
    ? [v("--panel-2"), v("--ink"), v("--faint"), v("--ink")]
    : [v("--ink"), v("--muted"), v("--faint"), v("--faint")];
  return {
    background: v("--bg"),
    foreground: v("--ink"),
    cursor: v("--accent"),
    cursorAccent: v("--bg"),
    selectionBackground: v("--mark"),
    selectionForeground: dark ? v("--bg") : v("--ink"),
    black,
    white,
    brightBlack,
    brightWhite,
    red: v("--bad"),
    brightRed: v("--bad"),
    green: v("--ok"),
    brightGreen: v("--ok"),
    yellow: v("--warn"),
    brightYellow: v("--warn"),
    blue: v("--accent"),
    brightBlue: v("--accent"),
    magenta: v("--string"),
    brightMagenta: v("--string"),
    cyan: v("--accent"),
    brightCyan: v("--accent"),
  };
}

function fontFamily(): string {
  return getComputedStyle(document.documentElement).getPropertyValue("--mono").trim() || "monospace";
}

/** One terminal: an xterm.js screen joined to a server session over a WebSocket. */
export class TermView {
  readonly el: HTMLElement;
  id: string | null;
  label: string;
  exited: number | null = null;
  /** Another window took this terminal over. */
  moved = false;
  private readonly term: Terminal;
  private readonly fit = new FitAddon();
  private ws: WebSocket | null = null;
  private disposed = false;
  private opened = false;
  private retries = 0;
  private readonly overlay: HTMLElement;
  private readonly resizeObs: ResizeObserver;
  private fitQueued = false;
  private sentSize = "";
  /** Typed before the connection was open (right after opening the panel): sent once it is. */
  private typeahead = "";
  /** One command rather than a shell (a test run): it ends when the command does, and stays to be read. */
  run: boolean;
  /** The tab was closed while its run was going: it goes once the run has stopped. */
  stopping = false;
  /** When Ctrl+C last went to a run, and whether holding a repeat back has been said. */
  private interruptedAt = 0;
  private heldSaid = false;
  onExit: () => void = () => undefined;
  onMoved: (moved: boolean) => void = () => undefined;
  /** Any key after the shell has ended. */
  onDone: () => void = () => undefined;

  constructor(session: TerminalSessionDto | null) {
    this.id = session?.id ?? null;
    this.label = session?.label ?? "Terminal";
    this.exited = session?.exited ?? null;
    this.run = session?.run === true;
    this.overlay = h("div", { class: "term-overlay", hidden: true });
    this.el = h("div", { class: "term-view" }, this.overlay);
    this.term = new Terminal({
      fontFamily: fontFamily(),
      fontSize: 13,
      lineHeight: 1.15,
      cursorBlink: true,
      scrollback: 5000,
      allowProposedApi: false,
      macOptionIsMeta: true,
      theme: xtermTheme(),
    });
    this.term.loadAddon(this.fit);
    this.term.attachCustomKeyEventHandler((e) => this.keyFilter(e));
    this.term.onData((d) => {
      if (this.exited !== null) {
        if (!this.run) this.onDone(); // a finished run stays until its tab is closed: a stray key mustn't lose the output
        return;
      }
      if (this.run && d === "\x03" && !this.mayInterrupt()) return;
      if (this.ws?.readyState === WebSocket.OPEN) this.ws.send("d" + d);
      else if (!this.moved && this.typeahead.length < 64 * 1024) this.typeahead += d;
    });
    this.resizeObs = new ResizeObserver(() => this.queueFit());
  }

  /**
   * Ctrl+C in a run: the first goes through, a repeat within three seconds doesn't.
   * RemoteVnV cancels the test on the test jig when it's interrupted, and a second
   * Ctrl+C on top of that leaves the jig's queue in a state that has to be cleared by hand.
   */
  private mayInterrupt(): boolean {
    const now = Date.now();
    if (now - this.interruptedAt < 3000) {
      if (!this.heldSaid) this.term.write("\r\n\x1b[2mCtrl+C was sent; waiting for the run to stop. Again in 3 s sends another.\x1b[0m\r\n");
      this.heldSaid = true;
      return false;
    }
    this.interruptedAt = now;
    this.heldSaid = false;
    return true;
  }

  /** Stop a run as it's stopped by hand: one Ctrl+C (none if one has just been sent). */
  interrupt(): void {
    if (this.exited !== null || this.ws?.readyState !== WebSocket.OPEN) return;
    if (Date.now() - this.interruptedAt < 3000) return;
    this.interruptedAt = Date.now();
    this.ws.send("d\x03");
  }

  /** Keys xterm shouldn't take: copy with a selection, paste, and the terminal's own toggle. */
  private keyFilter(e: KeyboardEvent): boolean {
    if (e.type !== "keydown") return true;
    const mod = isMac ? e.metaKey : e.ctrlKey;
    // Ctrl+` (show or hide the panel) is the app's.
    if (e.code === "Backquote" && e.ctrlKey) return false;
    if (isMac) return true; // Cmd+C / Cmd+V already reach the browser
    // Windows/Linux: Ctrl+C copies when there's a selection (else it interrupts),
    // Ctrl+V and Ctrl+Shift+V paste, Ctrl+Shift+C copies.
    const k = e.key.toLowerCase();
    if (mod && k === "c" && (e.shiftKey || this.term.hasSelection())) {
      const text = this.term.getSelection();
      if (text) void navigator.clipboard?.writeText(text).catch(() => undefined);
      this.term.clearSelection();
      e.preventDefault();
      return false;
    }
    if (mod && k === "v") return false; // the browser's paste event; xterm handles that
    return true;
  }

  /** Put the screen into its element (which must be in the page). */
  open(): void {
    if (this.opened) return;
    this.opened = true;
    this.term.open(this.el);
    this.resizeObs.observe(this.el);
    this.fitNow();
  }

  /** Start a new session at the current size (for a view made without one). */
  async start(create: (cols: number, rows: number) => Promise<TerminalSessionDto>): Promise<void> {
    this.open();
    this.fitNow();
    const s = await create(this.term.cols, this.term.rows);
    this.id = s.id;
    this.label = s.label;
    this.run = s.run === true;
    this.sentSize = `${this.term.cols},${this.term.rows}`;
    await this.connect();
  }

  async connect(): Promise<void> {
    if (!this.id || this.disposed) return;
    this.open();
    let ticket: string;
    try {
      ticket = (await api.terminalTicket(this.id)).ticket;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) this.ended(null, "This terminal has closed.");
      else this.retryLater();
      return;
    }
    if (this.disposed) return;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}/api/terminal/socket?id=${encodeURIComponent(this.id)}&ticket=${encodeURIComponent(ticket)}`);
    this.ws = ws;
    let replay = true;
    ws.onopen = () => {
      this.retries = 0;
      this.setMoved(false);
      this.sentSize = "";
      this.queueFit();
      if (this.typeahead) {
        ws.send("d" + this.typeahead);
        this.typeahead = "";
      }
    };
    ws.onmessage = (ev) => {
      const msg = String(ev.data);
      if (msg[0] === "o") {
        if (replay) {
          // The server replays everything it kept: start from a clean screen.
          this.term.reset();
          replay = false;
        }
        this.term.write(msg.slice(1));
      } else if (msg[0] === "x") {
        replay = false;
        this.ended(Number(msg.slice(1)));
      }
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.disposed || this.exited !== null) return;
      if (ev.code === 4000) this.setMoved(true);
      else this.retryLater();
    };
  }

  private retryLater(): void {
    if (this.disposed || this.exited !== null || this.moved) return;
    if (++this.retries > 20) {
      this.ended(null, "Lost the connection to this terminal.");
      return;
    }
    setTimeout(() => void this.connect(), Math.min(5000, 500 * this.retries));
  }

  private ended(code: number | null, why?: string): void {
    if (this.exited !== null) return;
    this.exited = code ?? -1;
    const text = why ?? `${this.run ? "The run" : "The shell"} ended${code ? ` (exit code ${code})` : ""}.`;
    this.term.write(`\r\n\x1b[2m${text} ${this.run && !why ? "Close its tab when you've read it." : "Press any key to close."}\x1b[0m\r\n`);
    this.onExit();
  }

  private setMoved(moved: boolean): void {
    if (this.moved === moved) return;
    this.moved = moved;
    this.overlay.hidden = !moved;
    if (moved) {
      this.overlay.replaceChildren(
        h("p", {}, "This terminal is open in its own window."),
        h("button", { class: "btn", onclick: () => void this.connect().then(() => this.focus()) }, "Bring it back here"),
      );
    }
    this.onMoved(moved);
  }

  private queueFit(): void {
    if (this.fitQueued) return;
    this.fitQueued = true;
    requestAnimationFrame(() => {
      this.fitQueued = false;
      this.fitNow();
    });
  }

  fitNow(): void {
    if (!this.opened || this.disposed || !this.el.isConnected || this.el.clientWidth < 20 || this.el.clientHeight < 20) return;
    try {
      this.fit.fit();
    } catch {
      return; // not measurable yet
    }
    const size = `${this.term.cols},${this.term.rows}`;
    if (size !== this.sentSize && this.ws?.readyState === WebSocket.OPEN) {
      this.sentSize = size;
      this.ws.send("r" + size);
    }
  }

  focus(): void {
    this.term.focus();
  }

  hasFocus(): boolean {
    return this.el.contains(document.activeElement);
  }

  retheme(): void {
    this.term.options.theme = xtermTheme();
    this.term.options.fontFamily = fontFamily();
    this.queueFit();
  }

  /** Stop showing it (the session carries on unless it's closed on the server too). */
  dispose(): void {
    this.disposed = true;
    this.resizeObs.disconnect();
    this.ws?.close();
    this.ws = null;
    this.term.dispose();
    this.el.remove();
  }
}

export interface TerminalPanelOptions {
  /** The note or file the active pane shows: new terminals start in its folder. */
  activePath: () => string | null;
  /** The panel was hidden (give the focus back to the editor). */
  onHidden: () => void;
}

/** Tabs of terminals in a resizable strip under the panes. */
export class TerminalPanel {
  private readonly host: HTMLElement;
  private readonly opts: TerminalPanelOptions;
  private readonly tabsEl: HTMLElement;
  private readonly body: HTMLElement;
  private readonly shellSelect: HTMLSelectElement;
  private readonly popBtn: HTMLButtonElement;
  private views: TermView[] = [];
  private active: TermView | null = null;
  private loaded = false;
  private readonly popups = new Map<TermView, Window>();

  constructor(host: HTMLElement, opts: TerminalPanelOptions) {
    this.host = host;
    this.opts = opts;
    this.tabsEl = h("div", { class: "term-tabs", role: "tablist", "aria-label": "Terminals" });
    this.shellSelect = h("select", { class: "term-shell", title: "Shell for new terminals", "aria-label": "Shell for new terminals" });
    this.shellSelect.addEventListener("change", () => save({ shell: this.shellSelect.value }));
    this.popBtn = h("button", { class: "icon-btn", title: "Open in its own window", "aria-label": "Open in its own window", html: icons.popout, onclick: () => this.popOut() });
    const head = h(
      "div",
      { class: "term-head" },
      this.tabsEl,
      h("button", { class: "icon-btn term-new", title: "New terminal", "aria-label": "New terminal", html: icons.plus, onclick: () => void this.newTerminal() }),
      this.shellSelect,
      h("span", { class: "spacer" }),
      this.popBtn,
      h("button", { class: "icon-btn", title: "Close this terminal", "aria-label": "Close this terminal", html: icons.trash, onclick: () => this.active && this.closeView(this.active) }),
      h("button", { class: "icon-btn", title: `Hide the panel (Ctrl+\`)`, "aria-label": "Hide the terminal panel", html: icons.chevronDown, onclick: () => this.hide() }),
    );
    const grip = h("div", { class: "term-resizer", role: "separator", "aria-orientation": "horizontal", title: "Drag to resize" });
    this.body = h("div", { class: "term-body" });
    host.replaceChildren(grip, head, this.body);
    host.style.setProperty("--terminal-h", `${loadSaved().height}px`);
    grip.addEventListener("pointerdown", (e) => this.dragResize(e, grip));
  }

  get visible(): boolean {
    return !this.host.hidden;
  }

  hasFocus(): boolean {
    return this.host.contains(document.activeElement);
  }

  /** Show the panel; the first time, pick up terminals still running on the server (after a reload) or start one. */
  async show(focus = true): Promise<void> {
    if (!(await this.reveal())) return;
    if (!this.views.length) await this.newTerminal();
    else this.select(this.active ?? this.views[0]);
    if (focus) this.active?.focus();
  }

  /** The panel on screen with what the server still has running; false when that couldn't be read. */
  private async reveal(): Promise<boolean> {
    this.host.hidden = false;
    save({ open: true });
    if (this.loaded) return true;
    this.loaded = true;
    try {
      const [{ shells, sessions }] = await Promise.all([api.terminals(), ensureXtermCss()]);
      const want = loadSaved().shell;
      this.shellSelect.replaceChildren(...shells.map((s) => h("option", { value: s.id }, s.label)));
      if (shells.some((s) => s.id === want)) this.shellSelect.value = want;
      this.shellSelect.hidden = shells.length < 2;
      // A run that finished while the page was away is kept (its output is what it was for); a shell that ended isn't.
      for (const s of sessions) if (s.exited === null || s.run) this.addView(new TermView(s), false);
      for (const v of this.views) void v.connect();
      return true;
    } catch (err) {
      this.loaded = false;
      toast(`Couldn't open the terminal: ${(err as Error).message}`, "error");
      this.hide();
      return false;
    }
  }

  /**
   * Run one command (a test run) in a tab of its own: `create` starts it on the
   * server at the size given. Tabs of runs that have finished make way for it;
   * a run still going keeps its tab. Throws what `create` throws.
   */
  async run(create: (shell: string | undefined, cols: number, rows: number) => Promise<TerminalSessionDto>): Promise<void> {
    if (!(await this.reveal())) return;
    for (const v of [...this.views]) if (v.run && v.exited !== null) this.discard(v);
    const view = new TermView(null);
    view.run = true;
    this.addView(view, true);
    try {
      await view.start((cols, rows) => create(this.shellSelect.value || undefined, cols, rows));
      if (view === this.active) this.popBtn.disabled = view.moved;
      this.renderTabs(); // the focus stays where it was (the editor): the run is watched, not typed into
    } catch (err) {
      this.removeView(view);
      if (!this.views.length) this.hide();
      throw err;
    }
  }

  /** A run is going in one of the tabs. */
  get running(): boolean {
    return this.views.some((v) => v.run && v.exited === null);
  }

  hide(): void {
    if (this.host.hidden) return;
    const hadFocus = this.hasFocus();
    this.host.hidden = true;
    save({ open: false });
    if (hadFocus) this.opts.onHidden();
  }

  focus(): void {
    this.active?.focus();
  }

  /** Show the panel with a new terminal in this folder (the file tree's "Open a terminal here"). */
  async openAt(path: string): Promise<void> {
    if (await this.reveal()) await this.newTerminal(path);
  }

  /** A new terminal, in `at` (an app path) or else the folder of the file the active pane shows. */
  async newTerminal(at?: string): Promise<void> {
    const view = new TermView(null);
    this.addView(view, true);
    try {
      await view.start((cols, rows) => api.newTerminal({ shell: this.shellSelect.value || undefined, path: at ?? this.opts.activePath() ?? undefined, cols, rows }));
      if (view === this.active) this.popBtn.disabled = view.moved;
      this.renderTabs();
      view.focus();
    } catch (err) {
      this.removeView(view);
      toast(`Couldn't start a terminal: ${(err as Error).message}`, "error");
    }
  }

  retheme(): void {
    for (const v of this.views) v.retheme();
  }

  private addView(view: TermView, select: boolean): void {
    this.views.push(view);
    view.el.hidden = true;
    this.body.append(view.el);
    view.onExit = () => {
      if (view.stopping) return this.discard(view, true);
      this.renderTabs();
      // A run that ends while it isn't being watched says so.
      if (view.run && (this.host.hidden || view !== this.active)) toast(`${view.label} ${view.exited ? `ended with exit code ${view.exited}` : "has finished"}.`, view.exited ? "warn" : "info", [{ label: "Show", run: () => (this.host.hidden = false, save({ open: true }), this.select(view), view.focus()) }], 8000);
    };
    view.onDone = () => this.closeView(view);
    view.onMoved = () => {
      this.renderTabs();
      if (view === this.active) this.popBtn.disabled = view.moved;
    };
    if (select || !this.active) this.select(view);
    else this.renderTabs();
  }

  private select(view: TermView): void {
    this.active = view;
    for (const v of this.views) v.el.hidden = v !== view;
    view.open();
    view.fitNow();
    this.popBtn.disabled = view.moved || !view.id;
    this.renderTabs();
  }

  private renderTabs(): void {
    this.tabsEl.replaceChildren(
      ...this.views.map((v) =>
        h(
          "div",
          { class: `term-tab${v === this.active ? " on" : ""}${v.exited !== null ? (v.run ? (v.exited ? " run-failed" : " run-ok") : " ended") : v.run ? " running" : ""}`, role: "tab", "aria-selected": String(v === this.active) },
          h("button", { class: "term-tab-name", title: this.tabTitle(v), onclick: () => (this.select(v), v.focus()) }, v.run ? h("span", { class: "term-run-dot", "aria-hidden": "true" }) : null, v.moved ? `${v.label} ↗` : v.label),
          h("button", { class: "term-tab-close", title: "Close", "aria-label": `Close ${v.label}`, html: icons.close, onclick: () => this.closeView(v) }),
        ),
      ),
    );
  }

  private tabTitle(v: TermView): string {
    if (v.moved) return `${v.label} (in its own window)`;
    if (!v.run) return v.label;
    if (v.exited === null) return v.stopping ? `${v.label} (stopping)` : `${v.label} (running)`;
    return v.exited ? `${v.label} (ended with exit code ${v.exited})` : `${v.label} (finished)`;
  }

  private closeView(view: TermView): void {
    if (view.run && view.exited === null && view.id && !view.stopping) {
      // Closing a run that's going stops it the way it's stopped by hand, with one Ctrl+C, so
      // the test jig's side is cancelled too; the tab goes when it has stopped (or at a second close).
      view.stopping = true;
      view.interrupt();
      this.renderTabs();
      toast(`Stopping ${view.label} (Ctrl+C). Its tab closes when it has stopped; close it again to end it now.`, "info", [], 6000);
      setTimeout(() => this.views.includes(view) && this.discard(view, true), 20_000);
      return;
    }
    this.discard(view, true);
  }

  /** Take a tab away and end its session; `settle`: hide the panel if that was the last, else focus the next. */
  private discard(view: TermView, settle = false): void {
    if (view.id) void api.closeTerminal(view.id).catch(() => undefined);
    this.popups.get(view)?.close();
    this.removeView(view);
    if (!settle) return;
    if (!this.views.length) this.hide();
    else this.active?.focus();
  }

  private removeView(view: TermView): void {
    const i = this.views.indexOf(view);
    if (i < 0) return;
    this.views.splice(i, 1);
    this.popups.delete(view);
    view.dispose();
    if (this.active === view) {
      this.active = null;
      const next = this.views[Math.min(i, this.views.length - 1)];
      if (next) this.select(next);
    }
    this.renderTabs();
  }

  /** Move the active terminal to its own window; it comes back here when that window closes. */
  private popOut(): void {
    const view = this.active;
    if (!view?.id) return;
    const w = window.open(`/terminal.html?id=${encodeURIComponent(view.id)}${view.run ? "&run=1" : ""}`, `notes-terminal-${view.id}`, "popup=yes,width=900,height=560");
    if (!w) {
      toast("The window was blocked. Allow pop-ups for Notes to use a separate terminal window.", "warn");
      return;
    }
    this.popups.set(view, w);
    const watch = setInterval(() => {
      if (!this.views.includes(view)) return clearInterval(watch);
      if (!w.closed) return;
      clearInterval(watch);
      this.popups.delete(view);
      if (view.moved) void view.connect();
    }, 700);
  }

  private dragResize(e: PointerEvent, grip: HTMLElement): void {
    grip.setPointerCapture(e.pointerId);
    document.documentElement.classList.add("row-resizing");
    const bottom = this.host.getBoundingClientRect().bottom;
    const clamp = (y: number) => Math.round(Math.max(80, Math.min(window.innerHeight - 160, bottom - y)));
    const move = (ev: PointerEvent) => this.host.style.setProperty("--terminal-h", `${clamp(ev.clientY)}px`);
    grip.addEventListener("pointermove", move);
    grip.addEventListener(
      "pointerup",
      (ev) => {
        grip.removeEventListener("pointermove", move);
        document.documentElement.classList.remove("row-resizing");
        save({ height: clamp(ev.clientY) });
      },
      { once: true },
    );
  }
}
