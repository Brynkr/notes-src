// Jama hover previews: looks an ID up through Jama Connect's REST API with
// an API client (OAuth client credentials, works with SSO sites). The client
// ID is a setting; the secret lives only in the OS credential store
// (server/secrets.ts). Results are cached for a few minutes.

import type { JamaItemDto } from "../shared/types.ts";

export const JAMA_SECRET_KEY = "jama-client-secret";
const CACHE_MS = 5 * 60_000;
const CACHE_MAX = 500;
const TIMEOUT_MS = 10_000;

export class JamaError extends Error {
  readonly status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

export interface JamaCreds {
  url: string;
  clientId: string;
  secret: string | null;
}

/** HTML from a rich-text field to a short plain-text snippet. */
export function plainText(html: string, max = 400): string {
  const text = html
    .replace(/<(br|\/p|\/div|\/li|\/h\d)\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
  return text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;
}

interface RawItem {
  id: number;
  documentKey?: string;
  globalId?: string;
  project?: number;
  itemType?: number;
  modifiedDate?: string;
  fields?: Record<string, unknown>;
}
interface Linked {
  itemtypes?: Record<string, { display?: string }>;
  projects?: Record<string, { fields?: { name?: string } }>;
}

export class JamaClient {
  private readonly creds: () => Promise<JamaCreds>;
  private readonly fetchFn: typeof fetch;
  private token: { value: string; until: number; key: string } | null = null;
  private readonly cache = new Map<string, { at: number; item: JamaItemDto | null }>();
  private readonly inflight = new Map<string, Promise<JamaItemDto | null>>();

  constructor(opts: { creds: () => Promise<JamaCreds>; fetch?: typeof fetch }) {
    this.creds = opts.creds;
    this.fetchFn = opts.fetch ?? fetch;
  }

  /** Settings changed: forget the token and every cached answer. */
  reset(): void {
    this.token = null;
    this.cache.clear();
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchFn(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      const why = (err as Error).name === "TimeoutError" ? "it didn't answer within 10 seconds" : ((err as { cause?: Error }).cause?.message ?? (err as Error).message);
      throw new JamaError(`Can't reach Jama (${why}).`);
    }
  }

  private async accessToken(c: JamaCreds, fresh = false): Promise<string> {
    const key = `${c.url}\u0000${c.clientId}\u0000${c.secret}`;
    if (!fresh && this.token && this.token.key === key && this.token.until > Date.now()) return this.token.value;
    const res = await this.request(`${c.url}/rest/oauth/token`, {
      method: "POST",
      headers: {
        Authorization: "Basic " + Buffer.from(`${c.clientId}:${c.secret}`).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: "grant_type=client_credentials",
    });
    if (res.status === 400 || res.status === 401 || res.status === 403) throw new JamaError("Jama refused the client ID or secret. Check them in Settings → Links (Jama: your profile → Set API Credentials).", 502);
    if (!res.ok) throw new JamaError(`Jama's sign-in answered ${res.status}. Is the Jama address right?`);
    let body: { access_token?: string; expires_in?: number };
    try {
      body = (await res.json()) as typeof body;
    } catch {
      throw new JamaError("Jama's sign-in didn't answer with JSON. Is the Jama address right?");
    }
    if (!body.access_token) throw new JamaError("Jama's sign-in didn't return a token.");
    const life = Math.max(30, Number(body.expires_in) || 3600) * 1000;
    this.token = { value: body.access_token, until: Date.now() + life - 30_000, key };
    return body.access_token;
  }

  private async configured(): Promise<JamaCreds> {
    const c = await this.creds();
    if (!c.url) throw new JamaError("Set the Jama address in Settings → Links first.", 409);
    if (!c.clientId || !c.secret) throw new JamaError("Jama previews need an API client ID and secret (Settings → Links).", 409);
    return c;
  }

  private async getJson(c: JamaCreds, pathAndQuery: string): Promise<{ data?: RawItem[]; linked?: Linked }> {
    let res = await this.request(c.url + pathAndQuery, { headers: { Authorization: `Bearer ${await this.accessToken(c)}`, Accept: "application/json" } });
    if (res.status === 401) {
      // The token expired early (or was revoked): one fresh try.
      res = await this.request(c.url + pathAndQuery, { headers: { Authorization: `Bearer ${await this.accessToken(c, true)}`, Accept: "application/json" } });
    }
    if (res.status === 401 || res.status === 403) throw new JamaError("Jama won't let this API client read that. Check the client's permissions in Jama.");
    if (!res.ok) throw new JamaError(`Jama answered ${res.status}.`);
    try {
      return (await res.json()) as { data?: RawItem[]; linked?: Linked };
    } catch {
      throw new JamaError("Jama didn't answer with JSON.");
    }
  }

  /** Check the address and credentials (Settings → Test). */
  async test(override?: Partial<JamaCreds>): Promise<string> {
    const saved = await this.creds();
    const c = { url: override?.url ?? saved.url, clientId: override?.clientId ?? saved.clientId, secret: override?.secret || saved.secret };
    if (!c.url) throw new JamaError("Set the Jama address first.", 409);
    if (!c.clientId || !c.secret) throw new JamaError("Enter the API client ID and secret.", 409);
    await this.accessToken(c, true);
    return "Connected to Jama.";
  }

  /** A document key (PROJ-REQ-123) or Global ID (GID-4567); null when Jama has no such item. */
  async item(id: string): Promise<JamaItemDto | null> {
    id = id.trim();
    if (!/^(?:[A-Z][A-Z0-9]{1,15}-[A-Z][A-Z0-9]{0,15}-\d{1,9}|GID-\d{1,12})$/.test(id)) throw new JamaError("That isn't a Jama ID.", 400);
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

  private async lookup(id: string): Promise<JamaItemDto | null> {
    const c = await this.configured();
    const include = "&include=data.itemType&include=data.project";
    const global = id.startsWith("GID-");
    // Jama has no Global ID filter: search for the text, then match the field exactly.
    const q = global ? `contains=${encodeURIComponent(id)}&maxResults=20` : `documentKey=${encodeURIComponent(id)}&maxResults=1`;
    const body = await this.getJson(c, `/rest/v1/abstractitems?${q}${include}`);
    const raw = (body.data ?? []).find((d) => (global ? d.globalId === id : d.documentKey === id));
    if (!raw) return null;
    const f = raw.fields ?? {};
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    const type = raw.itemType !== undefined ? (body.linked?.itemtypes?.[String(raw.itemType)]?.display ?? "") : "";
    const project = raw.project !== undefined ? (body.linked?.projects?.[String(raw.project)]?.fields?.name ?? "") : "";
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
      url: `${c.url}/perspective.req#/items/${raw.id}${raw.project !== undefined ? `?projectId=${raw.project}` : ""}`,
    };
  }
}
