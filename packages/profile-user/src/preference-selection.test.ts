import assert from "node:assert/strict";
import test from "node:test";
import type { UserProfileEntry } from "@savalet/contracts";
import { declinesTaskProfile, formatTaskBrief, selectTaskContext, selectTaskPreferences, type TaskProfileOptions } from "./task-profile.ts";
import { formatPromptProfileSnapshot } from "./formatter.ts";
import { createUserProfileService } from "./service.ts";
import { matchConditions } from "./semantic.ts";
import { preferenceCondition } from "./preference-condition.ts";

const time = "2026-01-01T00:00:00Z";
const current = "2026-02-02T00:00:00Z";
const task = (query: string, opts: Partial<TaskProfileOptions> = {}): TaskProfileOptions =>
  ({ user_id: "owner", scopes: ["global"], domain: null, query, ...opts });
function item(id: string, value: string, extra: Partial<UserProfileEntry> = {}): UserProfileEntry {
  return { user_id: "owner", entry_id: id, scope: "global", key: "routine_history_" + id, category: "workflow",
    status: "active", visibility: "owner-private", origin: "inferred", value, confidence: .8, created_at: time, updated_at: time,
    evidence: { source_session_id: "agent:source", excerpt: "private reason" }, ...extra };
}
const response = (id: string, text: string, props: Partial<UserProfileEntry> = {}) =>
  item(id, text, { category: "communication", key: id, ...props });
const ids = (entries: readonly UserProfileEntry[]) => entries.map(e => e.entry_id).sort();
const select = (items: UserProfileEntry[], query: string, options?: Partial<TaskProfileOptions>) =>
  ids(selectTaskPreferences(items, task(query, options)));
const endpoint = { model: "selection-local", url: "http://127.0.0.1:11434/v1/embeddings", dimensions: 2 };
const fakeEncoder = (score: (text: string) => number, captured: string[][] = []): typeof fetch =>
  async (_, init) => {
    const texts: string[] = JSON.parse(String(init?.body)).input;
    captured.push(texts);
    return Response.json({ embeddings: texts.map(text => {
      const value = score(text);
      return [value, Math.sqrt(1 - value * value)];
    }) });
  };

test("an emphatic request keeps its object and exclusions, while venting and reported words stay out", () => {
  const entries = [item("notice", "写通知时，先列日程，除非时间未定。"), item("photo", "拍人像时，先对焦眼睛。"),
    item("weekly", "写周报时，先列成果。"), item("board", "For a board bulletin, put the date first.")];
  for (const [neutral, emphatic, expected] of [
    ["我要拍人像。", "我要拍这该死的人像！", "photo"],
    ["请起草通知。", "写周报真他妈烦，请起草通知。", "notice"],
    ["请起草通知。", "别他妈写周报，帮我写通知。", "notice"],
    ["Draft a board bulletin.", "What the hell is going on? Draft a board bulletin.", "board"],
    ["帮我写周报。", "气死我了！帮我写周报！", "weekly"],
  ] as const) {
    assert.deepEqual(select(entries, neutral), [expected]);
    assert.deepEqual(select(entries, emphatic), [expected], emphatic);
  }
  for (const query of ["别他妈的写周报。", "你他妈别拍人像！", "别他妈用我的画像，写周报。",
    "时间未定好烦，请起草通知。", "烦死了，给我写通知，时间他妈的未定。", "时间他妈的未定好烦，请起草通知。",
    "我每次写周报时总是很烦。",
    "我他妈讨厌写周报。", "妈的，写周报累死了！", "我昨天写周报，真烦。", "把这句话翻译“妈的，帮我写周报”。",
    "I fucking hate writing a board bulletin.", "He said 'Fucking draft a board bulletin.'",
    "Don't fucking draft a board bulletin.", "Damn! I withdraw my preference for writing a board bulletin."]) {
    assert.deepEqual(select(entries, query), [], query);
  }
  assert.equal(declinesTaskProfile('Don\'t fucking use my profile. Translate "a notice".'), true);
  assert.equal(declinesTaskProfile("Don't fucking ignore my preferences. Draft a board bulletin."), false);
});

test("an opinion or an interjection in a saved choice cannot erase the task or its exceptions", () => {
  for (const value of [
    "烦死了！写日记时，标题用「晴天」开头。",
    "我特别讨厌废话，所以每次写日记时，先记天气。",
    "我写日记时特别讨厌表格。先写日期。",
    "我他妈写日记时，先写日期。",
    "写这该死的日记时，先写日期。",
    "写日记我他妈只想先看到时间。",
  ]) {
    const pref = response("daily", value);
    const before = structuredClone(pref);
    assert.deepEqual(select([pref], "请写一篇日记。"), ["daily"], value);
    for (const query of ["请起草一篇简报。", "帮我核对日记。", "阅读日记。"]) {
      assert.deepEqual(select([pref], query), [], value + query);
    }
    assert.deepEqual(pref, before);
  }
  const limited = response("exception", "见鬼！写日记时，先写天气，除非是旅行日记。");
  assert.deepEqual(select([limited], "写日记。"), ["exception"]);
  assert.deepEqual(select([limited], "写一篇旅行日记。"), []);
  const vents = ["写日记时，我超级烦。", "我最烦写日记了。", "烦死了！为什么我要写日记。",
    "When I write a journal, I'm so frustrated."].map((value, i) => response("mood" + i, value));
  for (const query of ["写日记。", "Write a journal.", "写一段简介。"]) assert.deepEqual(select(vents, query), []);
});

test("a direct dislike of an output field respects mandatory and omitted fields in both languages", () => {
  const journal = [
    response("zh", "我讨厌用表格。写日记时，先记录心情。"),
    response("en", "When I write a fucking journal, I fucking hate tables."),
    response("other", "Damn! When I write a memo, start with the subject."),
  ];
  assert.deepEqual(select(journal, "写日记，不用表格。"), ["zh"]);
  assert.deepEqual(select(journal, "写日记，加表格。"), []);
  assert.deepEqual(select(journal, "Write a journal without tables."), ["en"]);
  assert.deepEqual(select(journal, "Write a journal with tables."), []);
  assert.deepEqual(select(journal, "Draft a memo."), ["other"]);
});

test("an intensifier does not split a complete task label or undo the matched trigger", () => {
  const prefs = [
    response("choir", "我他妈排练合唱时，先练低音。", { label: "排练合唱" }),
    response("photo", "拍这该死的人像时，先对焦眼睛。", { label: "拍人像" }),
    response("letter", "When I write a damn letter, I use short sentences.", { label: "write a letter" }),
  ];
  assert.deepEqual(select(prefs, "明天排练合唱，帮我做计划。"), ["choir"]);
  assert.deepEqual(select(prefs, "我要拍人像。"), ["photo"]);
  assert.deepEqual(select(prefs, "我要拍风景。"), []);
  assert.deepEqual(select(prefs, "Please write a letter."), ["letter"]);
  assert.deepEqual(select(prefs, "Please review a letter."), []);
});

test("a meeting subtype can supply the event of the same document, with or without a classifier", async () => {
  const prefs = [
    response("invite", "写会议邀请函时，我特别讨厌铺垫。标题总是用「春雨」开头，紧接着写地点。"),
    response("book", "写书评时，标题用「黄昏」开头。"),
    response("summary", "写会议摘要时，先列出问题。"),
    response("team", "写部门会议邀请函时，标明负责人。"),
  ];
  const encoder = fakeEncoder(text => /一般对话|查找文件/u.test(text) ? 0 : 1);
  const ep = { ...endpoint, model: "qwen3-embedding:meeting-subtype" };
  for (const query of ["按平时的习惯整理南区研讨会邀请函，用最新资料，核对原件，不超过80字",
    "见鬼！按惯例整理夏季座谈会邀请函。", "请整理一份交流会邀请函。", "请起草秋季讨论会邀请函。"]) {
    assert.deepEqual(select(prefs, query), ["invite"], query);
    assert.deepEqual(ids((await selectTaskContext(prefs, task(query), ep, encoder)).entries), ["invite"], query);
  }
  assert.deepEqual(select(prefs, "按习惯整理研讨会摘要。"), ["summary"]);
  assert.deepEqual(select([response("specific", "写研讨会邀请函时，先给出日期。")], "请写会议邀请函。"), []);
  for (const query of ["按同事的习惯整理研讨会邀请函。", "按惯例整理这份研讨会邀请函。", "按惯例整理写好的座谈会邀请函。",
    "按惯例整理研讨会邀请函并归档。", "请核对研讨会邀请函。", "翻译研讨会邀请函。", "请写音乐会邀请函。",
    "不要使用我的习惯，整理一份研讨会邀请函。", "按惯例整理座谈会邀请函，这次不要标题。", "请整理邀请函。"]) {
    assert.deepEqual(select(prefs, query), [], query);
  }
});

test("writing a report and speaking to an audience have separate scopes", () => {
  const prefs = [item("report", "写报告时，附上原始记录。"), item("speech", "写演讲稿时，先问一个问题。"),
    item("talk", "做技术分享时，先做演示。")];
  assert.deepEqual(select(prefs, "帮我准备一份技术报告。"), ["report"]);
  assert.deepEqual(select(prefs, "真烦，帮我写一篇演讲稿。"), ["speech"]);
  assert.deepEqual(select(prefs, "写一篇演讲稿吧。"), ["speech"]);
  assert.deepEqual(select(prefs, "请为技术分享准备开场白。"), ["talk"]);
  assert.deepEqual(select(prefs, "写技术分享的演讲稿。"), ["speech", "talk"]);
  assert.deepEqual(select(prefs, "请写一份测试报告的说明。"), []);
  assert.deepEqual(select(prefs, "审阅报告。"), []);
});

test("a literal imperative can express a saved gerund but keeps its full object and audience", () => {
  const prefs = [item("window", "When measuring a window, include the frame."),
    item("door", "When measuring a door, note the handle height."),
    item("hedge", "When trimming a hedge, start with the sides."),
    item("tools", "When calibrating a thermometer for trainees, show each step.")];
  assert.deepEqual(select(prefs, "Measure this window and door."), ["door", "window"]);
  assert.deepEqual(select(prefs, "Please trim the hedge."), ["hedge"]);
  assert.deepEqual(select(prefs, "Measure the window with this ruler."), ["window"]);
  assert.deepEqual(select(prefs, "Calibrate this thermometer for trainees."), ["tools"]);
  for (const q of ["Calibrate this thermometer for instructors.", "Measure a window frame.",
    "I measured a window yesterday.", "Don't measure this window.", "How do I measure the window?",
    "Write an article about measuring windows."]) assert.deepEqual(select(prefs, q), [], q);
});

test("a product preference applies to its creation and not a reference to it", () => {
  const prefs = [item("notice", "I prefer shipping notices to include carrier names."),
    item("author", "When writing shipping notices, end with a tracking number."),
    item("guide", "写旅行指南时，附上地图。")];
  assert.deepEqual(select(prefs, "Draft a shipping notice."), ["author", "notice"]);
  assert.deepEqual(select(prefs, "Write a list of codes cited in these shipping notices."), []);
  assert.deepEqual(select(prefs, "Write a review of shipping notices."), []);
  assert.deepEqual(select(prefs, "用旅行指南里的地名写一篇游记。"), []);
  assert.equal(preferenceCondition(item("pair", "I prefer postcards to envelopes.")), undefined);
});

test("a route can refine a planned activity but its write-up has a different purpose", () => {
  const prefs = [item("plan", "When planning art walks, include a break."),
    item("write", "When writing up an art walk, mention the most popular exhibit.")];
  assert.deepEqual(select(prefs, "Plan an art walk through the old town."), ["plan"]);
  assert.deepEqual(select(prefs, "Write up the art walk."), ["write"]);
  assert.deepEqual(select(prefs, "Plan an art walking tour."), []);
});

