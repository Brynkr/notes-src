// The desktop windows (desktop/: WebView2 on Windows, WebKitGTK on Linux,
// WKWebView on macOS) answer a few requests from the page with the OS's own
// dialogs. Protocol: the page posts "pickFolder:<id>"; the window replies with
// window.__notesNative.reply(id, path) (WebKit) or a {type:"pickedFolder", id,
// path} web message (WebView2). path is null when cancelled. "pickFolders:<id>"
// lets several folders be chosen: the same reply, with a list of paths as path.
// "clipboardImage:<id>" (Linux window only): the image on the clipboard as a
// PNG data URL, or null; see clipboardImageNatively.

interface WebKitBridge {
  messageHandlers?: { notes?: { postMessage(message: string): void } };
}
interface WebView2Bridge {
  webview?: { postMessage(message: string): void; addEventListener(type: "message", fn: (e: { data: unknown }) => void): void };
}
declare global {
  interface Window {
    __notesNative?: { reply(id: string, answer: unknown): void };
    webkit?: WebKitBridge;
    chrome?: WebView2Bridge;
  }
}

type Picked = string | string[] | null;
const waiting = new Map<string, (answer: unknown) => void>();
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
        if (d?.type === "pickedFolder" && typeof d.id === "string") reply(d.id, d.path);
      });
    }
    wv.postMessage(message);
    return true;
  }
  return false;
}

function reply(id: string, answer: unknown): void {
  const done = waiting.get(id);
  waiting.delete(id);
  done?.(answer);
}
window.__notesNative = { reply };

/** True inside one of Notes' own desktop windows, which can show the OS folder chooser. */
export function hasNativeFolderPicker(): boolean {
  return !!(window.webkit?.messageHandlers?.notes || window.chrome?.webview);
}

/** Ask the window; `null` if there's no window, or (with `timeout`) no answer in time (a window too old to know the request). */
function ask(kind: "pickFolder" | "pickFolders" | "clipboardImage", timeout?: number): Promise<unknown> {
  const id = `p${++seq}${Date.now().toString(36)}`;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    if (!send(`${kind}:${id}`)) reply(id, null);
    else if (timeout) setTimeout(() => reply(id, null), timeout);
  });
}

/** Tell the app window to use this icon (taskbar, title bar, dock); it fetches /icons/<name>.ico or -256.png. No answer. */
export function setWindowIcon(name: string): void {
  if (hasNativeFolderPicker()) send(`setIcon:${name}`);
}

/** The OS folder chooser: the chosen folder's full path, or null if cancelled. */
export async function pickFolderNatively(): Promise<string | null> {
  const p = (await ask("pickFolder")) as Picked;
  return typeof p === "string" ? p : null;
}

/** The OS folder chooser, several at once: the chosen folders' full paths, or null if cancelled. */
export async function pickFoldersNatively(): Promise<string[] | null> {
  const p = (await ask("pickFolders")) as Picked;
  const list = typeof p === "string" ? [p] : Array.isArray(p) ? p.filter((x): x is string => typeof x === "string" && x !== "") : [];
  return list.length ? list : null;
}

/** True in the WebKit windows (Linux, macOS), where an image on the clipboard may not reach the page's paste event. */
export function hasNativeClipboard(): boolean {
  return !!window.webkit?.messageHandlers?.notes;
}

/**
 * The image on the OS clipboard, read by the window itself, or null (none, or a window that doesn't do this).
 * Needed in the Linux window: WebKitGTK gives a paste event nothing at all for an image (no files, no types),
 * and refuses the page's own navigator.clipboard.read(). The macOS window doesn't answer (WKWebView passes
 * pasted images as files), so that one gives up after a few seconds.
 */
export async function clipboardImageNatively(): Promise<Blob | null> {
  const answer = await ask("clipboardImage", 4000);
  const m = typeof answer === "string" ? /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=]+)$/.exec(answer) : null;
  if (!m) return null;
  // Decoded here: the page's Content-Security-Policy doesn't let fetch() read a data: URL.
  const bin = atob(m[2]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: m[1] });
}
