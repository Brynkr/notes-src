// "Duplicates…" in the music library (loaded when first used): finds songs that are in the library
// more than once (shared/musicdupes.ts) and takes the extra copies out of the library. The files
// stay on disk; "Show hidden songs" in the library brings them back.

import { findDuplicates, type DuplicateGroup } from "../../shared/musicdupes.ts";
import type { MusicTrackDto } from "../../shared/types.ts";
import { api } from "../api.ts";
import { h, icons, toast } from "./dom.ts";

/** Groups listed at once; the rest are still removed with "Remove", just not drawn (a big library can have hundreds). */
const SHOWN = 300;

/** Show the dialog; resolves with how many songs were taken out (0 if none, or closed). */
export function cleanDuplicates(tracks: MusicTrackDto[], folders: string[]): Promise<number> {
  const groups = findDuplicates(tracks);
  /** Per group: which copy to keep (an index into [keep, ...extra]), or -1 to leave the group alone. */
  const choice = groups.map(() => 0);
  const copies = (g: DuplicateGroup) => [g.keep, ...g.extra];
  const extraCount = () => groups.reduce((n, g, i) => n + (choice[i] < 0 ? 0 : g.extra.length), 0);

  return new Promise((resolve) => {
    let busy = false;
    let removed = 0;
    const finish = () => {
      if (busy) return;
      el.remove();
      before?.focus();
      resolve(removed);
    };
    const error = h("p", { class: "music-edit-error", role: "alert", hidden: true });
    const go = h("button", { type: "button", class: "btn btn-primary music-dupes-remove" }) as HTMLButtonElement;
    const updateGo = () => {
      const n = extraCount();
      go.textContent = n ? `Remove ${n} duplicate${n === 1 ? "" : "s"} from the library` : "Nothing to remove";
      go.disabled = n === 0 || busy;
    };
    const where = (t: MusicTrackDto) => (folders.length > 1 ? `${folders[t.root] ?? ""}/${t.path}` : t.path);
    const groupEl = (g: DuplicateGroup, gi: number) => {
      const name = `dupe-${gi}`;
      const rows = copies(g).map((t, ci) =>
        h(
          "label",
          { class: "music-dupe-copy", title: where(t) },
          h("input", {
            type: "radio",
            name,
            value: String(ci),
            checked: ci === choice[gi],
            onchange: () => {
              choice[gi] = ci;
              updateGo();
            },
          }),
          h("span", { class: "music-dupe-path" }, where(t)),
          h("span", { class: "music-dupe-tag" }, ci === 0 ? "suggested" : ""),
        ),
      );
      const leave = h(
        "label",
        { class: "music-dupe-copy music-dupe-leave" },
        h("input", {
          type: "radio",
          name,
          value: "-1",
          onchange: () => {
            choice[gi] = -1;
            updateGo();
          },
        }),
        h("span", {}, "Keep all of them"),
      );
      return h(
        "div",
        { class: "music-dupe-group", role: "radiogroup", "aria-label": `${g.keep.title}: which copy to keep` },
        h("div", { class: "music-dupe-title" }, h("strong", {}, g.keep.title), ` · ${g.keep.artist || "Unknown artist"} · ${g.keep.album || "Unknown album"}`),
        h("div", { class: "music-dupe-sub" }, "Keep:"),
        ...rows,
        leave,
      );
    };

    go.addEventListener("click", async () => {
      if (busy) return;
      const ids = groups.flatMap((g, i) => (choice[i] < 0 ? [] : copies(g).filter((_, ci) => ci !== choice[i]).map((t) => t.id)));
      if (!ids.length) return;
      busy = true;
      updateGo();
      go.textContent = "Removing…";
      error.hidden = true;
      try {
        await api.musicHide(ids);
        removed = ids.length;
        busy = false;
        toast(`${ids.length} duplicate${ids.length === 1 ? "" : "s"} taken out of the library. The files are still there.`, "info", [], 4000);
        finish();
      } catch (err) {
        busy = false;
        error.textContent = (err as Error).message;
        error.hidden = false;
        updateGo();
      }
    });

    const body = groups.length
      ? [
          h(
            "p",
            { class: "music-edit-note music-dupes-intro" },
            `${groups.length} song${groups.length === 1 ? " is" : "s are"} in the library more than once (same artist, album, title and track number, and the same length). ` +
              "For each, the copy to keep is chosen for you: not in a folder named like a copy, lossless over MP3, the shorter path. " +
              "The others are taken out of the library only: their files aren't touched, and “Show hidden songs” brings them back.",
          ),
          h("div", { class: "music-dupes-list" }, ...groups.slice(0, SHOWN).map(groupEl), groups.length > SHOWN ? h("p", { class: "music-edit-note" }, `…and ${groups.length - SHOWN} more, removed the same way.`) : ""),
        ]
      : [h("p", { class: "music-edit-note music-dupes-none" }, "No duplicates: every song is in the library once.")];

    const heading = "Duplicate songs";
    const panel = h(
      "div",
      { class: "dialog music-dupes-dialog", role: "dialog", "aria-label": heading },
      h("header", { class: "dialog-head" }, h("h2", {}, heading), h("button", { type: "button", class: "icon-btn", "aria-label": "Close", html: icons.close, onclick: finish })),
      h("div", { class: "dialog-body" }, ...body, error),
      h("footer", { class: "dialog-foot" }, h("span", { class: "spacer" }), h("button", { type: "button", class: "btn", onclick: finish }, groups.length ? "Cancel" : "Close"), groups.length ? go : ""),
    );
    updateGo();
    const el = h("div", { class: "dialog-backdrop", onmousedown: (e: MouseEvent) => e.target === el && finish() }, panel);
    el.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        finish();
      }
    });
    const before = document.activeElement as HTMLElement | null;
    document.body.append(el);
    (groups.length ? go : panel.querySelector<HTMLButtonElement>(".dialog-foot .btn"))?.focus();
  });
}