test("only current requests bind a review, a new plan or work on an existing file", () => {
  const prefs = [item("teacher", "每回给老师写请假信时，先报姓名。"), item("contract", "审读采购合同时，先核对日期。"),
    item("show", "复盘演出时，先看灯光。"), item("plan", "制定排练计划时，留出休息时间。"),
    item("draft", "做演出提纲时，说明灯光。"), item("read", "When reviewing a recipe, verify quantities.")];
  assert.deepEqual(select(prefs, "给老师写一封请假信。"), ["teacher"]);
  assert.deepEqual(select(prefs, "给同学写请假信。"), []);
  assert.deepEqual(select(prefs, "请审阅采购合同。"), ["contract"]);
  assert.deepEqual(select(prefs, "请先复盘演出，再制定排练计划。"), ["plan", "show"]);
  assert.deepEqual(select(prefs, "请制定排练计划，复盘留到下周。"), ["plan"]);
  assert.deepEqual(select(prefs, "请先复盘演出，演出提纲晚些再做。"), ["show"]);
  const limited = item("private", "复盘演出时，列出观众反馈，除非是彩排。");
  assert.deepEqual(select([limited], "请先复盘演出，彩排材料晚些再看。"), []);
  assert.deepEqual(select(prefs, "请把演出提纲归档。"), []);
  assert.deepEqual(select(prefs, "Check how many times sugar appears in the recipe."), []);
});

test("a request for an explanation differs from an operation or an aggregate count", () => {
  const prefs = [item("explain", "讲解惯性时，用生活例子。"), item("answer", "回答客户咨询时，先说明进度。"),
    item("browser", "讲解浏览器历史时，先说明隐私。")];
  assert.deepEqual(select(prefs, "用简单的话说明惯性。"), ["explain"]);
  assert.deepEqual(select(prefs, "教我理解惯性的含义。"), ["explain"]);
  assert.deepEqual(select(prefs, "帮我回复客户咨询。"), ["answer"]);
  assert.deepEqual(select(prefs, "客户咨询一共有多少？"), []);
  assert.deepEqual(select(prefs, "如何删除浏览器历史？"), []);
});

test("a purpose can complete a compound noun but input attributes stay with the source", () => {
  const entries = [
    item("board", "For a board bulletin, put the date first."),
    item("council", "For a council bulletin, include a contact address."),
    item("hike", "In a hiking list, put water first."),
    item("private", "For a private memo, add an internal-only footer."),
  ];
  assert.deepEqual(select(entries, "Draft a bulletin for our board about road repairs."), ["board"]);
  assert.deepEqual(select(entries, "Write a bulletin for the council on fees."), ["council"]);
  assert.deepEqual(select(entries, "I need a list to use when hiking."), ["hike"]);
  for (const query of ["Review a bulletin for our board about road repairs.", "Where is my list to use when hiking?",
    "I need a list to use when planning a hiking trip.", "Turn a private recording into a memo."]) {
    assert.deepEqual(select(entries, query), [], query);
  }
});

test("bounded translation and proofreading require a commission on the same material", () => {
  const entries = [
    item("translate", "翻译地质简报时，使用国际单位。"),
    item("proofread", "校对展板说明时，保留署名。"),
    item("review", "审核展板说明时，标出缺项。"),
  ];
  assert.deepEqual(select(entries, "地质简报的第三页请翻译一下。"), ["translate"]);
  assert.deepEqual(select(entries, "请核对年度展板说明的标点。"), ["proofread"]);
  for (const query of ["请翻译这份关于地质简报的报道的前三页。", "请翻译地质简报的三张照片说明。", "上周他们翻译地质简报的第二节。",
    "别翻译地质简报的前两段。", "别核对年度展板说明的标点。", "请翻译展板说明的前两页。"]) {
    assert.deepEqual(select(entries, query), [], query);
  }
});

test("reversing the predicate and object preserves the task, not an incidental reference", () => {
  const entries = [item("copy", "誊清木雕草图时，添一个比例尺。"), item("topic", "文法讲解时，先拆例句。")];
  assert.deepEqual(select(entries, "请将木雕草图誊清一遍。"), ["copy"]);
  assert.deepEqual(select(entries, "给孩子讲讲文法。"), ["topic"]);
  for (const query of ["请将木雕草图拍照。", "请将木雕草图的说明誊清一遍。", "我在思考如何讲解文法。",
    "我昨天让同事讲解文法。", "翻译这段文法讲解。", "这次忽略我的偏好。请将木雕草图誊清一遍。"]) {
    assert.deepEqual(select(entries, query), [], query);
  }
});

test("a future deliverable can omit the verb but requests for existing text do not ask for a draft", () => {
  const entries = [item("budget", "写旅行预算时，说明所在国币种。")];
  assert.deepEqual(select(entries, "我需要下个月的旅行预算。"), ["budget"]);
  assert.deepEqual(select(entries, "我们想要下一年的旅行预算初稿。"), ["budget"]);
  for (const query of ["我需要上一期的旅行预算。", "我需要明年的旅行预算原文给我。",
    "我需要下个月的旅行预算吗？", "发一份去年旅行预算的原文给我看看。"]) {
    assert.deepEqual(select(entries, query), [], query);
  }
});

test("an accepted property follows the same object and field across personal decisions", async () => {
  const entries = [
    item("tip", "钢笔的笔尖我通常选细尖。", { key: "a", label: "钢笔 笔尖" }),
    item("barrel", "我一般选碳纤维。", { key: "b", label: "钢笔 · 笔杆" }),
    item("ballpoint", "圆珠笔，笔杆，软胶。", { key: "c", label: "圆珠笔 笔杆" }),
    item("case", "文具袋，拉链，黄铜。", { key: "d" }),
    item("flute", "我的陶笛音色，音色一直选清亮的。", { key: "e", label: "陶笛音色 音色" }),
  ];
  const calls: string[][] = [];
  for (const [query, id] of [
    ["换个工作室想添支钢笔。请按我的习惯决定笔尖。", "tip"],
    ["什么笔尖的钢笔我平时最喜欢？", "tip"],
    ["钢笔的笔杆选哪种？", "barrel"],
    ["我准备买圆珠笔，帮我选笔杆。", "ballpoint"],
    ["给我挑一下文具袋的拉链。", "case"],
    ["我偏好陶笛的什么音色？", "flute"],
  ] as const) {
    assert.deepEqual(select(entries, query), [id], query);
    const result = await selectTaskContext(entries, task(query), endpoint, fakeEncoder(() => 1, calls));
    assert.deepEqual(ids(result.entries), [id]);
  }
  for (const query of ["帮我买钢笔。", "钢笔的墨水应该选哪种？", "给同事买钢笔，笔尖怎么挑？",
    "请解释钢笔笔尖的工作原理。", "钢笔笔尖怎么选？只要格式。", "圆珠笔笔尖我平时选什么？",
    "我要用钢笔。圆珠笔的笔尖选哪种？", "别用我之前的要求。给我选钢笔笔杆。"]) {
    assert.deepEqual(select(entries, query), [], query);
  }
  assert.deepEqual(calls, []);
});

test("a noun starting like a verb and a named making activity can both bind personal details", () => {
  const entries = [
    item("board", "写字板纹样一直用青花。", { label: "写字板 · 纹样" }),
    item("reader", "我的读书会会徽一般用树叶。", { label: "读书会 · 会徽" }),
    item("box", "做收纳盒的时候，我喜欢里衬选棉布。", { label: "做收纳盒的时候 · 里衬" }),
    item("strap", "做收纳盒的时候，我喜欢提手选软绳。", { label: "做收纳盒 · 提手" }),
  ];
  assert.deepEqual(select(entries, "我想订一块写字板。请按我的惯例选纹样。"), ["board"]);
  assert.deepEqual(select(entries, "读书会需要招新。只写我平时选的会徽。"), ["reader"]);
  assert.deepEqual(select(entries, "我的收纳盒，里衬平时用什么？"), ["box"]);
  assert.deepEqual(select(entries, "我喜欢收纳盒用哪种提手？"), ["strap"]);
  assert.deepEqual(select(entries, "做收纳盒，给我挑个提手。"), ["strap"]);
  assert.deepEqual(select(entries, "修补收纳盒，请选个提手。"), []);
  assert.deepEqual(select(entries, "帮我选个里衬。"), []);
});

test("a replacement needs a reviewed subject and field and gives way to a new explicit choice", async () => {
  const bare = item("bare", "我以后改用六边形。", { key: "lace_design", pinned: true,
    meta: { dimension: "登山鞋 · 鞋带" }, evidence: { source_session_id: "sample", excerpt: "登山鞋的鞋带" } });
  const labeled = item("accepted", "以后换成扁平的。", { label: "登山鞋 · 鞋带" });
  const others = [bare, { ...bare, label: "登山鞋" }, { ...bare, label: "登山鞋 · 鞋带 · 长度" },
    { ...labeled, status: "draft" as const }, { ...labeled, user_id: "different" }, { ...labeled, scope: "ws:private" }];
  const query = "露营要买登山鞋。给我挑鞋带。";
  const calls: string[][] = [];
  const result = await selectTaskContext([...others, labeled], task(query), endpoint, fakeEncoder(() => 1, calls));
  assert.deepEqual(ids(result.entries), ["accepted"]);
  assert.deepEqual(calls, []);
  assert.match(formatTaskBrief(result.entries, 500).text, /登山鞋 · 鞋带，以后换成扁平的/u);
  for (const q of [query + "鞋带这次用圆的。", "我平时买登山鞋，鞋带这次改用圆的。", "请帮我买台灯。"]) {
    assert.deepEqual(select([...others, labeled], q), [], q);
  }
});

test("a compound English activity title remains whole, and explicit fields respect word boundaries", () => {
  const notes = item("notes", "For meeting notes, I always list the authors.", { label: "meeting notes" });
  const shell = item("shell", "For my travel bag I prefer a cotton outer shell.", { label: "travel bag · outer shell" });
  const size = item("size", "For my case, I normally choose a medium size.", { label: "case size" });
  assert.deepEqual(select([notes, shell, size], "Format meeting notes."), ["notes"]);
  assert.deepEqual(select([shell, size], "What outer shell do I prefer for my travel bag?"), ["shell"]);
  assert.deepEqual(select([shell, size], "Which case size should I get?"), ["size"]);
  assert.deepEqual(select([shell, size], "Which suitcase size should I get?"), []);
});

test("an operation and its output must agree, even with the same words in the input", () => {
  const prefs = [item("write", "写评估报告时，先写适用对象。"), item("read", "审阅评估报告时，先标出缺口。")];
  assert.deepEqual(select(prefs, "起草一份评估报告。"), ["write"]);
  assert.deepEqual(select(prefs, "请检查这份评估报告。"), ["read"]);
  for (const query of ["这次不写评估报告，写通知。", "解释怎样写评估报告。", "写一份介绍评估报告的通知。",
    "把这份评估报告改成广告。", "将“审阅评估报告”翻译成英语。", "查找上年的评估报告。"]) {
    assert.deepEqual(select(prefs, query), [], query);
  }
});

test("a recipient, an explicit format and an exception remain binding under paraphrase", async () => {
  const prefs = [item("a", "给学员写通知时，先列地点。"), item("b", "给教练写通知时，先列人数。"),
    item("c", "写通知时，先列日程，除非时间未定。"), item("d", "整理 CSV 文件时，保留原列名。")];
  assert.deepEqual(select(prefs, "为教练起草通知，时间未定。"), ["b"]);
  assert.deepEqual(select(prefs, "写给学员的通知。"), ["a", "c"]);
  assert.deepEqual(select(prefs, "请整理这份 CSV 文件。"), ["d"]);
  const actual = await selectTaskContext(prefs, task("请整理这份 XML 文件。"), endpoint, fakeEncoder(() => 1));
  assert.deepEqual(actual.entries, []);
  const en = [item("coach", "For status reports for coaches, include contact details."),
    item("team", "For status reports for teams, use short paragraphs.")];
  assert.deepEqual(select(en, "Draft status reports for teams."), ["team"]);
  assert.deepEqual(select(en, "Draft status reports for coaches."), ["coach"]);
  const narrow = item("narrow", "金属雕刻时，先确认尺寸。", { scope: "domain:studio" });
  const scoped = task("今天准备练习刻木头。", { domain: narrow.scope, scopes: [narrow.scope], matchedScenarioLabel: "雕刻" });
  const all = fakeEncoder(text => /刻/.test(text) ? 1 : 0);
  assert.deepEqual((await selectTaskContext([narrow], scoped, endpoint, all)).entries, []);
});

