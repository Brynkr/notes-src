// The note list's right-click menu, and a small menu helper the Confluence chip
// uses too. Loaded on the first right-click (not at start-up).

import { h, toast } from "./dom.ts";
import { copyOf } from "../../shared/notecopy.ts";

export interface MenuItem {
  label: string;
  run: () => void;
  /** A line above this item. */
  sep?: boolean;
  danger?: boolean;
}

let open: { el: HTMLElement; close: () => void } | null = null;

/** Show a menu at (x, y) (kept on screen). Escape, a click elsewhere or a choice closes it. */
export function showMenu(x: number, y: number, items: MenuItem[], label = "Menu"): void {
  open?.close();
  // Where the typing was: it goes back there when the menu closes (a choice may then move it on).
  const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const el = h("div", { class: "context-menu", role: "menu", "aria-label": label });
  for (const it of items) {
    if (it.sep) el.append(h("div", { class: "context-sep", role: "separator" }));
    el.append(
      h(
        "button",
        {
          type: "button",
          role: "menuitem",
          class: it.danger ? "danger" : "",
          onclick: () => {
            close();
            it.run();
          },
        },
        it.label,
      ),
    );
  }
  const outside = (e: Event) => {
    if (!el.contains(e.target as Node)) close();
  };
  const close = () => {
    const had = el.contains(document.activeElement);
    el.remove();
    document.removeEventListener("mousedown", outside, true);
    window.removeEventListener("blur", close);
    if (open?.el === el) open = null;
    if (had && before?.isConnected) before.focus({ preventScroll: true });
  };
  el.addEventListener("keydown", (e) => {
    const btns = [...el.querySelectorAll<HTMLButtonElement>("button")];
    const at = btns.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") close();
    else if (e.key === "ArrowDown") btns[(at + 1) % btns.length]?.focus();
    else if (e.key === "ArrowUp") btns[(at - 1 + btns.length) % btns.length]?.focus();
    else if (e.key === "Home") btns[0]?.focus();
    else if (e.key === "End") btns[btns.length - 1]?.focus();
    else if (e.key === "Tab") close(); // a menu isn't a stop on the way round the page
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  document.body.append(el);
  const r = el.getBoundingClientRect();
  el.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
  el.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
  el.querySelector<HTMLElement>("button")?.focus();
  document.addEventListener("mousedown", outside, true);
  window.addEventListener("blur", close);
  open = { el, close };
}

export interface NoteMenuDeps {
  open: (path: string, toSide: boolean) => void;
  /** The note's text (the open buffer's if it's open, else from the server). */
  text: (path: string) => Promise<string>;
  title: (path: string) => string;
  pinned: (path: string) => boolean;
  togglePin: (path: string) => void;
  /** Make a note with this title and text, and open it. */
  create: (title: string, text: string) => void;
  /** Move it to the Trash (with an Undo). */
  remove: (path: string) => void;
  /** Confluence is reachable from this server (the routes exist). */
  confluence: boolean;
  linkConfluence: (path: string) => void;
  confluenceMenu: (path: string, url: string) => MenuItem[];
  /** Project logs (the dictation add-on): null when it's off. */
  projectLog: null | {
    items: (path: string, text: string) => MenuItem[];
  };
}

const LINK_RE = /^﻿?---[ \t]*\r?\n(?:[^\n]*\n)*?confluence:[ \t]*["']?([^"'\r\n]+?)["']?[ \t]*\r?\n/;

export async function noteMenu(path: string, x: number, y: number, deps: NoteMenuDeps): Promise<void> {
  let text = "";
  try {
    text = await deps.text(path);
  } catch {
    /* a note that's gone: the menu still opens */
  }
  const pinned = deps.pinned(path);
  const items: MenuItem[] = [
    { label: "Open to the side", run: () => deps.open(path, true) },
    { label: pinned ? "Unpin" : "Pin to the top", run: () => deps.togglePin(path) },
    { label: "Copy link", run: () => copyLink(deps.title(path)) },
  ];
  if (text) {
    const copy = copyOf(text, path);
    items.push({ label: "Duplicate", run: () => deps.create(copy.title, copy.text) });
  }
  if (deps.confluence) {
    const url = LINK_RE.exec(text)?.[1]?.trim();
    if (url) items.push(...deps.confluenceMenu(path, url).map((it, i) => (i === 0 ? { ...it, sep: true } : it)));
    else items.push({ label: "Link to a Confluence page…", run: () => deps.linkConfluence(path), sep: true });
  }
  if (deps.projectLog) {
    const more = deps.projectLog.items(path, text);
    if (more.length) items.push(...more.map((it, i) => (i === 0 ? { ...it, sep: true } : it)));
  }
  items.push({ label: "Move to Trash", run: () => deps.remove(path), sep: true, danger: true });
  showMenu(x, y, items, "Note");
}

/** The [[link]] to paste into another note. */
function copyLink(title: string): void {
  const link = `[[${title}]]`;
  void (navigator.clipboard?.writeText(link) ?? Promise.reject(new Error("no clipboard"))).then(
    () => toast(`Copied ${link}`, "info", [], 2000),
    () => toast(link, "info", [], 6000), // no clipboard here (plain http): shown to copy by hand
  );
}
