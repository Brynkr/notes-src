// Settings dialog and first-run setup screen.

import type { AppInfo, SettingsDto, SettingsPatch } from "../../shared/types.ts";
import { api } from "../api.ts";
import { h, icons, toast } from "./dom.ts";
import type { Appearance } from "../appearance/prefs.ts";

type TabSize = Appearance["tabSize"];
type IdeLevel = Appearance["ideLevel"];
const IDE_LEVEL_NAMES: Record<IdeLevel, string> = { basic: "Basic: fast, simple code editing", comprehensive: "Comprehensive: a full IDE, with language servers" };

type Field = HTMLInputElement | HTMLSelectElement;

function row(label: string, control: Node, hint?: string | Node): HTMLElement {
  return h("label", { class: "field" }, h("span", { class: "field-label" }, label), control, hint ? h("span", { class: "field-hint" }, hint) : null);
}

function input(attrs: Record<string, unknown>): HTMLInputElement {
  return h("input", { class: "text-input", spellcheck: "false", autocomplete: "off", ...attrs });
}

async function copyText(text: string, fallbackEl?: HTMLElement): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast("Copied.", "info", [], 2500);
  } catch {
    // Not a secure context (e.g. http on the home network): select it instead.
    if (fallbackEl) {
      const range = document.createRange();
      range.selectNodeContents(fallbackEl);
      getSelection()?.removeAllRanges();
      getSelection()?.addRange(range);
    }
    toast("Press Ctrl+C to copy the selected text.", "info", [], 4000);
  }
}

function sshKeyBlock(key: string | null): HTMLElement | null {
  if (!key) return null;
  const pre = h("code", { class: "ssh-key" }, key);
  return h(
    "div",
    { class: "ssh-box" },
    h("p", {}, "This machine's SSH key. To let it sync over SSH, add it on GitHub: your notes repo → Settings → Deploy keys → Add deploy key, and tick “Allow write access”."),
    pre,
    h("button", { type: "button", class: "btn btn-small", onclick: () => copyText(key, pre) }, "Copy key"),
  );
}

/** "Test connection" button + result line for a remote URL input. */
function remoteTester(urlInput: HTMLInputElement): { button: HTMLButtonElement; result: HTMLElement } {
  const result = h("span", { class: "test-result", "aria-live": "polite" });
  const button = h(
    "button",
    {
      type: "button",
      class: "btn btn-small",
      onclick: async () => {
        const url = urlInput.value.trim();
        if (!url) {
          result.textContent = "Enter a URL first.";
          result.className = "test-result bad";
          return;
        }
        button.disabled = true;
        result.textContent = "Checking… (a GitHub sign-in window may open)";
        result.className = "test-result";
        try {
          const r = await api.testRemote(url);
          result.textContent = r.message;
          result.className = `test-result ${r.ok ? "good" : "bad"}`;
        } catch (err) {
          result.textContent = (err as Error).message;
          result.className = "test-result bad";
        } finally {
          button.disabled = false;
        }
      },
    },
    "Test connection",
  );
  return { button, result };
}

// --- settings dialog ------------------------------------------------------------

/** Options kept on this device (applied at once, not by Save). */
export interface DeviceOptions {
  performance(): boolean;
  setPerformance(on: boolean): void;
  jamaPreview(): boolean;
  setJamaPreview(on: boolean): void;
  jamaReader(): boolean;
  setJamaReader(on: boolean): void;
  /** The Tab widths on offer (passed in: this dialog is its own chunk, so it imports types only). */
  tabSizes: readonly TabSize[];
  tabSize(): TabSize;
  setTabSize(n: TabSize): void;
  bulletTab(): boolean;
  setBulletTab(on: boolean): void;
  /** IDE mode's levels (passed in, like the Tab widths). */
  ideLevels: readonly IdeLevel[];
  ideLevel(): IdeLevel;
  setIdeLevel(level: IdeLevel): void;
  /** Language servers can run here (never over the network): Comprehensive is on offer. */
  languageServersHere(): boolean;
  /** RemoteVnV test runs (IDE mode, Work mode): the three texts, and whether runs can happen here (a terminal). */
  testRun: { script(): string; repos(): string; prefixes(): string; set(patch: { testScript?: string; testRepos?: string; testPrefixes?: string }): void; here(): boolean };
  openDiagnostics(): void;
}