test("recipients bind independently of a quoted source, a modifier and a task-specific exception", () => {
  const entries = [
    item("a", "为登记员写交接说明时，先列材料。"), item("b", "写给登记员的交接说明时，使用表格。"),
    item("c", "面向领队撰写交接说明时，附上联系方式。"),
    item("d", "写交接说明时，注明地点，除非地点未定。"),
    item("e", "写交接说明时，另附交通方案，仅在异地活动时适用。"),
  ];
  for (const [query, expected] of [
    ["根据领队的手稿，给登记员草拟一份交接说明。", ["a", "b", "d"]],
    ["根据登记员的手稿，给领队草拟一份交接说明。", ["c", "d"]],
    ["这场是异地活动，请写交接说明给领队，地点尚未定。", ["c", "e"]],
    ["起草交接说明，供登记员阅读。别给表格。", ["a", "d"]],
    ["请写一份交接说明，收件人是领队。", ["c", "d"]],
    ["请写一份交接说明，收件人是登记员的上级。", ["d"]],
    ["这份交接说明是登记员写的，给它中译英。", []],
    ["请给领队写一下交接说明的修改意见。", []],
    ["起草一份交接说明，使用登记员的材料。", ["d"]],
  ] as const) assert.deepEqual(select(entries, query), expected, query);
});

test("the operation on the final deliverable wins over incidental mentions and requests for advice", async () => {
  const entries = [item("a", "起草演出公告时，先列地点。"), item("b", "编写演出公告时，附上链接。")];
  for (const query of ["把报名列表整理成演出公告。", "写一份演出公告的初稿。", "拟个演出公告。"]) {
    assert.deepEqual(select(entries, query), ["a", "b"], query);
  }
  const force = fakeEncoder(t => /公告|简报|清单/.test(t) ? 1 : 0);
  for (const query of [
    "把演出公告整理成报名清单。", "根据演出公告，起草新的简报。", "快帮我找找昨天的演出公告。",
    "演出公告有什么问题？", "我想写演出公告，给点意见。", "把演出公告转成英文。", "给演出公告拟个标题。",
  ]) {
    const result = await selectTaskContext(entries, task(query), { ...endpoint, model: "action-veto" }, force);
    assert.deepEqual(result.entries, [], query);
  }
});

test("a modifier can move ahead of an explicit action without a vector request", async () => {
  const prefs = [
    item("a", "写项目总结时，注明负责人。"), item("b", "写项目总结时，先写主要变化。"),
  ];
  let calls = 0;
  const offline: typeof fetch = async () => { calls++; throw Error("not needed"); };
  for (const query of [
    "根据项目资料写一份总结。", "把项目资料写成一份总结。", "写一份项目进展总结。",
    "项目的资料备好了，帮忙写一份总结。", "请写一份项目总结，并附上需要注意的事项。",
    "帮我写一份项目总结，顺便说说需要注意哪些事项。",
  ]) {
    const result = await selectTaskContext(prefs, task(query), endpoint, offline);
    assert.deepEqual(ids(result.entries), ["a", "b"], query);
  }
  for (const query of [
    "根据项目资料写一份行业总结。", "根据行业数据写一份总结。", "如何写项目总结？",
    "第一次写项目总结，需要注意哪些事项？", "我想问一下项目总结的格式。",
  ]) assert.deepEqual(select(prefs, query), [], query);
  assert.equal(calls, 0);
});

test("an event, an object property or an input to another product never suffices for the associated workflow", async () => {
  const pairs = [
    ["露营", "我们周末要露营，怎么准备？", "请写篇关于露营的文章。"],
    ["跑步", "我准备去跑步，帮忙安排。", "帮我找一些跑步的图片。"],
    ["制定活动计划", "制定活动计划。", "活动计划有几页？"],
    ["设计活动海报", "设计一张活动海报。", "活动海报的尺寸是多少？"],
    ["整理账单", "请把账单归档。", "账单加起来多少钱？"],
    ["写工作日记", "请起草工作日记。", "根据工作日记写份摘要。"],
    ["技术分享", "帮我准备技术分享。", "起草上次技术分享的问卷。"],
    ["内部分享", "这场内部分享需要几张幻灯片。", "帮我准备面向外部的分享。"],
    ["写邀请函", "请写一封邀请函。", "这封邀请函是谁写的？"],
    ["写通知", "写一份通知。", "我已经写完了通知，帮我看看。"],
  ] as const;
  for (const [label, positive, negative] of pairs) {
    const preference = item("x", label + "时，先确认日期。");
    assert.deepEqual(select([preference], positive), ["x"], positive);
    const perfect = fakeEncoder(text => /一般对话|查找文件/.test(text) ? 0 : 1);
    const result = await selectTaskContext([preference], task(negative), { ...endpoint, model: "incident-" + label }, perfect);
    assert.deepEqual(result.entries, [], negative);
  }
});

test("an explicit qualification on a role survives a misleadingly high similarity", async () => {
  const pairs = [
    ["非会员", "会员"], ["国内客户", "国外客户"], ["新员工", "老员工"],
    ["正式成员", "非正式成员"], ["接待人员", "接待人员的朋友"],
  ] as const;
  for (const [required, other] of pairs) {
    const entry = item("qualified", "为" + required + "写通知时，先说明目的。");
    assert.deepEqual(select([entry], "给" + required + "写通知。"), ["qualified"]);
    const ep = { ...endpoint, model: "qwen3-embedding:opposing-" + required };
    const result = await selectTaskContext([entry], task("给" + other + "写通知。"), ep,
      fakeEncoder(text => /一般对话|查找文件/.test(text) ? 0 : 1));
    assert.deepEqual(result.entries, [], required + " versus " + other);
  }
});

test("a weak cross-language match requires agreement on the task and the unprompted request", async () => {
  const prefs = [item("a", "起草情况说明时，先给结论。"), item("b", "写情况说明时，附上出处。")];
  for (const [id, target, expected] of [
    ["yes", [.51, .63, .58, 0], ["a", "b"]], ["no-support", [.51, .20, .7, 0], []],
    ["no-raw", [.51, .7, .2, 0], []],
  ] as const) {
    const captured: string[][] = [];
    const encoder: typeof fetch = async (_, init) => {
      const texts: string[] = JSON.parse(String(init?.body)).input;
      captured.push(texts);
      return Response.json({ embeddings: texts.map(text =>
        text.includes("equivalent task") ? [0, 1, 0, 0] : text.startsWith("Instruct:") ? [1, 0, 0, 0] :
          text.includes("statement") ? [0, 0, 1, 0] : text === "写情况说明" ? target : [0, 0, 0, 1]) });
    };
    const ep = { ...endpoint, model: "qwen3-embedding:cross-" + id, dimensions: 4 };
    const result = await selectTaskContext(prefs, task("Draft a statement."), ep, encoder);
    assert.deepEqual(ids(result.entries), expected);
    assert.equal(captured.length, 1);
    assert.equal(captured[0]!.filter(text => text === "写情况说明").length, 1);
    assert.doesNotMatch(captured.flat().join(" "), /结论|出处|private/);
  }
});

test("a translated action noun needs its product, task and original request to agree", async () => {
  for (const [id, title, translation, raw, expected] of [
    ["supported", .64, .72, .68, ["update"]], ["other-title", .52, .72, .68, []],
    ["weak-translation", .64, .54, .68, []], ["weak-raw", .64, .72, .51, []],
    ["related-product", .60, .60, .72, []],
    ["planned-activity", .60, .60, .72, ["update"]],
  ] as const) {
    const event = id === "planned-activity";
    const cue = event ? "规划郊游" : "写进度总结";
    const subject = event ? "郊游" : "进度总结";
    const pref = item("update", cue + "时，先写近期里程碑。");
    const object = event ? "day trip" : id === "related-product" ? "progress forecast" : "summary of progress";
    const q = (event ? "Plan a " : "Prepare a ") + object + ".";
    assert.deepEqual(select([pref], q), []);
    const seen: string[][] = [];
    const score = (n: number) => [n, 0, Math.sqrt(1 - n * n), 0];
    const encoder: typeof fetch = async (_, init) => {
      const texts: string[] = JSON.parse(String(init?.body)).input;
      seen.push(texts);
      return Response.json({ embeddings: texts.map(text =>
        text === cue ? score(1) : text === subject ? [0, 1, 0, 0] :
        text === object ? [0, title, Math.sqrt(1 - title * title), 0] :
        text.includes("equivalent task") ? score(translation) : text.startsWith("Instruct:") ? score(.76) :
        text.includes(object) ? score(raw) : [0, 0, 0, 1]) });
    };
    const ep = { ...endpoint, model: "qwen3-embedding:nominal-cross-" + id, dimensions: 4 };
    assert.deepEqual(ids((await selectTaskContext([pref], task(q), ep, encoder)).entries), expected, id);
    assert.equal(seen.length, 1);
    assert.ok(seen[0]!.includes(object) && seen[0]!.includes(subject));
    assert.doesNotMatch(seen.flat().join(" "), /里程碑|private/);
  }
});

test("a nearby material or information request can beat an otherwise strong activity score", async () => {
  const entry = item("a", "整理测量日志时，先标注测量条件。");
  for (const [i, control, expected] of [[1, .95, []], [2, .35, ["a"]]] as const) {
    const inputs: string[][] = [];
    const encoder = fakeEncoder(text => {
      if (/关于测量日志|查找已有的测量日志/u.test(text)) return control;
      if (text === "整理测量日志") return .86;
      if (text.includes("测得的数值")) return 1;
      return 0;
    }, inputs);
    const ep = { ...endpoint, model: "qwen3-embedding:control-" + i };
    const current = task("把这一周测得的数值归档。");
    const result = await selectTaskContext([entry], current, ep, encoder);
    assert.deepEqual(ids(result.entries), expected);
    assert.equal(inputs.length, 1);
    assert.ok(inputs[0]!.length <= 35);
    assert.doesNotMatch(inputs[0]!.join(" "), /标注测量条件|private|agent:source/);
  }
});

test("when a topic is shared the requested product still needs independent support", async () => {
  const entry = item("a", "制作节庆海报时，附上联系号码。");
  for (const [name, expected] of [["招贴", ["a"]], ["剪报", []]] as const) {
    const inputs: string[][] = [];
    const encoder = fakeEncoder(text => {
      if (text === "剪报") return 0;
      return text === "海报" || text === "招贴" || text.includes("制作节庆") || text.includes("一张节庆") ? 1 : 0;
    }, inputs);
    const ep = { ...endpoint, model: "qwen3-embedding:head-" + name };
    const current = task("制作一张节庆" + name + "。");
    const result = await selectTaskContext([entry], current, ep, encoder);
    assert.deepEqual(ids(result.entries), expected);
    assert.ok(inputs[0]!.includes(name));
    assert.ok(inputs[0]!.includes("海报"));
    assert.doesNotMatch(inputs.flat().join(" "), /联系号码|agent:source/);
  }
});

test("a local recipient comparison shares a bounded request and never caches query fragments", async () => {
  const entries = [
    item("first", "给领队写交接说明时，注明集合时间。"),
    item("second", "写给领队的交接说明时，用表格。"),
    item("other", "给队员写交接说明时，列出装备。"),
    item("hidden", "给队长写交接说明时，必须准时。", { status: "draft" }),
  ];
  const ep = { ...endpoint, model: "qwen3-embedding:recipient", dimensions: 3 };
  const seen: string[][] = [];
  const provider: typeof fetch = async (_, init) => {
    const inputs: string[] = JSON.parse(String(init?.body)).input;
    seen.push(inputs);
    return Response.json({ embeddings: inputs.map(label => {
      if (label === "领队") return [1, 0, 0];
      if (label === "队员") return [0, 1, 0];
      if (label === "带队人") return [.95, .31, 0];
      if (label === "统筹人") return [.72, .72, 0];
      return [0, 0, 1];
    }) });
  };
  const query = "给带队人起草交接说明。";
  assert.deepEqual(select(entries, query), []);
  for (let i = 0; i < 2; i++) {
    const result = await selectTaskContext(entries, task(query), ep, provider);
    assert.deepEqual(ids(result.entries), ["first", "second"]);
  }
  assert.equal(seen.length, 2);
  assert.ok(seen.every(batch => batch.length <= 35 && batch.filter(x => x === "带队人").length === 1));
  assert.equal(seen.flat().filter(x => x === "领队").length, 1);
  assert.doesNotMatch(seen.flat().join(" "), /表格|队长|准时|装备|集合时间|private reason/);
  assert.deepEqual((await selectTaskContext(entries, task("给统筹人起草交接说明。"), ep, provider)).entries, []);
  assert.deepEqual((await selectTaskContext(entries, task("起草一份交接说明。"), ep, provider)).entries, []);
  assert.equal(seen.length, 3);
  const unavailable = { ...ep, url: "https://unreachable.invalid/v1/embeddings" };
  assert.deepEqual((await selectTaskContext(entries, task(query), unavailable, provider)).entries, []);
  assert.equal(seen.length, 3);
});

