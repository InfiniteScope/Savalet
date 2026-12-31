import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockSavaletdClient } from "@savalet/contracts";
import { MockLlmGateway } from "@savalet/llm-gateway";
import { createUserProfileService, parseInterestStatement } from "@savalet/profile-user";
import { fetchArxivAbstract, fetchArxivFeed, fetchBlogDocument } from "@savalet/web-tools";
import { Discovery, searchRecentPosts, parseBlogFeed, parseArxiv, parseRecent, interestWeights, suggestedTopics } from "./discovery.ts";
import { createSavaletServer, normalizeAppConfig } from "./index.ts";

const config = { enabled: true, timeout_ms: 4000, max_response_bytes: 524288, block_private_networks: true };
const legacySettings = { action: "settings", topics: ["强化学习", "Agent 工程"], daily: false };
const settings = { ...legacySettings, sources: ["arxiv"] };

const journalFeed = (body: string) => '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" ' +
  'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns="http://purl.org/rss/1.0/">' + body + '</rdf:RDF>';
const publication = (url: string, title = "遥感与农业", description = "稻田的光学反射") =>
  '<item><title><![CDATA[' + title + ']]></title><link>' + url + '</link><dc:creator>甲，乙</dc:creator>' +
  '<description><![CDATA[' + description + ']]></description><dc:source>测试期刊 2025 年第 1 期</dc:source></item>';

test("Chinese journals retain DOI provenance and readable text from multilingual RDF without cover pages", () => {
  const paper = "https://www.aas.net.cn/article/doi/10.16383/j.aas.c123";
  const feed = journalFeed(publication(paper + "?pageType=en", "遥感", "") +
    publication(paper + "?pageType=cn", "遥感与&amp;lt;i&amp;lt;AI&amp;lt;/i&amp;lt;",
      "甲，乙 &lt;p&gt;水稻&lt;/p&gt;&amp;lt;italic&amp;lt;T&amp;lt;/italic&amp;lt;变异监测") +
    publication(paper + "a", "2025 年 3 期目次") + publication(paper + "b", "封面") +
    publication(paper + "?next=bad") + publication(paper.replace("10.16383", "10.1111")) +
    publication(paper.replace("www.aas.net.cn", "www.aas.net.cn.example.org")));
  const rows = parseBlogFeed("aas", feed);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.blog?.url, paper);
  assert.equal(rows[0]?.title, "遥感与AI");
  assert.deepEqual(rows[0]?.authors, ["甲", "乙"]);
  assert.equal(rows[0]?.published, "2025");
  assert.match(rows[0]!.summary, /^水稻\s*T变异监测$/);
  assert.equal(rows[0]?.id, parseBlogFeed("aas", journalFeed(publication(paper.replace("aas.c", "aas.C"))))[0]?.id);
  assert.throws(() => parseBlogFeed("aas", "<html>" + publication(paper) + "</html>"));
});

test("new publishers allow only their own article formats, and feed-only sources never request HTML", async () => {
  const cases = {
    hplpb: "https://www.hplpb.com.cn/article/doi/10.11884/HPLPB202510.001",
    scau: "https://journal.scau.edu.cn/article/doi/10.7671/j.issn.1001-411X.123",
    scnu: "https://journal-s.scnu.edu.cn/article/id/a1111111-3333-4444-5555-666666666666",
    geophysics: "https://www.geophysics.cn/article/doi/10.12431/issn.2025.1",
    oschina: "https://www.oschina.net/news/123",
    sspai: "https://sspai.com/post/321",
    meituan: "https://tech.meituan.com/2025/01/02/Index-Test.html",
    zhangxinxu: "https://www.zhangxinxu.com/wordpress/2025/01/css-demo/",
  };
  let requests = 0;
  const blocked = { dns_lookup: async () => { requests++; return ["127.0.0.1"]; } };
  for (const key of Object.keys(cases) as (keyof typeof cases)[]) {
    const url = cases[key];
    const xml = "<rss><channel>" + publication(url) + publication(url.replace("https://", "https://name@")) +
      publication(url + "?key=foreign") + publication(url.replace(/\/[^/]+\/?$/, "/extra/file.pdf")) + "</channel></rss>";
    const rows = parseBlogFeed(key, xml);
    assert.deepEqual(rows.map(r => r.blog?.url), [url]);
    if (key !== "meituan" && key !== "zhangxinxu") {
      await assert.rejects(fetchBlogDocument(config, key, url, blocked), { code: "INVALID_URL" });
    }
    await assert.rejects(fetchBlogDocument(config, key, new URL("/admin/", url).href, blocked), { code: "INVALID_URL" });
  }
  assert.equal(requests, 0);
});

