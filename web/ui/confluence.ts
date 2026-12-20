// Notes linked to Confluence pages: the link dialog (with the account form when
// there's no account yet), the menu behind a pane's "Confluence" chip, and the
// account section in Settings. Loaded on first use (not at start-up).
// The syncing itself is on the server (server/confluence.ts).

import type { ConfluenceAccountDto, ConfluenceStatusDto } from "../../shared/types.ts";
import { api } from "../api.ts";
import { h, icons, toast } from "./dom.ts";
import type { MenuItem } from "./notemenu.ts";

export const STATE_LABEL: Record<ConfluenceStatusDto["state"], string> = {
  idle: "Linked to Confluence",
  syncing: "Syncing with Confluence…",
  synced: "In step with Confluence",
  conflict: "Changed here and in Confluence: pick which to keep",
  error: "Confluence sync failed",
  unlinked: "",
};

function openOutside(url: string): void {
  // Only web addresses: the address comes from the note's front matter (synced from any computer)
  // or from Confluence, and a javascript: one would run in this page in a plain browser.
  if (!/^https?:\/\//i.test(url)) return void toast("That isn't a web address.", "error");
  // The app window opens other sites in the default browser.
  window.open(url, "_blank", "noopener,noreferrer");
}

/** Site, email and token fields; `save()` checks them with Confluence and keeps them. */
export class AccountForm {
  readonly el: HTMLElement;
  private readonly url: HTMLInputElement;
  private readonly email: HTMLInputElement;
  private readonly token: HTMLInputElement;
  private readonly note: HTMLElement;
  private account: ConfluenceAccountDto | null = null;

  constructor() {
    this.url = h("input", { class: "text-input", type: "url", placeholder: "https://your-site.atlassian.net/wiki", spellcheck: "false", "aria-label": "Confluence address" }) as HTMLInputElement;
    this.email = h("input", { class: "text-input", type: "email", placeholder: "you@company.com", spellcheck: "false", autocomplete: "username", "aria-label": "Atlassian account email" }) as HTMLInputElement;
    this.token = h("input", { class: "text-input", type: "password", placeholder: "API token", spellcheck: "false", autocomplete: "off", "aria-label": "API token" }) as HTMLInputElement;
    this.note = h("p", { class: "field-help" });
    this.el = h(
      "div",
      { class: "confluence-account" },
      h("label", { class: "field" }, h("span", { class: "field-label" }, "Confluence address"), this.url),
      h("label", { class: "field" }, h("span", { class: "field-label" }, "Email"), this.email, h("span", { class: "field-help" }, "Your Atlassian account's email. Confluence Data Center: leave it empty and use a personal access token below.")),
      h(
        "label",
        { class: "field" },
        h("span", { class: "field-label" }, "API token"),
        this.token,
        h(
          "span",
          { class: "field-help" },
          "Cloud: make one at ",
          h("a", { href: "https://id.atlassian.com/manage-profile/security/api-tokens", target: "_blank", rel: "noopener noreferrer" }, "id.atlassian.com → Security → API tokens"),
          ". It is kept in this computer's credential store and only sent to the address above.",
        ),
      ),
      this.note,
    );
  }

  async load(): Promise<ConfluenceAccountDto> {
    const a = await api.confluenceAccount();
    this.account = a;
    this.url.value = a.url;
    this.email.value = a.email;
    this.token.value = "";
    this.token.placeholder = a.tokenSet ? "Saved (type to replace)" : "API token";
    this.note.textContent = a.tokenStore ? "" : "This computer has no credential store Notes can use, so the token can't be saved here.";
    return a;
  }

  get ready(): boolean {
    return Boolean(this.account?.url && this.account.tokenSet);
  }

  /** Check and save; returns who Confluence says you are. Throws with a message to show. */
  async save(): Promise<string> {
    const body: { url: string; email: string; token?: string } = { url: this.url.value.trim(), email: this.email.value.trim() };
    if (this.token.value.trim()) body.token = this.token.value.trim();
    const r = await api.setConfluenceAccount(body);
    this.account = r;
    this.token.value = "";
    this.token.placeholder = r.tokenSet ? "Saved (type to replace)" : "API token";
    return r.name;
  }

  async remove(): Promise<void> {
    await api.setConfluenceAccount({ url: "", email: "", token: "" });
    await this.load();
  }

  focus(): void {
    (this.url.value ? (this.token.placeholder.startsWith("Saved") ? this.url : this.token) : this.url).focus();
  }
}

/** Settings → Links → "Confluence account…": see, change or remove the account on this computer. */
export async function accountDialog(): Promise<void> {
  const form = new AccountForm();
  const status = h("span", { class: "dialog-status", role: "status" });
  const saveBtn = h("button", { type: "submit", class: "btn btn-primary" }, "Save") as HTMLButtonElement;
  const removeBtn = h("button", { type: "button", class: "btn", hidden: true }, "Remove account") as HTMLButtonElement;
  const close = () => backdrop.remove();
  const run = async (what: () => Promise<string>) => {
    saveBtn.disabled = removeBtn.disabled = true;
    status.className = "dialog-status";
    try {
      status.textContent = await what();
      status.classList.add("good");
      removeBtn.hidden = !form.ready;
    } catch (err) {
      status.textContent = (err as Error).message;
      status.classList.add("bad");
    } finally {
      saveBtn.disabled = removeBtn.disabled = false;
    }
  };
  removeBtn.onclick = () =>
    void run(async () => {
      await form.remove();
      return "Removed. Linked notes stay linked; they sync again once an account is set up.";
    });
  const panel = h(
    "form",
    {
      class: "dialog confluence-dialog",
      role: "dialog",
      "aria-label": "Confluence account",
      onsubmit: (e: Event) => {
        e.preventDefault();
        void run(async () => {
          status.textContent = "Checking with Confluence…";
          return `Saved. Signed in as ${await form.save()}.`;
        });
      },
    },
    h("header", { class: "dialog-head" }, h("h2", {}, "Confluence account"), h("button", { type: "button", class: "icon-btn", "aria-label": "Close", html: icons.close, onclick: close })),
    h("div", { class: "dialog-body" }, h("p", { class: "field-help" }, "Used by notes linked to Confluence pages (right-click a note in the list). Kept on this computer only."), form.el),
    h("footer", { class: "dialog-foot" }, status, h("span", { class: "spacer" }), removeBtn, h("button", { type: "button", class: "btn", onclick: close }, "Close"), saveBtn),
  );
  const backdrop = h("div", { class: "dialog-backdrop", onmousedown: (e: MouseEvent) => e.target === backdrop && close() }, panel);
  backdrop.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      close();
    }
  });
  document.body.append(backdrop);
  try {
    await form.load();
    removeBtn.hidden = !form.ready;
    form.focus();
  } catch (err) {
    status.textContent = (err as Error).message;
  }
}

