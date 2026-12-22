import assert from "node:assert/strict";
import { test } from "node:test";
import { blend, colorblindColors, contrast, HIGHLIGHT_COLORS, highlightColors, type HighlightColor, SYNTAX_PALETTES, SYNTAX_ROLES, syntaxColors, THEMES, type SyntaxPalette } from "../../web/appearance/themes.ts";

// WCAG: 4.5:1 for normal text, 3:1 for large text and UI parts.
const RULES: [keyof (typeof THEMES)[number]["colors"], keyof (typeof THEMES)[number]["colors"], number][] = [
  ["ink", "bg", 12],
  ["ink", "panel", 11],
  ["muted", "bg", 4.5],
  ["muted", "panel", 4.5],
  ["accent", "bg", 4.5],
  ["accent", "panel", 4.2],
  ["onAccent", "accent", 4.5],
  ["bad", "bg", 4.5],
  ["ok", "bg", 4.5],
  ["warn", "bg", 4.5],
  ["warn", "warnBg", 3.5],
  ["ink", "warnBg", 9],
  ["ink", "mark", 4.5],
  ["string", "bg", 4.5],
  ["faint", "bg", 2],
];

test("32 themes, unique ids and names, half light and half dark", () => {
  assert.equal(THEMES.length, 32);
  assert.equal(new Set(THEMES.map((t) => t.id)).size, 32);
  assert.equal(new Set(THEMES.map((t) => t.name)).size, 32);
  assert.equal(THEMES.filter((t) => t.dark).length, 16);
});

test("every theme is readable", () => {
  const problems: string[] = [];
  for (const t of THEMES) {
    for (const [fg, bg, min] of RULES) {
      const ratio = contrast(t.colors[fg], t.colors[bg]);
      if (ratio < min) problems.push(`${t.id}: ${fg} on ${bg} = ${ratio.toFixed(2)} (needs ${min})`);
    }
  }
  assert.deepEqual(problems, []);
});

test("colour-blind option: blue / vermillion / purple, readable in every theme, and distinct from each other", () => {
  const problems: string[] = [];
  for (const t of THEMES) {
    const cb = colorblindColors(t);
    const c = { ...t.colors, ...cb };
    for (const [fg, bg, min] of RULES) {
      if (!(fg in cb)) continue;
      const ratio = contrast(c[fg], c[bg]);
      if (ratio < min) problems.push(`${t.id} (colour-blind): ${fg} on ${bg} = ${ratio.toFixed(2)} (needs ${min})`);
    }
    if (new Set([cb.ok, cb.bad, cb.warn]).size !== 3) problems.push(`${t.id}: colour-blind colours not distinct`);
  }
  assert.deepEqual(problems, []);
});

test("syntax palettes: readable on every theme, and the main roles stay apart", () => {
  const problems: string[] = [];
  for (const t of THEMES) {
    for (const id of Object.keys(SYNTAX_PALETTES) as SyntaxPalette[]) {
      const colors = syntaxColors(t, id);
      if (id === "theme") {
        assert.equal(colors, null, "Match theme leaves the theme's colours alone");
        continue;
      }
      for (const role of SYNTAX_ROLES) {
        const min = role === "comment" || role === "meta" ? 3 : 4.5;
        for (const bg of [t.colors.bg, t.colors.panel]) {
          const ratio = contrast(colors![role], bg);
          if (ratio < min) problems.push(`${t.id}/${id}: ${role} on ${bg} = ${ratio.toFixed(2)} (needs ${min})`);
        }
      }
      const main = [colors!.keyword, colors!.string, colors!.number, colors!.comment];
      if (new Set(main).size !== main.length) problems.push(`${t.id}/${id}: keyword/string/number/comment not distinct: ${main.join(" ")}`);
    }
  }
  assert.deepEqual(problems, []);
});

test("coloured highlights: text, links and markers readable on them in every theme, and each a colour of its own", () => {
  const problems: string[] = [];
  const apart = (a: string, b: string) => Math.hypot(...[1, 3, 5].map((i) => parseInt(a.slice(i, i + 2), 16) - parseInt(b.slice(i, i + 2), 16)));
  for (const t of THEMES) {
    const hl = highlightColors(t);
    const pages = (Object.keys(HIGHLIGHT_COLORS) as HighlightColor[]).map((id) => [id, blend(hl[id].color, t.colors.bg, hl[id].alpha)] as const);
    for (const [id, page] of pages) {
      for (const [fg, min] of [["ink", 6], ["accent", 3], ["muted", 3]] as const) {
        const ratio = contrast(t.colors[fg], page);
        if (ratio < min) problems.push(`${t.id}: ${fg} on ${id} = ${ratio.toFixed(2)} (needs ${min})`);
      }
      for (const [other, page2] of [...pages, ["the page", t.colors.bg] as const]) {
        if (other !== id && apart(page, page2) < 22) problems.push(`${t.id}: ${id} (${page}) and ${other} (${page2}) look alike`);
      }
    }
  }
  assert.deepEqual(problems, []);
});
