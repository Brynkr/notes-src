// Pinned notes and hand-made order for the sidebar, one file per mode
// (`Home/.notes-order`, `Work/.notes-order`), committed and synced like a note.
//
// The format is plain lines so git can usually merge two machines' changes on
// its own, and any text parses (duplicates and unknown lines are ignored):
//
//   # Notes: pinned notes and sidebar order. Managed by the app.
//   [pinned]
//   20261201-090000-todo.md
//   [order]
//   20261130-120000-ideas.md
//   ...
//
// Paths are relative to the mode folder. When both machines changed the file
// at once, sync merges it with `mergeOrder` instead of making a conflict copy.

export const ORDER_FILE = ".notes-order";

export interface NoteOrder {
  /** Pinned notes, top first. */
  pinned: string[];
  /** Hand-made order of the other notes. Empty = newest first. */
  order: string[];
}

export const EMPTY_ORDER: NoteOrder = { pinned: [], order: [] };

const HEADER = "# Notes: pinned notes and sidebar order. Managed by the app.";

function unique(list: string[]): string[] {
  return [...new Set(list)];
}

export function parseOrder(text: string | null | undefined): NoteOrder {
  const out: NoteOrder = { pinned: [], order: [] };
  let section: keyof NoteOrder | null = null;
  for (const raw of (text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("<<<<<<<") || line.startsWith("=======") || line.startsWith(">>>>>>>")) continue;
    if (line === "[pinned]") section = "pinned";
    else if (line === "[order]") section = "order";
    else if (section && !line.startsWith("[")) out[section].push(line);
  }
  out.pinned = unique(out.pinned);
  const pinned = new Set(out.pinned);
  out.order = unique(out.order).filter((p) => !pinned.has(p));
  return out;
}

export function formatOrder(o: NoteOrder): string {
  const clean = normalizeOrder(o);
  return [HEADER, "[pinned]", ...clean.pinned, "[order]", ...clean.order, ""].join("\n");
}

/** Valid relative note paths only, no duplicates, nothing both pinned and ordered. */
export function normalizeOrder(o: NoteOrder): NoteOrder {
  const ok = (p: unknown): p is string => typeof p === "string" && p.length > 0 && p.length < 500 && !p.includes("\n") && !p.startsWith("/") && !p.split("/").includes("..") && /\.md$/i.test(p);
  const pinned = unique((o.pinned ?? []).filter(ok));
  const set = new Set(pinned);
  return { pinned, order: unique((o.order ?? []).filter(ok)).filter((p) => !set.has(p)) };
}

/**
 * Three-way merge of two machines' changes to the same order file.
 * Removals on either side win (unpinned, trashed); additions from both are
 * kept. Our order is kept, and their new entries go after the entry they
 * followed on their side.
 */
export function mergeOrder(base: NoteOrder, ours: NoteOrder, theirs: NoteOrder): NoteOrder {
  const mergeList = (b: string[], o: string[], t: string[]): string[] => {
    const removed = new Set([...b.filter((p) => !o.includes(p)), ...b.filter((p) => !t.includes(p))]);
    const out = o.filter((p) => !removed.has(p));
    for (let i = 0; i < t.length; i++) {
      const p = t[i];
      if (removed.has(p) || out.includes(p)) continue;
      // After the nearest entry before it (on their side) that we also have.
      let at = 0;
      for (let j = i - 1; j >= 0; j--) {
        const k = out.indexOf(t[j]);
        if (k >= 0) {
          at = k + 1;
          break;
        }
      }
      out.splice(at, 0, p);
    }
    return out;
  };
  const pinned = mergeList(base.pinned, ours.pinned, theirs.pinned);
  const pinSet = new Set(pinned);
  // A note pinned on one side leaves the plain order on both.
  const order = mergeList(base.order, ours.order, theirs.order).filter((p) => !pinSet.has(p));
  return normalizeOrder({ pinned, order });
}

/**
 * Sidebar order for a mode's notes: pinned (in their order), then notes not
 * yet placed by hand (newest first: so new notes appear at the top), then the
 * hand-ordered ones. `rel` maps a note to its path inside the mode folder.
 */
export function applyOrder<T extends { modifiedMs: number }>(notes: T[], o: NoteOrder, rel: (n: T) => string): { pinned: T[]; rest: T[] } {
  const byPath = new Map(notes.map((n) => [rel(n), n]));
  const pinned = o.pinned.map((p) => byPath.get(p)).filter((n): n is T => !!n);
  const pinSet = new Set(pinned);
  const placed = o.order.map((p) => byPath.get(p)).filter((n): n is T => !!n && !pinSet.has(n));
  const placedSet = new Set(placed);
  const loose = notes.filter((n) => !pinSet.has(n) && !placedSet.has(n)).sort((a, b) => b.modifiedMs - a.modifiedMs);
  return { pinned, rest: [...loose, ...placed] };
}
