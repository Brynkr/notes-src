// Key bindings: one table for every rebindable shortcut, app and editor alike.
//
// A binding is a key sequence in CodeMirror's notation: strokes separated by
// spaces ("Mod-k Mod-b" is a chord), modifiers before the key ("Mod-Shift-d").
// "Mod" is Cmd on macOS and Ctrl elsewhere. Defaults follow Sublime Text 3; the
// owner's changes are stored per device in localStorage and override them.
//
// The dispatcher (`installKeys`) listens on window in the capture phase, so it
// sees keys before CodeMirror. Editor commands run only when the key was pressed
// inside an editor; app commands run anywhere except the terminal, where only
// those marked inTerminal do.

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

export type KeyScope = "app" | "editor";

export interface KeyCommand {
  id: string;
  label: string;
  /** Group shown in Settings. */
  group: string;
  scope: KeyScope;
  /** Default key sequences (several = alternatives). */
  keys: string[];
  /** macOS defaults, when they differ. */
  mac?: string[];
  /**
   * Runs the command. Editor commands get the editor's view (typed loosely here,
   * so this file doesn't pull in CodeMirror). Return false to let the key through.
   */
  run: (view?: unknown) => boolean | void;
  /** Editor commands that also work from the editor's search field (find next…). */
  inPanel?: boolean;
  /**
   * App commands that still work while typing in the terminal panel. Everything
   * else goes to the shell there (Ctrl+K, Alt+D and the like mean something to it).
   */
  inTerminal?: boolean;
  /**
   * App commands that come before editor commands on the same key, even inside an
   * editor (the music keys: F9 is also Sort lines). They return false when they
   * don't apply, and the key goes on to the editor command.
   */
  beforeEditor?: boolean;
}

const STORE = "notes-app:keys:v1";
const MODS = ["Ctrl", "Alt", "Shift", "Meta"] as const;

/** Physical keys that don't produce a letter: named by position, so Shift doesn't change them. */
const CODE_NAMES: Record<string, string> = {
  Slash: "/", Backslash: "\\", BracketLeft: "[", BracketRight: "]", Comma: ",", Period: ".",
  Minus: "-", Equal: "=", Semicolon: ";", Quote: "'", Backquote: "`", Space: "Space",
  NumpadAdd: "+", NumpadSubtract: "-", NumpadMultiply: "*", NumpadDivide: "/", NumpadEnter: "Enter",
};

/** Canonical stroke: modifiers in a fixed order, "Mod" resolved for this platform, key lower-cased. */
export function normalizeStroke(stroke: string, mac = isMac): string {
  const parts = stroke.split(/-(?!$)/);
  let key = parts.pop() ?? "";
  const mods = new Set<string>();
  for (const p of parts) {
    const m = p.toLowerCase();
    if (m === "mod") mods.add(mac ? "Meta" : "Ctrl");
    else if (m === "ctrl" || m === "control" || m === "c") mods.add("Ctrl");
    else if (m === "alt" || m === "a" || m === "option") mods.add("Alt");
    else if (m === "shift" || m === "s") mods.add("Shift");
    else if (m === "meta" || m === "cmd" || m === "m") mods.add("Meta");
  }
  if (key === " ") key = "Space";
  if (key.length === 1) key = key.toLowerCase();
  return [...MODS.filter((m) => mods.has(m)), key].join("-");
}

export function normalizeSequence(seq: string, mac = isMac): string {
  return seq.trim().split(/\s+/).map((s) => normalizeStroke(s, mac)).join(" ");
}

/** The stroke a key event represents, or null for a lone modifier. */
export function strokeOf(e: KeyboardEvent): string | null {
  if (e.key === "Control" || e.key === "Shift" || e.key === "Alt" || e.key === "Meta" || e.key === "Dead" || e.key === "Process") return null;
  let key: string;
  if (/^[a-zA-Z]$/.test(e.key) && !e.altKey) key = e.key.toLowerCase(); // layout-aware letters
  else if (e.code.startsWith("Key")) key = e.code.slice(3).toLowerCase();
  else if (e.code.startsWith("Digit")) key = e.code.slice(5);
  else if (CODE_NAMES[e.code]) key = CODE_NAMES[e.code];
  else if (e.key === " ") key = "Space";
  else key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const mods = [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Meta"].filter(Boolean);
  return [...mods, key].join("-");
}

/** How a sequence is shown: "Ctrl+Shift+D", "Ctrl+K, Ctrl+B"; on a Mac "⌘⇧D". */
export function formatSequence(seq: string, mac = isMac): string {
  return normalizeSequence(seq, mac)
    .split(" ")
    .map((stroke) => {
      const parts = stroke.split(/-(?!$)/);
      const key = parts.pop() ?? "";
      const name = key.length === 1 ? key.toUpperCase() : key;
      const label = key === "ArrowUp" ? "↑" : key === "ArrowDown" ? "↓" : key === "ArrowLeft" ? "←" : key === "ArrowRight" ? "→" : name;
      if (mac) {
        const sym: Record<string, string> = { Ctrl: "⌃", Alt: "⌥", Shift: "⇧", Meta: "⌘" };
        return parts.map((p) => sym[p]).join("") + label;
      }
      return [...parts.map((p) => (p === "Meta" ? "Win" : p)), label].join("+");
    })
    .join(", ");
}

// --- the table ------------------------------------------------------------------

const commands = new Map<string, KeyCommand>();
let overrides: Record<string, string[]> = loadOverrides();
const listeners = new Set<() => void>();

function loadOverrides(): Record<string, string[]> {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE) ?? "{}");
    const out: Record<string, string[]> = {};
    for (const [id, v] of Object.entries(raw ?? {})) if (Array.isArray(v)) out[id] = v.filter((s): s is string => typeof s === "string");
    return out;
  } catch {
    return {};
  }
}

