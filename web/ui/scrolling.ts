// "Smooth scrolling" off: each wheel step scrolls at once instead of gliding.
//
// Browsers (Chrome, Edge/WebView2, Firefox, WebKitGTK) animate mouse-wheel
// scrolls, and a page can't switch that off. So while the option is off, one
// wheel listener takes the step itself: it finds the element under the pointer
// that can scroll that way, moves it by the step, and cancels the browser's
// animated scroll. Touchpads already send small precise steps, so they feel the
// same either way. With the option on (the default) no listener is installed.

/** Pixels per "line" when the browser reports wheel steps in lines (Firefox). */
const LINE_PX = 20;

let installed = false;

export function setSmoothScrolling(on: boolean): void {
  if (on === !installed) return;
  if (on) window.removeEventListener("wheel", onWheel);
  // Not passive: we cancel the browser's own scroll. Bubble phase, so a handler
  // in the page that wants the wheel (and calls preventDefault) goes first.
  else window.addEventListener("wheel", onWheel, { passive: false });
  installed = !on;
}

function onWheel(e: WheelEvent): void {
  // Ctrl/Cmd+wheel (and touchpad pinch, sent as ctrl+wheel) zooms: leave it alone.
  if (e.defaultPrevented || e.ctrlKey || e.metaKey) return;
  let dx = e.deltaX;
  let dy = e.deltaY;
  if (e.shiftKey && dx === 0) [dx, dy] = [dy, 0]; // shift+wheel scrolls sideways
  if (dx === 0 && dy === 0) return;
  const vertical = Math.abs(dy) >= Math.abs(dx);
  const el = scrollerFor(e.target, vertical, vertical ? dy : dx);
  if (!el) return; // nothing scrollable that way: let the browser decide
  if (e.deltaMode === WheelEvent.DOM_DELTA_LINE) {
    dx *= LINE_PX;
    dy *= LINE_PX;
  } else if (e.deltaMode === WheelEvent.DOM_DELTA_PAGE) {
    dx *= el.clientWidth;
    dy *= el.clientHeight;
  }
  e.preventDefault();
  // Both axes go to the same element, so a slightly diagonal touchpad swipe still pans.
  if (dy) el.scrollTop += dy;
  if (dx) el.scrollLeft += dx;
}

/** The nearest element from `target` up that can still scroll by `delta` along that axis. */
function scrollerFor(target: EventTarget | null, vertical: boolean, delta: number): HTMLElement | null {
  for (let el = target instanceof Element ? target : null; el; el = el.parentElement) {
    if (!(el instanceof HTMLElement)) continue;
    // Range sliders, select lists and number boxes use the wheel themselves.
    if (el.tagName === "SELECT" || (el.tagName === "INPUT" && (el as HTMLInputElement).type !== "text")) return null;
    const size = vertical ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth;
    if (size < 1) continue;
    const overflow = getComputedStyle(el)[vertical ? "overflowY" : "overflowX"];
    if (overflow !== "auto" && overflow !== "scroll" && overflow !== "overlay") continue;
    const pos = vertical ? el.scrollTop : el.scrollLeft;
    if (delta > 0 ? pos < size - 0.5 : pos > 0.5) return el;
    // At the end already: the browser would hand the scroll to the parent too.
  }
  return null;
}
