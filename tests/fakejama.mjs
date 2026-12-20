// A tiny stand-in for Jama Connect's REST API, for the Jama preview and Jama
// reader tests: OAuth client credentials, abstractitems lookups and search,
// single items, children, relationships (with or without `include`), item
// types, pick lists, users, projects, releases, relationship types and the
// files route. Plain JS so both the node:test suites and the headless-browser
// UI tests can use it.
//
// Projects: "Brakes" (7) and "Steering" (8, empty) in the folder of projects "Vehicle" (3); "Archive" (9, empty).
// What's in project 7, "Brakes":
//   90  set "System requirements"                    (top of the project)
//   91    folder "Lighting"
//   101     PROJ-REQ-123 / GID-4567  "Brake light turns on within 100 ms"
//   103       PROJ-REQ-125  (a child of 101)
//   102     PROJ-REQ-124 / GID-9999  (mentions GID-4567 in its name)
//   92    folder "Bulk": 60 requirements (PROJ-REQ-1000…), for paging
//   200   PROJ-SYS-12   upstream of 101 ("Derived from"); its text links to 101 by address
//   300   PROJ-TC-7     a test case with steps, downstream of 101 ("Verified by", suspect)
//   110, 111  PROJ-SYN-1 and PROJ-SYN-2: two items sharing Global ID GID-7000 (as synchronised items do)
//   400   PROJ-SPEC-1   a very long item (2,000 paragraphs and a 200-row table)
// 102 is locked, and its priority is an option no longer in its pick list (69, "Urgent (old)").

import http from "node:http";

export const CLIENT_ID = "test-client";
export const CLIENT_SECRET = "s3cret-value";

/** A 1x1 PNG. */
export const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

const TYPES = {
  24: {
    id: 24,
    typeKey: "REQ",
    display: "Requirement",
    fields: [
      { id: 1, name: "name", label: "Name", fieldType: "STRING" },
      { id: 2, name: "description", label: "Description", fieldType: "TEXT", textType: "RICHTEXT" },
      { id: 3, name: "status", label: "Status", fieldType: "LOOKUP", pickList: 5 },
      { id: 4, name: "priority$24", label: "Priority", fieldType: "LOOKUP", pickList: 6 },
      { id: 5, name: "verification$24", label: "Verification method", fieldType: "MULTI_LOOKUP", pickList: 8 },
      { id: 6, name: "owner$24", label: "Owner", fieldType: "USER" },
      { id: 7, name: "rationale$24", label: "Rationale", fieldType: "TEXT", textType: "RICHTEXT" },
      { id: 8, name: "due$24", label: "Due", fieldType: "DATE" },
      { id: 9, name: "safety$24", label: "Safety related", fieldType: "BOOLEAN" },
      { id: 10, name: "spec$24", label: "Specification", fieldType: "URL_STRING" },
      { id: 11, name: "release", label: "Release", fieldType: "RELEASE" },
      { id: 12, name: "margin$24", label: "Margin (%)", fieldType: "FLOAT" },
      { id: 13, name: "empty$24", label: "Never filled in", fieldType: "STRING" },
    ],
  },
  26: {
    id: 26,
    typeKey: "TC",
    display: "Test Case",
    fields: [
      { id: 20, name: "name", label: "Name", fieldType: "STRING" },
      { id: 21, name: "description", label: "Description", fieldType: "TEXT", textType: "RICHTEXT" },
      { id: 22, name: "testCaseSteps", label: "Steps", fieldType: "TEST_CASE_STEPS" },
    ],
  },
  31: { id: 31, typeKey: "SET", display: "Set", fields: [{ id: 30, name: "name", label: "Name", fieldType: "STRING" }] },
  32: { id: 32, typeKey: "FLD", display: "Folder", fields: [{ id: 31, name: "name", label: "Name", fieldType: "STRING" }] },
};
const PICKLISTS = {
  5: [{ id: 51, name: "Draft" }, { id: 52, name: "Approved" }],
  6: [{ id: 61, name: "High" }, { id: 62, name: "Low" }],
  8: [{ id: 81, name: "Test" }, { id: 82, name: "Analysis" }, { id: 83, name: "Inspection" }],
};
/** Options that were taken out of their lists: only /picklistoptions/{id} still knows them. */
const OLD_OPTIONS = { 69: { id: 69, name: "Urgent (old)", pickList: 6, active: false } };
const USERS = { 9: { id: 9, username: "ang", firstName: "Ana", lastName: "Ng" }, 10: { id: 10, username: "bo", firstName: "Bo", lastName: "Li" } };
// Project 3 is a folder of projects (Brakes and Steering are in it); Archive stands by itself.
const PROJECTS = {
  3: { id: 3, projectKey: "VEH", isFolder: true, fields: { name: "Vehicle" } },
  7: { id: 7, projectKey: "PROJ", isFolder: false, parent: 3, fields: { name: "Brakes" } },
  8: { id: 8, projectKey: "STR", isFolder: false, parent: 3, fields: { name: "Steering" } },
  9: { id: 9, projectKey: "OLD", isFolder: false, fields: { name: "Archive" } },
};
const RELEASES = { 3: { id: 3, name: "R1", project: 7 } };
const REL_TYPES = { 4: { id: 4, name: "Derived from" }, 6: { id: 6, name: "Verified by" } };