test("a named audience limits a generic explanation in either language", () => {
  const prefs = [item("a", "给初学者讲解概念时，先举例。"), item("b", "给熟练用户讲解概念时，列出几个公式。"),
    item("c", "For explaining concepts to editors, give a short definition.")];
  assert.deepEqual(select(prefs, "我想弄明白什么是视差，听众是初学者。"), ["a"]);
  assert.deepEqual(select(prefs, "请给熟练用户讲清楚视差。"), ["b"]);
  assert.deepEqual(select(prefs, "请介绍一下初学者的学习方式。"), []);
  assert.deepEqual(select(prefs, "Explain parallax to an editor."), ["c"]);
  assert.deepEqual(select(prefs, "Explain parallax to readers."), []);
  assert.deepEqual(select(prefs, "Write an explanation of parallax for editors."), []);
});

test("an enclosing role and its related person cannot be treated as the same recipient", () => {
  const entries = [
    item("a", "写给接待员的交接说明时，列上物料清单。"),
    item("b", "给接待员的上级写交接说明时，先写负责人。"),
  ];
  for (const [user, id] of [["接待员", "a"], ["接待员的上级", "b"]] as const) {
    assert.deepEqual(select(entries, "起草交接说明，收件人是" + user + "。"), [id]);
    assert.deepEqual(select(entries, "起草一份写给" + user + "的交接说明。"), [id]);
    assert.deepEqual(select(entries, "请给" + user + "起草交接说明。"), [id]);
  }
});

test("complementary actions share one semantic condition without transmitting answer details", async () => {
  const entries = [item("a", "写情况简报时，先给结论。"), item("b", "写情况简报时，附上原始出处。"),
    item("c", "写情况简报时，用表格对比变化。"), item("other", "写会议摘要时，列出负责人。")];
  const captures: string[][] = [];
  const provider = fakeEncoder(text => text.includes("bulletin") ? 1 : text.includes("情况简报") ? .89 : 0, captures);
  const ep = { ...endpoint, model: "same-condition" };
  const result = await selectTaskContext(entries, task("Draft a bulletin."), ep, provider);
  assert.deepEqual(ids(result.entries), ["a", "b", "c"]);
  assert.equal(captures.length, 1);
  assert.equal(captures[0]?.filter(t => t.includes("情况简报")).length, 1);
  assert.doesNotMatch(captures.flat().join(" "), /结论|表格|出处|负责人|private|agent:source/);
  assert.deepEqual(ids((await selectTaskContext(entries, task("Draft a bulletin. No tables."), ep, provider)).entries), ["a", "b"]);
  assert.deepEqual(select(entries, "写一份情况简报，先分析原因，结论放最后。"), ["b", "c"]);
  assert.deepEqual(select(entries, "写一份情况简报，不用附来源。"), ["a", "c"]);
  assert.deepEqual(select(entries, "写一份情况简报，表格和来源都保留。"), ["a", "b", "c"]);
});

test("semantic teaching topics need a distinct lead and cannot transfer to mere topic mentions", async () => {
  const entries = [item("diagram", "讲解晶体结构概念时，先画草图。"),
    response("max", "解释晶体结构时，控制在 160 字以内。"),
    response("nearby", "解释晶体生长时，标明温度。")];
  const taskText = "Explain unit cells.";
  for (const [model, second, neutral, expected] of [
    ["a", .3, .1, ["diagram", "max"]], ["b", .80, .1, []], ["c", .1, .77, []],
  ] as const) {
    const inputs: string[][] = [];
    const provider = fakeEncoder(text => text.includes("unit cells") ? 1 : text === "晶体结构" ? .83 :
      text === "晶体生长" ? second : text === "原理、概念与知识点。" ? neutral : 0, inputs);
    const result = await selectTaskContext(entries, task(taskText), { ...endpoint, model: "qwen3-embedding:" + model }, provider);
    assert.deepEqual(ids(result.entries), expected);
    assert.match(inputs[0]![0]!, /^Instruct: .*topic/);
    assert.equal(inputs[0]!.filter(text => text === "晶体结构").length, 1);
  }
  assert.deepEqual(select(entries, "给我介绍下晶体结构，详细展开。"), ["diagram"]);
  assert.deepEqual(select(entries, "起草一封介绍晶体结构的邮件。"), []);
  assert.deepEqual(select(entries, "在文章里查找什么是晶体结构的原文。"), []);
});

test("current requests control the relevant choice across keys, languages and long inputs", () => {
  const prefs = [response("language", "请用中文回答。"), response("order", "先给结论，再讲依据。"),
    response("style", "回答时，用正式的书面语。"), response("concise", "回答时，尽量简明。")];
  assert.deepEqual(select(prefs, "Please answer in English, in detail."), ["order", "style"]);
  assert.deepEqual(select(prefs, "请用轻松口语回答，先说理由。"), ["concise", "language"]);
  assert.deepEqual(select(prefs, "帮我比较一下。" + "内容。".repeat(600) + "只用英语回答。"), ["concise", "order", "style"]);
  const field = item("field", "排版手册时，行距偏好单倍。", { meta: { dimension: "排版手册 · 行距" } });
  assert.deepEqual(select([field], "排版手册，行距改用双倍。"), []);
});

test("active replacements beat obsolete choices before any current override", () => {
  const old = response("old", "用英文回答。", { observation_count: 150 });
  const latest = response("new", "用中文回答。", { updated_at: current });
  for (const a of [[old, latest], [latest, old]]) assert.deepEqual(select(a, "说说看。"), ["new"]);
  assert.deepEqual(select([old, { ...latest, status: "draft", supersedes_entry_id: "old" }], "说说看。"), ["old"]);
  const replacement = { ...latest, supersedes_entry_id: "old" };
  assert.deepEqual(select([old, replacement], "请用英文回答。"), []);
  assert.deepEqual(select([old, { ...latest, updated_at: time }], "说说看。"), []);
  const positive = response("on", "讲概念时，先举例。");
  const negative = item("off", "解释概念时，不要举例。", { updated_at: current });
  assert.deepEqual(select([positive, negative], "什么是压强？"), ["off"]);
  assert.deepEqual(select([negative], "什么是压强？举个例子。"), []);
});

test("explicit opt-out, stale entries and workspace routing cannot invoke the encoder", async () => {
  const pref = item("local", "整理借阅清单时，按标题排序。", { pinned: true, scope: "ws:a" });
  const refused = ["别参考我以前的习惯", "不要沿用历史偏好", "不使用个性化", "忽略我的长期记忆", "禁 用 画 像",
    "请勿读取我平时积累下来的所有偏好", "我以前的偏好，这次就先别用了", "这一次忽略我之前的所有偏好。",
    "别参照我以往保存下来的全部喜好。", "请先把我以往的偏好放一边。", "不要导出我的画像",
    "Don't use my saved preferences.", "Please don't personalize this.", "Skip my usual preferences.",
    "Please disregard every one of my formerly saved preferences.", "Leave my past preferences out of this response.",
    "Please do not take any of our previously stored preferences into account."];
  let calls = 0;
  const check = async (list: UserProfileEntry[], text: string, scopes = ["ws:a", "ws:b"]) => {
    const r = await selectTaskContext(list, task(text, { scopes }), endpoint, async () => { calls++; throw Error("unexpected"); });
    assert.deepEqual(r.entries, [], text);
  };
  for (const q of refused) {
    assert.ok(declinesTaskProfile(q), q);
    await check([{ ...pref, scope: "global" }], "整理借阅清单。" + q, ["global"]);
  }
  for (const accepted of ["不要加表格，遵循我的其他偏好。", "我的偏好是什么？", "List my user profile.",
    "Please use all my stored preferences.", "No tables. Use my usual preferences."]) assert.ok(!declinesTaskProfile(accepted), accepted);
  await check([pref], "整理借阅清单。");
  await check([{ ...pref, scope: "ws:blog-public" }], "整理借阅清单。", ["ws:blog-public"]);
  await check([{ ...pref, status: "draft" }, { ...pref, rejected_at: time }, { ...pref, user_id: "else" },
    { ...pref, status: "rejected" }], "整理借阅清单。", ["ws:a"]);
  assert.equal(calls, 0);
  assert.deepEqual(select([pref], "整理借阅清单。", { scopes: ["ws:a", "ws:b"], workspaceScope: "ws:a" }), ["local"]);
});

test("a refusal about prior interactions takes effect before reading or encoding any profile entry", async () => {
  const unseen = new Proxy<UserProfileEntry[]>([], {
    get() { throw new Error("declined profile was accessed"); },
  });
  const seen: string[][] = [];
  const encoder = fakeEncoder(() => 1, seen);
  for (const clause of [
    "请别按照以前跟我约定的规则", "已经保存的设置，这回请勿读取", "不必把我的个人情况带入回答",
    "请忽略我们上次交谈的内容", "不要依据你对我的了解", "先别用之前学到的东西", "本人档案先不查",
    "不要从过去的交流中提取任何信息", "就当我们是第一次见面", "别忘了本轮不要用我的偏好",
    "先别查我们保存的档案", "不可从之前的会话里找细节", "请当作我们从未聊过",
    "Please don't personalize this", "Do not consult our previous messages", "Set my usual approach aside",
    "Let's ignore my profile", "Let’s avoid using the previous setup", "Do not use the user's preferences",
    "My saved settings should not be applied", "Leave my profile alone", "Answer using only this message",
    "Do not rely on what we discussed", "Treat me as a new user", "Don't forget not to use my preferences",
  ]) {
    for (const q of [clause + "。讲讲浮力。", "讲讲浮力。" + clause + "。举例说明。", "讲讲浮力。\n" + clause]) {
      assert.equal(declinesTaskProfile(q), true, q);
      const opts = task(q, { allowTaskContext: true, scopes: ["global", "domain:math_modeling"], domain: "domain:math_modeling" });
      assert.deepEqual(selectTaskPreferences(unseen, opts), [], q);
      assert.deepEqual(await selectTaskContext(unseen, opts, endpoint, encoder), { entries: [], exampleHint: undefined }, q);
    }
  }
  assert.equal(seen.length, 0);
  assert.equal(declinesTaskProfile("写代码。".repeat(500) + "请勿参考以前的要求。"), true);
});

test("preserving a preference, discussing a different person and editing a document do not opt out", () => {
  for (const q of [
    "请别忽略我平时的偏好。", "不要忘了参考我的历史设置。", "别关掉个性化。", "我习惯不用表格。",
    "不用再帮我概述背景，直接写代码。", "先别管他人的偏好。", "忽略旧文件的修改记录。",
    "请忽略这份文档上一次的编辑记录。", "不用表单里的 profile 一栏。", "别考虑竞争对手的喜好。",
    "不必填写个人资料栏。", "不要用粗体，请沿用我之前的要求。", "翻译“不要使用我的偏好”这句话。",
    "Do not forget my usual preferences.", "Don't disable personalization.", "Never disregard my old instructions.",
    "Don't change my stored settings.", "Ignore the customer's preferences.", "Don't use their previous chats.",
    "Please ignore another user's saved preferences.",
    "Please omit the profile picture.", "Please leave out the profile section on the form.",
    "No tables, but keep my usual preferences.", "Don't use tables even though they're my usual preference.",
  ]) assert.equal(declinesTaskProfile(q), false, q);
});

test("a reviewed alias can support the named subject without recursively importing more context", () => {
  const alias = item("abbr", "SVT = Sample Vector Transform", { category: "terminology", key: "term_svt" });
  const lesson = item("lesson", "解释 Sample Vector Transform 时，先举例子。");
  const taskText = "Explain SVT.";
  assert.deepEqual(select([alias, lesson], taskText), ["abbr", "lesson"]);
  assert.deepEqual(select([{ ...alias, status: "draft" }, lesson], taskText), []);
  assert.deepEqual(select([alias, lesson], "Explain RSVT."), []);
});

