// The Jama reader's server side: whole items for reading inside Notes. An item
// with its fields named as Jama names them, the items around it (the way down
// to it, its children, what it traces up and down to), a search by words, and
// the pictures in its text. Read-only: nothing here ever changes Jama.
//
// Jama is slow next to a note on disk, and its request limit is shared by a
// whole company (see server/jama.ts), so everything read is kept:
// - in memory, and (unless switched off in Settings → Links) in Notes' data
//   folder, `jama-cache/<site>/`, one small file per item. Never in the notes
//   repo: requirement text doesn't go to git unless the owner copies it there.
// - a kept answer is given at once; when it's old the answer says so (`stale`)
//   and the page asks again with `fresh`, redrawing only if something changed.
// - what rarely changes (item types' field names, pick lists, people, projects)
//   is kept for a day.
// Each part that fails is left out and named in `problems` rather than failing
// the item: this was written against Jama's published REST API, not a live site.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseRich, richEmpty, richText, safeUrl, type JamaRich } from "../shared/jamarich.ts";
import type { JamaFieldDto, JamaListDto, JamaListKind, JamaRowDto, JamaViewDto } from "../shared/types.ts";
import { isItemNumber, isJamaId, itemUrl, JamaError, type JamaClient, type JamaEnvelope, type Linked, type RawItem } from "./jama.ts";
import { log } from "./log.ts";

/** A kept item is given as it is for this long; after that it's given and marked stale. A list: five times as long. */
const VIEW_FRESH_MS = 60_000;
const LIST_FRESH = 5;
/** Field names, pick lists, people, projects: kept this long. */
const META_MS = 24 * 3600_000;
/** Where an item sits (its parent), for the way down to it. */
const NODE_MS = 10 * 60_000;
/** Something Jama refused isn't asked for again for this long. */
const FAILED_MS = 5 * 60_000;
const SEARCH_MS = 60_000;
/** Jama gives at most 50 of anything per request. */
export const JAMA_PAGE = 50;
const SEARCH_RESULTS = 25;
const MAX_ENTRIES = 300;
/** …and no more than about this much of them in memory (an item with long text and pictures in it can be megabytes). */
const MAX_MEMORY_BYTES = 48 * 1024 * 1024;
const MAX_NODES = 5000;
const MAX_ALIASES = 5000;
const MAX_DEPTH = 20;
const MAX_FILE_BYTES = 15 * 1024 * 1024;
/** Files kept on disk before the oldest are cleared out (looked at after every so many writes). */
const MAX_FILES = 2000;
const PRUNE_EVERY = 200;
const FORMAT = 1;
const WRITE_DELAY_MS = 400;

interface TypeDef {
  display: string;
  fields: { name: string; label: string; type: string; pickList?: number; textType?: string }[];
}
interface RawType {
  display?: string;
  fields?: { name?: string; label?: string; fieldType?: string; pickList?: number; textType?: string }[];
}
interface RawRelationship {
  id?: number;
  fromItem?: number;
  toItem?: number;
  relationshipType?: number;
  suspect?: boolean;
}
type Timed<T> = { at: number; v: T };
interface Meta {
  types: Record<string, Timed<TypeDef>>;
  /** By pick list: option id to its name. */
  options: Record<string, Timed<Record<string, string>>>;
  option: Record<string, Timed<string>>;
  users: Record<string, Timed<string>>;
  releases: Record<string, Timed<string>>;
  projects: Record<string, Timed<string>>;
  relTypes: Timed<Record<string, string>> | null;
  /** Document keys and Global IDs to Jama's own numbers. */
  alias: Record<string, number>;
}
interface Entry {
  view?: JamaViewDto;
  lists: Record<string, JamaListDto>;
}

/** A project as Jama gives it: its name under `fields` (as it comes) or beside it (as Jama's documentation shows it). */
interface RawProject {
  id?: number;
  projectKey?: string;
  name?: string;
  isFolder?: boolean;
  parent?: number;
  fields?: { name?: string; projectKey?: string };
}
const projectName = (p: RawProject | undefined): string => str(p?.fields?.name) || str(p?.name);

const emptyMeta = (): Meta => ({ types: {}, options: {}, option: {}, users: {}, releases: {}, projects: {}, relTypes: null, alias: {} });
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const hashOf = (v: unknown): string => createHash("sha1").update(JSON.stringify(v)).digest("hex").slice(0, 12);
/** A field's name without the item type number Jama adds to custom fields ("priority$24"). */
const bare = (name: string): string => name.replace(/\$\d+$/, "");

