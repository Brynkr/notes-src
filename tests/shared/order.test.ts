import assert from "node:assert/strict";
import { test } from "node:test";
import { applyOrder, formatOrder, mergeOrder, parseOrder } from "../../shared/order.ts";

test("order file round-trips and tolerates junk, duplicates and leftover markers", () => {
  const o = { pinned: ["a.md", "b.md"], order: ["c.md", "d.md"] };
  assert.deepEqual(parseOrder(formatOrder(o)), o);
  const messy = "[pinned]\na.md\na.md\n<<<<<<< HEAD\n[order]\nc.md\na.md\n=======\nnot a section\n>>>>>>> x\n";
  assert.deepEqual(parseOrder(messy), { pinned: ["a.md"], order: ["c.md", "not a section"] });
  assert.deepEqual(parseOrder(null), { pinned: [], order: [] });
});

test("formatOrder drops unsafe paths", () => {
  const text = formatOrder({ pinned: ["../x.md", "/abs.md", "ok.md", "notes.txt"], order: ["sub/y.md"] });
  assert.deepEqual(parseOrder(text), { pinned: ["ok.md"], order: ["sub/y.md"] });
});

test("merge: pins from both sides survive, unpins win, our order is kept and theirs slots in", () => {
  const base = { pinned: ["p.md"], order: ["a.md", "b.md", "c.md"] };
  const ours = { pinned: ["p.md", "q.md"], order: ["c.md", "a.md", "b.md"] }; // pinned q, moved c up
  const theirs = { pinned: [], order: ["a.md", "n.md", "b.md", "c.md"] }; // unpinned p, added n after a
  const m = mergeOrder(base, ours, theirs);
  assert.deepEqual(m.pinned, ["q.md"]);
  assert.deepEqual(m.order, ["c.md", "a.md", "n.md", "b.md"]);
});

test("merge: a note removed on one side (trashed) is dropped", () => {
  const base = { pinned: [], order: ["a.md", "b.md"] };
  const m = mergeOrder(base, { pinned: [], order: ["b.md"] }, { pinned: [], order: ["b.md", "a.md"] });
  assert.deepEqual(m.order, ["b.md"]);
});

test("applyOrder: pinned first, then unplaced notes newest first, then the hand order", () => {
  const n = (path: string, modifiedMs: number) => ({ path, modifiedMs });
  const notes = [n("Home/a.md", 1), n("Home/b.md", 2), n("Home/c.md", 3), n("Home/new.md", 9), n("Home/p.md", 5)];
  const r = applyOrder(notes, { pinned: ["p.md", "gone.md"], order: ["a.md", "c.md", "b.md"] }, (x) => x.path.slice(5));
  assert.deepEqual(r.pinned.map((x) => x.path), ["Home/p.md"]);
  assert.deepEqual(r.rest.map((x) => x.path), ["Home/new.md", "Home/a.md", "Home/c.md", "Home/b.md"]);
});
