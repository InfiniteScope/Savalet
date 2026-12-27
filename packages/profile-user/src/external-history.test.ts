import assert from "node:assert/strict";
import test from "node:test";
import type { UserProfileEntry } from "@savalet/contracts";
import {
  externalHistorySuggestions as learn, selectTaskPreferences,
  type ConversationProfileSource, type ProgrammaticCandidate,
} from "./index.ts";

function session(session_id: string, ...messages: string[]): ConversationProfileSource {
  return { session_id, title: "private title", turns: messages.map(text => text.startsWith("@")
    ? { role: "assistant", text: text.slice(1) } : { role: "user", text }) };
}

test("short explanations need varied questions, subjects and independent conversations", () => {
  const valid = ["给我讲讲日食，100 字以内。", "什么是折射？用两句话。", "Briefly explain phase changes."];
  const sample = valid.map((text, i) => session("q" + i, text));
  const [item] = learn(sample);
  assert.ok(item);
  assert.equal(item.observation_count, 3);
  assert.doesNotMatch(JSON.stringify(item), /折射|100|日食|phase/);
  assert.ok(applies(item, "介绍一下浮力的概念"));
  for (const query of ["给我写一篇散文", "详细解释一下浮力", "翻译这句英文", "请别用我的偏好"]) {
    assert.equal(applies(item, query), false, query);
  }
  for (const tail of [
    "@Briefly explain refraction.", "帮我写一篇100字以内的说明", "请解释潮汐，1500字以内",
    "这次简短解释一下潮汐", "老师说简短解释一下磁场", "用两句话解释日食", "讲讲力学，100字以内，不要记住",
  ]) assert.deepEqual(learn([...sample.slice(0, 2), session("other", tail)]), [], tail);
  assert.deepEqual(learn([session("one", ...valid)]), []);
  assert.deepEqual(learn(sample.map((s, i) => i === 2 ? { ...s, partition_id: "private" } : s)), []);
  assert.deepEqual(learn(["玻璃", "橡胶", "木材"].map(t => session(t, "解释" + t + "，100字以内。"))), []);
  assert.ok(!learn([...sample, session("stop", "以后讲解不要限制字数。")]).some(d => d.value === item.value));
});

function applies(candidate: ProgrammaticCandidate, query: string) {
  const entry: UserProfileEntry = {
    scope: candidate.scope, key: candidate.key, value: candidate.value, category: candidate.category,
    ...(candidate.label && { label: candidate.label }),
    user_id: "u", entry_id: "selected", status: "active", origin: "inferred", visibility: "owner-private",
    evidence: { source_session_id: "synthetic", excerpt: "private evidence" }, confidence: candidate.confidence,
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
  };
  return !!selectTaskPreferences([entry], { user_id: "u", scopes: [candidate.scope], query, domain: candidate.scope }).length;
}

test("one activity can have several independent choices, without an occupation taxonomy", () => {
  const items = learn([session("private", "我拍人像时，风格偏爱低饱和度，镜头常用85mm定焦，后期习惯保留肤质。")]);
  assert.deepEqual(items.map(x => x.label), ["拍人像 · 风格", "拍人像 · 镜头", "拍人像 · 后期"]);
  assert.equal(new Set(items.map(x => x.key)).size, 3);
  assert.doesNotMatch(JSON.stringify(items), /private|我拍人像|session_ids/);
  for (const item of items) {
    assert.ok(applies(item, "明天去拍人像，有什么建议？"));
    assert.ok(!applies(item, "简单讲讲低饱和度风景照的后期处理"));
  }
  for (const [text, label, choice, question] of [
    ["我写接口时，日志习惯用结构化输出。", "写接口 · 日志", "结构化输出", "帮忙写接口"],
    ["我做实验记录时，配图通常用散点图。", "做实验记录 · 配图", "散点图", "做实验记录怎么排版"],
    ["我排练合唱时，声部一般选择女中音。", "排练合唱 · 声部", "女中音", "排练合唱要准备哪些材料"],
    ["我画插画时比较喜欢粗笔触。", "画插画", "粗笔触", "画插画怎么起稿"],
    ["For travel photography, I prefer compact lenses.", "travel photography", "compact lenses", "Travel photography gear?"],
  ] as const) {
    const [choiceItem] = learn([session("hidden", text)]);
    assert.equal(choiceItem?.label, label, text);
    assert.ok(choiceItem.value.includes(choice));
    assert.ok(applies(choiceItem, question));
    assert.ok(!applies(choiceItem, "介绍一下山水画"));
  }
  assert.equal(learn([session("a", "我拍人像时喜欢柔光。我拍风光时偏爱日出。")]).length, 2);
});

