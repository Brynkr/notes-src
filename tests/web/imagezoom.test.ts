import assert from "node:assert/strict";
import { test } from "node:test";
import { centred, fitScale, stepIndex, zoomOffset, zoomScale } from "../../web/ui/imagezoom.ts";

test("fitScale: big pictures shrink to fit, small ones keep their size", () => {
  assert.equal(fitScale({ w: 1600, h: 800 }, { w: 800, h: 600 }), 0.5, "width decides");
  assert.equal(fitScale({ w: 800, h: 1600 }, { w: 800, h: 400 }), 0.25, "height decides");
  assert.equal(fitScale({ w: 300, h: 200 }, { w: 1920, h: 1080 }), 1, "never enlarged");
  assert.equal(fitScale({ w: 0, h: 0 }, { w: 800, h: 600 }), 1, "nothing loaded yet");
});

test("zoomScale: twice the fitted size, or full size where that is larger", () => {
  assert.equal(zoomScale(1), 2);
  assert.equal(zoomScale(0.75), 1.5);
  assert.equal(zoomScale(0.5), 1);
  assert.equal(zoomScale(0.2), 1, "a heavily shrunk picture zooms to full size");
});

test("zoomOffset: the spot under the pointer stays there", () => {
  // 1600 wide, fitted at 0.5 in an 800 view (so it starts at 0), zoomed to 1.
  // The pointer at 400 is over image pixel 800, which must still be at 400.
  assert.equal(zoomOffset(400, 0, 0.5, 1, 1600, 800), -400);
  assert.equal(zoomOffset(200, 0, 0.5, 1, 1600, 800), -200);
});

test("zoomOffset: pointer at the fitted picture's edges shows the zoomed picture's edges", () => {
  assert.equal(zoomOffset(0, 0, 0.5, 1, 1600, 800), 0, "left edge");
  assert.equal(zoomOffset(800, 0, 0.5, 1, 1600, 800), -800, "right edge");
});

test("zoomOffset: no gap at an edge, in the bars beside the picture or beyond it", () => {
  // 1000 wide at fit 1 in a 1400 view: bars of 200 each side; zoomed to 2 it is 2000 wide.
  const fitOrigin = centred(1000, 1, 1400);
  assert.equal(fitOrigin, 200);
  assert.equal(zoomOffset(50, fitOrigin, 1, 2, 1000, 1400), 0, "in the left bar: the left edge, flush");
  assert.equal(zoomOffset(1390, fitOrigin, 1, 2, 1000, 1400), -600, "in the right bar: the right edge, flush");
  assert.equal(zoomOffset(-500, fitOrigin, 1, 2, 1000, 1400), 0, "dragged out of the window");
  assert.equal(zoomOffset(700, fitOrigin, 1, 2, 1000, 1400), -300, "the middle stays in the middle");
});

test("zoomOffset: an axis that still fits when zoomed is centred", () => {
  // 200 tall at zoom 2 is 400, in a 1000-tall view.
  assert.equal(zoomOffset(10, 400, 1, 2, 200, 1000), 300);
  assert.equal(zoomOffset(990, 400, 1, 2, 200, 1000), 300);
});

test("stepIndex: stops at the first and last picture", () => {
  assert.equal(stepIndex(0, 1, 3), 1);
  assert.equal(stepIndex(2, 1, 3), 2);
  assert.equal(stepIndex(0, -1, 3), 0);
  assert.equal(stepIndex(1, -5, 3), 0, "Home");
  assert.equal(stepIndex(1, 5, 3), 2, "End");
  assert.equal(stepIndex(0, 0, 0), 0, "an empty list");
});
