// Jama rich text (the HTML its editor saves in a description or any other rich
// field) cut down to a small tree the Jama reader can draw safely: a fixed set
// of tags, links and pictures with checked addresses, and nothing else. No
// markup from Jama ever reaches the page as HTML: the server parses it with
// this, and the page builds elements from the tree one by one.
//
// The parser is forgiving, like a browser: unclosed and misnested tags, bare
// "<" and "&", missing quotes. It never throws, and it takes time in step with
// the length of what it is given whatever that is (the server runs it, so a
// field made to be slow to read mustn't be able to hold the server up): text
// is gathered and joined once, nesting is followed only so deep, what is left
// out whole is skipped without being followed, and each stretch of text is
// searched for a closing tag once.

import { decodeEntities } from "./confluence.ts";

export type JamaRichTag =
  | "p"
  | "br"
  | "hr"
  | "b"
  | "i"
  | "u"
  | "s"
  | "sub"
  | "sup"
  | "code"
  | "pre"
  | "quote"
  | "a"
  | "ul"
  | "ol"
  | "li"
  | "table"
  | "tr"
  | "th"
  | "td"
  | "h"
  | "img";

export interface JamaRichEl {
  t: JamaRichTag;
  c?: JamaRich[];
  /** a: where it goes (http, https or mailto only). */
  href?: string;
  /** img: the picture's address on Jama (http or https), or a small data: picture. */
  src?: string;
  /** img: its description. */
  alt?: string;
  /** th, td: columns and rows spanned, when more than one. */
  cs?: number;
  rs?: number;
  /** h: 1 to 6. */
  l?: number;
}

export type JamaRich = string | JamaRichEl;

const MAX_INPUT = 2_000_000;
const MAX_NODES = 20_000;
const MAX_DEPTH = 40;
const MAX_DATA_IMAGE = 400_000;

/** (A Map, not an object: a tag named "constructor" is then simply a tag that isn't here.) */
const TAGS = new Map<string, JamaRichTag>(
  Object.entries({
    p: "p", div: "p", section: "p", article: "p", figure: "p", figcaption: "p", caption: "p", dl: "p", dt: "p", dd: "p", address: "p",
    br: "br", hr: "hr",
    b: "b", strong: "b", i: "i", em: "i", cite: "i", dfn: "i", var: "i", u: "u", ins: "u", s: "s", strike: "s", del: "s",
    sub: "sub", sup: "sup", code: "code", tt: "code", kbd: "code", samp: "code", pre: "pre", blockquote: "quote",
    a: "a", ul: "ul", ol: "ol", li: "li", table: "table", tr: "tr", th: "th", td: "td",
    h1: "h", h2: "h", h3: "h", h4: "h", h5: "h", h6: "h", img: "img",
  } satisfies Record<string, JamaRichTag>),
);
/** Left out with everything inside them. */
const DROPPED = new Set(["script", "style", "head", "title", "iframe", "object", "embed", "applet", "svg", "math", "noscript", "template", "select", "textarea", "audio", "video", "canvas"]);
/** Their content isn't markup: skipped up to the closing tag. */
const RAW = new Set(["script", "style", "textarea", "title"]);
const VOID = new Set(["br", "hr", "img", "input", "meta", "link", "col", "wbr", "area", "base", "source", "track", "param", "embed"]);
/** A new one of these ends a paragraph that was left open. */
const ENDS_P = new Set(["p", "div", "ul", "ol", "table", "pre", "blockquote", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "section", "article", "dl"]);
/** Where a stray closing or implied end stops looking. */
const P_SCOPE: ReadonlySet<string> = new Set(["li", "td", "th", "div", "blockquote", "table", "section", "article"]);
const LISTS: ReadonlySet<string> = new Set(["ul", "ol"]);
const TABLE: ReadonlySet<string> = new Set(["table"]);
const CELLS: ReadonlySet<string> = new Set(["td", "th"]);
const ROW: ReadonlySet<string> = new Set(["tr", "table"]);
/** Containers whose own white space means nothing. */
const STRUCTURE = new Set<JamaRichTag>(["table", "tr", "ul", "ol"]);

