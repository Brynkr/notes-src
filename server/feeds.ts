// Podcast feeds read by hand (no npm dependency): a small, forgiving XML reader,
// RSS 2.0 (with the iTunes and podcast namespaces) and Atom, and OPML for moving
// subscriptions between podcast apps. Feeds in the wild are often not quite
// valid XML (HTML entities, stray "&", mismatched tags), so nothing here throws
// on bad input: it keeps what it could read.

export interface XmlNode {
  /** Lower case, prefix kept ("itunes:image"). */
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  /** The node's own text (CDATA included), entities decoded; not its children's. */
  text: string;
}

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  // HTML ones that turn up in feeds anyway.
  nbsp: "\u00a0", ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", hellip: "…", copy: "©", reg: "®", trade: "™",
  eacute: "é", egrave: "è", aacute: "á", agrave: "à", oacute: "ó", uacute: "ú", iacute: "í", ntilde: "ñ", uuml: "ü", ouml: "ö", auml: "ä", ccedil: "ç",
  bull: "•", middot: "·", deg: "°", euro: "€", pound: "£", laquo: "«", raquo: "»", times: "×",
};

export function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

const ATTR = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

/** True if the character at `at` (just after a "<") can't start a tag: the "<" is then just text. */
function notAName(src: string, at: number): boolean {
  const c = src.charCodeAt(at); // NaN past the end
  // Controls and spaces, "<", ">"; "!", "?" and "/" start the other kinds of tag.
  return !(c > 32) || c === 60 || c === 62 || (c > 127 && /\s/.test(src[at]));
}

/** The document's root element (an empty "#document" node when there isn't one). */
export function parseXml(src: string): XmlNode {
  const doc: XmlNode = { name: "#document", attrs: {}, children: [], text: "" };
  const stack: XmlNode[] = [doc];
  /** How many of each element name are open (on the stack). */
  const open = new Map<string, number>();
  const top = () => stack[stack.length - 1];
  /** Where the text not yet added starts. */
  let i = 0;
  /** Where to look for the next "<" (past any lone "<", which stay in the text). */
  let from = 0;
  const n = src.length;
  for (; i < n; from = i) {
    let lt = src.indexOf("<", from);
    // A lone "<" in text ("1 < 2", "<<", "<>", or the file's last character) is not a tag. Decided here,
    // before looking for a tag's end: looking first made a feed of lone "<" a walk to the end of the
    // file from each one (10 s for 156 KB).
    while (lt >= 0 && notAName(src, lt + 1)) lt = src.indexOf("<", lt + 1);
    if (lt < 0) {
      top().text += decodeEntities(src.slice(i));
      break;
    }
    if (lt > i) top().text += decodeEntities(src.slice(i, lt));
    if (src.startsWith("<![CDATA[", lt)) {
      const end = src.indexOf("]]>", lt + 9);
      top().text += src.slice(lt + 9, end < 0 ? n : end);
      i = end < 0 ? n : end + 3;
    } else if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt + 4);
      i = end < 0 ? n : end + 3;
    } else if (src[lt + 1] === "?") {
      const end = src.indexOf("?>", lt + 2);
      i = end < 0 ? n : end + 2;
    } else if (src[lt + 1] === "!") {
      // <!DOCTYPE …>, possibly with an internal subset in brackets.
      let j = lt + 2;
      let depth = 0;
      for (; j < n; j++) {
        const c = src[j];
        if (c === "[") depth++;
        else if (c === "]") depth--;
        else if (c === ">" && depth <= 0) break;
      }
      i = j + 1;
    } else if (src[lt + 1] === "/") {
      const end = src.indexOf(">", lt + 2);
      const name = src.slice(lt + 2, end < 0 ? n : end).trim().toLowerCase();
      // Close up to the matching element; a stray end tag is ignored (known from the count, without
      // walking the stack: thousands of stray end tags deep inside a feed would each walk all of it).
      if (open.get(name)) {
        while (stack.length > 1) {
          const closed = stack.pop()!;
          open.set(closed.name, open.get(closed.name)! - 1);
          if (closed.name === name) break;
        }
      }
      i = end < 0 ? n : end + 1;
    } else {
      // A start tag. Find its end, skipping ">" inside quoted attribute values.
      let j = lt + 1;
      let quote = "";
      for (; j < n; j++) {
        const c = src[j];
        if (quote) {
          if (c === quote) quote = "";
        } else if (c === '"' || c === "'") quote = c;
        else if (c === ">") break;
      }
      if (j >= n) {
        // It never closes (the file was cut off, or it wasn't a tag): the rest is text, and that's the end.
        top().text += decodeEntities(src.slice(lt));
        break;
      }
      const raw = src.slice(lt + 1, j);
      i = j + 1;
      const selfClosing = raw.endsWith("/");
      const body = selfClosing ? raw.slice(0, -1) : raw;
      const m = /^[^\s/>]+/.exec(body)!; // its first character is part of a name (checked above)
      const node: XmlNode = { name: m[0].toLowerCase(), attrs: {}, children: [], text: "" };
      ATTR.lastIndex = m[0].length;
      for (let a = ATTR.exec(body); a; a = ATTR.exec(body)) node.attrs[a[1].toLowerCase()] = decodeEntities(a[2] ?? a[3] ?? a[4] ?? "");
      top().children.push(node);
      if (!selfClosing) {
        stack.push(node);
        open.set(node.name, (open.get(node.name) ?? 0) + 1);
      }
    }
  }
  return doc.children.find((c) => c.name) ?? doc;
}

