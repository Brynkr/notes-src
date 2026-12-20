// RemoteVnV test runs (IDE mode, Work mode): the menu on a test, the dialog that
// asks for the product and flags, and what was used before. Its own chunk, loaded
// the first time a test is right-clicked or a run command is used, so IDE mode's
// start-up doesn't carry it. The run itself is a tab in the terminal panel.
//
//   rv <product> <test> <flags>
//
// is what the owner types by hand; here the script named in Settings → IDE mode
// (or found in the repository) is run with the same three things.

import type { TerminalSessionDto, TestRunInfoDto } from "../../shared/types.ts";
import { listSetting, runArgs, runProblem, shellWord, testsIn, type TestRun } from "../../shared/testrun.ts";
import { api } from "../api.ts";
import { h, icons, toast } from "./dom.ts";
import { showMenu, type MenuItem } from "./notemenu.ts";

const STORE = "notes-app:testrun:v1";
const KEEP = 8;

interface Saved {
  /** Products used, latest first, each with the flags it last ran with. */
  products: { name: string; flags: string }[];
  /** Flag lines used, latest first. */
  flags: string[];
  /** The last run, for "run again". */
  last: (TestRun & { path: string }) | null;
}

function load(): Saved {
  let raw: Partial<Saved> = {};
  try {
    raw = JSON.parse(localStorage.getItem(STORE) ?? "{}") as Partial<Saved>;
  } catch {
    /* nothing remembered */
  }
  const str = (v: unknown): v is string => typeof v === "string";
  const products = Array.isArray(raw.products) ? raw.products.filter((p) => p && str(p.name) && p.name && str(p.flags)).slice(0, KEEP) : [];
  const flags = Array.isArray(raw.flags) ? raw.flags.filter(str).slice(0, KEEP) : [];
  const l = raw.last;
  const last = l && str(l.path) && str(l.product) && str(l.test) && str(l.flags) ? { path: l.path, product: l.product, test: l.test, flags: l.flags } : null;
  return { products, flags, last };
}

function remember(path: string, run: TestRun): void {
  const s = load();
  const product = run.product.trim();
  const flags = run.flags.trim();
  const next: Saved = {
    products: [{ name: product, flags }, ...s.products.filter((p) => p.name !== product)].slice(0, KEEP),
    flags: flags ? [flags, ...s.flags.filter((f) => f !== flags)].slice(0, KEEP) : s.flags,
    last: { path, product, test: run.test.trim(), flags },
  };
  try {
    localStorage.setItem(STORE, JSON.stringify(next));
  } catch {
    /* private window: not remembered */
  }
}

export interface TestRunDeps {
  /** Settings → IDE mode: where the script is ("" to look for it) and what a test's name starts with. */
  prefs(): { script: string; prefixes: string };
  /** Start a run in a tab of the terminal panel (`create` starts it on the server at the panel's size). */
  start(create: (shell: string | undefined, cols: number, rows: number) => Promise<TerminalSessionDto>): Promise<void>;
  /** A file's text: its open editor's, else the server's. */
  text(path: string): Promise<string>;
  /** The dialog closed: the focus goes back to the editor. */
  focusBack(): void;
}

/** What was right-clicked: a test in a file, or the file itself (the dialog then lists its tests). */
export interface TestTarget {
  path: string;
  test: string | null;
}

/** "rv REMAL test_X -l -i0", as it would be typed. */
function typed(run: TestRun): string {
  return `rv ${runArgs(run)}`;
}

/** Start a run now. False when it couldn't start (a message has been shown). */
export async function runTest(path: string, run: TestRun, deps: TestRunDeps): Promise<boolean> {
  const problem = runProblem(run);
  if (problem) {
    toast(problem, "warn");
    return false;
  }
  try {
    await deps.start((shell, cols, rows) => api.testRun({ path, script: deps.prefs().script, product: run.product.trim(), test: run.test.trim(), flags: run.flags.trim(), shell, cols, rows }));
    remember(path, run);
    return true;
  } catch (err) {
    toast(`Couldn't start the run: ${(err as Error).message}`, "error");
    return false;
  }
}

/** The last run again; false when there hasn't been one on this device. */
export function runAgain(deps: TestRunDeps): boolean {
  const last = load().last;
  if (!last) {
    toast("No test has been run from here yet. Right-click a test, or press Alt+T with the cursor in one.", "info", [], 5000);
    return false;
  }
  void runTest(last.path, last, deps);
  return true;
}

/**
 * Run the test with the product and flags used last (Alt+T), or ask when there's
 * nothing to go by yet. `ask`: always ask (Alt+Shift+T).
 */
export function runOrAsk(target: TestTarget, deps: TestRunDeps, ask: boolean): void {
  const recent = load().products[0];
  if (ask || !recent || !target.test) return void runDialog(target, deps);
  void runTest(target.path, { product: recent.name, test: target.test, flags: recent.flags }, deps);
}

/** The menu's lines for a test: a run per product used lately, the dialog, and the name to copy. */
export function testMenuItems(target: TestTarget, deps: TestRunDeps): MenuItem[] {
  const items: MenuItem[] = [];
  const test = target.test;
  if (test) {
    for (const p of load().products.slice(0, 3)) {
      const run = { product: p.name, test, flags: p.flags };
      items.push({ label: typed(run), run: () => void runTest(target.path, run, deps) });
    }
  }
  items.push({ label: test ? (items.length ? "rv with another product or flags…" : `rv … ${test} (choose the product and flags)…`) : "Run a test with RemoteVnV…", run: () => void runDialog(target, deps) });
  if (test) {
    items.push({
      label: "Copy the test's name",
      sep: true,
      run: () => void navigator.clipboard?.writeText(test).then(() => toast("Copied.", "info", [], 1500), () => toast(test, "info", [], 6000)),
    });
  }
  return items;
}

