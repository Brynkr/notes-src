// Entry point: CLI, settings, the HTTP server, and the notes runtime it serves.

import "./quiet.ts";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import type { AppInfo, ConfluenceAccountDto, DictationConfigDto, SettingsDto, SettingsPatch, SettingsResult } from "../shared/types.ts";
import { BUILD, VERSION } from "../shared/version.ts";
import {
  configFile,
  dataDir,
  defaults,
  hashPassword,
  HELP,
  isLoopback,
  loadConfigFile,
  parseArgs,
  saveConfigFile,
  type Cli,
  type Config,
} from "./config.ts";
import { openAppWindow, unpackWindow } from "./appwindow.ts";
import { log, logFile, openLog } from "./log.ts";
import { createApp, type SettingsHandlers } from "./http.ts";
import { NotesRuntime } from "./runtime.ts";
import { OutsideFolders } from "./folders.ts";
import { ViewerFiles } from "./viewer.ts";
import { Terminals } from "./terminal.ts";
import { LanguageServers } from "./lsp.ts";
import { MusicLibrary } from "./music.ts";
import { MusicGenres } from "./musicgenres.ts";
import { Podcasts } from "./podcasts.ts";
import { Audiobooks } from "./audiobooks.ts";
import { GlobalKeys } from "./hotkeys.ts";
import { SystemVolume } from "./sysvolume.ts";
import { JAMA_SECRET_KEY, JamaClient } from "./jama.ts";
import { JamaReader } from "./jamareader.ts";
import { Dictation, DictationError, findOnPath } from "./dictation.ts";
import { CONFLUENCE_TOKEN_KEY, ConfluenceClient, ConfluenceError, ConfluenceSync, normalizeSiteUrl, type ConfluenceCreds } from "./confluence.ts";
import { MemorySecrets, systemSecrets } from "./secrets.ts";
import { isSea, seaAsset } from "./sea.ts";
import {
  defaultRepoPath,
  getRemoteUrl,
  setRemoteUrl,
  SettingsError,
  setupRepo,
  testRemote,
  validateFolder,
  validateHosts,
  validateJamaUrl,
  validateJamaClientId,
  validateJamaSecret,
  validateMusicFolder,
  validateMusicFolders,
  validateMachineName,
  validateName,
  validateNotesDir,
  validateRemoteUrl,
  validateSeconds,
} from "./settings.ts";

const SEA = isSea();
/** Where server.js (and beside it web/ and the Linux window) runs from. */
const APP_DIR = SEA ? path.dirname(process.execPath) : path.dirname(fileURLToPath(import.meta.url));

/**
 * The portable exe keeps its settings and search index in a "Notes-data"
 * folder next to itself (if it can write there), so it can live on a USB
 * stick. Otherwise it uses the normal per-user folders.
 */
function usePortableDirs(): void {
  const base = path.join(path.dirname(process.execPath), "Notes-data");
  try {
    fs.mkdirSync(base, { recursive: true });
    const probeFile = path.join(base, ".write-test");
    fs.writeFileSync(probeFile, "");
    fs.rmSync(probeFile);
  } catch {
    return; // read-only location (e.g. Program Files)
  }
  process.env.NOTES_APP_CONFIG_DIR ??= path.join(base, "settings");
  process.env.NOTES_APP_DATA_DIR ??= path.join(base, "data");
}

async function main(): Promise<void> {
  if (SEA) usePortableDirs();
  const cli = parseArgs(process.argv.slice(2));
  // Double-clicking the exe: start in the background if needed, open the window.
  if (SEA && cli.defaulted) cli.command = "launch";
  if (cli.command === "help") return void process.stdout.write(HELP);
  if (cli.command === "version") return void console.log(VERSION);

  const fileCfg = loadConfigFile();
  if (cli.command === "set-password") {
    const [pw, again] = await promptHidden(["New password: ", "Repeat password: "]);
    if (pw === undefined || again === undefined) throw new Error("No password entered.");
    if (pw.length < 8) throw new Error("Use at least 8 characters.");
    if (pw !== again) throw new Error("Passwords did not match.");
    saveConfigFile({ ...fileCfg, passwordHash: hashPassword(pw) });
    return void console.log(`Password saved (as a hash) in ${configFile()}`);
  }
  if (cli.command === "clear-password") {
    delete fileCfg.passwordHash;
    saveConfigFile(fileCfg);
    return void console.log("Password removed.");
  }
  if (cli.command === "launch") return launch(cli, fileCfg);
  if (cli.command === "has-password") process.exit(fileCfg.passwordHash ? 0 : 1);
  if (cli.command === "running") process.exit((await probe(cli.overrides.port ?? fileCfg.port ?? defaults().port)) ? 0 : 1);
  if (cli.command === "configure") {
    saveConfigFile({ ...fileCfg, ...cli.overrides });
    return void console.log(`Saved settings to ${configFile()}`);
  }
  if (cli.command === "stop") {
    const port = cli.overrides.port ?? fileCfg.port ?? defaults().port;
    const ok = await requestShutdown(port);
    if (ok) return void console.log("Stopping the notes server (final sync first)…");
    return void console.log((await probe(port)) ? "A notes server is running but couldn't be asked to stop. End its process, or sign out and back in." : "No notes server is running.");
  }
  return serve(cli, fileCfg);
}

// ---------------------------------------------------------------------------