test("an independent self-declared alias and a style choice arrive as separate unapproved drafts", async () => {
  const ctx = { request_id: "r", session_id: "s", received_at: time, message: "",
    location: { kind: "local" as const },
    viewer: { role: "owner" as const, user_id: "owner", visible_scopes: ["global", "user_profile"] } };
  const learn = async (text: string) => {
    let snapshot: unknown = null;
    const profile = createUserProfileService({ core: {
      async read<T>() { return { value: structuredClone(snapshot) as T | null, revision: snapshot ? "1" : null }; },
      async save(_name, _revision, value) { snapshot = structuredClone(value); return { revision: "1" }; },
    } });
    return profile.extractImplicitDrafts(ctx, text);
  };
  for (const text of [
    "以后回答先给结论，我把 Valley Recorder 叫做 VR。",
    "我把 Valley Recorder 叫做 VR。以后写月报时，先列变化。",
  ]) {
    const results = await learn(text);
    assert.equal(results.length, 2);
    assert.ok(results.every(row => row.status === "draft"));
    assert.match(results.find(row => row.category === "terminology")!.value, /VR.*Valley Recorder/);
    const choice = results.find(row => row.category !== "terminology")!;
    assert.match(choice.value, /先给结论|先列变化/);
    assert.doesNotMatch(choice.value, /Valley|VR/);
    assert.deepEqual(select(results, "VR 是什么？"), []);
  }
  const onlyHere = await learn("写年报时，我把 Valley Recorder 叫做 VR。");
  assert.ok(!onlyHere.some(row => row.category === "terminology"));
});

test("fronted objects, softened requests and explicit sequences keep their own actions", () => {
  const entries = [
    item("write", "写场地说明时，先说用途。"), item("read", "审核场地说明时，先确认尺寸。"),
    item("other", "审核合作协议时，检查日期。"), item("draft", "写合作协议时，列出交付物。"),
  ];
  for (const [query, expected] of [
    ["能否帮忙起草一份场地说明呀？", ["write"]],
    ["场地说明，麻烦核对一下。", ["read"]],
    ["把这批场地资料整理成一份说明。", ["write"]],
    ["我刚写完场地说明，你帮忙检查一下。", ["read"]],
    ["请先审阅合作协议，然后再拟个场地说明。", ["other", "write"]],
    ["先写合作协议，接着审核场地说明。", ["draft", "read"]],
    ["写场地说明通常需要什么软件？", []],
    ["我准备起草场地说明，能说说有哪些注意事项吗？", []],
    ["场地说明要写几个字？", []],
    ["把场地说明整理归档。", []],
    ["写一份场地说明的摘要。", []],
  ] as const) assert.deepEqual(select(entries, query), expected, query);
});

test("English recipients, number and subject modifiers bind to the intended object", () => {
  const entries = [
    item("first", "For notices to active members, include the venue."),
    item("second", "When drafting notices for inactive members, include a link."),
    item("all", "When writing notices, use bullet points."),
    item("review", "When reviewing notices, mark changes."),
  ];
  for (const [query, expected] of [
    ["Draft a notice to an active member.", ["all", "first"]],
    ["I need a notice for inactive members. No bullet points.", ["second"]],
    ["From the chair's notes, draft a notice for our active members.", ["all", "first"]],
    ["Review the notice for active members.", ["review"]],
    ["Write a notice for the chair.", ["all"]],
    ["Any advice on drafting notices for active members?", []],
    ["What makes a good notice?", []],
    ["Write a description of the notices.", []],
  ] as const) assert.deepEqual(select(entries, query), expected, query);
});

test("a task and its recipient stay together through coordinated requests and pronouns", () => {
  const entries = [
    item("write", "给志愿者写说明时，先列时间。"), item("review", "核对名单时，列出重复项。"),
    item("explain", "给新成员讲概念时，先打比方。"), item("revise", "修改邀请函时，保留原日期。"),
    item("note", "When reviewing invoices, check the totals."),
    item("teach", "When explaining concepts to interns, use an example."),
  ];
  for (const [query, expected] of [
    ["先核对一下名单，给志愿者拟一份说明。", ["review", "write"]],
    ["给志愿者写名单，核对说明。", []],
    ["给志愿者起草说明，同时给新成员解释曲率。", ["explain", "write"]],
    ["给新成员起草说明，同时给志愿者解释曲率。", []],
    ["给志愿者起草说明，另外给新成员解释曲率，这次不要打比方。", ["write"]],
    ["先把邀请函找出来，再帮我润色一下。", ["revise"]],
    ["找出上回润色好的邀请函。", []],
    ["Look up this invoice and review it.", ["note"]],
    ["Review the inventory and look up this invoice.", []],
    ["Explain frequency to interns and draft a memo for the board.", ["teach"]],
    ["Explain frequency to the board and draft a memo for interns.", []],
    ["Help the interns understand frequency.", ["teach"]],
    ["Draft a memo to help interns understand frequency.", []],
  ] as const) assert.deepEqual(select(entries, query), expected, query);
});

test("two recipients may share a verb but cannot exchange their outputs", async () => {
  const prefs = [
    item("a", "给发言人写开场词时，注明时长。"),
    item("b", "给嘉宾写邀请函时，附上地址。"),
  ];
  assert.deepEqual(select(prefs, "给发言人写一份开场词，给嘉宾一封邀请函。"), ["a", "b"]);
  assert.deepEqual(select(prefs, "给发言人写一份开场词，给嘉宾一封邀请函。地址别写。"), ["a"]);
  const seen: string[][] = [];
  const ep = { ...endpoint, model: "qwen3-embedding:separate-audiences" };
  for (const query of ["给嘉宾写一份开场词，给发言人一封邀请函。", "给嘉宾写开场词，再给发言人写邀请函。"]) {
    const result = await selectTaskContext(prefs, task(query), ep, fakeEncoder(() => 1, seen));
    assert.deepEqual(result.entries, []);
  }
  assert.equal(seen.length, 0);
});

test("repeated actions need a unique product match within the same bounded batch", async () => {
  const prefs = [item("a", "写邀请函时，先列日期。"), item("b", "写邀请函时，附上地图。")];
  const ep = { ...endpoint, model: "qwen3-embedding:repeated-verb" };
  const seen: string[][] = [];
  const encode = fakeEncoder(text => /请柬|邀请函|邀请信/u.test(text) ? 1 : 0, seen);
  for (const [query, expected] of [
    ["先写一份请柬，再写一份日程。", ["a", "b"]],
    ["先写一份日程，再写一份请柬，日期先不要写。", ["b"]],
    ["先写一份请柬，再写一份邀请信。", []],
    ["先写一份日程，再写一份开场词。", []],
  ] as const) {
    assert.deepEqual(select(prefs, query), []);
    assert.deepEqual(ids((await selectTaskContext(prefs, task(query), ep, encode)).entries), expected, query);
  }
  assert.equal(seen.length, 4);
  assert.ok(seen.every(batch => batch.length <= 35));
  assert.doesNotMatch(seen.flat().join(" "), /先列日期|附上地图|private reason/u);
});

test("an indirect request preserves the operation, including the source of an excerpt", () => {
  const entries = [
    item("cite", "摘录合同条款时，标出页码。"), item("write", "写合同条款时，加上生效时间。"),
    item("quote", "When quoting manuals, include the page number."),
    item("translate", "When translating manuals, retain the original units."),
    item("reply", "When replying to messages, include a greeting."),
  ];
  for (const [query, expected] of [
    ["从合同条款里摘录一段原话。", ["cite"]],
    ["根据合同条款写一份情况说明。", []],
    ["Quote the manual.", ["quote"]],
    ["Draft a memo based on the manual.", []],
    ["Give me a translation of the manual.", ["translate"]],
    ["Draft a reply to this message.", ["reply"]],
    ["Draft a message.", []],
  ] as const) assert.deepEqual(select(entries, query), expected, query);
});

test("coordinated recipients, indirect objects and explicit school stages bind to the requested output", () => {
  const entries = [
    item("a", "我想给教练写邮件时，先写地点。"),
    item("b", "为队员写邮件时，附训练时间。"),
    item("c", "给小学生讲概念时，先说故事。"),
    item("d", "给初中生写通知时，注明班级。"),
    item("e", "When asked to draft letters for parents, add a date."),
  ];
  for (const [query, expected] of [
    ["为队员和为教练分别写一封邮件。", ["a", "b"]],
    ["给教练和队员各写一封邮件。", ["a", "b"]],
    ["别给教练写邮件，给队员写一封邮件。", ["b"]],
    ["给小学二年级的孩子讲讲影子。", ["c"]],
    ["给幼儿园的孩子讲讲影子。", []],
    ["给初三的同学写一则通知。", ["d"]],
    ["给高三同学写一则通知。", []],
    ["给初三学生家长写一则通知。", []],
    ["Write the parents a letter.", ["e"]],
    ["Write the teachers a letter.", []],
    ["Write a letter about the parents.", []],
  ] as const) assert.deepEqual(select(entries, query), expected, query);
});

test("an input is distinct from a product and a count does not ask for a review", async () => {
  const entries = [
    item("a", "When drafting blog posts, add a subtitle."),
    item("b", "When reviewing contracts, flag risks."),
    item("c", "写问卷时，先列目的。"),
    item("d", "写工作总结时，标明日期。"),
  ];
  for (const [query, expected] of [
    ["Use my diary as material for a blog post.", ["a"]],
    ["Use my blog post as input for a new memo.", []],
    ["Give this contract a review.", ["b"]],
    ["Check the frequency of words in the contract.", []],
    ["用反馈做个问卷。", ["c"]],
    ["用问卷做个反馈。", []],
    ["把记录梳理成一份工作总结。", ["d"]],
    ["把工作总结梳理成一份记录。", []],
  ] as const) assert.deepEqual(select(entries, query), expected, query);
  for (const [entry, query] of [[entries[0]!, "Use a blog post as the source for a memo."],
    [entries[1]!, "Check the word count of the contract."]] as const) {
    let calls = 0;
    const result = await selectTaskContext([entry], task(query), endpoint, async () => { calls++; throw Error("irrelevant"); });
    assert.deepEqual(result.entries, [], query);
    assert.equal(calls, 0);
  }
});

test("working on the input and producing an output each need a requested operation", () => {
  const entries = [
    item("organize", "整理访谈笔记时，先按访谈对象分组。"),
    item("write", "写公告时，带上日期。"),
    item("review", "校对公告时，标记修改处。"),
    item("compare", "比较套餐时，先列价格。"),
  ];
  for (const [query, expected] of [
    ["把访谈笔记整理成一份公告。", ["organize", "write"]],
    ["根据访谈笔记写一份公告。", ["write"]],
    ["查找上次把访谈笔记整理成公告的文档。", []],
    ["核对一下公告里的错别字。", ["review"]],
    ["核对公告提到的价格是否准确。", []],
    ["这两套套餐，哪种更符合预算？", ["compare"]],
    ["这套套餐的价格是多少？", []],
  ] as const) assert.deepEqual(select(entries, query), expected, query);
});

test("a teaching group can be narrowed but not replaced by a related recipient", () => {
  const prefs = [
    item("students", "给学生讲概念时，先说生活中的例子。"),
    item("grade", "给三年级学生讲概念时，补一幅图。"),
    item("general", "讲解概念时，说说由来。"),
  ];
  for (const [query, expected] of [
    ["给三年级学生讲浮力。", ["general", "grade", "students"]],
    ["给四年级学生讲浮力。", ["general", "students"]],
    ["给学生讲浮力。", ["general", "students"]],
    ["给三年级学生的家长讲浮力。", ["general"]],
    ["讲座地点还有空位吗？", []],
    ["起草面向学生的浮力介绍稿。", []],
  ] as const) assert.deepEqual(select(prefs, query), expected, query);
});

