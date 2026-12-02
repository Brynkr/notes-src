// Which build is this? Worked out from git each time Notes is built, so the
// number moves by itself: the version in package.json plus the commits made
// since the last "Release vX.Y.Z" commit, and the commit itself.
//   0.4.2 (release)          0.4.2+9 54e4443          0.4.2+9 54e4443 edited
import { execFileSync } from "node:child_process";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

export function buildInfo() {
  try {
    const commit = git("rev-parse", "--short=7", "HEAD");
    const release = git("log", "-1", "--format=%H", "--grep=^Release v");
    const ahead = release ? Number(git("rev-list", "--count", `${release}..HEAD`)) : 0;
    const dirty = git("status", "--porcelain", "--untracked-files=no") !== "";
    return { commit, ahead, dirty };
  } catch {
    return { commit: "unknown", ahead: 0, dirty: false }; // built from a source copy without git
  }
}

/** "0.4.2+9 54e4443" (what Settings and the window title show). */
export function buildLabel(version, b = buildInfo()) {
  if (b.commit === "unknown") return version;
  return `${version}${b.ahead ? `+${b.ahead}` : ""} ${b.commit}${b.dirty ? " edited" : ""}`;
}
