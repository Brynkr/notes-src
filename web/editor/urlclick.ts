// Ctrl+click (Cmd+click on a Mac) on a web address in the editor opens it in
// the default browser: a [text](address) link, an <address>, or a bare
// https://… / www.… address. Anywhere else, Ctrl+click keeps its usual job
// (another cursor).

import { EditorView } from "@codemirror/view";

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

/** The web address at `col` in `line`, if there is one. */
export function urlAt(line: string, col: number): string | null {
  const within = (re: RegExp, pick: (m: RegExpExecArray) => string) => {
    re.lastIndex = 0;
    for (let m = re.exec(line); m; m = re.exec(line)) {
      if (col >= m.index && col <= m.index + m[0].length) return pick(m);
      if (m.index > col) break;
    }
    return null;
  };
  // [text](address "title") — the whole link counts, text included.
  const md = within(/!?\[[^\]\n]*\]\(\s*<?([^\s()<>]+(?:\([^\s()]*\))?[^\s()<>]*)>?(?:\s+"[^"]*")?\s*\)/g, (m) => m[1]);
  if (md) return web(md);
  const angle = within(/<((?:https?|mailto):[^\s<>]+)>/gi, (m) => m[1]);
  if (angle) return web(angle);
  const bare = within(/\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi, (m) => m[0].replace(/[.,;:!?'")\]}*_]+$/, (tail) => {
    // Keep a closing bracket that has its opening one inside the address (Wikipedia's "(film)").
    const opens = (m[0].match(/\(/g) ?? []).length;
    const closes = (m[0].slice(0, m[0].length - tail.length).match(/\)/g) ?? []).length;
    return opens > closes && tail.startsWith(")") ? ")" : "";
  }));
  return bare ? web(bare) : null;
}

function web(u: string): string | null {
  if (/^www\./i.test(u)) return `https://${u}`;
  return /^(https?:\/\/|mailto:)/i.test(u) ? u : null;
}

export const urlClicks = EditorView.domEventHandlers({
  mousedown(e, view) {
    if (!(isMac ? e.metaKey : e.ctrlKey) || e.button !== 0 || e.shiftKey || e.altKey) return false;
    // Wiki links and Jama IDs have their own Ctrl+click.
    if ((e.target as HTMLElement).closest(".cm-wikilink, .cm-jama")) return false;
    const pos = view.posAtCoords({ x: e.clientX, y: e.clientY }, false);
    const line = view.state.doc.lineAt(pos);
    const url = urlAt(line.text, pos - line.from);
    if (!url) return false;
    e.preventDefault();
    // The app window opens other sites in the default browser (desktop/*: NewWindowRequested and friends).
    window.open(url, "_blank", "noopener,noreferrer");
    return true;
  },
});
