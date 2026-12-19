// What the image viewer and PDF viewer modes open, by extension, and the small
// sums both sides share (file order, joining a path to a name). Pure; used by
// the server (server/viewer.ts) and the page (web/viewer/).

export type ViewerKind = "images" | "pdf";

export function isViewerKind(x: unknown): x is ViewerKind {
  return x === "images" || x === "pdf";
}

/** Pictures a browser can draw by itself. Extension → MIME type. */
export const VIEW_IMAGE_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jpe: "image/jpeg",
  jfif: "image/jpeg",
  png: "image/png",
  apng: "image/apng",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
};

export const PDF_TYPE = "application/pdf";

function ext(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** The MIME type a viewer mode opens this file as, or null when it isn't one of that mode's files. */
export function viewerType(name: string, kind: ViewerKind): string | null {
  const e = ext(name);
  if (kind === "pdf") return e === "pdf" ? PDF_TYPE : null;
  return Object.hasOwn(VIEW_IMAGE_TYPES, e) ? VIEW_IMAGE_TYPES[e] : null;
}

/** The viewer mode that opens this file, or null (a note, a zip…). */
export function viewerKindOf(name: string): ViewerKind | null {
  return viewerType(name, "pdf") ? "pdf" : viewerType(name, "images") ? "images" : null;
}

/** Pictures that move, or that a canvas can't take: these are shown as an <img>, not drawn. */
export function needsImgElement(name: string): boolean {
  const e = ext(name);
  return e === "gif" || e === "svg" || e === "apng";
}

let collator: Intl.Collator | null = null;
/** File-manager order: "img2" before "img10", case ignored. */
export function naturalCompare(a: string, b: string): number {
  collator ??= new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  return collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

export type ViewerSort = "name" | "date" | "size";

export interface SortableFile {
  name: string;
  size: number;
  mtimeMs: number;
}

/** A sorted copy. Ties fall back to the name, so the order never depends on how the folder was read. */
export function sortFiles<T extends SortableFile>(files: readonly T[], by: ViewerSort, descending: boolean): T[] {
  const key = (a: T, b: T): number => (by === "date" ? a.mtimeMs - b.mtimeMs : by === "size" ? a.size - b.size : 0);
  const sorted = files.slice().sort((a, b) => key(a, b) || naturalCompare(a.name, b.name));
  return descending ? sorted.reverse() : sorted;
}

/** "/home/me" + "a.png" → "/home/me/a.png"; a root ("/", "C:\") already ends with the separator. */
export function joinPath(dir: string, name: string, sep: string): string {
  return dir.endsWith(sep) ? dir + name : dir + sep + name;
}

/** The last part of a path, whichever separator it uses ("C:\a\b.pdf" → "b.pdf"). */
export function fileName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const at = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return at < 0 ? trimmed : trimmed.slice(at + 1) || trimmed;
}

/** The folder a path is in ("/a/b.pdf" → "/a", "/b.pdf" → "/", "C:\b.pdf" → "C:\"). */
export function folderOf(path: string, sep: string): string {
  const at = path.lastIndexOf(sep);
  if (at < 0) return path;
  const dir = path.slice(0, at);
  // A root keeps its separator: "" → "/", "C:" → "C:\".
  return dir === "" || /^[A-Za-z]:$/.test(dir) ? dir + sep : dir;
}

/** "1.2 MB", "340 KB", "12 bytes". */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} bytes`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v >= 100 || u === 0 ? Math.round(v) : v.toFixed(1)} ${units[u]}`;
}

/** A path as the steps to it, each with its own full path: "/a/b" → /, a, b. */
export function pathCrumbs(path: string, sep: string): { name: string; path: string }[] {
  const drive = /^[A-Za-z]:/.exec(path);
  const root = drive ? drive[0] + sep : path.startsWith(sep) ? sep : "";
  const crumbs = root ? [{ name: drive ? drive[0] : sep, path: root }] : [];
  let at = root;
  for (const part of path.slice(root.length).split(sep)) {
    if (!part) continue;
    at = joinPath(at, part, sep);
    crumbs.push({ name: part, path: at });
  }
  return crumbs;
}
