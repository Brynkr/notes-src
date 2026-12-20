import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { Queue } from "../../server/git.ts";
import { NoteStore } from "../../server/notes.ts";
import { ConfluenceClient, ConfluenceSync, normalizeSiteUrl, pageRef } from "../../server/confluence.ts";
import { confluenceLinkOf } from "../../shared/confluence.ts";
import type { ConfluenceStatusDto } from "../../shared/types.ts";
import { tempDir } from "../helpers.ts";
// @ts-expect-error: plain JS helper shared with the UI tests
import { EMAIL, TOKEN, startFakeConfluence } from "../fakeconfluence.mjs";

type Fake = { url: string; pages: Map<string, { id: string; title: string; version: number; storage: string }>; stats: { gets: number; puts: number; badAuth: number }; close(): Promise<void> };
let fake: Fake;
before(async () => {
  fake = (await startFakeConfluence()) as Fake;
});
after(() => fake.close());

async function world(token: string | null = TOKEN) {
  const dir = await tempDir("notes-confluence-");
  const store = new NoteStore({ root: dir, worktreeLock: new Queue(), machineName: "t" });
  const events: ConfluenceStatusDto[] = [];
  const written: string[] = [];
  const client = new ConfluenceClient({ creds: async () => ({ url: fake.url, email: EMAIL, token }) });
  const sync = new ConfluenceSync({ client, store: () => store, stateFile: path.join(dir, ".state", "confluence.json"), written: (p) => void written.push(p), changed: (s) => void events.push(s) });
  return { dir, store, sync, client, events, written };
}

test("confluence: site addresses and page addresses", () => {
  assert.equal(normalizeSiteUrl("acme.atlassian.net"), "https://acme.atlassian.net/wiki");
  assert.equal(normalizeSiteUrl("https://acme.atlassian.net/wiki/spaces/ENG/pages/123/Plan"), "https://acme.atlassian.net/wiki");
  assert.equal(normalizeSiteUrl("https://wiki.acme.com/confluence/display/ENG/Plan"), "https://wiki.acme.com/confluence");
  assert.throws(() => normalizeSiteUrl("ftp://x"));
  assert.deepEqual(pageRef("https://acme.atlassian.net/wiki/spaces/ENG/pages/123456/Release+plan"), { id: "123456" });
  assert.deepEqual(pageRef("https://wiki.acme.com/pages/viewpage.action?pageId=77"), { id: "77" });
  assert.deepEqual(pageRef("https://wiki.acme.com/display/ENG/Release+plan"), { space: "ENG", title: "Release plan" });
  assert.equal(pageRef("https://wiki.acme.com/x/AbCd"), null);
});

