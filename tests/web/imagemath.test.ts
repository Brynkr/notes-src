import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { canPan, clampOffset, gridKey, gridLayout, scrollToShow, tilePosition, turned, visibleRange, wheelZoom, zoomAt, zoomStop, LABEL_H } from "../../web/viewer/imagemath.ts";

describe("image viewer mode: the thumbnail grid", () => {
  test("columns fill the width; the height covers every row", () => {
    const l = gridLayout(10, 12 + 4 * 100 + 3 * 10 + 12, 100);
    assert.equal(l.cols, 4);
    assert.equal(l.rows, 3);
    assert.equal(l.tileH, 100 + LABEL_H);
    assert.equal(l.height, 24 + 3 * l.tileH + 2 * 10);
    assert.equal(gridLayout(10, 12 + 4 * 100 + 3 * 10 + 11, 100).cols, 3, "a pixel short: one column fewer");
    assert.equal(gridLayout(5, 40, 100).cols, 1, "never no columns");
    assert.equal(gridLayout(0, 800, 100).height, 0);
    assert.deepEqual(tilePosition(l, 0), { x: 12, y: 12 });
    assert.deepEqual(tilePosition(l, 5), { x: 12 + 110, y: 12 + l.tileH + 10 });
  });

  test("only the tiles near the view are asked for", () => {
    const l = gridLayout(2000, 12 + 5 * 100 + 4 * 10 + 12, 100); // 5 columns, 400 rows
    const pitch = l.tileH + l.gap;
    assert.deepEqual(visibleRange(l, 2000, 0, 600), { first: 0, last: (Math.floor((600 - 12) / pitch) + 3) * 5 });
    const mid = visibleRange(l, 2000, 100 * pitch, 600);
    assert.equal(mid.first, 97 * 5, "row 99 still shows a sliver (the grid's top padding), and two more rows above it");
    assert.ok(mid.last - mid.first <= 10 * 5, "a screenful and a couple of rows, not the folder");
    const end = visibleRange(l, 2000, l.height - 600, 600);
    assert.equal(end.last, 2000);
    assert.deepEqual(visibleRange(gridLayout(0, 800, 100), 0, 0, 600), { first: 0, last: 0 });
    assert.deepEqual(visibleRange(gridLayout(3, 800, 100), 3, 0, 600), { first: 0, last: 3 });
  });

  test("arrow, page, Home and End keys move the selection and stop at the edges", () => {
    const l = gridLayout(10, 12 + 4 * 100 + 3 * 10 + 12, 100); // 4 columns: rows 0-3, 4-7, 8-9
    const k = (i: number, key: string) => gridKey(i, key, l, 10, 300);
    assert.equal(k(-1, "ArrowRight"), 0, "nothing selected: the first");
    assert.equal(k(0, "ArrowLeft"), 0);
    assert.equal(k(3, "ArrowRight"), 4, "wraps to the next row");
    assert.equal(k(1, "ArrowUp"), 1, "top row stays");
    assert.equal(k(1, "ArrowDown"), 5);
    assert.equal(k(6, "ArrowDown"), 9, "onto a short last row: its end");
    assert.equal(k(9, "ArrowDown"), 9);
    assert.equal(k(5, "Home"), 0);
    assert.equal(k(5, "End"), 9);
    assert.equal(k(1, "PageDown"), 9);
    assert.equal(k(9, "PageUp"), 1);
    assert.equal(k(4, "x"), 4);
    assert.equal(gridKey(0, "ArrowRight", gridLayout(0, 400, 100), 0, 300), -1);
  });

  test("scrolling just far enough to show a tile", () => {
    const l = gridLayout(100, 12 + 4 * 100 + 3 * 10 + 12, 100);
    assert.equal(scrollToShow(l, 0, 0, 300), 0);
    assert.equal(scrollToShow(l, 0, 500, 300), 0, "above: to its top");
    const y = tilePosition(l, 40).y;
    assert.equal(scrollToShow(l, 40, 0, 300), y + l.tileH + 12 - 300, "below: its bottom at the view's");
    assert.equal(scrollToShow(l, 40, y - 20, 300), y - 20, "in view: no move");
  });
});

describe("image viewer mode: zoom and pan", () => {
  test("zooming keeps the point under the pointer still", () => {
    const o = zoomAt({ x: 100, y: 50 }, 0.5, 1, { x: 300, y: 250 });
    // The image point under the pointer: (300-100)/0.5 = 400, (250-50)/0.5 = 400.
    assert.deepEqual({ x: o.x + 400 * 1, y: o.y + 400 * 1 }, { x: 300, y: 250 });
    assert.deepEqual(zoomAt({ x: 10, y: 20 }, 1, 1, { x: 0, y: 0 }), { x: 10, y: 20 });
  });

  test("the picture never leaves a gap it could cover, and is centred where it fits", () => {
    const view = { w: 800, h: 600 };
    assert.deepEqual(clampOffset({ x: 50, y: 50 }, { w: 400, h: 300 }, 1, view), { x: 200, y: 150 }, "fits: centred");
    assert.deepEqual(clampOffset({ x: 50, y: -5000 }, { w: 2000, h: 1500 }, 1, view), { x: 0, y: -900 });
    assert.deepEqual(clampOffset({ x: -300, y: 40 }, { w: 2000, h: 500 }, 1, view), { x: -300, y: 50 }, "one axis pans, the other is centred");
    assert.equal(canPan({ w: 2000, h: 500 }, 1, view), true);
    assert.equal(canPan({ w: 2000, h: 500 }, 0.4, view), false);
  });

  test("quarter turns swap the sides", () => {
    assert.deepEqual(turned({ w: 4, h: 3 }, 1), { w: 3, h: 4 });
    assert.deepEqual(turned({ w: 4, h: 3 }, 2), { w: 4, h: 3 });
    assert.deepEqual(turned({ w: 4, h: 3 }, 3), { w: 3, h: 4 });
  });

  test("zoom steps go through tidy stops, the fitted size among them", () => {
    assert.equal(zoomStop(1, 1, 0.4), 1.5);
    assert.equal(zoomStop(1, -1, 0.4), 0.75);
    assert.equal(zoomStop(0.33, 1, 0.4), 0.4, "the fitted size is a stop");
    assert.equal(zoomStop(0.5, -1, 0.4), 0.4);
    assert.equal(zoomStop(32, 1, 0.4), 32);
    assert.equal(zoomStop(0.05, -1, 0.4), 0.05);
    assert.ok(wheelZoom(-100) > 1 && wheelZoom(100) < 1);
    assert.ok(Math.abs(wheelZoom(-100) * wheelZoom(100) - 1) < 1e-9);
    assert.equal(wheelZoom(-100000), wheelZoom(-400), "a flung wheel is capped");
  });
});
