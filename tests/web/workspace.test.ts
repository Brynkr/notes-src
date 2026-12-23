import assert from "node:assert/strict";
import { test } from "node:test";
import { Workspace } from "../../web/state/workspace.ts";

test("swap: dragging a pane's title bar onto another swaps their places and keeps both notes", () => {
  const ws = new Workspace(null);
  ws.open("Home/a.md");
  ws.openToSide("Home/b.md");
  ws.openToSide("Work/c.py");
  const [p1, p2, p3] = ws.state.panes.map((p) => p.id);
  const changes: boolean[] = [];
  ws.onChange((_s, structural) => changes.push(structural));

  ws.swap(p1, p3);
  assert.deepEqual(ws.state.panes.map((p) => p.notePath), ["Work/c.py", "Home/b.md", "Home/a.md"]);
  assert.deepEqual(ws.state.panes.map((p) => p.id), [p3, p2, p1], "same panes (editors survive), new places");
  assert.equal(ws.state.activePaneId, p1, "the moved pane is active");
  assert.equal(ws.state.layout, "3");
  assert.deepEqual(changes, [true]);

  ws.swap(p1, p1);
  ws.swap(p1, "nope");
  assert.equal(changes.length, 1, "no-ops don't re-render");
});

test("open in a given pane: a note dropped on a pane opens there and makes it active", () => {
  const ws = new Workspace(null);
  ws.open("Home/a.md");
  ws.openToSide("Home/b.md");
  const [left] = ws.state.panes.map((p) => p.id);
  ws.open("Home/c.md", left);
  assert.deepEqual(ws.state.panes.map((p) => p.notePath), ["Home/c.md", "Home/b.md"]);
  assert.equal(ws.state.activePaneId, left);
});

// --- tabs (IDE mode) ---------------------------------------------------------------

const mem = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), clear: () => m.clear(), key: () => null, length: 0 } as Storage;
};

test("tabs: IDE mode adds a tab per file; notes mode replaces the current one", () => {
  const w = new Workspace(mem());
  const id = w.active.id;
  w.open("Home/a.md");
  w.open("Home/b.md");
  assert.deepEqual(w.active.tabs, ["Home/b.md"], "notes mode: one tab, replaced");
  w.tabsEnabled = true;
  w.open("Work/x.py");
  w.open("Work/y.py");
  assert.deepEqual(w.pane(id)!.tabs, ["Home/b.md", "Work/x.py", "Work/y.py"]);
  assert.equal(w.active.notePath, "Work/y.py");
  // Opening one that has a tab just shows it, where it was left.
  w.saveView(id, { anchor: 5, head: 9 }, 40);
  w.open("Work/x.py");
  w.saveView(id, { anchor: 2, head: 2 }, 0);
  w.open("Work/y.py");
  assert.deepEqual([w.active.cursor, w.active.scrollTop], [{ anchor: 5, head: 9 }, 40], "view restored");
  assert.deepEqual(w.active.views["Work/x.py"], { cursor: { anchor: 2, head: 2 }, scrollTop: 0 });
  // A new tab goes right after the current one.
  w.open("Work/x.py");
  w.open("Work/z.py");
  assert.deepEqual(w.active.tabs, ["Home/b.md", "Work/x.py", "Work/z.py", "Work/y.py"]);
});

test("tabs: close shows a neighbour; cycle wraps; rename and delete follow", () => {
  const w = new Workspace(mem());
  w.tabsEnabled = true;
  const id = w.active.id;
  for (const f of ["a.py", "b.py", "c.py"]) w.open(f);
  w.open("b.py");
  w.closeTab(id, "b.py");
  assert.deepEqual([w.active.tabs, w.active.notePath], [["a.py", "c.py"], "c.py"]);
  w.cycleTab(id, 1);
  assert.equal(w.active.notePath, "a.py");
  w.cycleTab(id, -1);
  assert.equal(w.active.notePath, "c.py");
  w.renamed("a.py", "src/a.py");
  assert.deepEqual(w.active.tabs, ["src/a.py", "c.py"]);
  w.noteGone("c.py");
  assert.deepEqual([w.active.tabs, w.active.notePath], [["src/a.py"], "src/a.py"]);
  w.closeTab(id, "src/a.py");
  assert.deepEqual([w.active.tabs, w.active.notePath], [[], null]);
});

test("tabs survive a reload and bad stored data is cleaned", () => {
  const store = mem();
  const w = new Workspace(store);
  w.tabsEnabled = true;
  w.open("a.py");
  w.open("b.py");
  w.persist();
  const again = new Workspace(store);
  assert.deepEqual(again.active.tabs, ["a.py", "b.py"]);
  const raw = JSON.parse(store.getItem("notes-app:workspace:v1")!);
  raw.panes[0].tabs = ["x.py", 3, "x.py", null];
  raw.panes[0].notePath = "y.py";
  store.setItem("notes-app:workspace:v1", JSON.stringify(raw));
  assert.deepEqual(new Workspace(store).active.tabs, ["x.py", "y.py"]);
});

test("tabs: at most MAX_TABS per pane, oldest dropped", () => {
  const w = new Workspace(mem());
  w.tabsEnabled = true;
  for (let i = 0; i < 25; i++) w.open(`f${i}.py`);
  assert.equal(w.active.tabs.length, 20);
  assert.equal(w.active.tabs.includes("f24.py"), true);
  assert.equal(w.active.tabs.includes("f0.py"), false);
});

test("split: divider positions are kept, clamped, and survive a reload", () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) } as unknown as Storage;
  const w = new Workspace(storage);
  assert.deepEqual(w.state.split, { col: 0.5, row: 0.5 });
  w.setSplit({ col: 0.3 });
  w.setSplit({ row: 2 }); // past the end: a pane can't be squeezed away
  assert.equal(w.state.split.col, 0.3);
  assert.ok(w.state.split.row < 0.9 && w.state.split.row > 0.5);
  w.persist();
  assert.deepEqual(new Workspace(storage).state.split, w.state.split);
  store.set("notes-app:workspace:v1", JSON.stringify({ ...JSON.parse(store.get("notes-app:workspace:v1")!), split: { col: "x" } }));
  assert.deepEqual(new Workspace(storage).state.split, { col: 0.5, row: 0.5 });
});

test("reopenTab: the last closed first, where it was; ones open or gone are passed over", () => {
  const ws = new Workspace(null);
  ws.tabsEnabled = true;
  for (const p of ["Work/a.c", "Work/b.c", "Work/c.c", "Work/d.c"]) ws.open(p);
  const pane = ws.active.id;
  ws.saveView(pane, { anchor: 7, head: 7 }, 0);
  ws.closeTab(pane, "Work/d.c");
  ws.closeTabs(pane, ["Work/a.c", "Work/b.c"]);
  assert.deepEqual(ws.active.tabs, ["Work/c.c"]);
  ws.renamed("Work/b.c", "Work/b2.c"); // closed: followed all the same
  assert.equal(ws.reopenTab((p) => p !== "Work/b2.c"), true);
  assert.equal(ws.active.notePath, "Work/a.c", "b is gone: the one before it");
  assert.equal(ws.reopenTab(() => true), true);
  assert.deepEqual([ws.active.notePath, ws.active.cursor.head], ["Work/d.c", 7], "back where the cursor was");
  assert.equal(ws.reopenTab(() => true), false, "none left");
});
