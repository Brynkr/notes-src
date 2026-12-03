// Note files under a notes folder, as "/"-separated paths ("Home/…", "Work/…"),
// skipping hidden folders such as .git and .trash.
//
// Hidden folders aren't entered at all, and a folder that disappears while it's
// being read (the app moving a note into or out of the Trash) is just skipped:
// callers poll, so the next look sees the settled state.
import fs from "node:fs";
import path from "node:path";

export function noteFiles(dir) {
  const out = [];
  const walk = (rel) => {
    let entries;
    try {
      entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
    } catch (err) {
      if (err.code === "ENOENT" || err.code === "ENOTDIR") return;
      throw err;
    }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".md")) out.push(p);
    }
  };
  walk("");
  return out.sort();
}
