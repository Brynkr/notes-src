import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { test } from "node:test";
// @ts-expect-error: a plain .mjs script, no types
import { writeTarGz, writeZip } from "../../scripts/archive.mjs";
import { tempDir } from "../helpers.ts";

/** Read back a .tar.gz: [path, mode, content] per entry. */
function readTar(file: string): { name: string; mode: number; dir: boolean; data: Buffer }[] {
  const buf = zlib.gunzipSync(fs.readFileSync(file));
  const out = [];
  for (let off = 0; off + 512 <= buf.length; ) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const str = (a: number, n: number) => h.subarray(a, a + n).toString("utf8").replace(/\0.*$/s, "");
    const prefix = str(345, 155);
    const name = (prefix ? prefix + "/" : "") + str(0, 100);
    const size = parseInt(str(124, 12), 8);
    const mode = parseInt(str(100, 8), 8);
    // Checksum: the header's bytes with the checksum field counted as spaces.
    const sum = [...h].reduce((s, b, i) => s + (i >= 148 && i < 156 ? 32 : b), 0);
    assert.equal(parseInt(str(148, 8), 8), sum, `checksum of ${name}`);
    out.push({ name, mode, dir: str(156, 1) === "5", data: buf.subarray(off + 512, off + 512 + size) });
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

test("tar.gz writer: shell scripts are runnable (755), other files 644, contents and long paths intact", async () => {
  const d = await tempDir("notes-targz-");
  const src = path.join(d, "pkg");
  const deep = path.join(src, "app", "chunks", "a-rather-long-folder-name-to-push-the-path-past-one-hundred-bytes");
  fs.mkdirSync(deep, { recursive: true });
  fs.writeFileSync(path.join(src, "install.sh"), "#!/usr/bin/env bash\necho hi\n");
  fs.writeFileSync(path.join(src, "README-INSTALL.txt"), "read me\n");
  fs.writeFileSync(path.join(deep, "chunk-ABCDEFGHIJKL.js"), "x".repeat(1500));
  writeTarGz(src, "notes-app-9.9.9", path.join(d, "out.tar.gz"));

  const entries = readTar(path.join(d, "out.tar.gz"));
  const byName = new Map(entries.map((e) => [e.name, e]));
  assert.equal(byName.get("notes-app-9.9.9/install.sh")?.mode, 0o755, "install.sh runnable");
  assert.equal(byName.get("notes-app-9.9.9/README-INSTALL.txt")?.mode, 0o644);
  assert.equal(byName.get("notes-app-9.9.9/")?.dir, true);
  assert.equal(byName.get("notes-app-9.9.9/install.sh")?.data.toString(), "#!/usr/bin/env bash\necho hi\n");
  const long = entries.find((e) => e.name.endsWith("chunk-ABCDEFGHIJKL.js"));
  assert.ok(long && long.name.length > 100, "long path stored via the ustar prefix");
  assert.equal(long.data.length, 1500);
  fs.rmSync(d, { recursive: true, force: true });
});

test("zip writer: valid archive, deflated contents round-trip, Unix modes recorded (install.sh runnable)", async () => {
  const d = await tempDir("notes-zip-");
  const src = path.join(d, "pkg");
  fs.mkdirSync(path.join(src, "app", "web"), { recursive: true });
  fs.writeFileSync(path.join(src, "install.sh"), "#!/usr/bin/env bash\necho hi\n");
  fs.writeFileSync(path.join(src, "app", "web", "app.js"), "console.log('x');\n".repeat(500));
  writeZip(src, "notes-app-9.9.9", path.join(d, "out.zip"));
  const z = fs.readFileSync(path.join(d, "out.zip"));

  // End of central directory, then each central entry, as an unzip tool reads it.
  const eocd = z.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd > 0, "end-of-central-directory record present");
  const count = z.readUInt16LE(eocd + 10);
  let p = z.readUInt32LE(eocd + 16);
  const seen = new Map<string, { mode: number; data: Buffer }>();
  for (let i = 0; i < count; i++) {
    assert.equal(z.readUInt32LE(p), 0x02014b50);
    const method = z.readUInt16LE(p + 10);
    const crc = z.readUInt32LE(p + 16);
    const csize = z.readUInt32LE(p + 20);
    const nameLen = z.readUInt16LE(p + 28);
    const mode = z.readUInt32LE(p + 38) >>> 16;
    const localOff = z.readUInt32LE(p + 42);
    const name = z.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    const dataStart = localOff + 30 + z.readUInt16LE(localOff + 26) + z.readUInt16LE(localOff + 28);
    const raw = z.subarray(dataStart, dataStart + csize);
    const data = method === 8 ? zlib.inflateRawSync(raw) : raw;
    if (!name.endsWith("/")) assert.equal(zlib.crc32(data), crc, `crc of ${name}`);
    seen.set(name, { mode, data });
    p += 46 + nameLen;
  }
  assert.equal(seen.get("notes-app-9.9.9/install.sh")?.mode, 0o100755, "install.sh runnable after unzip");
  assert.equal(seen.get("notes-app-9.9.9/app/web/app.js")?.mode, 0o100644);
  assert.equal(seen.get("notes-app-9.9.9/app/web/app.js")?.data.length, "console.log('x');\n".length * 500);
  assert.ok(fs.statSync(path.join(d, "out.zip")).size < 2000, "actually compressed");
  fs.rmSync(d, { recursive: true, force: true });
});
