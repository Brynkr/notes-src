// Notes linked to Confluence pages. A note with `confluence: <page address>`
// in its front matter is a second way to edit that page: edits saved here go
// to the page, edits made in Confluence come back into the note. This is
// separate from git sync (the note still syncs through git as usual).
//
// - The account (site address, email) is in the settings file; the API token
//   only in the OS credential store (server/secrets.ts), and it is only ever
//   sent to the site it was saved for.
// - Per computer, `dataDir/confluence.json` remembers, for each linked note,
//   the page version and the note's content (canonical Markdown hash) as they
//   were at the last sync. That tells which side changed since:
//     only the page  -> the note is rewritten from the page;
//     only the note  -> the page is updated from the note;
//     both           -> "conflict": nothing is written until the owner picks a
//                       side (each side's old text stays in its own history:
//                       git for the note, page history for Confluence).
// - Conversion is in shared/confluence.ts.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonical, confluenceLinkOf, markdownToStorage, pageToNote, setConfluenceLink, splitNote, storageToMarkdown } from "../shared/confluence.ts";
import type { ConfluenceAccountDto, ConfluenceStatusDto } from "../shared/types.ts";
import { Changed, type NoteStore } from "./notes.ts";
import { log } from "./log.ts";

export const CONFLUENCE_TOKEN_KEY = "confluence-api-token";
const TIMEOUT_MS = 20_000;
const SAVE_DELAY_MS = 3_000;

export class ConfluenceError extends Error {
  readonly status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

export interface ConfluenceCreds {
  /** Site address: https://acme.atlassian.net/wiki, or a Data Center address such as https://wiki.acme.com. */
  url: string;
  /** Atlassian account email (Cloud). Empty: the token is a Data Center personal access token. */
  email: string;
  token: string | null;
}

export interface ConfluencePage {
  id: string;
  title: string;
  version: number;
  storage: string;
  /** Where the page is in the browser. */
  webUrl: string;
}

/** A site address as typed to the API base: Cloud sites get their /wiki. */
/**
 * A Confluence site's address as kept. http:// is allowed on purpose (owner, 20 Dec 2026): a company
 * Confluence inside its network may serve only that, though the token then goes unencrypted.
 */
export function normalizeSiteUrl(raw: unknown): string {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && !/^https?:\/\//i.test(s)) throw new ConfluenceError("Confluence address: use an https:// (or http://) address", 400);
  let u: URL;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    throw new ConfluenceError("Confluence address: use your site's address, e.g. https://acme.atlassian.net/wiki", 400);
  }
  if (!/^https?:$/.test(u.protocol) || !u.hostname || u.username) throw new ConfluenceError("Confluence address: use your site's address, e.g. https://acme.atlassian.net/wiki", 400);
  // A page address pasted instead: keep what comes before the page part.
  let p = u.pathname.replace(/\/(spaces|display|pages|x|plugins|rest|api)\b.*$/, "").replace(/\/+$/, "");
  if (isCloudHost(u.hostname) && !p.startsWith("/wiki")) p = "/wiki";
  return u.origin + p;
}

export function isCloudHost(host: string): boolean {
  return /\.atlassian\.net$|\.jira\.com$/i.test(host);
}

/** Which page a pasted address means: its id, or (old /display/ addresses) its space and title. */
export function pageRef(raw: string): { id: string } | { space: string; title: string } | null {
  const s = raw.trim();
  if (/^\d+$/.test(s)) return { id: s };
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  const q = u.searchParams.get("pageId");
  if (q && /^\d+$/.test(q)) return { id: q };
  const m = /\/pages\/(?:edit-v2\/|edit\/)?(\d+)(?:\/|$)/.exec(u.pathname);
  if (m) return { id: m[1] };
  const d = /\/display\/([^/]+)\/([^/]+)\/?$/.exec(u.pathname);
  if (d) return { space: decodeURIComponent(d[1]), title: decodeURIComponent(d[2].replace(/\+/g, " ")) };
  return null;
}

export class ConfluenceClient {
  private readonly creds: () => Promise<ConfluenceCreds>;
  private readonly fetchFn: typeof fetch;

  constructor(opts: { creds: () => Promise<ConfluenceCreds>; fetch?: typeof fetch }) {
    this.creds = opts.creds;
    this.fetchFn = opts.fetch ?? fetch;
  }

  private async configured(): Promise<ConfluenceCreds & { cloud: boolean }> {
    const c = await this.creds();
    if (!c.url || !c.token) throw new ConfluenceError("Set up your Confluence account first (Settings → Links → Confluence account).", 409);
    return { ...c, cloud: isCloudHost(new URL(c.url).hostname) };
  }