test("Chinese feeds are opt-in, bounded and locally matched, and survive failure, restart and unsubscribe", async t => {
  const dir = mkdtempSync(join(tmpdir(), "discovery-zh-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "discovery.json");
  const sources = ["aas", "sspai", "oschina", "meituan"];
  const calls: string[] = [];
  let inFlight = 0, peak = 0;
  const d = new Discovery(config, file, undefined, (cfg, source) => fetchBlogDocument(cfg, source, undefined, {
    dns_lookup: async () => ["8.8.8.8"],
    fetch_impl: async url => {
      calls.push(source);
      assert.doesNotMatch(String(url), /agriculture|soil/i);
      peak = Math.max(peak, ++inFlight);
      await new Promise(resolve => setTimeout(resolve, 1));
      inFlight--;
      if (source === "oschina") throw new Error("unavailable");
      const content = source === "aas"
        ? Array.from({ length: 40 }, (_, i) => publication("https://www.aas.net.cn/article/doi/10.16383/j.aas.c" + i)).join("")
        : source === "sspai" ? publication("https://sspai.com/post/53", "摄影技巧", "相机")
        : publication("https://tech.meituan.com/2025/01/02/dev.html", "配送调度", "机器人");
      return new Response(journalFeed(content), { headers: { "Content-Type": "application/rss+xml" } });
    },
  }));
  await d.refresh();
  assert.equal(calls.length, 0);
  assert.deepEqual(d.view().sources, []);
  assert.equal(d.update({ ...settings, sources: ["https://other.example.org"] }), false);
  const prefs = { ...settings, topics: ["农业 | agriculture", "光学", "摄影"], sources };
  assert.ok(d.update(prefs));
  await d.refresh();
  await d.refresh();
  assert.deepEqual(calls, sources);
  assert.equal(peak, 3);
  const v = d.view();
  assert.deepEqual(v.unavailable_sources, ["OSCHINA"]);
  assert.equal(v.papers.length, 41);
  assert.equal(v.other[0]?.blog?.source, "meituan");
  const paper = v.papers.find(p => p.blog?.source === "aas")!;
  assert.deepEqual(paper.matches, ["农业 | agriculture", "光学"]);
  assert.equal(await d.summarize(paper.id, new MockLlmGateway(), false), null);
  assert.equal(calls.length, 4);
  assert.ok(d.update({ action: "mark", id: paper.id, mark: "saved" }));
  assert.ok(d.update({ ...prefs, sources: ["sspai"] }));
  d.close();
  const restored = new Discovery(config, file);
  assert.deepEqual(restored.view().sources, ["sspai"]);
  const phone = restored.mobileDigest();
  assert.equal(phone.items.length, 1);
  assert.deepEqual(Object.keys(phone.items[0]!).sort(), ["excerpt", "published", "title", "url"]);
  assert.equal(phone.items[0]?.url, "https://sspai.com/post/53");
  const postId = restored.view().papers.find(p => p.blog?.source === "sspai")!.id;
  assert.ok(restored.update({ action: "mark", id: postId, mark: "hidden" }));
  assert.equal(restored.mobileDigest().items.length, 0);
  assert.ok(restored.update({ action: "mark", id: postId, mark: "none" }));
  assert.equal(restored.view().papers.find(p => p.id === paper.id)?.mark, "saved");
  assert.equal(restored.view().papers.length, 2);
  restored.close();
});

function entry(id: string, title: string) {
  return `<entry><id>http://arxiv.org/abs/${id}</id><title>${title}</title>
    <summary>Machine learning</summary><author><name>Example</name></author></entry>`;
}
const feed = '<feed xmlns="http://www.w3.org/2005/Atom">' +
  entry("2612.12341v1", "Reinforcement Learning for Agents") +
  entry("2612.12341v2", "Reinforcement Learning for Agents") +
  entry("2612.12342", "Language agents") + entry("2612.12343", "Other") + "</feed>";

test("feed accepts only arXiv ids, merges versions, rejects DTD and malformed sources", () => {
  assert.equal(parseArxiv(feed).length, 3);
  assert.throws(() => parseArxiv("<!DOCTYPE feed><feed/>"));
  assert.throws(() => parseArxiv("<html/>"));
  assert.throws(() => parseArxiv('<feed><entry><id>https://example.org/abs/2612.12345</id></entry></feed>'));
  assert.equal(parseRecent(`<dt><a href="/abs/2612.12345"></a></dt><dd>
    <div class="list-title mathjax"><span>Title:</span>Agents</div></dd>`)[0]?.title, "Agents");
});

test("interest suggestions exclude unreviewed, scoped and mined preferences", () => {
  const p = { origin: "explicit", scope: "global", category: "interest", status: "active", value: "强化学习" };
  assert.deepEqual(suggestedTopics([p, { ...p, status: "draft", value: "推理" },
    { ...p, scope: "private", value: "大模型" }, { ...p, origin: "inferred", value: "Agent 工程" }]), ["强化学习"]);
});

test("personal topics keep their meaning across disciplines, without seeding related technologies", () => {
  const personal = { origin: "explicit", scope: "global", category: "interest", status: "active" };
  const topics = ["网络文学", "陶瓷修复、推理小说", "我喜欢水彩画。", "Botany", "ＢＯＴＡＮＹ", "Coffee roasting"];
  assert.deepEqual(suggestedTopics(topics.map(value => ({ ...personal, value }))),
    ["网络文学", "陶瓷修复", "推理小说", "水彩画", "Botany", "Coffee roasting"]);
  const value = "我长期关注园艺、古典乐。";
  const confirmed = { ...personal, ...parseInterestStatement(value), origin: "inferred", evidence: { excerpt: value } };
  assert.deepEqual(suggestedTopics([confirmed]), ["园艺", "古典乐"]);
  assert.deepEqual(suggestedTopics([{ ...confirmed, evidence: { excerpt: "其他话题" } }, { ...confirmed, key: "mined" }]), []);
  const rejected = ["我不再关注园艺", "同事喜欢古典乐", "我关注哪些主题？", "客户说喜欢咖啡", "请你查一下风景摄影",
    "我的手机号是15555555555", "我最近在关注密码和密钥", "I am not interested in music", "陶艺，暂时不要推荐音乐"];
  assert.deepEqual(suggestedTopics(rejected.map(value => ({ ...personal, value }))), []);
  for (const text of ["我最近关注朋友喜欢的陶艺", "我最近关注手机号码15555555555", "我对谁说过这句话？"]) {
    assert.equal(parseInterestStatement(text), null, text);
  }
});

test("topic-only settings never subscribe, preserve choices and do not silently re-enable suggestions", async () => {
  let calls = 0;
  const d = new Discovery(config, undefined, async () => { calls++; return feed; });
  const topics = { action: "settings", topics: ["园艺"], daily: false };
  const interests = new Map([["水彩画", 3]]);
  assert.deepEqual(d.view(interests).sources, []);
  assert.deepEqual(d.view(interests).topics, []);
  assert.equal(d.update({ ...topics, daily: true }), false);
  assert.ok(d.update({ ...topics, blogs: false }));
  assert.deepEqual(d.view().sources, []);
  assert.ok(d.update({ ...topics, show_suggestions: false }));
  await d.refresh();
  assert.equal(calls, 0);
  assert.ok(d.update({ ...topics, sources: ["go"] }));
  assert.ok(d.update({ ...topics, topics: [] }));
  assert.deepEqual(d.view(interests).sources, ["go"]);
  assert.deepEqual(d.view(interests).suggestions, []);
  assert.ok(d.update({ ...topics, sources: [] }));
  await d.refresh();
  assert.equal(calls, 0);
  d.close();
});

test("pausing a source mid-refresh prevents extra fallback requests and stale daily counts", async () => {
  const pages: string[] = [];
  const d = new Discovery(config, undefined, async (_cfg, page) => { pages.push(page); return "<feed/>"; });
  assert.ok(d.update({ ...settings, daily: true }));
  const load = d.refresh();
  assert.ok(d.update({ ...settings, sources: [] }));
  await load;
  assert.deepEqual(pages, ["atom"]);
  assert.deepEqual(d.summary(), { daily: false, count: 0 });
  assert.equal(d.view().checked_at, null);
  assert.equal(d.view().issue, null);
  d.close();
});

test("owner chat → draft → review → local recap and Discovery, with no automatic subscription", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "memory-discovery-"));
  const env = { SAVALET_OWNER_TOKEN: "memory-test-owner" };
  const llm = new MockLlmGateway({ handler: () => ({ text: "这个方向里，你最想探索什么？" }) });
  const profile = createUserProfileService({ storage_path: join(cwd, "profile.json"), llm });
  let searches = 0;
  const ipc = createMockSavaletdClient();
  const app = await createSavaletServer({ cwd, env, llm, services: { profile_user: profile },
    ipc: { ...ipc, searchIndex: async args => { searches++; return ipc.searchIndex(args); } },
    config: normalizeAppConfig({ deployment: { mode: "local" }, storage: { data_dir: cwd },
      local_admin: { enabled: true }, workspaces: [] }, env) });
  t.after(async () => { await app.close(); rmSync(cwd, { recursive: true, force: true }); });
  const { port } = await app.listen(0, "127.0.0.1");
  const api = async (path: string, body?: object) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/${path}`, {
      headers: { authorization: "Bearer " + env.SAVALET_OWNER_TOKEN, "content-type": "application/json" },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    assert.equal(res.status, 200);
    return res.json();
  };
  const chat = (message: string) => api("chat", { message, permission_mode: "controlled_write" });
  const first = await chat("我最近在关注强化学习、Agent工程。");
  assert.equal(first.profile_hints?.[0]?.category, "interest");
  assert.equal(llm.callCount, 1);
  assert.deepEqual((await api("admin/discovery")).suggestions, []);
  assert.doesNotMatch((await chat("我最近在关注什么？")).answer.text, /强化学习/);
  await api("admin/profile/confirm", { entry_id: first.profile_hints[0].entry_id });
  assert.match((await chat("你记得我什么？")).answer.text, /近期关注.*强化学习/);
  assert.match((await chat("我对什么感兴趣？")).answer.text, /强化学习/);
  const discovered = await api("admin/discovery");
  assert.deepEqual(discovered.suggestions, ["强化学习", "Agent 工程"]);
  assert.deepEqual(discovered.topics, []);
  assert.equal(discovered.daily, false);
  const reads = t.mock.method(profile, "listEntries");
  const options = { action: "settings", topics: [], sources: [], daily: false };
  assert.deepEqual((await api("admin/discovery", { ...options, show_suggestions: false })).suggestions, []);
  assert.deepEqual((await api("admin/discovery")).suggestions, []);
  assert.equal(reads.mock.callCount(), 0);
  assert.deepEqual((await api("admin/discovery", { ...options, show_suggestions: true })).suggestions, discovered.suggestions);
  assert.equal(reads.mock.callCount(), 1);
  assert.deepEqual(reads.mock.calls[0]?.arguments[1], { scope: "global", status: "active" });
  reads.mock.restore();
  assert.match((await chat("请记住：我对上下文工程感兴趣。")).answer.text, /已记住/);
  assert.equal(llm.callCount, 1);
  assert.equal(searches, 0);
  assert.ok((await api("admin/discovery")).suggestions.includes("上下文工程"));
  await api("chat", { message: "记住：我对大模型感兴趣。", permission_mode: "read_only" });
  assert.ok(!(await api("admin/discovery")).suggestions.includes("大模型"));
  const basis = await chat("这些偏好是怎么来的？");
  assert.match(basis.answer.text, /草稿经确认/);
  assert.match(basis.answer.text, /主动保存/);
  assert.doesNotMatch(basis.answer.text, /大模型/);
  assert.equal(basis.answer.usage.model_calls, 0);
  const nickname = await chat("以后叫我小岚吧");
  assert.match(nickname.profile_hints[0].value, /称呼我为小岚$/);
  assert.doesNotMatch((await chat("你记得我什么？")).answer.text, /小岚/);
  await api("admin/profile/confirm", { entry_id: nickname.profile_hints[0].entry_id });
  const change = await chat("以后请叫我小林");
  assert.match((await chat("你记得我什么？")).answer.text, /小岚/);
  await api("admin/profile/confirm", { entry_id: change.profile_hints[0].entry_id });
  const updated = await chat("你记得我什么？");
  assert.match(updated.answer.text, /小林/);
  assert.doesNotMatch(updated.answer.text, /小岚/);
  assert.equal(llm.callCount, 3);
});

test("manual by default, coalesces refresh, preserves feedback across restart", async t => {
  const root = mkdtempSync(join(tmpdir(), "discover-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "discover.json");
  let calls = 0;
  const d = new Discovery(config, file, async () => { calls++; return feed; });
  d.start();
  assert.equal(d.update({ ...settings, daily: true, sources: [], topics: [] }), false);
  assert.ok(d.update(settings));
  assert.equal(calls, 0);
  await Promise.all([d.refresh(), d.refresh()]);
  assert.equal(calls, 1);
  assert.deepEqual(d.view().papers.map(p => p.id), ["2612.12341", "2612.12342"]);
  assert.equal(d.update({ action: "mark", id: "__proto__", mark: "saved" }), false);
  assert.ok(d.update({ action: "mark", id: "2612.12341", mark: "saved" }));
  d.close();
  const restored = new Discovery(config, file);
  assert.equal(restored.view().papers[0]?.mark, "saved");
  restored.close();
});

test("daily starts only when opted in and respects network switch and throttling", async () => {
  const d = new Discovery(config, undefined, async () => { throw Object.assign(new Error(), { status: 429 }); });
  assert.equal(d.update({ ...settings, daily: true }), true);
  await d.refresh();
  assert.equal(d.view().issue, "limited");
  d.close();
  const off = new Discovery({ ...config, enabled: false });
  assert.equal(off.update({ ...settings, daily: true }), false);
  assert.equal(off.view().issue, "disabled");
  await assert.rejects(fetchArxivFeed(config, "atom", { dns_lookup: async () => ["127.0.0.1"] }), { code: "PRIVATE_NETWORK_BLOCKED" });
});

test("editing a topic offline preserves an existing daily opt-in without starting a fetch", async t => {
  const root = mkdtempSync(join(tmpdir(), "digest-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "discovery.json");
  const original = new Discovery(config, file);
  assert.ok(original.update({ ...settings, daily: true }));
  original.close();
  let requests = 0;
  const offline = new Discovery({ ...config, enabled: false }, file, async () => { requests++; return ""; });
  assert.equal(offline.view().daily, true);
  assert.ok(offline.update({ ...settings, topics: ["旅行"], daily: true }));
  assert.equal(offline.summary().daily, false);
  offline.close();
  const restored = new Discovery(config, file);
  assert.equal(restored.view().daily, true);
  assert.deepEqual(restored.view().topics, ["旅行"]);
  restored.close();
  assert.equal(requests, 0);
});

test("daily digest checks once per local day, retains saved records on outage and never transmits interests", async t => {
  const root = mkdtempSync(join(tmpdir(), "digest-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "discovery.json");
  let requests = 0;
  const load = async (cfg: typeof config, page: "atom" | "ai" | "lg") => {
    requests++;
    return fetchArxivFeed(cfg, page, {
      dns_lookup: async () => ["8.8.8.8"],
      fetch_impl: async url => {
        assert.equal(String(url), "https://rss.arxiv.org/atom/cs.AI+cs.LG+cs.MA");
        return new Response(feed, { headers: { "Content-Type": "application/atom+xml" } });
      },
    });
  };
  const first = new Discovery(config, file, load);
  assert.ok(first.update({ ...settings, daily: true }));
  await first.refresh();
  assert.deepEqual(first.summary(), { daily: true, count: 2 });
  first.update({ action: "mark", id: "2612.12341", mark: "saved" });
  assert.equal(first.summary().count, 1);
  first.close();
  const second = new Discovery(config, file, load);
  second.start();
  await second.refresh();
  second.close();
  assert.equal(requests, 1);
  const stored = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...stored, checked_at: "2000-01-01T00:00:00Z" }));
  const offline = new Discovery(config, file, async () => { throw new Error("offline"); });
  offline.start();
  await offline.refresh();
  assert.equal(offline.view().issue, "unavailable");
  assert.equal(offline.view().papers[0]?.mark, "saved");
  offline.close();
});

test("discovery requires direct local owner, rejects forwarded, cross-origin and server requests", async t => {
  for (const mode of ["local", "server"]) {
    const cwd = mkdtempSync(join(tmpdir(), "discovery-api-"));
    const env = { SAVALET_OWNER_TOKEN: "discovery-test-owner" };
    const app = await createSavaletServer({ cwd, env, ipc: createMockSavaletdClient(),
      config: normalizeAppConfig({ deployment: { mode }, storage: { data_dir: cwd }, local_admin: { enabled: true } }, env) });
    t.after(async () => { await app.close(); rmSync(cwd, { recursive: true, force: true }); });
    const { port } = await app.listen(0, "127.0.0.1");
    const url = "http://127.0.0.1:" + port + "/api/admin/discovery";
    const headers = { authorization: "Bearer " + env.SAVALET_OWNER_TOKEN, "content-type": "application/json" };
    assert.equal((await fetch(url, { headers })).status, mode === "local" ? 200 : 403);
    assert.ok((await fetch(url)).status >= 400);
    assert.equal((await fetch(url, { headers: { ...headers, "x-real-ip": "127.0.0.1" } })).status, 403);
    assert.equal((await fetch(url, { method: "POST", headers: { ...headers, origin: "https://other.test" },
      body: JSON.stringify(settings) })).status, 403);
  }
});

const blogFeed = `<rss version="2.0"><channel>
  <item><title>Reinforcement learning for agents</title><link>https://huggingface.co/blog/agents</link>
  <description><![CDATA[<p>Offline RL for agents.</p>]]></description></item>
  <item><title>Invalid</title><link>https://huggingface.co.evil.example/blog/agents</link></item>
  <item><title>Private</title><link>http://127.0.0.1/blog/agents</link></item>
  <item><title>Other path</title><link>https://huggingface.co/user</link></item>
</channel></rss>`;

test("blogs only accept fixed public origins, with no redirects, entities or arbitrary targets", async () => {
  const items = parseBlogFeed("huggingface", blogFeed);
  assert.equal(items.length, 1);
  assert.equal(items[0].summary, "Offline RL for agents.");
  assert.throws(() => parseBlogFeed("huggingface", "<!DOCTYPE rss>" + blogFeed));
  assert.throws(() => parseBlogFeed("github", blogFeed));
  await assert.rejects(fetchBlogDocument(config, "github", "https://example.com/"), { code: "INVALID_URL" });
  await assert.rejects(fetchBlogDocument({ ...config, block_private_networks: false }, "github", undefined,
    { dns_lookup: async () => ["127.0.0.1"] }), { code: "PRIVATE_NETWORK_BLOCKED" });
  await assert.rejects(fetchBlogDocument(config, "cloudflare", undefined, {
    dns_lookup: async () => ["8.8.8.8"],
    fetch_impl: async () => new Response(null, { status: 302, headers: { Location: "https://example.com/" } }),
  }), { code: "INVALID_URL" });
});

test("subscription is opt-in, isolates source outages and summarizes a stored article on demand", async () => {
  let feeds = 0;
  let reads = 0;
  const discovery = new Discovery(config, undefined, async () => feed, async (cfg, source, article) => {
    if (!article) feeds++;
    if (source !== "huggingface") throw new Error("offline");
    return fetchBlogDocument(cfg, source, article, {
      dns_lookup: async () => ["8.8.8.8"],
      fetch_impl: async url => {
        if (!article) {
          assert.equal(String(url), "https://huggingface.co/blog/feed.xml");
          return new Response(blogFeed, { headers: { "Content-Type": "application/rss+xml" } });
        }
        reads++;
        assert.equal(String(url), "https://huggingface.co/blog/agents");
        const html = "<main><nav>PRIVATE_NAV</nav>" + "RL for models. ".repeat(1200)
          + '<div data-target="DiscussionEvents">COMMENTS</div><article>unrelated</article></main>';
        return new Response(html, { headers: { "Content-Type": "text/html" } });
      },
    });
  });
  discovery.update(settings);
  await discovery.refresh();
  assert.equal(feeds, 0);
  assert.equal(discovery.update({ ...settings, blogs: "true" }), false);
  discovery.update({ ...legacySettings, blogs: true });
  await discovery.refresh();
  assert.equal(feeds, 3);
  assert.deepEqual(discovery.view().unavailable_sources, ["Cloudflare", "GitHub"]);
  assert.equal(discovery.view().papers.length, 3);
  const article = discovery.view().papers.find(p => p.blog)!;
  assert.ok(article.blog);
  const gateway = new MockLlmGateway({ handler: () => ({ text: "## 结论" }) });
  assert.equal(await discovery.summarize("https://example.com", gateway, false), null);
  assert.equal(await discovery.summarize("2612.12341", gateway, false), null);
  assert.equal(reads, 0);
  const pending = discovery.summarize(article.id, gateway, false);
  await assert.rejects(discovery.summarize(article.id, gateway, false), /SUMMARY_BUSY/);
  assert.deepEqual(await pending, { body: "## 结论", partial: true });
  assert.equal(reads, 1);
  assert.equal(gateway.callCount, 1);
  const { envelope, options } = gateway.calls[0];
  assert.equal(options.tools, undefined);
  const data = JSON.parse(envelope.dynamic_suffix[0]);
  assert.match(data.text, /RL for models/);
  assert.doesNotMatch(data.text, /PRIVATE_NAV|COMMENTS|unrelated/);
  assert.equal(data.text.length, 16000);
  assert.deepEqual(Object.keys(data).sort(), ["text", "title"]);
  discovery.update({ action: "mark", id: article.id, mark: "saved" });
  discovery.update({ ...legacySettings, blogs: false });
  assert.equal(discovery.view().papers.find(p => p.blog)?.mark, "saved");
  discovery.close();
});

test("local Discovery ranking follows confirmed current interests and pins without changing subscriptions", async () => {
  const d = new Discovery(config, undefined, async () => "<feed>" +
    entry("2612.12341", "Reinforcement Learning") + entry("2612.12342", "Language agents") + "</feed>");
  assert.ok(d.update(settings));
  await d.refresh();
  const now = Date.parse("2026-12-01");
  const profile = ["我最近在研究强化学习。", "我长期关注Agent工程。"].map(text => ({
    ...parseInterestStatement(text)!, status: "active", origin: "inferred",
    evidence: { excerpt: text }, last_seen_at: new Date(now).toISOString(),
  })) as import("@savalet/contracts").UserProfileEntry[];
  const later = now + 30 * 86400000;
  assert.equal(d.view(interestWeights(profile, now)).papers[0]?.id, "2612.12341");
  assert.equal(interestWeights(profile, now + 15 * 86400000).get("强化学习"), 1.5);
  assert.deepEqual([...interestWeights(profile, later).keys()], ["Agent 工程"]);
  assert.equal(d.view(interestWeights(profile, later)).papers[0]?.id, "2612.12342");
  profile[0]!.pinned = true;
  assert.equal(d.view(interestWeights(profile, later)).papers[0]?.id, "2612.12341");
  assert.deepEqual(d.view().topics, settings.topics);
  assert.equal(d.view().daily, false);
});

test("public news fallback filters by topic and date and tolerates partial feed outages", async () => {
  let calls = 0;
  const load = async (_: unknown, source: string) => {
    calls++;
    if (source === "cloudflare") throw new Error("timeout");
    return { text: blogFeed.replace("<description>", "<pubDate>2026-03-12</pubDate><description>") };
  };
  assert.deepEqual(await searchRecentPosts(config, ["private note"], load), []);
  assert.equal(calls, 0);
  const topics = ["AI agent engineering", "recent news"];
  const result = await searchRecentPosts(config, topics, load, Date.parse("2026-03-15"));
  assert.equal(result.length, 1);
  assert.match(result[0]!.snippet, /2026-03-12/);
  assert.deepEqual(await searchRecentPosts(config, topics, load, Date.parse("2026-05-01")), []);
});

const hnFeed = '<rss><channel><item><title>Show HN: SQL and storage</title><link>https://example.org/engineering/storage</link>' +
  '<comments>https://news.ycombinator.com/item?id=4321</comments><description>Comments</description></item></channel></rss>';

test("ranking treats papers and stories alike and only weights interests in the chosen subscriptions", async () => {
  const d = new Discovery(config, undefined, async () => "<feed>" +
    entry("2612.12341", "Painting and botany") + entry("2612.12342", "Painting and music") + "</feed>",
    async (cfg, source) => fetchBlogDocument(cfg, source, undefined, {
      dns_lookup: async () => ["8.8.8.8"],
      fetch_impl: async () => new Response(hnFeed.replace("SQL and storage", "Painting")
        .replace("<comments>", "<pubDate>2026-01-01</pubDate><comments>"), { headers: { "Content-Type": "application/rss+xml" } }),
    }));
  assert.ok(d.update({ ...settings, sources: ["arxiv", "hackernews"], topics: ["Painting"] }));
  await d.refresh();
  const interests = new Map([["Botany", 3]]);
  assert.deepEqual(d.view(interests).papers.map(p => p.title), ["Show HN: Painting", "Painting and music", "Painting and botany"]);
  assert.ok(d.update({ ...settings, topics: ["植物学 | botany", "音乐 | music"] }));
  assert.equal(d.view(interests).papers[0]?.title, "Painting and botany");
  assert.ok(d.update({ ...settings, topics: ["植物学 | botany", "音乐 | music"], show_suggestions: false }));
  assert.equal(d.view(interests).papers[0]?.title, "Painting and music");
  d.close();
});

test("HN offers only external stories with a separate discussion, never a server-side article fetch", async () => {
  const [post] = parseBlogFeed("hackernews", hnFeed);
  assert.equal(post?.blog?.discussion_url, "https://news.ycombinator.com/item?id=4321");
  assert.equal(post?.summary, "");
  for (const domain of ["localhost", "192.168.1.12", "anything.local", "example.org:3333", "me@example.org", "news.ycombinator.com"]) {
    assert.throws(() => parseBlogFeed("hackernews", hnFeed.replace("example.org", domain)));
  }
  assert.throws(() => parseBlogFeed("hackernews", hnFeed.replace("news.ycombinator.com", "other.example.org")));
  await assert.rejects(fetchBlogDocument(config, "hackernews", "https://news.ycombinator.com/rss"), { code: "INVALID_URL" });
  const calls: string[] = [];
  const d = new Discovery(config, undefined, async () => { calls.push("paper"); return feed; }, async (cfg, source, article) => {
    calls.push(source);
    assert.equal(article, undefined);
    return fetchBlogDocument(cfg, source, undefined, {
      dns_lookup: async () => ["8.8.8.8"],
      fetch_impl: async url => {
        assert.equal(String(url), "https://news.ycombinator.com/rss");
        return new Response(hnFeed, { headers: { "Content-Type": "application/rss+xml" } });
      },
    });
  });
  const selections = { ...settings, topics: [], sources: ["hackernews"] };
  assert.equal(d.update({ ...selections, sources: ["file:///bad"] }), false);
  assert.equal(d.update({ ...selections, sources: ["__proto__"] }), false);
  assert.equal(d.update({ ...selections, topics: [" | "] }), false);
  assert.ok(d.update(selections));
  await d.refresh();
  assert.equal(d.view().papers.length, 1);
  const llm = new MockLlmGateway();
  assert.equal(await d.summarize(post!.id, llm, false), null);
  assert.equal(llm.callCount, 0);
  const translate = new MockLlmGateway({ handler: () => ({ text: JSON.stringify({ title: "SQL 和存储" }) }) });
  assert.deepEqual(await d.translate(post!.id, translate), { title: "Show HN: SQL 和存储", summary: "" });
  assert.equal(JSON.parse(translate.calls[0]!.envelope.dynamic_suffix[0]!).title, "SQL and storage");
  assert.ok(d.update({ ...selections, topics: ["Rust"] }));
  assert.deepEqual(d.view().papers, []);
  assert.equal(d.view().other[0]?.id, post!.id);
  assert.ok(d.update({ action: "mark", id: post!.id, mark: "saved" }));
  assert.ok(d.update({ ...selections, sources: [] }));
  await d.refresh();
  assert.equal(d.view().papers[0]?.mark, "saved");
  assert.deepEqual(calls, ["hackernews"]);
});

test("Atom feeds support alternate links and embedded excerpts and reject same-name hosts", () => {
  const atom = '<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Databases</title>' +
    '<link rel="self" href="https://go.dev/blog/feed.atom"/><link rel="alternate" href="https://go.dev/blog/db"/>' +
    '<published>2026-08-12T11:40:00Z</published><author><name>Jane Doe</name></author>' +
    '<content type="html">&lt;p&gt;Postgres and SQLite&lt;/p&gt;</content></entry></feed>';
  const [post] = parseBlogFeed("go", atom);
  assert.equal(post?.published, "2026-08-12");
  assert.equal(post?.blog?.url, "https://go.dev/blog/db");
  assert.deepEqual(post?.authors, ["Jane Doe"]);
  assert.equal(post?.summary, "Postgres and SQLite");
  assert.throws(() => parseBlogFeed("go", atom.replaceAll("go.dev", "go.dev.example.org")));
});

test("legacy blogs subscribe only to existing sources, saved aliases and cleared topics survive restart", async t => {
  const root = mkdtempSync(join(tmpdir(), "digest-sources-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "discovery.json");
  writeFileSync(file, JSON.stringify({ ...legacySettings, items: parseArxiv(feed), marks: {}, blogs: true }));
  const d = new Discovery(config, file);
  assert.deepEqual(d.view().sources, ["arxiv", "huggingface", "cloudflare", "github"]);
  assert.ok(d.update({ ...settings, topics: ["智能体 | Agents", "智能体 | agents"], sources: ["arxiv"], show_suggestions: false }));
  assert.deepEqual(d.view().topics, ["智能体 | agents"]);
  assert.equal(d.view().papers.length, 2);
  assert.deepEqual(d.view(new Map([["强化学习", 1]])).suggestions, []);
  assert.ok(d.update({ ...settings, topics: [], sources: ["arxiv"], show_suggestions: false }));
  const restored = new Discovery(config, file);
  assert.equal(restored.view().papers.length, 3);
  assert.equal(restored.view().show_suggestions, false);
  assert.deepEqual(restored.view().topics, []);
});

test("translation sends only a stored title and excerpt, reuses results and invalidates changed content", async t => {
  const root = mkdtempSync(join(tmpdir(), "digest-translation-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "discovery.json");
  const d = new Discovery(config, file, async () => feed);
  assert.equal(d.view().translation_mode, "local");
  assert.equal(d.update({ action: "translation_mode", mode: "unknown" }), false);
  assert.ok(d.update({ action: "translation_mode", mode: "llm" }));
  assert.equal(d.view().configured, false);
  d.update({ ...settings, topics: ["PRIVATE_INTEREST"] });
  await d.refresh();
  const id = "2612.12341";
  const result = { title: "智能体强化学习", summary: "机器学习" };
  const gateway = new MockLlmGateway({ handler: () => ({ text: JSON.stringify(result) }) });
  assert.equal(await d.translate("https://private.example.org", gateway), null);
  assert.equal(gateway.callCount, 0);
  const task = d.translate(id, gateway);
  assert.equal(d.isBusy(), true);
  await assert.rejects(d.translate(id, gateway), /TRANSLATION_BUSY/);
  assert.ok(d.update({ action: "mark", id, mark: "saved" }));
  assert.deepEqual(await task, result);
  assert.equal(d.isBusy(), false);
  const { envelope, options } = gateway.calls[0]!;
  assert.equal(options.tools, undefined);
  assert.deepEqual(JSON.parse(envelope.dynamic_suffix[0]!), { title: "Reinforcement Learning for Agents", summary: "Machine learning" });
  const stored = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...stored, checked_at: null }));
  const restored = new Discovery(config, file, async () => feed.replace("for Agents", "for Robots"));
  assert.equal(restored.view().translation_mode, "llm");
  assert.ok(restored.update({ action: "translation_mode", mode: "local" }));
  assert.deepEqual(restored.view().topics, ["PRIVATE_INTEREST"]);
  assert.equal(new Discovery(config, file).translationMode, "local");
  assert.equal(restored.view().papers[0]?.mark, "saved");
  assert.deepEqual(await restored.translate(id, gateway), result);
  assert.equal(gateway.callCount, 1);
  await restored.refresh();
  assert.equal(restored.view().papers[0]?.translation, undefined);
  const bad = new MockLlmGateway({ handler: () => ({ text: "unexpected content" }) });
  await assert.rejects(restored.translate(id, bad));
  assert.equal(restored.isBusy(), false);
  assert.equal(restored.view().papers[0]?.translation, undefined);
});

test("enabling a source during a refresh only schedules the additional feed, without refetching the others", async () => {
  const calls: string[] = [];
  const d = new Discovery(config, undefined, async () => { calls.push("arxiv"); return feed; }, (cfg, source) =>
    fetchBlogDocument(cfg, source, undefined, {
      dns_lookup: async () => ["8.8.8.8"],
      fetch_impl: async () => {
        calls.push(source);
        return new Response(hnFeed, { headers: { "Content-Type": "application/rss+xml" } });
      },
    }));
  d.update(settings);
  const pending = d.refresh();
  assert.ok(d.update({ ...settings, sources: ["arxiv", "hackernews"] }));
  await pending;
  await d.refresh();
  assert.deepEqual(calls, ["arxiv", "hackernews"]);
  assert.ok(d.view().other.find(p => p.blog?.source === "hackernews"));
});

test("a missing arXiv abstract is fetched by trusted cached id only, bound to the same paper and kept locally", async () => {
  const titles = feed.replaceAll("<summary>Machine learning</summary>", "");
  const d = new Discovery(config, undefined, async () => titles);
  d.update(settings);
  await d.refresh();
  const id = "2612.12341";
  let reads = 0;
  const load = (cfg: typeof config, paper: string) => fetchArxivAbstract(cfg, paper, {
    dns_lookup: async () => ["8.8.8.8"],
    fetch_impl: async url => {
      assert.equal(String(url), "https://arxiv.org/abs/" + paper);
      reads++;
      return new Response('<meta name="citation_arxiv_id" content="2612.12341" />' +
        '<meta name="citation_abstract" content="New learning &amp; reasoning"/>', { headers: { "Content-Type": "text/html" } });
    },
  });
  assert.equal(await d.abstract("2612.11111", load), null);
  assert.equal(await d.abstract("https://example.org/", load), null);
  await assert.rejects(fetchArxivAbstract(config, "../private"), { code: "INVALID_URL" });
  assert.equal(reads, 0);
  const gateway = new MockLlmGateway({ handler: () => ({ text: JSON.stringify({ title: "标题" }) }) });
  await d.translate(id, gateway);
  const first = d.abstract(id, load);
  await assert.rejects(d.abstract(id, load), /ABSTRACT_BUSY/);
  assert.equal(await first, "New learning & reasoning");
  assert.equal(d.view().papers.find(p => p.id === id)?.translation, undefined);
  assert.equal(await d.abstract(id, load), "New learning & reasoning");
  assert.equal(reads, 1);
  await assert.rejects(d.abstract("2612.12342", load), /ABSTRACT_UNAVAILABLE/);
  assert.equal(d.isBusy(), false);
  assert.equal(d.view().papers.find(p => p.id === "2612.12342")?.summary, "");
});
