// A tiny stand-in for Jama Connect's REST API (OAuth client credentials and
// abstractitems lookups), for the Jama preview tests. Plain JS so both the
// node:test suites and the headless-Chrome UI tests can use it.

import http from "node:http";

export const CLIENT_ID = "test-client";
export const CLIENT_SECRET = "s3cret-value";

const ITEMS = [
  {
    id: 101,
    documentKey: "PROJ-REQ-123",
    globalId: "GID-4567",
    project: 7,
    itemType: 24,
    modifiedDate: "2026-11-30T09:15:00.000+0000",
    fields: { name: "Brake light turns on within 100 ms", description: "<p>The brake light <b>shall</b> turn on within 100&nbsp;ms of the pedal.</p><p>Second &amp; last paragraph.</p>" },
  },
  { id: 102, documentKey: "PROJ-REQ-124", globalId: "GID-9999", project: 7, itemType: 24, fields: { name: "Mentions GID-4567 in its text", description: "" } },
];

/** Starts the fake on a free port. `stats` counts calls; `expireTokens()` makes every token invalid. */
export async function startFakeJama() {
  const tokens = new Set();
  const stats = { token: 0, items: 0, badAuth: 0 };
  let n = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const json = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "POST" && url.pathname === "/rest/oauth/token") {
      stats.token++;
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const auth = Buffer.from(String(req.headers.authorization ?? "").replace(/^Basic /, ""), "base64").toString();
        if (auth !== `${CLIENT_ID}:${CLIENT_SECRET}` || body !== "grant_type=client_credentials") {
          stats.badAuth++;
          return json(401, { error: "invalid_client" });
        }
        const t = `tok-${++n}`;
        tokens.add(t);
        json(200, { access_token: t, token_type: "bearer", expires_in: 3600 });
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/rest/v1/abstractitems") {
      stats.items++;
      const t = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
      if (!tokens.has(t)) return json(401, { meta: { status: "Unauthorized" } });
      const key = url.searchParams.get("documentKey");
      const text = url.searchParams.get("contains");
      const data = key ? ITEMS.filter((i) => i.documentKey === key) : text ? ITEMS.filter((i) => JSON.stringify(i).includes(text)) : [];
      const includes = url.searchParams.getAll("include");
      const linked = {};
      if (includes.includes("data.itemType")) linked.itemtypes = { 24: { id: 24, display: "Requirement" } };
      if (includes.includes("data.project")) linked.projects = { 7: { id: 7, fields: { name: "Brakes" } } };
      return json(200, { meta: { status: "OK" }, data, linked });
    }
    json(404, { meta: { status: "Not Found" } });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    stats,
    expireTokens: () => tokens.clear(),
    close: () => new Promise((r) => server.close(() => r())),
  };
}
