import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MAX_PLACES, pageAt, pagesInView, pageTops, PdfState, pdfZoomStep, zoomLabel } from "../../web/viewer/pdfstate.ts";

function fakeStore(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
}

describe("PDF viewer mode: what it remembers", () => {
  test("a document's place comes back in a later session", () => {
    const store = fakeStore();
    let now = 1000;
    const a = new PdfState(store, () => now);
    assert.equal(a.place("/docs/a.pdf"), null);
    a.setPlace("/docs/a.pdf", { page: 12, offset: 0.4, zoom: "width", turns: 1 });
    now = 2000;
    a.setPlace("/docs/b.pdf", { page: 1, offset: 0, zoom: 1.25, turns: 0 });
    const b = new PdfState(store, () => now);
    assert.deepEqual(b.place("/docs/a.pdf"), { page: 12, offset: 0.4, zoom: "width", turns: 1, at: 1000 });
    assert.deepEqual(b.place("/docs/b.pdf")?.zoom, 1.25);
  });

  test("only so many places are kept: the ones saved longest ago go first", () => {
    let now = 0;
    const s = new PdfState(fakeStore(), () => ++now);
    for (let i = 0; i < MAX_PLACES + 5; i++) s.setPlace(`/d/${i}.pdf`, { page: 1, offset: 0, zoom: "page", turns: 0 });
    assert.equal(s.place("/d/0.pdf"), null);
    assert.equal(s.place("/d/4.pdf"), null);
    assert.ok(s.place("/d/5.pdf"));
    assert.ok(s.place(`/d/${MAX_PLACES + 4}.pdf`));
  });

  test("frequently read: by times opened, the latest first among equals; forgetting takes one off", () => {
    let now = 0;
    const store = fakeStore();
    const s = new PdfState(store, () => ++now);
    const f = (name: string) => ({ path: `/d/${name}.pdf`, name: `${name}.pdf`, size: 10, mtimeMs: 5 });
    s.opened(f("a"));
    s.opened(f("b"));
    s.opened(f("c"));
    s.opened(f("a"));
    assert.deepEqual(s.frequent(10).map((r) => r.name), ["a.pdf", "c.pdf", "b.pdf"]);
    assert.deepEqual(s.frequent(2).map((r) => r.name), ["a.pdf", "c.pdf"]);
    assert.equal(s.recent("/d/a.pdf")?.count, 2);
    s.setPlace("/d/c.pdf", { page: 3, offset: 0, zoom: "page", turns: 0 });
    s.forget("/d/c.pdf");
    assert.deepEqual(new PdfState(store).frequent(10).map((r) => r.name), ["a.pdf", "b.pdf"]);
    assert.equal(s.place("/d/c.pdf"), null);
  });

  test("tabs, the sidebar's side and the folder are kept; damaged storage starts afresh", () => {
    const store = fakeStore();
    const s = new PdfState(store);
    s.setTabs(["/a.pdf", "/b.pdf"], "/b.pdf");
    s.setSide("bookmarks");
    s.setFolder("/docs");
    const again = new PdfState(store);
    assert.deepEqual(again.tabs, ["/a.pdf", "/b.pdf"]);
    assert.equal(again.active, "/b.pdf");
    assert.equal(again.side, "bookmarks");
    assert.equal(again.folder, "/docs");
    s.setTabs(["/a.pdf"], "/gone.pdf");
    assert.equal(new PdfState(store).active, null, "an active tab that isn't open is no tab");
    const bad = new PdfState(fakeStore({ "notes-app:pdf:v1": '{"places":{"/x.pdf":{"page":"two","offset":9,"zoom":"huge"},"/y.pdf":{"page":2,"offset":0.5,"zoom":2,"turns":7}},"recent":[{"path":5},null],"tabs":"no","side":"up"}' }));
    assert.equal(bad.place("/x.pdf"), null);
    assert.deepEqual(bad.place("/y.pdf"), { page: 2, offset: 0.5, zoom: 2, turns: 0, at: 0 });
    assert.deepEqual(bad.frequent(5), []);
    assert.deepEqual(bad.tabs, []);
    assert.equal(bad.side, "files");
    assert.deepEqual(new PdfState(fakeStore({ "notes-app:pdf:v1": "{not json" })).tabs, []);
    assert.deepEqual(new PdfState(null).tabs, [], "no storage at all still works");
  });

  test("zoom steps and labels", () => {
    assert.equal(pdfZoomStep(1, 1), 1.1);
    assert.equal(pdfZoomStep(1, -1), 0.9);
    assert.equal(pdfZoomStep(0.83, 1), 0.9, "from a fitted zoom: the next stop");
    assert.equal(pdfZoomStep(0.83, -1), 0.75);
    assert.equal(pdfZoomStep(6.4, 1), 6.4);
    assert.equal(pdfZoomStep(0.25, -1), 0.25);
    assert.equal(zoomLabel("page", 0.61), "Fit page");
    assert.equal(zoomLabel("width", 1.3), "Fit width");
    assert.equal(zoomLabel(1.25, 1.25), "125%");
  });
});

describe("PDF viewer mode: pages down the scroll", () => {
  const heights = [100, 100, 50, 200];
  const tops = pageTops(heights, 8);

  test("each page starts after the one before and a gap", () => {
    assert.deepEqual(tops, [8, 116, 224, 282]);
    assert.deepEqual(pageTops([], 8), []);
  });

  test("the page at a position, and the pages in view", () => {
    assert.equal(pageAt(tops, 0), 0);
    assert.equal(pageAt(tops, 115), 0);
    assert.equal(pageAt(tops, 116), 1);
    assert.equal(pageAt(tops, 9999), 3);
    assert.deepEqual(pagesInView(tops, heights, 0, 100), { first: 0, last: 0 });
    assert.deepEqual(pagesInView(tops, heights, 50, 230), { first: 0, last: 2 });
    assert.deepEqual(pagesInView(tops, heights, 110, 120), { first: 1, last: 1 }, "from the gap under page 1: page 2 on");
    assert.deepEqual(pagesInView(tops, heights, 300, 9999), { first: 3, last: 3 });
    assert.deepEqual(pagesInView([], [], 0, 100), { first: 0, last: -1 });
  });
});