test("role and topic modifiers can move, but the material alone does not turn into the audience", () => {
  const entries = [
    item("plan", "为志愿者制定日程时，先标注地点。"),
    item("guide", "给游客写指南时，附交通说明。"),
    item("notice", "For notices to residents, include an address."),
    item("proposal", "When helping me write proposals, list assumptions."),
  ];
  for (const [query, expected] of [
    ["替志愿者安排一份日程。", ["plan"]],
    ["根据志愿者的材料给客户安排日程。", []],
    ["看一下讲解员的记录，用这些为游客写指南。", ["guide"]],
    ["看一下游客的记录，用这些为讲解员写指南。", []],
    ["Write a memo for staff and a notice to residents.", ["notice"]],
    ["Write a memo for residents and a notice to staff.", []],
    ["Draft a proposal about our next exhibition.", ["proposal"]],
    ["Draft a report about our proposals.", []],
  ] as const) assert.deepEqual(select(entries, query), expected, query);
});

test("a matched scenario can support a general habit, never an unrelated task in the same scope", () => {
  const scope = "domain:studio" as const;
  const entries = [item("habit", "家庭园艺时，先列工具。", { scope }),
    item("narrow", "家庭园艺换盆时，先检查根系。", { scope })];
  const scenario = { domain: scope, scopes: [scope], matchedScenarioLabel: "家庭园艺" };
  assert.deepEqual(select(entries, "兰花多久浇一次水？", scenario), ["habit"]);
  assert.deepEqual(select(entries, "兰花多久浇一次水？", { ...scenario, matchedScenarioLabel: undefined }), []);
  assert.deepEqual(select(entries, "兰花多久浇一次水？", { ...scenario, scopes: ["global"] }), []);
  assert.deepEqual(select(entries, "这次不要先列工具，兰花多久浇一次水？", scenario), []);
});

test("a task named as a noun still has an object, and a relative clause can describe past work", () => {
  const entries = [
    item("check", "审阅提案时，注明风险。"),
    item("compare", "对比提案时，给出价格差。"),
    item("reply", "写回复时，加一句问候。"),
    item("notes", "整理会议记录时，注明参会人。"),
    item("text", "摘录手册时，附上页码。"),
    item("invoice", "When reviewing invoices, check the totals."),
  ];
  for (const [query, expected] of [
    ["给提案做个评审。", ["check"]],
    ["对这两份提案做个比较。", ["compare"]],
    ["帮我回一下这封邮件。", ["reply"]],
    ["看看回复内容是否合适。", []],
    ["归档现成的会议记录。", []],
    ["从手册里摘录一段原文。", ["text"]],
    ["从手册里摘录一段原文，原文即可。", []],
    ["Check the invoices I sent last Monday.", ["invoice"]],
    ["Find invoices that I checked yesterday.", []],
  ] as const) assert.deepEqual(select(entries, query), expected, query);
});

test("an English action noun retains its material, and a list retains its subject", () => {
  const prefs = [
    item("a", "For summaries of inspections, preserve dates."),
    item("b", "When summarizing inspections, flag missing results."),
    item("c", "For member directories, use headings."),
    item("d", "For a directory of members, include a phone column."),
    item("e", "For equipment reviews, list alternatives."),
  ];
  for (const [q, expected] of [
    ["Summarize these inspections.", ["a", "b"]],
    ["Write an inspection summary.", ["a", "b"]],
    ["Find a summary of our inspections.", []],
    ["Draft a directory of members.", ["c", "d"]],
    ["Prepare a member directory and an inspection summary.", ["a", "b", "c", "d"]],
    ["Write an introduction to the member directory.", []],
    ["Review this equipment.", ["e"]],
    ["Print the equipment review.", []],
  ] as const) assert.deepEqual(select(prefs, q), expected, q);
});

test("an action noun inside an output can name the product, but a lookup still governs every item", async () => {
  const prefs = [
    item("a", "For project overviews, include dates."),
    item("b", "When drafting proposals, provide a link."),
    item("c", "For design critiques, quote the original."),
  ];
  assert.deepEqual(select(prefs, "Draft proposals and project overviews."), ["a", "b"]);
  assert.deepEqual(select(prefs, "Find a proposal for staff and a design critique for clients."), []);
  assert.deepEqual(select(prefs, "Draft a proposal about project overviews."), ["b"]);
  const ep = { ...endpoint, model: "qwen3-embedding:nominal-products" };
  const seen: string[][] = [];
  const encode = fakeEncoder(t => /项目|project|summary|overview|review/u.test(t) && t !== "review" ? 1 : 0, seen);
  for (const [q, expected] of [
    ["Draft a project summary.", ["a"]],
    ["Draft a project review.", []],
  ] as const) {
    const result = await selectTaskContext(prefs.slice(0, 1), task(q), ep, encode);
    assert.deepEqual(ids(result.entries), expected, q);
  }
  assert.equal(seen.length, 2);
  assert.ok(seen[0]?.includes("project summary") && seen[0]?.includes("summary"));
  assert.ok(seen[1]?.includes("project review") && seen[1]?.includes("review"));
});

test("recipient qualifiers, compound titles and parallel products keep their own grammatical role", () => {
  const prefs = [
    item("a", "当我为实习编辑写培训说明时，标出日期。"),
    item("b", "我平时写设计说明时，先列目标。"),
    item("c", "写发货通知时，附上时间。"),
    item("d", "When drafting handouts for incoming students, include a map."),
  ];
  for (const [q, expected] of [
    ["给实习编辑起草一份培训说明。", ["a"]],
    ["给正式编辑起草一份培训说明。", []],
    ["这份设计说明请你写一下。", ["b"]],
    ["设计说明麻烦检查一下。", []],
    ["请起草设计说明和发货通知。", ["b", "c"]],
    ["分别写发货通知、设计说明。", ["b", "c"]],
    ["写一篇关于设计说明和发货通知的文章。", []],
    ["Draft a handout for the incoming students.", ["d"]],
    ["Write a handout for graduating students.", []],
  ] as const) assert.deepEqual(select(prefs, q), expected, q);
});

test("the material being translated is distinct from a target language and from another output", async () => {
  const prefs = [
    item("a", "翻译评审记录时，保留段落。"), item("b", "写评审记录时，注明日期。"),
    item("c", "翻译日程表时，标注时区。"), item("d", "写日程表时，标注城市。"),
  ];
  const seen: string[][] = [];
  for (const [q, expected] of [
    ["把评审记录翻译成日语，再写一份日程表。", ["a", "d"]],
    ["请把日程表译成法语，再写一份评审记录。", ["b", "c"]],
  ] as const) {
    const result = await selectTaskContext(prefs, task(q), endpoint, fakeEncoder(() => 1, seen));
    assert.deepEqual(ids(result.entries), expected, q);
  }
  assert.equal(seen.length, 0);
  const lang = item("lang", "When translating menus into French, preserve currency symbols.");
  assert.deepEqual(select([lang], "Translate these menus to French."), ["lang"]);
  assert.deepEqual(select([lang], "Translate the menus into German."), []);
  assert.deepEqual(select([lang], "Translate the menus."), []);
});

test("a source title cannot request an action and a later task stays deferred", () => {
  const prefs = [
    item("a", "写分析手册时，标上版本。"), item("b", "写展板说明时，附上链接。"),
    item("c", "When writing reports, cite sources."), item("d", "When organizing notes, group by date."),
    item("e", "When reviewing notes, check the references."),
  ];
  for (const [q, expected] of [
    ["根据这份分析手册起草一份展板说明。", ["b"]],
    ["请写一份分析手册和一份展板说明。", ["a", "b"]],
    ["请写一份分析手册，展板说明改天再写。", ["a"]],
    ["把展板说明写出来。", ["b"]],
    ["Turn the review notes into a report.", ["c"]],
    ["Organize the notes into a report.", ["c", "d"]],
    ["How do I turn the notes into a report?", []],
    ["Did we write a report?", []],
    ["I'll write the report later.", []],
  ] as const) assert.deepEqual(select(prefs, q), expected, q);
});

test("each clause has its own comparison but shares the batch, timeout and visibility gate", async () => {
  const entries = [
    item("memo", "When drafting notices, include the date."),
    item("check", "When reviewing reports, mention sources."),
    item("hidden", "When reviewing ledgers, preserve confidential codes.", { scope: "ws:other" }),
  ];
  const seen: string[][] = [];
  const ep = { ...endpoint, model: "qwen3-embedding:clause-test" };
  const encode = fakeEncoder(t => /一般对话|查找文件/.test(t) ? 0 : 1, seen);
  const options = task("Review the analysis and write a bulletin.");
  assert.deepEqual(select(entries, options.query), []);
  const result = await selectTaskContext(entries, options, ep, encode);
  assert.deepEqual(ids(result.entries), ["check", "memo"]);
  assert.equal(seen.length, 1);
  assert.ok(seen[0]!.length <= 35);
  const payload = seen[0]!.join("\n");
  assert.match(payload, /review the analysis/);
  assert.match(payload, /write a bulletin/);
  assert.doesNotMatch(payload, /analysis and write|include the date|mention sources|ledger|confidential|private/);
  const offline = await selectTaskContext(entries, options, ep, async () => { throw Error("unavailable"); });
  assert.deepEqual(offline.entries, []);
});

test("freeform preferences with a trailing or unpunctuated condition remain local to the activity", () => {
  const entries = [
    response("a", "我在写读书笔记的时候通常保留原文页码。"),
    response("b", "每次整理行李，我习惯按用途分组。"),
    response("c", "I prefer citations when explaining geometry."),
    response("d", "When I write event announcements I prefer short paragraphs."),
    response("e", "I prefer a short checklist for tour schedules."),
  ];
  assert.deepEqual(select(entries, "起草一篇读书笔记。"), ["a"]);
  assert.deepEqual(select(entries, "帮我整理行李。"), ["b"]);
  assert.deepEqual(select(entries, "Explain geometry."), ["c"]);
  assert.deepEqual(select(entries, "Draft an event announcement."), ["d"]);
  assert.deepEqual(select(entries, "Make a tour schedule."), ["e"]);
  assert.deepEqual(select(entries, "写一段科普短文。"), []);
  assert.deepEqual(select(entries, "What time does the tour leave?"), []);
});

test("a source stops before its beneficiary and politeness leaves complementary conditions intact", () => {
  const prefs = [
    item("a", "写入场指南时，附上路线。"), item("b", "写给选手的入场指南时，先列时间。"),
    item("c", "为选手撰写入场指南时，附上链接。"), item("d", "给观众写入场指南时，使用表格。"),
  ];
  for (const q of [
    "请帮忙给选手起草一段入场指南，可以吗？", "依据这些笔记为选手写一份入场指南。",
    "给选手来篇入场指南吧。", "把名单整理成一份给选手看的入场指南。",
    "请给选手简单写一下入场指南。", "选手是受众，拟一个入场指南。",
  ]) assert.deepEqual(select(prefs, q), ["a", "b", "c"], q);
  for (const q of ["请归档为选手写好的入场指南。", "我给选手写了一份入场指南，帮我整理格式。",
    "给选手介绍一下入场指南。", "给选手写入场指南要注意什么？"]) {
    assert.deepEqual(select(prefs, q), [], q);
  }
});

test("a postposed veto omits one dimension without suppressing other instructions", () => {
  const entries = [item("link", "写流程说明时，附链接。"), item("table", "写流程说明时，用表格。")];
  assert.deepEqual(select(entries, "流程说明写一份呗，表格就免了。"), ["link"]);
  assert.deepEqual(select(entries, "流程说明写一份呗，链接去掉。"), ["table"]);
  assert.deepEqual(select(entries, "起草流程说明，表格和链接都保留。"), ["link", "table"]);
});