async function serve(cli: Cli, initialFileCfg: Partial<Config>): Promise<void> {
  startLog();
  let fileCfg = initialFileCfg;
  if (cli.save) {
    fileCfg = { ...fileCfg, ...cli.overrides };
    saveConfigFile(fileCfg);
    console.log(`Saved settings to ${configFile()}`);
  }
  let cfg: Config = { ...defaults(), ...fileCfg, ...cli.overrides };
  // Settings from before several music folders were allowed.
  cfg.musicFolders = Array.isArray(fileCfg.musicFolders) ? fileCfg.musicFolders.filter((f) => typeof f === "string" && f) : fileCfg.musicFolder ? [fileCfg.musicFolder] : [];
  const exposed = () => !isLoopback(cfg.host) || cfg.allowedHosts.length > 0;
  if (exposed() && !cfg.passwordHash && !cli.allowNoPassword) {
    throw new Error(
      `Other machines can reach this server (${!isLoopback(cfg.host) ? `listening on ${cfg.host}` : `allowed hosts: ${cfg.allowedHosts.join(", ")}`}).\n` +
        `Set a password first:  notes-app set-password\n(or pass --allow-no-password if you really mean it)`,
    );
  }

  let stopping = false;
  let runtime: NotesRuntime | null = null;
  let setupError: string | null = null;
  let switching: Promise<void> = Promise.resolve();

  async function startRuntime(): Promise<void> {
    setupError = null;
    if (!cfg.repoPath) return;
    try {
      runtime = await NotesRuntime.start(cfg);
      runtime.on("event", (ev) => app.broadcast(ev));
      if (!exposed()) {
        // Follows, positions and the playlist travel with the notes (podcastsync.ts).
        const rt = runtime;
        rt.on("podcasts", () => void podcasts.pullFromRepo());
        void podcasts.setRepo(rt.podcastRepo());
        // The music player's genres (playlists) too; read only once a page asks for them.
        rt.on("music", () => void musicGenres.pulled());
        void musicGenres.setRepo(rt.musicRepo());
      }
      console.log(`  notes:  ${runtime.notesRoot}`);
      console.log(`  sync:   ${cfg.sync ? `${cfg.remote}/${cfg.branch} as "${cfg.machineName}"` : "off"}`);
    } catch (err) {
      runtime = null;
      setupError = `Couldn't open ${cfg.repoPath}: ${(err as Error).message}`;
      console.error(setupError);
    }
  }

  /** Stop the current notes runtime and start one with the new config. */
  function reconfigure(next: Config): Promise<void> {
    switching = switching.then(async () => {
      const old = runtime;
      runtime = null;
      await podcasts.setRepo(null).catch(() => undefined); // what's waiting goes to the old folder first
      await musicGenres.setRepo(null).catch(() => undefined);
      confluence.reset(); // its link state is kept per notes folder; timers and statuses are for the old one
      if (old) await old.stop(8_000);
      cfg = next;
      await startRuntime();
      app.broadcast({ type: "reconfigured" });
    });
    return switching;
  }

  function info(): AppInfo {
    return {
      configured: runtime !== null,
      setupError,
      machineName: cfg.machineName,
      repoPath: runtime?.repoRoot ?? cfg.repoPath,
      notesDir: cfg.notesDir,
      remote: cfg.remote,
      branch: cfg.branch,
      version: VERSION,
      build: BUILD,
      defaultRepoPath: defaultRepoPath(),
      platform: process.platform,
      local: !exposed(),
      terminal: !exposed(),
      lsp: !exposed(),
      music: !exposed(),
      podcasts: !exposed(),
      audiobooks: !exposed(),
      viewers: !exposed(),
      globalKeys: !exposed() && globalKeys.available,
      systemVolume: !exposed() && systemVolume.available,
      jamaUrl: cfg.jamaUrl ?? "",
      // Still being read from the credential store (undefined) counts as set: a missing one shows in the card.
      jamaPreview: Boolean(cfg.jamaUrl && cfg.jamaClientId && cfg.jamaSecretUrl === cfg.jamaUrl && jamaSecret !== null),
      confluence: Boolean(cfg.confluenceUrl && cfg.confluenceTokenUrl === cfg.confluenceUrl && confluenceToken !== null),
      dictation: !exposed(),
      whisperReady: !exposed() && whisperReady(),
    };
  }

  async function getSettings(): Promise<SettingsDto> {
    return {
      repoPath: runtime?.repoRoot ?? cfg.repoPath,
      notesDir: cfg.notesDir,
      remote: cfg.remote,
      branch: cfg.branch,
      machineName: cfg.machineName,
      sync: cfg.sync,
      syncIdleSeconds: cfg.syncIdleSeconds,
      syncIntervalSeconds: cfg.syncIntervalSeconds,
      remoteUrl: runtime ? await getRemoteUrl(runtime.repoRoot, cfg.remote) : null,
      host: cfg.host,
      port: cfg.port,
      allowedHosts: cfg.allowedHosts,
      hasPassword: Boolean(cfg.passwordHash),
      configFile: configFile(),
      dataDir: dataDir(),
      version: VERSION,
      build: BUILD,
      fromCommandLine: Object.keys(cli.overrides),
      sshPublicKey: readSshPublicKey(),
      jamaUrl: cfg.jamaUrl ?? "",
      jamaClientId: cfg.jamaClientId ?? "",
      jamaSecretSet: Boolean(await jamaSecretForUrl()),
      jamaSecretStore: (await secrets.available().catch(() => false)) ? secrets.name : null,
      jamaCacheOnDisk: cfg.jamaCacheOnDisk !== false,
      musicFolders: cfg.musicFolders,
    };
  }

  const settings: SettingsHandlers = {
    get: getSettings,

    async update(patch: SettingsPatch): Promise<SettingsResult> {
      const next: Config = { ...cfg };
      const saved: Partial<Config> = {};
      const set = <K extends keyof Config>(k: K, v: Config[K]) => {
        next[k] = v;
        saved[k] = v;
      };
      if (patch.repoPath !== undefined) set("repoPath", validateFolder(patch.repoPath));
      if (patch.notesDir !== undefined) set("notesDir", validateNotesDir(patch.notesDir));
      if (patch.remote !== undefined) set("remote", validateName(patch.remote, "Remote name"));
      if (patch.branch !== undefined) set("branch", validateName(patch.branch, "Branch"));
      if (patch.machineName !== undefined) set("machineName", validateMachineName(patch.machineName));
      if (patch.sync !== undefined) set("sync", Boolean(patch.sync));
      if (patch.syncIdleSeconds !== undefined) set("syncIdleSeconds", validateSeconds(patch.syncIdleSeconds, "Sync delay", 2, 3600));
      if (patch.syncIntervalSeconds !== undefined) set("syncIntervalSeconds", validateSeconds(patch.syncIntervalSeconds, "Sync interval", 0, 86_400));
      if (patch.host !== undefined) set("host", String(patch.host).trim() || "127.0.0.1");
      if (patch.port !== undefined) set("port", validateSeconds(patch.port, "Port", 1024, 65_535));
      if (patch.allowedHosts !== undefined) set("allowedHosts", validateHosts(patch.allowedHosts));
      if (patch.jamaUrl !== undefined) set("jamaUrl", validateJamaUrl(patch.jamaUrl));
      if (patch.musicFolders !== undefined || patch.musicFolder !== undefined) {
        const one = patch.musicFolders === undefined ? validateMusicFolder(patch.musicFolder) : "";
        set("musicFolders", patch.musicFolders !== undefined ? validateMusicFolders(patch.musicFolders, cfg.musicFolders) : one ? [one] : []);
        saved.musicFolder = undefined; // the old one-folder setting, now in the list
      }
      if (patch.jamaClientId !== undefined) set("jamaClientId", validateJamaClientId(patch.jamaClientId));
      if (patch.jamaCacheOnDisk !== undefined) set("jamaCacheOnDisk", patch.jamaCacheOnDisk === true);
      const newSecret = patch.jamaClientSecret === undefined ? undefined : patch.jamaClientSecret === null ? "" : validateJamaSecret(patch.jamaClientSecret);
      if (patch.remoteUrl !== undefined && patch.remoteUrl !== null && patch.remoteUrl !== "") validateRemoteUrl(patch.remoteUrl);

      const nowExposed = !isLoopback(next.host) || next.allowedHosts.length > 0;
      if (nowExposed && !cfg.passwordHash) throw new SettingsError("Set a password before letting other machines reach this server.");

      // Remote URL lives in the repo's git config, not our settings file.
      let remoteChanged = false;
      if (patch.remoteUrl !== undefined && runtime && next.repoPath === cfg.repoPath) {
        const before = await getRemoteUrl(runtime.repoRoot, next.remote);
        await setRemoteUrl(runtime.repoRoot, next.remote, patch.remoteUrl);
        remoteChanged = before !== (patch.remoteUrl || null);
      }

      // The secret goes only to the OS credential store, before anything else is saved.
      if (newSecret !== undefined) {
        try {
          if (newSecret) await secrets.set(JAMA_SECRET_KEY, newSecret);
          else await secrets.delete(JAMA_SECRET_KEY);
        } catch (err) {
          throw new SettingsError(`Couldn't save the Jama secret in ${secrets.name}: ${(err as Error).message}`);
        }
        jamaSecret = newSecret || null;
        // It is this address's, from this moment: the settings may take a while to follow (reopening the
        // notes folder), and until they do it isn't the old address's secret.
        jamaSecretIsFor = next.jamaUrl;
        set("jamaSecretUrl", newSecret ? next.jamaUrl : "");
      }
      const jamaCacheChanged = (next.jamaCacheOnDisk !== false) !== (cfg.jamaCacheOnDisk !== false);
      const jamaChanged = newSecret !== undefined || next.jamaUrl !== cfg.jamaUrl || next.jamaClientId !== cfg.jamaClientId || jamaCacheChanged;

      fileCfg = { ...loadConfigFile(), ...saved };
      saveConfigFile(fileCfg);

      const restartRequired = next.host !== cfg.host || next.port !== cfg.port;
      const runtimeKeys: (keyof Config)[] = ["repoPath", "notesDir", "remote", "branch", "machineName", "sync", "syncIdleSeconds", "syncIntervalSeconds"];
      const needsReload = runtimeKeys.some((k) => next[k] !== cfg[k]);
      const hostsChanged = next.allowedHosts.join() !== cfg.allowedHosts.join();
      if (needsReload) {
        // Listening address/port keep their running values until restart.
        await reconfigure({ ...next, host: cfg.host, port: cfg.port });
        if (patch.remoteUrl !== undefined && runtime) await setRemoteUrl(runtime.repoRoot, next.remote, patch.remoteUrl);
      } else {
        // Settings that apply without reopening the notes folder.
        cfg = { ...cfg, allowedHosts: next.allowedHosts, jamaUrl: next.jamaUrl, jamaClientId: next.jamaClientId, jamaSecretUrl: next.jamaSecretUrl, jamaCacheOnDisk: next.jamaCacheOnDisk, musicFolders: next.musicFolders };
        if (remoteChanged && runtime) void runtime.syncNow();
      }
      // Once the new settings are the settings: switched off, what the Jama reader kept on this computer
      // goes (and stays gone: whatever was reading stops writing first); then the token and everything
      // read with the old address, client or secret is forgotten.
      if (jamaCacheChanged && next.jamaCacheOnDisk === false) await jamaReader.clearDisk(jamaCacheDir()).catch((err: Error) => log("jama", `cache not removed: ${err.message}`));
      if (jamaChanged) {
        jama.reset();
        jamaReader.reset();
      }
      if (next.musicFolders.join("\n") !== music.folderPaths.join("\n")) {
        cfg = { ...cfg, musicFolders: next.musicFolders };
        if (!exposed()) music.setFolders(next.musicFolders);
      }
      const message = setupError
        ? setupError
        : restartRequired
          ? "Saved. Restart the app to use the new address or port."
          : needsReload || remoteChanged || hostsChanged
            ? "Saved and applied."
            : "Saved.";
      return { settings: await getSettings(), restartRequired, message };
    },

    testRemote: (url) => testRemote(url, isLoopback(cfg.host)),

    async setup(req) {
      if (runtime) throw new SettingsError("Already set up. Use Settings to change the folder.");
      const repoPath = validateFolder(req.repoPath);
      const machineName = req.machineName ? validateMachineName(req.machineName) : cfg.machineName;
      const remoteUrl = req.remoteUrl ? validateRemoteUrl(req.remoteUrl) : null;
      const message = await setupRepo({ repoPath, remoteUrl, remote: cfg.remote, branch: cfg.branch, interactive: isLoopback(cfg.host) });
      fileCfg = { ...loadConfigFile(), repoPath, machineName, notesDir: "." };
      saveConfigFile(fileCfg);
      await reconfigure({ ...cfg, repoPath, machineName, notesDir: "." });
      if (setupError) throw new SettingsError(setupError);
      return { message };
    },

    async setPassword(password) {
      if (password === null) {
        if (exposed()) throw new SettingsError("Other machines can reach this server, so it needs a password.");
        fileCfg = { ...loadConfigFile() };
        delete fileCfg.passwordHash;
        saveConfigFile(fileCfg);
        cfg = { ...cfg, passwordHash: undefined };
        return { message: "Password removed." };
      }
      if (password.length < 8) throw new SettingsError("Use at least 8 characters.");
      const hash = hashPassword(password);
      fileCfg = { ...loadConfigFile(), passwordHash: hash };
      saveConfigFile(fileCfg);
      cfg = { ...cfg, passwordHash: hash };
      return { message: "Password saved. Your browser will ask for it next." };
    },
  };

  // Lets `notes-app stop` (installers, uninstallers) stop us even with a password set.
  // Written only once the port is ours (below), so a second copy can't replace it.
  const controlToken = randomBytes(24).toString("hex");
  const tokenFile = controlTokenFile(cfg.port);
  let starting = true;

  // IDE mode's outside folders: only when nothing but this computer can reach the server.
  const outside = new OutsideFolders({
    machineName: cfg.machineName,
    notesRoot: () => runtime?.notesRoot ?? null,
    onEvent: (ev) => app.broadcast(ev),
    onChange: (paths) => {
      fileCfg = { ...fileCfg, outsideFolders: paths };
      saveConfigFile(fileCfg);
      cfg = { ...cfg, outsideFolders: paths };
    },
  });

  // The image and PDF viewer modes read pictures and PDFs from any folder on this computer (desktop only too).
  const viewerFiles = new ViewerFiles({ notesRoot: () => runtime?.notesRoot ?? null });

  // The terminal panel (desktop only, like outside folders). On Windows the
  // pseudo-terminal helper is built beside the window exe.
  const ptyHelper = process.platform === "win32" ? path.join(SEA ? dataDir() : APP_DIR, "window", "notes-pty.exe") : null;
  const terminals = new Terminals({ ptyHelper: ptyHelper && fs.existsSync(ptyHelper) ? ptyHelper : null });

  // Language servers (IDE mode's Comprehensive level; desktop only). Made the first time a page
  // asks, so nothing of it runs in notes mode or IDE mode's Basic level.
  let languageServers: LanguageServers | null = null;

  // Jama hover previews. The client secret lives only in the OS credential store
  // (NOTES_APP_SECRETS=memory keeps it in memory instead: tests). Read once, then cached.
  const secrets = process.env.NOTES_APP_SECRETS === "memory" ? new MemorySecrets() : systemSecrets();
  let jamaSecret: string | null | undefined;
  /** The address a secret typed into Settings was typed for (undefined for the one read from the store at start: the config file says). */
  let jamaSecretIsFor: string | undefined;
  let jamaSecretLoading: Promise<string | null> | null = null;
  function getJamaSecret(): Promise<string | null> {
    if (jamaSecret !== undefined) return Promise.resolve(jamaSecret);
    jamaSecretLoading ??= secrets
      .get(JAMA_SECRET_KEY)
      .catch((err) => {
        console.error(`Jama secret: ${(err as Error).message}`);
        return null;
      })
      .then((v) => (jamaSecret ??= v));
    return jamaSecretLoading;
  }
  /** The secret, but only for the address it was saved with: a changed address never gets it. */
  async function jamaSecretForUrl(): Promise<string | null> {
    const s = await getJamaSecret();
    return s && cfg.jamaSecretUrl && cfg.jamaSecretUrl === cfg.jamaUrl && (jamaSecretIsFor === undefined || jamaSecretIsFor === cfg.jamaUrl) ? s : null;
  }
  const jama = new JamaClient({ creds: async () => ({ url: cfg.jamaUrl ?? "", clientId: cfg.jamaClientId ?? "", secret: await jamaSecretForUrl() }) });
  // The Jama reader: whole items, kept in the data folder (never in the notes) unless that's switched off.
  const jamaCacheDir = (): string => path.join(dataDir(), "jama-cache");
  // (NOTES_JAMA_FRESH_MS: how long a kept item counts as fresh. A minute; the UI tests make it short.)
  const jamaReader = new JamaReader({
    client: jama,
    cacheDir: () => (cfg.jamaCacheOnDisk !== false ? jamaCacheDir() : null),
    freshMs: Number(process.env.NOTES_JAMA_FRESH_MS) || undefined,
  });
  // Read it in the background, so /api/info knows whether previews are set up.
  if (cfg.jamaClientId) void getJamaSecret();

  // Notes linked to Confluence pages. Like Jama's secret, the API token is only
  // in the OS credential store and only ever sent to the site it was saved for.
  let confluenceToken: string | null | undefined;
  let confluenceTokenLoading: Promise<string | null> | null = null;
  function getConfluenceToken(): Promise<string | null> {
    if (confluenceToken !== undefined) return Promise.resolve(confluenceToken);
    confluenceTokenLoading ??= secrets
      .get(CONFLUENCE_TOKEN_KEY)
      .catch((err) => {
        console.error(`Confluence token: ${(err as Error).message}`);
        return null;
      })
      .then((v) => (confluenceToken ??= v));
    return confluenceTokenLoading;
  }
  async function confluenceCreds(): Promise<ConfluenceCreds> {
    const t = await getConfluenceToken();
    return { url: cfg.confluenceUrl ?? "", email: cfg.confluenceEmail ?? "", token: t && cfg.confluenceTokenUrl && cfg.confluenceTokenUrl === cfg.confluenceUrl ? t : null };
  }
  const confluenceClient = new ConfluenceClient({ creds: confluenceCreds });
  const confluence = new ConfluenceSync({
    client: confluenceClient,
    store: () => runtime?.store ?? null,
    stateFile: path.join(dataDir(), "confluence.json"),
    written: (p, hash) => {
      runtime?.saved([p]);
      app.broadcast({ type: "note-changed", path: p, hash });
      app.broadcast({ type: "notes-changed" });
    },
    changed: (status) => app.broadcast({ type: "confluence", status }),
  });
  if (cfg.confluenceUrl) void getConfluenceToken();
  // Dictation through a local Whisper (desktop only, like the players).
  const dictationConfig = (): DictationConfigDto => ({ whisperPath: cfg.whisperPath || findOnPath(), whisperModel: cfg.whisperModel ?? "", language: cfg.dictationLanguage || "auto" });
  const dictation = new Dictation({ config: dictationConfig });
  // For GET /api/info, asked at every start and on reconnecting: looking for Whisper walks
  // PATH (two dozen file checks), so the answer is kept for a while, and forgotten when the
  // dictation settings change.
  let whisperKnown = { at: 0, ready: false };
  const whisperReady = (): boolean => {
    if (Date.now() - whisperKnown.at > 30_000) whisperKnown = { at: Date.now(), ready: dictation.problem() === null };
    return whisperKnown.ready;
  };
  const dictationSettings = {
    get: dictationConfig,
    set(patch: Partial<DictationConfigDto>): DictationConfigDto {
      const file = (v: unknown, what: string) => {
        const s = String(v ?? "").trim().replace(/^"(.*)"$/, "$1");
        if (s && !path.isAbsolute(s)) throw new DictationError(`${what}: give the whole path (e.g. C:\\whisper\\${what === "Program" ? "whisper-cli.exe" : "ggml-base.en.bin"}).`, 400);
        if (s && !fs.existsSync(s)) throw new DictationError(`${what}: there's no file at ${s}.`, 400);
        return s;
      };
      const saved: Partial<Config> = {};
      whisperKnown = { at: 0, ready: false };
      if (patch.whisperPath !== undefined) saved.whisperPath = file(patch.whisperPath, "Program");
      if (patch.whisperModel !== undefined) saved.whisperModel = file(patch.whisperModel, "Model");
      if (patch.language !== undefined) saved.dictationLanguage = String(patch.language).trim().toLowerCase().replace(/[^a-z-]/g, "").slice(0, 10);
      cfg = { ...cfg, ...saved };
      saveConfigFile({ ...loadConfigFile(), ...saved });
      return dictationConfig();
    },
  };
  const confluenceAccount = {
    async get(): Promise<ConfluenceAccountDto> {
      const c = await confluenceCreds();
      return { url: c.url, email: c.email, tokenSet: Boolean(c.token), tokenStore: (await secrets.available().catch(() => false)) ? secrets.name : null };
    },
    /** Check the account against the site, then save it (token: undefined keeps the saved one, "" removes it). Returns the account's name. */
    async set(patch: { url?: unknown; email?: unknown; token?: unknown }): Promise<string> {
      const url = patch.url === undefined ? (cfg.confluenceUrl ?? "") : normalizeSiteUrl(patch.url);
      const email = patch.email === undefined ? (cfg.confluenceEmail ?? "") : String(patch.email ?? "").trim().slice(0, 200);
      if (email && !/^[^\s@]+@[^\s@]+$/.test(email)) throw new ConfluenceError("That email doesn't look right.", 400);
      let token: string | null;
      if (patch.token === undefined) token = (await confluenceCreds()).token && url === cfg.confluenceTokenUrl ? await getConfluenceToken() : null;
      else token = String(patch.token ?? "").trim() || null;
      if (token && token.length > 1000) throw new ConfluenceError("That token is too long.", 400);
      let who = "";
      if (url) {
        if (!token) throw new ConfluenceError(patch.token === undefined && url !== cfg.confluenceTokenUrl ? "Enter the API token again for a different site." : "Enter an API token.", 400);
        who = await new ConfluenceClient({ creds: async () => ({ url, email, token }) }).whoAmI();
      }
      try {
        if (url && token) await secrets.set(CONFLUENCE_TOKEN_KEY, token);
        else await secrets.delete(CONFLUENCE_TOKEN_KEY);
      } catch (err) {
        throw new ConfluenceError(`Couldn't save the token in ${secrets.name}: ${(err as Error).message}`, 500);
      }
      confluenceToken = url ? token : null;
      const saved = { confluenceUrl: url, confluenceEmail: email, confluenceTokenUrl: url && token ? url : "" };
      cfg = { ...cfg, ...saved };
      saveConfigFile({ ...loadConfigFile(), ...saved });
      log("confluence", url ? `account set for ${new URL(url).host}` : "account removed");
      return who;
    },
  };

  // The music player's library (desktop only too). Tags are cached in the data folder.
  const music = new MusicLibrary({ cacheFile: path.join(dataDir(), "music-library.json"), onChange: (version) => app.broadcast({ type: "music-changed", version }) });
  // The genres given to artists (each one a playlist): kept in the notes repo, so they sync.
  const musicGenres = new MusicGenres({ onChange: (version) => app.broadcast({ type: "music-genres", version }) });
  // The podcast player (desktop only too): follows, positions and downloads in the data folder.
  // NOTES_PODCAST_DIRECTORY (tests) points the directory search and charts at a stand-in.
  const podcasts = new Podcasts({
    dir: path.join(dataDir(), "podcasts"),
    directory: process.env.NOTES_PODCAST_DIRECTORY || undefined,
    userAgent: `Notes/${VERSION} (podcast player)`,
    onChange: (version) => app.broadcast({ type: "podcasts-changed", version }),
    onDownload: (id, got, size) => app.broadcast({ type: "podcast-download", id, got, size }),
    onProgress: (id, state) => app.broadcast({ type: "podcast-progress", id, state }),
  });
  // The audiobook player (desktop only too): its folders, positions and cache in the data folder.
  // Nothing is read or scanned until a page with the add-on switched on asks for the library.
  const audiobooks = new Audiobooks({
    dir: path.join(dataDir(), "audiobooks"),
    onChange: (version) => app.broadcast({ type: "audiobooks-changed", version }),
    onProgress: (id, state) => app.broadcast({ type: "audiobook-progress", id, state }),
  });
  // Its keys system-wide (Windows): the helper is built beside the window exe, like the terminal's.
  // NOTES_HOTKEYS_HELPER (tests): "off", or a .mjs stand-in run with this Node, so a test
  // run never takes F8 and friends from the rest of the PC.
  const hotkeysEnv = process.env.NOTES_HOTKEYS_HELPER;
  const hotkeysHelper = hotkeysEnv === "off" ? null : hotkeysEnv ? hotkeysEnv : process.platform === "win32" ? path.join(SEA ? dataDir() : APP_DIR, "window", "notes-hotkeys.exe") : null;
  const globalKeys = new GlobalKeys({
    helper: hotkeysHelper && fs.existsSync(hotkeysHelper) ? hotkeysHelper : null,
    send: (client, command) => app.sendTo(client, { type: "music-key", command }),
    spawnHelper: hotkeysHelper?.endsWith(".mjs") ? (file) => spawn(process.execPath, [file], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true }) : undefined,
  });

  // The computer's volume, watched while a window is playing, so the players can pause at 0.
  // Windows reads it with a helper beside the window exe; NOTES_VOLUME_HELPER (tests): "off", or a
  // .mjs stand-in run with this Node. Linux and macOS ask their audio tools (server/sysvolume.ts).
  const volumeEnv = process.env.NOTES_VOLUME_HELPER;
  const volumeHelper = volumeEnv === "off" ? null : volumeEnv ? volumeEnv : process.platform === "win32" ? path.join(SEA ? dataDir() : APP_DIR, "window", "notes-volume.exe") : null;
  const systemVolume = new SystemVolume({
    helper: volumeHelper && fs.existsSync(volumeHelper) ? volumeHelper : null,
    readers: volumeEnv === "off" || process.platform === "win32" ? [] : undefined,
    onChange: (silent) => app.broadcast({ type: "system-volume", silent }),
    spawnHelper: volumeHelper?.endsWith(".mjs") ? (file) => spawn(process.execPath, [file], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true }) : undefined,
  });

  const app = createApp({
    controlToken,
    terminals: () => (exposed() ? null : terminals),
    lsp: () => (exposed() ? null : (languageServers ??= new LanguageServers())),
    music: () => (exposed() ? null : music),
    musicGenres: () => (exposed() ? null : musicGenres),
    podcasts: () => (exposed() ? null : podcasts),
    audiobooks: () => (exposed() ? null : audiobooks),
    globalKeys: () => (exposed() ? null : globalKeys),
    systemVolume: () => (exposed() ? null : systemVolume),
    jama: () => jama,
    jamaReader: () => jamaReader,
    jamaUrl: () => cfg.jamaUrl ?? "",
    confluence: () => confluence,
    confluenceAccount,
    dictation: () => (exposed() ? null : dictation),
    dictationSettings,
    starting: () => starting,
    stopping: () => stopping,
    outside: () => (exposed() ? null : outside),
    viewer: () => (exposed() ? null : viewerFiles),
    runtime: () => runtime,
    info,
    settings,
    host: cfg.host,
    passwordHash: () => cfg.passwordHash,
    allowedHosts: () => cfg.allowedHosts,
    webDir: path.join(APP_DIR, "web"),
    // Inside the exe, the web UI's files are embedded assets.
    readStatic: SEA ? (rel) => seaAsset(`web/${rel}`) : undefined,
    // A repeated request is harmless (a repeated Ctrl+C means "leave now").
    shutdown: () => void (stopping || stop()),
    pageError: (line) => log("page", line),
  });

  console.log(`notes-app ${VERSION}`);
  // Claim the port before touching anything. If another copy of Notes is
  // running, stop here having changed nothing: no sync, no moves, no token.
  try {
    await new Promise<void>((resolve, reject) => {
      app.server.once("error", reject);
      app.server.listen(cfg.port, cfg.host, resolve);
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
    const notes = await probe(cfg.port);
    throw Object.assign(
      new Error(
        `port ${cfg.port} is already in use${notes ? " by another copy of Notes" : ""}. Nothing was changed.\n` +
          (notes ? `Open that one with "notes-app launch", or stop it first with "notes-app stop".` : `Close whatever is using it, or choose another port with --port.`),
      ),
      // Not a failure to retry: the systemd unit has RestartPreventExitStatus for it,
      // so a copy started some other way doesn't make the service restart forever.
      { exitCode: notes ? EXIT_ALREADY_RUNNING : 1 },
    );
  }
  log("server", `listening on ${cfg.host}:${cfg.port}`);
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  fs.writeFileSync(tokenFile, controlToken, { mode: 0o600 });
  await startRuntime();
  if (!exposed() && cfg.musicFolders.length) music.setFolders(cfg.musicFolders);
  if (!exposed()) void podcasts.start();
  if (!exposed()) outside.open(Array.isArray(cfg.outsideFolders) ? cfg.outsideFolders.filter((p) => typeof p === "string") : []);
  starting = false;
  if (!runtime && !setupError) console.log("  No notes folder yet: open the app to set one up.");
  const shownHost = isLoopback(cfg.host) ? "localhost" : cfg.host === "0.0.0.0" ? "<this-machine's-address>" : cfg.host;
  const url = `http://${shownHost}:${cfg.port}/`;
  console.log(`  open:   ${url}${cfg.passwordHash ? "  (password required)" : ""}`);
  for (const h of cfg.allowedHosts) console.log(`  also:   https://${h}/  (via tailscale serve)`);
  if (cli.open && isLoopback(cfg.host)) showWindow(url);

  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGHUP", () => void stop("SIGHUP")); // the terminal or session it ran in went away
  async function stop(why = "asked to stop (notes-app stop, or an update)"): Promise<void> {
    log("server", `stopping: ${why}${stopping ? " (again: leaving now)" : ""}`);
    if (stopping) process.exit(1); // second Ctrl+C: leave now
    stopping = true;
    console.log(cfg.sync && runtime ? "Shutting down: final sync (up to 10 s)…" : "Shutting down.");
    // Keep the port until the final sync is done (API calls get 503), so no
    // new copy can start meanwhile, and the token removed below is still ours.
    app.closeClients();
    outside.stopAll();
    terminals.stopAll();
    languageServers?.stopAll();
    globalKeys.stop();
    systemVolume.stop();
    await podcasts.stop().catch(() => undefined);
    await musicGenres.stop().catch(() => undefined);
    await audiobooks.stop().catch(() => undefined);
    await switching;
    await runtime?.stop(10_000);
    fs.rmSync(tokenFile, { force: true });
    app.server.close();
    process.exit(0);
  }
}

function controlTokenFile(port: number): string {
  return path.join(dataDir(), `control-${port}.token`);
}

function readSshPublicKey(): string | null {
  for (const name of ["id_ed25519.pub", "id_ecdsa.pub", "id_rsa.pub"]) {
    try {
      return fs.readFileSync(path.join(os.homedir(), ".ssh", name), "utf8").trim();
    } catch {
      /* try the next one */
    }
  }
  return null;
}

// --- launch: background server + app window -------------------------------------

function requestShutdown(port: number): Promise<boolean> {
  let token = "";
  try {
    token = fs.readFileSync(controlTokenFile(port), "utf8").trim();
  } catch {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/api/shutdown",
        method: "POST",
        headers: { Host: "localhost", "X-Notes-App": "1", "X-Notes-Control": token, "Content-Type": "application/json" },
        timeout: 3000,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.end("{}");
  });
}

