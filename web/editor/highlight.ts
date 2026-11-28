// Code colours from the theme, used by code files and by code fences in notes.
// Kept apart from the (large, lazily loaded) language parsers.

import { HighlightStyle } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import type { SyntaxRole } from "../appearance/themes.ts";

/** A syntax palette's colour for a role, or the theme's colour when none is chosen. */
export const syn = (role: SyntaxRole, themeColour: string) => `var(--syn-${role}, ${themeColour})`;

/** Code colours. By default from the theme: accent keywords, string colour for literals, quiet comments. */
export const codeHighlight = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.definitionKeyword, t.moduleKeyword, t.operatorKeyword, t.modifier], color: syn("keyword", "var(--accent)") },
  { tag: [t.string, t.special(t.string), t.regexp, t.character], color: syn("string", "var(--string)") },
  { tag: [t.number, t.bool, t.null, t.atom, t.unit], color: syn("number", "var(--ok)") },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: syn("comment", "var(--faint)"), fontStyle: "italic" },
  { tag: [t.typeName, t.className, t.namespace, t.standard(t.typeName)], color: syn("type", "var(--warn)") },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.function(t.variableName))], color: syn("function", "inherit"), fontWeight: "600" },
  { tag: [t.meta, t.annotation, t.processingInstruction], color: syn("meta", "var(--muted)") },
  { tag: [t.tagName, t.angleBracket], color: syn("keyword", "var(--accent)") },
  { tag: t.attributeName, color: syn("type", "var(--warn)") },
  { tag: [t.operator, t.punctuation, t.separator, t.bracket], color: syn("punct", "var(--muted)") },
  { tag: t.invalid, color: "var(--bad)" },
]);