  private async call(c: ConfluenceCreds, method: string, apiPath: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
    const auth = c.email ? "Basic " + Buffer.from(`${c.email}:${c.token}`).toString("base64") : `Bearer ${c.token}`;
    let res: Response;
    try {
      res = await this.fetchFn(c.url + apiPath, {
        method,
        headers: { Authorization: auth, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}), "X-Atlassian-Token": "no-check" },
        body: body ? JSON.stringify(body) : undefined,
        redirect: "manual", // never follow a redirect with the token on it
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      const why = (err as Error).name === "TimeoutError" ? "it didn't answer within 20 seconds" : ((err as { cause?: Error }).cause?.message ?? (err as Error).message);
      throw new ConfluenceError(`Can't reach Confluence (${why}).`);
    }
    let json: Record<string, unknown> = {};
    const text = await res.text().catch(() => "");
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      if (res.ok) throw new ConfluenceError("Confluence didn't answer with JSON. Is the address in Settings → Links → Confluence account right?");
    }
    if (res.status === 401) throw new ConfluenceError("Confluence refused the email or API token. Check them in Settings → Links → Confluence account.", 502);
    if (res.status === 403) throw new ConfluenceError("Your Confluence account isn't allowed to do that with this page.", 403);
    if (res.status >= 300 && res.status < 400) throw new ConfluenceError("Confluence sent the request somewhere else (sign-in page?). Check the address in Settings → Links → Confluence account.");
    return { status: res.status, json };
  }

  private message(json: Record<string, unknown>): string {
    const m = json.message ?? (json.errors as { title?: string }[] | undefined)?.[0]?.title ?? (json.data as { errors?: { message?: { translation?: string } }[] } | undefined)?.errors?.[0]?.message?.translation;
    return typeof m === "string" ? m.replace(/^com\.atlassian\.\S+: /, "") : "";
  }

  /** Checks the account: the name Confluence knows it by. */
  async whoAmI(): Promise<string> {
    const c = await this.configured();
    const r = await this.call(c, "GET", "/rest/api/user/current");
    if (r.status !== 200) throw new ConfluenceError(`Confluence answered ${r.status}. Is the address right?`);
    if (r.json.type === "anonymous") throw new ConfluenceError("Confluence treated the request as anonymous: check the email and token.");
    return String(r.json.displayName ?? r.json.publicName ?? r.json.username ?? "you");
  }

  /** The page an address means. Only addresses on the account's own site are accepted (the token goes nowhere else). */
  async pageIdFor(address: string): Promise<string> {
    const c = await this.configured();
    if (!/^\d+$/.test(address.trim())) {
      let host = "";
      try {
        host = new URL(address.trim()).host;
      } catch {
        throw new ConfluenceError("That isn't a page address. Copy it from the browser's address bar on the page.", 400);
      }
      if (host.toLowerCase() !== new URL(c.url).host.toLowerCase()) throw new ConfluenceError(`That page is on ${host}, but your Confluence account (Settings → Links → Confluence account) is for ${new URL(c.url).host}.`, 400);
    }
    const ref = pageRef(address);
    if (!ref) throw new ConfluenceError("Notes can't tell which page that is. Open the page in Confluence and copy the address from the browser (it has /pages/ and a number in it).", 400);
    if ("id" in ref) return ref.id;
    const r = await this.call(c, "GET", `/rest/api/content?type=page&spaceKey=${encodeURIComponent(ref.space)}&title=${encodeURIComponent(ref.title)}`);
    const id = (r.json.results as { id?: string }[] | undefined)?.[0]?.id;
    if (r.status !== 200 || !id) throw new ConfluenceError(`Confluence has no page "${ref.title}" in space ${ref.space}.`, 404);
    return String(id);
  }

  async getPage(id: string): Promise<ConfluencePage> {
    const c = await this.configured();
    const r = c.cloud ? await this.call(c, "GET", `/api/v2/pages/${encodeURIComponent(id)}?body-format=storage`) : await this.call(c, "GET", `/rest/api/content/${encodeURIComponent(id)}?expand=body.storage,version`);
    if (r.status === 404) throw new ConfluenceError(`Confluence has no page ${id} (or your account can't see it).`, 404);
    if (r.status !== 200) throw new ConfluenceError(`Confluence answered ${r.status}${this.message(r.json) ? `: ${this.message(r.json)}` : ""}.`);
    return this.page(c, r.json, id);
  }

  /** Save the page; `version` is the one it has now (the update makes version + 1). 409: someone changed it first. */
  async updatePage(id: string, title: string, storage: string, version: number): Promise<ConfluencePage> {
    const c = await this.configured();
    const message = "Edited in Notes";
    const r = c.cloud
      ? await this.call(c, "PUT", `/api/v2/pages/${encodeURIComponent(id)}`, { id, status: "current", title, body: { representation: "storage", value: storage }, version: { number: version + 1, message } })
      : await this.call(c, "PUT", `/rest/api/content/${encodeURIComponent(id)}`, { id, type: "page", title, body: { storage: { value: storage, representation: "storage" } }, version: { number: version + 1, message } });
    if (r.status === 409) throw new ConfluenceError("The page changed in Confluence while saving.", 409);
    if (r.status !== 200) throw new ConfluenceError(`Confluence wouldn't save the page (${r.status}${this.message(r.json) ? `: ${this.message(r.json)}` : ""}).`, r.status === 400 ? 400 : 502);
    const saved = this.page(c, r.json, id);
    // Some versions answer without the body: the body is what was sent.
    return { ...saved, storage: saved.storage || storage, version: saved.version || version + 1 };
  }

  private page(c: ConfluenceCreds, j: Record<string, unknown>, id: string): ConfluencePage {
    const body = j.body as { storage?: { value?: string } } | undefined;
    const links = j._links as { base?: string; webui?: string } | undefined;
    const webUrl = links?.webui ? (links.base ?? c.url) + links.webui : `${c.url}/pages/viewpage.action?pageId=${id}`;
    return {
      id: String(j.id ?? id),
      title: String(j.title ?? ""),
      version: Number((j.version as { number?: number } | undefined)?.number) || 0,
      storage: String(body?.storage?.value ?? ""),
      webUrl,
    };
  }
}

