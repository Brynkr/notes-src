// Loads ./searchkit.ts (CodeMirror's search code) once the app is idle, so that start-up
// doesn't wait for it. Sooner when it's wanted: a find command, a selection whose other
// copies are highlighted, or Ctrl or Cmd going down in an editor (it is then there by the
// time the F or the D is).

import { Compartment, type Extension } from "@codemirror/state";
import { EditorView, type Command } from "@codemirror/view";

type Kit = typeof import("./searchkit.ts");
let kit: Kit | null = null;
let loading: Promise<Kit> | null = null;
function loadKit(): Promise<Kit> {
  return (loading ??= import("./searchkit.ts").then(
    (m) => (kit = m),
    (err) => {
      loading = null; // offline before it was ever loaded: the next use tries again
      throw err;
    },
  ));
}
let idle = false;
/** An editor was made: fetch the code when there's a moment. */
export function loadSearchWhenIdle(): void {
  if (idle) return;
  idle = true;
  const load = () => void loadKit().catch(() => undefined);
  if (typeof requestIdleCallback === "function") requestIdleCallback(load, { timeout: 4000 });
  else setTimeout(load, 1500);
}

const slot = new Compartment();
/** Each editor's "highlight other copies" setting, as last given to it (null: this code isn't in the editor yet). */
const applied = new WeakMap<EditorView, boolean>();
const wanted = new WeakMap<EditorView, boolean>();

function apply(view: EditorView, m: Kit): void {
  const matches = wanted.get(view) ?? true;
  if (applied.get(view) === matches || slot.get(view.state) === undefined) return;
  applied.set(view, matches);
  view.dispatch({ effects: slot.reconfigure(m.searchExtension(matches)) });
}

function ensure(view: EditorView): void {
  loadKit().then(
    (m) => view.dom.isConnected && apply(view, m),
    () => undefined,
  );
}

/** A command of the search package, by name. Before the code has loaded, it runs as soon as it has (unless more was typed meanwhile). */
export function searchCommand(name: keyof Kit["searchCommands"]): Command {
  return (view) => {
    if (kit) {
      apply(view, kit);
      return kit.searchCommands[name](view);
    }
    const { doc } = view.state;
    void loadKit().then(
      (m) => {
        if (!view.dom.isConnected || view.state.doc !== doc) return;
        apply(view, m);
        m.searchCommands[name](view);
      },
      () => undefined,
    );
    return true;
  };
}

/** Performance mode came or went: other copies of the selected word are highlighted, or not. */
export function setSearchMatches(view: EditorView, matches: boolean): void {
  wanted.set(view, matches);
  if (applied.has(view) && kit) apply(view, kit);
}

/** The slot in an editor, and what makes the code load. */
export const lazySearch: Extension = [
  slot.of([]),
  EditorView.domEventHandlers({
    keydown(e) {
      if (e.key === "Control" || e.key === "Meta") loadKit().catch(() => undefined);
      return false;
    },
  }),
  EditorView.updateListener.of((u) => {
    if (u.selectionSet && !applied.has(u.view) && !u.state.selection.main.empty && wanted.get(u.view) !== false) ensure(u.view);
  }),
];