/** Is a notes server answering on this port? (401 counts: it's ours, with a password.) */
function probe(port: number): Promise<"up" | "stopping" | false> {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/api/info", headers: { Host: "localhost" }, timeout: 1500 }, (res) => {
      res.resume();
      // 503 = a copy of Notes that holds the port and is still opening the notes folder.
      if (res.headers["x-notes-stopping"]) return resolve("stopping");
      resolve(res.statusCode === 200 || res.statusCode === 401 || res.statusCode === 503 ? "up" : false);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function launch(cli: Cli, fileCfg: Partial<Config>): Promise<void> {
  const cfg: Config = { ...defaults(), ...fileCfg, ...cli.overrides };
  const noWindow = process.argv.includes("--no-window");
  let state = await probe(cfg.port);
  // One that's on its way out: wait for it to finish, then start afresh.
  for (let i = 0; i < 100 && state === "stopping"; i++) {
    await new Promise((r) => setTimeout(r, 200));
    state = await probe(cfg.port);
  }
  if (state === "stopping") throw new Error("Notes is still shutting down. Try again in a moment.");
  if (!state) {
    fs.mkdirSync(dataDir(), { recursive: true });
    const launchLog = path.join(dataDir(), "notes-app.log");
    // Keep the log from growing forever.
    try {
      if (fs.statSync(launchLog).size > 2_000_000) fs.renameSync(launchLog, launchLog + ".old");
    } catch {
      /* no log yet */
    }
    const args = process.argv.slice(2).filter((a) => a !== "launch" && a !== "--no-window");
    let up = false;
    // Installed with a systemd user service (Linux): start that, rather than a second,
    // unsupervised copy that would leave the service failing to get the port.
    if (!args.length && startService()) {
      for (let i = 0; i < 50 && !up; i++) {
        await new Promise((r) => setTimeout(r, 200));
        up = (await probe(cfg.port)) !== false;
      }
    }
    if (!up) {
      const out = fs.openSync(launchLog, "a");
      // The exe runs itself with "serve"; a plain install runs node with this script.
      const childArgs = SEA ? ["serve", ...args] : [fileURLToPath(import.meta.url), ...args];
      const child = spawn(process.execPath, childArgs, {
        detached: true,
        stdio: ["ignore", out, out],
        windowsHide: true,
        env: { ...process.env, NOTES_STARTED_BY: "notes-app launch (the app menu, the window or a shortcut)" },
      });
      child.unref();
    }
    for (let i = 0; i < 50 && !up; i++) {
      await new Promise((r) => setTimeout(r, 200));
      up = (await probe(cfg.port)) !== false;
    }
    if (!up) throw new Error(`The notes server didn't start. See ${launchLog} and ${path.join(dataDir(), "logs", "notes.log")}`);
  }
  const url = `http://localhost:${cfg.port}/`;
  // The app windows read this line to learn where the server is.
  console.log(url);
  if (!noWindow) showWindow(url);
}

function showWindow(url: string): void {
  if (!SEA || process.platform !== "win32") return openAppWindow(url, APP_DIR);
  unpackWindow(dataDir(), process.execPath, (name) => seaAsset(`window/${name}`));
  openAppWindow(url, dataDir());
}

/**
 * Ask several questions without echoing the answers. One readline interface
 * for all of them, so piped input (two lines) works as well as a terminal.
 * Resolves with undefined for answers that never came (input closed).
 */
function promptHidden(questions: string[]): Promise<(string | undefined)[]> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
    const answers: (string | undefined)[] = [];
    let prompt = "";
    // Echo the prompt text but not the typed characters.
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
      if (s === prompt) process.stdout.write(s);
    };
    const lines: string[] = [];
    let waiting: ((line: string | undefined) => void) | null = null;
    rl.on("line", (line) => (waiting ? (waiting(line), (waiting = null)) : lines.push(line)));
    rl.on("close", () => waiting?.(undefined));
    const next = () =>
      new Promise<string | undefined>((res) => {
        if (lines.length) res(lines.shift());
        else waiting = res;
      });
    (async () => {
      for (const q of questions) {
        prompt = q;
        rl.setPrompt(q);
        rl.prompt();
        const a = await next();
        process.stdout.write("\n");
        answers.push(a);
        if (a === undefined) break;
      }
      rl.close();
      resolve(answers);
    })();
  });
}

