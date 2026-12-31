import assert from "node:assert/strict";
import test from "node:test";
import { buildSignals } from "../public/signals.js";
import { suggestions } from "../public/insights.js";
import { revisit } from "../public/capture.js";

const now = new Date(2026, 10, 18, 15).getTime();
function note(id, text, days = 0) {
  return { id, text, local: true, createdAt: new Date(now - 86_400_000 * days).toISOString() };
}

test("a muted subject supersedes another relevant phrase without hiding substrings", () => {
  const notes = [note("a", "Basics of ceramics")];
  const items = ["Art and ceramics", "Cartography and ceramics"].map((title, id) =>
    ({ title, url: "https://example.org/" + id, excerpt: "Workshop notes" }));
  const feed = suggestions(buildSignals(notes), notes, items, ["art"], ["Art"]);
  assert.deepEqual(feed.map(row => row.item.title), ["Cartography and ceramics"]);
});

test("notes contribute at most once, and multiple notes on one day do not inflate days", () => {
  const index = buildSignals([
    note("one", "素描\n#写生 #写生"),
    note("two", "街景 #写生。"),
    note("copy", "  街景   #写生 \n", 1),
    note("three", "水墨 #写生", 2),
    { ...note("four", "水彩 #写生", 3), local: false },
    { ...note("five", "共享 #写生", 4), libraryId: "peer" },
    note("one", "再次同步 #写生", 5),
  ], now);
  assert.deepEqual(index.topics, [{ label: "#写生", ids: ["one", "two", "three"], explicit: true, days: 2 }]);
  assert.deepEqual(index.related("copy"), []);
  assert.deepEqual(index.related("four"), []);
  assert.deepEqual(index.related("five"), []);
});

test("compound terms link different notes without a tag, with a readable explanation", () => {
  const index = buildSignals([
    note("a", "深夜街头摄影，快门速度怎么选"),
    note("b", "街头摄影需要人像授权吗", 1),
    note("c", "Chromatic harmonica chord sheets", 1),
    note("d", "Picking a chromatic harmonica", 2),
  ], now);
  assert.deepEqual(index.related("a"), [{ id: "b", reason: "街头摄影" }]);
  assert.deepEqual(index.related("c"), [{ id: "d", reason: "Chromatic harmonica" }]);
  assert.ok(index.topics.some(t => t.label === "街头摄影" && !t.explicit && t.days === 2));
  assert.equal(index.topics.length, 2);
});

test("read-only discovery can match an explicit interest to an untagged external title", () => {
  const index = buildSignals([note("a", "准备试拍 #偏振镜"), note("b", "volcanology")], now);
  const before = structuredClone(index.topics);
  assert.deepEqual(index.match("如何选择偏振镜"), [{ id: "a", reason: "偏振镜" }]);
  assert.deepEqual(index.match("Volcanology field guide"), [{ id: "b", reason: "volcanology" }]);
  assert.deepEqual(index.match("A travel guide #hiking"), []);
  assert.deepEqual(index.match("A travel guide #hiking"), []);
  assert.deepEqual(index.match("Don't remember my preferences about volcanology"), []);
  assert.deepEqual(index.topics, before);
  assert.deepEqual(index.related("a"), []);
});

test("literal links outrank tags, which outrank inferred terms; host and URL text alone never match", () => {
  const index = buildSignals([
    note("a", "微距摄影 #野花 https://example.org/popular/29?ref=1"),
    note("b", "微距摄影和闪光灯"),
    note("c", "山顶烂漫 #野花"),
    note("d", "露水 https://example.org/popular/29?ref=1"),
    note("e", "红茶 https://example.org/popular/29?ref=2"),
    note("f", "https://example.org/popular/34"),
    note("g", "野外微距摄影"),
  ]);
  assert.deepEqual(index.related("a").map(x => x.reason), ["link", "#野花", "微距摄影"]);
  assert.deepEqual(index.related("e"), []);
  assert.deepEqual(index.match("https://example.org/new"), []);
  assert.ok(!JSON.stringify(index.topics).includes("example.org"));
});