export class ConfluenceUi {
  private readonly statuses = new Map<string, ConfluenceStatusDto>();
  private readonly lastSync = new Map<string, number>();
  private readonly listeners: ((s: ConfluenceStatusDto) => void)[] = [];

  onStatus(fn: (s: ConfluenceStatusDto) => void): void {
    this.listeners.push(fn);
  }

  /** From the server's "confluence" events and from our own calls. */
  update(s: ConfluenceStatusDto): void {
    this.statuses.set(s.path, s);
    for (const fn of this.listeners) fn(s);
  }

  status(path: string): ConfluenceStatusDto | undefined {
    return this.statuses.get(path);
  }

  /** Bring a note and its page together now (quietly unless something goes wrong). */
  async sync(path: string, resolve?: "page" | "note", quiet = true): Promise<void> {
    this.lastSync.set(path, Date.now());
    try {
      const s = await api.confluenceSync(path, resolve);
      this.update(s);
      if (!quiet && s.state === "synced") toast(s.message || "In step with Confluence.", "info", [], 2500);
      if (s.state === "error" && !quiet) toast(s.message, "error");
    } catch (err) {
      if (!quiet) toast((err as Error).message, "error");
    }
  }

  /** A linked note came into view: pull the page's changes, unless that was done a moment ago. */
  opened(path: string, minGapMs = 30_000): void {
    const known = this.statuses.get(path);
    if (known) for (const fn of this.listeners) fn(known); // the chip that just appeared shows it at once
    if (Date.now() - (this.lastSync.get(path) ?? 0) < minGapMs) return;
    void this.sync(path);
  }

  menuItems(path: string, url: string): MenuItem[] {
    const s = this.statuses.get(path);
    const items: MenuItem[] = [];
    if (s?.state === "conflict") {
      items.push({ label: "Keep this note (send it to Confluence)", run: () => void this.sync(path, "note", false) });
      items.push({ label: "Keep Confluence's page (replace this note)", run: () => void this.sync(path, "page", false) });
    }
    items.push({ label: "Sync with Confluence now", run: () => void this.sync(path, undefined, false) });
    items.push({ label: "Open in Confluence", run: () => openOutside(s?.webUrl || url) });
    if (s?.state === "error") items.push({ label: "Confluence account…", run: () => void accountDialog() });
    items.push({
      label: "Unlink from Confluence",
      danger: true,
      run: () =>
        void api.confluenceUnlink(path).then(
          (st) => {
            this.update(st);
            toast("Unlinked. The note and the page are separate again.", "info", [], 3000);
          },
          (err: Error) => toast(err.message, "error"),
        ),
    });
    return items;
  }