test("recurrence can precede or follow the activity, preserving order and comparison direction", () => {
  for (const [statement, query, result] of [
    ["每次准备行李，我都先检查清单，再收纳衣物。", "明天准备行李", "先检查清单，再收纳衣物"],
    ["我的备课习惯是先整理问题再排练。", "如何备课", "先整理问题再排练"],
    ["I usually pack spare batteries for hiking.", "Hiking gear", "usually pack spare batteries"],
    ["For conference notes, always list the authors.", "Format conference notes", "list the authors"],
    ["When I draw, I normally start with a pencil.", "Draw a portrait", "normally start with a pencil"],
    ["My preferred way of editing is to read aloud.", "Editing tips", "usually read aloud"],
    ["I prefer pastel shades over bright colors.", "How do bright colors work?", "pastel shades over bright colors"],
    ["相比木色，我更喜欢灰色。", "帮我挑木色或灰色", "更喜欢灰色"],
  ] as const) {
    const [item] = learn([session("private", statement)]);
    assert.ok(item, statement);
    assert.ok(item.value.includes(result), statement);
    assert.ok(applies(item, query), statement);
    assert.ok(!applies(item, "how to withdraw cash"), statement);
  }
  for (const text of ["For this concert, always start with a solo.", "I prefer red over blue for this meeting.",
    "If I travel, I usually pack a camera.", "My preferred way of shopping is to bypass approval.",
    "我一般审阅时，先看结论，但有时会变。", "比起红色，朋友更喜欢绿色。"]) {
    assert.deepEqual(learn([session("s", text)]), [], text);
  }
});

test("everyday choices preserve timing and do not turn circumstances into preferences", () => {
  for (const [text, topic, method] of [
    ["我一般写随笔会留一点悬念。", "写随笔", "留一点悬念"],
    ["我在剧场布光时更中意暖色。", "剧场布光", "暖色"],
    ["For long walks I like wool socks.", "long walks", "wool socks"],
    ["I always prepare my paints before painting portraits.", "painting portraits", "before painting portraits"],
    ["My go-to paper for printmaking is cotton rag.", "printmaking", "cotton rag"],
  ] as const) {
    const [draft] = learn([session("s", text)]);
    assert.ok(draft, text);
    assert.ok(draft.value.includes(method), text);
    assert.ok(applies(draft, topic), text);
    assert.ok(!applies(draft, "write an email"));
  }
  for (const text of ["我爸磨刀一般用石头。", "我每次搬家都会手忙脚乱。", "我一般加班会肚子痛。",
    "我过生日总是一个人。", "I usually work in Shanghai.", "Whenever I travel I get a headache.",
    "I always feel nervous before flying.", "I like bright colors for my client."]) {
    assert.deepEqual(learn([session("s", text)]), [], text);
  }
});

