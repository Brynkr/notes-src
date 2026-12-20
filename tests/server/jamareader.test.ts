import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { JamaClient, JamaError, type JamaCreds } from "../../server/jama.ts";
import { JamaReader, prettyFieldName, sniffImage } from "../../server/jamareader.ts";
import { richText, type JamaRich, type JamaRichEl } from "../../shared/jamarich.ts";
// @ts-expect-error: plain JS helper shared with the UI tests
import { CLIENT_ID, CLIENT_SECRET, PNG, startFakeJama } from "../fakejama.mjs";

type Fake = {
  url: string;
  stats: { token: number; items: number; rest: number; paths: string[]; maxActive: number };
  delay: number;
  plainRelationships: boolean;
  shortPages: boolean;
  busy(n: number, retryAfterSeconds?: number | null): void;
  refuse(...prefixes: string[]): void;
  noIncludes(...kinds: string[]): void;
  edit(id: number, fields: Record<string, unknown>, modifiedDate?: string): void;
  remove(id: number): unknown;
  restore(item: unknown): void;
  expireTokens(): void;
  close(): Promise<void>;
};

const els = (nodes: JamaRich[]): JamaRichEl[] => nodes.flatMap((n) => (typeof n === "string" ? [] : [n, ...els(n.c ?? [])]));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("Jama reader", () => {
  let fake: Fake;
  let creds: JamaCreds;
  let dir: string;
  let now = 1_800_000_000_000;
  /** A reader with nothing kept: its own client (no limit on its rate unless asked), its own folder. */
  const make = (opts: { disk?: boolean; retryMs?: number[]; rate?: number; burst?: number; freshMs?: number } = {}) => {
    const client = new JamaClient({ creds: async () => creds, retryMs: opts.retryMs, rate: opts.rate ?? 100_000, burst: opts.burst ?? 100_000 });
    return new JamaReader({ client, cacheDir: () => (opts.disk === false ? null : dir), now: () => now, freshMs: opts.freshMs });
  };
  const calls = () => fake.stats.rest;
  /** REST paths asked for while `run` runs. */
  const during = async <T>(run: () => Promise<T>): Promise<{ result: T; paths: string[] }> => {
    const from = fake.stats.paths.length;
    const result = await run();
    return { result, paths: fake.stats.paths.slice(from) };
  };

  before(async () => {
    fake = (await startFakeJama()) as Fake;
    creds = { url: fake.url, clientId: CLIENT_ID, secret: CLIENT_SECRET };
  });
  after(() => fake.close());
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "notes-jama-"));
    creds = { url: fake.url, clientId: CLIENT_ID, secret: CLIENT_SECRET };
    fake.delay = 0;
    fake.shortPages = false;
    fake.noIncludes();
    fake.refuse();
    fake.busy(0);
  });

  test("a whole item by its document key: fields under Jama's own labels, values resolved to names", async () => {
    const v = await make().view("PROJ-REQ-123");
    assert.deepEqual(
      { jamaId: v.jamaId, documentKey: v.documentKey, globalId: v.globalId, name: v.name, type: v.type, container: v.container, project: v.project, status: v.status, parentId: v.parentId, locked: v.locked },
      { jamaId: 101, documentKey: "PROJ-REQ-123", globalId: "GID-4567", name: "Brake light turns on within 100 ms", type: "Requirement", container: false, project: "Brakes", status: "Approved", parentId: 91, locked: false },
    );
    assert.equal(richText(v.description), "The brake light shall turn on within 100 ms of the pedal.\nSecond & last paragraph.");
    assert.deepEqual(
      v.fields.map((f) => [f.label, f.kind, f.kind === "rich" ? "" : f.value]),
      [
        ["Priority", "text", "High"],
        ["Verification method", "text", "Test, Inspection"],
        ["Owner", "text", "Ana Ng"],
        ["Rationale", "rich", ""],
        ["Due", "date", "2026-12-24"],
        ["Safety related", "text", "Yes"],
        ["Specification", "link", "https://example.com/spec.pdf"],
        ["Release", "text", "R1"],
        ["Margin (%)", "text", "12.5"],
      ],
      "in the item type's order; Status is in the header; the empty field is left out",
    );
    assert.deepEqual([v.created, v.createdBy, v.modified, v.modifiedBy], ["2026-10-01T08:00:00.000+0000", "Ana Ng", "2026-11-30T09:15:00.000+0000", "Bo Li"]);
    assert.equal(v.url, `${fake.url}/perspective.req#/items/101?projectId=7`);
    assert.deepEqual(v.problems, []);
    assert.equal(v.fetched, now);
    assert.match(v.hash, /^[0-9a-f]{12}$/);
  });

  test("rich text arrives as a safe tree: links and pictures made absolute, scripts and handlers gone", async () => {
    const v = await make().view("PROJ-REQ-123");
    const rich = v.fields.find((f) => f.label === "Rationale")!.rich!;
    const all = els(rich);
    assert.deepEqual(all.filter((e) => e.t === "a").map((e) => e.href), ["https://example.com/std"], "the javascript: link is plain text");
    assert.deepEqual(all.find((e) => e.t === "img"), { t: "img", src: `${fake.url}/attachment/65/diagram.png`, alt: "Timing diagram" });
    assert.deepEqual(all.filter((e) => e.t === "th").length, 2);
    assert.equal(JSON.stringify(rich).includes("__pwned"), false);
    assert.equal(JSON.stringify(rich).includes("onclick"), false);
    // Markup as an editor leaves it (styled spans, font tags) reads as its words; a link to another item keeps its address.
    assert.deepEqual((await make().view("PROJ-REQ-125")).description, [{ t: "p", c: ["A failed lamp is reported to the driver."] }]);
    assert.deepEqual(els((await make().view("PROJ-SYS-12")).description).find((e) => e.t === "a")?.href, `${fake.url}/perspective.req#/items/101?projectId=7`);
  });

  test("the same item by its key or Jama's own number is answered from memory once read", async () => {
    const r = make();
    const byKey = await r.view("PROJ-REQ-123");
    const before = calls();
    assert.equal((await r.view("101")).hash, byKey.hash);
    assert.equal((await r.view(" PROJ-REQ-123 ")).stale, false);
    assert.equal(calls(), before, "no more requests to Jama");
  });

  test("a Global ID is looked up each time, and opens Jama's first match however the items were come by", async () => {
    const r = make();
    const first = await during(() => r.view("GID-4567"));
    assert.equal(first.result.jamaId, 101);
    // Items synchronised between projects share a Global ID.
    assert.equal((await r.view("GID-7000")).documentKey, "PROJ-SYN-1");
    assert.equal((await r.view("PROJ-SYN-2")).globalId, "GID-7000");
    assert.equal((await r.view("111")).jamaId, 111);
    const again = await during(() => r.view("GID-7000"));
    assert.equal(again.result.documentKey, "PROJ-SYN-1", "still the first, not the one seen last");
    assert.ok(again.paths.length <= 1, "at most the lookup (kept a minute)");
    assert.equal((await r.view("GID-7000", true)).documentKey, "PROJ-SYN-1");
  });

  test("a first read by key costs one lookup; by number one item request; field names come once per item type", async () => {
    const r = make();
    const first = await during(() => r.view("PROJ-REQ-123"));
    assert.equal(first.paths.filter((p) => p.startsWith("abstractitems?documentKey=")).length, 1);
    assert.equal(first.paths.filter((p) => /^abstractitems\/\d+/.test(p)).length, 0, "the lookup's answer is the item");
    const second = await during(() => r.view("103"));
    assert.deepEqual(second.paths.map((p) => p.split("?")[0]), ["abstractitems/103"], "type, pick lists and people are already known");
  });

  test("the way down to an item, its children, and what it traces up and down to", async () => {
    const r = make();
    const path = await r.list(101, "path");
    assert.deepEqual(path.items.map((i) => [i.name, i.type, i.container === true]), [["System requirements", "Set", true], ["Lighting", "Folder", true]]);
    const kids = await r.list(101, "children");
    assert.deepEqual(kids.items.map((i) => i.documentKey), ["PROJ-REQ-125"]);
    assert.equal(kids.total, 1);
    const up = await r.list(101, "upstream");
    assert.deepEqual(up.items, [{ jamaId: 200, documentKey: "PROJ-SYS-12", globalId: "GID-200", name: "Stop lamps show braking", type: "Requirement", relation: "Derived from" }]);
    const down = await r.list(101, "downstream");
    assert.deepEqual(down.items, [{ jamaId: 300, documentKey: "PROJ-TC-7", globalId: "GID-300", name: "Measure the brake light delay", type: "Test Case", relation: "Verified by", suspect: true }]);
    assert.deepEqual((await r.list(300, "downstream")).items, []);
    assert.deepEqual((await r.list(90, "path")).items, [], "the top of the project");
  });

  test("relationships bring their items in one request; a child's way down costs nothing after its parent was listed", async () => {
    const r = make();
    const up = await during(() => r.list(101, "upstream"));
    assert.equal(up.paths.filter((p) => p.startsWith("items/101/")).length, 1, up.paths.join("\n"));
    await r.list(91, "children");
    await r.list(91, "path");
    const path = await during(() => r.list(102, "path"));
    assert.deepEqual(path.paths, []);
    assert.deepEqual(path.result.items.map((i) => i.name), ["System requirements", "Lighting"]);
  });

  test("from the top: the projects by name, each with the folder of projects it is in; a project's top level", async () => {
    const r = make();
    const projects = await during(() => r.list(0, "projects"));
    assert.deepEqual(projects.result.items, [
      { jamaId: 9, documentKey: "OLD", globalId: "", name: "Archive", type: "Project", isProject: true },
      { jamaId: 7, documentKey: "PROJ", globalId: "", name: "Brakes", type: "Project", isProject: true, project: "Vehicle" },
      { jamaId: 8, documentKey: "STR", globalId: "", name: "Steering", type: "Project", isProject: true, project: "Vehicle" },
    ], "the folder of projects isn't a row itself");
    assert.deepEqual(projects.paths.map((p) => p.split("?")[0]), ["projects"]);
    const before = calls();
    assert.equal((await r.list(NaN, "projects")).hash, projects.result.hash, "no number is needed, and it's kept");
    assert.equal(calls(), before);
    await r.list(0, "projects", 0, true);
    assert.equal(calls(), before + 1, "read again on request");

    const top = await during(() => r.list(7, "roots"));
    assert.deepEqual(top.result.items.map((i) => [i.documentKey, i.type, i.container === true]), [["PROJ-SET-1", "Set", true], ["PROJ-SYN-1", "Requirement", false], ["PROJ-SYN-2", "Requirement", false], ["PROJ-SPEC-1", "Requirement", false]]);
    assert.equal(top.result.total, 4);
    assert.match(top.paths[0], /^items\?project=7&rootOnly=true&startAt=0&maxResults=50/);
    assert.deepEqual((await r.list(8, "roots")).items, [], "an empty project");
    // An item says which project it is in, and what's at the top of a project has nothing above it.
    assert.equal((await r.view("PROJ-REQ-123")).projectId, 7);
    assert.deepEqual((await during(() => r.list(110, "path"))).paths, [], "known from the listing");
    await assert.rejects(r.list(0, "roots"), (e: JamaError) => e.status === 400 && /project/.test(e.message));
    await assert.rejects(r.list(4242, "roots"), (e: JamaError) => e.status === 502);
    // A Jama that gives nothing alongside still lists a project's top.
    fake.noIncludes("roots");
    assert.equal((await make().list(7, "roots")).items[0].type, "Set");
  });

  test("lists come 50 at a time, with the total", async () => {
    const r = make();
    const first = await r.list(92, "children");
    assert.equal(first.items.length, 50);
    assert.equal(first.total, 60);
    assert.equal(first.items[0].name, "Bulk requirement 1");
    const rest = await r.list(92, "children", 50);
    assert.equal(rest.items.length, 10);
    assert.equal(rest.startAt, 50);
    assert.equal(rest.items[9].name, "Bulk requirement 60");
    await assert.rejects(r.list(92, "children", -1), (e: JamaError) => e.status === 400);
    await assert.rejects(r.list(0, "children"), (e: JamaError) => e.status === 400);
    await assert.rejects(r.list(NaN, "path"), (e: JamaError) => e.status === 400);
  });

  test("a test case's steps become a table", async () => {
    const v = await make().view("PROJ-TC-7");
    assert.equal(v.type, "Test Case");
    const steps = v.fields.find((f) => f.label === "Steps")!;
    assert.equal(steps.kind, "rich");
    assert.equal(steps.value, "2 steps");
    assert.equal(richText(steps.rich!), "#\tAction\tExpected result\tNotes\n1\tPress the pedal\tLight on within 100 ms\n2\tRelease the pedal\tLight off\tRepeat 10 times");
  });

  test("an option no longer in its pick list is still named; a locked item says so", async () => {
    const v = await make().view("PROJ-REQ-124");
    assert.deepEqual(v.fields.map((f) => [f.label, f.value]), [["Priority", "Urgent (old)"]]);
    assert.equal(v.locked, true);
    assert.deepEqual(v.problems, []);
  });

  test("a Jama that won't include items with relationships: asked plainly from then on, names from the other routes", async () => {
    fake.plainRelationships = true;
    const r = make();
    const up = await during(() => r.list(101, "upstream"));
    assert.deepEqual(up.result.items.map((i) => [i.documentKey, i.relation]), [["PROJ-SYS-12", "Derived from"]]);
    const down = await during(() => r.list(101, "downstream"));
    assert.deepEqual(down.result.items.map((i) => [i.documentKey, i.relation, i.suspect]), [["PROJ-TC-7", "Verified by", true]]);
    assert.equal(down.paths.some((p) => p.includes("include=data.fromItem")), false, "it doesn't try the include twice");
  });

  test("a Jama that won't give anything alongside (no include at all): items, children and search still work", async () => {
    fake.noIncludes("item", "children", "relationships", "related", "search", "lookup");
    const r = make();
    const v = await r.view("PROJ-REQ-123");
    assert.deepEqual([v.name, v.type, v.project, v.status, v.modifiedBy], ["Brake light turns on within 100 ms", "Requirement", "Brakes", "Approved", "Bo Li"], "names from their own routes");
    const byNumber = await during(() => r.view("103"));
    assert.equal(byNumber.result.name, "Lamp failure is reported");
    assert.deepEqual((await r.list(101, "children")).items.map((i) => [i.documentKey, i.type]), [["PROJ-REQ-125", "Requirement"]]);
    assert.deepEqual((await r.list(101, "upstream")).items.map((i) => [i.documentKey, i.relation]), [["PROJ-SYS-12", "Derived from"]]);
    assert.equal((await r.search("lamp")).items.length, 2);
    const later = await during(() => r.view("200"));
    assert.equal(later.paths.some((p) => p.includes("include=")), false, "and it stops asking for them");
  });

  test("a 400 that isn't about include changes nothing", async () => {
    const r = make();
    await assert.rejects(r.list(424242, "upstream").then((l) => assert.deepEqual(l.items, [])), () => true).catch(() => undefined);
    const up = await during(() => r.list(101, "upstream"));
    assert.ok(up.paths.some((p) => p.includes("include=data.fromItem")), "includes are still asked for");
  });

  test("relationships refused altogether: the linked items still show, without the link's kind", async () => {
    fake.refuse("items/101/upstreamrelationships");
    const up = await make().list(101, "upstream");
    assert.deepEqual(up.items, [{ jamaId: 200, documentKey: "PROJ-SYS-12", globalId: "GID-200", name: "Stop lamps show braking", type: "Requirement" }]);
  });

  test("relationships without their items, and the items' own route refused: each is read by itself; unreadable ones are numbered", async () => {
    fake.plainRelationships = true;
    fake.refuse("items/101/upstreamrelated", "items/101/downstreamrelated", "abstractitems/300");
    const r = make();
    assert.deepEqual((await r.list(101, "upstream")).items.map((i) => [i.documentKey, i.relation]), [["PROJ-SYS-12", "Derived from"]]);
    assert.deepEqual((await r.list(101, "downstream")).items, [{ jamaId: 300, documentKey: "", globalId: "", name: "Item 300", type: "", relation: "Verified by", suspect: true }]);
  });

  test("a folder above that this client may not read: the way down starts below it", async () => {
    fake.refuse("abstractitems/90");
    const path = await make().list(101, "path");
    assert.deepEqual(path.items.map((i) => i.name), ["Lighting"]);
  });

  test("field names refused: the item still shows, says what's missing, and Jama isn't asked again for a while", async () => {
    fake.refuse("itemtypes/24");
    const r = make();
    const v = await r.view("PROJ-REQ-123");
    assert.equal(v.name, "Brake light turns on within 100 ms");
    assert.equal(v.type, "Requirement", "the lookup gave the type's name");
    assert.equal(v.status, "");
    assert.match(v.problems.join(" "), /field names/);
    assert.deepEqual(v.fields.map((f) => [f.label, f.kind]), [["Rationale", "rich"], ["Due", "text"], ["Spec", "text"]], "only what reads as words");
    const again = await during(() => r.view("101", true));
    assert.equal(again.paths.filter((p) => p.startsWith("itemtypes/")).length, 0);
    now += 6 * 60_000;
    const later = await during(() => r.view("101", true));
    assert.equal(later.paths.filter((p) => p.startsWith("itemtypes/")).length, 1, "tried again once the wait is over");
  });

  test("one field that can't be read is left out and said; the rest of the item is whole", async () => {
    fake.refuse("releases/3");
    const v = await make().view("PROJ-REQ-123");
    assert.equal(v.fields.some((f) => f.label === "Release"), false);
    assert.equal(v.fields.find((f) => f.label === "Priority")?.value, "High");
    assert.match(v.problems.join(" "), /Some fields couldn't be read/);
  });

  test("a kept item is given at once and marked stale when old; asking fresh picks up a change", async () => {
    const r = make();
    const v = await r.view("103");
    assert.equal(v.stale, undefined);
    now += 30_000;
    assert.equal((await r.view("103")).stale, false);
    now += 31_000;
    const before = calls();
    const old = await r.view("103");
    assert.equal(old.stale, true);
    assert.equal(calls(), before, "stale is still answered without asking Jama");
    const same = await during(() => r.view("103", true));
    assert.equal(same.result.hash, v.hash, "nothing changed in Jama: the same hash");
    assert.equal(same.result.fetched, now);
    assert.deepEqual(same.paths.map((p) => p.split("?")[0]), ["abstractitems/103"], "one request to check");
    fake.edit(103, { name: "Lamp failure is reported within 1 s" });
    const changed = await r.view("103", true);
    assert.notEqual(changed.hash, v.hash);
    assert.equal(changed.name, "Lamp failure is reported within 1 s");
    fake.edit(103, { name: "Lamp failure is reported" }, "2026-11-02T09:15:00.000+0000");
    // The window can be made shorter (the UI tests do).
    const quick = make({ freshMs: 10 });
    await quick.view("103");
    now += 11;
    assert.equal((await quick.view("103")).stale, true);
  });

  test("lists are kept the same way (five minutes), and a refresh asks again", async () => {
    const r = make();
    await r.list(101, "children");
    now += 4 * 60_000;
    const before = calls();
    assert.equal((await r.list(101, "children")).stale, false);
    now += 2 * 60_000;
    assert.equal((await r.list(101, "children")).stale, true);
    assert.equal(calls(), before);
    await r.list(101, "children", 0, true);
    assert.equal(calls(), before + 1);
  });

  test("an item deleted in Jama is not served from what was kept: gone from memory and from disk", async () => {
    const r = make();
    assert.equal((await r.view("PROJ-REQ-125")).jamaId, 103);
    await r.list(103, "upstream");
    await r.flush();
    const site = path.join(dir, fs.readdirSync(dir)[0]);
    assert.ok(fs.existsSync(path.join(site, "i103.json")));
    const gone = fake.remove(103);
    try {
      now += 61_000;
      assert.equal((await r.view("103")).stale, true, "what was kept is shown once more, marked old…");
      await assert.rejects(r.view("103", true), (e: JamaError) => e.status === 404 && /deleted/.test(e.message));
      await assert.rejects(r.view("103"), (e: JamaError) => e.status === 404, "…and never again once Jama has said it's gone");
      await assert.rejects(r.view("PROJ-REQ-125"), (e: JamaError) => e.status === 404 && /no item PROJ-REQ-125/.test(e.message));
      await r.flush();
      assert.equal(fs.existsSync(path.join(site, "i103.json")), false);
      await assert.rejects(make().view("103"), (e: JamaError) => e.status === 404, "nor by another start");
    } finally {
      fake.restore(gone);
    }
  });

  test("kept on disk: another start reads items, lists and names without asking Jama", async () => {
    const r = make();
    const v = await r.view("PROJ-REQ-123");
    await r.list(101, "upstream");
    await r.flush();
    const sites = fs.readdirSync(dir);
    assert.equal(sites.length, 1, "a folder per Jama site");
    const files = fs.readdirSync(path.join(dir, sites[0])).sort();
    assert.ok(files.includes("i101.json") && files.includes("meta.json"), files.join());
    if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, sites[0], "i101.json")).mode & 0o077, 0, "only this user can read it");

    const again = make();
    const got = await during(async () => [await again.view("PROJ-REQ-123"), await again.view("101"), await again.list(101, "upstream")] as const);
    assert.deepEqual(got.paths, [], "nothing asked of Jama");
    assert.equal(got.result[0].hash, v.hash);
    assert.equal(got.result[1].jamaId, 101);
    assert.equal(got.result[2].items[0].documentKey, "PROJ-SYS-12");
    // A new item needs only itself: the item type and its pick lists were kept too.
    const other = await during(() => again.view("103"));
    assert.deepEqual(other.paths.map((p) => p.split("?")[0]), ["abstractitems/103"]);
  });

  test("a damaged file on disk is ignored; with the disk switched off nothing is written", async () => {
    const r = make();
    await r.view("103");
    await r.flush();
    const site = path.join(dir, fs.readdirSync(dir)[0]);
    fs.writeFileSync(path.join(site, "i103.json"), "{ not json");
    fs.writeFileSync(path.join(site, "meta.json"), '{"v":999,"data":{}}');
    assert.equal((await make().view("103")).name, "Lamp failure is reported");

    dir = fs.mkdtempSync(path.join(os.tmpdir(), "notes-jama-"));
    const mem = make({ disk: false });
    assert.equal(mem.onDisk, false);
    await mem.view("103");
    await mem.flush();
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  test("keeping switched off: the folder goes and stays gone, whatever was just read or is still being read", async () => {
    // Read a moment ago, not yet written (it's written 400 ms later).
    const r = make();
    await r.view("PROJ-REQ-123");
    await r.clearDisk(dir);
    assert.equal(fs.existsSync(dir), false);
    await sleep(600);
    assert.equal(fs.existsSync(dir), false, "the write that was waiting didn't bring it back");

    // Being read when the switch is thrown.
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "notes-jama-"));
    const busy = make();
    await busy.view("103");
    await busy.flush();
    fake.delay = 60;
    const reading = busy.view("200").catch(() => null);
    await sleep(15);
    await busy.clearDisk(dir);
    await reading;
    fake.delay = 0;
    await sleep(600);
    assert.equal(fs.existsSync(dir), false, "nor did the answer that arrived afterwards");
  });

  test("a former Jama address's folder goes when another takes its place", async () => {
    const r = make();
    await r.view("103");
    await r.flush();
    const old = fs.readdirSync(dir);
    const other = (await startFakeJama()) as Fake;
    try {
      creds = { ...creds, url: other.url };
      r.reset();
      await r.view("103");
      await r.flush();
      await sleep(50);
      const left = fs.readdirSync(dir);
      assert.equal(left.length, 1);
      assert.notEqual(left[0], old[0]);
    } finally {
      await other.close();
    }
  });

  test("the address changed while an item was being read: nothing of the new site is filed under the old", async () => {
    const other = (await startFakeJama()) as Fake;
    try {
      const r = make();
      fake.delay = 40;
      const reading = r.view("PROJ-REQ-123").then(
        (v) => v,
        (e: JamaError) => e,
      );
      await sleep(10);
      creds = { ...creds, url: other.url }; // Settings saved with another address
      const got = await reading;
      fake.delay = 0;
      // Either it fails (the address changed), or it is whole from the first site with what couldn't be read left out.
      if (got instanceof JamaError) assert.equal(got.status, 409);
      else assert.match(got.problems.join(" "), /field names/);
      assert.equal(other.stats.rest, 0, "the new site was asked nothing by the old read");
      // And the old site's folder holds nothing learned from the new one.
      await r.flush();
      creds = { ...creds, url: fake.url };
      r.reset();
      assert.equal((await r.view("PROJ-REQ-123", true)).type, "Requirement");
    } finally {
      await other.close();
    }
  });

  test("an item number that isn't a number never names a file", async () => {
    // A hostile or broken Jama answering a lookup with an id made to climb out of the folder.
    const victim = path.join(dir, "victim.json");
    const evil = `/../../../${path.relative("/", dir)}/victim`;
    const client = new JamaClient({
      creds: async () => creds,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (!url.includes("documentKey=PROJ-BAD-1")) return fetch(input, init);
        return new Response(JSON.stringify({ data: [{ id: evil, documentKey: "PROJ-BAD-1", globalId: "GID-1", project: 7, itemType: 24, fields: { name: "x" } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }) as typeof fetch,
    });
    const r = new JamaReader({ client, cacheDir: () => path.join(dir, "cache") });
    await assert.rejects(r.view("PROJ-BAD-1"), (e: JamaError) => e.status === 404);
    await r.flush();
    await sleep(500);
    assert.equal(fs.existsSync(victim), false);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n !== "cache"), []);
  });

  test("unknown and malformed IDs, and Jama not set up", async () => {
    const r = make();
    await assert.rejects(r.view("PROJ-REQ-999"), (e: JamaError) => e.status === 404 && /no item PROJ-REQ-999/.test(e.message));
    await assert.rejects(r.view("424242"), (e: JamaError) => e.status === 404 && /424242/.test(e.message));
    await assert.rejects(r.view("drop table"), (e: JamaError) => e.status === 400);
    await assert.rejects(r.view(""), (e: JamaError) => e.status === 400);
    const none = new JamaReader({ client: new JamaClient({ creds: async () => ({ ...creds, secret: null }) }), cacheDir: () => dir });
    await assert.rejects(none.view("PROJ-REQ-123"), (e: JamaError) => e.status === 409);
    await assert.rejects(none.list(101, "path"), (e: JamaError) => e.status === 409);
    await assert.rejects(none.file(`${fake.url}/attachment/65/diagram.png`), (e: JamaError) => e.status === 409);
  });

  test("search by words: rows with their project; short queries refused; kept a minute unless asked afresh", async () => {
    const r = make();
    const found = await r.search("  lamp ");
    assert.deepEqual(found.items.map((i) => [i.documentKey, i.project]).sort(), [["PROJ-REQ-125", "Brakes"], ["PROJ-SYS-12", "Brakes"]]);
    const before = calls();
    await r.search("lamp");
    assert.equal(calls(), before);
    await r.search("lamp", true);
    assert.equal(calls(), before + 1, "asked again on request");
    now += 61_000;
    await r.search("lamp");
    assert.equal(calls(), before + 2);
    await assert.rejects(r.search("a"), (e: JamaError) => e.status === 400);
    assert.deepEqual((await r.search("no such words anywhere")).items, []);
    const many = await r.search("bulk");
    assert.deepEqual([many.items.length, many.total], [25, 61], "the first 25, and how many there are");
  });

  test("pictures: only from the Jama site, only real pictures, by what the bytes are", async () => {
    const r = make();
    const pic = await during(() => r.file(`${fake.url}/attachment/65/diagram.png`));
    assert.equal(pic.result.mime, "image/png");
    assert.deepEqual(pic.result.data, PNG);
    assert.equal(pic.paths[0], `files?url=${encodeURIComponent(`${fake.url}/attachment/65/diagram.png`)}`);
    const before = calls();
    for (const bad of ["https://evil.example.com/a.png", "file:///etc/passwd", "not an address", "", `${fake.url.replace("127.0.0.1", "localhost")}/attachment/65/diagram.png`]) {
      await assert.rejects(r.file(bad), (e: JamaError) => e.status === 400, bad);
    }
    assert.equal(calls(), before, "refused before Jama is asked anything");
    await assert.rejects(r.file(`${fake.url}/attachment/66/notes.txt`), (e: JamaError) => e.status === 415);
    await assert.rejects(r.file(`${fake.url}/attachment/67/gone.png`), (e: JamaError) => e.status === 404);
  });

  test("busy (429): waits and tries again; gives up politely if Jama stays busy", async () => {
    const r = make({ retryMs: [5, 5] });
    fake.busy(2);
    assert.equal((await r.view("200")).name, "Stop lamps show braking");
    fake.busy(20);
    await assert.rejects(r.view("300", true), (e: JamaError) => e.status === 503 && /busy/.test(e.message));
    fake.busy(0);
  });

  test("busy for a long time (Retry-After): the wait is kept to, and nothing is sent meanwhile", async () => {
    const r = make({ retryMs: [5, 5] });
    await r.view("103");
    fake.busy(1, 60);
    const asked = calls();
    await assert.rejects(r.view("200"), (e: JamaError) => e.status === 503);
    assert.equal(calls(), asked + 1, "not tried again inside the minute Jama asked for");
    const t0 = Date.now();
    await assert.rejects(r.view("300"), (e: JamaError) => e.status === 503);
    assert.equal(calls(), asked + 1, "and the next request isn't sent at all");
    assert.ok(Date.now() - t0 < 1000, "it's told at once, not kept waiting");
    assert.equal((await r.view("103")).name, "Lamp failure is reported", "what's kept is still given");
  });

  test("when Jama is busy the retries don't pile on: each request is tried again once, after the pause", async () => {
    const nine = async (r: JamaReader, refusals: number): Promise<number> => {
      await r.view("103"); // signed in, item type known
      fake.busy(refusals);
      const asked = calls();
      await Promise.all([90, 91, 92, 101, 102, 200, 300, 110, 111].map((id) => r.view(String(id))));
      return calls() - asked;
    };
    const quiet = await nine(make({ retryMs: [30, 30] }), 0);
    const refused = await nine(make({ retryMs: [30, 30] }), 3);
    assert.equal(refused, quiet + 3, "the three refused requests were each sent once more, and nothing else was");
  });

  test("no faster than the rate once the first few have gone, and never more than four at once", async () => {
    fake.delay = 5;
    const r = make({ rate: 20, burst: 5 });
    fake.stats.maxActive = 0;
    const t0 = Date.now();
    const from = calls();
    await Promise.all(Array.from({ length: 23 }, (_, i) => r.view(String(1000 + i))));
    const took = Date.now() - t0;
    const sent = calls() - from;
    assert.ok(sent >= 23 && sent <= 27, `${sent} requests`);
    // 5 at once, then 20 a second: the rest can't have gone in under about a second.
    assert.ok(took >= ((sent - 5) / 20) * 1000 - 150, `${sent} requests in ${took} ms`);
    assert.ok(fake.stats.maxActive <= 4, `most at once: ${fake.stats.maxActive}`);
  });

  test("never more than four requests with Jama at once", async () => {
    fake.delay = 25;
    const r = make();
    fake.stats.maxActive = 0;
    await Promise.all([r.view("101"), r.view("102"), r.view("103"), r.view("200"), r.view("300"), r.list(92, "children"), r.list(101, "upstream"), r.list(101, "downstream"), r.list(91, "children"), r.search("lamp")]);
    assert.ok(fake.stats.maxActive >= 2 && fake.stats.maxActive <= 4, `most at once: ${fake.stats.maxActive}`);
  });

  test("one sign-in, however many requests are waiting for it; and one when the token is refused", async () => {
    fake.delay = 10;
    const r = make();
    const tokens = fake.stats.token;
    await Promise.all(["101", "102", "103", "200", "300", "90", "91", "92"].map((id) => r.view(id)));
    assert.equal(fake.stats.token, tokens + 1, "eight requests, one sign-in");
    fake.expireTokens();
    await Promise.all(["101", "102", "103", "200"].map((id) => r.view(id, true)));
    assert.equal(fake.stats.token, tokens + 2, "four refusals, one new sign-in");
  });

  test("the same thing asked for twice at once is one request", async () => {
    fake.delay = 20;
    const r = make();
    const got = await during(() => Promise.all([r.view("102"), r.view("102"), r.list(102, "path"), r.list(102, "path")]));
    assert.equal(got.paths.filter((p) => p.startsWith("abstractitems/102")).length, 1, got.paths.join("\n"));
  });

  test("reset(): a changed address starts again; helpers", async () => {
    const r = make({ disk: false });
    await r.view("103");
    r.reset();
    const again = await during(() => r.view("103"));
    assert.ok(again.paths.length >= 1);
    assert.equal(prettyFieldName("verification_method$24"), "Verification method");
    assert.equal(prettyFieldName("dueDate"), "Due date");
    assert.equal(sniffImage(PNG), "image/png");
    assert.equal(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
    assert.equal(sniffImage(Buffer.from("GIF89a")), "image/gif");
    assert.equal(sniffImage(Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>')), "image/svg+xml");
    assert.equal(sniffImage(Buffer.from("<html><script>alert(1)</script></html>")), null);
    assert.equal(sniffImage(Buffer.alloc(0)), null);
  });
});