test("repeated layout separators never contribute adjacent words or override whole-record vetoes", () => {
  const passage = "Sediment samples and microfossils in ancient estuaries.\n".repeat(10);
  const divider = "Metagenomics\nAlpha @ Sigma\nZeolites\n";
  const record = passage + divider.repeat(2);
  const index = buildSignals([note("a", record)]);
  assert.equal(index.match("Microfossils").length, 1);
  for (const query of ["Zeolites", "Metagenomics", "Sigma", "Alpha"]) assert.deepEqual(index.match(query), []);
  for (const blocked of ["不想保存", "private", "contact@example.org", "first @ mail.net", "passcode"]) {
    const protectedIndex = buildSignals([note("a", record.replace("Alpha", blocked))]);
    assert.deepEqual(protectedIndex.match("Microfossils"), []);
  }
});

test("long passages require corroboration without disqualifying a concise note", () => {
  const long = "Sculpture " + "studies of form and meaning. ".repeat(30);
  const other = "Sculpture " + "technique, stone and bronze. ".repeat(30);
  const index = buildSignals([note("long", long), note("tag", "Sculpture")]);
  assert.deepEqual(index.match(other).map(row => row.id), ["tag"]);
  assert.equal(index.match("Sculpture").length, 2);
});

test("no credentials, protected material, or opt-outs in topics, recommendations or match results", () => {
  const unsafe = [
    "不要记住", "保密", "病历", "联系电话 138 1234 5678", "私钥", "private memo", "passcode",
    "https://user:password@example.org", "https://example.org/p?access_token=abc",
    "foo@example.org", "验证码", "身份证", "do not share",
  ];
  const index = buildSignals(unsafe.map((part, i) => note(String(i), "#绘画 palette " + part)));
  assert.deepEqual(index.topics, []);
  assert.deepEqual(index.match("palette #绘画"), []);
  assert.deepEqual(index.related("0"), []);
});

test("unrelated notes sharing a publishing template, a short word or a publisher stay separate", () => {
  const phrases = [
    "打开小红书，查看这篇笔记。花卉护理", "打开小红书，查看这篇笔记。车轮更换",
    "今天分享一个视频：春天出游", "来自知乎的文章：春天要怎样防潮",
    "An illustrated guide to typography", "An illustrated guide to glaciers",
  ];
  const index = buildSignals(phrases.map((text, i) => note(String(i), text, i)));
  assert.deepEqual(index.topics, []);
  for (const id of phrases.keys()) assert.deepEqual(index.related(String(id)), []);
});

test("snapshot, link and query budgets are bounded even with long notes or malformed entries", () => {
  const input = [null, note("first", "#冰岛 " + "画".repeat(2048) + " #远行"),
    ...Array.from({length: 198}, (_, i) => note("gap" + i, " ")), note("last", "傍晚 #冰岛")];
  const index = buildSignals(input);
  assert.deepEqual(index.topics.map(t => t.ids), [["first"]]);
  assert.deepEqual(index.match(" ".repeat(2048) + "#冰岛"), []);
  assert.deepEqual(index.match("https://example.org/r ".repeat(10) + "#冰岛"), []);
  assert.deepEqual(index.match(undefined), []);
  assert.deepEqual(index.related("last"), []);
});

test("untagged reading sample recovers more pairs than the explicit-only baseline", t => {
  const pairs = [
    ["民谣里经常用到曼陀林", "意大利的曼陀林调音技巧"],
    ["温室里培育蝴蝶兰", "蝴蝶兰在水苔里的生长状况"],
    ["Narrative polyphony in nineteenth century novels", "Modern polyphony and voice"],
    ["A visit to the observatory", "Observatory hours for summer"],
    ["青苔和落叶 #城市", "桥下速写 #城市"],
    ["探戈 https://example.org/dance", "旋转步 https://example.org/dance"],
  ];
  const distractors = ["https://example.org/other", "关于原子核的文章", "网页收藏记录"];
  const notes = [...pairs.flat(), ...distractors].map((s, i) => note(String(i), s, i));
  const index = buildSignals(notes, now);
  let before = 0, after = 0, wrong = 0;
  notes.forEach((n, i) => {
    const partner = i < pairs.length * 2 ? String(i ^ 1) : undefined;
    if (revisit(notes, n).some(m => m.note.id === partner)) before++;
    for (const hit of index.related(n.id)) hit.id === partner ? after++ : wrong++;
  });
  t.diagnostic(JSON.stringify({ before, after, wrong, directions: pairs.length * 2 }));
  assert.ok(after > before);
  assert.equal(wrong, 0);
});

