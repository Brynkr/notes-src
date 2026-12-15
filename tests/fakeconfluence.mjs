// A tiny stand-in for Confluence Data Center's REST API (v1 content API with
// basic auth), for the Confluence link tests. Plain JS so both node:test and
// the headless-Chrome UI tests can use it.

import http from "node:http";

export const EMAIL = "me@example.com";
export const TOKEN = "confluence-token";

/** Starts the fake on a free port. `pages` can be changed by a test (as if edited in Confluence). */
export async function startFakeConfluence() {
  const pages = new Map([
    ["101", { id: "101", title: "Release plan", version: 3, space: "ENG", storage: "<h2>Goals</h2><ul><li><p>Ship <strong>1.0</strong></p></li></ul><p>See <ac:link><ri:user ri:account-id=\"u1\" /></ac:link>.</p>" }],
    ["102", { id: "102", title: "Empty page", version: 1, space: "ENG", storage: "" }],
  ]);
  const stats = { gets: 0, puts: 0, badAuth: 0 };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const json = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const want = "Basic " + Buffer.from(`${EMAIL}:${TOKEN}`).toString("base64");
    if (req.headers.authorization !== want) {
      stats.badAuth++;
      return json(401, { message: "Unauthorized" });
    }
    const base = `http://127.0.0.1:${server.address().port}`;
    const dto = (p) => ({ id: p.id, type: "page", title: p.title, version: { number: p.version }, body: { storage: { value: p.storage, representation: "storage" } }, _links: { base, webui: `/pages/viewpage.action?pageId=${p.id}` } });
    if (req.method === "GET" && url.pathname === "/rest/api/user/current") return json(200, { type: "known", displayName: "Test Person" });
    if (req.method === "GET" && url.pathname === "/rest/api/content") {
      const hit = [...pages.values()].find((p) => p.space === url.searchParams.get("spaceKey") && p.title === url.searchParams.get("title"));
      return json(200, { results: hit ? [{ id: hit.id }] : [] });
    }
    const m = /^\/rest\/api\/content\/(\d+)$/.exec(url.pathname);
    if (m) {
      const p = pages.get(m[1]);
      if (!p) return json(404, { message: "No content found" });
      if (req.method === "GET") {
        stats.gets++;
        return json(200, dto(p));
      }
      if (req.method === "PUT") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          const b = JSON.parse(body);
          if (b.version?.number !== p.version + 1) return json(409, { message: "Version must be incremented on update. Current version is: " + p.version });
          stats.puts++;
          p.version++;
          p.title = b.title;
          p.storage = b.body.storage.value;
          json(200, dto(p));
        });
        return;
      }
    }
    json(404, { message: "Not found" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, pages, stats, close: () => new Promise((r) => server.close(() => r())) };
}
