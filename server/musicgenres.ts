// The genres the owner gives artists in the music player; each genre is a playlist
// (made on the page from the library). Kept in the notes repo, one file per computer
// (shared/musicgenres.ts), so they go wherever the notes go. Desktop only, like the
// rest of the music player.
//
// Nothing is read until a page asks (GET /api/music/genres, which a page sends only
// with the music player on), so a computer that doesn't use it pays nothing.

import type { MusicGenresDto } from "../shared/types.ts";
import { cleanArtist, cleanGenres, formatGenres, mergeGenres, parseGenres, type GenreMap } from "../shared/musicgenres.ts";
import { log } from "./log.ts";
import type { PodcastRepo } from "./podcasts.ts";

/** This computer's file in the notes repo, and everyone's (NotesRuntime.musicRepo). */
export type GenreRepo = PodcastRepo;

export class GenreError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Most artists changed in one go. */
const MAX_CHANGES = 5000;

export class MusicGenres {
  private readonly onChange: (version: number) => void;
  /** How long after a change this computer's file is written (a burst of changes is one write). */
  private readonly writeDelay: number;
  private repo: GenreRepo | null = null;
  /** Every computer's genres, merged, with this computer's changes. */
  private map: GenreMap = {};
  /** Read from the repo (null: not yet asked for). */
  private loaded: Promise<void> | null = null;
  /** What this computer's file holds (null: not read yet). */
  private repoText: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Changed here since this computer's file was last written (only then is it written: a sync's changes alone aren't). */
  private dirty = false;
  private writing: Promise<void> = Promise.resolve();
  private version = Date.now();
  private json: { version: number; body: string } | null = null;
  private stopped = false;

  constructor(opts: { onChange?: (version: number) => void; writeDelay?: number } = {}) {
    this.onChange = opts.onChange ?? (() => undefined);
    this.writeDelay = opts.writeDelay ?? 1500;
  }

  /**
   * The notes repo to keep them in (null: none, or Settings is switching folders).
   * What's waiting for the old one is written there first; the new one is read when next asked for.
   */
  async setRepo(repo: GenreRepo | null): Promise<void> {
    await this.flush();
    const asked = this.loaded !== null;
    this.repo = repo;
    this.dirty = false;
    this.map = {};
    this.repoText = null;
    this.loaded = null;
    // Pages that have them ask again (a page that never asked has nothing to update).
    if (asked) this.changed();
  }

  /** A sync brought another computer's file: read them again (only if anyone has asked for them). */
  pulled(): Promise<void> {
    if (!this.loaded) return Promise.resolve();
    this.loaded = this.loaded.then(() => this.pull());
    return this.loaded;
  }

  private ready(): Promise<void> {
    this.loaded ??= this.pull();
    return this.loaded;
  }

  private async pull(): Promise<void> {
    const repo = this.repo;
    if (!repo) return;
    const files = await repo.readAll().catch(() => null);
    if (!files || repo !== this.repo) return;
    this.repoText = files.find((f) => f.name === repo.name)?.text ?? "";
    // What's here and not yet written (a newer time) stays.
    const merged = mergeGenres(this.map, ...files.map((f) => parseGenres(f.text)));
    if (formatGenres(merged) === formatGenres(this.map)) return;
    this.map = merged;
    this.changed();
  }

  private changed(): void {
    this.version = Math.max(Date.now(), this.version + 1);
    this.json = null;
    this.onChange(this.version);
  }

  async list(): Promise<MusicGenresDto> {
    await this.ready();
    const artists: Record<string, string[]> = {};
    for (const a of Object.keys(this.map).sort()) {
      const { genres } = this.map[a];
      if (genres) artists[a] = genres.slice();
    }
    return { version: this.version, available: !!this.repo, synced: !!this.repo?.synced, artists };
  }

  /** The list as JSON, made once per version (GET answers 304 when the page has it). */
  async listJson(): Promise<{ version: number; body: string }> {
    await this.ready();
    if (this.json?.version !== this.version) {
      const version = this.version;
      this.json = { version, body: JSON.stringify(await this.list()) };
    }
    return this.json;
  }

  /** Set the genres of each artist given ([]: none, whatever their songs' tags say; null: not given any, so the tags' ones again). */
  async set(changes: unknown): Promise<MusicGenresDto> {
    if (!changes || typeof changes !== "object" || Array.isArray(changes)) throw new GenreError(400, "Which artists, and which genres?");
    const entries = Object.entries(changes as Record<string, unknown>);
    if (!entries.length || entries.length > MAX_CHANGES) throw new GenreError(400, "Which artists, and which genres?");
    const wanted: [string, string[] | null][] = entries.map(([name, list]) => {
      const artist = cleanArtist(name);
      if (!artist || !(list === null || Array.isArray(list))) throw new GenreError(400, `Not an artist and genres: ${String(name).slice(0, 80)}`);
      return [artist, list && cleanGenres(list)];
    });
    await this.ready();
    if (!this.repo) throw new GenreError(409, "Genres are kept in the notes folder: set one up in Settings first.");
    let any = false;
    for (const [artist, genres] of wanted) {
      const had = this.map[artist];
      // "None" is kept for an artist not given any before too: it takes off the ones the page reads from their songs' tags.
      if (JSON.stringify(had?.genres ?? null) === JSON.stringify(genres)) continue;
      // Always after the setting it replaces, so it wins even if that came from a computer whose clock is ahead.
      this.map[artist] = { genres, at: Math.max(Date.now(), (had?.at ?? 0) + 1) };
      any = true;
    }
    if (any) {
      this.dirty = true;
      this.changed();
      this.writeSoon();
    }
    return this.list();
  }

  private writeSoon(delay = this.writeDelay): void {
    if (this.stopped || !this.repo) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), delay);
    this.timer.unref?.();
  }

  /** Write this computer's file now if it would change. */
  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.writing = this.writing.then(async () => {
      const repo = this.repo;
      if (!repo || this.repoText === null || !this.dirty) return;
      // Everything this computer knows, other computers' settings too (any one file is then nearly whole).
      const text = formatGenres(this.map);
      this.dirty = false;
      if (text === this.repoText) return;
      try {
        await repo.write(text);
        if (repo === this.repo) this.repoText = text;
      } catch (err) {
        log("music", `genres: couldn't write ${repo.name}: ${(err as Error).message}`);
        // Tried again before long (and at stop), not only at the next change.
        if (repo === this.repo) {
          this.dirty = true;
          this.writeSoon(Math.max(this.writeDelay, 15_000));
        }
      }
    });
    return this.writing;
  }

  /** Before the final sync: what's waiting is written. */
  async stop(): Promise<void> {
    await this.flush();
    this.stopped = true;
  }
}