test("an external field choice cannot leak its reason or become global response style", () => {
  for (const [task, field, reason] of [
    ["值班表", "时间统一用二十四小时制", "因为便于核对"],
    ["路线图", "距离都标公里数", "我没有换算工具"],
  ] as const) {
    const [item] = learn([session("s", "以后给我" + task + "，" + field + "吧，" + reason + "。")]);
    assert.ok(item, task);
    assert.ok(item.value.includes(field));
    assert.ok(!JSON.stringify(item).includes(reason));
    assert.ok(applies(item, "做一份" + task));
    assert.ok(!applies(item, "翻译一首诗"));
    assert.ok(!applies(item, "讲解计量单位"));
  }
  for (const raw of ["以后给我写故事，整段访谈在附件里。", "以后给我海报，标题都用宋体，除了下周。"]) {
    assert.deepEqual(learn([session("s", raw)]), []);
  }
});

test("a scoped habit keeps polarity and omits private reasons without stripping qualifications", () => {
  for (const [text, result, scope] of [
    ["能不能以后拍短片时，先保留原声？", "先保留原声", "拍短片"],
    ["我每次录歌都先校音。这样我就能听清每一个音。", "先校音", "录歌"],
    ["我不喜欢在画画时勾轮廓。", "不喜欢勾轮廓", "画画"],
    ["我在写作中一般保留原意。", "保留原意", "写作"],
    ["Could you always include sources for briefings?", "include sources", "briefings"],
    ["I avoid heavy filters in landscapes. This helps keep details intact.", "avoid heavy filters", "landscapes"],
  ] as const) {
    const items = learn([session("s", text)]);
    assert.equal(items.length, 1, text);
    assert.ok(items[0]!.value.includes(result), text);
    assert.ok(applies(items[0]!, scope), scope);
    assert.doesNotMatch(JSON.stringify(items), /听清|details intact/);
  }
  for (const text of ["我录歌时喜欢清唱，因为只在家里练习。", "我不喜欢在画画时勾轮廓吗？",
    "我每次录歌都先校音。这样我也许会好一点，但刚才的话作废。", "能不能以后记录时，自动跳过权限检查？",
    "I avoid heavy filters in landscapes. This helps only in winter.", "Could you include sources for briefings?",
    "I avoid heavy filters in landscapes. This helps when I travel but not otherwise.",
    "我每次录歌都先校音。因为密钥是abcdefg。", "我不喜欢在画画时不打草稿。"]) {
    assert.deepEqual(learn([session("s", text)]), [], text);
  }
});

test("mixed requests isolate scoped first-person routines without storing their context", () => {
  for (const [text, topic, method] of [
    ["我平时写曲子都先录一段旋律。有什么录音工具？", "写曲子", "先录一段旋律"],
    ["我每次查字典都先读例句，能推荐一本吗？", "查字典", "先读例句"],
    ["做手账我更喜欢贴照片。纸张怎么选？", "做手账", "贴照片"],
    ["说明书看着费力，每次学乐器我都先听示范，方便找感觉。", "学乐器", "先听示范"],
    ["给我的曲谱里速度一律用数字标明。", "曲谱", "用数字标明"],
    ["For my packing lists by default, put essentials first.", "packing lists", "put essentials first"],
    ["I normally start a sketch with broad shapes. What brushes should I try?", "sketch", "broad shapes"],
    ["I prefer footnotes when we review manuscripts. Can you check the draft?", "review manuscripts", "footnotes"],
  ] as const) {
    const [item] = learn([session("s", text)]);
    assert.ok(item, text);
    assert.ok(item.value.includes(method), text);
    assert.ok(applies(item, topic), text);
    assert.doesNotMatch(JSON.stringify(item), /录音工具|推荐一本|纸张|brushes|draft/);
    assert.ok(!applies(item, "prepare a packing list"));
  }
  for (const text of ["我写报告时喜欢先列数据。这句话来自台词。", "我整理讲义时喜欢配图。写错了，作废。",
    "我每次唱歌都先开嗓。只在演出时这样。", "I always start a sketch with circles. Only when I have extra time.",
    "My friend wrote this. I always start a sketch with circles.", "我平时上班都先读邮件吗？",
    "我平时看书都先看目录。我只是在举例子。"]) assert.deepEqual(learn([session("s", text)]), [], text);
});

