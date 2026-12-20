// Confluence storage format (Confluence's XHTML) to Markdown and back, for
// notes linked to a Confluence page (server/confluence.ts does the syncing).
//
// The aim is a faithful round trip for what Notes can show as Markdown:
// headings, paragraphs, bold/italic/strike/code, links, lists, task lists,
// quotes, code blocks, rules, simple tables, info/note/warning/tip panels (as
// > [!info] callouts) and links to other pages (as [[Page title]]). Anything
// else is kept verbatim so that saving the note never loses it from the page:
// - a block Notes can't show (a macro, a layout with columns, a complex table)
//   becomes a ```confluence fenced block holding its XML;
// - an inline element (a mention, an emoticon, a status lozenge, coloured
//   text) stays as raw tags in the text, which go back as they were.
// Pure: no Node APIs (the page may use it too).

// --- a small, forgiving XML reader ---------------------------------------------------------------

export type XNode =
  | { kind: "el"; name: string; attrs: Record<string, string>; children: XNode[]; start: number; openEnd: number; end: number }
  | { kind: "text"; text: string }
  | { kind: "cdata"; text: string };

type XEl = Extract<XNode, { kind: "el" }>;

const VOID = new Set(["br", "hr", "img", "col", "input", "meta", "link", "wbr", "area", "base", "source"]);

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", bull: "•", middot: "·", copy: "©",
  reg: "®", trade: "™", laquo: "«", raquo: "»", times: "×", euro: "€", pound: "£",
  deg: "°", rarr: "→", larr: "←", harr: "↔", uarr: "↑", darr: "↓", plusmn: "±",
  frac12: "½", sect: "§", para: "¶", hearts: "♥", check: "✓", ensp: " ", emsp: " ", thinsp: " ", zwj: "‍", zwnj: "‌",
};

export function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return NAMED[e] ?? NAMED[e.toLowerCase()] ?? m;
  });
}

const ATTR_RE = /([^\s=\/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/g;

/**
 * Deepest nesting kept (real pages are a few dozen deep at most). Tags deeper than this are
 * left out and only their text kept, so walking the tree (recursive) can't run out of stack and
 * a page nested thousands deep stays quick to convert (25,000 nested lists: 2 s before).
 */
export const MAX_XML_DEPTH = 128;

/**
 * Parse storage XHTML into a tree. Never throws: unmatched tags are closed or ignored.
 * Linear in the size of the page: a stray end tag is known from a count of what's open (it was
 * a search of the open tags each time: 26 s for 195 KB of unclosed tags and stray ends).
 */
export function parseXml(src: string): XNode[] {
  const root: XEl = { kind: "el", name: "#root", attrs: {}, children: [], start: 0, openEnd: 0, end: src.length };
  const stack: XEl[] = [root];
  const top = () => stack[stack.length - 1];
  /** How many of each tag name are open. */
  const openCount = new Map<string, number>();
  const pop = (): XEl => {
    const el = stack.pop()!;
    openCount.set(el.name, openCount.get(el.name)! - 1);
    return el;
  };
  let i = 0;
  let textStart = 0;
  const flush = (to: number) => {
    if (to > textStart) top().children.push({ kind: "text", text: decodeEntities(src.slice(textStart, to)) });
  };
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt < 0) break;
    if (src.startsWith("<!--", lt)) {
      flush(lt);
      const e = src.indexOf("-->", lt + 4);
      i = textStart = e < 0 ? src.length : e + 3;
      continue;
    }
    if (src.startsWith("<![CDATA[", lt)) {
      flush(lt);
      const e = src.indexOf("]]>", lt + 9);
      top().children.push({ kind: "cdata", text: src.slice(lt + 9, e < 0 ? src.length : e) });
      i = textStart = e < 0 ? src.length : e + 3;
      continue;
    }
    if (src.startsWith("<!", lt) || src.startsWith("<?", lt)) {
      flush(lt);
      const e = src.indexOf(">", lt);
      i = textStart = e < 0 ? src.length : e + 1;
      continue;
    }
    const close = /^<\/([A-Za-z][\w:.-]*)\s*>/.exec(src.slice(lt, lt + 200));
    if (close) {
      flush(lt);
      const name = close[1].toLowerCase();
      const end = lt + close[0].length;
      if (openCount.get(name)) {
        // It's open: close it and everything opened inside it (each is popped once, so this is linear overall).
        let at = stack.length - 1;
        while (stack[at].name !== name) at--;
        while (stack.length > at) {
          const el = pop();
          el.end = stack.length === at ? end : lt;
        }
      }
      i = textStart = end;
      continue;
    }
    const open = /^<([A-Za-z][\w:.-]*)/.exec(src.slice(lt, lt + 100));
    if (!open) {
      i = lt + 1; // a stray "<": part of the text
      continue;
    }
    // Find the end of the tag, skipping ">" inside quoted attribute values.
    let j = lt + open[0].length;
    let quote = "";
    for (; j < src.length; j++) {
      const c = src[j];
      if (quote) {
        if (c === quote) quote = "";
      } else if (c === '"' || c === "'") quote = c;
      else if (c === ">") break;
    }
    flush(lt);
    const tagEnd = Math.min(j + 1, src.length);
    const inner = src.slice(lt + open[0].length, j);
    const selfClosing = /\/\s*$/.test(inner);
    const attrs: Record<string, string> = {};
    ATTR_RE.lastIndex = 0;
    const attrText = selfClosing ? inner.replace(/\/\s*$/, "") : inner;
    for (let m = ATTR_RE.exec(attrText); m; m = ATTR_RE.exec(attrText)) attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
    const name = open[1].toLowerCase();
    i = textStart = tagEnd;
    if (stack.length > MAX_XML_DEPTH) continue; // too deep: the tag is left out, its text stays
    const el: XEl = { kind: "el", name, attrs, children: [], start: lt, openEnd: tagEnd, end: tagEnd };
    top().children.push(el);
    if (!selfClosing && !VOID.has(name)) {
      stack.push(el);
      openCount.set(name, (openCount.get(name) ?? 0) + 1);
    }
  }
  flush(src.length);
  while (stack.length > 1) pop().end = src.length;
  return root.children;
}

