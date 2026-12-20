// Jama hover previews: looks an ID up through Jama Connect's REST API with
// an API client (OAuth client credentials, works with SSO sites). The client
// ID is a setting; the secret lives only in the OS credential store
// (server/secrets.ts). Results are cached for a few minutes.
//
// Every request to Jama goes through here (the hover previews, and the Jama
// reader in server/jamareader.ts), so the limits live here too. Jama allows 10
// calls a second for a whole company's site, shared with everyone's tools, and
// queues a hundred more before it starts refusing. So:
// - at most four exchanges with Jama at once, each counted to the end of its
//   answer (the body too);
// - a first ten requests go at once (opening one item cold is about a dozen),
//   after that four a second;
// - when Jama says it's busy (429) nothing more is sent until the wait it asks
//   for is over, and requests then start again at the rate, not all together;
// - one sign-in at a time, shared by everything waiting for it.

import { parseRich, richText } from "../shared/jamarich.ts";
import type { JamaItemDto } from "../shared/types.ts";

export const JAMA_SECRET_KEY = "jama-client-secret";
const CACHE_MS = 5 * 60_000;
const CACHE_MAX = 500;
const FIND_MS = 60_000;
const TIMEOUT_MS = 10_000;
/** A picture may take longer than an answer. */
const DOWNLOAD_TIMEOUT_MS = 60_000;
/** Exchanges with Jama at once. */
const MAX_ACTIVE = 4;
/** Requests that may start at once after a quiet spell, and how many a second after that. */
const BURST = 10;
const RATE_PER_SECOND = 4;
/** After a 429 that names no wait: wait this long and try again, then this long, then give up. */
const RETRY_MS: readonly number[] = [1000, 2500];
/** A wait Jama asks for is kept to, up to this. A request waits out no more than MAX_WAIT_MS of it: longer, and it fails as busy at once. */
const PAUSE_MAX_MS = 120_000;
const MAX_WAIT_MS = 5000;

const ID = /^(?:[A-Z][A-Z0-9]{1,15}-[A-Z][A-Z0-9]{0,15}-\d{1,9}|GID-\d{1,12})$/;
/** A document key (PROJ-REQ-123) or a Global ID (GID-4567)? */
export function isJamaId(s: string): boolean {
  return ID.test(s);
}
/** Jama's own number for an item: a whole number, as it must be before it is used for anything (a file's name, say). */
export function isItemNumber(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0;
}

export class JamaError extends Error {
  /** What Notes answers its own page with. */
  readonly status: number;
  /** What Jama answered, when it did. */
  readonly jama: number | null;
  constructor(message: string, status = 502, jama: number | null = null) {
    super(message);
    this.status = status;
    this.jama = jama;
  }
}

export interface JamaCreds {
  url: string;
  clientId: string;
  secret: string | null;
}

/**
 * HTML from a rich-text field to a short plain-text snippet (the hover card's). Through the reader's
 * own parser, so the two read Jama's markup the same way: scripts and styles left out, and no more
 * time taken than the text is long.
 */
export function plainText(html: string, max = 400): string {
  return richText(parseRich(html), max);
}

