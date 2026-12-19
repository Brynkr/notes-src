// The image viewer and PDF viewer modes' side of the disk: listing a folder on
// this computer (its sub-folders, and the pictures or PDFs in it) and saying
// which file a path is, so http.ts can send it.
//
// Read-only: nothing here writes, moves or deletes. Like IDE mode's outside
// folders it is only offered when the server listens on this computer alone
// (AppContext.viewer in http.ts): a phone or another machine must never
// browse the disk. Only pictures and PDFs are ever listed or sent.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ViewerEntry, ViewerListing } from "../shared/types.ts";
import { naturalCompare, viewerType, type ViewerKind } from "../shared/viewer.ts";

export class ViewerError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** More than this in one folder and the rest is left out (the page says so). */
export const MAX_FILES = 20_000;
const MAX_DIRS = 5000;

const hidden = (name: string): boolean => name.startsWith(".") || name.startsWith("$");

export class ViewerFiles {
  private readonly notesRoot: () => string | null;

  constructor(opts: { notesRoot: () => string | null }) {
    this.notesRoot = opts.notesRoot;
  }

  /**
   * A folder's sub-folders and the mode's files. With no path: where pictures
   * (or documents) usually are. A path to a file lists its folder and names
   * the file in `select`, so a pasted file path opens it. `dirsOnly`: just the
   * sub-folders (the folder tree opening a branch needs no files).
   */
  async list(p: string | null, kind: ViewerKind, dirsOnly = false): Promise<ViewerListing> {
    let abs = p && p.trim() ? clean(p) : this.start(kind);
    let st = await stat(abs);
    let select: string | null = null;
    if (st?.isFile()) {
      if (!viewerType(abs, kind)) throw new ViewerError(400, kind === "pdf" ? `${path.basename(abs)} isn't a PDF.` : `${path.basename(abs)} isn't a picture Notes can show.`);
      select = path.basename(abs);
      abs = path.dirname(abs);
      st = await stat(abs);
    }
    if (!st?.isDirectory()) throw new ViewerError(404, `There's no folder at ${abs}`);
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(abs, { withFileTypes: true });
    } catch {
      throw new ViewerError(403, `Can't read ${abs} (no permission?)`);
    }
    const dirs: string[] = [];
    const names: string[] = [];
    const links: string[] = [];
    for (const d of entries) {
      if (hidden(d.name)) continue;
      if (d.isDirectory()) dirs.push(d.name);
      else if (d.isSymbolicLink()) links.push(d.name);
      else if (!dirsOnly && d.isFile() && viewerType(d.name, kind)) names.push(d.name);
    }
    // A link is whatever it points at (a broken one is nothing).
    await each(links, async (name) => {
      const t = await stat(path.join(abs, name));
      if (t?.isDirectory()) dirs.push(name);
      else if (!dirsOnly && t?.isFile() && viewerType(name, kind)) names.push(name);
    });
    names.sort(naturalCompare);
    const more = names.length > MAX_FILES;
    const listed = more ? names.slice(0, MAX_FILES) : names;
    const files: (ViewerEntry | null)[] = new Array<ViewerEntry | null>(listed.length).fill(null);
    await each(listed, async (name, i) => {
      const t = await stat(path.join(abs, name));
      if (t) files[i] = { name, size: t.size, mtimeMs: Math.round(t.mtimeMs) };
    });
    return {
      path: abs,
      parent: path.dirname(abs) === abs ? null : path.dirname(abs),
      sep: path.sep,
      dirs: dirs.sort(naturalCompare).slice(0, MAX_DIRS),
      files: files.filter((f): f is ViewerEntry => f !== null), // gone between the listing and the stat
      more,
      select,
      places: this.places(kind),
    };
  }

  /** The file a path names and the type to send it as. Only pictures and PDFs, only by absolute path. */
  async file(p: string): Promise<{ file: string; type: string }> {
    const abs = clean(p);
    const type = viewerType(abs, "pdf") ?? viewerType(abs, "images");
    if (!type) throw new ViewerError(400, "The viewers only open pictures and PDFs.");
    const st = await stat(abs);
    if (!st?.isFile()) throw new ViewerError(404, `There's no file at ${abs}`);
    return { file: abs, type };
  }

  private start(kind: ViewerKind): string {
    const home = os.homedir();
    const usual = path.join(home, kind === "pdf" ? "Documents" : "Pictures");
    return isDir(usual) ? usual : home;
  }

  private places(kind: ViewerKind): { name: string; path: string }[] {
    const home = os.homedir();
    const places = [{ name: "Home", path: home }];
    for (const name of kind === "pdf" ? ["Documents", "Downloads", "Desktop"] : ["Pictures", "Downloads", "Desktop"]) {
      const p = path.join(home, name);
      if (isDir(p)) places.push({ name, path: p });
    }
    const notes = this.notesRoot();
    if (notes) places.push({ name: "Notes folder", path: notes });
    if (process.platform === "win32") {
      for (const letter of "CDEFGHIJKLMNOPQRSTUVWXYZ") {
        const root = `${letter}:\\`;
        if (fs.existsSync(root)) places.push({ name: `${letter}:`, path: root });
      }
    } else {
      places.push({ name: "/", path: "/" });
    }
    return places;
  }
}

/** An absolute path as typed or pasted (quotes from "Copy as path" taken off). */
function clean(p: string): string {
  if (typeof p !== "string" || !p.trim()) throw new ViewerError(400, "Type a folder's or file's full path.");
  let raw = p.trim().replace(/^"(.*)"$/, "$1");
  if (raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\")) raw = path.join(os.homedir(), raw.slice(1));
  if (!path.isAbsolute(raw)) throw new ViewerError(400, "Use the full path, e.g. /home/me/Pictures or C:\\Users\\me\\Pictures");
  return path.resolve(raw);
}

async function stat(p: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.stat(p);
  } catch {
    return null;
  }
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Run `fn` over a list, a few at a time (a folder of thousands of files mustn't open them all at once). */
async function each<T>(items: T[], fn: (item: T, index: number) => Promise<void>, width = 32): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker));
}
