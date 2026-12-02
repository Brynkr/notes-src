export const VERSION = "0.4.2";

/** Filled in by scripts/build.mjs from git; a plain `node` run (tests) has none. */
declare const __BUILD__: { commit: string; ahead: number; dirty: boolean };
const build = typeof __BUILD__ === "undefined" ? { commit: "dev", ahead: 0, dirty: false } : __BUILD__;

/** The version plus what was built: "0.4.2+9 54e4443" (commits since the release, then the commit). */
export const BUILD = build.commit === "unknown" ? VERSION : `${VERSION}${build.ahead ? `+${build.ahead}` : ""} ${build.commit}${build.dirty ? " edited" : ""}`;
