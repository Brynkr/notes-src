// The definitions in a file, for go to symbol (Ctrl+R) and the Outline tab:
// functions, classes, methods, types… read from the language's syntax tree
// (Lezer), and headings in Markdown. Languages without a real tree (shell,
// PowerShell, TOML, Lua, YAML, INI) use a line-by-line pattern instead.
// Loaded on demand with the palette or the IDE explorer.

import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorSelection, type EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import { extOf, isNotePath } from "../../shared/files.ts";

export type SymbolKind = "function" | "method" | "class" | "interface" | "type" | "enum" | "variable" | "constant" | "property" | "module" | "heading" | "rule" | "key";

export interface CodeSymbol {
  name: string;
  kind: SymbolKind;
  /** Where the definition starts (its line is where go to symbol puts the cursor). */
  from: number;
  /** Where the name itself is (selected on jump), or `from` when there's none. */
  nameFrom: number;
  nameTo: number;
  /** Nesting: 0 at the top, 1 for a method in a class, the heading level - 1 in Markdown. */
  depth: number;
  /** The enclosing symbol's name ("Bar" for Bar.baz). */
  container?: string;
}

/** Node name → kind. Covers the Lezer grammars in web/editor/languages.ts. */
const DEFS: Record<string, SymbolKind> = {
  // JavaScript / TypeScript
  FunctionDeclaration: "function",
  ClassDeclaration: "class",
  MethodDeclaration: "method",
  InterfaceDeclaration: "interface",
  TypeAliasDeclaration: "type",
  EnumDeclaration: "enum",
  PropertyDeclaration: "property",
  NamespaceDeclaration: "module",
  // Python
  FunctionDefinition: "function", // also C/C++
  ClassDefinition: "class",
  // Rust
  FunctionItem: "function",
  StructItem: "class",
  ImplItem: "class",
  EnumItem: "enum",
  TraitItem: "interface",
  ModItem: "module",
  ConstItem: "constant",
  StaticItem: "constant",
  TypeItem: "type",
  MacroDefinition: "function",
  // Go
  FunctionDecl: "function",
  MethodDecl: "method",
  TypeSpec: "type",
  // Java
  ConstructorDeclaration: "method",
  RecordDeclaration: "class",
  AnnotationTypeDeclaration: "interface",
  // C / C++
  StructSpecifier: "class",
  ClassSpecifier: "class",
  UnionSpecifier: "class",
  EnumSpecifier: "enum",
  NamespaceDefinition: "module",
  // CSS
  RuleSet: "rule",
  MediaStatement: "rule",
  KeyframesStatement: "rule",
  SupportsStatement: "rule",
};

/** Top-level variables (not every local one): node name → the parents they count under. */
const TOP_VARS: Record<string, Set<string>> = {
  VariableDeclaration: new Set(["Script", "ExportDeclaration"]), // JS/TS
  AssignStatement: new Set(["Script"]), // Python
  ConstSpec: new Set(["ConstDecl"]), // Go
  VarSpec: new Set(["VarDecl"]),
};

/** Nodes that name a definition, as a direct child of it. */
const NAMES = new Set([
  "VariableDefinition", "TypeDefinition", "PropertyDefinition", "VariableName", "BoundIdentifier", "TypeIdentifier",
  "DefName", "Definition", "Identifier", "FieldName", "ScopedIdentifier", "FieldIdentifier", "DestructorName", "OperatorName",
  "ScopedTypeIdentifier",
]);

/** Kinds whose children are listed nested under them. */
const CONTAINERS = new Set<SymbolKind>(["class", "interface", "enum", "module", "rule"]);

/** Bodies: a name found past one of these isn't the definition's own. */
const BODIES = new Set(["Block", "Body", "ClassBody", "CompoundStatement", "DeclarationList", "FieldDeclarationList", "ObjectType", "EnumBody", "InterfaceBody", "EnumVariantList"]);

const MAX_SYMBOLS = 5000;

/** The symbols of a file, in document order. */
export function fileSymbols(state: EditorState, path: string): CodeSymbol[] {
  // A whole 8,000-line file parses in well under this; a bigger one uses what's parsed so far.
  const tree = ensureSyntaxTree(state, state.doc.length, 150) ?? syntaxTree(state);
  const text = (from: number, to: number) => state.doc.sliceString(from, to);
  if (isNotePath(path)) return markdownHeadings(tree, state);
  const byPattern = patternFor(path);
  if (byPattern) return patternSymbols(state.doc.toString(), byPattern);
  return treeSymbols(tree, text);
}