/** An item as Jama's REST API gives it (abstractitems, items). */
export interface RawItem {
  id: number;
  documentKey?: string;
  globalId?: string;
  project?: number;
  itemType?: number;
  /** Sets and folders: the type of the items they hold. */
  childItemType?: number;
  createdDate?: string;
  modifiedDate?: string;
  lastActivityDate?: string;
  createdBy?: number;
  modifiedBy?: number;
  fields?: Record<string, unknown>;
  location?: { parent?: { item?: number; project?: number } };
  lock?: { locked?: boolean };
}
/** What `include=` adds to an answer: the things the data points at, by kind and then id. */
export interface Linked {
  itemtypes?: Record<string, { display?: string }>;
  projects?: Record<string, { name?: string; fields?: { name?: string } }>;
  users?: Record<string, { firstName?: string; lastName?: string; username?: string }>;
  items?: Record<string, RawItem>;
  relationshiptypes?: Record<string, { name?: string }>;
}
export interface JamaEnvelope<T> {
  data?: T;
  linked?: Linked;
  meta?: { pageInfo?: { startIndex?: number; resultCount?: number; totalResults?: number } };
}
/** An item found by its ID, on the site it was found on. */
export interface Found {
  raw: RawItem;
  linked: Linked;
  site: string;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const busy = () => new JamaError("Jama is busy: too many requests at once across your company's tools. Try again in a moment.", 503, 429);

/** The address that opens an item in Jama itself. */
export function itemUrl(site: string, raw: { id: number; project?: number }): string {
  return `${site}/perspective.req#/items/${raw.id}${raw.project !== undefined ? `?projectId=${raw.project}` : ""}`;
}

/** What an answer led to: its result, or the reason to ask again. */
type Step<T> = { ok: T } | { again: "sign-in" } | { again: "busy"; after: number | null };

export class JamaClient {
  private readonly creds: () => Promise<JamaCreds>;
  private readonly fetchFn: typeof fetch;
  private readonly retryMs: readonly number[];
  private readonly rate: number;
  private readonly burst: number;
  private token: { value: string; until: number; key: string } | null = null;
  /** The sign-in under way, shared by everything that needs a token meanwhile. */
  private signing: { key: string; p: Promise<string> } | null = null;
  private readonly cache = new Map<string, { at: number; item: JamaItemDto | null }>();
  private readonly inflight = new Map<string, Promise<JamaItemDto | null>>();
  private readonly finds = new Map<string, { at: number; v: Promise<Found | null> }>();
  /** Lookups ask for the type's and project's names alongside, until this Jama says it won't give them. */
  private findInclude = true;
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  /** Requests that may start now (see BURST), and when that was last worked out. */
  private allowance: number;
  private counted = Date.now();
  /** Jama said it was busy: nothing is sent before this. */
  private pausedUntil = 0;

  /** `rate`, `burst`: requests a second, and how many may start at once first (tests make them large). */
  constructor(opts: { creds: () => Promise<JamaCreds>; fetch?: typeof fetch; retryMs?: readonly number[]; rate?: number; burst?: number }) {
    this.creds = opts.creds;
    this.fetchFn = opts.fetch ?? fetch;
    this.retryMs = opts.retryMs ?? RETRY_MS;
    this.rate = opts.rate ?? RATE_PER_SECOND;
    this.burst = opts.burst ?? BURST;
    this.allowance = this.burst;
  }

  /** Settings changed: forget the token and every cached answer. */
  reset(): void {
    this.token = null;
    this.signing = null;
    this.cache.clear();
    this.finds.clear();
    this.findInclude = true;
  }

  // --- the limits --------------------------------------------------------------------------

  /** A place among the four, then (in turn) leave to start: after any pause Jama asked for, and within the rate. */
  private async enter(): Promise<void> {
    if (this.active < MAX_ACTIVE) this.active++;
    else await new Promise<void>((r) => this.waiting.push(r)); // whoever finishes hands its place over
    try {
      for (;;) {
        const now = Date.now();
        const pause = this.pausedUntil - now;
        // A long wait isn't sat through: the page is told Jama is busy, and can show what it has.
        if (pause > MAX_WAIT_MS) throw busy();
        if (pause > 0) {
          await sleep(pause);
          continue; // the pause may have been made longer meanwhile
        }
        this.allowance = Math.min(this.burst, this.allowance + ((now - this.counted) * this.rate) / 1000);
        this.counted = now;
        if (this.allowance >= 1) {
          this.allowance -= 1;
          return;
        }
        await sleep(Math.ceil(((1 - this.allowance) * 1000) / this.rate));
      }
    } catch (err) {
      this.leave();
      throw err;
    }
  }

  private leave(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active--;
  }

  /** Jama said it's busy: nothing is sent for `ms`, and what follows starts at the rate, not all at once. */
  private hold(ms: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, Date.now() + Math.min(ms, PAUSE_MAX_MS));
    this.allowance = 0;
    this.counted = Math.max(this.counted, this.pausedUntil);
  }