interface LinkState {
  url: string;
  pageId: string;
  version: number;
  /** Hash of the note's canonical content at the last sync. */
  hash: string;
  webUrl: string;
}

function sha(s: string): string {
  return crypto.createHash("sha256").update(s).digest("hex").slice(0, 32);
}

/**
 * A note's content as compared with its page's: the title it gives the page (its H1, else the
 * page's own title, as a push sends it) and its body. Hashing a note without an H1 with no title
 * made every later sync a "conflict" with nothing changed.
 */
function noteHash(text: string, pageTitle: string): string {
  const n = splitNote(text);
  return canonicalHash("note", n.title || pageTitle, n.body, () => n.body);
}

/** The page's content as compared with the note's. */
function pageHash(title: string, storage: string): string {
  return canonicalHash("page", title, storage, () => storageToMarkdown(storage));
}

/**
 * Hashes of canonical() kept by a quick hash of what went in: a linked note is synced every two
 * minutes per window, on focus and after saves, and mostly nothing has changed, but canonical() of
 * a big note is slow (a 163 KB note: 171 ms on the server's event loop, twice a sync).
 */
const canonicalMemo = new Map<string, string>();
function canonicalHash(kind: "note" | "page", title: string, content: string, body: () => string): string {
  const key = crypto.createHash("sha256").update(`${kind}\u0000${title}\u0000`).update(content).digest("hex");
  const known = canonicalMemo.get(key);
  if (known !== undefined) return known;
  const hash = sha(canonical(title, body()));
  canonicalMemo.set(key, hash);
  if (canonicalMemo.size > 256) canonicalMemo.delete(canonicalMemo.keys().next().value!);
  return hash;
}

/** The linked notes and their syncing. One per notes folder's lifetime is fine: the store is asked for each time. */
export class ConfluenceSync {
  private readonly client: ConfluenceClient;
  private readonly store: () => NoteStore | null;
  private readonly file: string;
  private readonly written: (path: string, hash: string) => void;
  private readonly changed: (status: ConfluenceStatusDto) => void;
  private state = new Map<string, LinkState>();
  private readonly statuses = new Map<string, ConfluenceStatusDto>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Hashes of the files this wrote, so its own writes don't start another sync. */
  private readonly ownWrites = new Map<string, string>();