/** Exported for tests: symbols from a parsed tree and a way to read the text. */
export function treeSymbols(tree: Tree, text: (from: number, to: number) => string): CodeSymbol[] {
  const out: CodeSymbol[] = [];
  const stack: { to: number; sym: CodeSymbol }[] = [];
  const cursor = tree.cursor();
  for (;;) {
    let descend = true;
    const type = cursor.name;
    while (stack.length && stack[stack.length - 1].to <= cursor.from) stack.pop();
    // Only definitions become node objects (a big file's tree has hundreds of thousands of nodes).
    const sym = DEFS[type] || TOP_VARS[type] ? symbolAt(cursor.node, text, stack.length ? stack[stack.length - 1].sym : undefined) : null;
    if (sym) {
      out.push(sym);
      if (out.length >= MAX_SYMBOLS) break;
      if (CONTAINERS.has(sym.kind) || sym.kind === "function" || sym.kind === "method") stack.push({ to: cursor.to, sym });
      // Functions' insides (locals, nested helpers) aren't listed, except Python's nested defs in classes.
      if (sym.kind === "function" || sym.kind === "method" || sym.kind === "variable" || sym.kind === "constant" || sym.kind === "property") descend = false;
    }
    if (descend && cursor.firstChild()) continue;
    while (!cursor.nextSibling()) {
      if (!cursor.parent()) return out;
    }
  }
  return out;
}

function symbolAt(node: SyntaxNode, text: (from: number, to: number) => string, parent: CodeSymbol | undefined): CodeSymbol | null {
  const type = node.name;
  let kind = DEFS[type];
  if (!kind) {
    const parents = TOP_VARS[type];
    if (!parents || !node.parent || !parents.has(node.parent.name)) return null;
    kind = type === "ConstSpec" ? "constant" : "variable";
  }
  let name: string;
  let nameFrom = node.from;
  let nameTo = node.from;
  if (kind === "rule") {
    // CSS: the selector or at-rule prelude, up to its block.
    const block = node.getChild("Block");
    name = text(node.from, block ? block.from : Math.min(node.to, node.from + 200)).replace(/\s+/g, " ").trim();
    nameTo = block ? block.from : node.from;
    if (!name) return null;
  } else {
    const n = nameNode(node);
    if (!n) return null;
    name = text(n.from, n.to);
    nameFrom = n.from;
    nameTo = n.to;
    if (type === "ImplItem") name = `impl ${text(n.from, node.getChild("DeclarationList")?.from ?? n.to).trim().replace(/\s+/g, " ")}`;
  }
  if (name.length > 120) name = `${name.slice(0, 119)}…`;
  if (kind === "variable") {
    // JS/TS: a const holding a function is a function.
    const value = node.getChild("ArrowFunction") ?? node.getChild("FunctionExpression");
    if (value) kind = "function";
    else if (/^[A-Z][A-Z0-9_]+$/.test(name)) kind = "constant";
  }
  if (kind === "function" && parent && (parent.kind === "class" || parent.kind === "interface")) kind = "method";
  // C/C++: only structs, classes and enums with a body define something.
  if ((type === "StructSpecifier" || type === "ClassSpecifier" || type === "UnionSpecifier" || type === "EnumSpecifier") && !node.getChild("FieldDeclarationList") && !node.getChild("EnumeratorList")) return null;
  return { name, kind, from: node.from, nameFrom, nameTo, depth: parent ? parent.depth + 1 : 0, container: parent?.name };
}

/** The definition's name: a direct child, or inside a C declarator (int *foo(…)). */
function nameNode(node: SyntaxNode): SyntaxNode | null {
  for (let c = node.firstChild; c; c = c.nextSibling) {
    if (BODIES.has(c.name)) break;
    if (NAMES.has(c.name)) return c;
    if (c.name === "FieldName" || c.name === "PropertyName") return c;
    if (/Declarator$/.test(c.name)) {
      const inner = nameNode(c);
      if (inner) return inner;
    }
  }
  return null;
}

