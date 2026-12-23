// Tiny DOM helpers. Text is always set with textContent (never innerHTML),
// except for the fixed icon strings below.

type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, unknown> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
    else if (k === "class") el.className = String(v);
    else if (k === "html") el.innerHTML = String(v); // trusted icon markup only
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

export function relativeTime(ms: number, now = Date.now()): string {
  const s = Math.round((now - ms) / 1000);
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const hr = Math.round(m / 60);
  if (hr < 24) return `${hr} h ago`;
  const d = new Date(ms);
  if (now !== yearOf.now) yearOf = { now, year: new Date(now).getFullYear() };
  return (d.getFullYear() === yearOf.year ? (dayMonth ??= new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" })) : (dayMonthYear ??= new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" }))).format(d);
}
// One formatter each, made on first use: toLocaleDateString builds one per call,
// which cost about 60 ms for a list of 2,000 notes older than a day.
let dayMonth: Intl.DateTimeFormat | null = null;
let dayMonthYear: Intl.DateTimeFormat | null = null;
let yearOf = { now: 0, year: 0 };

export const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
export const modKey = isMac ? "⌘" : "Ctrl";

/** 16px stroke icons. */
const svg = (d: string) =>
  `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;

export const icons = {
  plus: svg('<path d="M8 3v10M3 8h10"/>'),
  edit: svg('<path d="M10.8 2.7l2.5 2.5-7.8 7.8-3.2.7.7-3.2zM9.2 4.3l2.5 2.5"/>'),
  close: svg('<path d="M4 4l8 8M12 4l-8 8"/>'),
  split: svg('<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M8 3v10"/>'),
  trash: svg('<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/>'),
  sync: svg('<path d="M13 8a5 5 0 0 1-8.5 3.5M3 8a5 5 0 0 1 8.5-3.5"/><path d="M11.5 1.8v2.7H8.8M4.5 14.2v-2.7h2.7"/>'),
  sidebar: svg('<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M6 3v10"/>'),
  search: svg('<circle cx="7" cy="7" r="4.25"/><path d="M10.2 10.2L13.5 13.5"/>'),
  history: svg('<path d="M2.8 8a5.2 5.2 0 1 0 1.5-3.7"/><path d="M2.5 2.5v2.8h2.8M8 5v3.2l2.2 1.4"/>'),
  today: svg('<rect x="2.5" y="3.5" width="11" height="10" rx="1.5"/><path d="M2.5 6.5h11M5.5 2v3M10.5 2v3"/><circle cx="8" cy="10" r="1.1" fill="currentColor" stroke="none"/>'),
  code: svg('<path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5"/>'),
  folder: svg('<path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.4 1.5h4.8A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z"/>'),
  folderPlus: svg('<path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.4 1.5h4.8A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z"/><path d="M8 7v4M6 9h4"/>'),
  folderLink: svg('<path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.4 1.5h4.8A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z"/><path d="M7 10.5l3-3M8 7.5h2v2"/>'),
  terminal: svg('<rect x="1.8" y="2.8" width="12.4" height="10.4" rx="1.5"/><path d="M4.5 6.2L6.8 8l-2.3 1.8M8.5 10.2h3"/>'),
  popout: svg('<path d="M9.5 2.5h4v4M13.5 2.5L8 8M12 9.5v3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3"/>'),
  chevronDown: svg('<path d="M4 6l4 4 4-4"/>'),
  music: svg('<path d="M6 12V3.5l7-1.5v8.5"/><circle cx="4.3" cy="12" r="1.8"/><circle cx="11.3" cy="10.5" r="1.8"/>'),
  podcast: svg('<rect x="6" y="1.8" width="4" height="7.4" rx="2"/><path d="M3.8 7.5a4.2 4.2 0 0 0 8.4 0M8 11.7v2.5M5.8 14.2h4.4"/>'),
  book: svg('<path d="M8 4.4C6.5 3.3 4.4 2.9 2.2 3.1v9c2.2-.2 4.3.2 5.8 1.3 1.5-1.1 3.6-1.5 5.8-1.3v-9C11.6 2.9 9.5 3.3 8 4.4zM8 4.4v9"/>'),
  bolt: svg('<path d="M9 1.8L3.6 9h4l-1 5.2L12.4 7h-4z"/>'),
  minimap: svg('<rect x="2.5" y="2.5" width="11" height="11" rx="1.5"/><path d="M10 2.5v11M4.5 5.5h3.5M4.5 8h2.5M4.5 10.5h3"/>'),
  image: svg('<rect x="2" y="3" width="12" height="10" rx="1.5"/><circle cx="5.5" cy="6.5" r="1.2"/><path d="M2.5 12l3.5-3.5 2.5 2.5 2-2 3 3"/>'),
  pdf: svg('<path d="M4 1.8h5.2L12.5 5v9.2h-8.5z"/><path d="M9.2 1.8V5h3.3M6 8.2h4.5M6 10.6h4.5"/>'),
  calculator: svg('<rect x="3" y="1.5" width="10" height="13" rx="1.5"/><rect x="5" y="3.5" width="6" height="2.5" rx="0.5"/><path d="M5.5 8.5h.01M8 8.5h.01M10.5 8.5h.01M5.5 11h.01M8 11h.01M10.5 11h.01" stroke-width="1.8" stroke-linecap="round"/>'),
  copy: svg('<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 3.5v-.5a1.5 1.5 0 0 0-1.5-1.5H4a1.5 1.5 0 0 0-1.5 1.5V9A1.5 1.5 0 0 0 4 10.5h.5"/>'),
  mic: svg('<rect x="6" y="1.5" width="4" height="8" rx="2"/><path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.5M5.5 14.5h5"/>'),
  eye: svg('<path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/>'),
  eyeOff: svg('<path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/><path d="M2.5 2.5l11 11"/>'),
  minus: svg('<path d="M3 8h10"/>'),
  target: svg('<circle cx="8" cy="8" r="5"/><circle cx="8" cy="8" r="1.6" fill="currentColor" stroke="none"/>'),
  collapse: svg('<path d="M4 6.5l4-3 4 3M4 12.5l4-3 4 3"/>'),
  pin: svg('<path d="M6 2.5h4l-.6 4 2.1 2.2H4.5l2.1-2.2z"/><path d="M8 8.7v4.8"/>'),
  palette: svg('<path d="M8 1.8a6.2 6.2 0 1 0 0 12.4c1 0 1.4-.6 1.4-1.3 0-.9-.8-1.2-.8-2 0-.8.6-1.3 1.4-1.3h1.4a2.8 2.8 0 0 0 2.8-2.8C14.2 4.2 11.4 1.8 8 1.8z"/><circle cx="4.9" cy="7.4" r=".9" fill="currentColor" stroke="none"/><circle cx="6.6" cy="4.7" r=".9" fill="currentColor" stroke="none"/><circle cx="9.8" cy="4.6" r=".9" fill="currentColor" stroke="none"/>'),
  gear: svg('<circle cx="8" cy="8" r="2.2"/><path d="M8 1.8v1.6M8 12.6v1.6M14.2 8h-1.6M3.4 8H1.8M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1M12.4 12.4l-1.1-1.1M4.7 4.7L3.6 3.6"/>'),
};

/** Mini diagrams for the layout picker. */
export const layoutIcons: Record<string, string> = {
  "1": '<rect x="1.5" y="2.5" width="15" height="11" rx="1.5"/>',
  "2v": '<rect x="1.5" y="2.5" width="15" height="11" rx="1.5"/><path d="M9 2.5v11"/>',
  "2h": '<rect x="1.5" y="2.5" width="15" height="11" rx="1.5"/><path d="M1.5 8h15"/>',
  "3": '<rect x="1.5" y="2.5" width="15" height="11" rx="1.5"/><path d="M9 2.5v11M9 8h7.5"/>',
  "2x2": '<rect x="1.5" y="2.5" width="15" height="11" rx="1.5"/><path d="M9 2.5v11M1.5 8h15"/>',
};

export function layoutIcon(preset: string): string {
  return `<svg width="18" height="16" viewBox="0 0 18 16" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true">${layoutIcons[preset]}</svg>`;
}

