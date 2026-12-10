// The image viewer's sums, apart from the DOM so they can be unit-tested
// (tests/web/imagezoom.test.ts). Sizes are CSS pixels.

export interface Size {
  w: number;
  h: number;
}

/** Scale at which an image fits the view. Small images stay at their own size (never enlarged). */
export function fitScale(image: Size, view: Size): number {
  if (image.w <= 0 || image.h <= 0) return 1;
  return Math.min(1, view.w / image.w, view.h / image.h);
}

/** Scale while the button is held: twice the fitted size, or full size where that is larger. */
export function zoomScale(fit: number): number {
  return Math.max(1, fit * 2);
}

/** Where an image `length` long at `scale` starts when centred in `view`. */
export function centred(length: number, scale: number, view: number): number {
  return (view - length * scale) / 2;
}

/**
 * One axis of the zoomed image's position. The part of the image that was
 * under the pointer in the fitted view stays under it, so moving the pointer
 * across the fitted picture travels across the whole zoomed one. The image
 * never leaves a gap at an edge it could cover; an axis that still fits is centred.
 */
export function zoomOffset(pointer: number, fitOrigin: number, fit: number, zoom: number, length: number, view: number): number {
  const zoomed = length * zoom;
  if (zoomed <= view) return (view - zoomed) / 2;
  // Beside the fitted picture (or outside the window) counts as its nearest edge.
  const p = Math.min(fitOrigin + length * fit, Math.max(fitOrigin, pointer));
  const at = (p - fitOrigin) / fit; // image pixel under the pointer
  return Math.min(0, Math.max(view - zoomed, p - at * zoom));
}

/** Where stepping `by` from `index` lands in a list of `count` (no wrapping). */
export function stepIndex(index: number, by: number, count: number): number {
  return Math.min(Math.max(0, count - 1), Math.max(0, index + by));
}
