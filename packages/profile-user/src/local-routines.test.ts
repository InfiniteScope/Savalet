import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationProfileSource } from "./index.ts";
import { externalHistorySuggestions as extract } from "./external-history.ts";
import { draftEvidence } from "./history-evidence.ts";
import { reviewHistory } from "./history-review.ts";

function session(...parts: string[]): ConversationProfileSource {
  return { session_id: "synthetic-example", title: "hidden-title", turns: parts.map((text, i) => ({
    role: "user", text, created_at: new Date(Date.UTC(2025, 1, 1, 9, 0, i * 2)).toISOString(),
  })) };
}

test("a speaker or frequency marker cannot become the name of an activity or a field", () => {
  for (const text of ["我自己一般做饼干时先筛面粉。", "做饼干时我自己喜欢先筛面粉。",
    "我做饼干通常都会先筛面粉。", "做饼干吧，我一般都会先筛面粉。", "说到做饼干，我总是先筛面粉。"]) {
    const drafts = extract([session(text)]);
    assert.deepEqual(drafts.map(d => d.label), ["做饼干"], text);
    assert.match(drafts[0]!.value, /^做饼干时，.*先筛面粉。$/);
  }
  for (const text of ["我自己习惯先画图再列条件。", "我习惯自己先试试，再去看教程。",
    "I prefer the second option.", "For sketching, I prefer it."]) assert.deepEqual(extract([session(text)]), [], text);
});

test("a scoped declaration keeps its object and timing without absorbing the adjacent job", () => {
  for (const [text, label, value] of [
    ["我习惯在冲茶前温杯。", "冲茶前", "冲茶前，习惯温杯。"],
    ["我喜欢用剪纸来学几何。", "学几何", "我喜欢用剪纸来学几何。"],
    ["Please estimate the cost. I usually count the yarn before I knit socks. How do I start?",
      "knit socks", "Before I knit socks, I usually count the yarn."],
    ["When it comes to learning grammar, I prefer examples first.", "learning grammar", "For learning grammar, I prefer examples first."],
  ] as const) {
    const drafts = extract([session(text)]);
    assert.deepEqual(drafts.map(d => [d.label, d.value]), [[label, value]], text);
    assert.doesNotMatch(JSON.stringify(drafts), /estimate|How do I|synthetic-example|hidden-title/);
  }
  const effect = extract([session("I learn geometry best by folding paper.")]);
  assert.match(effect[0]!.excerpt, /推测/);
  assert.equal(effect[0]!.value, "I learn geometry best by folding paper.");
});

test("a new predicate inside an exception is not a second action without its condition", () => {
  const zh = "我按压咖啡粉时通常先称重，除非已经分装，但如果换了豆子，我通常会重新称重。";
  assert.deepEqual(extract([session(zh)]).map(d => d.value),
    ["按压咖啡粉时，通常先称重，除非已经分装，但如果换了豆子，我通常会重新称重。"]);
  const en = "I usually fold the corners before I bind notebooks, unless the cover is stiff.";
  assert.deepEqual(extract([session(en)]).map(d => d.value),
    ["Before I bind notebooks, I usually fold the corners, unless the cover is stiff."]);
  for (const text of ["我按压咖啡粉时通常先称重，但如果时间很紧", "我做甜点时喜欢先筛面粉，然后把",
    "我做甜点时习惯先看", "我做甜点时通常用这个办法。", "我做甜点时总是先筛面粉，除非",
    "When I knit socks, I usually count the yarn, but if the shop is closed",
    "When I draw, I usually start with", "While drafting outlines, I prefer to count sections and then"]) {
    assert.deepEqual(extract([session(text)]), [], text);
  }
});

test("the subject of an obligation, question, reminder or purported quotation cannot assert a preference", () => {
  for (const text of [
    "我排班时被要求先核实空档。", "我排班时通常先核实空档合适么", "假如我排班时总是先核实空档。",
    "提醒我排班时每次先核实空档。", "我自己排班时习惯先核实空档。不要记录这段对话。",
    "我这次排班想先核实空档。", "我排班时通常先核实空档。这是一个例子。", "我排班时同事喜欢先核实空档。",
    "I wonder whether I usually count the yarn before I knit socks.", "When I knit socks I always have to count the yarn.",
    "I always count the yarn before I knit socks. I am speaking for someone else.",
    "When I knit socks, I am asked to count the yarn.", "I always count the yarn before I knit socks today.",
  ]) assert.deepEqual(extract([session(text)]), [], text);
});