test("cross-day repetition cannot promote incidental short words or boilerplate into interests", () => {
  const index = buildSignals([
    note("1", "本周的计划：练习跳高"),
    note("2", "本周的计划：搜集松果", 1),
    note("3", "本周补货一批羊毛", 2),
    note("4", "假期旅行计划排满", 3),
  ], now);
  assert.deepEqual(index.topics, []);
  for (const id of ["1", "2", "3", "4"]) assert.deepEqual(index.related(id), []);
});

test("the same editorial lead is insufficient, but an independent mention can still match", () => {
  const index = buildSignals([
    note("a", "Quantum optics for photographers"),
    note("b", "Quantum optics for sailors", 1),
  ], now);
  assert.deepEqual(index.related("a"), []);
  assert.deepEqual(index.match("Quantum optics for designers"), []);
  assert.equal(index.match("Graduate seminar on quantum optics").length, 2);
});

test("mixed-language paired retrieval, counting every returned direction and unrelated decoys", t => {
  // Each pair shares a specific subject. A general word such as travel is
  // deliberately insufficient. Keep the known near misses in the score.
  const pairs = [
    ["珊瑚礁会随着海水升温褪色", "如何绘制珊瑚礁的剖面"],
    ["轻量级吊床的吊带宽度", "单人吊床能否靠墙固定"],
    ["喜鹊筑巢时用到金属丝", "公园观鸟日记：喜鹊"],
    ["社团要做自动浇水系统", "哪款传感器适合自动浇水系统"],
    ["偏光片能让画面颜色消失吗", "液晶屏偏光片的原理"],
    ["制作柠檬挞的黄油用量", "柠檬挞蛋奶馅的配方"],
    ["雪山行走的冰爪抓力", "冬季攀登怎么保养冰爪"],
    ["碳纤维桨叶的刚性", "碳纤维公路车维修手册"],
    ["吹风机选择哪种风道", "想给开裂的吹风机换一个外壳"],
    ["古建筑保护与藻井纹样", "传统建筑的藻井和彩绘"],
    ["想了解音乐剧里的转场手法", "布景设计对于音乐剧的意义"],
    ["需要补充一段阐释浮世绘的文字", "江户时期浮世绘的版画制作"],
    ["Kubernetes 的滚动升级", "Kubernetes cluster troubleshooting"],
    ["Sandstone cliffs near the coast", "Observations on sandstone weathering"],
    ["Ear training for jazz piano", "Jazz piano improvisation for beginners"],
    ["Building an Arduino telescope mount", "Arduino libraries for amateur astronomy"],
    ["An experimental cold brew method", "Which beans make good cold brew?"],
    ["A parcel of wild daffodils", "Daffodils bloom early this year"],
    ["季节食谱 #节气", "小满的习俗 #节气"],
    ["双人赛录像 https://example.org/match/11", "裁判判决 https://example.org/match/11"],
  ];
  const decoys = [
    "上周的随笔：风筝放飞", "上周的随笔：旧街小巷",
    "顺便收下这份词汇表", "用少量淀粉勾芡",
    "https://example.org/match/22 网球", "https://example.org/match/23 跳水",
    "A handy reference for first aid", "A handy reference for city planning",
    "Travel maps of Kashmir", "Making a travel budget",
  ];
  const notes = [...pairs.flat(), ...decoys].map((s, i) => note(String(i), s, i));
  const index = buildSignals(notes, now);
  function score(retrieve) {
    let hits = 0, extra = 0;
    notes.forEach((entry, i) => {
      const partner = i < pairs.length * 2 ? String(i ^ 1) : undefined;
      for (const hit of retrieve(entry)) hit.id === partner ? hits++ : extra++;
    });
    return { hits, extra };
  }
  const before = score(entry => revisit(notes, entry).map(m => m.note));
  const after = score(entry => index.related(entry.id));
  t.diagnostic(JSON.stringify({ directions: pairs.length * 2, before, after }));
  // Dictionary boundaries may vary with the WebView/ICU release.
  assert.ok(after.hits >= pairs.length * 1.5);
  assert.ok(after.hits > before.hits);
  assert.ok(after.hits / (after.hits + after.extra) >= 0.85);
});