  /** How long a 429 asks to be left alone, when it says (seconds, or a date). */
  private static retryAfter(res: Response): number | null {
    const raw = res.headers.get("retry-after");
    if (!raw) return null;
    const seconds = Number(raw);
    const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(raw) - Date.now();
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }

  /**
   * One exchange with Jama from request to the end of its answer: `read` takes what it needs from
   * the response (its body too) while the place among the four is still held and the clock is running.
   */
  private async exchange<T>(url: string, init: RequestInit, read: (res: Response) => Promise<T>, timeoutMs = TIMEOUT_MS): Promise<T> {
    await this.enter();
    try {
      const res = await this.fetchFn(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      return await read(res);
    } catch (err) {
      if (err instanceof JamaError) throw err;
      const name = (err as Error).name;
      const why = name === "TimeoutError" || name === "AbortError" ? `it didn't answer within ${Math.round(timeoutMs / 1000)} seconds` : ((err as { cause?: Error }).cause?.message ?? (err as Error).message);
      throw new JamaError(`Can't reach Jama (${why}).`);
    } finally {
      this.leave();
    }
  }

  // --- signing in --------------------------------------------------------------------------

  /** A token for this client. `rejected`: one Jama has just refused (a new one is got unless that has happened already). */
  private accessToken(c: JamaCreds, rejected?: string, force = false): Promise<string> {
    const key = `${c.url}\u0000${c.clientId}\u0000${c.secret}`;
    const t = this.token;
    if (!force && t && t.key === key && t.until > Date.now() && t.value !== rejected) return Promise.resolve(t.value);
    if (!force && this.signing && this.signing.key === key) return this.signing.p;
    const p = this.signIn(c, key).finally(() => {
      if (this.signing?.p === p) this.signing = null;
    });
    this.signing = { key, p };
    return p;
  }

  private signIn(c: JamaCreds, key: string): Promise<string> {
    return this.exchange(
      `${c.url}/rest/oauth/token`,
      {
        method: "POST",
        headers: {
          Authorization: "Basic " + Buffer.from(`${c.clientId}:${c.secret}`).toString("base64"),
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: "grant_type=client_credentials",
      },
      async (res) => {
        if (res.status === 429) {
          this.hold(JamaClient.retryAfter(res) ?? this.retryMs[0] ?? 1000);
          throw busy();
        }
        if (res.status === 400 || res.status === 401 || res.status === 403) throw new JamaError("Jama refused the client ID or secret. Check them in Settings → Links (Jama: your profile → Set API Credentials).", 502);
        if (!res.ok) throw new JamaError(`Jama's sign-in answered ${res.status}. Is the Jama address right?`);
        let body: { access_token?: string; expires_in?: number };
        try {
          body = (await res.json()) as typeof body;
        } catch (err) {
          if (!(err instanceof SyntaxError)) throw err; // cut off or timed out: not "isn't JSON"
          throw new JamaError("Jama's sign-in didn't answer with JSON. Is the Jama address right?");
        }
        if (!body.access_token) throw new JamaError("Jama's sign-in didn't return a token.");
        const life = Math.max(30, Number(body.expires_in) || 3600) * 1000;
        this.token = { value: body.access_token, until: Date.now() + life - 30_000, key };
        return body.access_token;
      },
    );
  }

  /** The settings, once an API client is set up. `site`: the address this is being read for, which they must still be for. */
  private async configured(site?: string): Promise<JamaCreds> {
    const c = await this.creds();
    if (!c.url) throw new JamaError("Set the Jama address in Settings → Links first.", 409);
    if (!c.clientId || !c.secret) throw new JamaError("Jama previews need an API client ID and secret (Settings → Links).", 409);
    // What one Jama says must not be filed as another's.
    if (site !== undefined && c.url !== site) throw new JamaError("The Jama address was changed while this was being read. Try again.", 409);
    return c;
  }

  /**
   * A GET with the API client's token. A token Jama refuses is replaced once; a 429 is waited out
   * (as long as Jama says, if it says and it's short; else a second, then two and a half) and tried
   * again, twice. `body` reads the answer.
   */
  private async authed<T>(c: JamaCreds, pathAndQuery: string, accept: string, body: (res: Response) => Promise<T>, timeoutMs = TIMEOUT_MS): Promise<T> {
    let rejected: string | undefined;
    for (let attempt = 0; ; ) {
      const token = await this.accessToken(c, rejected);
      const step = await this.exchange<Step<T>>(
        c.url + pathAndQuery,
        { headers: { Authorization: `Bearer ${token}`, Accept: accept } },
        async (res) => {
          if (res.status === 401 && rejected === undefined) {
            void res.body?.cancel().catch(() => undefined);
            return { again: "sign-in" }; // the token expired early (or was revoked): one fresh try
          }
          if (res.status === 429) {
            void res.body?.cancel().catch(() => undefined);
            return { again: "busy", after: JamaClient.retryAfter(res) };
          }
          return { ok: await body(res) };
        },
        timeoutMs,
      );
      if ("ok" in step) return step.ok;
      if (step.again === "sign-in") {
        rejected = token;
        continue;
      }
      const wait = step.after ?? this.retryMs[attempt] ?? 0;
      this.hold(step.after ?? this.retryMs[Math.min(attempt, this.retryMs.length - 1)] ?? 1000);
      if (attempt >= this.retryMs.length || wait > MAX_WAIT_MS) throw busy();
      attempt++;
      // enter() waits the pause out before the next try.
    }
  }

  private getJson<T = JamaEnvelope<RawItem[]>>(c: JamaCreds, pathAndQuery: string): Promise<T> {
    return this.authed(c, pathAndQuery, "application/json", async (res) => {
      if (res.status === 401 || res.status === 403) throw new JamaError("Jama won't let this API client read that. Check the client's permissions in Jama.", 502, res.status);
      if (!res.ok) throw new JamaError(`Jama answered ${res.status}.`, 502, res.status);
      try {
        return (await res.json()) as T;
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err; // cut off or timed out: said as "can't reach", not "isn't JSON"
        throw new JamaError("Jama didn't answer with JSON.");
      }
    });
  }

  /** The Jama site's address, once an API client is set up (a 409 JamaError until then). */
  async site(): Promise<string> {
    return (await this.configured()).url;
  }

  /**
   * GET a REST path ("/rest/v1/…") as JSON. A JamaError's `jama` is the status Jama gave. `site`: the
   * address the caller is reading; if the settings have moved to another meanwhile, a 409 instead.
   */
  async get<T>(pathAndQuery: string, site?: string): Promise<T> {
    return this.getJson<T>(await this.configured(site), pathAndQuery);
  }

  /** GET a REST path as bytes (a picture in rich text), refusing anything over `maxBytes`. */
  async download(pathAndQuery: string, maxBytes: number, site?: string): Promise<{ data: Buffer; type: string }> {
    const tooBig = () => new JamaError("That file is too big to show here.", 413);
    return this.authed(
      await this.configured(site),
      pathAndQuery,
      "*/*",
      async (res) => {
        if (res.status === 401 || res.status === 403) throw new JamaError("Jama won't let this API client read that file.", 502, res.status);
        if (!res.ok) throw new JamaError(res.status === 404 ? "Jama has no such file." : `Jama answered ${res.status}.`, res.status === 404 ? 404 : 502, res.status);
        if (Number(res.headers.get("content-length")) > maxBytes) {
          void res.body?.cancel().catch(() => undefined);
          throw tooBig();
        }
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
          size += chunk.byteLength;
          if (size > maxBytes) throw tooBig();
          chunks.push(Buffer.from(chunk));
        }
        return { data: Buffer.concat(chunks), type: (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase() };
      },
      DOWNLOAD_TIMEOUT_MS,
    );
  }

  /** Check the address and credentials (Settings → Test). */
  async test(override?: Partial<JamaCreds>): Promise<string> {
    const saved = await this.creds();
    const c = { url: override?.url ?? saved.url, clientId: override?.clientId ?? saved.clientId, secret: override?.secret || saved.secret };
    if (!c.url) throw new JamaError("Set the Jama address first.", 409);
    if (!c.clientId || !c.secret) throw new JamaError("Enter the API client ID and secret.", 409);
    await this.accessToken(c, undefined, true);
    return "Connected to Jama.";
  }

  /** A document key (PROJ-REQ-123) or Global ID (GID-4567); null when Jama has no such item. */
  async item(id: string): Promise<JamaItemDto | null> {
    id = id.trim();
    if (!isJamaId(id)) throw new JamaError("That isn't a Jama ID.", 400);
    const hit = this.cache.get(id);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.item;
    let p = this.inflight.get(id);
    if (!p) {
      p = this.lookup(id).finally(() => this.inflight.delete(id));
      this.inflight.set(id, p);
    }
    const item = await p;
    if (this.cache.size >= CACHE_MAX) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(id, { at: Date.now(), item });
    return item;
  }

  /**
   * The item with this document key or Global ID as Jama gives it, with its type's and project's
   * names alongside. Kept for a minute, so hovering an ID and then opening it in the reader is one
   * request to Jama, not two. `site`: as for get().
   */
  async find(id: string, site?: string): Promise<Found | null> {
    const hit = this.finds.get(id);
    if (hit && Date.now() - hit.at < FIND_MS) {
      const found = await hit.v;
      if (!found || site === undefined || found.site === site) return found;
    }
    const v = this.findNow(id, site);
    if (this.finds.size >= 100) this.finds.delete(this.finds.keys().next().value!);
    this.finds.set(id, { at: Date.now(), v });
    v.catch(() => this.finds.get(id)?.v === v && this.finds.delete(id)); // a failure is tried again next time
    return v;
  }

  /** What was kept for this ID is known to be out of date (the item it named is gone): look it up afresh next time. */
  forget(id: string): void {
    this.finds.delete(id);
    this.cache.delete(id);
  }

  private async findNow(id: string, site?: string): Promise<Found | null> {
    const c = await this.configured(site);
    const global = id.startsWith("GID-");
    // Jama has no Global ID filter: search for the text, then match the field exactly.
    const q = global ? `contains=${encodeURIComponent(id)}&maxResults=20` : `documentKey=${encodeURIComponent(id)}&maxResults=1`;
    const ask = (include: boolean) => this.getJson(c, `/rest/v1/abstractitems?${q}${include ? "&include=data.itemType&include=data.project" : ""}`);
    let body: JamaEnvelope<RawItem[]>;
    try {
      body = await ask(this.findInclude);
    } catch (err) {
      if (!this.findInclude || !(err instanceof JamaError) || err.jama !== 400) throw err;
      // A Jama that won't give the names alongside: the item without them, and from now on.
      body = await ask(false);
      this.findInclude = false;
    }
    // (A number is all an item's id may be: it names the file the reader keeps it in.)
    const raw = (Array.isArray(body.data) ? body.data : []).find((d) => d && isItemNumber(d.id) && (global ? d.globalId === id : d.documentKey === id));
    return raw ? { raw, linked: body.linked ?? {}, site: c.url } : null;
  }

  private async lookup(id: string): Promise<JamaItemDto | null> {
    const found = await this.find(id);
    if (!found) return null;
    const { raw, linked } = found;
    const f = raw.fields ?? {};
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    const type = raw.itemType !== undefined ? (linked.itemtypes?.[String(raw.itemType)]?.display ?? "") : "";
    const project = raw.project !== undefined ? (linked.projects?.[String(raw.project)]?.fields?.name ?? "") : "";
    return {
      id,
      jamaId: raw.id,
      documentKey: raw.documentKey ?? str(f.documentKey),
      globalId: raw.globalId ?? str(f.globalId),
      name: str(f.name) || "(no name)",
      type,
      project,
      description: plainText(str(f.description)),
      modified: raw.modifiedDate ?? null,
      url: itemUrl(found.site, raw),
    };
  }
}
