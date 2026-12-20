// IDE mode's Search tab: find (and replace) across the current mode's folder
// and any outside folders. The server does the searching (/api/grep) and the
// replacing (/api/replace, through the normal save path, file by file).

import { MODE_LABEL, type Mode } from "../../shared/modes.ts";
import type { OutsideFolder } from "../../shared/types.ts";
import { baseName } from "../../shared/files.ts";
import { api } from "../api.ts";
import { h, toast } from "./dom.ts";

/** How much of a line is shown before its match: the sidebar is narrow, and the match is what was looked for. */
const LEAD = 24;

interface Match {
  line: number;
  col: number;
  len: number;
  text: string;
  at: number;
}
interface GrepResult {
  files: { path: string; matches: Match[] }[];
  total: number;
  truncated: boolean;
  searched: number;
}

export interface FindDeps {
  mode: () => Mode;
  outside: () => OutsideFolder[];
  /** Open a file with a match selected. */
  openAt: (path: string, line: number, col: number, len: number) => void;
  /** Save open editors before replacing, so nothing typed is lost or overwritten. */
  flush: () => Promise<void>;
}

export class FindPanel {
  readonly el: HTMLElement;
  private readonly query: HTMLInputElement;
  private readonly replace: HTMLInputElement;
  private readonly replaceBtn: HTMLButtonElement;
  private readonly status: HTMLElement;
  private readonly results: HTMLElement;
  private readonly opts = { case: false, word: false, regex: false };
  private readonly optButtons: HTMLButtonElement[];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private seq = 0;
  private last: { scope: string; files: GrepResult["files"] }[] = [];
  private confirming = false;
  private readonly collapsed = new Set<string>();
  private readonly deps: FindDeps;

