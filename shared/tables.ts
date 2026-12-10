// GitHub-style Markdown tables: splitting rows into cells, lining a table up,
// and finding cells, for the table editing in web/editor/tableedit.ts. Pure.
//
//   | Name  | Qty |
//   |:------|----:|
//   | Apple |   3 |

export type Align = "left" | "center" | "right" | null;

/** A row split into cells (trimmed), with what came before its first pipe (indent, "> "). */
export interface Row {
  prefix: string;
  cells: string[];
}

/** What can sit in front of a table row: indentation and blockquote markers. */
const PREFIX = /^[ \t>]*/;

/**
 * The cells of a row. A pipe escaped with a backslash stays in its cell (GFM
 * splits on every other pipe, even inside `code`). The outer pipes are optional.
 */
export function splitRow(line: string): Row {
  const prefix = PREFIX.exec(line)![0];
  let body = line.slice(prefix.length).trimEnd();
  if (body.startsWith("|")) body = body.slice(1);
  const cells: string[] = [];
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "\\") i++;
    else if (c === "|") {
      cells.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  // "a | b |" ends with a pipe: nothing after it is a cell. "a | b" ends in one.
  if (start < body.length || cells.length === 0) cells.push(body.slice(start).trim());
  return { prefix, cells };
}

/** True for a delimiter row ("|---|:--:|"). */
export function isDelimiterRow(line: string): boolean {
  const { cells } = splitRow(line);
  return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));
}

function alignOf(cell: string): Align {
  const l = cell.startsWith(":");
  const r = cell.endsWith(":") && cell.length > 1;
  return l && r ? "center" : r ? "right" : l ? "left" : null;
}

/** How many columns a character takes in a monospaced font: 2 for East Asian wide ones and most emoji. */
function charWidth(cp: number): number {
  if (cp < 0x1100) return 1;
  if (
    (cp <= 0x115f) || // Hangul Jamo
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) || // CJK, Kana, Yi
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul syllables
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) || // emoji
    (cp >= 0x20000 && cp <= 0x3fffd)
  )
    return 2;
  if ((cp >= 0x300 && cp <= 0x36f) || cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0; // combining, joiners, variation selectors
  return 1;
}

/** The width of a cell's text in a monospaced font. */
export function textWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += charWidth(ch.codePointAt(0)!);
  return w;
}

function pad(text: string, width: number, align: Align): string {
  const gap = width - textWidth(text);
  if (gap <= 0) return text;
  if (align === "right") return " ".repeat(gap) + text;
  if (align === "center") {
    const left = Math.floor(gap / 2);
    return " ".repeat(left) + text + " ".repeat(gap - left);
  }
  return text + " ".repeat(gap);
}

/**
 * Lines a table up: every row gets the same number of cells (the most any row
 * has, so nothing is lost), each column is as wide as its widest cell, and the
 * delimiter row keeps its alignment colons. `lines[1]` must be the delimiter
 * row. The first row's prefix (indent, "> ") is used for all rows.
 */
export function formatTable(lines: string[]): string[] {
  const rows = lines.map(splitRow);
  const prefix = rows[0].prefix;
  const aligns = rows[1].cells.map(alignOf);
  const cols = Math.max(...rows.map((r) => r.cells.length));
  const widths: number[] = [];
  for (let c = 0; c < cols; c++) {
    let w = 3; // the delimiter needs room for ":-:"
    rows.forEach((r, i) => {
      if (i !== 1) w = Math.max(w, textWidth(r.cells[c] ?? ""));
    });
    widths.push(w);
  }
  return rows.map((r, i) => {
    const cells = widths.map((w, c) => {
      if (i === 1) {
        const a = aligns[c] ?? null;
        return (a === "left" || a === "center" ? ":" : "-") + "-".repeat(w - 2) + (a === "right" || a === "center" ? ":" : "-");
      }
      return pad(r.cells[c] ?? "", w, aligns[c] ?? null);
    });
    return `${prefix}| ${cells.join(" | ")} |`;
  });
}

/** The index of the cell `col` (an offset into the line) is in; 0 before the first pipe. */
export function cellIndexAt(line: string, col: number): number {
  const prefix = PREFIX.exec(line)![0];
  let i = prefix.length;
  if (line[i] === "|") i++;
  let cell = 0;
  for (; i < col && i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line[i] === "|") cell++;
  }
  return Math.min(cell, Math.max(0, splitRow(line).cells.length - 1));
}

/** Where cell `index` of a formatted row starts and ends (its text, without the padding). */
export function cellRange(line: string, index: number): { from: number; to: number } {
  const prefix = PREFIX.exec(line)![0];
  let i = prefix.length;
  if (line[i] === "|") i++;
  for (let cell = 0; cell < index && i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line[i] === "|") cell++;
  }
  let end = i;
  while (end < line.length && line[end] !== "|") end += line[end] === "\\" ? 2 : 1;
  end = Math.min(end, line.length);
  let from = i;
  while (from < end && line[from] === " ") from++;
  let to = end;
  while (to > from && line[to - 1] === " ") to--;
  // An empty cell: just after the space that follows the pipe.
  if (from === to) from = to = Math.min(i + 1, end);
  return { from, to };
}

/** An empty row with `cols` cells (formatTable lines it up). */
export function emptyRow(prefix: string, cols: number): string {
  return `${prefix}|${"  |".repeat(cols)}`;
}

/** A new table to start from. */
export function newTable(cols = 3, rows = 2): string[] {
  const head = Array.from({ length: cols }, (_, i) => `Column ${i + 1}`);
  return formatTable([`| ${head.join(" | ")} |`, `|${"---|".repeat(cols)}`, ...Array.from({ length: rows }, () => emptyRow("", cols))]);
}