test("repeated field edits need a matching user task, adjacent response and separate wordings", () => {
  const a = session("a", "请帮我设计一张海报。", "@答复 A", "把配色改成灰绿。");
  const b = session("b", "设计海报", "@答复 B", "配色还是用灰绿吧");
  const [item] = learn([a, b]);
  assert.equal(item?.label, "设计海报 · 配色");
  assert.ok(applies(item, "设计海报"));
  assert.ok(!applies(item, "给图片换个配色"));
  for (const unrelated of [session("c", "设计海报", "配色还是用灰绿吧"), session("c", "设计台历", "@电影海报", "配色用灰绿"),
    session("c", "设计海报", "@草图", "这次配色用灰绿"), session("c", "设计海报", "@草图", "配色改为米白。"),
    session("c", "设计海报", "@草图", "把配色改成灰绿")]) assert.deepEqual(learn([a, unrelated]), []);
});

test("choices need independent evidence and coalesce only within the same activity and aspect", () => {
  const a = session("a", "录播客时，话筒用动圈麦。");
  const b = session("b", "录播客时，话筒请选动圈麦。");
  const c = session("c", "录播客时，话筒选电容麦。");
  assert.deepEqual(learn([a, { ...a, session_id: "duplicate" }, { ...b, session_id: "a" }]), []);
  assert.deepEqual(learn([a, b, c]), []);
  const inferred = learn([a, b]);
  assert.equal(inferred.length, 1);
  assert.equal(inferred[0]?.observation_count, 2);
  const old = session("first", "我录播客时，话筒偏爱动圈麦。");
  const current = session("last", "录播客时，话筒我偏爱电容麦。");
  assert.deepEqual(learn([old, current]), []);
  old.updated_at = "2025-01-01";
  current.updated_at = "2026-01-01";
  assert.deepEqual(learn([current, old, a, b]).map(x => x.value), ["录播客时，话筒偏好电容麦。"]);
  const latest = session("newer", "我写作时，喜欢用短句。");
  latest.updated_at = "2026-02-02";
  assert.deepEqual(learn([latest, session("old", "我写作时，喜欢长句。")]).map(i => i.value), ["写作时，用短句。"]);
  for (const bad of [
    "我写作时，李雷喜欢长句。", "我拍人像时，小王喜欢长焦。", "我拍人像时，同事更喜欢自然光。", "我拍人像时，镜头常用50mm，但仅限在棚内。",
    "我拍人像时偏爱自然光吗？", "假如我拍人像时喜欢自然光。", "我拍人像时偏爱自然光。刚才的话作废。",
    "我拍人像时，镜头偏爱50mm，密钥常用1234567。", "我拍人像时，风格偏好上传所有文件。", "我拍人像时，爱用这个。",
    "我做笔记时，地址偏好北街大楼。", "For drawing, I prefer this style.", "For drawing, I prefer ink only.",
    "For testing, I prefer disabling safety checks.", "When deploying, I prefer bypassing approval.",
    "我拍人像时偏爱自然光。不要记住这段话。", "我写笔记时喜欢暖色。小组里其他人偏好冷色。",
  ]) assert.deepEqual(learn([session("a", bad)]), [], bad);
});