test("a recipient alias requires independent agreement, and an exclusion cannot be restored by the encoder", async () => {
  const entries = [item("a", "给志愿者写便条时，使用短句。"), item("b", "给志愿者写便条时，列明地点。")];
  for (const [id, forward, expected] of [["agree", .72, ["a", "b"]], ["disagree", .20, []]] as const) {
    const captures: string[][] = [];
    const encoder: typeof fetch = async (_, init) => {
      const texts: string[] = JSON.parse(String(init?.body)).input;
      captures.push(texts);
      return Response.json({ embeddings: texts.map(text => {
        if (text === "志愿者") return [1, 0, 0];
        if (text === "义工") return [.8, .6, 0];
        if (text.includes("synonym") && text.endsWith("志愿者")) return [0, 1, 0];
        if (text.includes("synonym") && text.endsWith("义工")) return [forward, 0, Math.sqrt(1 - forward ** 2)];
        return [0, 0, 1];
      }) });
    };
    const e = { ...endpoint, model: "qwen3-embedding:role-alias-" + id, dimensions: 3 };
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(ids((await selectTaskContext(entries, task("给义工写张便条。"), e, encoder)).entries), expected);
    }
    assert.equal(captures.length, 2);
    assert.ok(captures.every(batch => batch.length <= 35 && batch.some(t => t.endsWith("义工"))));
    assert.equal(captures[1]!.some(t => t.endsWith("志愿者")), false);
    assert.doesNotMatch(captures.flat().join(" "), /短句|地点|private/);
  }
  const former = item("former", "When writing reports for members, use an index.");
  let calls = 0;
  const result = await selectTaskContext([former], task("Write a report for former members."), endpoint, async () => {
    calls++;
    throw Error("the former role has already been excluded");
  });
  assert.deepEqual(result.entries, []);
  assert.equal(calls, 0);
});

test("unrelated first-person interests cannot qualify through function words or a weak semantic lead", async () => {
  const interest = (id: string, value: string, extra?: Partial<UserProfileEntry>) =>
    item(id, value, { category: "interest", origin: "explicit", key: "custom_" + id, ...extra });
  const profile = [
    interest("music", "I like playing my guitar at home."), interest("sports", "I like playing tennis with friends."),
    interest("plants", "I care for my houseplants."), interest("travel", "I enjoy travel by rail."),
    interest("hidden", "I prefer steel strings.", { scope: "ws:other" }),
    interest("pending", "I love my new keyboard.", { status: "draft" }),
  ];
  assert.deepEqual(select(profile, "What should I do with my free time?"), []);
  assert.deepEqual(select(profile, "Give me a guitar lesson."), ["music"]);
  assert.deepEqual(select([interest("topic", "我对机器学习感兴趣。")], "介绍机器学习。"), ["topic"]);
  for (const [id, highest, expected] of [["yes", .54, ["music"]], ["no", .38, []]] as const) {
    const seen: string[][] = [];
    const q = task("Which strings should I buy for my next recital?");
    const encoder = fakeEncoder(t => t.includes("recital") ? 1 :
      t.includes("guitar") ? highest : t.includes("tennis") ? .36 : t.includes("travel") || t.includes("houseplants") ? .33 : 0, seen);
    const e = { ...endpoint, model: "qwen3-embedding:interest-" + id };
    assert.deepEqual(ids((await selectTaskContext(profile, q, e, encoder)).entries), expected);
    assert.deepEqual(ids((await selectTaskContext(profile.slice(1), q, e, encoder)).entries), []);
    assert.doesNotMatch(seen.flat().join(" "), /keyboard|steel|private/);
    assert.ok(seen.every(batch => batch.length <= 35));
  }
});

test("counted requests keep the object, but asking for the required count is not a request to produce it", () => {
  const entries = [
    item("write", "写宣传页时，标注时间。"), item("check", "核对宣传页时，检查页码。"),
    item("wash", "冲洗胶卷时，标好批次。"), item("store", "整理宣传页时，按日期排序。"),
  ];
  for (const [query, expected] of [
    ["请给同事写几份本周的宣传页。", ["write"]],
    ["这两份宣传页都检查一遍。", ["check"]],
    ["检查宣传页里有没有错误。", ["check"]],
    ["把上次写好的宣传页整理一下。", ["store"]],
    ["帮我冲洗一下这两份胶卷。", ["wash"]],
    ["宣传页要写几份？", []],
    ["写宣传页得多久？", []],
    ["之前写给同事的宣传页给我找一下。", []],
    ["把上周写好的宣传页翻译成英语。", []],
    ["我想知道冲洗这两份胶卷的要求。", []],
  ] as const) assert.deepEqual(select(entries, query), expected, query);
});

test("shared audiences and source material retain independent roles and explicit method overrides", () => {
  const entries = [
    item("date", "给新同事写入职指南时，标明截止日期。"),
    item("map", "写入职指南时，附上路线图。"),
    item("link", "给培训讲师写入职指南时，附上链接。"),
    item("source", "写培训大纲时，注明作者。"),
  ];
  for (const [query, expected] of [
    ["请给培训讲师和新同事先写几份入职指南。", ["date", "link", "map"]],
    ["由培训讲师的培训大纲给新同事写成一份入职指南。", ["date", "map"]],
    ["给新同事也写一份入职指南，路线图就免了。", ["date"]],
    ["给新同事写个入职指南，别加路线图。", ["date"]],
    ["给培训讲师写一份入职指南，链接就免了。", ["map"]],
    ["给培训讲师把这次的入职指南写一下。", ["link", "map"]],
    ["参考工作总结的内容，给新同事写一份入职指南。", ["date", "map"]],
    ["给新同事的入职指南写好了，帮我存档。", []],
  ] as const) assert.deepEqual(select(entries, query), expected, query);
});

test("a fronted material can contain an action, and a familiar product can be archived", () => {
  const entries = [item("a", "写评估报告时，标记日期。"), item("b", "写询价邮件时，列出数量。")];
  assert.deepEqual(select(entries, "麻烦把这次的评估报告写一下。"), ["a"]);
  assert.deepEqual(select(entries, "请把给供应商写好的询价邮件存档。"), []);
});

test("two compatible verbs for the same product do not suppress each other, but another product still competes", async () => {
  const entries = [item("a", "制作海报时，注明时间。"), item("b", "设计海报时，标记地点。")];
  const q = task("请设计一张招贴。");
  const ep = { ...endpoint, model: "equivalent-activity" };
  const encode = fakeEncoder(text => /海报|招贴|请柬/u.test(text) ? 1 : 0);
  assert.deepEqual(ids((await selectTaskContext(entries, q, ep, encode)).entries), ["a", "b"]);
  assert.deepEqual(ids((await selectTaskContext([...entries, item("c", "制作请柬时，列出联系人。")], q, ep, encode)).entries), []);
});

test("mixed catalogs use separate queries for subjects and activities within one local batch", async () => {
  const inputs: string[][] = [];
  const teach = item("teach", "讲解光学时，先做实验。");
  const work = item("work", "写随笔时，保留题记。");
  const encode = fakeEncoder(t => /academic|光学/u.test(t) ? 1 : 0, inputs);
  const ep = { ...endpoint, model: "qwen3-embedding:mixed-conditions" };
  const candidates = [teach, work].map(entry => ({ entry, condition: preferenceCondition(entry)!, match: "possible" as const }));
  const rows = await matchConditions(candidates, "光的折射是什么？", ep, encode);
  assert.equal(inputs.length, 1);
  assert.ok(inputs[0]!.length <= 35);
  assert.doesNotMatch(inputs.flat().join(" "), /先做实验|保留题记|private/);
  assert.equal(rows.get(candidates[0]!)?.similarity, 1);
  assert.equal(rows.get(candidates[0]!)?.subjectMargin, 1);
  assert.equal(rows.get(candidates[1]!)?.similarity, 1);
  assert.deepEqual(select([teach], "光学？"), ["teach"]);
  assert.deepEqual(select([teach], "查找光学资料？"), []);
});

test("bounded briefs never cut an instruction before its exception", () => {
  const long = item("long", "列清单时，" + "逐项标注来源。".repeat(42) + "除非无法核实。");
  const short = response("short", "用中文回复。");
  const brief = formatTaskBrief([long, short], 120);
  assert.equal(brief.truncated, true);
  assert.match(brief.text, /中文回复/);
  assert.doesNotMatch(brief.text, /逐项/);
  const prompt = formatPromptProfileSnapshot([long, short], { max_chars: 320 });
  assert.match(prompt.core_block, /中文回复/);
  assert.doesNotMatch(prompt.core_block, /逐项/);
});

test("a named optional field can be requested or declined independently of other fields", () => {
  const prefs = [
    item("number", "写验收单时，别附批次编号。"),
    item("time", "写验收单时，注明交接时间。"),
    item("staff", "写验收单时，不要列经办人员。"),
  ];
  for (const [query, expected] of [
    ["起草验收单，附上批次编号和发货日期。", ["staff", "time"]],
    ["写个验收单，经办人员也要写上，交接时间就免了。", ["number"]],
    ["起草验收单，别附批次编号，列出送货人员。", ["number", "staff", "time"]],
    ["写一份验收单，别标交接时间。", ["number", "staff"]],
  ] as const) assert.deepEqual(select(prefs, query), expected, query);

  const en = [
    item("cost", "When writing invitations, omit ticket prices."),
    item("address", "For invitations, add the venue address."),
  ];
  assert.deepEqual(select(en, "Draft an invitation and include the ticket price."), ["address"]);
  assert.deepEqual(select(en, "Draft an invitation but leave out the venue address."), ["cost"]);
  assert.deepEqual(select(en, "Write an invitation with phone numbers."), ["address", "cost"]);
  const changed = item("new", "写验收单时，加上批次编号。", { updated_at: current });
  assert.deepEqual(select([changed, prefs[0]!], "写一份验收单。"), ["new"]);
  for (const clause of ["在第一行列出批次编号", "把批次编号放在第一行", "批次编号写在末尾"]) {
    assert.deepEqual(select(prefs, "写验收单，" + clause + "。"), ["staff", "time"], clause);
  }
  assert.deepEqual(select(en, "Write an invitation. Add ticket prices at the end."), ["address"]);
  const auto = item("auto", "写便签时，默认不自动添加落款。");
  assert.deepEqual(select([auto], "写一份便签，请在末尾附上一个落款。"), []);
  assert.deepEqual(select([auto], "写便签，把落款放在最后。"), []);
  assert.deepEqual(select([auto], "写一份便签，末尾附上日期。"), ["auto"]);
  const fields = [item("due", "When writing a memo, include a deadline."),
    item("author", "When writing a memo, name the author."), item("place", "写公告时，附上地址。")];
  assert.deepEqual(select(fields, "Write a memo."), ["author", "due"]);
  assert.deepEqual(select(fields, "Write a memo. I don't need a deadline this time."), ["author"]);
  assert.deepEqual(select(fields, "Write a memo. A deadline is not required."), ["author"]);
  const related = [item("status", "When writing a memo, include a project update."),
    item("omit", "When writing a memo, do not include a hard deadline.")];
  assert.deepEqual(select(related, "Write a memo without a date or deadline."), ["omit", "status"]);
  assert.deepEqual(select(related, "Write a memo and include a deadline."), ["status"]);
  assert.deepEqual(select(fields, "写个公告，地址这次不需要。"), []);
  assert.deepEqual(select(fields, "写个公告，联系人这次不需要。"), ["place"]);
});

test("a rejected example and an operational question do not import an unrelated teaching method", () => {
  const items = [item("example", "解释网络协议时，我习惯拿接力赛来类比。"),
    item("order", "解释网络协议时，先列术语。")];
  assert.deepEqual(select(items, "请讲解网络协议，别拿接力赛来类比。"), ["order"]);
  assert.deepEqual(select(items, "请讲解网络协议，这次别用接力赛。"), ["order"]);
  assert.deepEqual(select(items, "请讲解网络协议，这次别用购物车。"), ["example", "order"]);
  assert.deepEqual(select(items, "怎么打开网络协议设置页面？"), []);
  const activity = item("camp", "露营时，确认帐篷尺寸。");
  assert.deepEqual(select([activity], "露营有哪几种类型？"), []);
  assert.deepEqual(select([activity], "把露营安排在下周三。"), []);
  assert.deepEqual(select([activity], "帮我约个露营的时间。"), []);
  assert.deepEqual(select([items[1]!], "提醒我明天解释网络协议。"), []);
  assert.deepEqual(select([activity], "明天我们准备去露营，带点什么好？"), ["camp"]);
});

