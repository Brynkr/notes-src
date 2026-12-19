// The Problems tab (IDE mode, Comprehensive level): every problem the language
// servers have reported, by file, worst first. A click goes there.

import { h } from "../ui/dom.ts";
import { severityName } from "./lsp/convert.ts";
import type { LspManager } from "./lsp/manager.ts";
import type { Diagnostic } from "./lsp/protocol.ts";

/** Rows drawn per file and in all: a broken build can report tens of thousands. */
const MAX_PER_FILE = 200;
const MAX_ROWS = 2000;

export interface ProblemCounts {
  errors: number;
  warnings: number;
  /** Notes and hints. */
  others: number;
}

export class ProblemsPanel {
  readonly el: HTMLElement;
  private readonly list: HTMLElement;
  private readonly manager: LspManager;
  private readonly label: (path: string) => string;
  private readonly open: (path: string, d: Diagnostic) => void;
  private readonly emptyText: () => string;
  private frame = 0;

  constructor(deps: { manager: LspManager; label: (path: string) => string; open: (path: string, d: Diagnostic) => void; emptyText: () => string }) {
    this.manager = deps.manager;
    this.label = deps.label;
    this.open = deps.open;
    this.emptyText = deps.emptyText;
    this.list = h("div", { class: "problems-list", role: "list" });
    this.el = h("div", { class: "problems", "aria-label": "Problems" }, this.list);
  }

  counts(): ProblemCounts {
    const c = { errors: 0, warnings: 0, others: 0 };
    for (const list of this.manager.diagnostics.values()) {
      for (const d of list) {
        const s = d.severity ?? 1;
        if (s === 1) c.errors++;
        else if (s === 2) c.warnings++;
        else c.others++;
      }
    }
    return c;
  }

  /** Draw again, once per frame however many reports arrive. */
  refresh(): void {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.render();
    });
  }

  private render(): void {
    const files = [...this.manager.diagnostics.entries()]
      .map(([path, list]) => ({ path, list: [...list].sort((a, b) => (a.severity ?? 1) - (b.severity ?? 1) || a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character) }))
      // Files with errors first, then by name.
      .sort((a, b) => (a.list[0]?.severity ?? 1) - (b.list[0]?.severity ?? 1) || this.label(a.path).localeCompare(this.label(b.path)));
    if (!files.length) {
      this.list.replaceChildren(h("p", { class: "list-empty" }, this.emptyText()));
      return;
    }
    const rows: HTMLElement[] = [];
    let drawn = 0;
    let left = 0;
    for (const f of files) {
      if (drawn >= MAX_ROWS) {
        left += f.list.length;
        continue;
      }
      const label = this.label(f.path);
      const slash = label.lastIndexOf("/");
      rows.push(
        h(
          "div",
          { class: "problems-file", title: label },
          h("span", { class: "problems-name" }, label.slice(slash + 1)),
          slash >= 0 ? h("span", { class: "problems-dir" }, label.slice(0, slash)) : "",
          h("span", { class: "problems-count" }, String(f.list.length)),
        ),
      );
      const shown = f.list.slice(0, Math.min(MAX_PER_FILE, MAX_ROWS - drawn));
      for (const d of shown) {
        const where = [d.source, d.code !== undefined ? String(d.code) : ""].filter(Boolean).join(" ");
        rows.push(
          h(
            "button",
            { type: "button", class: "problems-row", role: "listitem", "data-severity": severityName(d.severity), title: where ? `${d.message}\n${where}` : d.message, onclick: () => this.open(f.path, d) },
            h("span", { class: `problems-dot problems-${severityName(d.severity)}`, "aria-label": severityName(d.severity) }),
            h("span", { class: "problems-msg" }, d.message.split("\n")[0]),
            h("span", { class: "problems-at" }, `${d.range.start.line + 1}:${d.range.start.character + 1}`),
          ),
        );
      }
      drawn += shown.length;
      left += f.list.length - shown.length;
    }
    if (left) rows.push(h("p", { class: "list-empty" }, `${left} more: fix some and the rest will show.`));
    this.list.replaceChildren(...rows);
  }
}