  constructor(deps: FindDeps) {
    this.deps = deps;
    this.query = h("input", {
      class: "text-input find-query",
      type: "search",
      spellcheck: "false",
      "aria-label": "Find in files",
      oninput: () => this.schedule(),
      onkeydown: (e: KeyboardEvent) => {
        if (e.key === "Enter") {
          e.preventDefault();
          void this.run();
        } else if (e.key === "ArrowDown") {
          // Into the results: Up and Down then step through them, Enter opens one.
          const first = this.results.querySelector<HTMLElement>("button");
          if (!first) return;
          e.preventDefault();
          first.focus();
        }
      },
    }) as HTMLInputElement;
    const opt = (key: keyof FindPanel["opts"], label: string, title: string) =>
      h("button", {
        type: "button",
        class: "find-opt",
        "data-opt": key,
        title,
        "aria-label": title,
        "aria-pressed": "false",
        onclick: (e: Event) => {
          this.opts[key] = !this.opts[key];
          (e.currentTarget as HTMLElement).setAttribute("aria-pressed", String(this.opts[key]));
          void this.run();
        },
      }, label) as HTMLButtonElement;
    this.optButtons = [opt("case", "Aa", "Match case"), opt("word", "ab", "Whole word"), opt("regex", ".*", "Regular expression")];
    this.replace = h("input", { class: "text-input find-replace", spellcheck: "false", placeholder: "Replace with", "aria-label": "Replace with", oninput: () => this.resetConfirm() }) as HTMLInputElement;
    this.replaceBtn = h("button", { type: "button", class: "btn btn-small find-replace-all", disabled: true, onclick: () => void this.replaceAll() }, "Replace all") as HTMLButtonElement;
    this.status = h("p", { class: "find-status", "aria-live": "polite" });
    this.results = h("div", { class: "find-results" });
    // Up and Down step through the results (Up from the first goes back to the box); Enter is the row's own click.
    this.results.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      const rows = [...this.results.querySelectorAll<HTMLElement>("button")];
      const i = rows.indexOf(document.activeElement as HTMLElement);
      if (i < 0) return;
      e.preventDefault();
      const to = e.key === "ArrowDown" ? rows[i + 1] : i === 0 ? this.query : rows[i - 1];
      to?.focus();
      to?.scrollIntoView({ block: "nearest" });
    });
    this.el = h(
      "div",
      { class: "find-panel", hidden: true },
      h("div", { class: "find-row" }, this.query, ...this.optButtons),
      h("div", { class: "find-row" }, this.replace, this.replaceBtn),
      this.status,
      this.results,
    );
    this.updatePlaceholder();
  }

  /** Focus the box, optionally starting with some text (e.g. the editor's selection). */
  focus(text?: string): void {
    this.updatePlaceholder();
    if (text && !text.includes("\n")) {
      this.query.value = text;
      void this.run();
    }
    this.query.focus();
    this.query.select();
  }

  /** The mode changed: search there instead. */
  modeChanged(): void {
    this.updatePlaceholder();
    if (this.query.value) void this.run();
  }

  private updatePlaceholder(): void {
    this.query.placeholder = `Find in ${MODE_LABEL[this.deps.mode()]}${this.deps.outside().length ? " and outside folders" : ""}`;
  }

  private schedule(): void {
    this.resetConfirm();
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run(), 150); // the server answers in tens of ms now
  }

  private resetConfirm(): void {
    this.confirming = false;
    this.replaceBtn.textContent = "Replace all";
  }

  private params(): Record<string, string> {
    return { q: this.query.value, regex: this.opts.regex ? "1" : "0", case: this.opts.case ? "1" : "0", word: this.opts.word ? "1" : "0" };
  }

  private scopes(): string[] {
    return [this.deps.mode(), ...this.deps.outside().map((o) => `@${o.id}`)];
  }

  async run(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.resetConfirm();
    const seq = ++this.seq;
    if (!this.query.value) {
      this.last = [];
      this.status.textContent = "";
      this.results.replaceChildren();
      this.replaceBtn.disabled = true;
      return;
    }
    this.status.textContent = "Searching…";
    const scopes = this.scopes();
    const answers = await Promise.all(scopes.map((scope) => api.grep<GrepResult>(scope, this.params()).then((r) => ({ scope, r }), (err: Error) => ({ scope, err }))));
    if (seq !== this.seq) return;
    const bad = answers.find((a): a is { scope: string; err: Error } => "err" in a);
    if (bad && scopes.length === 1) {
      this.status.textContent = bad.err.message;
      this.status.classList.add("bad");
      this.results.replaceChildren();
      this.replaceBtn.disabled = true;
      return;
    }
    this.status.classList.remove("bad");
    const ok = answers.filter((a): a is { scope: string; r: GrepResult } => "r" in a);
    this.last = ok.map((a) => ({ scope: a.scope, files: a.r.files }));
    const total = ok.reduce((n, a) => n + a.r.total, 0);
    const files = ok.reduce((n, a) => n + a.r.files.length, 0);
    const truncated = ok.some((a) => a.r.truncated);
    this.status.textContent = total
      ? `${total} result${total === 1 ? "" : "s"} in ${files} file${files === 1 ? "" : "s"}${truncated ? " (stopped early: narrow the search to see the rest)" : ""}`
      : "No results.";
    if (bad) this.status.textContent += ` Couldn't search one folder: ${bad.err.message}`;
    this.replaceBtn.disabled = !total;
    this.render();
  }

  private render(): void {
    const rows: HTMLElement[] = [];
    for (const { files } of this.last) {
      for (const f of files) {
        const open = !this.collapsed.has(f.path);
        const name = baseName(f.path);
        const folder = f.path.slice(0, f.path.length - name.length).replace(/^@[0-9a-f]{8}\//, (m) => `${this.deps.outside().find((o) => `@${o.id}/` === m)?.name ?? "outside"}/`);
        rows.push(
          h(
            "button",
            {
              type: "button",
              class: "find-file",
              "aria-expanded": String(open),
              "data-path": f.path,
              title: f.path,
              onclick: () => {
                if (open) this.collapsed.add(f.path);
                else this.collapsed.delete(f.path);
                this.render();
                // The rows were drawn afresh: the focus stays on this file's line.
                this.results.querySelector<HTMLElement>(`.find-file[data-path="${CSS.escape(f.path)}"]`)?.focus();
              },
            },
            h("span", { class: `tree-chevron${open ? " open" : ""}`, "aria-hidden": "true" }, "›"),
            h("span", { class: "find-name" }, name),
            h("span", { class: "find-folder" }, folder.replace(/\/$/, "")),
            h("span", { class: "find-count" }, String(f.matches.length)),
          ),
        );
        if (!open) continue;
        for (const m of f.matches) {
          // The row is narrow: keep the match in view by showing only the end of a long lead.
          const lead = m.text.slice(0, m.at).replace(/^\s+/, "");
          const before = lead.length > LEAD ? `…${lead.slice(-LEAD)}` : lead;
          rows.push(
            h(
              "button",
              { type: "button", class: "find-match", title: `Line ${m.line}: ${m.text.trim()}`, onclick: () => this.deps.openAt(f.path, m.line, m.col, m.len) },
              h("span", { class: "find-line" }, String(m.line)),
              h("span", { class: "find-text" }, before, h("mark", {}, m.text.slice(m.at, m.at + m.len)), m.text.slice(m.at + m.len)),
            ),
          );
        }
      }
    }
    this.results.replaceChildren(...rows);
  }

  /** First click asks ("Replace 12 in 4 files?"), the second does it. */
  private async replaceAll(): Promise<void> {
    const total = this.last.reduce((n, s) => n + s.files.reduce((a, f) => a + f.matches.length, 0), 0);
    const files = this.last.reduce((n, s) => n + s.files.length, 0);
    if (!this.confirming) {
      this.confirming = true;
      this.replaceBtn.textContent = `Replace ${total} in ${files} file${files === 1 ? "" : "s"}?`;
      return;
    }
    this.resetConfirm();
    this.replaceBtn.disabled = true;
    await this.deps.flush();
    let done = 0;
    let changedFiles = 0;
    for (const s of this.last) {
      if (!s.files.length) continue;
      try {
        const r = await api.replace<{ changed: { path: string; count: number }[]; total: number }>({
          in: s.scope,
          q: this.query.value,
          replace: this.replace.value,
          regex: this.opts.regex,
          case: this.opts.case,
          word: this.opts.word,
          paths: s.files.map((f) => f.path),
        });
        done += r.total;
        changedFiles += r.changed.length;
      } catch (err) {
        toast(`Couldn't replace in ${s.scope.startsWith("@") ? "an outside folder" : MODE_LABEL[s.scope as Mode]}: ${(err as Error).message}`, "error");
      }
    }
    toast(`Replaced ${done} in ${changedFiles} file${changedFiles === 1 ? "" : "s"}.`, "info", [], 4000);
    await this.run();
  }
}