export function child(node: XmlNode | undefined, name: string): XmlNode | undefined {
  return node?.children.find((c) => c.name === name);
}
export function children(node: XmlNode | undefined, name: string): XmlNode[] {
  return node ? node.children.filter((c) => c.name === name) : [];
}
function textOf(node: XmlNode | undefined, name: string): string {
  return child(node, name)?.text.trim() ?? "";
}

/** "1:02:03", "62:03", "3723" or "3723.4" in seconds; null when it isn't a time. */
export function parseDuration(raw: string | undefined): number | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const v = Number(s);
    return v > 0 ? Math.round(v) : null;
  }
  const m = /^(\d+):(\d{1,2})(?::(\d{1,2}))?(?:\.\d+)?$/.exec(s);
  if (!m) return null;
  const [a, b, c] = [Number(m[1]), Number(m[2]), m[3] === undefined ? null : Number(m[3])];
  const v = c === null ? a * 60 + b : a * 3600 + b * 60 + c;
  return v > 0 ? v : null;
}

/** RFC 822 (RSS) or ISO 8601 (Atom) in ms; 0 when it can't be read. */
export function parseDate(raw: string | undefined): number {
  const s = (raw ?? "").trim();
  if (!s) return 0;
  let t = Date.parse(s);
  if (Number.isNaN(t)) {
    // Some feeds write zones Date doesn't know ("NZDT"), or none: drop the zone and read it as UTC.
    t = Date.parse(s.replace(/\s+[A-Z]{2,5}$/, " GMT"));
  }
  return Number.isNaN(t) ? 0 : t;
}

export interface FeedEpisode {
  /** The feed's own id for it (guid / Atom id); "" when it has none. */
  guid: string;
  title: string;
  published: number;
  /** Seconds, when the feed says. */
  duration: number | null;
  /** The audio (or video) file. */
  url: string;
  type: string;
  size: number;
  image: string;
  /** Show notes: HTML or plain text, as the feed has them. */
  notes: string;
  link: string;
  season: number | null;
  episode: number | null;
}

export interface Feed {
  title: string;
  author: string;
  description: string;
  image: string;
  link: string;
  /** "serial" (listen in order) or "episodic". */
  kind: string;
  /** The feed says it has moved here (<itunes:new-feed-url>). */
  newUrl: string;
  episodes: FeedEpisode[];
}

const num = (s: string) => {
  const v = parseInt(s, 10);
  return Number.isFinite(v) && v >= 0 ? v : null;
};

function absolute(url: string, base: string): string {
  const u = url.trim();
  if (!u) return "";
  try {
    const abs = new URL(u, base || undefined);
    return abs.protocol === "http:" || abs.protocol === "https:" ? abs.href : "";
  } catch {
    return "";
  }
}

/** The longest of the candidates (feeds put a short summary in one and the full notes in another). */
function longest(...xs: string[]): string {
  return xs.reduce((a, b) => (b.trim().length > a.trim().length ? b : a), "").trim();
}

