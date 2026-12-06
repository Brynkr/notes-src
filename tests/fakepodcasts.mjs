// A stand-in for the online side of the podcast player: podcast feeds, their
// audio files and pictures, and Apple's directory (search, lookup, charts) in
// the shapes Apple answers with. Plain JS, so the server tests and the UI tests
// (puppeteer, .mjs) can both start one. Nothing here touches the network.

import http from "node:http";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");

/** A playable WAV: `seconds` of near-silence at 8 kHz, 8-bit mono. */
export function wavFile(seconds) {
  const n = Math.round(8000 * seconds);
  const b = Buffer.alloc(44 + n, 0x80);
  b.write("RIFF", 0, "latin1");
  b.writeUInt32LE(36 + n, 4);
  b.write("WAVEfmt ", 8, "latin1");
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(8000, 24);
  b.writeUInt32LE(8000, 28);
  b.writeUInt16LE(1, 32);
  b.writeUInt16LE(8, 34);
  b.write("data", 36, "latin1");
  b.writeUInt32LE(n, 40);
  return b;
}

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * The podcasts it knows. Each: { key, id (directory id), title, author, genre, genreId,
 * episodes: [{ guid, title, date (ISO), seconds, notes (HTML) }] }. Episodes are newest first.
 */
export function defaultPodcasts() {
  return [
    {
      key: "kiwi",
      id: 9000001,
      title: "Kiwi Birds Weekly",
      author: "Bird Club",
      genre: "Science",
      genreId: 1533,
      description: "All about the birds of Aotearoa: kererū, tūī and the rest.",
      episodes: [
        { guid: "kiwi-3", title: "The kererū", date: "2026-12-04T08:00:00Z", seconds: 4, notes: "<p>Wood pigeons. <b>Big</b> ones.</p><p>Chapters: 0:02 the call</p><script>alert(1)</script><a href=\"https://example.com/kereru\">More</a>" },
        { guid: "kiwi-2", title: "The tūī", date: "2026-11-27T08:00:00Z", seconds: 3, notes: "Two voice boxes &amp; a white tuft." },
        { guid: "kiwi-1", title: "The fantail", date: "2026-11-20T08:00:00Z", seconds: 3, notes: "Pīwakawaka follows you about." },
      ],
    },
    {
      key: "code",
      id: 9000002,
      title: "Code Talk",
      author: "Two Developers",
      genre: "Technology",
      genreId: 1318,
      description: "Programming, slowly.",
      episodes: [
        { guid: "code-2", title: "Git merges", date: "2026-12-03T10:00:00Z", seconds: 3, notes: "Merge, don't rebase." },
        { guid: "code-1", title: "Plain text", date: "2026-11-01T10:00:00Z", seconds: 3, notes: "Markdown forever." },
      ],
    },
    {
      key: "news",
      id: 9000003,
      title: "Morning News Brief",
      author: "Radio Somewhere",
      genre: "News",
      genreId: 1489,
      description: "The news in five minutes.",
      episodes: [{ guid: "news-1", title: "Thursday", date: "2026-12-05T06:00:00Z", seconds: 3, notes: "Today's news." }],
    },
  ];
}