// --- storage -> Markdown ---------------------------------------------------------------------------

const BLOCK = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "blockquote", "pre", "hr", "table", "div", "section", "ac:task-list", "ac:layout", "ac:structured-macro", "ac:macro", "ac:adf-extension", "ac:adf-node", "ac:placeholder", "ac:layout-section", "ac:layout-cell", "center", "dl", "details", "figure"]);
const CALLOUTS = new Set(["info", "note", "warning", "tip"]);

interface Ctx {
  src: string;
}

function textOf(n: XNode): string {
  if (n.kind === "text" || n.kind === "cdata") return n.text;
  return n.children.map(textOf).join("");
}
function elKids(n: XEl, name?: string): XEl[] {
  return n.children.filter((c): c is XEl => c.kind === "el" && (!name || c.name === name));
}
function isBlank(n: XNode): boolean {
  return n.kind === "text" && !n.text.replace(/ /g, "x").trim();
}

/** A run of backticks one longer than any inside `s`, for a code span or fence. */
function fenceFor(s: string, min: number): string {
  let longest = 0;
  for (const m of s.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return "`".repeat(Math.max(min, longest + 1));
}

/** Escape Markdown in plain text (moderately: snake_case and lone stars in words stay readable). */
function escText(s: string): string {
  return s
    .replace(/\\/g, "\\\\")
    .replace(/[*`[\]<]/g, (c) => "\\" + c)
    .replace(/~~/g, "\\~\\~")
    .replace(/_/g, (c, at: number, all: string) => (/[A-Za-z0-9]/.test(all[at - 1] ?? "") && /[A-Za-z0-9]/.test(all[at + 1] ?? "") ? c : "\\_"));
}

/** A paragraph's lines must not start a heading, list, quote or rule by accident. */
function escLineStarts(s: string): string {
  return s
    .split("\n")
    .map((l) => l.replace(/^(\s*)(#{1,6}(?=\s|$)|>|[-+](?=\s)|(\d{1,9})([.)])(?=\s)|=+\s*$|-{3,}\s*$)/, (m, sp: string, all: string, num?: string, dot?: string) => (num ? `${sp}${num}\\${dot}` : `${sp}\\${all}`)))
    .join("\n");
}

function rawOpen(ctx: Ctx, el: XEl): string {
  return ctx.src.slice(el.start, el.openEnd);
}
function rawWhole(ctx: Ctx, el: XEl): string {
  return ctx.src.slice(el.start, el.end);
}

/** Keep spaces outside emphasis markers ("** x**" isn't bold in Markdown). */
function wrap(inner: string, mark: string): string {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)!;
  return m[2] ? `${m[1]}${mark}${m[2]}${mark}${m[3]}` : inner;
}

function inline(ctx: Ctx, nodes: XNode[], cell = false): string {
  let out = "";
  for (const n of nodes) {
    if (n.kind === "text") out += escText(n.text.replace(/[ \t\r\n]+/g, " "));
    else if (n.kind === "cdata") out += escText(n.text);
    else out += inlineEl(ctx, n, cell);
  }
  return out;
}

function inlineEl(ctx: Ctx, el: XEl, cell: boolean): string {
  const kids = () => inline(ctx, el.children, cell);
  switch (el.name) {
    case "strong":
    case "b":
      return wrap(kids(), "**");
    case "em":
    case "i":
      return wrap(kids(), "*");
    case "s":
    case "del":
    case "strike":
      return wrap(kids(), "~~");
    case "code": {
      const t = textOf(el).replace(/\n/g, " ");
      if (!t) return "";
      const f = fenceFor(t, 1);
      return t.startsWith("`") || t.endsWith("`") ? `${f} ${t} ${f}` : `${f}${t}${f}`;
    }
    case "br":
      return cell ? "<br/>" : "\\\n";
    case "a": {
      const href = el.attrs.href;
      if (!href || Object.keys(el.attrs).some((k) => k !== "href")) break;
      const text = kids();
      if (text === escText(href) && /^[a-z]+:\/\/\S+$/i.test(href) && !/[<>]/.test(href)) return `<${href}>`;
      return `[${text}](${href.replace(/[()\s]/g, encodeURIComponent)})`;
    }
    case "ac:link": {
      // [[Page title]], [[Page title#Anchor]], [[Page title|shown text]]
      const page = elKids(el, "ri:page");
      const body = el.children.filter((c) => !isBlank(c) && !(c.kind === "el" && c.name === "ri:page"));
      const other = Object.keys(el.attrs).filter((k) => k !== "ac:anchor");
      if (page.length !== 1 || other.length || Object.keys(page[0].attrs).some((k) => k !== "ri:content-title")) break;
      const title = page[0].attrs["ri:content-title"];
      if (!title || /[[\]|#\n]/.test(title)) break;
      let alias = "";
      if (body.length === 1 && body[0].kind === "el" && body[0].name === "ac:plain-text-link-body") alias = textOf(body[0]);
      else if (body.length) break;
      if (/[[\]|\n]/.test(alias)) break;
      const anchor = el.attrs["ac:anchor"];
      if (anchor && /[[\]|#\n]/.test(anchor)) break;
      return `[[${title}${anchor ? `#${anchor}` : ""}${alias ? `|${alias}` : ""}]]`;
    }
    case "ac:image": {
      const url = elKids(el, "ri:url");
      const extra = Object.keys(el.attrs).filter((k) => k !== "ac:alt");
      if (url.length !== 1 || extra.length || el.children.some((c) => !isBlank(c) && c !== url[0])) break;
      const src = url[0].attrs["ri:value"];
      if (!src || /[\s()]/.test(src)) break;
      return `![${escText(el.attrs["ac:alt"] ?? "")}](${src})`;
    }
  }
  // Anything else stays as it was. Elements of Confluence's own (macros,
  // mentions, emoticons…) and empty ones go back verbatim; others (span, u,
  // sup, comment markers) keep their tags around text that stays editable.
  if (el.name.includes(":") && el.name !== "ac:inline-comment-marker") return rawWhole(ctx, el).replace(/\s*\n\s*/g, " ");
  if (!el.children.length) return rawWhole(ctx, el);
  return `${rawOpen(ctx, el)}${kids()}</${el.name}>`;
}

function paragraph(ctx: Ctx, nodes: XNode[]): string {
  return escLineStarts(inline(ctx, nodes).replace(/^\s+|\s+$/g, "").replace(/ *\\\n */g, "\\\n").replace(/\\\n$/, ""));
}

function fenced(code: string, lang: string): string {
  const f = fenceFor(code, 3);
  return `${f}${lang}\n${code.replace(/\n$/, "")}\n${f}`;
}

function opaque(ctx: Ctx, el: XEl): string {
  return fenced(rawWhole(ctx, el).trim(), "confluence");
}

function indent(s: string, by: string, first = by): string {
  return s
    .split("\n")
    .map((l, i) => (i === 0 ? first + l : l ? by + l : l))
    .join("\n");
}

function params(el: XEl): Record<string, string> {
  const p: Record<string, string> = {};
  for (const c of elKids(el, "ac:parameter")) p[c.attrs["ac:name"] ?? ""] = textOf(c);
  return p;
}

function blocks(ctx: Ctx, nodes: XNode[]): string[] {
  const out: string[] = [];
  let run: XNode[] = [];
  const end = () => {
    if (run.some((n) => !isBlank(n))) {
      const p = paragraph(ctx, run);
      if (p) out.push(p);
    }
    run = [];
  };
  for (const n of nodes) {
    if (n.kind === "el" && BLOCK.has(n.name) && !(n.name === "ac:structured-macro" && isInlineMacro(n))) {
      end();
      const b = block(ctx, n);
      if (b !== null) out.push(...(Array.isArray(b) ? b : [b]));
    } else run.push(n);
  }
  end();
  return out;
}

/** Macros Confluence shows inline (a status lozenge, an anchor, a Jira issue in a sentence). */
function isInlineMacro(el: XEl): boolean {
  return ["status", "anchor", "jira", "emoji"].includes(el.attrs["ac:name"] ?? "");
}

function block(ctx: Ctx, el: XEl): string | string[] | null {
  const name = el.name;
  if (/^h[1-6]$/.test(name)) {
    const t = inline(ctx, el.children).replace(/[ \t\r\n]+/g, " ").trim();
    return t ? `${"#".repeat(Number(name[1]))} ${t.replace(/\\$/, "")}` : null;
  }
  switch (name) {
    case "p":
      return paragraph(ctx, el.children) || null;
    case "hr":
      return "---";
    case "pre":
      return fenced(textOf(el), "");
    case "blockquote": {
      const inner = blocks(ctx, el.children).join("\n\n");
      return inner ? inner.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n") : null;
    }
    case "ul":
    case "ol":
      return list(ctx, el);
    case "ac:task-list":
      return taskList(ctx, el);
    case "table":
      return table(ctx, el) ?? opaque(ctx, el);
    case "ac:layout": {
      // A page laid out as one plain column (the new editor does this) reads as if it had no layout.
      const sections = elKids(el, "ac:layout-section");
      const plain = sections.length > 0 && sections.every((s) => ["single", "fixed-width"].includes(s.attrs["ac:type"] ?? "") && elKids(s, "ac:layout-cell").length === 1 && Object.keys(s.attrs).length === 1);
      if (!plain || elKids(el).length !== sections.length) return opaque(ctx, el);
      return sections.flatMap((s) => blocks(ctx, elKids(s, "ac:layout-cell")[0].children));
    }
    case "ac:structured-macro": {
      const kind = el.attrs["ac:name"] ?? "";
      const p = params(el);
      const others = elKids(el).filter((c) => c.name !== "ac:parameter");
      if (kind === "code") {
        const body = elKids(el, "ac:plain-text-body");
        const known = Object.keys(p).every((k) => k === "language" || k.startsWith("breakout"));
        if (known && body.length === 1 && others.length === 1) return fenced(textOf(body[0]), (p.language ?? "").replace(/\s/g, ""));
      }
      if (CALLOUTS.has(kind)) {
        const body = elKids(el, "ac:rich-text-body");
        const known = Object.keys(p).every((k) => k === "title");
        if (known && body.length === 1 && others.length === 1) {
          const inner = blocks(ctx, body[0].children).join("\n\n");
          const head = `[!${kind}]${p.title ? ` ${p.title.replace(/\s+/g, " ").trim()}` : ""}`;
          return [head, ...(inner ? inner.split("\n") : [])].map((l) => (l ? `> ${l}` : ">")).join("\n");
        }
      }
      return opaque(ctx, el);
    }
  }
  return opaque(ctx, el);
}

function list(ctx: Ctx, el: XEl): string | null {
  const ordered = el.name === "ol";
  let n = Math.max(0, Number(el.attrs.start) || 1);
  const items: string[] = [];
  // Only <li> children belong in a list; Confluence occasionally nests a list directly in one.
  for (const c of el.children) {
    if (c.kind !== "el") continue;
    if (c.name !== "li") {
      if ((c.name === "ul" || c.name === "ol") && items.length) {
        const sub = list(ctx, c);
        if (sub) items[items.length - 1] += "\n" + indent(sub, ordered ? "   " : "  ");
      }
      continue;
    }
    const marker = ordered ? `${n++}. ` : "- ";
    const parts = blocks(ctx, c.children);
    let body = parts.length ? parts[0] : "";
    for (let k = 1; k < parts.length; k++) {
      // A sub-list right after the item's text stays tight; anything else needs a blank line.
      const tight = /^(?:[-+*]|\d+[.)]) /.test(parts[k]) && k === 1;
      body += (tight ? "\n" : "\n\n") + parts[k];
    }
    items.push(indent(body, " ".repeat(marker.length), marker));
  }
  return items.length ? items.join("\n") : null;
}

function taskList(ctx: Ctx, el: XEl): string | null {
  const items: string[] = [];
  for (const c of elKids(el)) {
    if (c.name === "ac:task") {
      const done = textOf(elKids(c, "ac:task-status")[0] ?? { kind: "text", text: "" }).trim() === "complete";
      const body = elKids(c, "ac:task-body")[0];
      const parts = body ? blocks(ctx, body.children) : [];
      const text = parts.join(" ").replace(/\n/g, " ");
      items.push(`- [${done ? "x" : " "}] ${text}`.trimEnd());
    } else if (c.name === "ac:task-list" && items.length) {
      const sub = taskList(ctx, c);
      if (sub) items[items.length - 1] += "\n" + indent(sub, "  ");
    }
  }
  return items.length ? items.join("\n") : null;
}

/** A GFM table, when the Confluence one is simple enough to be one (else null). */
function table(ctx: Ctx, el: XEl): string | null {
  const rows: XEl[] = [];
  for (const c of elKids(el)) {
    if (c.name === "tr") rows.push(c);
    else if (c.name === "thead" || c.name === "tbody" || c.name === "tfoot") rows.push(...elKids(c, "tr"));
    else if (c.name !== "colgroup") return null;
  }
  if (!rows.length) return null;
  const grid: { head: boolean; text: string }[][] = [];
  for (const r of rows) {
    const cells: { head: boolean; text: string }[] = [];
    for (const c of r.children) {
      if (isBlank(c)) continue;
      if (c.kind !== "el" || (c.name !== "td" && c.name !== "th")) return null;
      if (Number(c.attrs.rowspan ?? 1) > 1 || Number(c.attrs.colspan ?? 1) > 1) return null;
      const content = c.children.filter((x) => !isBlank(x));
      let inl: XNode[];
      if (content.length === 1 && content[0].kind === "el" && content[0].name === "p") inl = content[0].children;
      else if (content.every((x) => !(x.kind === "el" && BLOCK.has(x.name)))) inl = content;
      else return null;
      if (inl.some((x) => x.kind === "el" && BLOCK.has(x.name) && !(x.name === "ac:structured-macro" && isInlineMacro(x)))) return null;
      const text = inline(ctx, inl, true).replace(/[ \t\r\n]+/g, " ").trim().replace(/\|/g, "\\|");
      cells.push({ head: c.name === "th", text });
    }
    grid.push(cells);
  }
  const cols = grid[0].length;
  if (!cols || grid.some((r) => r.length !== cols) || !grid[0].every((c) => c.head) || grid.slice(1).some((r) => r.some((c) => c.head))) return null;
  const line = (r: { text: string }[]) => `| ${r.map((c) => c.text).join(" | ")} |`;
  return [line(grid[0]), `| ${Array(cols).fill("---").join(" | ")} |`, ...grid.slice(1).map(line)].join("\n");
}

/** Confluence storage format to Markdown (the page's body; the title is separate). */
export function storageToMarkdown(storage: string): string {
  const ctx: Ctx = { src: storage };
  return tidy(blocks(ctx, parseXml(storage)).join("\n\n"));
}

function tidy(md: string): string {
  return md.replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

// --- Markdown -> storage ---------------------------------------------------------------------------

export function escXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function escAttr(s: string): string {
  return escXml(s).replace(/"/g, "&quot;");
}
function cdata(s: string): string {
  return `<![CDATA[${s.replace(/\]\]>/g, "]]]]><![CDATA[>")}]]>`;
}

const RAW_TAG = /^<\/?[A-Za-z][\w:.-]*(?:\s+[^\s=\/>"']+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/;

/** Markdown inline text to storage XHTML. */
export function inlineToStorage(s: string): string {
  let out = "";
  let i = 0;
  const n = s.length;
  while (i < n) {
    const c = s[i];
    const rest = s.slice(i);
    if (c === "\\" && i + 1 < n) {
      if (s[i + 1] === "\n") {
        out += "<br />";
        i += 2;
        continue;
      }
      if (/[!-\/:-@[-`{-~]/.test(s[i + 1])) {
        out += escXml(s[i + 1]);
        i += 2;
        continue;
      }
    }
    if (c === "`") {
      const run = /^`+/.exec(rest)![0];
      const close = s.indexOf(run, i + run.length);
      // The closing run must be exactly as long.
      let j = close;
      while (j >= 0 && (s[j + run.length] === "`" || s[j - 1] === "`")) j = s.indexOf(run, j + 1);
      if (j > 0) {
        let code = s.slice(i + run.length, j);
        if (/^ .*[^ ].* $/.test(code)) code = code.slice(1, -1);
        out += `<code>${escXml(code)}</code>`;
        i = j + run.length;
        continue;
      }
      out += escXml(run);
      i += run.length;
      continue;
    }
    if (rest.startsWith("[[")) {
      const m = /^\[\[([^\[\]\n|#]+?)(?:#([^\[\]\n|]*))?(?:\|([^\[\]\n]*))?\]\]/.exec(rest);
      if (m) {
        const anchor = m[2]?.trim() ? ` ac:anchor="${escAttr(m[2].trim())}"` : "";
        const body = m[3]?.trim() ? `<ac:plain-text-link-body>${cdata(m[3].trim())}</ac:plain-text-link-body>` : "";
        out += `<ac:link${anchor}><ri:page ri:content-title="${escAttr(m[1].trim())}" />${body}</ac:link>`;
        i += m[0].length;
        continue;
      }
    }
    if (c === "!" && s[i + 1] === "[") {
      const m = /^!\[([^\]\n]*)\]\(\s*<?([^\s()<>]+)>?\s*\)/.exec(rest);
      if (m) {
        const alt = m[1] ? ` ac:alt="${escAttr(m[1].replace(/\\(.)/g, "$1"))}"` : "";
        out += `<ac:image${alt}><ri:url ri:value="${escAttr(m[2])}" /></ac:image>`;
        i += m[0].length;
        continue;
      }
    }
    if (c === "[") {
      const close = matchBracket(s, i);
      if (close > 0 && s[close + 1] === "(") {
        const m = /^\(\s*<?([^\s<>]*?)>?\s*(?:"[^"]*")?\s*\)/.exec(s.slice(close + 1));
        if (m) {
          const href = safeDecode(m[1]);
          out += `<a href="${escAttr(href)}">${inlineToStorage(s.slice(i + 1, close))}</a>`;
          i = close + 1 + m[0].length;
          continue;
        }
      }
    }
    if (c === "<") {
      const auto = /^<([a-z][a-z0-9+.-]*:\/\/[^\s<>]+|mailto:[^\s<>]+)>/i.exec(rest);
      if (auto) {
        out += `<a href="${escAttr(auto[1])}">${escXml(auto[1])}</a>`;
        i += auto[0].length;
        continue;
      }
      const tag = RAW_TAG.exec(rest);
      if (tag) {
        out += tag[0];
        i += tag[0].length;
        continue;
      }
    }
    const delim = /^(\*\*|__|~~|\*|_)/.exec(rest);
    if (delim) {
      const d = delim[1];
      const end = closingDelim(s, i, d);
      if (end > 0) {
        const tag = d === "~~" ? "del" : d.length === 2 ? "strong" : "em";
        out += `<${tag}>${inlineToStorage(s.slice(i + d.length, end))}</${tag}>`;
        i = end + d.length;
        continue;
      }
      out += escXml(d);
      i += d.length;
      continue;
    }
    if (c === "\n") {
      // Two spaces before a line break: a hard break; otherwise the lines run on.
      if (out.endsWith("  ")) out = out.replace(/ +$/, "") + "<br />";
      else out = out.replace(/ +$/, "") + " ";
      i++;
      while (s[i] === " ") i++;
      continue;
    }
    // Plain text up to the next character that could mean something.
    const m = /^[^\\`[!<*_~\n]+/.exec(rest);
    const t = m ? m[0] : c;
    out += escXml(t);
    i += t.length;
  }
  return out;
}

