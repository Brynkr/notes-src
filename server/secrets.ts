// Secrets in the operating system's credential store, never in the settings
// file or the repo: Windows Credential Manager, the macOS Keychain, or the
// Secret Service on Linux (secret-tool). No npm dependencies: each store is
// reached through a tool that comes with the system, and the secret always
// goes through stdin/stdout, never on a command line (other users can read
// command lines).

import { execFile } from "node:child_process";

export interface SecretStore {
  /** Shown in Settings ("Saved in …"). */
  readonly name: string;
  /** Is the store usable here? (secret-tool installed, …) */
  available(): Promise<boolean>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

const SERVICE = "notes-app";

export class SecretError extends Error {}

function run(cmd: string, args: string[], input: string, timeoutMs = 20_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1 << 20, encoding: "utf8" }, (err, stdout, stderr) => {
      // A number: the exit code. "ENOENT": the tool isn't installed.
      const c = (err as { code?: unknown } | null)?.code;
      const code = !err ? 0 : typeof c === "number" ? c : c === "ENOENT" ? 127 : 1;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
    child.on("error", () => undefined);
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  });
}

// --- Windows: CredRead/CredWrite/CredDelete through PowerShell ------------------------------
// The C# is compiled by Add-Type in the PowerShell process (about a second); callers cache.

const WIN_CS = `
using System;
using System.Runtime.InteropServices;
public static class NotesCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredReadW(string target, int type, int flags, out IntPtr cred);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredWriteW(ref CREDENTIAL cred, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredDeleteW(string target, int type, int flags);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr p);
  public static string Read(string target) {
    IntPtr p;
    if (!CredReadW(target, 1, 0, out p)) return null;
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      byte[] b = new byte[c.CredentialBlobSize];
      Marshal.Copy(c.CredentialBlob, b, 0, b.Length);
      return Convert.ToBase64String(b);
    } finally { CredFree(p); }
  }
  public static void Write(string target, string user, string base64) {
    byte[] b = Convert.FromBase64String(base64);
    CREDENTIAL c = new CREDENTIAL();
    c.Type = 1; c.TargetName = target; c.UserName = user; c.Persist = 2; c.CredentialBlobSize = b.Length;
    c.CredentialBlob = Marshal.AllocHGlobal(b.Length);
    try {
      Marshal.Copy(b, 0, c.CredentialBlob, b.Length);
      if (!CredWriteW(ref c, 0)) throw new Exception("CredWrite failed: " + Marshal.GetLastWin32Error());
    } finally { Marshal.FreeHGlobal(c.CredentialBlob); }
  }
  public static void Delete(string target) { CredDeleteW(target, 1, 0); }
}`;

/** The request (op, target, base64 value) comes on stdin as one JSON line. */
const WIN_PS = `
$ErrorActionPreference = 'Stop'
$req = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -TypeDefinition @'
${WIN_CS}
'@
switch ($req.op) {
  'get' { $v = [NotesCred]::Read($req.target); if ($v -ne $null) { [Console]::Out.Write($v) } }
  'set' { [NotesCred]::Write($req.target, $req.user, $req.value) }
  'delete' { [NotesCred]::Delete($req.target) }
}`;

class WindowsStore implements SecretStore {
  readonly name = "Windows Credential Manager";
  async available(): Promise<boolean> {
    return true;
  }
  private async call(op: string, key: string, value?: string): Promise<string> {
    // Credential blobs are stored as UTF-16LE, as Windows' own tools do.
    const req = JSON.stringify({ op, target: `${SERVICE}:${key}`, user: SERVICE, value: value === undefined ? "" : Buffer.from(value, "utf16le").toString("base64") });
    const encoded = Buffer.from(WIN_PS, "utf16le").toString("base64");
    const r = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], req);
    if (r.code !== 0) throw new SecretError(`Windows Credential Manager: ${r.stderr.trim().split(/\r?\n/)[0] || `exit ${r.code}`}`);
    return r.stdout.trim();
  }
  async get(key: string): Promise<string | null> {
    const b64 = await this.call("get", key);
    return b64 ? Buffer.from(b64, "base64").toString("utf16le") : null;
  }
  async set(key: string, value: string): Promise<void> {
    await this.call("set", key, value);
  }
  async delete(key: string): Promise<void> {
    await this.call("delete", key);
  }
}

