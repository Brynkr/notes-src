// Recoloured app icons (Appearance → App icon → Colour): the drawn birds with
// every pixel's hue turned. Done here, not in the page, because the desktop
// windows fetch their icon by URL. Reads only the PNGs scripts/icons.mjs writes
// (8-bit RGBA, not interlaced), alone or inside an .ico. Loaded on demand.

import zlib from "node:zlib";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Turn one colour's hue by `degrees`, keeping its lightest and darkest channel: white, grey and black stay. */
export function turnHue(r: number, g: number, b: number, degrees: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const span = max - min;
  if (span === 0) return [r, g, b];
  let sector = max === r ? (g - b) / span : max === g ? (b - r) / span + 2 : (r - g) / span + 4; // -1..5
  sector = (((sector + degrees / 60) % 6) + 6) % 6;
  const rising = min + span * (1 - Math.abs((sector % 2) - 1));
  const mid = Math.round(rising);
  if (sector < 1) return [max, mid, min];
  if (sector < 2) return [mid, max, min];
  if (sector < 3) return [min, max, mid];
  if (sector < 4) return [min, mid, max];
  if (sector < 5) return [mid, min, max];
  return [max, min, mid];
}

export function decodePng(png: Buffer): { width: number; height: number; pixels: Buffer } {
  if (!png.subarray(0, 8).equals(SIGNATURE)) throw new Error("not a PNG");
  let width = 0;
  let height = 0;
  const data: Buffer[] = [];
  for (let at = 8; at + 8 <= png.length; ) {
    const length = png.readUInt32BE(at);
    const type = png.toString("latin1", at + 4, at + 8);
    const body = png.subarray(at + 8, at + 8 + length);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      if (body[8] !== 8 || body[9] !== 6 || body[12] !== 0) throw new Error("only 8-bit RGBA PNGs, not interlaced");
    } else if (type === "IDAT") data.push(body);
    at += 12 + length;
  }
  const raw = zlib.inflateSync(Buffer.concat(data));
  const stride = width * 4;
  if (raw.length !== (stride + 1) * height) throw new Error("PNG data has the wrong length");
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    for (let x = 0; x < stride; x++) {
      const i = y * stride + x;
      const left = x >= 4 ? pixels[i - 4]! : 0;
      const up = y > 0 ? pixels[i - stride]! : 0;
      const corner = x >= 4 && y > 0 ? pixels[i - stride - 4]! : 0;
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - corner;
        const a = Math.abs(p - left);
        const b = Math.abs(p - up);
        const c = Math.abs(p - corner);
        predicted = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      pixels[i] = (raw[y * (stride + 1) + 1 + x]! + predicted) & 255;
    }
  }
  return { width, height, pixels };
}

function chunk(type: string, body: Buffer): Buffer {
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, "latin1");
  body.copy(out, 8);
  out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
  return out;
}

export function encodePng(width: number, height: number, pixels: Buffer): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bits per channel
  header[9] = 6; // RGBA
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  // "Up" filter: cheap, and close to as small as choosing per row for these pictures.
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 2;
    for (let x = 0; x < stride; x++) {
      const i = y * stride + x;
      raw[y * (stride + 1) + 1 + x] = (pixels[i]! - (y > 0 ? pixels[i - stride]! : 0)) & 255;
    }
  }
  return Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

export function recolourPng(png: Buffer, degrees: number): Buffer {
  const { width, height, pixels } = decodePng(png);
  for (let i = 0; i < pixels.length; i += 4) {
    const [r, g, b] = turnHue(pixels[i]!, pixels[i + 1]!, pixels[i + 2]!, degrees);
    pixels[i] = r;
    pixels[i + 1] = g;
    pixels[i + 2] = b;
  }
  return encodePng(width, height, pixels);
}

/** An .ico whose pictures are PNGs, each recoloured. */
export function recolourIco(ico: Buffer, degrees: number): Buffer {
  const count = ico.readUInt16LE(4);
  const directory = Buffer.from(ico.subarray(0, 6 + count * 16));
  const pictures: Buffer[] = [];
  let offset = directory.length;
  for (let n = 0; n < count; n++) {
    const entry = 6 + n * 16;
    const size = ico.readUInt32LE(entry + 8);
    const start = ico.readUInt32LE(entry + 12);
    const picture = recolourPng(ico.subarray(start, start + size), degrees);
    directory.writeUInt32LE(picture.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += picture.length;
    pictures.push(picture);
  }
  return Buffer.concat([directory, ...pictures]);
}