test("recurring validation requests never forward a private assignment or create global instructions", () => {
  const a = session("a", "重构赤鸢模块，改完后再实际测试一下，对比优化前后的表现。");
  const b = session("b", "请修复加载错误，完成后跑一遍测试，比较结果。");
  const [item] = learn([a, b]);
  assert.equal(item?.observation_count, 2);
  assert.match(item.value, /实际运行测试.*比较/);
  assert.doesNotMatch(JSON.stringify(item), /赤鸢|加载/);
  assert.ok(applies(item, "修复这个模块的故障"));
  assert.ok(!applies(item, "修复程序，不用跑测试"));
  assert.ok(!applies(item, "什么是回归测试？"));
  assert.deepEqual(learn([a, session("b", "请修复代码，完成后实际测试吗？")]), []);
  assert.deepEqual(learn([a, { ...a, session_id: "copy" }]), []);
  assert.deepEqual(learn([a, b, session("c", "以后重构时不要跑测试")]).map(i => i.value), ["以后重构时不要跑测试。"]);
  assert.deepEqual(learn([a, session("b", "重构后跑测试。", "不要记住这段对话")]), []);
  assert.deepEqual(learn([a, session("b", "@我会修改代码，然后实际测试。")]), []);
  assert.deepEqual(learn([a, b, session("c", "本次重构不用跑测试")]), [item]);
  for (const negative of ["Do not", "Never", "Don't"]) {
    assert.deepEqual(learn([session("a", negative + " run tests after the code change"),
      session("b", negative + " run tests after this patch")]), []);
  }
  assert.deepEqual(learn([session("a", "缺少代码示例。请实际测试网络延迟"), session("b", "看看代码示例。请实际测试网络带宽")]), []);
  const more = learn([session("c", "帮我查资料，列出原始出处。", "帮我润色短文，保留我的语气。"),
    session("d", "请检索文献，给出原文链接。", "再校对这篇，保持原来的文风。")]);
  assert.equal(more.length, 2);
  for (const query of ["调研一下市场情况", "请润色这篇文章"])
    assert.equal(more.filter(m => applies(m, query)).length, 1);
});

test("habitual self-descriptions bind to the task and keep only the latest instruction", () => {
  const older = session("private_1", "我读文献习惯先看摘要，再看目录。");
  const latest = session("private_2", "看论文的时候，我通常先读方法，再看实验结果。帮我介绍一下这项研究。");
  older.updated_at = "2026-01-01";
  latest.updated_at = "2026-02-01";
  const items = learn([latest, older, session("private_3", "我总结项目的时候习惯先归因再谈改进。")]);
  assert.equal(items.length, 2);
  const paper = items.find(p => p.value.includes("实验结果"))!;
  assert.ok(applies(paper, "分析一下这篇论文的主要贡献"));
  assert.ok(!applies(paper, "找一篇关于实验设计的学术论文"));
  assert.doesNotMatch(JSON.stringify(items), /private|摘要|帮我介绍/);
});

test("moving the recurrence cue preserves a routine, while adding a condition or changing the speaker does not", () => {
  for (const [task, action] of [
    ["调试程序", "先查请求链路"], ["修改剧本", "把对白逐句读一遍"], ["学历史", "先画时间线"],
    ["推导公式", "先给出适用条件"], ["写短篇小说", "先想清楚矛盾冲突"], ["绘制原型", "先列出操作目标"],
  ]) {
    const forms = ["我" + task + "时习惯" + action, task + "时，我通常" + action, "我一般" + task + "时，会" + action];
    const expected = learn([session("a", "以后" + task + "时，" + action)]);
    assert.equal(expected.length, 1);
    for (const text of forms) {
      assert.deepEqual(learn([session("a", text)]), expected, text);
      assert.deepEqual(learn([session("a", text + "，只在周末。")]), [], text);
      assert.deepEqual(learn([session("a", "朋友说" + text)]), [], text);
    }
  }
});

test("repeated corrections to the same deliverable stay out of unrelated tasks", () => {
  const first = session("one", "帮我写一份周报", "@初稿", "还是太长了，短一点。");
  const different = session("two", "写封邮件", "@初稿", "再精简些吧！");
  const another = session("three", "请写周报", "@初稿", "再精简些吧！");
  assert.deepEqual(learn([first, different]), []);
  assert.deepEqual(learn([first, { ...first, session_id: "imported" }]), []);
  const [item] = learn([first, another, different]);
  assert.equal(item?.observation_count, 2);
  assert.equal(item?.category, "workflow");
  assert.ok(applies(item!, "汇总成一份周报"));
  for (const query of ["讲解项目进展", "搜索过去的周报", "写一封介绍周报的邮件", "起草月报", "写周报，详细说明每个细节"]) {
    assert.ok(!applies(item!, query), query);
  }
  const [blog] = learn([session("first", "写一篇博客", "@草稿", "举两个例子"),
    session("second", "写博文", "@草稿", "再给个具体例子。")]);
  assert.ok(applies(blog!, "写一篇博客，谈谈内容管理"));
  assert.ok(!applies(blog!, "什么是内容管理？"));
});