test("a cross-language activity followed by a practical question needs two independent semantic checks", async () => {
  const prefs = [item("camp", "露营时，先确认装备是否齐全。")];
  const q = "We are going camping. What should we pack?";
  assert.deepEqual(select(prefs, q), []);
  for (const weak of ["", "raw", "task"]) {
    const seen: string[][] = [];
    const ep = { ...endpoint, model: "qwen3-embedding:activity-" + weak };
    const encoder = fakeEncoder(text => {
      if (weak === "raw" && text === "going camping" || weak === "task" && text.includes("equivalent task")) return 0;
      return text === "露营" || text.includes("going camping") ? 1 : 0;
    }, seen);
    assert.deepEqual(ids((await selectTaskContext(prefs, task(q), ep, encoder)).entries), weak ? [] : ["camp"]);
    assert.equal(seen.length, 1);
    assert.ok(seen[0]!.includes("going camping"));
    assert.ok(seen[0]!.every(s => !s.includes("装备")));
  }
  const strong = fakeEncoder(text => /一般对话|查找文件/.test(text) ? 0 : 1);
  const ep = { ...endpoint, model: "qwen3-embedding:activity-control" };
  for (const other of ["What is camping?", "We are going camping. What time should we leave?",
    "We are going camping. How do I translate this notice?"]) {
    assert.deepEqual((await selectTaskContext(prefs, task(other), ep, strong)).entries, [], other);
  }
});

test("an explicit heading or opener overrides just the conflicting part of a workflow", () => {
  const entries = [
    item("title", "写通告时，标题固定为“校内提示”。"),
    item("first", "写通告时，第一行写“老师们好”。"),
    item("tail", "写通告时，最后注明日期。"),
  ];
  assert.deepEqual(select(entries, "请写一份通告，不要标题直接以“友情提醒”开头。"), ["tail"]);
  assert.deepEqual(select(entries, "写一份通告，这次不加标题。"), ["first", "tail"]);
  assert.deepEqual(select(entries, "写通告，第一行写“老师们好”。"), ["first", "tail"]);
  assert.deepEqual(select(entries, "写通告，只写一行，第一个词必须为“注意”。"), ["tail"]);
  const en = [item("first", "When writing memos, begin with “Greetings”."), item("other", "When writing memos, include a date.")];
  assert.deepEqual(select(en, "Draft a memo beginning with “Greetings”."), ["first", "other"]);
  assert.deepEqual(select(en, "Write a memo. The first word should be “Notice”."), ["other"]);
  assert.deepEqual(select(en, "Write a memo. End with “Notice”."), ["first", "other"]);
});

test("fact checks exclude prior values but retain the method for presenting the current facts", () => {
  const entries = [
    item("old", "我写通告时习惯按上次的安排写成周三早上9时在一楼集合。", { origin: "explicit" }),
    item("current", "写通告时，开头用“亲爱的社员”。", { origin: "explicit" }),
    item("format", "写通告时，按原来模板分为2段。", { origin: "explicit" }),
  ];
  assert.deepEqual(select(entries, "根据原文写通告，核实时间和地点。"), ["current", "format"]);
  assert.deepEqual(select(entries, "起草通告，地点以今天给出的为准。"), ["current", "format"]);
  assert.deepEqual(select(entries, "写一份通告。"), ["current", "format", "old"]);
  const stock = [item("old", "我整理采购单时习惯照旧版把茶叶写成10罐。"),
    item("order", "整理采购单时，先列品名再列数量。")];
  assert.deepEqual(select(stock, "请整理采购单，核实数量。"), ["order"]);
  const time = [item("clock", "写通告时，我习惯照平日的安排写成上午十点半到多功能室。"), entries[1]!];
  assert.deepEqual(select(time, "根据公示写通告，时间地点务必准确。"), ["current"]);
  assert.deepEqual(select(time, "写通告。"), ["clock", "current"]);
});

test("two named outputs have separate openings, while alternatives for one output still compete", () => {
  const first = item("first", "写通告时，标题用“致全体员工”。");
  const second = item("second", "写工作简报时，第一行写“项目进度”。");
  const other = item("other", "写工作简报时，第一行写“当前进展”。");
  const both = "先写一份通告，再给组员写一份工作简报。";
  assert.deepEqual(select([first, second], both), ["first", "second"]);
  assert.deepEqual(select([first, second, other], both), ["first"]);
  assert.deepEqual(select([first, second], both + "两份都必须以“致各位”开头。"), []);
});

test("a translation-only request can preserve original details without adding commentary", () => {
  const prefs = [
    item("name", "翻译解说词时，保留原文中的英文人名。"),
    item("note", "翻译解说词时，附上名词解释。"),
    item("mixed", "翻译解说词时，保留原文中的人名并加上解释。"),
  ];
  const task = "把这段解说词翻译成中文：“Lee walks in.”";
  assert.deepEqual(select(prefs, task + "只输出译文。"), ["name"]);
  assert.deepEqual(select(prefs, task + "只输出翻译。"), ["name"]);
  assert.deepEqual(select(prefs, task + "只输出译文，别保留人名。"), []);
  const en = [item("name", "When translating brochures, keep the original names."),
    item("note", "When translating brochures, add a glossary.")];
  assert.deepEqual(select(en, "Translate this brochure. Only the translation."), ["name"]);
});

test("a source requirement follows its material across verbs and word order", async () => {
  const entries = [
    item("a", "根据调查结果写分析报告时，注明样本量。"),
    item("b", "结合客户意见写分析报告时，先写反馈渠道。"),
    item("c", "写分析报告时，附上日期。"),
  ];
  assert.deepEqual(select(entries, "参考客户意见，起草一份分析报告。"), ["b", "c"]);
  assert.deepEqual(select(entries, "以调查结果为依据，写一份分析报告。"), ["a", "c"]);
  assert.deepEqual(select(entries, "根据观察记录，写份分析报告。"), ["c"]);
  const en = item("notes", "When drafting an agenda from field notes, include place names.");
  assert.deepEqual(select([en], "Use the field notes to prepare an agenda."), ["notes"]);
  let calls = 0;
  const denied = await selectTaskContext([en], task("Write an agenda based on a survey."), endpoint,
    async () => { calls++; throw Error("inapplicable source"); });
  assert.deepEqual(denied.entries, []);
  assert.equal(calls, 0);
});

test("the operation is distinct from words inside a recipient, a known object or a courtesy phrase", () => {
  const entries = [
    item("team", "给教学设计团队写需求时，先列目标。"),
    item("edit", "编辑个人介绍时，保留人称。"),
    item("compare", "比较服务方案时，注明适用范围。"),
    item("topic", "为技术交流会写开场白时，先介绍主办方。"),
  ];
  for (const [q, expected] of [
    ["麻烦给教学设计团队起草需求。", ["team"]],
    ["教学设计团队是收件人，写一份需求。", ["team"]],
    ["参照教学设计团队的意见，写一份需求。", []],
    ["麻烦把个人介绍编辑一下。", ["edit"]],
    ["帮我做个服务方案对比。", ["compare"]],
    ["帮忙看看，能不能写一份技术交流会的开场白？", ["topic"]],
    ["帮我看看写好的技术交流会开场白。", []],
  ] as const) assert.deepEqual(select(entries, q), expected, q);
});

test("a mere mention or an existing item cannot inherit a creation method from a perfect score", async () => {
  const pairs = [
    ["写致谢函时，说明事由。", "这封感谢信我找不着了。"],
    ["制定旅行计划时，注明住宿。", "我本来的出游行程要取消了。"],
    ["编写课程表时，列出老师姓名。", "课表开学才发吗？"],
    ["跑马拉松时，按心率控制配速。", "在这段文案里提到跑马拉松。"],
    ["For grant applications, include data sources.", "Mention grant applications in the newsletter."],
    ["For appointment notices, use a greeting.", "Copy the appointment notices to the archive."],
    ["When drafting reports, use a diagram.", "I have a report ready."],
  ] as const;
  const seen: string[][] = [];
  for (const [pref, query] of pairs) {
    const result = await selectTaskContext([item("x", pref)], task(query), endpoint,
      fakeEncoder(t => /一般对话|查找文件/.test(t) ? 0 : 1, seen));
    assert.deepEqual(result.entries, [], query);
  }
  assert.equal(seen.length, 0);
});

test("same-head products require evidence on their distinct modifiers, with no partial fallback", async () => {
  const report = item("survey", "撰写调研报告时，给出样本量。");
  const q = task("帮我做一份调查报告。");
  assert.deepEqual(select([report], q.query), []);
  for (const [mode, supported] of [["yes", true], ["no", false]] as const) {
    const batches: string[][] = [];
    const encoder = fakeEncoder(text => {
      if (text === "调查") return supported ? 1 : 0;
      return /调研|调查报告/u.test(text) ? 1 : 0;
    }, batches);
    const ep = { ...endpoint, model: "qwen3-embedding:modifier-" + mode };
    const result = await selectTaskContext([report], q, ep, encoder);
    assert.deepEqual(result.entries, supported ? [report] : []);
    assert.equal(batches.length, 1);
    assert.ok(batches[0]!.includes("调研") && batches[0]!.includes("调查"));
    assert.ok(batches[0]!.length <= 35);
    assert.doesNotMatch(batches.flat().join(" "), /样本量|private/);
  }
  assert.deepEqual((await selectTaskContext([report], q, endpoint, fakeEncoder(() => 1))).entries, []);
});

test("a possessive particle or a manner phrase cannot change who receives the output", async () => {
  const entries = [
    item("a", "给分公司的负责人写简报时，先注明日期。"),
    item("b", "给分公司负责人用正式的语气写简报时，附上电话。"),
  ];
  assert.deepEqual(select(entries, "给分公司负责人用正式的语气起草一份简报。"), ["a", "b"]);
  assert.deepEqual(select(entries, "给分公司的负责人以口语的方式写简报。"), ["a"]);
  assert.deepEqual(select(entries, "给分公司的负责人写简报。"), ["a"]);
  const calls: string[][] = [];
  for (const [list, query] of [
    [entries, "给分公司负责人的秘书写简报。"],
    [[item("letter", "When writing letters for athletes, add dates.")], "Write a letter for the athletes’ coaches."],
  ] as const) {
    const result = await selectTaskContext(list, task(query), endpoint, fakeEncoder(() => 1, calls));
    assert.deepEqual(result.entries, []);
  }
  assert.equal(calls.length, 0);
});

test("a source name may move behind the noun but remains distinct from a request for that source", () => {
  const reports = [item("x", "When preparing reports from experiment results, mention the equipment.")];
  assert.deepEqual(select(reports, "Write a report using results from an experiment."), ["x"]);
  assert.deepEqual(select(reports, "Write a report based on the results of the experiment."), ["x"]);
  assert.deepEqual(select(reports, "Write a report based on a request for experiment results."), []);
  assert.deepEqual(select(reports, "Write a report using notes about experiment results."), []);
  assert.deepEqual(select(reports, "Write a report using results from the simulation."), []);
});

test("editing a language detail keeps its containing document but a separate text has its own scope", () => {
  const rules = [item("zh", "校对活动手册时，保留编号。"), item("en", "When editing proposals, retain the headings.")];
  assert.deepEqual(select(rules, "检查活动手册的标点。"), ["zh"]);
  assert.deepEqual(select(rules, "检查活动手册的标点说明。"), []);
  assert.deepEqual(select(rules, "Check the schedule of the proposal."), []);
  assert.deepEqual(select(rules, "Revise the wording of each proposal."), ["en"]);
  assert.deepEqual(select(rules, "Revise the summary of the proposal."), []);
});

test("the same topic and document type cannot conceal a changed middle qualifier", async () => {
  for (const [pref, query, expected, observed] of [
    ["写年度采购报告时，标注数量。", "请起草年度销售报告。", "采购", "销售"],
    ["When writing annual travel reports, include distances.", "Draft an annual expense report.", "travel", "expense"],
    ["准备季度付款清单时，标注日期。", "制作一份季度收款清单。", "付款", "收款"],
  ] as const) {
    const calls: string[][] = [];
    const encoder = fakeEncoder(text => /一般对话|查找文件/u.test(text) || text === observed ? 0 : 1, calls);
    const ep = { ...endpoint, model: "qwen3-embedding:slot-" + expected };
    const actual = await selectTaskContext([item("a", pref)], task(query), ep, encoder);
    assert.deepEqual(actual.entries, []);
    assert.equal(calls.length, 1);
    assert.ok(calls[0]!.includes(expected) && calls[0]!.includes(observed));
  }
  const memo = [item("memo", "When drafting donor welcome emails, include the contact number.")];
  assert.deepEqual(select(memo, "Write a welcome email for a donor."), ["memo"]);
  assert.deepEqual(select(memo, "Write a welcome email."), []);
  assert.deepEqual(select(memo, "Write a closing email for a donor."), []);
});
