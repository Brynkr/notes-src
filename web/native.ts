// The desktop windows (desktop/: WebView2 on Windows, WebKitGTK on Linux,
// WKWebView on macOS) answer a few requests from the page with the OS's own
// dialogs. Protocol: the page posts "pickFolder:<id>"; the window replies with
// window.__notesNative.reply(id, path) (WebKit) or a {type:"pickedFolder", id,
// path} web message (WebView2). path is null when cancelled.

interface WebKitBridge {
  messageHandlers?: { notes?: { postMessage(message: string): void } };
}
interface WebView2Bridge {
  webview?: { postMessage(message: string): void; addEventListener(type: "message", fn: (e: { data: unknown }) => void): void };
}
declare global {
  interface Window {
    __notesNative?: { reply(id: string, path: string | null): void };
    webkit?: WebKitBridge;
    chrome?: WebView2Bridge;
  }
}

const waiting = new Map<string, (path: string | null) => void>();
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
        const d = e.data as { type?: string; id?: string; path?: string | null } | null;
        if (d?.type === "pickedFolder" && typeof d.id === "string") reply(d.id, typeof d.path === "string" ? d.path : null);
      });
    }
    wv.postMessage(message);
    return true;
  }
  return false;
}

function reply(id: string, path: string | null): void {
  const done = waiting.get(id);
  waiting.delete(id);
  done?.(path);
}
window.__notesNative = { reply };

/** True inside one of Notes' own desktop windows, which can show the OS folder chooser. */
export function hasNativeFolderPicker(): boolean {
  return !!(window.webkit?.messageHandlers?.notes || window.chrome?.webview);
}

/** The OS folder chooser: the chosen folder's full path, or null if cancelled. */
export function pickFolderNatively(): Promise<string | null> {
  const id = `p${++seq}${Date.now().toString(36)}`;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    if (!send(`pickFolder:${id}`)) reply(id, null);
  });
}