function makeItems() {
  const at = (parent) => ({ location: { sortOrder: 0, parent: typeof parent === "number" ? { item: parent } : { project: 7 } } });
  const base = { project: 7, createdDate: "2026-10-01T08:00:00.000+0000", createdBy: 9, modifiedBy: 10, lock: { locked: false } };
  const items = [
    { ...base, id: 90, documentKey: "PROJ-SET-1", globalId: "GID-90", itemType: 31, childItemType: 24, modifiedDate: "2026-10-01T08:00:00.000+0000", fields: { name: "System requirements" }, ...at(null) },
    { ...base, id: 91, documentKey: "PROJ-FLD-1", globalId: "GID-91", itemType: 32, childItemType: 24, modifiedDate: "2026-10-01T08:00:00.000+0000", fields: { name: "Lighting" }, ...at(90) },
    { ...base, id: 92, documentKey: "PROJ-FLD-2", globalId: "GID-92", itemType: 32, childItemType: 24, modifiedDate: "2026-10-01T08:00:00.000+0000", fields: { name: "Bulk" }, ...at(90) },
    {
      ...base,
      id: 101,
      documentKey: "PROJ-REQ-123",
      globalId: "GID-4567",
      itemType: 24,
      modifiedDate: "2026-11-30T09:15:00.000+0000",
      lastActivityDate: "2026-11-30T09:15:00.000+0000",
      fields: {
        name: "Brake light turns on within 100 ms",
        description: "<p>The brake light <b>shall</b> turn on within 100&nbsp;ms of the pedal.</p><p>Second &amp; last paragraph.</p>",
        status: 52,
        "priority$24": 61,
        "verification$24": [81, 83],
        "owner$24": 9,
        "rationale$24":
          '<p>See <a href="https://example.com/std">the standard</a> and PROJ-SYS-12.</p><table><tbody><tr><th>Case</th><th>Limit</th></tr><tr><td>Cold</td><td>120 ms</td></tr></tbody></table><p><img src="/attachment/65/diagram.png" alt="Timing diagram"></p><script>window.__pwned = 1</script><p onclick="window.__pwned = 2">Tail <a href="javascript:window.__pwned=3">bad link</a></p>',
        "due$24": "2026-12-24",
        "safety$24": true,
        "spec$24": "https://example.com/spec.pdf",
        release: 3,
        "margin$24": 12.5,
        "empty$24": "",
      },
      ...at(91),
    },
    { ...base, id: 102, documentKey: "PROJ-REQ-124", globalId: "GID-9999", itemType: 24, modifiedDate: "2026-11-01T09:15:00.000+0000", fields: { name: "Mentions GID-4567 in its text", description: "", "priority$24": 69 }, ...at(91), lock: { locked: true } },
    // Markup as Jama's editor leaves it: spans with styles, font tags.
    { ...base, id: 103, documentKey: "PROJ-REQ-125", globalId: "GID-103", itemType: 24, modifiedDate: "2026-11-02T09:15:00.000+0000", fields: { name: "Lamp failure is reported", description: '<p><span style="color: #ff0000;">A failed lamp</span> is reported to the <font size="2">driver</font>.</p>', status: 51 }, ...at(101) },
    // ORIGIN becomes this fake's own address once it's listening: a link to another item, as Jama writes them.
    { ...base, id: 200, documentKey: "PROJ-SYS-12", globalId: "GID-200", itemType: 24, modifiedDate: "2026-11-03T09:15:00.000+0000", fields: { name: "Stop lamps show braking", description: '<p>Stop lamps <i>shall</i> show braking to following traffic.</p><p>Refined by <a href="ORIGIN/perspective.req#/items/101?projectId=7">the brake light requirement</a>.</p>', status: 52 }, ...at(90) },
    { ...base, id: 110, documentKey: "PROJ-SYN-1", globalId: "GID-7000", itemType: 24, modifiedDate: "2026-11-06T09:15:00.000+0000", fields: { name: "Synchronised, the first copy", description: "" }, ...at(null) },
    { ...base, id: 111, documentKey: "PROJ-SYN-2", globalId: "GID-7000", itemType: 24, modifiedDate: "2026-11-06T09:15:00.000+0000", fields: { name: "Synchronised, the second copy", description: "" }, ...at(null) },
    {
      ...base,
      id: 400,
      documentKey: "PROJ-SPEC-1",
      globalId: "GID-400",
      itemType: 24,
      modifiedDate: "2026-11-07T09:15:00.000+0000",
      fields: {
        name: "A very long specification",
        description:
          Array.from({ length: 2000 }, (_, i) => `<p>Paragraph ${i + 1}: the unit <b>shall</b> hold its output within 2&nbsp;% of the set value for the whole of the test.</p>`).join("") +
          `<table><tbody>${Array.from({ length: 200 }, (_, i) => `<tr><td>Case ${i + 1}</td><td>${10 + i} V</td><td>pass</td></tr>`).join("")}</tbody></table>`,
      },
      ...at(null),
    },
    {
      ...base,
      id: 300,
      documentKey: "PROJ-TC-7",
      globalId: "GID-300",
      itemType: 26,
      modifiedDate: "2026-11-04T09:15:00.000+0000",
      fields: {
        name: "Measure the brake light delay",
        description: "<p>Bench test.</p>",
        testCaseSteps: [
          { action: "<p>Press the pedal</p>", expectedResult: "<p>Light on within <b>100 ms</b></p>", notes: "" },
          { action: "Release the pedal", expectedResult: "Light off", notes: "Repeat 10 times" },
        ],
      },
      ...at(90),
    },
  ];
  for (let i = 0; i < 60; i++) {
    items.push({ ...base, id: 1000 + i, documentKey: `PROJ-REQ-${1000 + i}`, globalId: `GID-${1000 + i}`, itemType: 24, modifiedDate: "2026-11-05T09:15:00.000+0000", fields: { name: `Bulk requirement ${i + 1}`, description: "" }, ...at(92) });
  }
  return items;
}