export function testMenu(x: number, y: number, target: TestTarget, deps: TestRunDeps): void {
  showMenu(x, y, testMenuItems(target, deps), "Run test");
}

let dialogOpen: (() => void) | null = null;

/** Ask for the product, test and flags, show what will be run and from where, and run it. */
export async function runDialog(target: TestTarget, deps: TestRunDeps): Promise<void> {
  dialogOpen?.();
  const saved = load();
  const recent = saved.products[0];
  const list = (id: string, values: string[]) => h("datalist", { id }, ...values.map((v) => h("option", { value: v })));
  const field = (attrs: Record<string, unknown>) => h("input", { class: "text-input", spellcheck: "false", autocomplete: "off", ...attrs }) as HTMLInputElement;
  const row = (label: string, control: Node, hint?: string) => h("label", { class: "field" }, h("span", { class: "field-label" }, label), control, hint ? h("span", { class: "field-hint" }, hint) : null);

  const product = field({ value: recent?.name ?? "", placeholder: "REMAL", list: "testrun-products", name: "product", required: true });
  const test = field({ value: target.test ?? "", placeholder: "test_…", list: "testrun-tests", name: "test", required: true });
  const flags = field({ value: recent?.flags ?? "", placeholder: "-l -i0", list: "testrun-flags", name: "flags" });
  const tests = list("testrun-tests", []);
  const preview = h("code", { class: "testrun-command" });
  const where = h("p", { class: "field-hint testrun-where", role: "status" }, "Looking for RemoteVnV.sh…");
  const status = h("span", { class: "dialog-status", role: "status" });
  const runBtn = h("button", { type: "submit", class: "btn btn-primary testrun-run" }, "Run") as HTMLButtonElement;

  const current = (): TestRun => ({ product: product.value, test: test.value, flags: flags.value });
  let info: TestRunInfoDto | null = null;
  const redraw = () => {
    const run = current();
    // What isn't filled in yet shows as the name of what goes there.
    const args = [run.product.trim() ? shellWord(run.product.trim()) : "<product>", run.test.trim() ? shellWord(run.test.trim()) : "<test>", run.flags.trim()].filter(Boolean).join(" ");
    preview.textContent = info?.script ? `bash ${info.script} ${args}` : `rv ${args}`;
    runBtn.disabled = info !== null && !info.script;
  };
  // The flags follow the product: each remembers what it last ran with.
  product.addEventListener("input", () => {
    const known = saved.products.find((p) => p.name === product.value.trim());
    if (known) flags.value = known.flags;
    redraw();
  });
  test.addEventListener("input", redraw);
  flags.addEventListener("input", redraw);

  const close = () => {
    backdrop.remove();
    if (dialogOpen === close) dialogOpen = null;
    deps.focusBack(); // run or not: the terminal shows the run, the typing stays where it was
  };
  const panel = h(
    "form",
    {
      class: "dialog testrun-dialog",
      role: "dialog",
      "aria-label": "Run a test with RemoteVnV",
      onsubmit: async (e: Event) => {
        e.preventDefault();
        const run = current();
        const problem = runProblem(run);
        if (problem) {
          status.textContent = problem;
          status.className = "dialog-status bad";
          return;
        }
        runBtn.disabled = true;
        if (await runTest(target.path, run, deps)) close();
        else runBtn.disabled = false;
      },
    },
    h("header", { class: "dialog-head" }, h("h2", {}, "Run a test with RemoteVnV"), h("button", { type: "button", class: "icon-btn", "aria-label": "Close", html: icons.close, onclick: close })),
    h(
      "div",
      { class: "dialog-body" },
      h("div", { class: "grid-2" }, row("Product", product), row("Flags", flags)),
      row("Test", test),
      list("testrun-products", saved.products.map((p) => p.name)),
      list("testrun-flags", saved.flags),
      tests,
      h("div", { class: "field" }, h("span", { class: "field-label" }, "This runs"), preview, where),
    ),
    h("footer", { class: "dialog-foot" }, status, h("span", { class: "spacer" }), h("button", { type: "button", class: "btn", onclick: close }, "Cancel"), runBtn),
  );
  const backdrop = h("div", { class: "dialog-backdrop", onmousedown: (e: MouseEvent) => e.target === backdrop && close() }, panel);
  backdrop.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      close();
    }
  });
  document.body.append(backdrop);
  dialogOpen = close;
  redraw();
  // Straight to what's missing: the product the first time, else the test, else ready to press Enter.
  const first = !product.value ? product : !test.value ? test : flags;
  first.focus();
  first.select();

  const { script, prefixes } = deps.prefs();
  void api.testRunInfo(target.path, script).then(
    (i) => {
      info = i;
      where.replaceChildren(
        ...(i.script
          ? [`From ${i.cwd}, in a tab of the terminal. Ctrl+C there stops it.`]
          : [h("span", { class: "bad" }, `RemoteVnV.sh wasn't found in ${i.cwd}. `), "Say where it is in Settings, under IDE mode."]),
      );
      redraw();
    },
    (err: Error) => {
      where.replaceChildren(h("span", { class: "bad" }, err.message));
    },
  );
  // A file picked in the tree: offer its tests.
  void deps.text(target.path).then(
    (text) => {
      const names = [...new Set(testsIn(text, listSetting(prefixes)).map((t) => t.name))];
      tests.replaceChildren(...names.map((v) => h("option", { value: v })));
      if (!target.test && !names.length) status.textContent = "No tests were found in this file.";
    },
    () => undefined,
  );
}