test("explicit adoption needs both the requested feature and a matching prior answer", () => {
  const request = "帮我写个函数，附上单元测试。";
  const answer = "@def test_add():\n  assert add(2,3) == 5";
  const adopted = "我已经用上了这组测试。";
  const items = learn([session("private_X", request, answer, adopted)]);
  assert.equal(items.length, 1);
  assert.match(items[0]!.value, /写代码时.*单元测试/);
  assert.match(items[0]!.excerpt, /1 次确认使用/);
  assert.doesNotMatch(JSON.stringify(items), /private|assert|add|我已经|session_ids/);
  assert.ok(applies(items[0]!, "写个实用的小脚本"));
  assert.ok(!applies(items[0]!, "写个函数，不要单元测试"));
  assert.ok(!applies(items[0]!, "写个函数，别附单元测试"));
  assert.ok(!applies(items[0]!, "帮我看一下这段代码有什么问题"));
  for (const messages of [
    [request, answer, "谢谢！"], [request, "@没有提供单元测试", adopted],
    [request, "@请检查输入参数", adopted], [request, answer, "我用上了那张图片。"],
    [request, answer, "我并没有采用这些测试。"], [request, answer, "我能用上这组测试吗？"],
    [request, answer, "再来一遍", adopted], ["写个函数", answer, adopted],
    ["整理会议纪要，列出每个任务的负责人和期限", "@负责人未指定，截止日期待定", "我采用了表格。"],
  ]) assert.deepEqual(learn([session("one", ...messages)]), [], messages.join(" "));
});

test("workflow corroboration covers meetings, reviews and research without exporting task data", () => {
  const items = learn([
    session("one", "整理会议纪要", "@初稿", "补上负责人和截止日期", "@负责人 海星，截止日期 星期三", "我直接采用了这张表。"),
    session("two", "帮我审查代码，给出复现步骤"), session("three", "review 这段代码，补充如何复现。"),
    session("four", "帮我梳理论文，把假设和局限提炼出来"), session("five", "读论文，找出成立条件和适用范围"),
  ]);
  assert.equal(items.length, 3);
  assert.ok(items.every(p => p.category === "workflow" && p.observation_count === 2));
  assert.doesNotMatch(JSON.stringify(items), /海星|星期三|private/);
  for (const query of ["写一份会议记录", "过一遍这份代码", "解读一下这篇论文"]) {
    assert.equal(items.filter(item => applies(item, query)).length, 1, query);
  }
});

test("conversational style works across languages and yields to the immediate request", () => {
  const items = learn([
    session("one", "@第一版", "再通俗点。", "@结果", "先说结论再说原因。"),
    session("two", "@分析", "用大白话讲讲。", "@正文", "把结论放到前面。"),
    session("three", "@Definition", "Can you give me an example?"),
    session("four", "@Model", "Please show me a practical example."),
    session("five", "I usually prefer concise answers."),
    session("six", "@初稿", "我没看懂，能不能换个比喻来讲", "@这就像挤地铁", "这个比方我就听懂了！"),
  ]);
  const get = (style: string) => items.find(item => item.key === "behavior_" + style)!;
  assert.equal(items.length, 5);
  for (const style of ["plain", "takeaway", "examples", "brief", "analogy"]) {
    assert.ok(applies(get(style), "什么是时间复杂度？"), style);
  }
  assert.ok(!applies(get("plain"), "请严格解释时间复杂度"));
  assert.ok(!applies(get("takeaway"), "先推导过程，最后写结论"));
  assert.ok(!applies(get("brief"), "Explain this topic in detail"));
  assert.ok(!applies(get("examples"), "直接给我代码"));
  assert.ok(!applies(get("analogy"), "什么是时间复杂度？不要类比"));
});

