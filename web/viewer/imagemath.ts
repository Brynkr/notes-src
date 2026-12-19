// The image viewer mode's sums, apart from the DOM so they can be unit-tested
// (tests/web/imagemath.test.ts). Sizes are CSS pixels.

import type { Size } from "../ui/imagezoom.ts";

export interface Point {
  x: number;
  y: number;
}

// --- the thumbnail grid: only the tiles near the view exist -------------------

export interface GridLayout {
  cols: number;
  rows: number;
  /** One tile, label included. */
  tileW: number;
  tileH: number;
  gap: number;
  pad: number;
  /** The whole grid's height, for the scrollbar. */
  height: number;
}

export const LABEL_H = 24;

export function gridLayout(count: number, width: number, thumb: number, gap = 10, pad = 12): GridLayout {
  const tileW = thumb;
  const tileH = thumb + LABEL_H;
  const cols = Math.max(1, Math.floor((width - pad * 2 + gap) / (tileW + gap)));
  const rows = Math.ceil(count / cols);
  return { cols, rows, tileW, tileH, gap, pad, height: rows ? pad * 2 + rows * tileH + (rows - 1) * gap : 0 };
}

export function tilePosition(l: GridLayout, index: number): Point {
  return { x: l.pad + (index % l.cols) * (l.tileW + l.gap), y: l.pad + Math.floor(index / l.cols) * (l.tileH + l.gap) };
}

/** The tiles to have in the page: those in view and a couple of rows either side. `last` is one past the end. */
export function visibleRange(l: GridLayout, count: number, scrollTop: number, viewHeight: number, overscan = 2): { first: number; last: number } {
  const pitch = l.tileH + l.gap;
  const firstRow = Math.max(0, Math.floor((scrollTop - l.pad) / pitch) - overscan);
  const lastRow = Math.min(l.rows - 1, Math.floor((scrollTop + viewHeight - l.pad) / pitch) + overscan);
  return { first: Math.min(count, firstRow * l.cols), last: Math.min(count, (lastRow + 1) * l.cols) };
}

/** Where the selection goes for an arrow, Home, End or a page key; the index unchanged for other keys. */
export function gridKey(index: number, key: string, l: GridLayout, count: number, viewHeight: number): number {
  if (!count) return -1;
  if (index < 0) return 0;
  const page = Math.max(1, Math.floor(viewHeight / (l.tileH + l.gap))) * l.cols;
  const to =
    key === "ArrowLeft" ? index - 1
    : key === "ArrowRight" ? index + 1
    : key === "ArrowUp" ? index - l.cols
    : key === "ArrowDown" ? index + l.cols
    : key === "PageUp" ? index - page
    : key === "PageDown" ? index + page
    : key === "Home" ? 0
    : key === "End" ? count - 1
    : index;
  if (key === "ArrowUp" && to < 0) return index; // already in the top row
  if (key === "ArrowDown" && to >= count) return Math.floor(index / l.cols) === l.rows - 1 ? index : count - 1; // onto a short last row
  return Math.min(count - 1, Math.max(0, to));
}

/** How far to scroll so a tile is wholly in view (the scroll position unchanged when it already is). */
export function scrollToShow(l: GridLayout, index: number, scrollTop: number, viewHeight: number): number {
  const { y } = tilePosition(l, index);
  if (y - l.pad < scrollTop) return y - l.pad;
  if (y + l.tileH + l.pad > scrollTop + viewHeight) return y + l.tileH + l.pad - viewHeight;
  return scrollTop;
}

// --- the picture: zoom, pan, quarter turns -------------------------------------

export const MIN_SCALE = 0.02;
export const MAX_SCALE = 32;

/** A picture's size on its side or upright, after `turns` quarter turns. */
export function turned(size: Size, turns: number): Size {
  return turns % 2 ? { w: size.h, h: size.w } : size;
}

/** The picture's corner after zooming to `next`, with the point under the pointer staying put. */
export function zoomAt(offset: Point, scale: number, next: number, pointer: Point): Point {
  const k = next / scale;
  return { x: pointer.x - (pointer.x - offset.x) * k, y: pointer.y - (pointer.y - offset.y) * k };
}

/** No gap at an edge the picture could cover; an axis that fits in the view is centred. */
export function clampOffset(offset: Point, image: Size, scale: number, view: Size): Point {
  const axis = (at: number, length: number, room: number): number => {
    const shown = length * scale;
    return shown <= room ? (room - shown) / 2 : Math.min(0, Math.max(room - shown, at));
  };
  return { x: axis(offset.x, image.w, view.w), y: axis(offset.y, image.h, view.h) };
}

/** True when the picture is bigger than the view on some axis: dragging moves it. */
export function canPan(image: Size, scale: number, view: Size): boolean {
  return image.w * scale > view.w + 0.5 || image.h * scale > view.h + 0.5;
}

const STOPS = [0.05, 0.1, 0.15, 0.25, 0.33, 0.5, 0.67, 0.75, 1, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 32];

/** The next tidy zoom level up or down; the fitted size is one of the stops. */
export function zoomStop(scale: number, dir: 1 | -1, fit: number): number {
  const stops = STOPS.includes(fit) ? STOPS : [...STOPS, fit].sort((a, b) => a - b);
  if (dir > 0) return stops.find((s) => s > scale * 1.001) ?? stops[stops.length - 1];
  for (let i = stops.length - 1; i >= 0; i--) if (stops[i] < scale * 0.999) return stops[i];
  return stops[0];
}

/** Wheel movement to a zoom factor: one notch of an ordinary wheel is about 15%. */
export function wheelZoom(deltaY: number): number {
  return Math.pow(1.15, -Math.max(-4, Math.min(4, deltaY / 100)));
}