main().catch((err: Error & { exitCode?: number }) => {
  console.error(`notes-app: ${err.message}`);
  log("server", `didn't start: ${err.message}`);
  process.exitCode = err.exitCode ?? 1;
  // The Windows exe has no console window, so show the problem in a message box.
  if (SEA && process.platform === "win32") showErrorBox(err.message);
  process.exit(process.exitCode);
});

function showErrorBox(message: string): void {
  const quoted = `'${message.replace(/'/g, "''")}'`;
  try {
    spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-WindowStyle",
        "Hidden",
        "-Command",
        `Add-Type -AssemblyName PresentationFramework; [System.Windows.MessageBox]::Show(${quoted}, 'Notes', 'OK', 'Error') | Out-Null`,
      ],
      { windowsHide: true, timeout: 10 * 60_000 },
    );
  } catch {
    /* nothing else we can do */
  }
}

/** Exit status when another copy of Notes already has the port (see the systemd unit). */
const EXIT_ALREADY_RUNNING = 3;

/** The event log (server/log.ts): who started this copy, and how it ended. */
function startLog(): void {
  openLog(dataDir());
  const by = process.env.INVOCATION_ID
    ? "systemd"
    : process.env.NOTES_STARTED_BY
      ? process.env.NOTES_STARTED_BY
      : process.stdin.isTTY
        ? "a terminal"
        : `another program (parent pid ${process.ppid})`;
  log("server", `start: Notes ${BUILD}, pid ${process.pid}, Node ${process.version}, ${process.platform} ${process.arch}, started by ${by}`);
  // A crash: write it down with its stack, then end as Node would have (status 1).
  const crash = (what: string) => (err: unknown) => {
    const text = err instanceof Error ? (err.stack ?? err.message) : String(err);
    log("server", `CRASH (${what}): ${text}`);
    console.error(text);
    process.exit(1);
  };
  process.on("uncaughtException", crash("uncaught exception"));
  process.on("unhandledRejection", crash("unhandled promise rejection"));
  process.on("exit", (code) => {
    const m = process.memoryUsage();
    log("server", `exit ${code} after ${Math.round(process.uptime())} s (memory ${Math.round(m.rss / 1048576)} MB)`);
  });
}

/**
 * Start the notes-app systemd user service, if it's installed and runs this very
 * server.js. True if systemd took the request; the caller then waits for the port.
 */
function startService(): boolean {
  if (process.platform !== "linux" || SEA) return false;
  try {
    const show = spawnSync("systemctl", ["--user", "show", "-p", "ExecStart", "--value", "notes-app.service"], { encoding: "utf8", timeout: 5000 });
    if (show.status !== 0 || !show.stdout.includes(fileURLToPath(import.meta.url))) return false;
    return spawnSync("systemctl", ["--user", "start", "notes-app.service"], { stdio: "ignore", timeout: 15_000 }).status === 0;
  } catch {
    return false;
  }
}
