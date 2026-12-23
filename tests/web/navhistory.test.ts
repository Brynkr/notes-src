import assert from "node:assert/strict";
import { test } from "node:test";
import { Workspace } from "../../web/state/workspace.ts";
import { NavHistory } from "../../web/state/navhistory.ts";

test("back and forward: notes opened in turn, cursor positions kept, new place drops the forward ones", () => {
  const ws = new Workspace(null);
  const nav = new NavHistory(ws);
  ws.open("Home/a.md");
  const pane = ws.active.id;
  ws.saveView(pane, { anchor: 5, head: 5 }, 0);
  ws.open("Home/b.md");
  ws.open("Home/c.md");
  assert.equal(nav.list.length, 3);
  assert.equal(nav.forward(), false, "nothing ahead");

  assert.equal(nav.back(), true);
  assert.equal(ws.active.notePath, "Home/b.md");
  assert.equal(nav.list.length, 3, "going back records nothing");
  assert.equal(nav.back(), true);
  assert.equal(ws.active.notePath, "Home/a.md");
  assert.equal(ws.active.cursor.head, 5, "back where the cursor was");
  assert.equal(nav.back(), false, "nothing before the first");

  assert.equal(nav.forward(), true);
  assert.equal(ws.active.notePath, "Home/b.md");
  ws.open("Home/d.md");
  assert.deepEqual(nav.list.map((p) => p.path), ["Home/a.md", "Home/b.md", "Home/d.md"], "c is forgotten");
  assert.equal(nav.canGoForward, false);
});

test("back across panes, skipping deleted notes; a closed pane's place opens in the active pane", () => {
  const ws = new Workspace(null);
  const gone = new Set<string>();
  const nav = new NavHistory(ws, (p) => !gone.has(p));
  ws.open("Home/a.md");
  const left = ws.active.id;
  ws.open("Home/x.md");
  ws.openToSide("Home/b.md");
  const right = ws.active.id;
  gone.add("Home/x.md");

  assert.equal(nav.back(), true);
  assert.equal(ws.state.activePaneId, left, "back to the other pane");
  assert.equal(ws.active.notePath, "Home/a.md", "the deleted note was skipped");
  assert.deepEqual(nav.list.map((p) => p.path), ["Home/a.md", "Home/b.md"]);

  assert.equal(nav.forward(), true);
  assert.equal(ws.state.activePaneId, right);
  nav.back();
  ws.close(right);
  assert.equal(nav.forward(), true);
  assert.equal(ws.active.id, left, "the right pane is gone: opens in the active one");
  assert.equal(ws.active.notePath, "Home/b.md");
});

test("recent: notes shown lately, the latest first, once each, without the one showing", () => {
  const ws = new Workspace(null);
  const gone = new Set<string>();
  const nav = new NavHistory(ws, (p) => !gone.has(p));
  for (const p of ["a", "b", "c", "b"]) ws.open(`Home/${p}.md`);
  assert.deepEqual(nav.recent(), ["Home/c.md", "Home/a.md"]);
  nav.back();
  assert.deepEqual(nav.recent(), ["Home/b.md", "Home/a.md"], "going back counts as being shown");
  ws.renamed("Home/a.md", "Home/z.md");
  nav.renamed("Home/a.md", "Home/z.md");
  gone.add("Home/b.md");
  assert.deepEqual(nav.recent(), ["Home/z.md"]);
});
