// Errors in this page go to the server's event log (POST /api/log, see
// server/log.ts), so a window that broke leaves a trace to look at afterwards.
// A handful per page load at most; the server limits them too.

const MAX_PER_PAGE = 10;
let sent = 0;
const seen = new Set<string>();

function report(kind: string, message: string, stack: string, where: string): void {
  const key = `${kind}|${message}|${where}`;
  if (sent >= MAX_PER_PAGE || seen.has(key)) return;
  seen.add(key);
  sent++;
  try {
    void fetch("/api/log", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Notes-App": "1" },
      body: JSON.stringify({ kind, message, stack, where }),
      keepalive: true,
    }).catch(() => undefined);
  } catch {
    /* nothing to do: the server is gone too */
  }
}

export function installErrorLog(): void {
  window.addEventListener("error", (e) => {
    // A resource that failed to load (an image, say) has no message; skip those.
    if (!e.message) return;
    const err = e.error as Error | undefined;
    report("error", e.message, err?.stack ?? "", `${e.filename ?? ""}:${e.lineno ?? 0}:${e.colno ?? 0}`);
  });
  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason as Error | string | undefined;
    // Network failures are reported in the UI already (offline, server restarting).
    const message = r instanceof Error ? r.message : String(r);
    if (/Can't reach the notes server|Failed to fetch|NetworkError|Load failed/.test(message)) return;
    report("unhandled rejection", message, r instanceof Error ? (r.stack ?? "") : "", location.pathname);
  });
}
