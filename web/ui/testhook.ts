// RemoteVnV test runs (IDE mode, Work mode): the part that has to be there before
// a click. Right-clicking the `def` line of a test in a Python testware file opens
// the app's menu instead of the browser's, and that has to be decided at once, so
// this small piece comes with IDE mode's chunk; the menu, the dialog and the run
// itself load on first use (web/ui/testrun.ts).

import { EditorView } from "@codemirror/view";
import { pathOfView } from "../editor/cm.ts";
import { inTestware, listSetting, testAround, testOnLine, type Lines } from "../../shared/testrun.ts";
import { toast } from "./dom.ts";
import type { MenuItem } from "./notemenu.ts";
import type { TestRunDeps } from "./testrun.ts";

export interface TestFinderDeps {
  /** Runs are on offer now: IDE mode, Work mode, and a terminal to run them in. */
  on(): boolean;
  /** Settings: the folder names that mark a testware repository, and what a test's name starts with. */
  repos(): string;
  prefixes(): string;
  /** Where a file is on this computer when it's in an outside folder (that folder's own name counts); its app path otherwise. */
  realPath(path: string): string;
}

const linesOfView = (view: EditorView): Lines => ({ count: view.state.doc.lines, line: (n) => view.state.doc.line(n).text });

export class TestFinder {
  private readonly deps: TestFinderDeps;

  constructor(deps: TestFinderDeps) {
    this.deps = deps;
  }

  /** A Python file in a testware repository, while runs are on offer. */
  isTestware(path: string): boolean {
    return this.deps.on() && inTestware(this.deps.realPath(path), listSetting(this.deps.repos()));
  }

  /** `name` is a test's name (the Outline tab's rows). */
  isTestName(name: string): boolean {
    return listSetting(this.deps.prefixes()).some((p) => name.startsWith(p) && name.length > p.length);
  }

  /** The test whose `def` is on the line at `pos`. */
  defAt(view: EditorView, pos: number): string | null {
    return testOnLine(linesOfView(view), view.state.doc.lineAt(pos).number, listSetting(this.deps.prefixes()))?.name ?? null;
  }

  /** The test the cursor is in (its def line, a decorator, or anywhere in its body). */
  atCursor(view: EditorView): string | null {
    return testAround(linesOfView(view), view.state.doc.lineAt(view.state.selection.main.head).number, listSetting(this.deps.prefixes()))?.name ?? null;
  }
}

/**
 * Right-click on a test's `def` line in an editor inside `el`: `show` gets the place
 * and the test, and the browser's menu stays away. Anywhere else, and on selected
 * text (a right-click there is for copying), the browser's menu comes as before.
 */
export function installTestMenu(el: HTMLElement, finder: TestFinder, show: (x: number, y: number, path: string, test: string) => void): void {
  el.addEventListener("contextmenu", (e) => {
    const cm = e.target instanceof Element ? e.target.closest<HTMLElement>(".cm-editor") : null;
    const view = cm ? EditorView.findFromDOM(cm) : null;
    if (!view) return;
    const path = pathOfView(view);
    if (!finder.isTestware(path)) return;
    const pos = view.posAtCoords({ x: e.clientX, y: e.clientY }) ?? (e.clientX === 0 && e.clientY === 0 ? view.state.selection.main.head : null);
    if (pos === null) return;
    const sel = view.state.selection.main;
    if (!sel.empty && pos >= sel.from && pos <= sel.to) return;
    const test = finder.defAt(view, pos);
    if (!test) return;
    e.preventDefault();
    const at = view.coordsAtPos(pos);
    show(e.clientX || at?.left || 0, e.clientY || at?.bottom || 0, path, test);
  });
}

export interface TestRunsDeps extends TestFinderDeps {
  /** Settings: where RemoteVnV.sh is ("" looks for it). */
  script(): string;
  start: TestRunDeps["start"];
  text(path: string): Promise<string>;
  focusBack(): void;
  activeView(): EditorView | null;
}

const runs = () => import("./testrun.ts");

/**
 * Everything the app's start-up code needs for test runs, kept here in IDE mode's
 * chunk: the right-click on a test, the tree's and the Outline's menu entries, and
 * the three keys. Each loads the menu and dialog (web/ui/testrun.ts) when first used.
 */
export class TestRuns {
  readonly finder: TestFinder;
  private readonly deps: TestRunsDeps;
  private readonly run: TestRunDeps;

  constructor(el: HTMLElement, deps: TestRunsDeps) {
    this.deps = deps;
    this.finder = new TestFinder(deps);
    this.run = { prefs: () => ({ script: deps.script(), prefixes: deps.prefixes() }), start: deps.start, text: deps.text, focusBack: deps.focusBack };
    installTestMenu(el, this.finder, (x, y, path, test) => void runs().then((t) => t.testMenu(x, y, { path, test }, this.run)));
  }

  /** The file tree's menu: a testware file can have one of its tests run. */
  fileItems(path: string): MenuItem[] {
    return this.finder.isTestware(path) ? [{ label: "Run a test with RemoteVnV…", run: () => void runs().then((t) => t.runDialog({ path, test: null }, this.run)) }] : [];
  }

  /** The Outline tab's right-click on a symbol: true when it's a test, and the menu is on its way. */
  symbolMenu(path: string, name: string, x: number, y: number): boolean {
    if (!this.finder.isTestware(path) || !this.finder.isTestName(name)) return false;
    void runs().then((t) => t.testMenu(x, y, { path, test: name }, this.run));
    return true;
  }

  /**
   * Run the test the cursor is in (`ask`: choose the product and flags first).
   * False when the key isn't for this (not in a testware file), so it passes through.
   */
  atCursor(ask: boolean): boolean {
    const view = this.deps.activeView();
    const path = view ? pathOfView(view) : null;
    if (!view || !path || !this.finder.isTestware(path)) return false;
    const test = this.finder.atCursor(view);
    if (!test) toast("The cursor isn't in a test. Put it in one, or right-click the file in the tree to pick a test.", "info", [], 4500);
    else void runs().then((t) => t.runOrAsk({ path, test }, this.run, ask));
    return true;
  }

  /** Run the last test again, with what it ran with. */
  again(): boolean {
    if (!this.deps.on()) return false;
    void runs().then((t) => t.runAgain(this.run));
    return true;
  }
}