const ATTR = /([^\s=\/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

interface Frame {
  /** The tag as written. */
  tag: string;
  /** Where its content goes: its own element's children, or its parent's when the tag isn't kept. */
  into: JamaRich[];
  out: JamaRichEl | null;
  /** The kept element its content ends up in (its own, or the nearest one above). */
  owner: JamaRichEl | null;
}

/** A link's or picture's address, made absolute against the Jama site; null when it isn't one to follow. */
export function safeUrl(raw: string, base: string, protocols: readonly string[] = ["http:", "https:", "mailto:"]): string | null {
  // Browsers ignore control characters and white space inside a scheme ("java\nscript:").
  const s = raw.replace(/[\x00-\x20\x7f]+/g, "");
  if (!s || s.startsWith("#")) return null;
  let u: URL;
  try {
    u = base ? new URL(s, base.replace(/\/*$/, "/")) : new URL(s);
  } catch {
    return null;
  }
  return protocols.includes(u.protocol) ? u.href : null;
}

function attrs(src: string): Record<string, string> {
  const out: Record<string, string> = {};
  ATTR.lastIndex = 0;
  for (let m = ATTR.exec(src); m; m = ATTR.exec(src)) {
    const name = m[1].toLowerCase();
    if (!(name in out)) out[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return out;
}

function span(v: string | undefined): number | undefined {
  const n = Number(v);
  return Number.isInteger(n) && n > 1 && n <= 200 ? n : undefined;
}

/** Only white space and line breaks (a non-breaking space is white space here: \s has it). */
function blank(nodes: JamaRich[]): boolean {
  return nodes.every((n) => (typeof n === "string" ? !/\S/.test(n) : n.t === "br"));
}

/**
 * Jama's HTML to the reader's tree. `base` is the Jama site's address: relative links and
 * pictures are read against it.
 */
export function parseRich(html: string, base = ""): JamaRich[] {
  const src = html.length > MAX_INPUT ? html.slice(0, MAX_INPUT) : html;
  /** For each tag asked about: a pattern for its closing tag, or null once there is none ahead (then there never is again). */
  const closers = new Map<string, RegExp | null>();
  /** Where `name` next closes, at or after `from` (in any case); -1 if it doesn't. Each stretch of text is searched once. */
  const closes = (name: string, from: number): number => {
    let re = closers.get(name);
    if (re === null) return -1;
    if (!re) closers.set(name, (re = new RegExp(`</${name}(?![a-z0-9:-])`, "gi")));
    re.lastIndex = from;
    const m = re.exec(src);
    if (!m) closers.set(name, null);
    return m ? m.index : -1;
  };
  const root: JamaRich[] = [];
  const stack: Frame[] = [{ tag: "#root", into: root, out: null, owner: null }];
  /** Inside something left out whole: its tag, and how many of the same tag are open. Nothing else in it is looked at. */
  let skip = null as { tag: string; depth: number } | null; // (set inside open(), which the compiler can't follow)
  let nodes = 0;
  let pre = 0;
  let full = false;
  /** Text waiting to go into the open element: joined once, when the next tag comes. */
  let buf: string[] = [];
  /** For each list of children: does it end in text that ends in a space? (Asked instead of reading the text back.) */
  const spaced = new Map<JamaRich[], boolean>();
  const top = () => stack[stack.length - 1];

  /** Text into the open element (already decoded). */
  const put = (text: string): void => {
    const f = top();
    let s = text;
    if (!pre) {
      s = s.replace(/[ \t\r\n\f]+/g, " ");
      // Two runs of white space side by side are one.
      if (s.startsWith(" ") && spaced.get(f.into)) s = s.slice(1);
    }
    if (!s) return;
    if (f.owner && STRUCTURE.has(f.owner.t) && !/\S/.test(s)) return;
    const last = f.into.length - 1;
    if (typeof f.into[last] === "string") f.into[last] = (f.into[last] as string) + s;
    else if (++nodes > MAX_NODES) return void (full = true);
    else f.into.push(s);
    spaced.set(f.into, !pre && s.endsWith(" "));
  };
  const flush = (): void => {
    if (!buf.length) return;
    const text = buf.length === 1 ? buf[0] : buf.join("");
    buf = [];
    put(decodeEntities(text));
  };
  const add = (into: JamaRich[], el: JamaRichEl): boolean => {
    if (++nodes > MAX_NODES) return !(full = true);
    into.push(el);
    spaced.set(into, false);
    return true;
  };

  const pop = (): void => {
    const f = stack.pop()!;
    if (f.tag === "pre") pre--;
    const el = f.out;
    if (!el) return;
    if (el.c && !el.c.length) delete el.c;
    // An empty paragraph is a spacer (Jama's editor leaves <p>&nbsp;</p> between blocks): the reader spaces blocks itself.
    if (el.t === "p" && (!el.c || blank(el.c))) {
      const into = top().into;
      // It is the last thing there: nothing else went in while it was open.
      if (into[into.length - 1] === el) into.pop();
    }
  };

  /** Close the nearest open `tags` element, looking no further up than a `stop` element. */
  const closeOpen = (tags: ReadonlySet<string> | string, stop: ReadonlySet<string>): void => {
    for (let i = stack.length - 1; i > 0; i--) {
      const t = stack[i].tag;
      if (typeof tags === "string" ? t === tags : tags.has(t)) {
        while (stack.length > i) pop();
        return;
      }
      if (stop.has(t)) return;
    }
  };

  /**
   * `inner`: what's between the tag's name and its ">". `selfClosed`: written "<x/>" (it matters for
   * what's left out). `after`: where the text goes on. Returns where to go on reading from.
   */
  const open = (name: string, inner: string, selfClosed: boolean, after: number): number => {
    flush();
    const isVoid = VOID.has(name);
    if (DROPPED.has(name)) {
      if (isVoid || selfClosed) return after;
      const end = closes(name, after);
      // What's in a script or a style isn't markup: straight to where it ends (the end of the text, if it never does).
      if (RAW.has(name)) return end < 0 ? src.length : end;
      // Anything else left out is left out up to its closing tag. Left open, it would take the rest of the
      // text with it: then only the tag itself is dropped.
      if (end >= 0) skip = { tag: name, depth: 1 };
      return after;
    }
    if (ENDS_P.has(name)) closeOpen("p", P_SCOPE);
    if (name === "li") closeOpen("li", LISTS);
    else if (name === "tr") closeOpen("tr", TABLE);
    else if (name === "td" || name === "th") closeOpen(CELLS, ROW);

    const parent = top();
    // Nested too deep to be real: what's inside is still read, but flat.
    const room = stack.length < MAX_DEPTH;
    const kind = room || isVoid ? TAGS.get(name) : undefined;
    let out: JamaRichEl | null = null;
    if (kind) {
      out = { t: kind };
      if (kind === "a") {
        const href = safeUrl(attrs(inner).href ?? "", base);
        if (href) out.href = href;
        else out = null; // an anchor or a script address: just its text
      } else if (kind === "img") {
        const a = attrs(inner);
        const raw = (a.src ?? "").trim();
        const data = raw.length <= MAX_DATA_IMAGE ? /^data:(image\/(?:png|jpe?g|gif|webp|bmp));base64,([a-z0-9+/=\s]+)$/i.exec(raw) : null;
        // (Written out afresh, in lower case: the page tells a data: picture by how its address starts.)
        const address = data ? `data:${data[1].toLowerCase()};base64,${data[2].replace(/\s+/g, "")}` : /^data:/i.test(raw) ? null : safeUrl(raw, base, ["http:", "https:"]);
        const alt = (a.alt ?? a.title ?? "").trim().slice(0, 200);
        if (address) {
          out.src = address;
          if (alt) out.alt = alt;
        } else {
          out = null;
          if (alt) put(`[${alt}]`);
        }
      } else if (kind === "td" || kind === "th") {
        const a = attrs(inner);
        const cs = span(a.colspan);
        const rs = span(a.rowspan);
        if (cs) out.cs = cs;
        if (rs) out.rs = rs;
      } else if (kind === "h") {
        out.l = Number(name[1]);
      }
      if (out && !add(parent.into, out)) out = null;
    }
    // ("/>" on anything else is ignored, as a browser ignores it: <p/> opens a paragraph.)
    if (isVoid || !room) return after;
    if (out) out.c = [];
    stack.push({ tag: name, into: out ? out.c! : parent.into, out, owner: out ?? parent.owner });
    if (name === "pre") pre++;
    return after;
  };

  const close = (name: string): void => {
    flush();
    for (let i = stack.length - 1; i > 0; i--) {
      if (stack[i].tag !== name) continue;
      while (stack.length > i) pop();
      return;
    }
    // "</p>" with no paragraph open is how some editors write an empty one; "</br>" a line break. Neither matters here.
  };

  let i = 0;
  while (i < src.length && !full) {
    const lt = src.indexOf("<", i);
    if (lt < 0) {
      if (!skip) buf.push(src.slice(i));
      break;
    }
    if (lt > i && !skip) buf.push(src.slice(i, lt));
    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt + 4);
      i = end < 0 ? src.length : end + 3;
      continue;
    }
    const next = src.charCodeAt(lt + 1);
    // "<!doctype", "<![CDATA[", "<?xml": nothing to show.
    if (next === 33 /* ! */ || next === 63 /* ? */) {
      const end = src.indexOf(">", lt + 2);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    const closing = next === 47; /* / */
    const m = /^[a-zA-Z][a-zA-Z0-9:-]*/.exec(src.slice(lt + (closing ? 2 : 1), lt + 40));
    if (!m) {
      // A bare "<" in the text ("a < b").
      if (!skip) buf.push("<");
      i = lt + 1;
      continue;
    }
    const name = m[0].toLowerCase();
    const gt = tagEnd(src, lt + 1);
    if (gt < 0) break; // a tag that never ends: the rest isn't markup worth guessing at
    i = gt + 1;
    const selfClosed = !closing && src.charCodeAt(gt - 1) === 47;
    if (skip) {
      // Left out whole: only its own tag is counted, to know where it ends.
      if (name === skip.tag) {
        if (closing) {
          if (--skip.depth === 0) skip = null;
        } else if (!selfClosed) skip.depth++;
      }
    } else if (closing) {
      close(name);
    } else {
      i = open(name, src.slice(lt + 1 + m[0].length, gt), selfClosed, i);
    }
  }
  flush();
  while (stack.length > 1) pop();
  if (full || html.length > MAX_INPUT) root.push({ t: "p", c: ["… (too long to show in full: open it in Jama)"] });
  return root;
}

/** The ">" that ends the tag starting at `from`, skipping any inside quoted attribute values. */
function tagEnd(src: string, from: number): number {
  let quote = 0;
  for (let i = from; i < src.length; i++) {
    const c = src.charCodeAt(i);
    if (quote) {
      if (c === quote) quote = 0;
    } else if (c === 34 || c === 39) {
      // A quote only opens a value after "=": an apostrophe elsewhere (<p don't>) is just a character.
      let j = i - 1;
      while (j > from && (src.charCodeAt(j) === 32 || src.charCodeAt(j) === 9 || src.charCodeAt(j) === 10 || src.charCodeAt(j) === 13)) j--;
      if (src.charCodeAt(j) === 61 /* = */) quote = c;
    } else if (c === 62 /* > */) return i;
  }
  return -1;
}

const BLOCKS = new Set<JamaRichTag>(["p", "br", "hr", "pre", "quote", "ul", "ol", "li", "table", "tr", "h"]);

/**
 * The tree's words as plain text: a line per block, cells of a row apart by tabs. With `max`, no
 * more of the tree is read than that needs. (No pattern here can take longer than the text is long,
 * however many spaces are in it: lines are split and trimmed, not matched.)
 */
export function richText(nodes: readonly JamaRich[], max = Infinity): string {
  const budget = max + 200;
  const walk = (list: readonly JamaRich[], room: number): string => {
    const out: string[] = [];
    let len = 0;
    let lineStart = true;
    const emit = (s: string): void => {
      if (!s) return;
      out.push(s);
      len += s.length;
      lineStart = s.endsWith("\n");
    };
    const line = (): void => {
      if (!lineStart) emit("\n");
    };
    for (const n of list) {
      const left = room - len;
      if (left <= 0) break;
      if (typeof n === "string") {
        emit(n.length > left ? n.slice(0, left) : n);
        continue;
      }
      if (n.t === "td" || n.t === "th") {
        // A cell is one cell, whatever blocks are inside it.
        const cell = walk(n.c ?? [], left)
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .join(" ");
        emit(cell + "\t");
        continue;
      }
      const block = BLOCKS.has(n.t);
      if (block) line();
      if (n.t === "img" && n.alt) emit(`[${n.alt}]`);
      if (n.c) emit(walk(n.c, left));
      if (block) line();
    }
    return out.join("");
  };
  const text = walk(nodes, budget)
    .replace(/\xa0/g, " ")
    .split("\n")
    .map((l) => l.trim().replace(/ {2,}/g, " "))
    .filter(Boolean)
    .join("\n");
  return text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;
}

/** Nothing to show (no words, no pictures)? */
export function richEmpty(nodes: readonly JamaRich[]): boolean {
  return nodes.every((n) => (typeof n === "string" ? !/\S/.test(n) : n.t !== "img" && n.t !== "hr" && (!n.c || richEmpty(n.c))));
}