// --- toasts ----------------------------------------------------------------

export interface ToastAction {
  label: string;
  run: () => void;
}

let toastRoot: HTMLElement | null = null;

/** Show a toast; returns a function that takes it away. */
export function toast(message: string, kind: "info" | "warn" | "error" = "info", actions: ToastAction[] = [], ms = 7000): () => void {
  if (!toastRoot) {
    toastRoot = h("div", { class: "toasts", role: "status", "aria-live": "polite" });
    document.body.append(toastRoot);
  }
  const close = () => el.remove();
  const el = h(
    "div",
    { class: `toast toast-${kind}` },
    h("span", { class: "toast-msg" }, message),
    ...actions.map((a) =>
      h("button", { class: "toast-action", onclick: () => (a.run(), close()) }, a.label),
    ),
    h("button", { class: "icon-btn toast-close", "aria-label": "Dismiss", html: icons.close, onclick: close }),
  );
  toastRoot.append(el);
  if (ms > 0) {
    // It stays while the pointer (or the keyboard) is on it: an Undo shouldn't vanish from under the click.
    let timer = setTimeout(close, ms);
    const hold = () => clearTimeout(timer);
    const letGo = () => {
      clearTimeout(timer);
      timer = setTimeout(close, 3000);
    };
    el.addEventListener("pointerenter", hold);
    el.addEventListener("focusin", hold);
    el.addEventListener("pointerleave", letGo);
    el.addEventListener("focusout", letGo);
  }
  return close;
}

/**
 * Make parent's children exactly `els`, moving only what's out of place: after a
 * save a note goes to the top of a list, one move instead of re-inserting thousands
 * of rows, and rows kept from the last draw keep their hover and focus.
 */
export function placeChildren(parent: Element, els: Element[]): void {
  const keep = new Set<Element>(els);
  let child = parent.firstElementChild;
  const drop = () => {
    while (child && !keep.has(child)) {
      const next: Element | null = child.nextElementSibling;
      child.remove();
      child = next;
    }
  };
  for (const el of els) {
    drop();
    if (child === el) child = el.nextElementSibling;
    else parent.insertBefore(el, child);
  }
  while (child) {
    const next: Element | null = child.nextElementSibling;
    child.remove();
    child = next;
  }
}
