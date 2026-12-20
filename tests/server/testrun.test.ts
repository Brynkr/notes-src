// RemoteVnV test runs: where a run starts, finding the script, and a run in a
// terminal session. Real git against temp repositories; nothing leaves this computer.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { commandShell, Terminals, type ShellInfo } from "../../server/terminal.ts";
import { repoTop, scriptArg, testRunCommand, testRunPlace } from "../../server/testrun.ts";
import { sh, tempDir } from "../helpers.ts";

let root: string;
let repo: string;
const write = (dir: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
const TEST_FILE = "lib/platform/pyIntegrationTestFramework/tests/pm/test_pcm.py";
const SCRIPT = "lib/platform/pyIntegrationTestFramework/tools/remoteVnV.sh";
const noList = async (): Promise<string[]> => {
  throw new Error("the folder's own list shouldn't be needed inside git");
};

beforeEach(async () => {
  // realpath: git answers with the real path, and a temp folder can be a link (macOS).
  root = fs.realpathSync(await tempDir("notes-testrun-"));
  repo = path.join(root, "linx-embedded-system");
  sh(root, "init", "-q", "-b", "main", repo);
  write(repo, TEST_FILE, "def test_one():\n    pass\n");
  write(repo, SCRIPT, '#!/bin/bash\necho "ran:$*"\nexit 3\n');
  write(repo, "README.md", "# linx\n");
  sh(repo, "add", "-A");
  sh(repo, "commit", "-q", "-m", "first");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

describe("testrun: where a run starts", () => {
  test("the top of the repository, whichever folder of it is open; the script found by name", async () => {
    const whole = await testRunPlace({ root: repo, file: path.join(repo, TEST_FILE), wanted: "", listed: noList });
    assert.deepEqual(whole, { cwd: repo, script: path.join(repo, SCRIPT) });
    // Only the testware folder is open in Notes: the run still starts at the repository's top.
    const sub = path.join(repo, "lib/platform/pyIntegrationTestFramework");
    const part = await testRunPlace({ root: sub, file: path.join(repo, TEST_FILE), wanted: "", listed: noList });
    assert.deepEqual(part, { cwd: repo, script: path.join(repo, SCRIPT) });
    assert.equal(scriptArg(part.cwd, part.script!), "./lib/platform/pyIntegrationTestFramework/tools/remoteVnV.sh");
  });

  test("the Settings location: a full path, a path from the top, one that starts with the open folder's name, or the end of a path", async () => {
    const file = path.join(repo, TEST_FILE);
    const sub = path.join(repo, "lib/platform/pyIntegrationTestFramework");
    const at = async (rootDir: string, wanted: string) => (await testRunPlace({ root: rootDir, file, wanted, listed: noList })).script;
    assert.equal(await at(repo, path.join(repo, SCRIPT)), path.join(repo, SCRIPT), "full path");
    assert.equal(await at(repo, SCRIPT), path.join(repo, SCRIPT), "from the top");
    assert.equal(await at(sub, "tools/remoteVnV.sh"), path.join(repo, SCRIPT), "from the open folder");
    assert.equal(await at(sub, "pyIntegrationTestFramework/tools/remoteVnV.sh"), path.join(repo, SCRIPT), "starting with the open folder's own name");
    assert.equal(await at(repo, "pyIntegrationTestFramework/tools/remoteVnV.sh"), path.join(repo, SCRIPT), "the end of its path in the repository");
    assert.equal(await at(repo, "pyIntegrationTestFramework/nowhere/RemoteVnV.sh"), null);
    assert.equal(await at(repo, path.join(root, "nope", "RemoteVnV.sh")), null, "a full path that isn't there");
  });

  test("a script that has gone is looked for again, not remembered", async () => {
    const file = path.join(repo, TEST_FILE);
    assert.ok((await testRunPlace({ root: repo, file, wanted: "", listed: noList })).script);
    fs.mkdirSync(path.join(repo, "tools"));
    sh(repo, "mv", SCRIPT, "tools/RemoteVnV.sh");
    sh(repo, "commit", "-q", "-m", "moved");
    assert.equal((await testRunPlace({ root: repo, file, wanted: "", listed: noList })).script, path.join(repo, "tools/RemoteVnV.sh"));
  });

  test("outside git: the open folder is where it starts, and its own list of files is searched", async () => {
    const plain = path.join(root, "plain");
    write(plain, "pyIntegrationTestFramework/tests/test_a.py", "def test_a():\n    pass\n");
    write(plain, "pyIntegrationTestFramework/RemoteVnV.sh", "echo hi\n");
    assert.equal(await repoTop(plain), null);
    const place = await testRunPlace({ root: plain, file: path.join(plain, "pyIntegrationTestFramework/tests/test_a.py"), wanted: "", listed: async () => ["pyIntegrationTestFramework/RemoteVnV.sh", "pyIntegrationTestFramework/tests/test_a.py"] });
    assert.deepEqual(place, { cwd: plain, script: path.join(plain, "pyIntegrationTestFramework/RemoteVnV.sh") });
    const bare = path.join(root, "bare");
    write(bare, "x.py", "def test_x():\n    pass\n");
    const none = await testRunPlace({ root: bare, file: path.join(bare, "x.py"), wanted: "", listed: async () => ["x.py"] });
    assert.deepEqual(none, { cwd: bare, script: null });
  });

  test("a repository that is a submodule: the run starts at the top of the one that holds it", async () => {
    const inner = path.join(root, "testware");
    sh(root, "init", "-q", "-b", "main", inner);
    write(inner, "tests/test_sub.py", "def test_sub():\n    pass\n");
    write(inner, "tools/RemoteVnV.sh", "echo sub\n");
    sh(inner, "add", "-A");
    sh(inner, "commit", "-q", "-m", "testware");
    sh(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", inner, "lib/testware");
    sh(repo, "commit", "-q", "-m", "add testware");
    const subRoot = path.join(repo, "lib/testware");
    assert.equal(await repoTop(path.join(subRoot, "tests")), repo);
    // The submodule's script is asked for by its place; the first found by name is the nearer one.
    const place = await testRunPlace({ root: subRoot, file: path.join(subRoot, "tests/test_sub.py"), wanted: "testware/tools/RemoteVnV.sh", listed: noList });
    assert.deepEqual(place, { cwd: repo, script: path.join(subRoot, "tools/RemoteVnV.sh") });
    assert.equal(scriptArg(place.cwd, place.script!), "./lib/testware/tools/RemoteVnV.sh");
  });

  test("the command line: bash, the script from where the run starts, then product, test and flags", () => {
    assert.equal(
      testRunCommand({ cwd: repo, script: path.join(repo, SCRIPT) }, { product: "REMAL", test: "test_PCMResumeLastWaypointPosition", flags: "-l -i0" }),
      "bash ./lib/platform/pyIntegrationTestFramework/tools/remoteVnV.sh REMAL test_PCMResumeLastWaypointPosition -l -i0",
    );
    const elsewhere = path.join(root, "my tools", "RemoteVnV.sh");
    assert.equal(testRunCommand({ cwd: repo, script: elsewhere }, { product: "REMAL", test: "test_X", flags: "" }), `bash '${elsewhere.split(path.sep).join("/")}' REMAL test_X`);
  });
});

describe("testrun: a run in a terminal session", () => {
  const shell = (id: string, command: string, args: string[]): ShellInfo => ({ id, label: id, command, args });

  test("commandShell: the shell asked for when it reads sh syntax, else the first that does; interactive, with -c", () => {
    const shells = [shell("pwsh", "pwsh", ["-NoLogo"]), shell("bash", "/bin/bash", ["-l"]), shell("zsh", "/bin/zsh", ["-l"]), shell("sh", "/bin/sh", [])];
    assert.deepEqual(commandShell(shells, "zsh")?.shell("echo hi").args, ["-l", "-i", "-c", "echo hi"]);
    assert.deepEqual(commandShell(shells, "pwsh")?.shell("echo hi"), { id: "bash", label: "bash", command: "/bin/bash", args: ["-l", "-i", "-c", "echo hi"] });
    assert.deepEqual(commandShell([shell("bash", "C:\\Git\\bin\\bash.exe", ["--login", "-i"])], undefined)?.shell("x").args, ["--login", "-i", "-c", "x"], "Git Bash already has -i");
    assert.deepEqual(commandShell(shells, "sh")?.shell("x").args, ["-c", "x"], "plain sh: just -c");
    assert.equal(commandShell([shell("pwsh", "pwsh", []), shell("cmd", "cmd.exe", []), shell("fish", "/usr/bin/fish", ["-l"])], "fish"), null);
  });

  test("the command runs where it's told, its line and output are kept for the window, and the session ends with its exit code", async (t) => {
    if (process.platform === "win32" || !fs.existsSync("/bin/sh")) return t.skip("needs /bin/sh");
    const terms = new Terminals({ ptyHelper: null, shells: () => [shell("sh", "/bin/sh", [])] });
    try {
      const place = await testRunPlace({ root: repo, file: path.join(repo, TEST_FILE), wanted: "", listed: noList });
      const command = testRunCommand({ cwd: place.cwd, script: place.script! }, { product: "REMAL", test: "test_one", flags: "-l -i0" });
      const dto = terms.create({ cwd: place.cwd, cols: 80, rows: 24, run: { command, label: "rv test_one" } });
      assert.deepEqual(dto, { id: dto.id, label: "rv test_one", exited: null, run: true });
      const deadline = Date.now() + 10_000;
      while (terms.list()[0]?.exited === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(terms.list(), [{ id: dto.id, label: "rv test_one", exited: 3, run: true }], "the script's own exit code");
      // What a window attaching now is sent: the command line, then the script's output.
      const got: string[] = [];
      const conn = { closed: false, send: (m: string) => void got.push(m), close: () => undefined, onMessage: null, onClose: null };
      assert.equal(terms.attach(dto.id, terms.ticket(dto.id), () => conn as never), true);
      const replay = got.join("\n");
      assert.ok(replay.includes(`$ ${command}`), replay);
      assert.ok(replay.includes("ran:REMAL test_one -l -i0"), replay);
      assert.ok(got.includes("x3"), "and that it has ended");
    } finally {
      terms.stopAll();
    }
  });

  test("no shell that reads sh syntax: said plainly", () => {
    const terms = new Terminals({ ptyHelper: null, shells: () => [shell("pwsh", process.execPath, [])] });
    try {
      assert.throws(() => terms.create({ cwd: repo, run: { command: "echo hi", label: "rv x" } }), /needs bash/);
      assert.equal(terms.list().length, 0);
    } finally {
      terms.stopAll();
    }
  });
});
