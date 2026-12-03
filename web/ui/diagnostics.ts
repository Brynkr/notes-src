// Settings → Diagnostics: start-up timings, what code is loaded, typing latency,
// and the server's own timings. Loaded the first time it is opened; it only
// reads numbers the browser and server already keep.

import { api } from "../api.ts";
import { perfSnapshot } from "../perfmon.ts";
import { h, icons, toast } from "./dom.ts";

interface ServerDiagnostics {
  server: { version: string; build: string; node: string; platform: string; uptimeSeconds: number; rssMB: number; heapUsedMB: number };
  folder: { notes: number; files: number; indexBytes: number; syncState: string } | null;
  timings: { name: string; count: number; lastMs: number; avgMs: number; maxMs: number }[];
  /** The event log (starts, stops, crashes, page errors); missing from older servers. */
  log?: { file: string | null; recent: string[] };
}

export interface ClientFacts {
  openPanes: number;
  openBuffers: number;
  largestOpenChars: number;
  performanceMode: boolean;
}

const ms = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`);
const kb = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);

export class DiagnosticsDialog {
  readonly el: HTMLElement;
  private readonly body: HTMLElement;
  private readonly facts: () => ClientFacts;
  private readonly onClosed: () => void;
  private lastText = "";

  constructor(opts: { facts: () => ClientFacts; onClosed: () => void }) {
    this.facts = opts.facts;
    this.onClosed = opts.onClosed;
    this.body = h("div", { class: "dialog-body diag" });
    const panel = h(
      "div",
      { class: "dialog diag-dialog", role: "dialog", "aria-label": "Diagnostics" },
      h("header", { class: "dialog-head" }, h("h2", {}, "Diagnostics"), h("button", { type: "button", class: "icon-btn", "aria-label": "Close", html: icons.close, onclick: () => this.close() })),
      this.body,
      h(
        "footer",
        { class: "dialog-foot" },
        h("span", { class: "dialog-status" }, "Nothing here is sent anywhere."),
        h("span", { class: "spacer" }),
        h("button", { type: "button", class: "btn", onclick: () => void this.copy() }, "Copy as text"),
        h("button", { type: "button", class: "btn", onclick: () => void this.refresh() }, "Refresh"),
        h("button", { type: "button", class: "btn btn-primary", onclick: () => this.close() }, "Done"),
      ),
    );
    this.el = h("div", { class: "dialog-backdrop", hidden: true, onmousedown: (e: MouseEvent) => e.target === this.el && this.close() }, panel);
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  show(): void {
    this.el.hidden = false;
    void this.refresh();
  }

  close(): void {
    if (this.el.hidden) return;
    this.el.hidden = true;
    this.onClosed();
  }

  private async copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(this.lastText);
      toast("Copied.", "info", [], 2000);
    } catch {
      toast("Couldn't copy here; select the text instead.", "info", [], 3000);
    }
  }

  private async refresh(): Promise<void> {
    const rows: [string, [string, string][]][] = [];
    let eventLog: { file: string | null; recent: string[] } | undefined;
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    const ready = performance.getEntriesByName("notes:list-shown")[0];
    rows.push([
      "Start-up (this window)",
      [
        ["Page ready", nav ? ms(nav.domContentLoadedEventEnd) : "–"],
        ["Note list shown", ready ? ms(ready.startTime) : "–"],
      ],
    ]);
    const res = (performance.getEntriesByType("resource") as PerformanceResourceTiming[]).filter((r) => new URL(r.name).origin === location.origin && /\.(js|css)$/.test(new URL(r.name).pathname));
    const code = res.reduce((a, r) => a + (r.decodedBodySize || 0), 0);
    rows.push([
      "Code loaded",
      [
        ["Files", `${res.length} (${kb(code)})`],
        ["IDE mode loaded", res.some((r) => /\/ide-/.test(r.name) || /\/ide\.js/.test(r.name)) ? "yes" : "no"],
        ...res
          .sort((a, b) => b.decodedBodySize - a.decodedBodySize)
          .slice(0, 6)
          .map((r): [string, string] => [new URL(r.name).pathname.replace(/^\//, ""), kb(r.decodedBodySize)]),
      ],
    ]);
    const p = perfSnapshot();
    rows.push([
      "Typing and responsiveness",
      [
        ["Slow key presses (≥16 ms)", String(p.slowKeys)],
        ["…of those: typical / 95% / worst", p.slowKeys ? `${ms(p.keyP50)} / ${ms(p.keyP95)} / ${ms(p.keyMax)}` : "–"],
        ["Page blocked ≥50 ms", p.longTasks ? `${p.longTasks}× (longest ${ms(p.longestTask)})` : "never"],
      ],
    ]);
    const f = this.facts();
    const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
    rows.push([
      "This window",
      [
        ["Performance mode", f.performanceMode ? "on" : "off"],
        ["Panes / open notes", `${f.openPanes} / ${f.openBuffers}`],
        ["Largest open note", `${f.largestOpenChars.toLocaleString()} characters`],
        ["Page elements", document.getElementsByTagName("*").length.toLocaleString()],
        ["Memory used", mem ? kb(mem.usedJSHeapSize) : "not reported by this browser"],
      ],
    ]);
    try {
      const d = await api.diagnostics<ServerDiagnostics>();
      rows.push([
        "Server",
        [
          ["Notes", `${d.server.build}, Node ${d.server.node}, ${d.server.platform}`],
          ["Running for", ms(d.server.uptimeSeconds * 1000)],
          ["Memory", `${d.server.rssMB} MB (heap ${d.server.heapUsedMB} MB)`],
          ...(d.folder
            ? ([
                ["Notes / all files", `${d.folder.notes} / ${d.folder.files}`],
                ["Search index", kb(d.folder.indexBytes)],
                ["Sync", d.folder.syncState],
              ] as [string, string][])
            : []),
        ],
      ]);
      rows.push(["Server timings (last 50 of each: average / worst)", d.timings.slice(0, 12).map((t): [string, string] => [t.name, `${ms(t.avgMs)} / ${ms(t.maxMs)} · ${t.count}×`])]);
      eventLog = d.log;
    } catch (err) {
      rows.push(["Server", [["Not reachable", (err as Error).message]]]);
    }
    this.lastText = rows.map(([title, kv]) => `${title}\n${kv.map(([k, v]) => `  ${k}: ${v}`).join("\n")}`).join("\n\n");
    const sections = rows.map(([title, kv]) => h("section", {}, h("h3", {}, title), h("dl", { class: "diag-list" }, ...kv.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]))));
    if (eventLog) {
      // Starts, stops, crashes and page errors: what to look at after Notes went away.
      const recent = eventLog.recent.length ? eventLog.recent.join("\n") : "(empty)";
      this.lastText += `\n\nEvent log (${eventLog.file ?? "not open"})\n${recent}`;
      sections.push(
        h("section", {}, h("h3", {}, "Event log (latest lines)"), h("div", { class: "diag-path" }, eventLog.file ?? "not open"), h("pre", { class: "diag-log" }, recent)),
      );
    }
    this.body.replaceChildren(...sections);
  }
}