/**
 * Starts the fake on a free port. `stats` counts calls (`paths` lists every REST path asked for,
 * `maxActive` is the most REST calls it was ever answering at once);
 * `expireTokens()` makes every token invalid; `delay` (ms) slows every REST answer; `busy(n)` makes
 * the next n REST calls answer 429 (with a Retry-After of `seconds`, if given); `plainRelationships`
 * refuses `include` on relationship routes (400), as an older Jama might, and `noIncludes(...kinds)`
 * does the same for "item", "children", "relationships", "related", "search" or "lookup" requests;
 * `edit(id, fields)` changes an item as someone in Jama would and `remove(id)` deletes one;
 * `refuse(prefix)` answers 403 for REST paths starting with it; `shortPages` makes every list page
 * come back one short of what its total promises.
 */
export async function startFakeJama() {
  const tokens = new Set();
  const stats = { token: 0, items: 0, badAuth: 0, rest: 0, paths: [], active: 0, maxActive: 0 };
  const items = makeItems();
  const rels = [
    { id: 1, fromItem: 200, toItem: 101, relationshipType: 4, suspect: false },
    { id: 2, fromItem: 101, toItem: 300, relationshipType: 6, suspect: true },
  ];
  const state = { delay: 0, busy: 0, retryAfter: null, plain: new Set(), refused: [], shortPages: false };
  let n = 0;
  let origin = "";

  const linkedFor = (data, includes) => {
    const linked = {};
    const pick = (table, ids) => Object.fromEntries([...new Set(ids)].filter((id) => table[id]).map((id) => [id, table[id]]));
    if (includes.includes("data.itemType")) linked.itemtypes = pick(TYPES, data.map((d) => d.itemType));
    if (includes.includes("data.project")) linked.projects = pick(PROJECTS, data.map((d) => d.project));
    if (includes.includes("data.createdBy") || includes.includes("data.modifiedBy")) linked.users = pick(USERS, data.flatMap((d) => [includes.includes("data.createdBy") && d.createdBy, includes.includes("data.modifiedBy") && d.modifiedBy]));
    return linked;
  };
  const paged = (url, all) => {
    const startAt = Number(url.searchParams.get("startAt") ?? 0);
    const max = Math.min(50, Number(url.searchParams.get("maxResults") ?? 20));
    const data = all.slice(startAt, startAt + max - (state.shortPages && all.length > max ? 1 : 0));
    return { data, pageInfo: { startIndex: startAt, resultCount: data.length, totalResults: all.length } };
  };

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
    if (req.method !== "GET" || !url.pathname.startsWith("/rest/v1/")) return json(404, { meta: { status: "Not Found" } });

    const rest = url.pathname.slice("/rest/v1/".length);
    const answer = () => {
      stats.rest++;
      stats.paths.push(rest + url.search);
      if (rest === "abstractitems") stats.items++;
      const t = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
      if (!tokens.has(t)) return json(401, { meta: { status: "Unauthorized" } });
      if (state.busy > 0) {
        state.busy--;
        res.writeHead(429, { "Content-Type": "application/json", ...(state.retryAfter ? { "Retry-After": String(state.retryAfter) } : {}) });
        return res.end(JSON.stringify({ meta: { status: "Too Many Requests" } }));
      }
      if (state.refused.some((p) => rest.startsWith(p))) return json(403, { meta: { status: "Forbidden" } });
      const includes = url.searchParams.getAll("include");
      /** A Jama that won't give linked things alongside this kind of request. */
      const plain = (kind) => state.plain.has(kind) && includes.length > 0 && (json(400, { meta: { status: "Bad Request", message: "Invalid include" } }), true);
      const ok = (data, extra = {}) => json(200, { meta: { status: "OK", ...(extra.pageInfo ? { pageInfo: extra.pageInfo } : {}) }, data, ...(extra.linked && Object.keys(extra.linked).length ? { linked: extra.linked } : {}) });
      const missing = () => json(404, { meta: { status: "Not Found", message: "Entity not found" } });
      let m;

      if (rest === "abstractitems") {
        const key = url.searchParams.get("documentKey");
        const text = url.searchParams.get("contains");
        if (plain(key ? "lookup" : /^GID-\d+$/.test(text ?? "") ? "lookup" : "search")) return;
        const found = key ? items.filter((i) => i.documentKey === key) : text ? items.filter((i) => JSON.stringify([i.documentKey, i.globalId, i.fields]).toLowerCase().includes(text.toLowerCase())) : [];
        const page = paged(url, found);
        return json(200, { meta: { status: "OK", pageInfo: page.pageInfo }, data: page.data, linked: linkedFor(page.data, includes) });
      }
      if ((m = /^(?:abstractitems|items)\/(\d+)$/.exec(rest))) {
        if (plain("item")) return;
        const item = items.find((i) => i.id === Number(m[1]));
        return item ? ok(item, { linked: linkedFor([item], includes) }) : missing();
      }
      if ((m = /^items\/(\d+)\/children$/.exec(rest))) {
        const id = Number(m[1]);
        if (!items.some((i) => i.id === id)) return missing();
        if (plain("children")) return;
        const page = paged(url, items.filter((i) => i.location.parent.item === id));
        return ok(page.data, { pageInfo: page.pageInfo, linked: linkedFor(page.data, includes) });
      }
      if ((m = /^items\/(\d+)\/(up|down)stream(relationships|related)$/.exec(rest))) {
        const id = Number(m[1]);
        if (!items.some((i) => i.id === id)) return missing();
        const mine = rels.filter((r) => (m[2] === "up" ? r.toItem === id : r.fromItem === id));
        const others = mine.map((r) => items.find((i) => i.id === (m[2] === "up" ? r.fromItem : r.toItem))).filter(Boolean);
        if (m[3] === "related") {
          if (plain("related")) return;
          const page = paged(url, others);
          return ok(page.data, { pageInfo: page.pageInfo, linked: linkedFor(page.data, includes) });
        }
        if (plain("relationships")) return;
        const page = paged(url, mine);
        const linked = {};
        if (includes.includes("data.fromItem") || includes.includes("data.toItem")) {
          linked.items = Object.fromEntries(page.data.flatMap((r) => [includes.includes("data.fromItem") && r.fromItem, includes.includes("data.toItem") && r.toItem]).filter(Boolean).map((i) => [i, items.find((x) => x.id === i)]));
        }
        if (includes.includes("data.relationshipType")) linked.relationshiptypes = Object.fromEntries(page.data.map((r) => [r.relationshipType, REL_TYPES[r.relationshipType]]));
        return ok(page.data, { pageInfo: page.pageInfo, linked });
      }
      if ((m = /^itemtypes\/(\d+)$/.exec(rest))) return TYPES[m[1]] ? ok(TYPES[m[1]]) : missing();
      if ((m = /^picklists\/(\d+)\/options$/.exec(rest))) {
        if (!PICKLISTS[m[1]]) return missing();
        const page = paged(url, PICKLISTS[m[1]].map((o) => ({ ...o, pickList: Number(m[1]), active: true })));
        return ok(page.data, { pageInfo: page.pageInfo });
      }
      if ((m = /^picklistoptions\/(\d+)$/.exec(rest))) {
        const o = OLD_OPTIONS[m[1]] ?? Object.values(PICKLISTS).flat().find((x) => x.id === Number(m[1]));
        return o ? ok(o) : missing();
      }
      if ((m = /^users\/(\d+)$/.exec(rest))) return USERS[m[1]] ? ok(USERS[m[1]]) : missing();
      if ((m = /^projects\/(\d+)$/.exec(rest))) return PROJECTS[m[1]] ? ok(PROJECTS[m[1]]) : missing();
      if (rest === "projects") {
        const page = paged(url, Object.values(PROJECTS));
        return ok(page.data, { pageInfo: page.pageInfo });
      }
      if (rest === "items") {
        // The items of a project; with rootOnly, those at its top.
        const project = Number(url.searchParams.get("project"));
        if (!PROJECTS[project]) return missing();
        if (plain("roots")) return;
        const page = paged(url, items.filter((i) => i.project === project && (url.searchParams.get("rootOnly") !== "true" || i.location.parent.item === undefined)));
        return ok(page.data, { pageInfo: page.pageInfo, linked: linkedFor(page.data, includes) });
      }
      if ((m = /^releases\/(\d+)$/.exec(rest))) return RELEASES[m[1]] ? ok(RELEASES[m[1]]) : missing();
      if (rest === "relationshiptypes") return ok(Object.values(REL_TYPES), { pageInfo: { startIndex: 0, resultCount: 2, totalResults: 2 } });
      if (rest === "files") {
        const file = url.searchParams.get("url") ?? "";
        const body = file === `${origin}/attachment/65/diagram.png` ? PNG : file === `${origin}/attachment/66/notes.txt` ? Buffer.from("just words") : null;
        if (!body) return missing();
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": body.length });
        return res.end(body);
      }
      missing();
    };
    // How many REST calls are being answered at once (the client should keep this low).
    stats.active++;
    stats.maxActive = Math.max(stats.maxActive, stats.active);
    const done = () => {
      stats.active--;
      answer();
    };
    if (state.delay > 0) setTimeout(done, state.delay);
    else done();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${server.address().port}`;
  for (const item of items) for (const [k, v] of Object.entries(item.fields)) if (typeof v === "string") item.fields[k] = v.replaceAll("ORIGIN", origin);
  return {
    url: origin,
    stats,
    expireTokens: () => tokens.clear(),
    set delay(ms) {
      state.delay = ms;
    },
    busy: (count, seconds = null) => {
      state.busy = count;
      state.retryAfter = seconds;
    },
    set plainRelationships(on) {
      if (on) state.plain.add("relationships");
      else state.plain.delete("relationships");
    },
    noIncludes: (...kinds) => (state.plain = new Set(kinds)),
    set shortPages(on) {
      state.shortPages = on;
    },
    remove: (id) => {
      const at = items.findIndex((i) => i.id === id);
      return at < 0 ? null : items.splice(at, 1)[0];
    },
    restore: (item) => void items.push(item),
    refuse: (...prefixes) => (state.refused = prefixes),
    edit: (id, fields, modifiedDate = new Date().toISOString().replace("Z", "+0000")) => {
      const item = items.find((i) => i.id === id);
      Object.assign(item.fields, fields);
      item.modifiedDate = modifiedDate;
    },
    close: () => new Promise((r) => (server.closeAllConnections?.(), server.close(() => r()))),
  };
}
