// A tab's right-click menu (IDE mode: only it has tabs). Part of IDE mode's chunk,
// so notes mode never loads it.

import { toast } from "./dom.ts";
import { showMenu } from "./notemenu.ts";

export interface TabMenuDeps {
  /** The pane's tabs, in order. */
  tabs(paneId: string): readonly string[];
  /** Close these tabs of the pane; the typing goes back to the editor. */
  close(paneId: string, paths: string[]): void;
  openToSide(path: string): void;
  showInTree(path: string): void;
  /** Where the file is on this computer (an outside folder's file), else its path in the notes folder. */
  realPath(path: string): string;
}

export function showTabMenu(deps: TabMenuDeps, paneId: string, path: string, x: number, y: number): void {
  const tabs = deps.tabs(paneId);
  const at = tabs.indexOf(path);
  if (at < 0) return;
  const real = deps.realPath(path);
  const copy = () =>
    void navigator.clipboard?.writeText(real).then(
      () => toast(`Copied ${real}`, "info", [], 2000),
      () => toast(real, "info", [], 6000), // no clipboard here (plain http): shown to copy by hand
    );
  showMenu(
    x,
    y,
    [
      { label: "Close", run: () => deps.close(paneId, [path]) },
      ...(tabs.length > 1 ? [{ label: "Close the others", run: () => deps.close(paneId, tabs.filter((t) => t !== path)) }] : []),
      ...(at < tabs.length - 1 ? [{ label: "Close the ones to the right", run: () => deps.close(paneId, tabs.slice(at + 1)) }] : []),
      { label: "Open to the side", run: () => deps.openToSide(path), sep: true },
      { label: "Show in the file tree", run: () => deps.showInTree(path) },
      { label: "Copy path", run: copy },
    ],
    "Tab",
  );
}
