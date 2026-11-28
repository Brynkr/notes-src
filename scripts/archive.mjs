// Release archives written by Node itself: a .tar.gz (ustar + zlib) and a
// .zip (below). The .tar.gz writer exists so release archives
// built on Windows still mark the shell scripts as runnable: Windows' own tar
// can't record Unix permissions, which left install.sh without its run flag.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const BLOCK = 512;

function octal(n, width) {
  // width includes the trailing NUL.
  return n.toString(8).padStart(width - 1, "0") + "\0";
}

function header(name, { size, mode, mtime, dir }) {
  const h = Buffer.alloc(BLOCK);
  // Long paths: the part before the last "/" that fits goes in "prefix" (155 bytes).
  let prefix = "";
  let short = name;
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf("/", 155);
    if (cut <= 0 || Buffer.byteLength(name.slice(cut + 1)) > 100) throw new Error(`Path too long for tar: ${name}`);
    prefix = name.slice(0, cut);
    short = name.slice(cut + 1);
  }
  h.write(short, 0, 100, "utf8");
  h.write(octal(mode, 8), 100, 8, "ascii");
  h.write(octal(0, 8), 108, 8, "ascii"); // uid
  h.write(octal(0, 8), 116, 8, "ascii"); // gid
  h.write(octal(size, 12), 124, 12, "ascii");
  h.write(octal(Math.floor(mtime / 1000), 12), 136, 12, "ascii");
  h.write("        ", 148, 8, "ascii"); // checksum placeholder (spaces)
  h.write(dir ? "5" : "0", 156, 1, "ascii");
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  h.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(octal(sum, 7) + " ", 148, 8, "ascii");
  return h;
}

/**
 * Pack `dir` (as top-level folder `name`) into a gzipped tar at `outFile`.
 * `executable(relPath)` says which files get mode 755 (others 644; folders 755).
 */
export function writeTarGz(dir, name, outFile, executable = (p) => p.endsWith(".sh")) {
  const parts = [];
  const mtime = Date.now();
  const walk = (abs, rel) => {
    parts.push(header(`${rel}/`, { size: 0, mode: 0o755, mtime, dir: true }));
    for (const e of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const childAbs = path.join(abs, e.name);
      const childRel = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(childAbs, childRel);
      else if (e.isFile()) {
        const data = fs.readFileSync(childAbs);
        parts.push(header(childRel, { size: data.length, mode: executable(childRel) ? 0o755 : 0o644, mtime, dir: false }));
        parts.push(data);
        const pad = (BLOCK - (data.length % BLOCK)) % BLOCK;
        if (pad) parts.push(Buffer.alloc(pad));
      }
    }
  };
  walk(dir, name);
  parts.push(Buffer.alloc(BLOCK * 2)); // end of archive
  fs.writeFileSync(outFile, zlib.gzipSync(Buffer.concat(parts), { level: 9 }));
}

// --- .zip ----------------------------------------------------------------------
// Written here too (deflate via zlib), so a release doesn't depend on which
// "zip" or "tar" happens to be on the PATH (Git Bash's GNU tar can't write
// zips), and the zip records Unix permissions: unzip keeps install.sh runnable.

function dosTime(ms) {
  const d = new Date(ms);
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** Pack `dir` (as top-level folder `name`) into a zip at `outFile`. */
export function writeZip(dir, name, outFile, executable = (p) => p.endsWith(".sh")) {
  const entries = [];
  const walk = (abs, rel) => {
    entries.push({ name: `${rel}/`, data: Buffer.alloc(0), mode: 0o40755 });
    for (const e of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const childAbs = path.join(abs, e.name);
      const childRel = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(childAbs, childRel);
      else if (e.isFile()) entries.push({ name: childRel, data: fs.readFileSync(childAbs), mode: executable(childRel) ? 0o100755 : 0o100644 });
    }
  };
  walk(dir, name);

  const { time, date } = dosTime(Date.now());
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const isDir = e.name.endsWith("/");
    const packed = isDir ? Buffer.alloc(0) : zlib.deflateRawSync(e.data, { level: 9 });
    const method = isDir ? 0 : 8;
    const crc = isDir ? 0 : zlib.crc32(e.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra
    locals.push(local, nameBuf, packed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by: Unix, so the permissions below count
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(e.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    // 30 extra, 32 comment, 34 disk, 36 internal attrs: all 0
    central.writeUInt32LE(((e.mode << 16) | (isDir ? 0x10 : 0)) >>> 0, 38); // Unix mode + MS-DOS directory bit
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + packed.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  fs.writeFileSync(outFile, Buffer.concat([...locals, cd, end]));
}
