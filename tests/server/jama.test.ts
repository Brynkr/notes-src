import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { JamaClient, JamaError, plainText, type JamaCreds } from "../../server/jama.ts";
import { MemorySecrets } from "../../server/secrets.ts";
// @ts-expect-error: plain JS helper shared with the UI tests
import { CLIENT_ID, CLIENT_SECRET, startFakeJama } from "../fakejama.mjs";

type Fake = { url: string; stats: { token: number; items: number; badAuth: number }; expireTokens(): void; close(): Promise<void> };

describe("Jama previews", () => {
  let fake: Fake;
  let creds: JamaCreds;
  let client: JamaClient;
  before(async () => {
    fake = (await startFakeJama()) as Fake;
    creds = { url: fake.url, clientId: CLIENT_ID, secret: CLIENT_SECRET };
    client = new JamaClient({ creds: async () => creds });
  });
  after(() => fake.close());

  test("a document key: one token, then the item with its type, project, plain-text description and a link", async () => {
    const item = await client.item("PROJ-REQ-123");
    assert.ok(item);
    assert.deepEqual(
      { name: item.name, type: item.type, project: item.project, globalId: item.globalId, jamaId: item.jamaId, modified: item.modified },
      { name: "Brake light turns on within 100 ms", type: "Requirement", project: "Brakes", globalId: "GID-4567", jamaId: 101, modified: "2026-11-30T09:15:00.000+0000" },
    );
    assert.equal(item.description, "The brake light shall turn on within 100 ms of the pedal.\nSecond & last paragraph.");
    assert.equal(item.url, `${fake.url}/perspective.req#/items/101?projectId=7`);
    assert.equal(fake.stats.token, 1);
  });

  test("a Global ID is matched exactly (not an item that only mentions it), and answers are cached", async () => {
    const before = fake.stats.items;
    const item = await client.item("GID-4567");
    assert.equal(item?.documentKey, "PROJ-REQ-123");
    await client.item("GID-4567");
    await client.item("PROJ-REQ-123");
    assert.equal(fake.stats.items, before + 1, "cached");
    assert.equal(fake.stats.token, 1, "token reused");
  });

  test("an unknown ID is null; something that isn't an ID is refused", async () => {
    assert.equal(await client.item("PROJ-REQ-999"), null);
    await assert.rejects(client.item("hello"), (e: JamaError) => e.status === 400);
  });

  test("an expired token is replaced once", async () => {
    const c2 = new JamaClient({ creds: async () => creds });
    const tokens = fake.stats.token;
    await c2.item("PROJ-REQ-124"); // its first token
    fake.expireTokens();
    const again = await c2.item("PROJ-REQ-123"); // not cached: 401 with the old token, then a new one
    assert.equal(again?.jamaId, 101);
    assert.equal(fake.stats.token, tokens + 2);
  });

  test("wrong secret, missing settings and an unreachable site give clear messages", async () => {
    const bad = new JamaClient({ creds: async () => ({ ...creds, secret: "nope" }) });
    await assert.rejects(bad.item("PROJ-REQ-123"), /refused the client ID or secret/);
    const none = new JamaClient({ creds: async () => ({ ...creds, secret: null }) });
    await assert.rejects(none.item("PROJ-REQ-123"), (e: JamaError) => e.status === 409 && /client ID and secret/.test(e.message));
    const gone = new JamaClient({ creds: async () => ({ ...creds, url: "http://127.0.0.1:9" }) });
    await assert.rejects(gone.item("PROJ-REQ-123"), /Can't reach Jama/);
  });

  test("test(): checks the credentials, with unsaved values taking precedence", async () => {
    assert.equal(await client.test(), "Connected to Jama.");
    await assert.rejects(client.test({ secret: "wrong" }), /refused/);
  });

  test("plainText strips markup and shortens", () => {
    assert.equal(plainText("<p>a &lt;b&gt; &#65;</p><ul><li>one</li><li>two</li></ul>"), "a <b> A\none\ntwo");
    assert.equal(plainText("x".repeat(500), 10), "xxxxxxxxx…");
  });

  test("the in-memory secret store (used by tests) keeps, replaces and removes", async () => {
    const s = new MemorySecrets();
    assert.equal(await s.get("k"), null);
    await s.set("k", "v1");
    await s.set("k", "v2");
    assert.equal(await s.get("k"), "v2");
    await s.delete("k");
    assert.equal(await s.get("k"), null);
  });
});
