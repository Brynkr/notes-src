import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

// The app icons are listed in three places that have to agree: the choices
// (web/appearance/prefs.ts), the pictures the icon script draws them from
// (scripts/icons.mjs), and the files it writes (web/static/icons/). The bird
// photographs also need their credit (installer/assets/ICON-CREDITS.md).
// Read as text: prefs.ts needs a browser to import.

const prefs = fs.readFileSync("web/appearance/prefs.ts", "utf8");
const listed = /export const APP_ICONS = \[([\s\S]*?)\] as const/.exec(prefs)![1].match(/"([a-z]+)"/g)!.map((s) => s.slice(1, -1));
const script = fs.readFileSync("scripts/icons.mjs", "utf8");
const drawn = [...script.matchAll(/^\s+'([a-z]+)': \('(installer\/assets\/[^']+)'/gm)].map((m) => ({ name: m[1], picture: m[2] }));
const panel = fs.readFileSync("web/ui/appearancepanel.ts", "utf8");
const credits = fs.readFileSync("installer/assets/ICON-CREDITS.md", "utf8");
/** The icons that came from the owner: no credit needed. */
const OWN = ["violet", "indigo", "green", "photo", "fantail"];

test("app icons: the first is the default, and no name is listed twice", () => {
  assert.equal(listed[0], "violet");
  assert.equal(new Set(listed).size, listed.length);
  assert.ok(listed.length >= 31, "the five originals and the native birds");
});

test("app icons: every choice has its picture, its four files and a name in the picker", () => {
  assert.deepEqual([...drawn.map((d) => d.name)].sort(), [...listed].sort(), "scripts/icons.mjs draws exactly the icons that can be chosen");
  for (const { name, picture } of drawn) assert.ok(fs.existsSync(picture), `${name}: ${picture} is missing`);
  for (const name of listed) {
    for (const file of [`${name}-32.png`, `${name}-192.webp`, `${name}-256.png`, `${name}.ico`]) {
      const p = `web/static/icons/${file}`;
      assert.ok(fs.existsSync(p) && fs.statSync(p).size > 500, `${p} is missing (run npm run icons)`);
    }
    assert.match(panel, new RegExp(`^  ${name}: \\["[^"]+", "[^"]+"\\],$`, "m"), `${name} has no name in web/ui/appearancepanel.ts`);
  }
});

test("app icons: every photograph that isn't the owner's is credited, with its licence and source", () => {
  for (const name of listed.filter((n) => !OWN.includes(n))) {
    const row = credits.split("\n").find((line) => line.startsWith(`| \`${name}\` |`));
    assert.ok(row, `${name} has no row in installer/assets/ICON-CREDITS.md`);
    assert.match(row, /\]\(https:\/\/commons\.wikimedia\.org\/wiki\/File:[^)]+\)/, `${name}: a link to the photograph`);
    assert.match(row, /Public domain|CC0|CC BY/, `${name}: its licence`);
    const cells = row.split("|").map((c) => c.trim());
    assert.ok(cells[4].length > 1, `${name}: its author`);
  }
});