/** "verification_method$24" to "Verification method", for when Jama won't give the field's label. */
export function prettyFieldName(name: string): string {
  const words = bare(name)
    .replace(/[_-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim()
    .toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : name;
}

/** What kind of picture these bytes are, from their first bytes (Jama's file route calls everything "octet-stream"). */
export function sniffImage(b: Buffer): string | null {
  if (b.length >= 8 && b.readUInt32BE(0) === 0x89504e47) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  const tag = b.subarray(0, 4).toString("latin1");
  if (tag === "GIF8") return "image/gif";
  if (tag === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return "image/bmp";
  const head = b.subarray(0, 1024).toString("utf8").replace(/^\uFEFF/, "").trimStart().toLowerCase();
  if (head.startsWith("<svg") || ((head.startsWith("<?xml") || head.startsWith("<!--") || head.startsWith("<!doctype svg")) && head.includes("<svg"))) return "image/svg+xml";
  return null;
}

/** What's kept for one Jama site: in memory, and in `dir` when there is one. */
class Store {
  readonly dir: string | null;
  meta: Meta = emptyMeta();
  private readonly mem = new Map<number, Entry>();
  /** Roughly how big each item in memory is (its view as JSON), and the view that was measured. */
  private readonly sizes = new Map<number, number>();
  private readonly measured = new Map<number, JamaViewDto | undefined>();
  private bytes = 0;
  private readonly loading = new Map<number, Promise<Entry>>();
  private readonly dirty = new Set<number>();
  /** Items whose files are being removed: not read back from disk meanwhile. */
  private readonly gone = new Set<number>();
  private metaDirty = false;
  private metaRead: Promise<void> | null = null;
  private aliases = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writing: Promise<void> = Promise.resolve();
  private written = PRUNE_EVERY; // so the first write looks the folder over
  /** Nothing more is to be written (the address changed, or keeping on disk was switched off). */
  private closed = false;

  constructor(dir: string | null) {
    this.dir = dir;
  }

  /** The file an item is kept in. Only ever a whole number in its name, whatever Jama sent. */
  private file(id: number): string | null {
    return this.dir && isItemNumber(id) ? path.join(this.dir, `i${id}.json`) : null;
  }

  private async read<T>(file: string | null): Promise<T | null> {
    if (!file || this.closed) return null;
    try {
      const body = JSON.parse(await fs.promises.readFile(file, "utf8")) as { v?: number; data?: T };
      return body.v === FORMAT && body.data ? body.data : null;
    } catch {
      return null; // not kept, or half-written: read it from Jama again
    }
  }

  /** The names kept from last time (once). */
  ready(): Promise<void> {
    this.metaRead ??= this.read<Meta>(this.dir && path.join(this.dir, "meta.json")).then((m) => {
      if (m) this.meta = { ...emptyMeta(), ...m };
      this.aliases = Object.keys(this.meta.alias).length;
    });
    return this.metaRead;
  }

  /** What's kept for an item (empty when nothing is). The most recently used stay in memory. */
  entry(id: number): Promise<Entry> {
    const hit = this.mem.get(id);
    if (hit) {
      this.mem.delete(id);
      this.mem.set(id, hit);
      return Promise.resolve(hit);
    }
    let p = this.loading.get(id);
    if (!p) {
      p = this.read<Entry>(this.gone.has(id) ? null : this.file(id))
        .then((e) => {
          const entry: Entry = e && typeof e.lists === "object" ? e : { lists: {} };
          this.mem.set(id, entry);
          this.sized(id, entry);
          return entry;
        })
        .finally(() => this.loading.delete(id));
      this.loading.set(id, p);
    }
    return p;
  }

  /** Note how big an item is now, and let the least recently used go until memory is within its limits. */
  private sized(id: number, entry: Entry): void {
    // Measured again only when the view itself is a new one: a list arriving doesn't re-measure megabytes of text.
    if (this.measured.get(id) !== entry.view || !this.sizes.has(id)) {
      const size = entry.view ? JSON.stringify(entry.view).length : 0;
      this.bytes += size - (this.sizes.get(id) ?? 0);
      this.sizes.set(id, size);
      this.measured.set(id, entry.view);
    }
    for (const old of this.mem.keys()) {
      if (this.mem.size <= MAX_ENTRIES && this.bytes <= MAX_MEMORY_BYTES) break;
      // Not the one just used, and not one that's waiting to be written.
      if (old === id || this.dirty.has(old)) continue;
      this.forget(old);
    }
  }

  private forget(id: number): void {
    this.mem.delete(id);
    this.bytes -= this.sizes.get(id) ?? 0;
    this.sizes.delete(id);
    this.measured.delete(id);
  }

  /** An item changed: counted, and written a little later. */
  changed(id: number): void {
    const entry = this.mem.get(id);
    if (entry) this.sized(id, entry);
    if (!this.dir || this.closed) return;
    this.dirty.add(id);
    this.soon();
  }

  metaChanged(): void {
    if (!this.dir || this.closed) return;
    this.metaDirty = true;
    this.soon();
  }

  /** A document key now known to be this item's. */
  aliased(key: string, id: number): void {
    const a = this.meta.alias;
    if (a[key] === id) return;
    if (!(key in a)) this.aliases++;
    a[key] = id;
    // Trimmed a batch at a time, so the whole map isn't walked for every row of every list.
    if (this.aliases > MAX_ALIASES + 500) {
      for (const k of Object.keys(a).slice(0, this.aliases - MAX_ALIASES)) delete a[k];
      this.aliases = MAX_ALIASES;
    }
    this.metaChanged();
  }

  unaliased(key: string): void {
    if (!(key in this.meta.alias)) return;
    delete this.meta.alias[key];
    this.aliases--;
    this.metaChanged();
  }

  /** Jama no longer has this item: nothing of it is kept, in memory or on disk. */
  drop(id: number): void {
    this.forget(id);
    this.dirty.delete(id);
    const file = this.file(id);
    if (!file || this.closed) return;
    this.gone.add(id);
    this.writing = this.writing
      .then(() => fs.promises.rm(file, { force: true }))
      .catch(() => undefined)
      .then(() => void this.gone.delete(id));
  }

  private soon(): void {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, WRITE_DELAY_MS);
    this.timer.unref?.();
  }

  /** Write what changed (also called by tests, and before a store is closed). */
  flush(): Promise<void> {
    this.writing = this.writing.then(() => this.write()).catch(() => undefined);
    return this.writing;
  }

  /**
   * Stop: from now on nothing is read from or written to the folder, whatever is still on its way
   * from Jama. `keep`: write what's waiting first. Resolves once no write is under way, so the
   * folder can then be removed and stay removed.
   */
  async close(keep: boolean): Promise<void> {
    if (keep && !this.closed) await this.flush();
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.dirty.clear();
    this.metaDirty = false;
    await this.writing;
  }

  private async write(): Promise<void> {
    const dir = this.dir;
    if (!dir || this.closed || (!this.dirty.size && !this.metaDirty)) return;
    const ids = [...this.dirty];
    const meta = this.metaDirty;
    this.dirty.clear();
    this.metaDirty = false;
    try {
      await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
      const put = async (file: string, data: unknown): Promise<void> => {
        if (this.closed) return;
        const tmp = `${file}.${process.pid}.tmp`;
        await fs.promises.writeFile(tmp, JSON.stringify({ v: FORMAT, data }), { mode: 0o600 });
        // Closed while that was being written: it isn't to be left behind.
        if (this.closed) return void (await fs.promises.rm(tmp, { force: true }));
        await fs.promises.rename(tmp, file);
        this.written++;
      };
      for (const id of ids) {
        const e = this.mem.get(id);
        const file = this.file(id);
        if (e && file) await put(file, e);
      }
      if (meta) await put(path.join(dir, "meta.json"), this.meta);
      if (this.written >= PRUNE_EVERY && !this.closed) {
        this.written = 0;
        await this.prune(dir);
      }
    } catch (err) {
      // A full or read-only disk: the reader still works from memory.
      warn("cache", err);
    }
  }

  /** Keep the folder to the items most recently read, and clear out anything half-written that was left behind. */
  private async prune(dir: string): Promise<void> {
    const all = await fs.promises.readdir(dir);
    const stale = Date.now() - 60_000;
    for (const n of all) {
      if (!n.endsWith(".tmp")) continue;
      const at = (await fs.promises.stat(path.join(dir, n)).catch(() => null))?.mtimeMs ?? Infinity;
      if (at < stale) await fs.promises.rm(path.join(dir, n), { force: true });
    }
    const names = all.filter((n) => /^i\d+\.json$/.test(n));
    if (names.length <= MAX_FILES) return;
    const aged = await Promise.all(names.map(async (n) => ({ n, at: (await fs.promises.stat(path.join(dir, n)).catch(() => null))?.mtimeMs ?? 0 })));
    aged.sort((a, b) => a.at - b.at);
    for (const { n } of aged.slice(0, names.length - Math.floor(MAX_FILES * 0.75))) await fs.promises.rm(path.join(dir, n), { force: true });
  }
}

const warned = new Map<string, number>();
/** A line in the event log, at most once every ten minutes for the same thing. */
function warn(what: string, err: unknown): void {
  const message = `${what}: ${err instanceof Error ? err.message : String(err)}`;
  const last = warned.get(message) ?? 0;
  if (Date.now() - last < 10 * 60_000) return;
  if (warned.size > 200) warned.clear();
  warned.set(message, Date.now());
  log("jama", message);
}

/** Reading one Jama site. A change of address (or of where things are kept) starts a new one. */
class Session {
  readonly site: string;
  readonly store: Store;
  private readonly client: JamaClient;
  private readonly now: () => number;
  private readonly inflight = new Map<string, Promise<unknown>>();
  private readonly failed = new Map<string, { at: number; err: Error }>();
  /** Every item seen: its row and what it sits under. */
  private readonly nodes = new Map<number, { row: JamaRowDto; parent: number | null; at: number }>();
  private readonly searches = new Map<string, JamaListDto>();
  /** The list of projects, and projects' top levels (a project's number isn't an item's: these aren't kept with the items). */
  private readonly tops = new Map<string, JamaListDto>();
  /** Kinds of request this Jama has refused to answer with linked things alongside (`include=`): asked plainly from then on. */
  private readonly plain = new Set<string>();
  private readonly freshMs: number;

  constructor(client: JamaClient, site: string, dir: string | null, now: () => number, freshMs: number) {
    this.client = client;
    this.site = site;
    this.store = new Store(dir);
    this.now = now;
    this.freshMs = freshMs;
  }

  /** Stop keeping (see Store.close). */
  close(keep: boolean): Promise<void> {
    return this.store.close(keep);
  }

  /** GET from this session's own Jama. If the settings have moved to another address meanwhile, the request fails rather than file one site's answer as the other's. */
  private get<T>(pathAndQuery: string): Promise<T> {
    return this.client.get<T>(pathAndQuery, this.site);
  }

  /**
   * GET with the things the answer points at alongside (`include=`). A Jama that refuses those (400)
   * is asked again plainly, and plainly from then on for this kind of request, but only if the plain
   * request works: a 400 for some other reason changes nothing.
   */
  private async getWith<T>(kind: string, pathAndQuery: string, includes: readonly string[]): Promise<T> {
    if (!includes.length || this.plain.has(kind)) return this.get<T>(pathAndQuery);
    try {
      return await this.get<T>(`${pathAndQuery}${pathAndQuery.includes("?") ? "&" : "?"}${includes.map((i) => `include=${i}`).join("&")}`);
    } catch (err) {
      if (!(err instanceof JamaError) || err.jama !== 400) throw err;
      const answer = await this.get<T>(pathAndQuery);
      this.plain.add(kind);
      warn(`${kind}: this Jama gives nothing alongside (include)`, err);
      return answer;
    }
  }

  /** One request for the same thing at a time; a refusal is remembered for a few minutes. */
  private once<T>(key: string, run: () => Promise<T>, remember = false): Promise<T> {
    const bad = remember ? this.failed.get(key) : undefined;
    if (bad && this.now() - bad.at < FAILED_MS) return Promise.reject(bad.err);
    let p = this.inflight.get(key) as Promise<T> | undefined;
    if (!p) {
      p = run()
        .catch((err: Error) => {
          // Only what Jama itself refused: a dropped connection is worth trying again at once.
          if (remember && err instanceof JamaError && err.jama !== null && err.jama !== 429) {
            if (this.failed.size > 500) this.failed.clear();
            this.failed.set(key, { at: this.now(), err });
          }
          throw err;
        })
        .finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    return p;
  }

  private fresh<T>(hit: Timed<T> | null | undefined, ms: number): hit is Timed<T> {
    return !!hit && this.now() - hit.at < ms;
  }

  // --- names that rarely change ------------------------------------------------------

  private async type(id: number): Promise<TypeDef> {
    const hit = this.store.meta.types[id];
    if (this.fresh(hit, META_MS)) return hit.v;
    return this.once(
      `type:${id}`,
      async () => {
        const raw = (await this.get<JamaEnvelope<RawType>>(`/rest/v1/itemtypes/${id}`)).data ?? {};
        const v: TypeDef = {
          display: str(raw.display),
          fields: (raw.fields ?? [])
            .filter((f) => typeof f.name === "string" && f.name)
            .map((f) => ({ name: bare(f.name!), label: str(f.label), type: str(f.fieldType).toUpperCase(), ...(typeof f.pickList === "number" ? { pickList: f.pickList } : {}), ...(f.textType ? { textType: String(f.textType).toUpperCase() } : {}) })),
        };
        this.store.meta.types[id] = { at: this.now(), v };
        this.store.metaChanged();
        return v;
      },
      true,
    );
  }

  private async typeName(id: number | undefined, linked?: Linked): Promise<string> {
    if (id === undefined) return "";
    const given = linked?.itemtypes?.[String(id)]?.display;
    if (given) return given;
    const kept = this.store.meta.types[id];
    if (kept) return kept.v.display; // a day-old name is still its name
    try {
      return (await this.type(id)).display;
    } catch (err) {
      warn(`item type ${id}`, err);
      return "";
    }
  }

  private async named(kind: "users" | "releases" | "projects" | "option", id: number, load: () => Promise<string>): Promise<string> {
    const kept = this.store.meta[kind];
    const hit = kept[id];
    if (this.fresh(hit, META_MS)) return hit.v;
    return this.once(
      `${kind}:${id}`,
      async () => {
        const v = await load();
        kept[id] = { at: this.now(), v };
        this.store.metaChanged();
        return v;
      },
      true,
    );
  }

  private keep(kind: "users" | "projects", id: number, v: string): void {
    if (!v || this.store.meta[kind][id]?.v === v) return;
    this.store.meta[kind][id] = { at: this.now(), v };
    this.store.metaChanged();
  }

  private user(id: number, linked?: Linked): Promise<string> {
    const nameOf = (u: { firstName?: string; lastName?: string; username?: string } | undefined) => [str(u?.firstName), str(u?.lastName)].filter(Boolean).join(" ") || str(u?.username);
    const given = nameOf(linked?.users?.[String(id)]);
    if (given) {
      this.keep("users", id, given);
      return Promise.resolve(given);
    }
    return this.named("users", id, async () => nameOf((await this.get<JamaEnvelope<{ firstName?: string; lastName?: string; username?: string }>>(`/rest/v1/users/${id}`)).data));
  }

  private project(id: number, linked?: Linked): Promise<string> {
    const given = projectName(linked?.projects?.[String(id)]);
    if (given) {
      this.keep("projects", id, given);
      return Promise.resolve(given);
    }
    return this.named("projects", id, async () => projectName((await this.get<JamaEnvelope<RawProject>>(`/rest/v1/projects/${id}`)).data));
  }

  private release(id: number): Promise<string> {
    return this.named("releases", id, async () => str((await this.get<JamaEnvelope<{ name?: string }>>(`/rest/v1/releases/${id}`)).data?.name));
  }

  /** Every option of a pick list, by id (one request for the list rather than one per value). */
  private async options(pickList: number): Promise<Record<string, string>> {
    const hit = this.store.meta.options[pickList];
    if (this.fresh(hit, META_MS)) return hit.v;
    return this.once(
      `options:${pickList}`,
      async () => {
        const v: Record<string, string> = {};
        for (let startAt = 0, pages = 0; pages < 10; pages++) {
          const body = await this.get<JamaEnvelope<{ id?: number; name?: string }[]>>(`/rest/v1/picklists/${pickList}/options?startAt=${startAt}&maxResults=${JAMA_PAGE}`);
          const data = body.data ?? [];
          for (const o of data) if (typeof o.id === "number") v[o.id] = str(o.name);
          startAt += data.length;
          if (!data.length || startAt >= (body.meta?.pageInfo?.totalResults ?? 0)) break;
        }
        this.store.meta.options[pickList] = { at: this.now(), v };
        this.store.metaChanged();
        return v;
      },
      true,
    );
  }

  private async option(pickList: number | undefined, id: number): Promise<string> {
    if (pickList !== undefined) {
      const name = (await this.options(pickList).catch(() => null))?.[id];
      if (name) return name;
    }
    // An option no longer in its list (archived), or a list Jama wouldn't give.
    const name = await this.named("option", id, async () => str((await this.get<JamaEnvelope<{ name?: string }>>(`/rest/v1/picklistoptions/${id}`)).data?.name));
    if (!name) throw new JamaError("Jama gave no name for that option.");
    return name;
  }

  private async relTypes(): Promise<Record<string, string>> {
    const hit = this.store.meta.relTypes;
    if (this.fresh(hit, META_MS)) return hit.v;
    return this.once(
      "reltypes",
      async () => {
        const v: Record<string, string> = {};
        const body = await this.get<JamaEnvelope<{ id?: number; name?: string }[]>>(`/rest/v1/relationshiptypes?maxResults=${JAMA_PAGE}`);
        for (const t of body.data ?? []) if (typeof t.id === "number") v[t.id] = str(t.name);
        this.store.meta.relTypes = { at: this.now(), v };
        this.store.metaChanged();
        return v;
      },
      true,
    );
  }

  // --- items ---------------------------------------------------------------------------

  private async row(raw: RawItem, linked?: Linked): Promise<JamaRowDto> {
    const f = raw.fields ?? {};
    const row: JamaRowDto = {
      jamaId: raw.id,
      documentKey: raw.documentKey ?? str(f.documentKey),
      globalId: raw.globalId ?? str(f.globalId),
      name: str(f.name) || "(no name)",
      type: await this.typeName(raw.itemType, linked),
    };
    if (raw.childItemType !== undefined) row.container = true;
    this.see(raw, row);
    return row;
  }

  private see(raw: RawItem, row: JamaRowDto, parent?: number | null): void {
    const at = parent !== undefined ? parent : typeof raw.location?.parent?.item === "number" ? raw.location.parent.item : raw.location?.parent ? null : undefined;
    const had = this.nodes.get(raw.id);
    this.nodes.delete(raw.id);
    if (this.nodes.size >= MAX_NODES) this.nodes.delete(this.nodes.keys().next().value!);
    // A list of linked items may not say where each sits: keep what was known.
    this.nodes.set(raw.id, { row, parent: at !== undefined ? at : (had?.parent ?? null), at: at !== undefined ? this.now() : (had?.at ?? 0) });
    this.alias(row);
  }

  /**
   * A document key names one item, so which item it is can be remembered. A Global ID can't be: items
   * synchronised between projects share one, so it is looked up each time (Jama's first match, as the
   * hover card shows) rather than pointing at whichever of them was seen last.
   */
  private alias(row: { jamaId: number; documentKey: string }): void {
    if (row.documentKey) this.store.aliased(row.documentKey, row.jamaId);
  }

  private raw(id: number): Promise<{ raw: RawItem; linked: Linked }> {
    return this.once(`raw:${id}`, async () => {
      let body: JamaEnvelope<RawItem>;
      try {
        body = await this.getWith<JamaEnvelope<RawItem>>("item", `/rest/v1/abstractitems/${id}`, ["data.itemType", "data.project", "data.createdBy", "data.modifiedBy"]);
      } catch (err) {
        if (err instanceof JamaError && err.jama === 404) throw new JamaError(`Jama has no item numbered ${id} (it may have been deleted).`, 404, 404);
        throw err;
      }
      if (!body.data || !isItemNumber(body.data.id)) throw new JamaError("Jama's answer had no item in it.");
      return { raw: body.data, linked: body.linked ?? {} };
    });
  }

  async view(ref: string, fresh: boolean): Promise<JamaViewDto> {
    await this.store.ready();
    ref = ref.trim();
    let id: number | null = /^\d{1,12}$/.test(ref) ? Number(ref) : null;
    let found: { raw: RawItem; linked: Linked } | null = null;
    let byAlias = false;
    if (id === null) {
      if (!isJamaId(ref)) throw new JamaError("That isn't a Jama ID.", 400);
      id = ref.startsWith("GID-") ? null : (this.store.meta.alias[ref] ?? null);
      byAlias = id !== null;
      if (id === null) {
        found = await this.once(`find:${ref}`, () => this.client.find(ref, this.site));
        if (!found) throw new JamaError(`Jama has no item ${ref}.`, 404);
        id = found.raw.id;
      }
    }
    const entry = await this.store.entry(id);
    // The ID may have been given to another item since (rare: a key reused after a delete).
    const matches = !byAlias || !entry.view || entry.view.documentKey === ref || entry.view.globalId === ref;
    if (entry.view && !fresh && !found && matches) return { ...entry.view, stale: this.now() - entry.view.fetched > this.freshMs };
    const item = id;
    try {
      return await this.once(`view:${item}`, async () => {
        const got = found ?? (await this.raw(item));
        const ids = [got.raw.documentKey ?? str(got.raw.fields?.documentKey), got.raw.globalId ?? str(got.raw.fields?.globalId)];
        if (byAlias && !ids.includes(ref)) throw new JamaError("That ID belongs to another item now.", 404, 404);
        const view = await this.build(got.raw, got.linked);
        entry.view = view;
        this.store.changed(item);
        return view;
      });
    } catch (err) {
      if (!(err instanceof JamaError) || err.jama !== 404) throw err;
      // Jama has no such item any more: what was kept of it goes, so it isn't shown again as if it were there.
      this.store.drop(item);
      this.nodes.delete(item);
      if (!byAlias) throw err;
      // What the ID used to point at is gone: look the ID up again (and not in what a lookup a moment ago said).
      this.store.unaliased(ref);
      this.client.forget(ref);
      return this.view(ref, fresh);
    }
  }

  private async build(raw: RawItem, linked: Linked): Promise<JamaViewDto> {
    const f = raw.fields ?? {};
    const problems = new Set<string>();
    const typeId = raw.itemType;
    let def: TypeDef | null = null;
    if (typeId !== undefined) {
      def = await this.type(typeId).catch((err: unknown) => {
        warn(`item type ${typeId}`, err);
        problems.add("Jama wouldn't give this item type's field names, so only some fields are shown.");
        return null;
      });
    }
    const keyOf = new Map(Object.keys(f).map((k) => [bare(k), k]));
    const shown = new Set(["name", "description", "documentKey", "globalId"]);
    let status = "";
    const fields: (JamaFieldDto | null)[] = [];
    if (def) {
      const jobs = def.fields
        .filter((fd) => !shown.has(fd.name) && keyOf.has(fd.name))
        .map(async (fd): Promise<JamaFieldDto | null> => {
          try {
            const field = await this.field(fd, f[keyOf.get(fd.name)!]);
            if (field && fd.name.toLowerCase() === "status" && field.kind === "text") {
              status = field.value;
              return null;
            }
            return field;
          } catch (err) {
            warn(`field ${fd.name}`, err);
            problems.add("Some fields couldn't be read from Jama.");
            return null;
          }
        });
      fields.push(...(await Promise.all(jobs)));
    } else {
      // No field names: the words and rich text that are there, under tidied-up names.
      for (const [name, key] of keyOf) {
        const v = f[key];
        if (shown.has(name) || typeof v !== "string" || !v.trim()) continue;
        fields.push(this.words(prettyFieldName(name), v, false));
      }
    }
    const person = async (id: number | undefined): Promise<string> => {
      if (typeof id !== "number") return "";
      return this.user(id, linked).catch((err: unknown) => (warn(`user ${id}`, err), ""));
    };
    const [type, project, createdBy, modifiedBy] = await Promise.all([
      def?.display ? def.display : this.typeName(typeId, linked),
      typeof raw.project === "number" ? this.project(raw.project, linked).catch((err: unknown) => (warn(`project ${raw.project}`, err), "")) : "",
      person(raw.createdBy),
      person(raw.modifiedBy),
    ]);
    const row: JamaRowDto = {
      jamaId: raw.id,
      documentKey: raw.documentKey ?? str(f.documentKey),
      globalId: raw.globalId ?? str(f.globalId),
      name: str(f.name) || "(no name)",
      type,
      ...(raw.childItemType !== undefined ? { container: true } : {}),
    };
    this.see(raw, row);
    const body = {
      jamaId: row.jamaId,
      documentKey: row.documentKey,
      globalId: row.globalId,
      name: row.name,
      type,
      container: raw.childItemType !== undefined,
      project,
      status,
      description: parseRich(str(f.description), this.site),
      fields: fields.filter((x): x is JamaFieldDto => x !== null),
      created: raw.createdDate ?? null,
      createdBy,
      modified: raw.modifiedDate ?? null,
      modifiedBy,
      locked: raw.lock?.locked === true,
      projectId: isItemNumber(raw.project) ? raw.project : null,
      parentId: typeof raw.location?.parent?.item === "number" ? raw.location.parent.item : null,
      url: itemUrl(this.site, raw),
      problems: [...problems],
    };
    return { ...body, fetched: this.now(), hash: hashOf(body) };
  }

  /** Words or rich text, whichever the value turns out to be. */
  private words(label: string, v: string, rich: boolean): JamaFieldDto | null {
    if (rich || /<\/?[a-z][^>]*>/i.test(v)) {
      const tree = parseRich(v, this.site);
      return richEmpty(tree) ? null : { label, kind: "rich", value: richText(tree, 300), rich: tree };
    }
    const value = v.trim();
    return value ? { label, kind: "text", value } : null;
  }

  private async field(fd: TypeDef["fields"][number], v: unknown): Promise<JamaFieldDto | null> {
    if (v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length)) return null;
    const label = fd.label || prettyFieldName(fd.name);
    const text = (value: string): JamaFieldDto | null => (value ? { label, kind: "text", value } : null);
    switch (fd.type) {
      case "LOOKUP":
        return typeof v === "number" ? text(await this.option(fd.pickList, v)) : typeof v === "string" ? text(v) : null;
      case "MULTI_LOOKUP": {
        const ids = Array.isArray(v) ? v.filter((n): n is number => typeof n === "number") : [];
        return text((await Promise.all(ids.map((n) => this.option(fd.pickList, n)))).filter(Boolean).join(", "));
      }
      case "USER":
        return typeof v === "number" ? text(await this.user(v)) : null;
      case "RELEASE":
        return typeof v === "number" ? text(await this.release(v)) : null;
      case "PROJECT":
        return typeof v === "number" ? text(await this.project(v)) : null;
      case "BOOLEAN":
        return typeof v === "boolean" ? text(v ? "Yes" : "No") : null;
      case "DATE":
        return typeof v === "string" ? { label, kind: "date", value: v } : null;
      case "URL_STRING": {
        if (typeof v !== "string") return null;
        const url = safeUrl(v, "", ["http:", "https:"]);
        return url ? { label, kind: "link", value: url } : text(v.trim());
      }
      case "STEPS":
      case "TEST_CASE_STEPS":
        return this.steps(label, v);
      case "INTEGER":
      case "FLOAT":
      case "CALCULATED":
      case "ROLLUP":
      case "TIME":
        return typeof v === "number" || typeof v === "string" ? text(String(v)) : null;
      default:
        // STRING, TEXT, and kinds this doesn't know: words are shown, numbers (ids of something) aren't.
        return typeof v === "string" ? this.words(label, v, fd.textType === "RICHTEXT") : null;
    }
  }

  /** A test case's steps as a table. */
  private steps(label: string, v: unknown): JamaFieldDto | null {
    const list = Array.isArray(v) ? v.filter((s): s is Record<string, unknown> => !!s && typeof s === "object") : [];
    if (!list.length) return null;
    const cell = (t: "th" | "td", c: JamaRich[]): JamaRich => ({ t, c });
    const part = (s: Record<string, unknown>, key: string): JamaRich[] => parseRich(str(s[key]), this.site);
    const notes = list.some((s) => !richEmpty(part(s, "notes")));
    const rows: JamaRich[] = [{ t: "tr", c: [cell("th", ["#"]), cell("th", ["Action"]), cell("th", ["Expected result"]), ...(notes ? [cell("th", ["Notes"])] : [])] }];
    list.forEach((s, i) => rows.push({ t: "tr", c: [cell("td", [String(i + 1)]), cell("td", part(s, "action")), cell("td", part(s, "expectedResult")), ...(notes ? [cell("td", part(s, "notes"))] : [])] }));
    const rich: JamaRich[] = [{ t: "table", c: rows }];
    return { label, kind: "rich", value: `${list.length} step${list.length === 1 ? "" : "s"}`, rich };
  }

  // --- lists ---------------------------------------------------------------------------

  /** Every project, by name (folders of projects aren't listed themselves: each project says which it is in). */
  private async projects(): Promise<{ items: JamaRowDto[]; total: number }> {
    const all: RawProject[] = [];
    for (let startAt = 0, pages = 0; pages < 20; pages++) {
      const body = await this.get<JamaEnvelope<RawProject[]>>(`/rest/v1/projects?startAt=${startAt}&maxResults=${JAMA_PAGE}`);
      const data = Array.isArray(body.data) ? body.data : [];
      all.push(...data.filter((p) => p && isItemNumber(p.id)));
      startAt += data.length;
      if (!data.length || startAt >= (body.meta?.pageInfo?.totalResults ?? 0)) break;
    }
    const names = new Map(all.map((p) => [p.id!, projectName(p) || str(p.projectKey) || `Project ${p.id}`]));
    const items = all
      .filter((p) => p.isFolder !== true)
      .map((p): JamaRowDto => {
        const name = names.get(p.id!)!;
        this.keep("projects", p.id!, name);
        const folder = isItemNumber(p.parent) ? names.get(p.parent) : undefined;
        return { jamaId: p.id!, documentKey: str(p.projectKey) || str(p.fields?.projectKey), globalId: "", name, type: "Project", isProject: true, ...(folder ? { project: folder } : {}) };
      })
      .sort((a, b) => (a.project ?? "").localeCompare(b.project ?? "") || a.name.localeCompare(b.name));
    return { items, total: items.length };
  }

  /** The top level of a project: its sets and components (and any items that sit at the top). */
  private async roots(project: number, startAt: number): Promise<{ items: JamaRowDto[]; total: number }> {
    const got = await this.page<RawItem>("roots", `/rest/v1/items?project=${project}&rootOnly=true`, startAt, ["data.itemType"]);
    const items: JamaRowDto[] = [];
    for (const raw of got.data) {
      if (!isItemNumber(raw?.id)) continue;
      const row = await this.row(raw, got.linked);
      this.see(raw, row, null);
      items.push(row);
    }
    return { items, total: got.total };
  }

  /** The projects, or a project's top level: kept in memory like the other lists, but by themselves. */
  private async top(id: number, kind: "projects" | "roots", startAt: number, fresh: boolean): Promise<JamaListDto> {
    const key = kind === "projects" ? "projects" : `roots:${id}:${startAt}`;
    const had = this.tops.get(key);
    if (had && !fresh) return { ...had, stale: this.now() - had.fetched > this.freshMs * LIST_FRESH };
    return this.once(`top:${key}`, async () => {
      const got = kind === "projects" ? await this.projects() : await this.roots(id, startAt);
      const dto: JamaListDto = { ...got, startAt: kind === "projects" ? 0 : startAt, fetched: this.now(), hash: hashOf(got) };
      this.tops.delete(key);
      if (this.tops.size >= 200) this.tops.delete(this.tops.keys().next().value!);
      this.tops.set(key, dto);
      return dto;
    });
  }

  async list(id: number, kind: JamaListKind, startAt: number, fresh: boolean): Promise<JamaListDto> {
    await this.store.ready();
    if (kind === "projects" || kind === "roots") return this.top(id, kind, startAt, fresh);
    const key = kind === "path" ? "path" : `${kind}:${startAt}`;
    const entry = await this.store.entry(id);
    const had = entry.lists[key];
    if (had && !fresh) return { ...had, stale: this.now() - had.fetched > this.freshMs * LIST_FRESH };
    return this.once(`list:${id}:${key}`, async () => {
      const got = kind === "path" ? await this.path(id) : kind === "children" ? await this.children(id, startAt) : await this.related(id, kind, startAt);
      const dto: JamaListDto = { ...got, startAt: kind === "path" ? 0 : startAt, fetched: this.now(), hash: hashOf(got) };
      entry.lists[key] = dto;
      this.store.changed(id);
      return dto;
    });
  }

  private async node(id: number): Promise<{ row: JamaRowDto; parent: number | null }> {
    const hit = this.nodes.get(id);
    if (hit && this.now() - hit.at < NODE_MS) return hit;
    const { raw, linked } = await this.raw(id);
    await this.row(raw, linked);
    return this.nodes.get(id)!;
  }

  /** From the top of the project down to the item's parent. */
  private async path(id: number): Promise<{ items: JamaRowDto[]; total: number }> {
    const items: JamaRowDto[] = [];
    const seen = new Set<number>([id]);
    let at = (await this.node(id)).parent;
    while (at !== null && !seen.has(at) && items.length < MAX_DEPTH) {
      seen.add(at);
      let n: { row: JamaRowDto; parent: number | null };
      try {
        n = await this.node(at);
      } catch (err) {
        // A folder this API client may not read: the way down starts below it.
        warn(`parent ${at}`, err);
        break;
      }
      items.unshift(n.row);
      at = n.parent;
    }
    return { items, total: items.length };
  }

  private async page<T>(kind: string, route: string, startAt: number, include: readonly string[]): Promise<{ data: T[]; linked: Linked; total: number }> {
    const body = await this.getWith<JamaEnvelope<T[]>>(kind, `${route}${route.includes("?") ? "&" : "?"}startAt=${startAt}&maxResults=${JAMA_PAGE}`, include);
    const data = Array.isArray(body.data) ? body.data : [];
    return { data, linked: body.linked ?? {}, total: Math.max(body.meta?.pageInfo?.totalResults ?? 0, startAt + data.length) };
  }

  private async children(id: number, startAt: number): Promise<{ items: JamaRowDto[]; total: number }> {
    let got: { data: RawItem[]; linked: Linked; total: number };
    try {
      got = await this.page<RawItem>("children", `/rest/v1/items/${id}/children`, startAt, ["data.itemType"]);
    } catch (err) {
      // Not something that can hold items (a test run, say).
      if (err instanceof JamaError && err.jama === 404) return { items: [], total: 0 };
      throw err;
    }
    const items: JamaRowDto[] = [];
    for (const raw of got.data) {
      if (!isItemNumber(raw?.id)) continue;
      const row = await this.row(raw, got.linked);
      this.see(raw, row, id);
      items.push(row);
    }
    return { items, total: got.total };
  }

  /** What an item traces up to or down to, with each link's kind and whether Jama marks it suspect. */
  private async related(id: number, kind: "upstream" | "downstream", startAt: number): Promise<{ items: JamaRowDto[]; total: number }> {
    const base = `/rest/v1/items/${id}/${kind}`;
    let rels: { data: RawRelationship[]; linked: Linked; total: number } | null = null;
    try {
      rels = await this.page<RawRelationship>("relationships", `${base}relationships`, startAt, ["data.fromItem", "data.toItem", "data.relationshipType"]);
    } catch (err) {
      if (err instanceof JamaError && err.jama === 404) return { items: [], total: 0 };
      warn(`${kind} relationships of ${id}`, err);
    }
    if (rels && !rels.data.length) return { items: [], total: rels.total };

    const other = (r: RawRelationship) => (kind === "upstream" ? r.fromItem : r.toItem);
    const raws = new Map<number, RawItem>();
    let linked: Linked = rels?.linked ?? {};
    for (const item of Object.values(linked.items ?? {})) if (item && isItemNumber(item.id)) raws.set(item.id, item);
    const wanted = rels ? rels.data.map(other).filter(isItemNumber) : [];
    let total = rels?.total ?? 0;
    if (!rels || wanted.some((n) => !raws.has(n))) {
      // The items themselves, when the relationships didn't bring them (or couldn't be read).
      try {
        const items = await this.page<RawItem>("related", `${base}related`, startAt, ["data.itemType"]);
        for (const raw of items.data) if (isItemNumber(raw?.id)) raws.set(raw.id, raw);
        linked = { ...linked, itemtypes: { ...linked.itemtypes, ...items.linked.itemtypes } };
        if (!rels) total = items.total;
      } catch (err) {
        // Neither way of asking worked: that is a failure. With the relationships in hand it isn't: the items are read one by one below.
        if (!rels) throw err;
        warn(`${kind} items of ${id}`, err);
      }
    }
    // Still without some (the two routes needn't page alike): those are read by themselves.
    await Promise.all(
      wanted
        .filter((n) => !raws.has(n))
        .map(async (n) => {
          const got = await this.raw(n).catch((err: unknown) => (warn(`linked item ${n}`, err), null));
          if (!got) return;
          raws.set(n, got.raw);
          linked = { ...linked, itemtypes: { ...linked.itemtypes, ...got.linked.itemtypes } };
        }),
    );
    let names = linked.relationshiptypes ? Object.fromEntries(Object.entries(linked.relationshiptypes).map(([k, t]) => [k, str(t?.name)])) : null;
    if (rels && !names && rels.data.some((r) => typeof r.relationshipType === "number")) {
      names = await this.relTypes().catch((err: unknown) => (warn("relationship types", err), null));
    }
    const out: JamaRowDto[] = [];
    const add = async (item: number, rel?: RawRelationship): Promise<void> => {
      const raw = raws.get(item);
      const row: JamaRowDto = raw ? { ...(await this.row(raw, linked)) } : { jamaId: item, documentKey: "", globalId: "", name: `Item ${item}`, type: "" };
      if (rel) {
        row.relation = typeof rel.relationshipType === "number" ? (names?.[rel.relationshipType] ?? "") : "";
        if (rel.suspect === true) row.suspect = true;
      }
      out.push(row);
    };
    if (rels) for (const r of rels.data) if (isItemNumber(other(r))) await add(other(r)!, r);
    if (!rels) for (const item of raws.keys()) await add(item);
    return { items: out, total };
  }

  async search(q: string, fresh: boolean): Promise<JamaListDto> {
    await this.store.ready();
    q = q.trim().replace(/\s+/g, " ").slice(0, 200);
    if (q.length < 2) throw new JamaError("Type at least two letters to search Jama.", 400);
    const hit = this.searches.get(q);
    if (hit && !fresh && this.now() - hit.fetched < SEARCH_MS) return hit;
    return this.once(`search:${q}`, async () => {
      const body = await this.getWith<JamaEnvelope<RawItem[]>>("search", `/rest/v1/abstractitems?contains=${encodeURIComponent(q)}&maxResults=${SEARCH_RESULTS}`, ["data.itemType", "data.project"]);
      const data = Array.isArray(body.data) ? body.data : [];
      const items: JamaRowDto[] = [];
      for (const raw of data) {
        if (!isItemNumber(raw?.id)) continue;
        const row: JamaRowDto = { ...(await this.row(raw, body.linked)) };
        const project = typeof raw.project === "number" ? await this.project(raw.project, body.linked).catch(() => "") : "";
        if (project) row.project = project;
        items.push(row);
      }
      const got = { items, total: Math.max(body.meta?.pageInfo?.totalResults ?? 0, items.length) };
      const dto: JamaListDto = { ...got, startAt: 0, fetched: this.now(), hash: hashOf(got) };
      if (this.searches.size >= 30) this.searches.delete(this.searches.keys().next().value!);
      this.searches.set(q, dto);
      return dto;
    });
  }
}

export class JamaReader {
  private readonly client: JamaClient;
  private readonly cacheDir: () => string | null;
  private readonly now: () => number;
  private readonly freshMs: number;
  private session: Session | null = null;

  /**
   * `cacheDir`: the folder to keep read items in (a folder per Jama site is made inside it), or null for
   * memory only. `freshMs`: how long a kept item is given without being marked stale (a minute; tests
   * make it short).
   */
  constructor(opts: { client: JamaClient; cacheDir: () => string | null; now?: () => number; freshMs?: number }) {
    this.client = opts.client;
    this.cacheDir = opts.cacheDir;
    this.now = opts.now ?? Date.now;
    this.freshMs = opts.freshMs ?? VIEW_FRESH_MS;
  }

  /** Are read items kept on this computer's disk (so pictures may be kept by the browser too)? */
  get onDisk(): boolean {
    return this.cacheDir() !== null;
  }

  private async use(): Promise<Session> {
    const site = await this.client.site();
    const base = this.cacheDir();
    const dir = base ? path.join(base, createHash("sha1").update(site).digest("hex").slice(0, 12)) : null;
    if (!this.session || this.session.site !== site || this.session.store.dir !== dir) {
      this.reset();
      this.session = new Session(this.client, site, dir, this.now, this.freshMs);
      // Only this site's items are kept: a former address's folder goes when another takes its place.
      if (base && dir) void JamaReader.others(base, dir);
    }
    return this.session;
  }

  private static async others(base: string, keep: string): Promise<void> {
    try {
      for (const name of await fs.promises.readdir(base)) {
        const dir = path.join(base, name);
        if (dir !== keep) await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 });
      }
    } catch (err) {
      warn("cache", err);
    }
  }

  /**
   * Settings changed (address, client, where things are kept): start again. The session that was
   * reading writes what it has (if things are still being kept) and then nothing more, whatever
   * answers are still on their way to it.
   */
  reset(): void {
    const old = this.session;
    this.session = null;
    if (old) void old.close(this.cacheDir() !== null).catch(() => undefined);
  }

  /**
   * Keeping on disk was switched off: everything kept there goes, for every Jama site, and stays
   * gone (the session that was writing is stopped first, and any write under way is waited for).
   */
  async clearDisk(dir: string): Promise<void> {
    const old = this.session;
    this.session = null;
    if (old) await old.close(false).catch(() => undefined);
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  /** A whole item by document key, Global ID, or Jama's own number. `fresh`: read it from Jama now. */
  async view(ref: string, fresh = false): Promise<JamaViewDto> {
    return (await this.use()).view(ref, fresh);
  }

  /**
   * The items around an item, the projects, or a project's top level (see JamaListKind): a page of
   * up to 50 from `startAt`. `id`: the item's number; the project's for "roots"; nothing for "projects".
   */
  async list(id: number, kind: JamaListKind, startAt = 0, fresh = false): Promise<JamaListDto> {
    if (kind === "projects") return (await this.use()).list(0, kind, 0, fresh);
    if (!isItemNumber(id)) throw new JamaError(kind === "roots" ? "That isn't a Jama project." : "That isn't a Jama item.", 400);
    if (!Number.isSafeInteger(startAt) || startAt < 0 || startAt > 100_000) throw new JamaError("startAt must be a whole number.", 400);
    return (await this.use()).list(id, kind, kind === "path" ? 0 : startAt, fresh);
  }

  /** Items whose text has these words. Kept a minute; `fresh` asks Jama again. */
  async search(q: string, fresh = false): Promise<JamaListDto> {
    return (await this.use()).search(q, fresh);
  }

  /** A picture from an item's text. Only from the Jama site itself, and only if it really is a picture. */
  async file(url: string): Promise<{ data: Buffer; mime: string }> {
    const site = (await this.use()).site;
    let origin = "";
    try {
      const u = new URL(url);
      origin = u.protocol === "http:" || u.protocol === "https:" ? u.origin : "";
    } catch {
      /* not an address */
    }
    if (!origin || origin !== new URL(site).origin) throw new JamaError("Only pictures on your Jama site can be shown.", 400);
    const got = await this.client.download(`/rest/v1/files?url=${encodeURIComponent(url)}`, MAX_FILE_BYTES, site);
    const mime = sniffImage(got.data);
    if (!mime) throw new JamaError("That file isn't a picture.", 415);
    return { data: got.data, mime };
  }

  /** Wait for what's been read to be written (tests). */
  async flush(): Promise<void> {
    await this.session?.store.flush();
  }


}