test("confluence: linking from the page, then edits flow both ways", async () => {
  const w = await world();
  const note = await w.store.create("Scratch", null);
  const st = await w.sync.link(note.path, `${fake.url}/display/ENG/Release+plan`, "page");
  assert.equal(st.state, "synced");
  let text = (await w.store.read(note.path)).text;
  assert.equal(confluenceLinkOf(text), `${fake.url}/pages/viewpage.action?pageId=101`);
  assert.match(text, /^---\nconfluence: .*\n---\n# Release plan\n\n## Goals\n\n- Ship \*\*1\.0\*\*\n\nSee <ac:link><ri:user ri:account-id="u1" \/><\/ac:link>\.\n$/);

  // Nothing changed: nothing written.
  const puts = fake.stats.puts;
  assert.equal((await w.sync.sync(note.path)).state, "synced");
  assert.equal(fake.stats.puts, puts);

  // An edit in the note goes to the page (keeping the mention).
  const edited = text.replace("Ship **1.0**", "Ship **1.1**");
  const saved = await w.store.write(note.path, edited, (await w.store.read(note.path)).hash);
  assert.equal((await w.sync.sync(note.path)).message, "Saved to Confluence.");
  const page = fake.pages.get("101")!;
  assert.equal(page.version, 4);
  assert.ok(page.storage.includes("<strong>1.1</strong>"));
  assert.ok(page.storage.includes('<ri:user ri:account-id="u1" />'));
  assert.ok(saved.hash);

  // An edit in Confluence comes back into the note.
  page.storage = page.storage.replace("1.1", "2.0");
  page.version++;
  assert.equal((await w.sync.sync(note.path)).message, "Updated from Confluence.");
  text = (await w.store.read(note.path)).text;
  assert.match(text, /Ship \*\*2\.0\*\*/);
  assert.ok(w.written.includes(note.path));

  // Both changed: nothing is written until a side is picked.
  page.storage = page.storage.replace("Goals", "Aims");
  page.version++;
  await w.store.write(note.path, text.replace("2.0", "3.0"), (await w.store.read(note.path)).hash);
  const c = await w.sync.sync(note.path);
  assert.equal(c.state, "conflict");
  assert.match((await w.store.read(note.path)).text, /3\.0/);
  assert.ok(page.storage.includes("Aims"));
  assert.equal((await w.sync.sync(note.path, "note")).state, "synced");
  assert.ok(page.storage.includes("3.0") && page.storage.includes("Goals"));

  // A title change in the note renames the page.
  text = (await w.store.read(note.path)).text;
  await w.store.write(note.path, text.replace("# Release plan", "# Release plan 2"), (await w.store.read(note.path)).hash);
  await w.sync.sync(note.path);
  assert.equal(page.title, "Release plan 2");
  page.title = "Release plan";
  page.version++;

  // Unlinking takes the front matter line away and forgets the page.
  await w.sync.unlink(note.path);
  assert.equal(confluenceLinkOf((await w.store.read(note.path)).text), null);
  assert.equal(w.sync.status(note.path), null);
});

test("confluence: linking from the note replaces the page; the state survives a restart", async () => {
  const w = await world();
  const note = await w.store.create("Fresh doc", null, "# Fresh doc\n\n- [ ] first task\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n");
  await w.sync.link(note.path, `${fake.url}/pages/viewpage.action?pageId=102`, "note");
  const page = fake.pages.get("102")!;
  assert.equal(page.title, "Fresh doc");
  assert.ok(page.storage.includes("<ac:task-status>incomplete</ac:task-status>"));
  assert.ok(page.storage.includes("<th><p>a</p></th>"));
  // A second ConfluenceSync (the server restarted) knows the note and page are in step.
  const again = new ConfluenceSync({ client: w.client, store: () => w.store, stateFile: path.join(w.dir, ".state", "confluence.json"), written: () => undefined, changed: () => undefined });
  const puts = fake.stats.puts;
  const st = await again.sync(note.path);
  assert.equal(st.state, "synced");
  assert.equal(fake.stats.puts, puts);
});

test("confluence: the token only goes to its own site; errors are explained", async () => {
  const w = await world();
  const note = await w.store.create("Other", null);
  await assert.rejects(w.sync.link(note.path, "https://evil.example.com/pages/viewpage.action?pageId=101", "page"), /is on evil\.example\.com/);
  await assert.rejects(w.sync.link(note.path, `${fake.url}/pages/viewpage.action?pageId=999`, "page"), /no page 999/);
  const bad = await world("wrong");
  const n2 = await bad.store.create("Bad", null);
  await assert.rejects(bad.sync.link(n2.path, `${fake.url}/pages/viewpage.action?pageId=101`, "page"), /refused the email or API token/);
  const none = await world(null);
  const n3 = await none.store.create("None", null);
  await assert.rejects(none.sync.link(n3.path, `${fake.url}/pages/viewpage.action?pageId=101`, "page"), /Set up your Confluence account/);
  assert.equal(await w.client.whoAmI(), "Test Person");
});

test("confluence: a save of a linked note is sent after a pause; its own writes aren't", async () => {
  const w = await world();
  const note = await w.store.create("Saver", null);
  const page = fake.pages.get("101")!;
  await w.sync.link(note.path, `${fake.url}/pages/viewpage.action?pageId=101`, "page");
  const unlinked = await w.store.create("Plain", null);
  w.sync.noteSaved(unlinked.path, "# Plain\n", "h"); // not linked: nothing scheduled
  const text = (await w.store.read(note.path)).text;
  w.sync.noteSaved(note.path, text, (await w.store.read(note.path)).hash); // its own write: ignored
  assert.equal((w.sync as unknown as { timers: Map<string, unknown> }).timers.size, 0);
  const r = await w.store.write(note.path, text + "\nMore.\n", (await w.store.read(note.path)).hash);
  w.sync.noteSaved(note.path, text + "\nMore.\n", r.hash);
  assert.equal((w.sync as unknown as { timers: Map<string, unknown> }).timers.size, 1);
  const before = page.version;
  await new Promise((res) => setTimeout(res, 3300));
  await w.sync.sync(note.path); // waits behind the scheduled one
  assert.equal(page.version, before + 1);
  assert.ok(page.storage.includes("<p>More.</p>"));
});

test("confluence: a note with no title heading stays in step (it was a conflict on every sync), also when Confluence tidies the page", async () => {
  fake.pages.set("201", { id: "201", title: "Untitled thoughts", version: 1, space: "ENG", storage: "<p>old</p>" } as never);
  const w = await world();
  const note = await w.store.create("Just some text", null, "Just some text\n\n- a point\n");
  assert.equal((await w.sync.link(note.path, `${fake.url}/pages/viewpage.action?pageId=201`, "note")).state, "synced");
  assert.equal(fake.pages.get("201")!.title, "Untitled thoughts", "the page keeps its title");
  const puts = fake.stats.puts;
  for (let i = 0; i < 2; i++) {
    const st = await w.sync.sync(note.path);
    assert.equal(st.state, "synced", st.message);
  }
  // Confluence tidies what it was sent (ids on elements) without a new version: still in step.
  const page = fake.pages.get("201")!;
  page.storage = page.storage.replace(/<(p|li|ul)>/g, '<$1 local-id="x1">').replace("a point", "a point ");
  const st = await w.sync.sync(note.path);
  assert.equal(st.state, "synced", st.message);
  assert.equal(fake.stats.puts, puts, "nothing sent");
  assert.equal((await w.store.read(note.path)).text.includes("Just some text"), true, "the note wasn't rewritten");
});

test("confluence: a pull never overwrites text typed while the page was being read: a conflict instead, no copy", async () => {
  fake.pages.set("202", { id: "202", title: "Plan", version: 1, space: "ENG", storage: "<p>page text</p>" } as never);
  const w = await world();
  const note = await w.store.create("Plan", null, "# Plan\n\nmine\n");
  await w.sync.link(note.path, `${fake.url}/pages/viewpage.action?pageId=202`, "page");
  const page = fake.pages.get("202")!;
  page.storage = "<p>edited on the page</p>";
  page.version++;
  // The owner's typing is saved just after the sync has read the note (as if while the page loads).
  let typed = false;
  const store = new Proxy(w.store, {
    get(t, k) {
      if (k === "read") {
        return async (p: string) => {
          const r = await t.read(p);
          if (!typed) {
            typed = true;
            await t.write(p, r.text + "\ntyped meanwhile\n", r.hash);
          }
          return r;
        };
      }
      const v = Reflect.get(t, k);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  const sync = new ConfluenceSync({ client: w.client, store: () => store, stateFile: path.join(w.dir, ".state", "confluence.json"), written: () => undefined, changed: () => undefined });
  const st = await sync.sync(note.path);
  assert.equal(st.state, "conflict", st.message);
  const text = (await w.store.read(note.path)).text;
  assert.ok(text.includes("typed meanwhile"), "the typing stays");
  assert.ok(!text.includes("edited on the page"));
  assert.ok(!(await w.store.list()).some((m) => m.path.includes("conflict")), "no conflict copy");
  // Picking the page then takes it.
  assert.equal((await sync.sync(note.path, "page")).state, "synced");
  assert.ok((await w.store.read(note.path)).text.includes("edited on the page"));
});

test("confluence: linking from the page keeps the note's own text in the Trash (an empty note has nothing to keep)", async () => {
  fake.pages.set("203", { id: "203", title: "Team page", version: 1, space: "ENG", storage: "<p>the page</p>" } as never);
  const w = await world();
  const note = await w.store.create("My draft", null, "# My draft\n\nWeeks of my own notes.\n");
  const st = await w.sync.link(note.path, `${fake.url}/pages/viewpage.action?pageId=203`, "page");
  assert.match(st.message, /old text is in the Trash/);
  assert.ok((await w.store.read(note.path)).text.includes("the page"), "the note shows the page");
  const trash = await w.store.listTrash();
  assert.equal(trash.length, 1);
  assert.ok((await w.store.readTrash(trash[0].path)).text.includes("Weeks of my own notes."), "the old text is in the Trash");
  // A note with nothing but its title: nothing to keep.
  fake.pages.set("204", { id: "204", title: "Other page", version: 1, space: "ENG", storage: "<p>other</p>" } as never);
  const empty = await w.store.create("Empty", null);
  const st2 = await w.sync.link(empty.path, `${fake.url}/pages/viewpage.action?pageId=204`, "page");
  assert.doesNotMatch(st2.message, /Trash/);
  assert.equal((await w.store.listTrash()).length, 1);
});

test("confluence: link state is per notes folder: the same path in another folder isn't sent to the page as a change", async () => {
  fake.pages.set("205", { id: "205", title: "Shared", version: 1, space: "ENG", storage: "<p>page</p>" } as never);
  const a = await world();
  const note = await a.store.create("Shared", null, "# Shared\n\nmine\n");
  await a.sync.link(note.path, `${fake.url}/pages/viewpage.action?pageId=205`, "note");
  // Settings switches to another notes folder that has a note at the same path, linked to the same page, with other text.
  const otherDir = await tempDir("notes-confluence-other-");
  const other = new NoteStore({ root: otherDir, worktreeLock: new Queue(), machineName: "t" });
  const linked = (await a.store.read(note.path)).text.replace("mine", "an older copy");
  fs.mkdirSync(path.dirname(path.join(otherDir, note.path)), { recursive: true });
  fs.writeFileSync(path.join(otherDir, note.path), linked);
  let current: NoteStore = a.store;
  const sync = new ConfluenceSync({ client: a.client, store: () => current, stateFile: path.join(a.dir, ".state", "confluence.json"), written: () => undefined, changed: () => undefined });
  current = other;
  sync.reset();
  const puts = fake.stats.puts;
  const st = await sync.sync(note.path);
  assert.equal(st.state, "conflict", "never synced here: pick which to keep");
  assert.equal(fake.stats.puts, puts, "nothing sent");
  assert.ok(fake.pages.get("205")!.storage.includes("mine"));
  // Back in the first folder, its state is as it was.
  current = a.store;
  assert.equal((await sync.sync(note.path)).state, "synced");
});

test("confluence: link state saved before it was per folder is still used (taken over by the folder that asks)", async () => {
  fake.pages.set("206", { id: "206", title: "Kept", version: 1, space: "ENG", storage: "<p>page</p>" } as never);
  const w = await world();
  const note = await w.store.create("Kept", null, "# Kept\n\nmine\n");
  await w.sync.link(note.path, `${fake.url}/pages/viewpage.action?pageId=206`, "note");
  // The state file as an older Notes wrote it: by path alone.
  const file = path.join(w.dir, ".state", "confluence.json");
  const saved = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(file, JSON.stringify(Object.fromEntries(Object.entries(saved).map(([k, v]) => [k.split("\u0000").pop(), v]))));
  const again = new ConfluenceSync({ client: w.client, store: () => w.store, stateFile: file, written: () => undefined, changed: () => undefined });
  const puts = fake.stats.puts;
  assert.equal((await again.sync(note.path)).state, "synced");
  assert.equal(fake.stats.puts, puts);
  assert.ok(Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))).every((k) => k.includes("\u0000")), "kept by folder from now on");
});