export function rss(p, base) {
  const items = p.episodes
    .map(
      (e) => `    <item>
      <title>${esc(e.title)}</title>
      <guid isPermaLink="false">${esc(e.guid)}</guid>
      <pubDate>${new Date(e.date).toUTCString()}</pubDate>
      <enclosure url="${base}/audio/${esc(e.guid)}.wav" type="audio/wav" length="${wavFile(e.seconds).length}"/>
      <itunes:duration>${e.seconds}</itunes:duration>
      <description><![CDATA[${e.notes}]]></description>
      <link>${base}/web/${esc(e.guid)}</link>
    </item>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>${esc(p.title)}</title>
    <link>${base}/web/${p.key}</link>
    <itunes:author>${esc(p.author)}</itunes:author>
    <description>${esc(p.description ?? "")}</description>
    <itunes:image href="${base}/art/${p.key}.png"/>
${items}
  </channel>
</rss>
`;
}

/** Start it. `podcasts` can be changed afterwards (add an episode, then refresh). */
export async function startFakePodcasts(podcasts = defaultPodcasts()) {
  const hits = [];
  let base = "";
  /** Episodes whose audio is held back (a slow podcast server) until released: guid -> requests waiting. */
  const held = new Map();
  const directoryEntry = (p) => ({
    wrapperType: "track",
    kind: "podcast",
    collectionId: p.id,
    trackId: p.id,
    artistName: p.author,
    collectionName: p.title,
    feedUrl: `${base}/feeds/${p.key}.xml`,
    artworkUrl100: `${base}/art/${p.key}.png`,
    artworkUrl600: `${base}/art/${p.key}.png`,
    primaryGenreName: p.genre,
    trackCount: p.episodes.length,
  });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    hits.push(url.pathname + url.search);
    const json = (body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    let m;
    if ((m = /^\/feeds\/(\w+)\.xml$/.exec(url.pathname))) {
      const p = podcasts.find((x) => x.key === m[1]);
      if (!p) return res.writeHead(404).end();
      const body = rss(p, base);
      const etag = `"${p.key}-${p.episodes.length}"`;
      if (req.headers["if-none-match"] === etag) return res.writeHead(304, { ETag: etag }).end();
      res.writeHead(200, { "Content-Type": "application/rss+xml; charset=utf-8", ETag: etag });
      return res.end(body);
    }
    if ((m = /^\/audio\/([\w-]+)\.wav$/.exec(url.pathname))) {
      const e = podcasts.flatMap((p) => p.episodes).find((x) => x.guid === m[1]);
      if (!e) return res.writeHead(404).end();
      if (held.has(e.guid)) return void held.get(e.guid).push(() => server.emit("request", req, res));
      const data = wavFile(e.seconds);
      const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ""));
      if (range) {
        const start = Number(range[1]);
        const end = range[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1;
        res.writeHead(206, { "Content-Type": "audio/wav", "Content-Length": end - start + 1, "Content-Range": `bytes ${start}-${end}/${data.length}`, "Accept-Ranges": "bytes" });
        return res.end(data.subarray(start, end + 1));
      }
      res.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": data.length, "Accept-Ranges": "bytes" });
      return res.end(data);
    }
    if (/^\/art\/\w+\.png$/.test(url.pathname)) {
      res.writeHead(200, { "Content-Type": "image/png" });
      return res.end(PNG);
    }
    if (url.pathname === "/search") {
      const term = (url.searchParams.get("term") ?? "").toLowerCase();
      return json({ resultCount: 0, results: podcasts.filter((p) => `${p.title} ${p.author}`.toLowerCase().includes(term)).map(directoryEntry) });
    }
    if (url.pathname === "/lookup") {
      const ids = (url.searchParams.get("id") ?? "").split(",").map(Number);
      return json({ results: podcasts.filter((p) => ids.includes(p.id)).map(directoryEntry) });
    }
    if ((m = /^\/(\w\w)\/rss\/toppodcasts\/limit=\d+(?:\/genre=(\d+))?\/json$/.exec(url.pathname))) {
      const genre = m[2] ? Number(m[2]) : null;
      const list = podcasts.filter((p) => genre === null || p.genreId === genre);
      return json({ feed: { entry: list.map((p) => ({ "im:name": { label: p.title }, id: { label: `https://podcasts.apple.com/podcast/id${p.id}`, attributes: { "im:id": String(p.id) } } })) } });
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    podcasts,
    hits,
    feedUrl: (key) => `${base}/feeds/${key}.xml`,
    /** Don't answer for this episode's audio until `release(guid)`. */
    hold: (guid) => void (held.has(guid) || held.set(guid, [])),
    release: (guid) => {
      const waiting = held.get(guid) ?? [];
      held.delete(guid);
      for (const go of waiting) go();
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
