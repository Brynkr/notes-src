// RemoteVnV test runs (IDE mode, Work mode): where a run starts and which script
// it uses. The run itself is a terminal session (server/terminal.ts), so this is
// desktop only like the terminal; http.ts refuses it otherwise.
//
// The script runs tests on a test jig over the network (pytest on a remote NUC),
// and is started from the top of the repository the test is in: `rv` is used
// from there by hand too. Git is asked through Git (server/git.ts), read-only.

import fs from "node:fs";
import path from "node:path";
import { pickScript, runArgs, shellWord, type TestRun } from "../shared/testrun.ts";
import { Git } from "./git.ts";

export interface TestRunPlace {
  /** The folder the run starts in. */
  cwd: string;
  /** The script's full path, or null when it wasn't found. */
  script: string | null;
}

const NUL = String.fromCharCode(0);

const isFile = (f: string): boolean => {
  try {
    return fs.statSync(f).isFile();
  } catch {
    return false;
  }
};

/**
 * The top of the repository `dir` is in; for a repository that is a submodule,
 * the top of the one that holds it (and so on outwards). Null outside git.
 */
export async function repoTop(dir: string): Promise<string | null> {
  let top: string | null = null;
  let at = dir;
  for (let depth = 0; depth < 5; depth++) {
    const r = await new Git(at).run(["rev-parse", "--show-toplevel"], { allowFail: true, timeoutMs: 10_000 });
    if (r.code !== 0 || !r.stdout.trim()) break;
    top = path.resolve(r.stdout.trim());
    const up = await new Git(top).run(["rev-parse", "--show-superproject-working-tree"], { allowFail: true, timeoutMs: 10_000 });
    const outer = up.code === 0 ? up.stdout.trim() : "";
    if (!outer) break;
    at = path.resolve(outer);
  }
  return top;
}

/** Scripts found by name, per folder and setting: the list of a big repository isn't read for every menu. */
const found = new Map<string, string>();

/**
 * Where a run for the test file `file` starts, and its script.
 * - `root`: the folder Notes has open that the file is in (the notes folder or an outside folder).
 * - `wanted`: Settings → IDE mode's script location. A full path; or a path that is looked for
 *   from the repository's top, from `root`, and from the folders above them (so
 *   "pyIntegrationTestFramework/tools/RemoteVnV.sh" works whether the repository or that
 *   folder is the one open); or empty, for the first RemoteVnV.sh in the repository.
 * - `listed`: the files of `root` (paths with "/"), for a folder that isn't in git.
 */
export async function testRunPlace(opts: { root: string; file: string; wanted: string; listed: () => Promise<string[]> }): Promise<TestRunPlace> {
  const root = path.resolve(opts.root);
  let dir = path.dirname(path.resolve(opts.file));
  if (!fs.existsSync(dir)) dir = root;
  const top = await repoTop(dir);
  const cwd = top ?? root;
  const wanted = opts.wanted.trim();

  if (wanted && (path.isAbsolute(wanted) || /^[A-Za-z]:[\\/]/.test(wanted))) return { cwd, script: isFile(wanted) ? path.resolve(wanted) : null };
  if (wanted) {
    for (const base of new Set([cwd, root, path.dirname(root), path.dirname(cwd)])) {
      const f = path.resolve(base, wanted);
      if (isFile(f)) return { cwd, script: f };
    }
  }
  const key = `${cwd}\n${wanted}`;
  const before = found.get(key);
  if (before && isFile(before)) return { cwd, script: before };

  // By name (or by the end of its path), anywhere in the repository; submodules included.
  let files: string[] | null = null;
  if (top) {
    const r = await new Git(top).run(["-c", "core.quotepath=false", "ls-files", "-z", "--cached", "--recurse-submodules"], { allowFail: true, timeoutMs: 20_000 });
    if (r.code === 0) files = r.stdout.split(NUL).filter(Boolean);
  }
  let base = cwd;
  if (!files) {
    files = await opts.listed();
    base = root;
  }
  const rel = pickScript(files, wanted);
  const script = rel ? path.resolve(base, ...rel.split("/")) : null;
  if (script && isFile(script)) {
    found.set(key, script);
    return { cwd, script };
  }
  return { cwd, script: null };
}

/** The script as it's written on the command line: from `cwd` when it's inside it ("./tools/RemoteVnV.sh"), else in full; "/" either way, for bash on Windows too. */
export function scriptArg(cwd: string, script: string): string {
  const rel = path.relative(cwd, script);
  const inside = rel && !rel.startsWith("..") && !path.isAbsolute(rel);
  return inside ? `./${rel.split(path.sep).join("/")}` : script.split(path.sep).join("/");
}

/** The command line of a run: bash, the script, then product, test and flags. */
export function testRunCommand(place: { cwd: string; script: string }, run: TestRun): string {
  return `bash ${shellWord(scriptArg(place.cwd, place.script))} ${runArgs(run)}`;
}
