// "Edit details" for songs in the music library (loaded when first used): one
// song's tags, several songs' shared ones (an album, a folder), or renaming an
// artist. Only the fields that are changed are written into the files
// (server/musicwrite.ts).

import type { MusicTagEdit, MusicTagResultDto, MusicTrackDto } from "../../shared/types.ts";
import { api } from "../api.ts";
import { h, icons, toast } from "./dom.ts";

type TextKey = "title" | "artist" | "album" | "albumArtist" | "genre";
type NumKey = "year" | "track" | "disc";
type Key = TextKey | NumKey;

const LABELS: Record<Key, string> = { title: "Title", artist: "Artist", album: "Album", albumArtist: "Album artist", genre: "Genre", year: "Year", track: "Track number", disc: "Disc number" };
const NUMBERS: Key[] = ["year", "track", "disc"];

/** What every one of `tracks` has in `key`, or null when they differ. */
export function shared(tracks: MusicTrackDto[], key: Key): string | null {
  const value = (t: MusicTrackDto) => String(t[key] ?? "");
  const first = value(tracks[0]);
  return tracks.every((t) => value(t) === first) ? first : null;
}

/** Renaming `from`: every place a song names that artist. */
export function renameEdits(tracks: MusicTrackDto[], from: string, to: string): { id: string; tags: MusicTagEdit }[] {
  const out: { id: string; tags: MusicTagEdit }[] = [];
  for (const t of tracks) {
    const tags: MusicTagEdit = {};
    if (t.artist === from) tags.artist = to;
    if (t.albumArtist === from) tags.albumArtist = to;
    if (Object.keys(tags).length) out.push({ id: t.id, tags });
  }
  return out;
}