  /** The "Link to a Confluence page" dialog. `bodyEmpty`: the note has nothing but its title (start from the page then). */
  async linkDialog(path: string, title: string, bodyEmpty: boolean): Promise<void> {
    const form = new AccountForm();
    const status = h("span", { class: "dialog-status", role: "status" });
    const address = h("input", { class: "text-input", type: "url", placeholder: "https://your-site.atlassian.net/wiki/spaces/…/pages/123456/…", spellcheck: "false", "aria-label": "Page address" }) as HTMLInputElement;
    const fromPage = h("input", { type: "radio", name: "confluence-start", value: "page" }) as HTMLInputElement;
    const fromNote = h("input", { type: "radio", name: "confluence-start", value: "note" }) as HTMLInputElement;
    // The page is the shared, live document: starting from it is the default. A note with text of its
    // own keeps that text in the Trash when it's replaced (git has it only if a sync committed it).
    fromPage.checked = true;
    const accountSection = h("section", { hidden: true }, h("h3", {}, "Your Confluence account"), form.el);
    const linkBtn = h("button", { type: "submit", class: "btn btn-primary" }, "Link") as HTMLButtonElement;
    const submit = async () => {
      linkBtn.disabled = true;
      try {
        if (!accountSection.hidden) {
          status.textContent = "Checking your account…";
          const who = await form.save();
          status.textContent = `Signed in as ${who}.`;
        }
        if (!address.value.trim()) {
          status.textContent = "Paste the page's address.";
          address.focus();
          return;
        }
        status.textContent = "Linking…";
        const s = await api.confluenceLink(path, address.value.trim(), fromNote.checked ? "note" : "page");
        this.lastSync.set(path, Date.now());
        this.update(s);
        close();
        toast(s.message || "Linked to Confluence.", "info", [], 3500);
      } catch (err) {
        status.textContent = (err as Error).message;
        if (/account|token|email|address/i.test((err as Error).message) && accountSection.hidden && !/page address|isn't a page|another site|is on /i.test((err as Error).message)) accountSection.hidden = false;
      } finally {
        linkBtn.disabled = false;
      }
    };
    const close = () => backdrop.remove();
    const panel = h(
      "form",
      {
        class: "dialog confluence-dialog",
        role: "dialog",
        "aria-label": "Link to a Confluence page",
        onsubmit: (e: Event) => {
          e.preventDefault();
          void submit();
        },
      },
      h("header", { class: "dialog-head" }, h("h2", {}, "Link to a Confluence page"), h("button", { type: "button", class: "icon-btn", "aria-label": "Close", html: icons.close, onclick: close })),
      h(
        "div",
        { class: "dialog-body" },
        h(
          "p",
          { class: "field-help" },
          `"${title}" becomes another way to edit the page: what you save here goes to Confluence, and changes made in Confluence come back here. Git sync carries on as usual.`,
        ),
        accountSection,
        h(
          "section",
          {},
          h("h3", {}, "The page"),
          h("label", { class: "field" }, h("span", { class: "field-label" }, "Page address"), address, h("span", { class: "field-help" }, "Open the page in your browser and copy the address bar.")),
          h(
            "fieldset",
            { class: "confluence-start" },
            h("legend", { class: "field-label" }, "Start from"),
            h("label", {}, fromPage, " The page", h("span", { class: "field-help" }, bodyEmpty ? " — this note shows the page" : " — this note's text is replaced by the page (its old text goes to the Trash)")),
            h("label", {}, fromNote, " This note", h("span", { class: "field-help" }, " — the page's content is replaced by this note (Confluence keeps the old version in its history)")),
          ),
        ),
      ),
      h("footer", { class: "dialog-foot" }, status, h("span", { class: "spacer" }), h("button", { type: "button", class: "btn", onclick: close }, "Cancel"), linkBtn),
    );
    const backdrop = h("div", { class: "dialog-backdrop", onmousedown: (e: MouseEvent) => e.target === backdrop && close() }, panel);
    backdrop.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
      }
    });
    document.body.append(backdrop);
    address.focus();
    try {
      const a = await form.load();
      if (!a.url || !a.tokenSet) {
        accountSection.hidden = false;
        form.focus();
      }
    } catch (err) {
      status.textContent = (err as Error).message;
    }

  }
}