/** An RSS or Atom feed; null when the document is neither. `base` resolves relative links. */
export function parseFeed(xml: string, base = ""): Feed | null {
  const root = parseXml(xml);
  if (root.name === "rss" || root.name === "rdf:rdf") {
    const ch = child(root, "channel") ?? root;
    const items = [...children(ch, "item"), ...(root.name === "rdf:rdf" ? children(root, "item") : [])];
    const image = child(ch, "itunes:image")?.attrs.href || textOf(child(ch, "image"), "url");
    return {
      title: textOf(ch, "title"),
      author: textOf(ch, "itunes:author") || textOf(ch, "author") || textOf(ch, "managingeditor") || textOf(child(ch, "itunes:owner"), "itunes:name"),
      description: longest(textOf(ch, "description"), textOf(ch, "itunes:summary")),
      image: absolute(image, base),
      link: absolute(textOf(ch, "link"), base),
      kind: textOf(ch, "itunes:type").toLowerCase(),
      newUrl: absolute(textOf(ch, "itunes:new-feed-url"), base),
      episodes: items.map((it) => {
        const enc = child(it, "enclosure") ?? children(it, "media:content").find((m) => /^(audio|video)\//.test(m.attrs.type ?? "") || m.attrs.medium === "audio");
        return {
          guid: textOf(it, "guid"),
          title: textOf(it, "title") || textOf(it, "itunes:title"),
          published: parseDate(textOf(it, "pubdate") || textOf(it, "dc:date")),
          duration: parseDuration(textOf(it, "itunes:duration") || enc?.attrs.duration),
          url: absolute(enc?.attrs.url ?? "", base),
          type: (enc?.attrs.type ?? "").toLowerCase(),
          size: num(enc?.attrs.length ?? enc?.attrs.filesize ?? "") ?? 0,
          image: absolute(child(it, "itunes:image")?.attrs.href ?? "", base),
          notes: longest(textOf(it, "content:encoded"), textOf(it, "description"), textOf(it, "itunes:summary")),
          link: absolute(textOf(it, "link"), base),
          season: num(textOf(it, "itunes:season")),
          episode: num(textOf(it, "itunes:episode")),
        };
      }),
    };
  }
  if (root.name === "feed") {
    const link = (node: XmlNode, rel: string) => children(node, "link").find((l) => (l.attrs.rel ?? "alternate") === rel);
    return {
      title: textOf(root, "title"),
      author: textOf(child(root, "author"), "name") || textOf(root, "itunes:author"),
      description: longest(textOf(root, "subtitle"), textOf(root, "itunes:summary")),
      image: absolute(child(root, "itunes:image")?.attrs.href || textOf(root, "logo") || textOf(root, "icon"), base),
      link: absolute(link(root, "alternate")?.attrs.href ?? "", base),
      kind: "",
      newUrl: "",
      episodes: children(root, "entry").map((e) => {
        const enc = link(e, "enclosure");
        return {
          guid: textOf(e, "id"),
          title: textOf(e, "title"),
          published: parseDate(textOf(e, "published") || textOf(e, "updated")),
          duration: parseDuration(textOf(e, "itunes:duration")),
          url: absolute(enc?.attrs.href ?? "", base),
          type: (enc?.attrs.type ?? "").toLowerCase(),
          size: num(enc?.attrs.length ?? "") ?? 0,
          image: absolute(child(e, "itunes:image")?.attrs.href ?? "", base),
          notes: longest(textOf(e, "content"), textOf(e, "summary")),
          link: absolute(link(e, "alternate")?.attrs.href ?? "", base),
          season: num(textOf(e, "itunes:season")),
          episode: num(textOf(e, "itunes:episode")),
        };
      }),
    };
  }
  return null;
}

/** Bytes to text: the BOM, else the XML declaration's encoding, else the HTTP charset, else UTF-8. */
export function decodeXml(buf: Uint8Array, contentType = ""): string {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return new TextDecoder("utf-8").decode(buf.subarray(3));
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder("utf-16le").decode(buf.subarray(2));
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder("utf-16be").decode(buf.subarray(2));
  const head = new TextDecoder("latin1").decode(buf.subarray(0, 200));
  const declared = /<\?xml[^>]*encoding=["']([\w.-]+)["']/i.exec(head)?.[1] ?? /charset=([\w.-]+)/i.exec(contentType)?.[1] ?? "utf-8";
  try {
    return new TextDecoder(declared.toLowerCase()).decode(buf);
  } catch {
    return new TextDecoder("utf-8").decode(buf);
  }
}

// --- OPML ------------------------------------------------------------------------------------

export interface OpmlFeed {
  url: string;
  title: string;
}

/** The feeds in an OPML file (outlines with an xmlUrl, at any depth), each once. */
export function parseOpml(xml: string): OpmlFeed[] {
  const out: OpmlFeed[] = [];
  const seen = new Set<string>();
  const walk = (node: XmlNode) => {
    for (const c of node.children) {
      if (c.name === "outline") {
        const url = absolute(c.attrs.xmlurl ?? c.attrs.url ?? "", "");
        if (url && (c.attrs.xmlurl || c.attrs.type === "rss") && !seen.has(url)) {
          seen.add(url);
          out.push({ url, title: c.attrs.title || c.attrs.text || "" });
        }
      }
      walk(c);
    }
  };
  walk(parseXml(xml));
  return out;
}

const escapeAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/[\r\n\t]+/g, " ");

export function buildOpml(feeds: { url: string; title: string }[], title = "Podcasts"): string {
  const lines = feeds.map((f) => `    <outline type="rss" text="${escapeAttr(f.title)}" title="${escapeAttr(f.title)}" xmlUrl="${escapeAttr(f.url)}"/>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n  <head>\n    <title>${escapeAttr(title)}</title>\n    <dateCreated>${new Date().toUTCString()}</dateCreated>\n  </head>\n  <body>\n${lines.join("\n")}\n  </body>\n</opml>\n`;
}