  constructor(opts: {
    client: ConfluenceClient;
    store: () => NoteStore | null;
    stateFile: string;
    /** A note was rewritten from its page (index it, tell the pages). */
    written: (path: string, hash: string) => void;
    changed: (status: ConfluenceStatusDto) => void;
  }) {
    this.client = opts.client;
    this.store = opts.store;
    this.file = opts.stateFile;
    this.written = opts.written;
    this.changed = opts.changed;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as Record<string, LinkState>;
      for (const [k, v] of Object.entries(raw)) if (v && typeof v.pageId === "string") this.state.set(k, v);
    } catch {
      /* none yet */
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.state), null, 1));
      fs.renameSync(tmp, this.file);
    } catch (err) {
      log("confluence", `couldn't save link state: ${(err as Error).message}`);
    }
  }

  /**
   * Where a note's link state is kept: by its notes folder and path, so after Settings switches
   * folders a note at the same path in the other folder isn't compared with this one's last sync
   * (that could send older text to the page). State from before is under the path alone, and is
   * taken over by the first folder that asks for it.
   */
  private linkKey(p: string): string {
    const root = this.store()?.root;
    return root ? `${root}\u0000${p}` : p;
  }

  private getLink(p: string): LinkState | undefined {
    const k = this.linkKey(p);
    const v = this.state.get(k);
    if (v || k === p) return v;
    const old = this.state.get(p);
    if (!old) return undefined;
    this.state.delete(p);
    this.state.set(k, old);
    this.save();
    return old;
  }

  /** Settings is switching notes folders: what was waiting or shown for the old one is let go. */
  reset(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.statuses.clear();
    this.ownWrites.clear();
  }

  private notes(): NoteStore {
    const s = this.store();
    if (!s) throw new ConfluenceError("No notes folder is open.", 409);
    return s;
  }

  status(p: string): ConfluenceStatusDto | null {
    const link = this.statuses.get(p) ? undefined : this.getLink(p);
    return this.statuses.get(p) ?? (link ? { path: p, state: "idle", message: "", webUrl: link.webUrl, at: 0 } : null);
  }

  private set(p: string, s: Omit<ConfluenceStatusDto, "path" | "at">): ConfluenceStatusDto {
    const st: ConfluenceStatusDto = { path: p, at: Date.now(), ...s };
    this.statuses.set(p, st);
    this.changed(st);
    return st;
  }

  /** One sync at a time per note. */
  private serial<T>(p: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(p) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.chains.set(
      p,
      next.catch(() => undefined),
    );
    return next;
  }

  /** A note was saved through the API: if it's linked, send it to its page after a short pause. */
  noteSaved(p: string, text: string, hash: string): void {
    if (this.ownWrites.get(p) === hash) return;
    if (!confluenceLinkOf(text)) return;
    clearTimeout(this.timers.get(p));
    const t = setTimeout(() => {
      this.timers.delete(p);
      void this.sync(p).catch(() => undefined);
    }, SAVE_DELAY_MS);
    t.unref?.();
    this.timers.set(p, t);
  }

  /** Link a note to a page. `start`: which side's content both get ("page": the note is replaced; "note": the page is). */
  link(p: string, address: string, start: "page" | "note"): Promise<ConfluenceStatusDto> {
    return this.serial(p, async () => {
      const store = this.notes();
      const note = await store.read(p);
      const id = await this.client.pageIdFor(address);
      const page = await this.client.getPage(id);
      let text = setConfluenceLink(note.text, page.webUrl);
      let version = page.version;
      let kept = "";
      if (start === "page") {
        text = pageToNote(splitNote(text).frontMatter, page.title, page.storage);
        // The note's own text is replaced: keep it in the Trash first (git has it only if a sync
        // committed it, and never with sync off).
        if (splitNote(note.text).body.trim() && text !== note.text) kept = await store.copyToTrash(p, note.text);
      } else {
        const n = splitNote(text);
        const saved = await this.client.updatePage(id, n.title || page.title, markdownToStorage(n.body), page.version);
        version = saved.version;
      }
      try {
        await this.write(p, text, note.hash);
      } catch (err) {
        if (err instanceof Changed) throw new ConfluenceError("The note changed while it was being linked. Try again.", 409);
        throw err;
      }
      this.state.set(this.linkKey(p), { url: page.webUrl, pageId: id, version, hash: noteHash(text, page.title), webUrl: page.webUrl });
      this.save();
      log("confluence", `linked ${p} to page ${id} (${start === "page" ? "from the page" : "from the note"})${kept ? `; its old text is in the Trash as ${kept}` : ""}`);
      const message = start === "note" ? "Linked: the page now shows this note." : kept ? "Linked: the note now shows the page. Its old text is in the Trash." : "Linked: the note now shows the page.";
      return this.set(p, { state: "synced", message, webUrl: page.webUrl });
    });
  }

  unlink(p: string): Promise<void> {
    return this.serial(p, async () => {
      const store = this.notes();
      const note = await store.read(p);
      const text = setConfluenceLink(note.text, null);
      if (text !== note.text) await this.write(p, text, note.hash);
      this.forget(p);
      log("confluence", `unlinked ${p}`);
    });
  }

  private forget(p: string): void {
    clearTimeout(this.timers.get(p));
    this.timers.delete(p);
    const gone = this.state.delete(this.linkKey(p));
    if (this.state.delete(p) || gone) this.save();
    this.statuses.delete(p);
    this.changed({ path: p, state: "unlinked", message: "", webUrl: "", at: Date.now() });
  }

  /** Write a note, only if it's still as read (`Changed` if not: newer typing is never overwritten). */
  private async write(p: string, text: string, baseHash: string): Promise<void> {
    const r = await this.notes().write(p, text, baseHash, { ifUnchanged: true });
    this.ownWrites.set(p, r.hash);
    this.written(r.path ?? p, r.hash);
  }

  /**
   * Bring note and page together. `resolve` settles a conflict: "note" sends the note to the
   * page, "page" rewrites the note from the page.
   */
  sync(p: string, resolve?: "note" | "page"): Promise<ConfluenceStatusDto> {
    return this.serial(p, async () => {
      const store = this.notes();
      let note;
      try {
        note = await store.read(p);
      } catch {
        this.forget(p);
        return { path: p, state: "unlinked", message: "", webUrl: "", at: Date.now() } as ConfluenceStatusDto;
      }
      const url = confluenceLinkOf(note.text);
      if (!url) {
        this.forget(p);
        return { path: p, state: "unlinked", message: "", webUrl: "", at: Date.now() } as ConfluenceStatusDto;
      }
      const prev = this.getLink(p);
      try {
        this.set(p, { state: "syncing", message: "", webUrl: prev?.webUrl ?? url });
        return await this.reconcile(p, url, note.text, note.hash, prev, resolve, 0);
      } catch (err) {
        const e = err as Error;
        log("confluence", `sync ${p}: ${e.message}`);
        return this.set(p, { state: "error", message: e.message, webUrl: prev?.webUrl ?? url });
      }
    });
  }

  private async reconcile(p: string, url: string, text: string, fileHash: string, prev: LinkState | undefined, resolve: "note" | "page" | undefined, attempt: number): Promise<ConfluenceStatusDto> {
    const id = prev && prev.url === url ? prev.pageId : await this.client.pageIdFor(url);
    const page = await this.client.getPage(id);
    const n = splitNote(text);
    const local = noteHash(text, page.title);
    const remote = pageHash(page.title, page.storage);
    const record = (version: number, hash: string) => {
      this.state.set(this.linkKey(p), { url, pageId: id, version, hash, webUrl: page.webUrl });
      this.save();
    };
    const pull = async () => {
      const next = pageToNote(n.frontMatter, page.title, page.storage);
      try {
        await this.write(p, next, fileHash);
      } catch (err) {
        // Typed into while the page was fetched: both changed. The newer typing stays; pick which to keep.
        if (err instanceof Changed) return this.set(p, { state: "conflict", message: "The note was changed while the page was being read. Pick which to keep.", webUrl: page.webUrl });
        throw err;
      }
      record(page.version, noteHash(next, page.title));
      return this.set(p, { state: "synced", message: "Updated from Confluence.", webUrl: page.webUrl });
    };
    const push = async () => {
      try {
        const saved = await this.client.updatePage(id, n.title || page.title, markdownToStorage(n.body), page.version);
        record(saved.version, local);
        return this.set(p, { state: "synced", message: "Saved to Confluence.", webUrl: page.webUrl });
      } catch (err) {
        // Someone saved the page in between: look again (once).
        if ((err as ConfluenceError).status === 409 && attempt < 1) return this.reconcile(p, url, text, fileHash, this.getLink(p), resolve, attempt + 1);
        throw err;
      }
    };
    if (resolve === "page") return pull();
    if (resolve === "note") return push();
    if (local === remote) {
      if (!prev || prev.version !== page.version || prev.hash !== local) record(page.version, local);
      return this.set(p, { state: "synced", message: "", webUrl: page.webUrl });
    }
    const noteChanged = !prev || prev.hash !== local;
    const pageChanged = !prev || prev.version !== page.version;
    // Neither changed since they were last in step, though they read differently (Confluence tidies
    // what it's sent, e.g. adds ids): still in step.
    if (!noteChanged && !pageChanged) return this.set(p, { state: "synced", message: "", webUrl: page.webUrl });
    if (pageChanged && !noteChanged) return pull();
    if (noteChanged && !pageChanged) return push();
    return this.set(p, {
      state: "conflict",
      message: prev ? "Both the note and the page changed since they were last in step. Pick which to keep." : "This computer hasn't synced this note before, and it differs from the page. Pick which to keep.",
      webUrl: page.webUrl,
    });
  }
}

export type { ConfluenceAccountDto };