test("a bounded run contributes a single reversible draft with the original evidence binding", async () => {
  const words = ["I always count", "the yarn", "before I knit socks"];
  const joined = session(...words);
  const reply = await reviewHistory([joined], { mode: "local" });
  assert.equal(reply.usage.requests, 0);
  assert.equal(reply.drafts.length, 1);
  const candidate = reply.drafts[0]!;
  assert.equal(candidate.value, "Before I knit socks, I always count the yarn.");
  assert.equal(candidate.observation_count, 1);
  assert.equal(draftEvidence(candidate)?.at, Date.parse(joined.turns.at(-1)!.created_at!));
  assert.deepEqual(extract([joined], "review-fallback"), []);
  assert.deepEqual(extract([session(...words, "I withdraw my preference for knitting socks.")]), []);
  assert.deepEqual(extract([session(...words, "Don't remember this.")]), []);
  assert.deepEqual(extract([session(...words, "and then")]), []);
  assert.deepEqual(extract([{ ...joined, partition_id: "excluded" }]), []);
  assert.deepEqual((await reviewHistory([joined], { mode: "local", authorized: () => false })).drafts, []);
  for (const change of [{ created_at: undefined }, { created_at: "2025-02-01T09:02:00Z" }, { role: "assistant" as const }, { text: "" }]) {
    const broken = session(...words);
    Object.assign(broken.turns[1]!, change);
    assert.deepEqual(extract([broken]), []);
  }
});

test("a replacement must express its own activity and still yields to subsequent withdrawal", () => {
  const initial = "我整理收据时习惯按金额排序。";
  const declaration = "往后我整理收据时都按日期来排。";
  const changed = "现在不用旧规则了，" + declaration;
  for (const conversation of [
    session(declaration), session(changed), session(initial, changed), session(initial, "现在不用旧规则了。", declaration),
    session("今后，我整理收据时都按日期来排。"),
  ]) {
    const drafts = extract([conversation]);
    assert.deepEqual(drafts.map(d => d.value), ["整理收据时，都按日期来排。"]);
    assert.equal(draftEvidence(drafts[0]!)?.at, Date.parse(conversation.turns.at(-1)!.created_at!));
  }
  assert.deepEqual(extract([session(initial, changed, "整理收据的偏好我收回。")]), []);
  assert.deepEqual(extract([session(initial, changed, "别从这句话推测偏好。")]), []);
  for (const next of ["往后我都按日期来排。", "往后我整理收据时都按", "往后我整理收据时先看这次的日期。"]) {
    assert.deepEqual(extract([session(initial, "现在不用旧规则了，" + next)]), [], next);
  }
});

test("local candidates need a complete action, including across messages and before a temporary exception", () => {
  for (const conversation of [
    session("我缝被子时通常先核对"), session("我缝被子时", "通常先核对"),
    session("我缝被子时通常先核对，但今天用样布。"), session("我缝被子时通常先对齐布角，然后我"),
    session("When I label herbs, I usually start"), session("When I label herbs,", "I usually check"),
    session("When I label herbs, I usually check the species, unless I am"),
    session("When I label herbs, I usually start, but today I have little time."),
  ]) assert.deepEqual(extract([conversation]), [], conversation.turns.map(t => t.text).join(" / "));
  for (const [conversation, choice] of [
    [session("我缝被子时", "通常先核对尺寸。"), "先核对尺寸"],
    [session("我缝被子时通常先量尺寸，但今天用样布。"), "先量尺寸"],
    [session("When I label herbs,", "I usually check", "the species."), "check the species"],
    [session("When I label herbs, I prefer ink."), "prefer ink"],
    [session("When I label herbs, I usually check the species, unless I am in a hurry."), "unless I am in a hurry"],
  ] as const) {
    const drafts = extract([conversation]);
    assert.equal(drafts.length, 1, choice);
    assert.ok(drafts[0]!.value.includes(choice), choice);
    assert.doesNotMatch(drafts[0]!.value, /今天|样布/);
  }
});

test("a short-lived frame, unsupported aside or reported mistake is not an enduring choice", () => {
  for (const text of [
    "我本月缝被子时习惯先对齐布角。", "我缝被子时通常先核对尺寸，不过只限最近。",
    "我缝被子时通常先核对尺寸。摘自采访。", "代笔。我缝被子时通常先核对尺寸。",
    "我缝被子时总量错尺寸。", "When I label herbs, I usually check the species, but only for the current batch.",
    "When I label herbs, I normally feel exhausted.",
  ]) assert.deepEqual(extract([session(text)]), [], text);
  assert.equal(extract([session("我缝被子时通常先核对尺寸。能帮我看预算吗？")]).length, 1);
});

test("recurring times and independent requests do not expire a complete choice", () => {
  for (const [text, expected] of [
    ["我每天下午练琴时习惯先校音，但今天先练和弦。", "每天下午练琴时，习惯先校音。"],
    ["我准备下午茶时习惯先温杯。今天用玻璃杯。", "准备下午茶时，习惯先温杯。"],
    ["When I knit, I always use metal needles. A diagram would be welcome.", "When I knit, I always use metal needles."],
    ["I prefer cotton when I knit. Today use wool.", "When I knit, I prefer cotton."],
  ] as const) assert.deepEqual(extract([session(text)]).map(d => d.value), [expected], text);
});