// --- macOS: the login keychain through security(1) ------------------------------------------

/** security -i reads commands from stdin, so the secret isn't in any process's arguments. */
const quote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

class MacStore implements SecretStore {
  readonly name = "macOS Keychain";
  async available(): Promise<boolean> {
    return true;
  }
  async get(key: string): Promise<string | null> {
    const r = await run("/usr/bin/security", ["find-generic-password", "-s", SERVICE, "-a", key, "-w"], "");
    if (r.code === 44) return null; // not found
    if (r.code !== 0) throw new SecretError(`Keychain: ${r.stderr.trim() || `exit ${r.code}`}`);
    return r.stdout.replace(/\n$/, "");
  }
  async set(key: string, value: string): Promise<void> {
    if (/[\r\n]/.test(value)) throw new SecretError("The secret can't contain line breaks.");
    const r = await run("/usr/bin/security", ["-i"], `add-generic-password -U -s ${quote(SERVICE)} -a ${quote(key)} -l ${quote(`Notes: ${key}`)} -w ${quote(value)}\n`);
    if (r.code !== 0 || /error/i.test(r.stderr)) throw new SecretError(`Keychain: ${r.stderr.trim() || `exit ${r.code}`}`);
  }
  async delete(key: string): Promise<void> {
    await run("/usr/bin/security", ["delete-generic-password", "-s", SERVICE, "-a", key], "");
  }
}

// --- Linux: the Secret Service (GNOME Keyring, KWallet) through secret-tool ----------------

class LinuxStore implements SecretStore {
  readonly name = "the system keyring (Secret Service)";
  private ok = false;
  async available(): Promise<boolean> {
    // Only "found" is remembered: the server runs for days, and secret-tool may be
    // installed while it runs (the error below says to), so a miss is checked again.
    if (!this.ok) this.ok = (await run("secret-tool", ["--version"], "", 5000)).code !== 127;
    return this.ok;
  }
  private async need(): Promise<void> {
    if (!(await this.available())) throw new SecretError("No keyring tool here: install secret-tool (package libsecret-tools or libsecret) and a keyring such as GNOME Keyring.");
  }
  async get(key: string): Promise<string | null> {
    await this.need();
    const r = await run("secret-tool", ["lookup", "service", SERVICE, "account", key], "");
    if (r.code !== 0) return null; // 1 = not found (or no keyring running)
    return r.stdout.replace(/\n$/, "") || null;
  }
  async set(key: string, value: string): Promise<void> {
    await this.need();
    const r = await run("secret-tool", ["store", `--label=Notes: ${key}`, "service", SERVICE, "account", key], value);
    if (r.code !== 0) throw new SecretError(`Keyring: ${r.stderr.trim() || `exit ${r.code}`} (is a keyring such as GNOME Keyring running and unlocked?)`);
  }
  async delete(key: string): Promise<void> {
    await this.need();
    await run("secret-tool", ["clear", "service", SERVICE, "account", key], "");
  }
}

/** In memory only: tests. */
export class MemorySecrets implements SecretStore {
  readonly name = "memory (tests)";
  readonly values = new Map<string, string>();
  async available(): Promise<boolean> {
    return true;
  }
  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }
  async set(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }
}

export function systemSecrets(platform: NodeJS.Platform = process.platform): SecretStore {
  if (platform === "win32") return new WindowsStore();
  if (platform === "darwin") return new MacStore();
  return new LinuxStore();
}