/** Show the editor; resolves with what was written once saved (and, for Rename artist…, the name typed), or null if closed without. */
export function editSongs(tracks: MusicTrackDto[], renameArtist?: string): Promise<(MusicTagResultDto & { renamedTo?: string }) | null> {
  const one = tracks.length === 1;
  const songs = `${tracks.length} song${one ? "" : "s"}`;
  const keys: Key[] = one ? ["title", "artist", "album", "albumArtist", "genre", "year", "track", "disc"] : ["artist", "album", "albumArtist", "genre", "year", "disc"];
  const inputs = new Map<Key, HTMLInputElement>();
  const touched = new Set<Key>();
  const field = (key: Key | "rename", label: string, value: string | null) =>
    [
      h("label", { for: `me-${key}` }, label),
      h("input", {
        id: `me-${key}`,
        class: "text-input",
        name: key,
        value: value ?? "",
        placeholder: value === null ? "(different for each song: leave empty to keep)" : "",
        spellcheck: "false",
        autocomplete: "off",
        ...(NUMBERS.includes(key as Key) ? { inputmode: "numeric", maxlength: "4" } : { maxlength: "1000" }),
      }) as HTMLInputElement,
    ] as const;

  const rows: Node[] = [];
  let rename: HTMLInputElement | null = null;
  if (renameArtist !== undefined) {
    const [label, input] = field("rename", "Artist", renameArtist);
    rename = input;
    rows.push(label, input);
  } else {
    for (const key of keys) {
      const [label, input] = field(key, LABELS[key], shared(tracks, key));
      inputs.set(key, input);
      input.addEventListener("input", () => {
        touched.add(key);
        // The album artist goes along with the artist while they're the same (it's what albums are filed under).
        if (key === "artist" && !touched.has("albumArtist") && shared(tracks, "artist") !== null && shared(tracks, "artist") === shared(tracks, "albumArtist")) {
          inputs.get("albumArtist")!.value = input.value;
        }
      });
      rows.push(label, input);
    }
  }

  /** The edits to send; a message instead when something typed isn't usable. */
  const collect = (): { id: string; tags: MusicTagEdit }[] | string => {
    if (rename) {
      const to = rename.value.trim();
      if (!to) return "Type the artist's name.";
      return to === renameArtist ? [] : renameEdits(tracks, renameArtist!, to);
    }
    const tags: MusicTagEdit = {};
    for (const [key, input] of inputs) {
      const before = shared(tracks, key);
      const now = input.value.trim();
      // Songs that differ: an empty box keeps each one's own.
      if (before === null ? !now : now === before) continue;
      if (NUMBERS.includes(key)) {
        if (now && !/^\d+$/.test(now)) return `${LABELS[key]} must be a number.`;
        tags[key as NumKey] = now ? Number(now) : null;
      } else tags[key as TextKey] = now;
    }
    return Object.keys(tags).length ? tracks.map((t) => ({ id: t.id, tags })) : [];
  };

  return new Promise((resolve) => {
    const error = h("p", { class: "music-edit-error", role: "alert", hidden: true });
    const save = h("button", { type: "submit", class: "btn btn-primary music-edit-save" }, "Save") as HTMLButtonElement;
    let busy = false;
    let done: (MusicTagResultDto & { renamedTo?: string }) | null = null;
    const finish = () => {
      if (busy) return;
      el.remove();
      before?.focus();
      resolve(done);
    };
    const say = (text: string) => {
      error.textContent = text;
      error.hidden = false;
    };
    const submit = async (e: Event) => {
      e.preventDefault();
      if (busy) return;
      const edits = collect();
      if (typeof edits === "string") return say(edits);
      if (!edits.length) return finish();
      busy = true;
      save.disabled = true;
      save.textContent = "Saving…";
      error.hidden = true;
      try {
        const result = await api.musicTags(edits);
        done = rename ? { ...result, renamedTo: rename.value.trim() } : result;
        busy = false;
        if (!result.failed.length) {
          toast(result.tracks.length === 1 ? "Saved to the file." : `Saved to ${result.tracks.length} files.`, "info", [], 2000);
          return finish();
        }
        const shown = result.failed.slice(0, 5).map((f) => `${f.path || "A song"}: ${f.error}`);
        if (result.failed.length > shown.length) shown.push(`…and ${result.failed.length - shown.length} more.`);
        say(`${result.tracks.length ? `Saved ${result.tracks.length}; ` : ""}${result.failed.length} not changed.\n${shown.join("\n")}`);
      } catch (err) {
        busy = false;
        say((err as Error).message);
      }
      save.disabled = false;
      save.textContent = "Save";
    };
    const heading = rename ? "Rename artist" : one ? "Edit song details" : `Edit ${songs}`;
    const panel = h(
      "form",
      { class: "dialog music-edit-dialog", role: "dialog", "aria-label": heading, onsubmit: (e: Event) => void submit(e) },
      h("header", { class: "dialog-head" }, h("h2", {}, heading), h("button", { type: "button", class: "icon-btn", "aria-label": "Close", html: icons.close, onclick: finish })),
      h(
        "div",
        { class: "dialog-body" },
        h("div", { class: "music-edit-grid" }, ...rows),
        h("p", { class: "music-edit-note" }, rename ? `Writes the new name into the tags of the songs by this artist (up to ${songs}).` : one ? `Written into the file: ${tracks[0].path}` : `What you change is written into all ${songs}; the rest stays as it is.`),
        error,
      ),
      h("footer", { class: "dialog-foot" }, h("span", { class: "spacer" }), h("button", { type: "button", class: "btn", onclick: finish }, "Cancel"), save),
    );
    const el = h("div", { class: "dialog-backdrop", onmousedown: (e: MouseEvent) => e.target === el && finish() }, panel);
    // Keys stay in the dialog: Esc closes it, and typing never reaches the app's or the library's shortcuts.
    el.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        finish();
      }
    });
    const before = document.activeElement as HTMLElement | null;
    document.body.append(el);
    const first = rename ?? inputs.get(keys[0])!;
    first.focus();
    first.select();
  });
}
