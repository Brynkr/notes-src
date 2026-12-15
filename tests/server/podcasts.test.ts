import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, describe, test } from "node:test";
import { buildOpml, decodeXml, parseDuration, parseFeed, parseOpml, parseXml } from "../../server/feeds.ts";
import { appleId, normalizeFeedUrl, plainText, Podcasts, sizedArt } from "../../server/podcasts.ts";
import type { EpisodeStateDto } from "../../shared/types.ts";
import { tempDir } from "../helpers.ts";
// @ts-expect-error: plain JS helper shared with the UI tests
import { startFakePodcasts } from "../fakepodcasts.mjs";

interface Fake {
  base: string;
  hits: string[];
  podcasts: { key: string; episodes: { guid: string; title: string; date: string; seconds: number; notes: string }[] }[];
  feedUrl(key: string): string;
  close(): Promise<void>;
}

describe("podcast feeds: reading XML by hand", () => {
  test("RSS with the iTunes tags: channel, episodes, CDATA show notes, entities, relative links", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE rss>
<rss version="2.0" xmlns:itunes="x" xmlns:content="y">
<channel>
  <title>Tom &amp; Jerry&#8217;s Show</title>
  <link>https://example.com/show</link>
  <itunes:author>Tom</itunes:author>
  <description>Short</description>
  <itunes:summary>A much longer summary of the show &mdash; with entities.</itunes:summary>
  <itunes:image href="https://example.com/art.jpg"/>
  <itunes:type>Serial</itunes:type>
  <!-- a comment <item> that isn't one -->
  <item>
    <title>Episode 2: "Quotes" &lt;b&gt;</title>
    <guid>ep-2</guid>
    <pubDate>Thu, 03 Dec 2026 10:00:00 +1300</pubDate>
    <enclosure url="/audio/2.mp3" length="12345" type="audio/mpeg"/>
    <itunes:duration>1:02:03</itunes:duration>
    <itunes:image href="https://example.com/ep2.jpg"/>
    <itunes:season>1</itunes:season><itunes:episode>2</itunes:episode>
    <description>short</description>
    <content:encoded><![CDATA[<p>Full <b>notes</b> & more</p>]]></content:encoded>
  </item>
  <item>
    <title>A blog post without audio</title>
  </item>
</channel>
</rss>`;
    const f = parseFeed(xml, "https://example.com/feed.xml");
    assert.ok(f);
    assert.equal(f.title, "Tom & Jerry’s Show");
    assert.equal(f.author, "Tom");
    assert.equal(f.description, "A much longer summary of the show — with entities.");
    assert.equal(f.image, "https://example.com/art.jpg");
    assert.equal(f.kind, "serial");
    assert.equal(f.episodes.length, 2);
    const e = f.episodes[0];
    assert.equal(e.title, 'Episode 2: "Quotes" <b>');
    assert.equal(e.guid, "ep-2");
    assert.equal(e.published, Date.parse("2026-12-02T21:00:00Z"));
    assert.equal(e.url, "https://example.com/audio/2.mp3", "relative to the feed");
    assert.equal(e.size, 12345);
    assert.equal(e.duration, 3723);
    assert.equal(e.image, "https://example.com/ep2.jpg");
    assert.equal(e.notes, "<p>Full <b>notes</b> & more</p>", "the longest of the notes");
    assert.deepEqual([e.season, e.episode], [1, 2]);
    assert.equal(f.episodes[1].url, "", "no enclosure: no audio");
  });

  test("Atom feeds with enclosure links", () => {
    const f = parseFeed(`<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom cast</title><author><name>Ann</name></author><logo>https://a/logo.png</logo>
      <entry><id>urn:1</id><title>One</title><published>2026-12-01T00:00:00Z</published><link rel="alternate" href="https://a/1"/><link rel="enclosure" href="https://a/1.m4a" type="audio/mp4" length="99"/><summary>Hi</summary></entry></feed>`);
    assert.ok(f);
    assert.equal(f.title, "Atom cast");
    assert.equal(f.author, "Ann");
    assert.equal(f.image, "https://a/logo.png");
    assert.equal(f.episodes[0].url, "https://a/1.m4a");
    assert.equal(f.episodes[0].link, "https://a/1");
    assert.equal(f.episodes[0].published, Date.parse("2026-12-01T00:00:00Z"));
  });

  test("broken XML keeps what it can; not a feed is null", () => {
    assert.equal(parseFeed("<html><body>Not found</body></html>"), null);
    assert.equal(parseFeed(""), null);
    const f = parseFeed(`<rss><channel><title>Bad & broken</title><item><title>One</b></title><enclosure url="https://x/1.mp3"/></item><item><title>Two`);
    assert.ok(f);
    assert.equal(f.title, "Bad & broken");
    assert.equal(f.episodes[0].title, "One");
    assert.equal(f.episodes[0].url, "https://x/1.mp3");
    assert.equal(f.episodes.length, 2);
    // Attributes with ">" inside quotes, single quotes, no quotes.
    const x = parseXml(`<a b='1>2' c=3 d="x &amp; y"/>`);
    assert.deepEqual(x.attrs, { b: "1>2", c: "3", d: "x & y" });
  });

  test('a "<" that never closes is text, and a feed full of them is read in a moment (it took 10 s for 156 KB)', () => {
    // Lone "<" in text, and a tag cut off at the end of the file.
    const x = parseXml(`<a><t>1 < 2 &amp; 3 <</t><u>x <b y="1`);
    assert.equal(x.children[0].text, "1 < 2 & 3 <");
    assert.equal(x.children[1].text, 'x <b y="1', "a cut-off tag is kept as the text it was");
    assert.equal(x.children[1].children.length, 0);
    assert.equal(parseXml("<a>x <").text, "x <");
    assert.equal(parseXml("<a><>y</a>").text, "<>y");

    // Each of these made the reader look from every "<" to the end of the file (or down the whole stack).
    const timed = (what: string, src: string, check: (root: ReturnType<typeof parseXml>) => void) => {
      const t = performance.now();
      const root = parseXml(src);
      const ms = performance.now() - t;
      check(root);
      // A linear read is a few ms; the bound is loose for a busy or slow machine (a Pi), and far under the old seconds.
      assert.ok(ms < 1500, `${what} (${Math.round(src.length / 1024)} KB): ${Math.round(ms)} ms`);
    };
    timed('lone "<"', "<rss><channel><title>" + "< ".repeat(80_000), (r) => assert.equal(r.children[0].children[0].text.length, 160_000));
    timed('"<" with a quote after it', "<rss><channel><title>" + '< " '.repeat(40_000) + ">", (r) => assert.equal(r.name, "rss"));
    timed("tags that never close", "<rss><channel>" + "<a ".repeat(60_000), (r) => assert.equal(r.children[0].text.length, 180_000));
    timed("end tags with nothing to close, deep inside", "<rss>" + "<a>".repeat(30_000) + "</b>".repeat(30_000), (r) => assert.equal(r.name, "rss"));
    timed("end tags closing from deep inside", "<rss>" + "<a><b>".repeat(20_000) + "</a>".repeat(20_000), (r) => assert.equal(r.children.length, 1));
    const f = parseFeed("<rss><channel><title>Still read</title><item><title>One</title><enclosure url='https://x/1.mp3'/></item>" + "< ".repeat(80_000));
    assert.equal(f?.title, "Still read");
    assert.equal(f?.episodes.length, 1);
  });

  test("durations and encodings", () => {
    assert.equal(parseDuration("3723"), 3723);
    assert.equal(parseDuration("62:03"), 3723);
    assert.equal(parseDuration("1:02:03"), 3723);
    assert.equal(parseDuration("1234.6"), 1235);
    assert.equal(parseDuration("soon"), null);
    assert.equal(parseDuration(""), null);
    const latin1 = Buffer.concat([Buffer.from('<?xml version="1.0" encoding="ISO-8859-1"?><rss><channel><title>Caf'), Buffer.from([0xe9]), Buffer.from("</title></channel></rss>")]);
    assert.equal(parseFeed(decodeXml(latin1))?.title, "Café");
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("<rss><channel><title>Tūī</title></channel></rss>")]);
    assert.equal(parseFeed(decodeXml(bom))?.title, "Tūī");
  });

  test("OPML: nested outlines read, each feed once; written back", () => {
    const opml = `<?xml version="1.0"?><opml version="1.0"><head><title>x</title></head><body>
      <outline text="feeds"><outline type="rss" text="One" xmlUrl="https://a/1.xml"/><outline text="Two &amp; Co" xmlUrl="https://a/2.xml"/></outline>
      <outline type="rss" title="One again" xmlUrl="https://a/1.xml"/><outline text="Just a folder"/></body></opml>`;
    assert.deepEqual(parseOpml(opml), [
      { url: "https://a/1.xml", title: "One" },
      { url: "https://a/2.xml", title: "Two & Co" },
    ]);
    const back = buildOpml([{ url: "https://a/1.xml?x=1&y=2", title: 'A "quoted" & <odd> name' }]);
    assert.deepEqual(parseOpml(back), [{ url: "https://a/1.xml?x=1&y=2", title: 'A "quoted" & <odd> name' }]);
  });

  test("addresses: feed URLs, Apple pages, sized pictures, plain-text summaries", () => {
    assert.equal(normalizeFeedUrl("feed://example.com/rss"), "https://example.com/rss");
    assert.equal(normalizeFeedUrl("example.com/podcast.xml"), "https://example.com/podcast.xml");
    assert.equal(normalizeFeedUrl("http://example.com/a#x"), "http://example.com/a");
    assert.equal(normalizeFeedUrl("javascript:alert(1)"), null);
    assert.equal(normalizeFeedUrl("not a url"), null);
    assert.equal(appleId("https://podcasts.apple.com/nz/podcast/the-daily/id1200361736?i=1"), 1200361736);
    assert.equal(appleId("https://example.com/id1200361736"), null);
    assert.equal(sizedArt("https://is1-ssl.mzstatic.com/image/thumb/a/b.jpg/600x600bb.jpg", 200), "https://is1-ssl.mzstatic.com/image/thumb/a/b.jpg/200x200bb.jpg");
    assert.equal(sizedArt("https://example.com/600x600bb.jpg", 200), "https://example.com/600x600bb.jpg");
    assert.equal(plainText("<p>Hello&nbsp;<b>there</b></p><script>bad()</script><p>Two</p>"), "Hello there Two");
    assert.equal(plainText("word ".repeat(100), 30).length <= 30, true);
  });
});

