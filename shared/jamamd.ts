// A Jama item's rich text (the tree from shared/jamarich.ts) as Markdown, for
// the Jama reader's "Insert as quote": the wording of a requirement put into a
// note as it stood when it was read. Pure; the page's reader chunk uses it.
//
// What a note can't hold is said in words rather than dropped silently: a
// picture becomes "[picture: its description]" (it lives in Jama, behind a
// sign-in), a cell that spans others is written once.

import type { JamaRich, JamaRichEl } from "./jamarich.ts";

/** Text as Markdown would otherwise read it: its marks escaped, and nothing that could start a wiki link or a tag. */
function esc(text: string): string {
  return text.replace(/[\\`*_[\]<>#|~]/g, "\\$&");
}

/** Words that run on in a line: emphasis, code, links, line breaks. */
function inline(nodes: readonly JamaRich[]): string {
  let out = "";
  for (const n of nodes) {
    if (typeof n === "string") {
      out += esc(n.replace(/\s+/g, " "));
      continue;
    }
    const inner = n.c ? inline(n.c) : "";
    switch (n.t) {
      case "b":
      case "h":
        out += wrap("**", inner);
        break;
      case "i":
        out += wrap("*", inner);
        break;
      case "s":
        out += wrap("~~", inner);
        break;
      case "code":
        out += inner.trim() ? "`" + plain(n.c ?? []).replace(/`/g, "'") + "`" : "";
        break;
      case "a":
        // (Brackets and spaces in an address would end the link early: written as their codes.)
        out += n.href && inner.trim() ? `[${inner.trim()}](${n.href.replace(/[()\s]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`)})` : inner;
        break;
      case "img":
        out += `\\[picture${n.alt ? `: ${esc(n.alt)}` : ""}\\]`;
        break;
      case "br":
        out += "\n";
        break;
      default:
        // u, sub, sup, and any block that turns up inside a line: its words.
        out += inner;
    }
  }
  return out;
}

/** Emphasis around words, with any spaces at their ends left outside the marks (Markdown wants them there). */
function wrap(mark: string, inner: string): string {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)!;
  return m[2] ? `${m[1]}${mark}${m[2]}${mark}${m[3]}` : inner;
}

/** The words alone, for inside code. */
function plain(nodes: readonly JamaRich[]): string {
  return nodes.map((n) => (typeof n === "string" ? n : n.t === "br" ? "\n" : plain(n.c ?? []))).join("");
}

const BLOCK = new Set(["p", "pre", "quote", "ul", "ol", "table", "h", "hr"]);
const isBlock = (n: JamaRich): n is JamaRichEl => typeof n !== "string" && BLOCK.has(n.t);

/** Blocks, each a list of lines; a run of loose words between blocks is a paragraph. */
function blocks(nodes: readonly JamaRich[]): string[][] {
  const out: string[][] = [];
  let run: JamaRich[] = [];
  const flush = (): void => {
    const text = inline(run)
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (text.length) out.push(text.map((l, i) => (i < text.length - 1 ? `${l}  ` : l))); // two spaces: a line break kept
    run = [];
  };
  for (const n of nodes) {
    if (!isBlock(n)) {
      run.push(n);
      continue;
    }
    flush();
    const c = n.c ?? [];
    switch (n.t) {
      case "p":
        out.push(...blocks(c));
        break;
      case "h":
        out.push(...blocks([{ t: "b", c }]));
        break;
      case "hr":
        out.push(["---"]);
        break;
      case "pre":
        out.push(["```", ...plain(c).replace(/\n+$/, "").split("\n"), "```"]);
        break;
      case "quote":
        out.push(join(blocks(c)).map((l) => (l ? `> ${l}` : ">")));
        break;
      case "ul":
      case "ol": {
        const lines: string[] = [];
        let i = 0;
        for (const li of c) {
          if (typeof li === "string" || li.t !== "li") continue;
          const mark = n.t === "ol" ? `${++i}. ` : "- ";
          const inner = join(blocks(li.c ?? []));
          inner.forEach((l, k) => lines.push(k === 0 ? mark + l : l ? " ".repeat(mark.length) + l : ""));
        }
        if (lines.length) out.push(lines);
        break;
      }
      case "table": {
        const rows = c.filter((r): r is JamaRichEl => typeof r !== "string" && r.t === "tr").map((r) => (r.c ?? []).filter((x): x is JamaRichEl => typeof x !== "string" && (x.t === "td" || x.t === "th")));
        const width = Math.max(0, ...rows.map((r) => r.reduce((a, cell) => a + (cell.cs ?? 1), 0)));
        if (!width) break;
        // A cell is one line in a Markdown table: its blocks run together, its line breaks become spaces.
        const cell = (x: JamaRichEl): string => join(blocks(x.c ?? [])).filter(Boolean).join(" ").replace(/ {2,}/g, " ").trim() || " ";
        const line = (r: JamaRichEl[]): string => {
          const cells = r.flatMap((x) => [cell(x), ...Array.from({ length: (x.cs ?? 1) - 1 }, () => " ")]);
          while (cells.length < width) cells.push(" ");
          return `| ${cells.join(" | ")} |`;
        };
        const head = rows[0].every((x) => x.t === "th");
        const lines = head ? [line(rows[0])] : [`| ${Array.from({ length: width }, () => " ").join(" | ")} |`];
        lines.push(`| ${Array.from({ length: width }, () => "---").join(" | ")} |`);
        for (const r of head ? rows.slice(1) : rows) lines.push(line(r));
        out.push(lines);
        break;
      }
    }
  }
  flush();
  return out;
}

/** Blocks one after another, a blank line between. */
function join(parts: string[][]): string[] {
  return parts.flatMap((b, i) => (i ? ["", ...b] : b));
}

/** The tree as Markdown: paragraphs, emphasis, lists, tables, code, links. "" when there's nothing to say. */
export function richMarkdown(nodes: readonly JamaRich[]): string {
  return join(blocks(nodes)).join("\n");
}

/** Markdown as a quote (each line behind "> "), under a heading line of the caller's. */
export function quoteMarkdown(heading: string, body: string): string {
  const lines = [heading, ...(body ? ["", ...body.split("\n")] : [])];
  return lines.map((l) => (l ? `> ${l}` : ">")).join("\n");
}

/** Text for a quote's heading line (an item's name, a status): Markdown's marks in it are just characters. */
export function plainMarkdown(text: string): string {
  return esc(text.replace(/\s+/g, " ").trim());
}
