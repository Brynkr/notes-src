// The desktop windows (desktop/: WebView2 on Windows, WebKitGTK on Linux,
// WKWebView on macOS) answer a few requests from the page with the OS's own
// dialogs. Protocol: the page posts "pickFolder:<id>"; the window replies with
// window.__notesNative.reply(id, path) (WebKit) or a {type:"pickedFolder", id,
// path} web message (WebView2). path is null when cancelled. "pickFolders:<id>"
// lets several folders be chosen: the same reply, with a list of paths as path.

interface WebKitBridge {
  messageHandlers?: { notes?: { postMessage(message: string): void } };
}
interface WebView2Bridge {
  webview?: { postMessage(message: string): void; addEventListener(type: "message", fn: (e: { data: unknown }) => void): void };
}
declare global {
  interface Window {
    __notesNative?: { reply(id: string, path: Picked): void };
    webkit?: WebKitBridge;
    chrome?: WebView2Bridge;
  }
}

type Picked = string | string[] | null;
const waiting = new Map<string, (path: Picked) => void>();
let seq = 0;
let listening = false;

function send(message: string): boolean {
  const wk = window.webkit?.messageHandlers?.notes;
  if (wk) {
    wk.postMessage(message);
    return true;
  }
  const wv = window.chrome?.webview;
  if (wv) {
    if (!listening) {
      listening = true;
      wv.addEventListener("message", (e) => {
        const d = e.data as { type?: string; id?: string; path?: unknown } | null;
        if (d?.type === "pickedFolder" && typeof d.id === "string") reply(d.id, d.path as Picked);
      });
    }
    wv.postMessage(message);
    return true;
  }
  return false;
}

function reply(id: string, path: Picked): void {
  const done = waiting.get(id);
  waiting.delete(id);
  done?.(path);
}
window.__notesNative = { reply };

/** True inside one of Notes' own desktop windows, which can show the OS folder chooser. */
export function hasNativeFolderPicker(): boolean {
  return !!(window.webkit?.messageHandlers?.notes || window.chrome?.webview);
}

function ask(kind: "pickFolder" | "pickFolders"): Promise<Picked> {
  const id = `p${++seq}${Date.now().toString(36)}`;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    if (!send(`${kind}:${id}`)) reply(id, null);
  });
}

/** Tell the app window to use this icon (taskbar, title bar, dock); it fetches /icons/<name>.ico or -256.png. No answer. */
export function setWindowIcon(name: string): void {
  if (hasNativeFolderPicker()) send(`setIcon:${name}`);
}

/** The OS folder chooser: the chosen folder's full path, or null if cancelled. */
export async function pickFolderNatively(): Promise<string | null> {
  const p = await ask("pickFolder");
  return typeof p === "string" ? p : null;
}

/** The OS folder chooser, several at once: the chosen folders' full paths, or null if cancelled. */
export async function pickFoldersNatively(): Promise<string[] | null> {
  const p = await ask("pickFolders");
  const list = typeof p === "string" ? [p] : Array.isArray(p) ? p.filter((x): x is string => typeof x === "string" && x !== "") : [];
  return list.length ? list : null;
}