describe("podcasts: following, refreshing, downloads, the directory", () => {
  let fake: Fake;
  let dir: string;
  const dirs: string[] = [];
  before(async () => {
    fake = (await startFakePodcasts()) as Fake;
  });
  after(async () => {
    await fake.close();
  });

  const make = async (extra: Partial<ConstructorParameters<typeof Podcasts>[0]> = {}) => {
    dir = await tempDir("notes-podcasts-");
    dirs.push(dir);
    const p = new Podcasts({ dir, directory: fake.base, refreshEvery: 0, ...extra });
    await p.ready();
    return p;
  };

  test("follow from a feed address: episodes newest first, recent ones in the list; following twice is once", async () => {
    const changes: number[] = [];
    const p = await make({ onChange: (v) => changes.push(v) });
    const r = await p.subscribe(fake.feedUrl("kiwi"));
    assert.equal(r.subscribed, true);
    assert.equal(r.podcast.title, "Kiwi Birds Weekly");
    assert.equal(r.podcast.author, "Bird Club");
    assert.deepEqual(r.episodes.map((e) => e.title), ["The kererū", "The tūī", "The fantail"]);
    assert.equal(r.episodes[0].duration, 4);
    assert.equal(r.episodes[1].summary, "Two voice boxes & a white tuft.");
    assert.ok(changes.length > 0);
    await p.subscribe(fake.feedUrl("kiwi"));
    const l = p.list();
    assert.equal(l.podcasts.length, 1);
    assert.equal(l.episodes.length, 3);
    // Show notes come separately, as the feed had them.
    const n = await p.notes(r.episodes[0].id);
    assert.match(n.notes, /<b>Big<\/b>/);
    assert.equal(n.link, `${fake.base}/web/kiwi-3`);
    // Kept on disk: a new Podcasts reads them back.
    await p.stop();
    const again = new Podcasts({ dir, directory: fake.base, refreshEvery: 0 });
    await again.ready();
    assert.equal(again.list().podcasts[0].title, "Kiwi Birds Weekly");
    assert.equal(again.list().episodes.length, 3);
    assert.match((await again.notes(r.episodes[0].id)).notes, /Wood pigeons/);
    await again.stop();
  });

  test("looking at a podcast before following it; ids stay the same once followed", async () => {
    const p = await make();
    const look = await p.feed(fake.feedUrl("code"));
    assert.equal(look.subscribed, false);
    assert.equal(p.list().podcasts.length, 0);
    const followed = await p.subscribe(fake.feedUrl("code"));
    assert.deepEqual(followed.episodes.map((e) => e.id), look.episodes.map((e) => e.id));
    await assert.rejects(p.subscribe("https://127.0.0.1:1/nothing.xml"), /reach|answered/);
    await assert.rejects(p.subscribe("not a feed"), /isn't a podcast feed/);
    await p.stop();
  });

  test("refresh: unchanged feeds aren't read again (ETag); new episodes appear; auto-download takes new ones", async () => {
    const p = await make();
    await p.subscribe(fake.feedUrl("news"));
    await p.setAutoDownload(fake.feedUrl("news"), true);
    fake.hits.length = 0;
    // Nothing new (304): the feed's file is left as it is, not written again every hour.
    const feedFile = () => {
      const name = fs.readdirSync(`${dir}/feeds`).find((f) => f.endsWith(".json") && !f.endsWith(".notes.json"))!;
      return { text: fs.readFileSync(`${dir}/feeds/${name}`, "utf8"), mtime: fs.statSync(`${dir}/feeds/${name}`).mtimeMs };
    };
    const kept = feedFile();
    const refreshedBefore = p.list().podcasts[0].refreshed;
    await new Promise((r) => setTimeout(r, 25));
    await p.refresh();
    assert.ok(fake.hits.includes("/feeds/news.xml"));
    assert.equal(p.list().episodes.length, 1, "304: nothing new");
    assert.deepEqual(feedFile(), kept, "an unchanged feed's file isn't rewritten");
    assert.ok(p.list().podcasts[0].refreshed > refreshedBefore, "the page still sees when it was last checked");
    const news = fake.podcasts.find((x) => x.key === "news")!;
    news.episodes.unshift({ guid: "news-2", title: "Friday", date: new Date().toISOString(), seconds: 2, notes: "More news." });
    try {
      await p.refresh();
      const l = p.list();
      assert.deepEqual(l.episodes.map((e) => e.title).sort(), ["Friday", "Thursday"]);
      await p.downloadsIdle();
      const fri = l.episodes.find((e) => e.title === "Friday")!;
      assert.ok(p.downloaded(fri.id), "the new episode downloaded by itself");
      assert.ok(!p.downloaded(l.episodes.find((e) => e.title === "Thursday")!.id), "older ones don't");
    } finally {
      news.episodes.shift();
    }
    await p.stop();
  });

  test("where you got to: kept, sent to other windows; played; the playlist keeps only known episodes", async () => {
    const sent: [string, EpisodeStateDto][] = [];
    const p = await make({ onProgress: (id, st) => sent.push([id, st]) });
    const { episodes } = await p.subscribe(fake.feedUrl("kiwi"));
    const [a, b, c] = episodes.map((e) => e.id);
    p.setProgress(a, { pos: 12.34, dur: 400 });
    assert.deepEqual(p.list().state[a], { ...p.list().state[a], pos: 12.3, dur: 400, played: false });
    assert.equal(sent.length, 1);
    p.setProgress(b, { played: true });
    assert.equal(p.list().state[b].played, true);
    p.markPlayed([a, b], false);
    assert.equal(p.list().state[a], undefined);
    assert.deepEqual(p.setQueue([c, a, c, "nope"]), [c, a]);
    assert.deepEqual(p.list().queue, [c, a]);
    await p.stop();
    const again = new Podcasts({ dir, refreshEvery: 0 });
    await again.ready();
    assert.deepEqual(again.list().queue, [c, a], "kept across restarts");
    await again.stop();
  });

  test("the list as JSON: a position save changes only its positions; an episode joins or leaves the list when it is started or finished", async () => {
    // A podcast with more episodes than the list shows of each (the latest 40).
    const code = fake.podcasts.find((x) => x.key === "code")!;
    const real = code.episodes.slice();
    for (let i = 0; i < 50; i++) code.episodes.push({ guid: `code-old-${i}`, title: `Old ${i}`, date: new Date(Date.UTC(2020, 0, 1 + i)).toISOString(), seconds: 2, notes: "An old one." });
    try {
      const p = await make();
      const { episodes } = await p.subscribe(fake.feedUrl("code"));
      assert.equal(episodes.length, 52);
      const same = () => assert.deepEqual(JSON.parse(p.listJson().body), JSON.parse(JSON.stringify(p.list())), "the JSON is the list");
      same();
      assert.equal(p.list().episodes.length, 40);
      const recent = episodes[0].id;
      const old = episodes[51].id;
      assert.equal(p.list().episodes.some((e) => e.id === old), false);

      // Playing a listed episode: its position, a new version, the same body object until then.
      const v1 = p.listJson();
      assert.equal(p.listJson(), v1, "made once per version");
      p.setProgress(recent, { pos: 30, dur: 100 });
      assert.ok(p.listJson().version > v1.version);
      assert.equal(JSON.parse(p.listJson().body).state[recent].pos, 30);
      same();
      // Starting one that wasn't listed puts it in the list; finishing it takes it out again.
      p.setProgress(old, { pos: 5, dur: 100 });
      assert.equal(JSON.parse(p.listJson().body).episodes.some((e: { id: string }) => e.id === old), true, "a started episode is listed");
      same();
      p.setProgress(old, { pos: 6 });
      same();
      p.setProgress(old, { played: true });
      assert.equal(JSON.parse(p.listJson().body).episodes.some((e: { id: string }) => e.id === old), false, "a finished one leaves");
      same();
      // Everything else that changes the list still shows.
      p.setQueue([old]);
      same();
      assert.deepEqual(JSON.parse(p.listJson().body).queue, [old]);
      p.markPlayed([recent], true);
      same();
      await p.unsubscribe(fake.feedUrl("code"));
      same();
      assert.equal(JSON.parse(p.listJson().body).podcasts.length, 0);
      await p.stop();
    } finally {
      code.episodes.length = 0;
      code.episodes.push(...real);
    }
  });

  test("downloads: the file arrives, progress is told, it plays from disk, and survives unfollowing until deleted", async () => {
    const progress: number[] = [];
    const p = await make({ onDownload: (_id, got) => progress.push(got) });
    const { episodes } = await p.subscribe(fake.feedUrl("kiwi"));
    const ep = episodes[0];
    await p.download(ep.id);
    assert.equal(p.list().downloads[ep.id]?.done, false, "under way");
    await p.downloadsIdle();
    const d = p.downloaded(ep.id);
    assert.ok(d);
    assert.equal(d.type, "audio/wav");
    assert.equal(fs.statSync(d.file).size, 44 + 8000 * 4);
    assert.ok(progress.length >= 1);
    assert.equal(p.list().downloads[ep.id].done, true);
    await p.unsubscribe(fake.feedUrl("kiwi"));
    const l = p.list();
    assert.equal(l.podcasts.length, 0);
    assert.deepEqual(l.episodes.map((e) => e.id), [ep.id], "a downloaded episode is still there");
    await p.deleteDownload(ep.id);
    assert.equal(p.downloaded(ep.id), null);
    assert.equal(fs.existsSync(d.file), false);
    // A download that fails says why.
    const look = await p.feed(fake.feedUrl("code"));
    const bad = look.episodes[0];
    const saved = fake.podcasts.find((x) => x.key === "code")!.episodes[0].guid;
    fake.podcasts.find((x) => x.key === "code")!.episodes[0].guid = "gone";
    try {
      await p.download(bad.id);
      await p.downloadsIdle();
      assert.match(p.list().downloads[bad.id]?.error ?? "", /404/);
    } finally {
      fake.podcasts.find((x) => x.key === "code")!.episodes[0].guid = saved;
    }
    await p.stop();
  });

  test("the directory: search, charts by genre (through lookup), Apple page addresses; pictures only when handed out", async () => {
    const p = await make();
    const found = await p.search("kiwi", "nz");
    assert.deepEqual(found.map((x) => x.title), ["Kiwi Birds Weekly"]);
    assert.equal(found[0].feedUrl, fake.feedUrl("kiwi"));
    assert.ok(fake.hits.some((h) => h.startsWith("/search?") && h.includes("country=nz")));
    const top = await p.top(null, "nz");
    assert.equal(top.length, 3);
    const tech = await p.top(1318, "nz");
    assert.deepEqual(tech.map((x) => x.title), ["Code Talk"]);
    fake.hits.length = 0;
    await p.top(1318, "nz");
    assert.equal(fake.hits.length, 0, "charts are kept a while");
    // An Apple Podcasts page address follows the podcast it's for.
    const viaApple = await p.subscribe("https://podcasts.apple.com/nz/podcast/code-talk/id9000002");
    assert.equal(viaApple.podcast.url, fake.feedUrl("code"));
    // Pictures: ones handed out come through (and are cached); any other address is refused.
    const art = await p.art(found[0].image);
    assert.equal(art.mime, "image/png");
    fake.hits.length = 0;
    await p.art(found[0].image);
    assert.equal(fake.hits.length, 0, "cached");
    await assert.rejects(p.art("http://127.0.0.1:1/secret"), /Unknown picture/);
    await p.stop();
  });

  test("OPML: import follows each new feed (read in the background), export lists them", async () => {
    const p = await make();
    await p.subscribe(fake.feedUrl("kiwi"));
    const r = await p.importOpml(buildOpml([{ url: fake.feedUrl("kiwi"), title: "Kiwi" }, { url: fake.feedUrl("code"), title: "Code Talk" }]));
    assert.deepEqual(r, { added: 1, already: 1 });
    await p.refresh();
    const l = p.list();
    assert.deepEqual(l.podcasts.map((x) => x.title), ["Kiwi Birds Weekly", "Code Talk"]);
    assert.equal(l.episodes.length, 5);
    assert.deepEqual(parseOpml(p.exportOpml()).map((f) => f.url), [fake.feedUrl("kiwi"), fake.feedUrl("code")]);
    await assert.rejects(p.importOpml("<opml><body/></opml>"), /No podcasts found/);
    await p.stop();
  });

  test("stop() during a background refresh: the read is cancelled and nothing is written after it", async () => {
    // A slow feed server: the refresh the import starts is still reading when stop() comes, and the feed arrives just after.
    const body = await (await fetch(fake.feedUrl("kiwi"))).text();
    let asked = 0;
    let answer: () => void = () => undefined;
    const slow = (_url: string, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        asked++;
        answer = () => resolve(new Response(body, { headers: { "Content-Type": "application/rss+xml" } }));
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
    const p = await make({ fetch: slow });
    await p.importOpml(buildOpml([{ url: "https://example.com/slow.xml", title: "Slow" }]));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(asked, 1, "the background refresh is reading");
    const stopping = p.stop();
    answer();
    await stopping;
    await new Promise((r) => setTimeout(r, 100));
    // It used to write the feed after stop() returned (in the HTTP test, into a folder already deleted).
    assert.ok(!fs.existsSync(`${dir}/feeds`) || fs.readdirSync(`${dir}/feeds`).length === 0, "no feed written after stop");
  });

  test("a feed that can't be read keeps its last episodes and says why", async () => {
    const p = await make();
    await p.subscribe(fake.feedUrl("code"));
    const all = fake.podcasts as { key: string }[];
    const i = all.findIndex((x) => x.key === "code");
    const [gone] = all.splice(i, 1);
    try {
      await p.refresh();
      const pod = p.list().podcasts[0];
      assert.match(pod.error ?? "", /isn't there any more/);
      assert.equal(p.list().episodes.length, 2);
    } finally {
      all.splice(i, 0, gone);
    }
    await p.refresh();
    assert.equal(p.list().podcasts[0].error, null);
    await p.stop();
  });

  after(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });
});