function markdownHeadings(tree: Tree, state: EditorState): CodeSymbol[] {
  const out: CodeSymbol[] = [];
  tree.iterate({
    enter: (n) => {
      const m = /^(?:ATX|Setext)Heading(\d)$/.exec(n.name);
      if (!m) return !n.name.startsWith("FencedCode");
      const line = state.doc.lineAt(n.from);
      const name = line.text.replace(/^\s{0,3}#+\s*/, "").replace(/\s+#+\s*$/, "").trim();
      if (name) out.push({ name, kind: "heading", from: n.from, nameFrom: n.from, nameTo: line.to, depth: Number(m[1]) - 1 });
      return false;
    },
  });
  if (out.length) {
    // Nest under the nearest higher heading.
    const top = Math.min(...out.map((s) => s.depth));
    for (const s of out) s.depth -= top;
  }
  return out;
}

// --- line patterns (no syntax tree to read) ----------------------------------

interface Pattern {
  re: RegExp;
  kind: SymbolKind;
}

const PATTERNS: Record<string, Pattern[]> = {
  sh: [{ re: /^\s*(?:function\s+([\w.:-]+)|([\w.:-]+)\s*\(\s*\))/, kind: "function" }],
  ps1: [
    { re: /^\s*function\s+([\w-]+)/i, kind: "function" },
    { re: /^\s*class\s+(\w+)/i, kind: "class" },
  ],
  lua: [{ re: /^\s*(?:local\s+)?function\s+([\w.:]+)/, kind: "function" }],
  toml: [{ re: /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/, kind: "module" }],
  ini: [{ re: /^\s*\[([^\]]+)\]/, kind: "module" }],
  yaml: [{ re: /^([^\s#:-][^:#]*?|"[^"]*"|'[^']*'):(?:\s|$)/, kind: "key" }],
  make: [{ re: /^([\w.%/$()-][\w.%/$() -]*?)\s*::?(?![=:])/, kind: "function" }],
  docker: [{ re: /^\s*from\s+\S+\s+as\s+([\w.-]+)/i, kind: "module" }],
  sql: [{ re: /^\s*create\s+(?:or\s+replace\s+)?(?:table|view|function|procedure|index|trigger)\s+(?:if\s+not\s+exists\s+)?([\w."`[\]]+)/i, kind: "type" }],
};
const PATTERN_EXT: Record<string, string> = {
  sh: "sh", bash: "sh", zsh: "sh",
  ps1: "ps1", psm1: "ps1",
  lua: "lua",
  toml: "toml",
  ini: "ini", cfg: "ini", conf: "ini",
  yaml: "yaml", yml: "yaml",
  sql: "sql",
  mk: "make",
  mak: "make",
  dockerfile: "docker",
};

function patternFor(path: string): Pattern[] | null {
  const base = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  if (base === "makefile" || base === "gnumakefile") return PATTERNS.make;
  if (base.startsWith("dockerfile") || base.startsWith("containerfile")) return PATTERNS.docker;
  if (base === ".editorconfig" || base === ".gitmodules") return PATTERNS.ini;
  const key = PATTERN_EXT[extOf(path)];
  return key ? PATTERNS[key] : null;
}

/** Exported for tests. */
export function patternSymbols(doc: string, patterns: Pattern[]): CodeSymbol[] {
  const out: CodeSymbol[] = [];
  let at = 0;
  for (const line of doc.split("\n")) {
    for (const p of patterns) {
      const m = p.re.exec(line);
      if (!m) continue;
      const name = m.slice(1).find((g) => g !== undefined) ?? "";
      const i = line.indexOf(name);
      out.push({ name: name.replace(/^["']|["']$/g, ""), kind: p.kind, from: at, nameFrom: at + Math.max(0, i), nameTo: at + Math.max(0, i) + name.length, depth: 0 });
      break;
    }
    if (out.length >= MAX_SYMBOLS) break;
    at += line.length + 1;
  }
  return out;
}

/** The pattern table for a path (tests). */
export function patternsForPath(path: string): Pattern[] | null {
  return patternFor(path);
}

/** Jump to a symbol: its name selected (unless only previewing), its line a third of the way down. */
export function revealSymbol(view: EditorView, sym: CodeSymbol, select = true): void {
  view.dispatch({
    selection: select ? EditorSelection.single(sym.nameFrom, sym.nameTo) : undefined,
    effects: EditorView.scrollIntoView(sym.nameFrom, { y: "start", yMargin: Math.round(view.scrollDOM.clientHeight / 3) }),
  });
}

/** The innermost symbol the position is in (the last one starting at or before it, at the deepest level). */
export function symbolAtPos(symbols: CodeSymbol[], pos: number): number {
  let found = -1;
  for (let i = 0; i < symbols.length && symbols[i].from <= pos; i++) found = i;
  return found;
}

/** One letter per kind, for the list's icon column. */
export const KIND_MARK: Record<SymbolKind, string> = {
  function: "ƒ", method: "m", class: "C", interface: "I", type: "T", enum: "E", variable: "v", constant: "c",
  property: "p", module: "M", heading: "#", rule: "{", key: "k",
};