export class SettingsDialog {
  readonly el: HTMLElement;
  private readonly body: HTMLElement;
  private readonly status: HTMLElement;
  private settings: SettingsDto | null = null;
  private fields = new Map<keyof SettingsPatch, Field>();
  private readonly onClosed: () => void;
  private readonly beforeApply: () => Promise<void>;

  private readonly openKeyboard: () => void;
  private readonly device: DeviceOptions;

  constructor(opts: { onClosed: () => void; beforeApply: () => Promise<void>; openKeyboard: () => void; device: DeviceOptions }) {
    this.onClosed = opts.onClosed;
    this.openKeyboard = opts.openKeyboard;
    this.device = opts.device;
    this.beforeApply = opts.beforeApply;
    this.body = h("div", { class: "dialog-body" });
    this.status = h("span", { class: "dialog-status", "aria-live": "polite" });
    const panel = h(
      "form",
      {
        class: "dialog",
        role: "dialog",
        "aria-label": "Settings",
        onsubmit: (e: Event) => {
          e.preventDefault();
          void this.save();
        },
        onkeydown: (e: KeyboardEvent) => {
          if (e.key === "Escape") this.close();
        },
      },
      h("header", { class: "dialog-head" }, h("h2", {}, "Settings"), h("button", { type: "button", class: "icon-btn", "aria-label": "Close", html: icons.close, onclick: () => this.close() })),
      this.body,
      h("footer", { class: "dialog-foot" }, this.status, h("span", { class: "spacer" }), h("button", { type: "button", class: "btn", onclick: () => this.close() }, "Close"), h("button", { type: "submit", class: "btn btn-primary" }, "Save")),
    );
    this.el = h("div", { class: "dialog-backdrop", hidden: true, onmousedown: (e: MouseEvent) => e.target === this.el && this.close() }, panel);
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  async show(): Promise<void> {
    this.el.hidden = false;
    this.status.textContent = "";
    this.body.replaceChildren(h("p", { class: "muted" }, "Loading…"));
    try {
      this.settings = await api.settings();
      this.render();
      this.body.querySelector<HTMLElement>("input")?.focus();
    } catch (err) {
      this.body.replaceChildren(h("p", { class: "bad" }, `Couldn't load settings: ${(err as Error).message}`));
    }
  }

  close(): void {
    if (this.el.hidden) return;
    this.el.hidden = true;
    this.onClosed();
  }

  private bind<K extends keyof SettingsPatch>(key: K, el: Field): Field {
    this.fields.set(key, el);
    return el;
  }

  private render(): void {
    const s = this.settings!;
    this.fields.clear();
    const cli = new Set(s.fromCommandLine);
    const cliNote = (k: string) => (cli.has(k) ? " Currently set by a command-line option, which wins until the app is started without it." : "");

    const remoteUrl = input({ value: s.remoteUrl ?? "", placeholder: "git@github.com:you/notes.git" }) as HTMLInputElement;
    this.bind("remoteUrl", remoteUrl);
    const tester = remoteTester(remoteUrl);

    const syncOn = h("input", { type: "checkbox", class: "check" }) as HTMLInputElement;
    syncOn.checked = s.sync;
    this.bind("sync", syncOn);

    const hostSel = h(
      "select",
      { class: "text-input" },
      h("option", { value: "127.0.0.1" }, "This computer only"),
      h("option", { value: "0.0.0.0" }, "Home network (other devices, password required)"),
    ) as HTMLSelectElement;
    hostSel.value = s.host === "0.0.0.0" ? "0.0.0.0" : "127.0.0.1";
    this.bind("host", hostSel);

    const tabSel = h("select", { class: "text-input tab-size", onchange: () => this.device.setTabSize(Number(tabSel.value) as TabSize) }, ...this.device.tabSizes.map((n) => h("option", { value: String(n) }, `${n} spaces`))) as HTMLSelectElement;
    tabSel.value = String(this.device.tabSize());

    // IDE mode's level, and (for Comprehensive) which language servers this computer has.
    const serversEl = h("p", { class: "field-hint ide-servers" });
    const showServers = () => {
      serversEl.textContent = "";
      if (this.device.ideLevel() !== "comprehensive") return;
      if (!this.device.languageServersHere()) {
        serversEl.textContent = "Not available here: language servers only run in Notes on your own computer, not over the network. IDE mode stays Basic on this device.";
        return;
      }
      serversEl.textContent = "Looking for language servers…";
      api.lspInfo().then(
        (info) => serversEl.replaceChildren(...info.servers.flatMap((sv) => [h("span", { class: sv.name ? "good" : "bad" }, sv.name ? `${sv.label}: ${sv.name} found. ` : `${sv.label}: none found. `), sv.name ? "" : sv.install + " "])),
        (err: Error) => (serversEl.textContent = `Couldn't look for language servers: ${err.message}`),
      );
    };
    const levelSel = h(
      "select",
      {
        class: "text-input ide-level",
        onchange: () => {
          this.device.setIdeLevel(levelSel.value as IdeLevel);
          showServers();
        },
      },
      ...this.device.ideLevels.map((l) => h("option", { value: l }, IDE_LEVEL_NAMES[l])),
    ) as HTMLSelectElement;
    levelSel.value = this.device.ideLevel();
    showServers();

    // RemoteVnV test runs: kept on this device and applied as they're typed (not by Save).
    const tr = this.device.testRun;
    const testScript = input({ class: "text-input test-script", value: tr.script(), placeholder: "pyIntegrationTestFramework/…/RemoteVnV.sh", onchange: () => tr.set({ testScript: testScript.value }) });
    const testRepos = input({ class: "text-input test-repos", value: tr.repos(), placeholder: "pyIntegrationTestFramework", onchange: () => tr.set({ testRepos: testRepos.value }) });
    const testPrefixes = input({ class: "text-input test-prefixes", value: tr.prefixes(), placeholder: "test_, manual_", onchange: () => tr.set({ testPrefixes: testPrefixes.value }) });

    const pwInput = input({ type: "password", placeholder: s.hasPassword ? "New password" : "At least 8 characters", autocomplete: "new-password" });

    this.body.replaceChildren(
      h("section", {}, h("h3", {}, "Notes folder"),
        row("Folder", this.bind("repoPath", input({ value: s.repoPath })), "Changing it switches to that folder right away." + cliNote("repoPath")),
        row("Notes inside it", this.bind("notesDir", input({ value: s.notesDir })), "Use . for the top of the folder, or a subfolder like notes."),
      ),
      h("section", {}, h("h3", {}, "Sync"),
        h("label", { class: "check-row" }, syncOn, " Sync this folder with git"),
        row("Repository URL", h("div", { class: "inline" }, remoteUrl, tester.button), tester.result),
        sshKeyBlock(s.sshPublicKey),
        h("div", { class: "grid-2" },
          row("Sync after typing stops (s)", this.bind("syncIdleSeconds", input({ type: "number", min: "2", max: "3600", value: String(s.syncIdleSeconds) }))),
          row("Also sync every (s, 0 = never)", this.bind("syncIntervalSeconds", input({ type: "number", min: "0", max: "86400", value: String(s.syncIntervalSeconds) }))),
          row("Branch", this.bind("branch", input({ value: s.branch }))),
          row("Remote name", this.bind("remote", input({ value: s.remote }))),
        ),
      ),
      h("section", {}, h("h3", {}, "This machine"),
        row("Name", this.bind("machineName", input({ value: s.machineName })), "Shown in sync history and on conflict copies."),
      ),
      h("section", {}, h("h3", {}, "Editor (this device)"),
        row("Tab width", tabSel, "How many spaces the Tab key makes. In a note they go in at the cursor; with text selected, Tab indents the lines and Shift+Tab takes an indent off. Code files follow their .editorconfig or their own indentation first."),
        h("label", { class: "check-row" },
          h("input", {
            type: "checkbox",
            class: "check bullet-tab-toggle",
            checked: this.device.bulletTab(),
            onchange: (e: Event) => this.device.setBulletTab((e.target as HTMLInputElement).checked),
          }),
          " Enhanced bullet points",
        ),
        h("p", { class: "field-hint" }, "Tab on a line that starts with “-” or “.” (also “*”, “+” or a number like “1.”) indents the whole bullet by one Tab, wherever the cursor is. Off: Tab puts spaces at the cursor there too. Both apply at once."),
      ),
      h("section", {}, h("h3", {}, "IDE mode (this device)"),
        row("Level", levelSel, "Basic keeps code editing as light as it can be: the file tree, find in files, the outline, go to symbol, word completions and change marks. Comprehensive adds what a language server knows about C, C++ and Python: problems as you type and in a Problems panel (Ctrl+Alt+P), completions with documentation, parameter hints, go to definition (F12 or Ctrl+click), find references (Shift+F12), rename (F2), formatting (Shift+Alt+F), quick fixes (Ctrl+.) and header ↔ source (Alt+O). It needs clangd (C, C++) or Pyright (Python) installed on this computer. Nothing of it is loaded or run in Basic or in notes mode, and performance mode switches it off. Applies at once."),
        serversEl,
      ),
      h("section", { class: "settings-testrun" }, h("h3", {}, "Test runs with RemoteVnV (this device)"),
        h("p", { class: "field-hint" }, tr.here()
          ? "In Work mode with IDE mode on: in a Python testware repository, right-click a test (the line of its “def”, or its row in the Outline tab) to run “rv <product> <test> <flags>” in a tab of the terminal. Alt+T runs the test the cursor is in with the product and flags used last, Alt+Shift+T asks for them first, and Alt+Shift+R runs the last test again. The run starts at the top of the repository."
          : "Not available here: test runs happen in the terminal, which is only in Notes on your own computer, not over the network."),
        row("RemoteVnV script", testScript, "Where RemoteVnV.sh is: a full path, or a path inside the repository such as pyIntegrationTestFramework/tools/RemoteVnV.sh. Leave empty to use the RemoteVnV.sh found in the test's repository."),
        h("div", { class: "grid-2" },
          row("Testware folders", testRepos, "A Python file with one of these folders on its path counts as testware. Separate several with commas."),
          row("A test's name starts with", testPrefixes),
        ),
      ),
      h("section", {}, h("h3", {}, "Performance (this device)"),
        h("label", { class: "check-row" },
          h("input", {
            type: "checkbox",
            class: "check perf-toggle",
            checked: this.device.performance(),
            onchange: (e: Event) => this.device.setPerformance((e.target as HTMLInputElement).checked),
          }),
          " Performance mode",
        ),
        h("p", { class: "field-hint" }, "Keeps typing as light as possible: no image previews, code-block colours in notes, Jama links, matching-word or current-line highlights, spell check, minimap, animations or shadows. Applies at once. Also the ⚡ button in the top bar."),
        h("button", { type: "button", class: "btn btn-small", onclick: () => this.device.openDiagnostics() }, "Diagnostics…"),
      ),
      h("section", {}, h("h3", {}, "Keyboard"),
        h("div", { class: "inline" },
          h("button", { type: "button", class: "btn btn-small", onclick: () => this.openKeyboard() }, "Keyboard shortcuts…"),
          h("span", { class: "field-hint" }, "Sublime Text–style defaults; change any of them. Kept on this device."),
        ),
      ),
      h("section", {}, h("h3", {}, "Links"),
        row("Jama address", this.bind("jamaUrl", input({ value: s.jamaUrl, placeholder: "https://yourcompany.jamacloud.com" })), "Jama IDs in your notes (like PROJ-REQ-123 or GID-4567) become links. Ctrl+click opens Jama's search for the ID, or the item itself in the Jama reader when that's switched on. Leave empty to turn off."),
        this.jamaSection(s),
        h("div", { class: "inline" },
          h("button", { type: "button", class: "btn btn-small confluence-account-btn", onclick: () => void import("./confluence.ts").then((m) => m.accountDialog()) }, "Confluence account…"),
          h("span", { class: "field-hint" }, "For notes linked to Confluence pages (right-click a note). Kept on this computer."),
        ),
      ),
      h("section", {}, h("h3", {}, "Access"),
        h("div", { class: "grid-2" },
          row("Who can connect", this.bind("host", hostSel), cliNote("host")),
          row("Port", this.bind("port", input({ type: "number", min: "1024", max: "65535", value: String(s.port) }))),
        ),
        row(
          "Tailscale name(s)",
          this.bind("allowedHosts", input({ value: s.allowedHosts.join(", "), placeholder: "pi.your-tailnet.ts.net" })),
          "For access away from home through “tailscale serve”. See the README. Requires a password.",
        ),
        h("div", { class: "field" },
          h("span", { class: "field-label" }, s.hasPassword ? "Password (set)" : "Password (not set)"),
          h("div", { class: "inline" },
            pwInput,
            h("button", { type: "button", class: "btn btn-small", onclick: () => this.setPassword(pwInput.value) }, s.hasPassword ? "Change" : "Set"),
            s.hasPassword ? h("button", { type: "button", class: "btn btn-small", onclick: () => this.setPassword(null) }, "Remove") : null,
          ),
        ),
      ),
      h("section", { class: "about" }, h("h3", {}, "About"),
        h("p", {}, `Notes ${s.build}`),
        h("p", { class: "muted" }, "Settings file: ", h("code", {}, s.configFile)),
        h("p", { class: "muted" }, "Search index and logs: ", h("code", {}, s.dataDir)),
      ),
    );
  }

  private patch(): SettingsPatch {
    const s = this.settings!;
    const p: SettingsPatch = {};
    const val = (k: keyof SettingsPatch) => this.fields.get(k);
    const str = (k: keyof SettingsPatch) => (val(k) as HTMLInputElement).value.trim();
    if (str("repoPath") !== s.repoPath) p.repoPath = str("repoPath");
    if (str("notesDir") !== s.notesDir) p.notesDir = str("notesDir");
    if (str("remoteUrl") !== (s.remoteUrl ?? "")) p.remoteUrl = str("remoteUrl") || null;
    if ((val("sync") as HTMLInputElement).checked !== s.sync) p.sync = (val("sync") as HTMLInputElement).checked;
    if (Number(str("syncIdleSeconds")) !== s.syncIdleSeconds) p.syncIdleSeconds = Number(str("syncIdleSeconds"));
    if (Number(str("syncIntervalSeconds")) !== s.syncIntervalSeconds) p.syncIntervalSeconds = Number(str("syncIntervalSeconds"));
    if (str("branch") !== s.branch) p.branch = str("branch");
    if (str("remote") !== s.remote) p.remote = str("remote");
    if (str("machineName") !== s.machineName) p.machineName = str("machineName");
    if (str("jamaUrl") !== s.jamaUrl) p.jamaUrl = str("jamaUrl");
    if (str("jamaClientId") !== s.jamaClientId) p.jamaClientId = str("jamaClientId");
    if (this.jamaSecret && this.jamaSecret.value.trim()) p.jamaClientSecret = this.jamaSecret.value.trim();
    const keep = val("jamaCacheOnDisk") as HTMLInputElement | undefined;
    if (keep && keep.checked !== s.jamaCacheOnDisk) p.jamaCacheOnDisk = keep.checked;
    const host = (val("host") as HTMLSelectElement).value;
    if (host !== (s.host === "0.0.0.0" ? "0.0.0.0" : "127.0.0.1")) p.host = host;
    if (Number(str("port")) !== s.port) p.port = Number(str("port"));
    const hosts = str("allowedHosts").split(/[\s,]+/).filter(Boolean).join(", ");
    if (hosts !== s.allowedHosts.join(", ")) p.allowedHosts = hosts ? hosts.split(", ") : [];
    return p;
  }

  private async save(): Promise<void> {
    const p = this.patch();
    if (!Object.keys(p).length) {
      this.status.textContent = "Nothing changed.";
      return;
    }
    this.status.textContent = "Saving…";
    this.status.className = "dialog-status";
    try {
      await this.beforeApply();
      const r = await api.updateSettings(p);
      this.settings = r.settings;
      this.render();
      this.status.textContent = r.message;
      this.status.className = `dialog-status ${r.restartRequired ? "warn" : "good"}`;
    } catch (err) {
      this.status.textContent = (err as Error).message;
      this.status.className = "dialog-status bad";
    }
  }

  private jamaSecret: HTMLInputElement | null = null;

  /** Hover previews: the API client (ID in settings, secret in the OS credential store) and a per-device switch. */
  private jamaSection(s: SettingsDto): HTMLElement {
    const store = s.jamaSecretStore;
    const secret = input({
      type: "password",
      class: "text-input jama-secret",
      autocomplete: "off",
      placeholder: s.jamaSecretSet ? `Saved in ${store ?? "the credential store"}: type to replace` : "Client secret",
      disabled: !store,
    });
    this.jamaSecret = secret;
    const keepOnDisk = h("input", { type: "checkbox", class: "check jama-cache-toggle" });
    keepOnDisk.checked = s.jamaCacheOnDisk;
    const result = h("span", { class: "field-hint jama-test-result", "aria-live": "polite" });
    const test = async () => {
      result.textContent = "Testing…";
      result.className = "field-hint jama-test-result";
      try {
        const r = await api.jamaTest({
          url: (this.fields.get("jamaUrl") as HTMLInputElement).value.trim(),
          clientId: (this.fields.get("jamaClientId") as HTMLInputElement).value.trim(),
          secret: secret.value.trim() || undefined,
        });
        result.textContent = r.message;
        result.classList.add("good");
      } catch (err) {
        result.textContent = (err as Error).message;
        result.classList.add("bad");
      }
    };
    const remove = async () => {
      try {
        const r = await api.updateSettings({ jamaClientSecret: null });
        this.settings = r.settings;
        this.render();
        this.status.textContent = "Jama secret removed.";
        this.status.className = "dialog-status good";
      } catch (err) {
        this.status.textContent = (err as Error).message;
        this.status.className = "dialog-status bad";
      }
    };
    return h(
      "div",
      { class: "jama-api" },
      h(
        "div",
        { class: "grid-2" },
        row("Jama API client ID", this.bind("jamaClientId", input({ value: s.jamaClientId, autocomplete: "off", spellcheck: "false" }))),
        row("Client secret", secret),
      ),
      h(
        "p",
        { class: "field-hint" },
        store
          ? `For the preview when you hover over a Jama ID, and for the Jama reader. In Jama: your profile → Set API Credentials. The secret is kept only in ${store}, never in the settings file, and only sent to the address it was saved with (change the address and enter it again).`
          : "Previews and the Jama reader need a credential store, and none was found on this machine (on Linux: install secret-tool and a keyring such as GNOME Keyring).",
      ),
      h(
        "div",
        { class: "inline" },
        h("button", { type: "button", class: "btn btn-small jama-test", onclick: () => void test() }, "Test"),
        s.jamaSecretSet ? h("button", { type: "button", class: "btn btn-small", onclick: () => void remove() }, "Remove secret") : null,
        result,
      ),
      h(
        "label",
        { class: "check-row jama-preview-row" },
        h("input", {
          type: "checkbox",
          class: "check jama-preview-toggle",
          checked: this.device.jamaPreview(),
          onchange: (e: Event) => this.device.setJamaPreview((e.target as HTMLInputElement).checked),
        }),
        " Show a preview when hovering over a Jama ID (this device)",
      ),
      h(
        "label",
        { class: "check-row jama-reader-row" },
        h("input", {
          type: "checkbox",
          class: "check jama-reader-toggle",
          checked: this.device.jamaReader(),
          onchange: (e: Event) => this.device.setJamaReader((e.target as HTMLInputElement).checked),
        }),
        " Jama reader: open Jama IDs in a panel beside the note (Work mode, this device)",
      ),
      h("label", { class: "check-row jama-cache-row" }, this.bind("jamaCacheOnDisk", keepOnDisk), " Keep the items the reader has read on this computer, so they open at once next time"),
      h(
        "p",
        { class: "field-hint" },
        `They're kept in Notes' data folder (${s.dataDir}), never in your notes, so they aren't synced or sent to GitHub. Switched off, what was kept is deleted, items are held only in memory while Notes runs, and their pictures aren't kept by the browser. Either way the reader remembers, on this device, the names of the last few items you read.`,
      ),
    );
  }

  private async setPassword(pw: string | null): Promise<void> {
    try {
      const r = await api.setPassword(pw);
      this.status.textContent = r.message;
      this.status.className = "dialog-status good";
      this.settings = await api.settings();
      this.render();
    } catch (err) {
      this.status.textContent = (err as Error).message;
      this.status.className = "dialog-status bad";
    }
  }
}

// --- first-run setup ----------------------------------------------------------------

export function renderSetup(root: HTMLElement, info: AppInfo, sshKey: string | null): void {
  const folder = input({ value: info.repoPath || info.defaultRepoPath, "aria-label": "Notes folder" });
  const url = input({ placeholder: "git@github.com:you/notes.git  (optional)", "aria-label": "Repository URL" });
  const machine = input({ value: info.machineName, "aria-label": "Machine name" });
  const tester = remoteTester(url);
  const result = h("p", { class: "setup-result", "aria-live": "polite" }, info.setupError ?? "");
  if (info.setupError) result.classList.add("bad");
  const go = h("button", { type: "submit", class: "btn btn-primary btn-big" }, "Start writing");

  root.replaceChildren(
    h(
      "div",
      { class: "setup" },
      h(
        "form",
        {
          class: "setup-card",
          onsubmit: async (e: Event) => {
            e.preventDefault();
            go.disabled = true;
            result.className = "setup-result";
            result.textContent = url.value.trim() ? "Setting up… (cloning can take a moment; a GitHub sign-in window may open)" : "Setting up…";
            try {
              await api.setup({ repoPath: folder.value.trim(), remoteUrl: url.value.trim() || null, machineName: machine.value.trim() });
              location.reload();
            } catch (err) {
              result.textContent = (err as Error).message;
              result.className = "setup-result bad";
              go.disabled = false;
            }
          },
        },
        h("img", { src: "/icon-192.webp", alt: "", class: "setup-icon", width: "56", height: "56" }),
        h("h1", {}, "Set up your notes"),
        h("p", { class: "muted" }, "Notes are plain Markdown files in a folder. Sync keeps that folder the same on all your devices through a private GitHub repository."),
        h(
          "ol",
          { class: "setup-steps" },
          h("li", {}, "Create an empty private repository on GitHub (github.com/new), for example “notes”. Don't add a README."),
          h("li", {}, "Make sure this computer can push to GitHub (an SSH key, or Git Credential Manager on Windows)."),
          h("li", {}, "Paste the repository's URL below. You can also leave it empty and add it later in Settings."),
        ),
        row("Notes folder on this computer", folder, "An empty or new folder. Created if it doesn't exist."),
        row("GitHub repository URL", h("div", { class: "inline" }, url, tester.button), tester.result),
        sshKeyBlock(info.local ? null : sshKey),
        row("Name for this computer", machine, "Shown in sync history and on conflict copies, e.g. desktop, laptop, pi."),
        go,
        result,
      ),
    ),
  );
  folder.focus();
}
