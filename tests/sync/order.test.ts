// Pinned notes and sidebar order (shared/order.ts) sync like notes, and two
// machines changing them at once are merged, never left as a conflict copy.

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { formatOrder, parseOrder } from "../../shared/order.ts";
import { hasConflictMarkers, makeWorld, type World } from "../helpers.ts";

let world: World;
beforeEach(async () => {
  world = await makeWorld();
});
afterEach(async () => {
  await world.cleanup();
});

const FILE = "Home/.notes-order";

test("order: concurrent changes on two machines are merged without a conflict copy", async () => {
  const A = world.machine("A");
  A.write("Home/a.md", "# A\n");
  A.write("Home/b.md", "# B\n");
  A.write("Home/c.md", "# C\n");
  A.write(FILE, formatOrder({ pinned: [], order: ["a.md", "b.md", "c.md"] }));
  assert.equal((await A.sync()).state, "synced");
  const resolved: string[] = [];
  const B = world.machine("B", { duringResolve: (p) => void resolved.push(p) });
  assert.equal((await B.sync()).state, "synced");

  // Same lines changed on both sides: A pins c and moves b to the top; B pins a.
  A.write(FILE, formatOrder({ pinned: ["c.md"], order: ["b.md", "a.md"] }));
  B.write(FILE, formatOrder({ pinned: ["a.md"], order: ["b.md", "c.md"] }));
  assert.equal((await A.sync()).state, "synced");
  const s = await B.sync();
  assert.equal(s.state, "synced", s.message ?? "");
  assert.equal((await A.sync()).state, "synced");

  for (const m of [A, B]) {
    const text = m.read(FILE);
    assert.ok(!hasConflictMarkers(text), `${m.name}: no markers`);
    assert.ok(!m.files().some((f) => f.includes("conflict")), `${m.name}: no conflict copy`);
    const o = parseOrder(text);
    assert.deepEqual([...o.pinned].sort(), ["a.md", "c.md"], `${m.name}: both pins kept`);
    assert.deepEqual(o.order, ["b.md"]);
  }
  assert.equal(A.read(FILE), B.read(FILE), "converged");
  assert.deepEqual(resolved, [FILE], "git really conflicted on it, and the app merged it");
});

test("order: one machine's change syncs to the other", async () => {
  const A = world.machine("A");
  A.write("Home/a.md", "# A\n");
  A.write(FILE, formatOrder({ pinned: ["a.md"], order: [] }));
  await A.sync();
  const B = world.machine("B");
  await B.sync();
  assert.deepEqual(parseOrder(B.read(FILE)).pinned, ["a.md"]);
});