function saveOverrides(): void {
  try {
    localStorage.setItem(STORE, JSON.stringify(overrides));
  } catch {
    // Private window or full storage: the change still applies until reload.
  }
  for (const f of listeners) f();
}

export function registerCommands(list: KeyCommand[]): void {
  for (const c of list) commands.set(c.id, c);
  normalised.clear();
  for (const f of listeners) f();
}

export function allCommands(): KeyCommand[] {
  return [...commands.values()];
}

export function defaultKeys(c: KeyCommand): string[] {
  return (isMac && c.mac) || c.keys;
}

/**
 * The normalised sequences per command, worked out once: every key press asks for
 * all of them (a typed letter is checked against each command), and normalising a
 * hundred bindings per key press cost more than everything else the handler does.
 * Emptied whenever a command or a binding changes.
 */
const normalised = new Map<string, readonly string[]>();

const NO_KEYS: readonly string[] = [];
function bound(id: string): readonly string[] {
  const c = commands.get(id);
  if (!c) return NO_KEYS;
  let keys = normalised.get(id);
  if (!keys) normalised.set(id, (keys = (overrides[id] ?? defaultKeys(c)).map((s) => normalizeSequence(s))));
  return keys;
}

/** The sequences bound to a command right now (normalised). */
export function keysFor(id: string): string[] {
  return [...bound(id)]; // a copy: callers may change what they're given
}

export function isCustomised(id: string): boolean {
  return id in overrides;
}

export function setKeys(id: string, keys: string[]): void {
  overrides[id] = keys.map((k) => normalizeSequence(k));
  normalised.clear();
  saveOverrides();
}

export function resetKeys(id?: string): void {
  if (id) delete overrides[id];
  else overrides = {};
  normalised.clear();
  saveOverrides();
}

export function onKeysChanged(f: () => void): () => void {
  listeners.add(f);
  return () => listeners.delete(f);
}

/** Commands sharing a sequence in the same scope (or app vs editor, where the editor wins inside it). */
export function conflicts(seq: string, exceptId?: string): KeyCommand[] {
  const n = normalizeSequence(seq);
  return allCommands().filter((c) => c.id !== exceptId && bound(c.id).some((k) => k === n || k.startsWith(n + " ") || n.startsWith(k + " ")));
}

/** Short label for a command's first binding, for tooltips: "" if unbound. */
export function shortcutLabel(id: string): string {
  const k = bound(id)[0];
  return k ? formatSequence(k) : "";
}

// --- dispatch -------------------------------------------------------------------

export interface KeyContext {
  /** The editor view a key event belongs to, if any (resolved by the editor module). */
  editorFor(target: EventTarget | null): { view: unknown; inPanel: boolean } | null;
  /** Shown while a chord waits for its second key ("Ctrl+K was pressed…"). */
  chordHint?(text: string | null): void;
}

let suspended = false;
/** Stop dispatching (while Settings records a new shortcut). */
export function suspendKeys(on: boolean): void {
  suspended = on;
  for (const f of suspendListeners) f(on);
}
const suspendListeners = new Set<(on: boolean) => void>();
/** Told when Settings starts or stops recording a shortcut (system-wide keys step aside meanwhile). */
export function onSuspend(f: (on: boolean) => void): void {
  suspendListeners.add(f);
}
export function keysSuspended(): boolean {
  return suspended;
}

export function installKeys(ctx: KeyContext): void {
  let pending: string | null = null;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  const clearPending = () => {
    pending = null;
    if (pendingTimer) clearTimeout(pendingTimer);
    pendingTimer = null;
    ctx.chordHint?.(null);
  };

  window.addEventListener(
    "keydown",
    (e) => {
      if (suspended || e.isComposing || e.defaultPrevented) return;
      const stroke = strokeOf(e);
      if (!stroke) return;
      const seq = pending ? `${pending} ${stroke}` : stroke;
      const wasPending = pending !== null;
      clearPending();

      const editor = ctx.editorFor(e.target);
      const inTerminal = e.target instanceof Element && e.target.closest(".xterm") !== null;
      const usable = allCommands().filter((c) =>
        inTerminal ? c.inTerminal === true : c.scope === "app" ? true : editor !== null && (!editor.inPanel || c.inPanel),
      );
      // Editor commands first: inside an editor they win over app commands on the same key
      // (except the few app commands marked beforeEditor).
      const rank = (c: KeyCommand) => (c.beforeEditor ? 0 : c.scope === "editor" ? 1 : 2);
      usable.sort((a, b) => rank(a) - rank(b));

      for (const c of usable) {
        if (!bound(c.id).includes(seq)) continue;
        const handled = c.run(c.scope === "editor" ? editor?.view : undefined);
        if (handled === false) continue;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (usable.some((c) => bound(c.id).some((k) => k.startsWith(seq + " ")))) {
        // First key of a chord: wait for the second.
        e.preventDefault();
        e.stopPropagation();
        pending = seq;
        ctx.chordHint?.(`${formatSequence(seq)} was pressed. Waiting for the next key…`);
        pendingTimer = setTimeout(clearPending, 2500);
        return;
      }
      if (wasPending) {
        // Second key of an unknown chord: swallow it rather than typing it.
        e.preventDefault();
        e.stopPropagation();
      }
    },
    { capture: true },
  );
}
