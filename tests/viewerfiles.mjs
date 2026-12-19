// Real pictures and PDFs for the viewer modes' tests, made here so nothing
// binary is checked in: a PNG of any size in one colour (with a darker band,
// so a zoomed or turned picture can be told from a blank one), and a PDF with
// text on each page, bookmarks and a link from the first page to the last.
import zlib from "node:zlib";

const be32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  return Buffer.concat([be32(data.length), body, be32(zlib.crc32(body))]);
}

/** A width x height PNG filled with [r, g, b], the top quarter darker. */
export function png(width, height, [r, g, b]) {
  const row = Buffer.alloc(1 + width * 3);
  const dark = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) {
    row.set([r, g, b], 1 + x * 3);
    dark.set([r >> 1, g >> 1, b >> 1], 1 + x * 3);
  }
  const rows = [];
  for (let y = 0; y < height; y++) rows.push(y < height / 4 ? dark : row);
  const ihdr = Buffer.concat([be32(width), be32(height), Buffer.from([8, 2, 0, 0, 0])]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(Buffer.concat(rows), { level: 1 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** A small SVG picture. */
export const svg = (colour = "#2d6a6e") =>
  Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200" viewBox="0 0 320 200"><rect width="320" height="200" fill="${colour}"/><circle cx="160" cy="100" r="60" fill="#fff"/></svg>`);

const esc = (s) => s.replace(/[\\()]/g, "\\$&");

/**
 * A PDF. `pages`: each page's lines of text (the first is drawn as a heading).
 * `bookmarks`: [title, page index] pairs. The first page gets a link to the last.
 * Letter size, Helvetica (not embedded: the viewer supplies it).
 */
export function pdf(pages, bookmarks = []) {
  const objs = []; // 1-based: objs[n - 1] is object n's body
  const add = (body) => objs.push(body) && objs.length;
  const catalog = add("");
  const tree = add("");
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const pageIds = pages.map(() => add(""));
  pages.forEach((lines, i) => {
    let text = "BT\n";
    lines.forEach((line, n) => {
      text += `/F1 ${n === 0 ? 24 : 12} Tf\n1 0 0 1 72 ${n === 0 ? 720 : 690 - n * 18} Tm\n(${esc(line)}) Tj\n`;
    });
    text += "ET\n";
    const content = add(`<< /Length ${text.length} >>\nstream\n${text}endstream`);
    const annots = i === 0 && pages.length > 1 ? ` /Annots [<< /Type /Annot /Subtype /Link /Rect [72 640 320 664] /Border [0 0 0] /Dest [${pageIds[pages.length - 1]} 0 R /Fit] >>]` : "";
    objs[pageIds[i] - 1] = `<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 612 792] /Contents ${content} 0 R /Resources << /Font << /F1 ${font} 0 R >> >>${annots} >>`;
  });
  objs[tree - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  let outlines = "";
  if (bookmarks.length) {
    const root = add("");
    const ids = bookmarks.map(() => add(""));
    bookmarks.forEach(([title, page], i) => {
      objs[ids[i] - 1] =
        `<< /Title (${esc(title)}) /Parent ${root} 0 R` +
        (i > 0 ? ` /Prev ${ids[i - 1]} 0 R` : "") +
        (i < ids.length - 1 ? ` /Next ${ids[i + 1]} 0 R` : "") +
        ` /Dest [${pageIds[page]} 0 R /XYZ 0 792 null] >>`;
    });
    objs[root - 1] = `<< /Type /Outlines /First ${ids[0]} 0 R /Last ${ids[ids.length - 1]} 0 R /Count ${ids.length} >>`;
    outlines = ` /Outlines ${root} 0 R`;
  }
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${tree} 0 R${outlines} >>`;
  let out = "%PDF-1.4\n";
  const offsets = objs.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