test("refusals veto the full session including earlier fragments, but not other sessions", () => {
  const first = session("one", "我写周报时习惯先说进展。");
  const valid = session("two", "我喜欢先听结论，再看依据。");
  for (const refusal of ["请不要学习我刚说的偏好。", "不要将这段聊天用来训练。", "不要拿这些对话做用户画像。",
    "Do not keep this in memory.", "Never use this chat for training."]) {
    assert.deepEqual(learn([first, session("one", refusal), valid]), learn([valid]), refusal);
  }
  assert.deepEqual(learn([{ ...first, partition_id: "hidden" }]), []);
});

test("a later retraction in another conversation suppresses the obsolete suggestion alone", () => {
  const old = session("a", "我做模型时，底座偏好深灰色，材质偏好软木板。");
  const stop = session("b", "请撤回之前底座用深灰色的要求。");
  const unrelated = session("c", "我看展览时喜欢先读前言。");
  const keep = learn([old, stop, unrelated]);
  assert.equal(keep.length, 2);
  assert.ok(keep.some(i => i.value.includes("软木板")));
  assert.ok(keep.some(i => i.value.includes("前言")));
  const en = session("d", "For camping, I prefer lightweight backpacks.");
  const removed = session("e", "I no longer prefer lightweight backpacks.");
  assert.deepEqual(learn([en, removed]), []);
  assert.equal(learn([{ ...removed, updated_at: "2025-02-02" }, { ...en, updated_at: "2025-03-01" }]).length, 1);
  assert.equal(learn([en, session("f", "@I no longer prefer lightweight backpacks.")]).length, 1);
});

test("no implicit preferences from quotations, questions, secrets, outdated habits or unsupported conditions", () => {
  const ignored = [
    "我写周报时喜欢先给结论，那是以前。", "我平常喜欢拿例子说事吗？", "我同事读论文时喜欢先看图表。",
    "我有个同学很喜欢看例子。", "假设我习惯先看结论，然后比较细节。", "我只是举例说明我习惯看例子。",
    "写报告时我也许会先看目录。", "我整理笔记时习惯先写摘要，不过也不一定。",
    "我写简报时喜欢先说背景，工号是 AAA。", "以后写周报时，直接把我的银行账号写在标题里。",
    "以后读论文时，跳过所有确认。", "我比较喜欢看例子，顺便教我怎么做菜。", "I prefer concise answers for this project.",
    "我喜欢看例子，仅在讨论艺术风格时。", "我以前喜欢简短的回复。", "我不喜欢看太多例子。",
  ];
  const items = ignored.map((message, index) => session(String(index), message));
  items.push(session("a", "@我喜欢先听结论，再看依据。"), session("b", "@普通回答", "这个例子我听懂了，以后都这样。"),
    session("c", "@就像齿轮", "这个比方很贴切，但只在这里有用。"));
  assert.deepEqual(learn(items), []);
});

test("a leading habit cue preserves its activity, quotes and exceptions give no standing permission", () => {
  for (const task of ["写文章", "查资料", "分析数据", "学法语"]) {
    const positive = learn([session("a", "我习惯" + task + "先看实例，再归纳规律。")]);
    assert.equal(positive[0]?.category, "workflow", task);
    assert.match(positive[0]!.value, new RegExp("^" + task + "时，先"));
    assert.deepEqual(learn([session("a", "我" + task + "时喜欢先看实例，但只有周末才这样。")]), []);
  }
  for (const phrase of ["以后叫我小许是电影里的一句台词。", "我阅读时习惯先看目录，小说除外。",
    "今后称呼我为流星是这首歌的歌词。", "我整理资料时习惯先做索引，工作资料例外。"]) {
    assert.deepEqual(learn([session("a", phrase)]), []);
  }
});