function safeDecode(s: string): string {
  try {
    return /%[0-9a-f]{2}/i.test(s) && /%(?:28|29|20)/i.test(s) ? decodeURIComponent(s) : s;
  } catch {
    return s;
  }
}

function matchBracket(s: string, at: number): number {
  let depth = 0;
  for (let j = at; j < s.length; j++) {
    const c = s[j];
    if (c === "\\") j++;
    else if (c === "`") {
      const e = s.indexOf("`", j + 1);
      if (e > 0) j = e;
    } else if (c === "[") depth++;
    else if (c === "]" && --depth === 0) return j;
    else if (c === "\n" && s[j + 1] === "\n") return -1;
  }
  return -1;
}

function closingDelim(s: string, at: number, d: string): number {
  const open = at + d.length;
  if (open >= s.length || /\s/.test(s[open])) return -1;
  const word = /[A-Za-z0-9]/;
  if (d[0] === "_" && word.test(s[at - 1] ?? "")) return -1; // snake_case
  for (let j = open + 1; j <= s.length - d.length; j++) {
    const c = s[j];
    if (c === "\\") {
      j++;
      continue;
    }
    if (c === "`") {
      const run = /^`+/.exec(s.slice(j))![0];
      const e = s.indexOf(run, j + run.length);
      if (e > 0) j = e + run.length - 1;
      continue;
    }
    if (!s.startsWith(d, j) || /\s/.test(s[j - 1])) continue;
    // "**" is not the end of a "*" span (unless it's "***").
    if (d.length === 1 && s[j + 1] === d && s[j + 2] !== d) {
      j++;
      continue;
    }
    if (d[0] === "_" && word.test(s[j + d.length] ?? "")) continue;
    return j;
  }
  return -1;
}

interface Line {
  text: string;
}

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
const HEADING_RE = /^ {0,3}(#{1,6})(?:\s+(.*?))?(?:\s+#+)?\s*$/;
const HR_RE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const ITEM_RE = /^( *)([-*+]|\d{1,9}[.)])(?:( +)(.*))?$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

function startsBlock(line: string): boolean {
  return FENCE_RE.test(line) || HEADING_RE.test(line) || HR_RE.test(line) || /^ {0,3}>/.test(line) || ITEM_RE.test(line) && /\S/.test(line.replace(ITEM_RE, "$4") || "x");
}

class TaskIds {
  n = 0;
}

/** Markdown blocks to storage XHTML. */
function mdBlocks(lines: string[], ids: TaskIds): string {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const mark = fence[1];
      const body: string[] = [];
      i++;
      while (i < lines.length && !new RegExp(`^ {0,3}${mark[0] === "`" ? "`" : "~"}{${mark.length},}\\s*$`).test(lines[i])) body.push(lines[i++]);
      i++;
      const code = body.join("\n");
      if (fence[2] === "confluence") out.push(code);
      else {
        const lang = fence[2] ? `<ac:parameter ac:name="language">${escXml(fence[2])}</ac:parameter>` : "";
        out.push(`<ac:structured-macro ac:name="code">${lang}<ac:plain-text-body>${cdata(code)}</ac:plain-text-body></ac:structured-macro>`);
      }
      continue;
    }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      const n = heading[1].length;
      out.push(`<h${n}>${inlineToStorage((heading[2] ?? "").trim())}</h${n}>`);
      i++;
      continue;
    }
    if (HR_RE.test(line)) {
      out.push("<hr />");
      i++;
      continue;
    }
    if (/^ {0,3}>/.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && lines[i].trim() && (/^ {0,3}>/.test(lines[i]) || !startsBlock(lines[i]))) {
        inner.push(lines[i].replace(/^ {0,3}> ?/, ""));
        i++;
      }
      const callout = /^\[!(\w+)\][ \t]*(.*)$/.exec(inner[0] ?? "");
      if (callout && CALLOUTS.has(callout[1].toLowerCase())) {
        const title = callout[2].trim() ? `<ac:parameter ac:name="title">${escXml(callout[2].trim())}</ac:parameter>` : "";
        out.push(`<ac:structured-macro ac:name="${callout[1].toLowerCase()}">${title}<ac:rich-text-body>${mdBlocks(inner.slice(1), ids)}</ac:rich-text-body></ac:structured-macro>`);
      } else out.push(`<blockquote>${mdBlocks(inner, ids)}</blockquote>`);
      continue;
    }
    const item = ITEM_RE.exec(line);
    if (item && item[4] !== undefined) {
      i = mdList(lines, i, ids, out);
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]) && lines[i + 1].includes("-")) {
      const rows = [line];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) rows.push(lines[i++]);
      out.push(mdTable(rows));
      continue;
    }
    // A paragraph: lines up to a blank one or the start of another block.
    const para: string[] = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !startsBlock(lines[i]) && !(lines[i].includes("|") && TABLE_SEP_RE.test(lines[i + 1] ?? "") && (lines[i + 1] ?? "").includes("-"))) para.push(lines[i++]);
    const text = para.map((l) => l.replace(/^ +/, "")).join("\n");
    out.push(`<p>${inlineToStorage(text.replace(/\s+$/, ""))}</p>`);
  }
  return out.join("");
}

function splitRow(row: string): string[] {
  let r = row.trim();
  if (r.startsWith("|")) r = r.slice(1);
  if (r.endsWith("|") && !r.endsWith("\\|")) r = r.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < r.length; i++) {
    if (r[i] === "\\" && r[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (r[i] === "|") {
      cells.push(cur);
      cur = "";
    } else cur += r[i];
  }
  cells.push(cur);
  return cells.map((c) => c.trim());
}

function mdTable(rows: string[]): string {
  const head = splitRow(rows[0]);
  const cell = (tag: string, t: string) => `<${tag}><p>${inlineToStorage(t)}</p></${tag}>`;
  const body = rows.slice(1).map((r) => {
    const cells = splitRow(r);
    while (cells.length < head.length) cells.push("");
    return `<tr>${cells.slice(0, head.length).map((c) => cell("td", c)).join("")}</tr>`;
  });
  return `<table><tbody><tr>${head.map((c) => cell("th", c)).join("")}</tr>${body.join("")}</tbody></table>`;
}

/** A list starting at `start`; returns the index after it. */
function mdList(lines: string[], start: number, ids: TaskIds, out: string[]): number {
  const first = ITEM_RE.exec(lines[start])!;
  const baseIndent = first[1].length;
  const ordered = /\d/.test(first[2]);
  const items: string[][] = [];
  let i = start;
  while (i < lines.length) {
    const m = ITEM_RE.exec(lines[i]);
    if (!m || m[4] === undefined || m[1].length !== baseIndent || /\d/.test(m[2]) !== ordered) break;
    const spaces = m[3].length > 4 ? 1 : m[3].length;
    const contentIndent = baseIndent + m[2].length + spaces;
    const body = [m[3].length > 4 ? " ".repeat(m[3].length - 1) + m[4] : m[4]];
    i++;
    while (i < lines.length) {
      const l = lines[i];
      if (!l.trim()) {
        let k = i;
        while (k < lines.length && !lines[k].trim()) k++;
        if (k < lines.length && lines[k].length - lines[k].trimStart().length >= contentIndent) {
          for (; i < k; i++) body.push("");
          continue;
        }
        break;
      }
      const ind = l.length - l.trimStart().length;
      if (ind >= contentIndent) body.push(l.slice(contentIndent));
      else if (ITEM_RE.test(l) && ITEM_RE.exec(l)![4] !== undefined) break;
      else if (!startsBlock(l) && body[body.length - 1] !== "") body.push(l.trimStart()); // a lazy continuation line
      else break;
      i++;
    }
    items.push(body);
  }
  const start1 = ordered ? Number(/\d+/.exec(first[2])![0]) : 1;
  const tasks = !ordered && items.every((b) => /^\[[ xX]\](?:\s|$)/.test(b[0]));
  if (tasks) {
    const parts: string[] = [];
    for (const b of items) {
      const done = b[0][1] !== " ";
      const rest = [b[0].slice(3).trimStart(), ...b.slice(1)];
      // The task's own text, then anything under it (a nested task list goes after the task, as Confluence nests them).
      let k = 1;
      while (k < rest.length && rest[k].trim() && !startsBlock(rest[k])) k++;
      const text = rest.slice(0, k).join("\n");
      const under = mdBlocks(rest.slice(k), ids);
      ids.n++;
      parts.push(`<ac:task><ac:task-id>${ids.n}</ac:task-id><ac:task-status>${done ? "complete" : "incomplete"}</ac:task-status><ac:task-body>${inlineToStorage(text.trim())}</ac:task-body></ac:task>`);
      if (under) parts.push(under.startsWith("<ac:task-list>") ? under : under.replace(/^/, ""));
    }
    out.push(`<ac:task-list>${parts.join("")}</ac:task-list>`);
    return i;
  }
  const lis = items.map((b) => `<li>${mdBlocks(b, ids)}</li>`).join("");
  out.push(ordered ? `<ol${start1 !== 1 ? ` start="${start1}"` : ""}>${lis}</ol>` : `<ul>${lis}</ul>`);
  return i;
}

/** Markdown (a note's body, without its title) to Confluence storage format. */
export function markdownToStorage(md: string): string {
  return mdBlocks(md.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n"), new TaskIds());
}

// --- notes and pages ----------------------------------------------------------------------------------

/** The `confluence:` link in a note's front matter, if it has one. */
export function confluenceLinkOf(text: string): string | null {
  const fm = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text);
  if (!fm) return null;
  const m = /^confluence:[ \t]*["']?([^"'\r\n]+?)["']?[ \t]*$/m.exec(fm[1]);
  return m ? m[1].trim() : null;
}

/** Split a note into front matter (kept as it is, fences and all), title (its leading H1) and body. */
export function splitNote(text: string): { frontMatter: string; title: string | null; body: string } {
  text = text.replace(/\r\n?/g, "\n");
  const fm = /^﻿?---[ \t]*\n[\s\S]*?\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(text);
  const frontMatter = fm ? fm[0] : "";
  let rest = text.slice(frontMatter.length);
  const h1 = /^\s*# +(.*?)(?: +#+)? *(?:\n|$)/.exec(rest);
  let title: string | null = null;
  if (h1) {
    title = h1[1].trim() || null;
    rest = rest.slice(h1[0].length);
  }
  return { frontMatter, title, body: rest.replace(/^\n+/, "") };
}

/** Add, change or (url null) remove the `confluence:` line in a note's front matter. */
export function setConfluenceLink(text: string, url: string | null): string {
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const fm = /^(﻿?---[ \t]*\r?\n)([\s\S]*?)(\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$))/.exec(text);
  const line = url ? `confluence: ${url}` : "";
  if (!fm) return url ? `---${nl}${line}${nl}---${nl}${text}` : text;
  const lines = fm[2].split(/\r?\n/).filter((l) => !/^confluence:/.test(l));
  if (url) lines.push(line);
  const after = text.slice(fm[0].length);
  if (!lines.some((l) => l.trim())) return after.replace(/^(\r?\n)+/, "");
  return `${fm[1]}${lines.join(nl)}${fm[3]}${after}`;
}

/** The note for a page: its front matter kept, the page title as the H1, the page body below. */
export function pageToNote(frontMatter: string, title: string, storage: string): string {
  const body = storageToMarkdown(storage);
  return `${frontMatter}# ${title}\n\n${body.trim() ? body : ""}`;
}

/**
 * The note's content as the page would show it, Markdown-normalised: two
 * notes (or a note and a page) are the same when these are equal.
 */
export function canonical(title: string | null, bodyMd: string): string {
  return `${(title ?? "").trim()}\n\n${storageToMarkdown(markdownToStorage(bodyMd)).trim()}`;
}
