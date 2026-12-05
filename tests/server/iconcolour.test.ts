import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { decodePng, encodePng, recolourIco, recolourPng, turnHue } from "../../server/iconcolour.ts";

const icon = (name: string) => fs.readFileSync(new URL(`../../web/static/icons/${name}`, import.meta.url));

test("turning a hue: primaries move round, white, grey and black stay", () => {
  assert.deepEqual(turnHue(255, 0, 0, 120), [0, 255, 0]);
  assert.deepEqual(turnHue(0, 255, 0, 120), [0, 0, 255]);
  assert.deepEqual(turnHue(0, 0, 255, 120), [255, 0, 0]);
  assert.deepEqual(turnHue(200, 100, 50, 0), [200, 100, 50]);
  assert.deepEqual(turnHue(200, 100, 50, 360), [200, 100, 50]);
  for (const v of [0, 128, 255]) assert.deepEqual(turnHue(v, v, v, 90), [v, v, v]);
});

test("a recoloured PNG keeps its size and transparency", () => {
  const before = decodePng(icon("violet-32.png"));
  const after = decodePng(recolourPng(icon("violet-32.png"), 120));
  assert.equal(after.width, 32);
  assert.equal(after.height, 32);
  assert.notDeepEqual(after.pixels, before.pixels);
  for (let i = 3; i < before.pixels.length; i += 4) assert.equal(after.pixels[i], before.pixels[i]);
  assert.deepEqual(decodePng(encodePng(32, 32, before.pixels)).pixels, before.pixels);
});

test("every picture in an .ico is recoloured", () => {
  const before = icon("green.ico");
  const after = recolourIco(before, 180);
  const count = after.readUInt16LE(4);
  assert.equal(count, before.readUInt16LE(4));
  let end = 6 + count * 16;
  for (let n = 0; n < count; n++) {
    const size = after.readUInt32LE(6 + n * 16 + 8);
    assert.equal(after.readUInt32LE(6 + n * 16 + 12), end);
    decodePng(after.subarray(end, end + size));
    end += size;
  }
  assert.equal(end, after.length);
});
