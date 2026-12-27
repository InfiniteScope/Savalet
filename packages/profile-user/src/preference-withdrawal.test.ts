import assert from "node:assert/strict";
import test from "node:test";
import type { UserProfileEntry } from "@savalet/contracts";
import type { LlmGateway } from "@savalet/llm-gateway";
import { analyzeConversationHistoryProgrammatically as replay, externalHistorySuggestions as local,
  historyWindow, prepareHistoryDrafts, reviewHistory, type ConversationProfileSource, type UpsertProfileInput } from "./index.ts";

const report = "我写周报时习惯先给结论。";
const label = "写周报的偏好";
const notes = "我写笔记时习惯先给结论。";
const start = Date.UTC(2026, 0, 2);
function chat(id: string, texts: string[], time?: number): ConversationProfileSource {
  return { session_id: id, title: "", turns: texts.map((text, i) => ({
    role: text.startsWith("@") ? "assistant" : "user", text: text.replace(/^@/, ""),
    ...(time !== undefined && { created_at: new Date(time + i * 1000).toISOString() }),
  })) };
}
const stale = { kind: "explicit", topic: "写周报", axis: "顺序", choice: "先给结论", ids: ["m1"], quote: report };

test("releasing a standing choice can end with an indirect question", () => {
  for (const text of ["我现在不固定了，看当天需要什么。", "现在没有固定要求了，取决于重点是什么"]) {
    assert.equal(local([chat("one", [report, text], start)]).length, 0, text);
  }
  for (const text of ["我可以取消什么？", "我撤回偏好么", "我现在不固定了么。", "我现在不固定了，看当天需要什么？",
    "这周不固定了，取决于重点是什么"]) {
    assert.equal(local([chat("one", [report, text], start)]).length, 1, text);
  }
});
function model(items: unknown[], sent: string[] = []): LlmGateway {
  return { async generate(prompt) {
    sent.push(prompt.dynamic_suffix.join(""));
    return { text: JSON.stringify({ items }), usage: { input_tokens: 10, output_tokens: 5, model_calls: 1,
      model_tier: "fast", cached_tokens: 0, latency_ms: 1 } };
  } };
}

test("an immediate clarification can retire one statement before local extraction, replay and review", async () => {
  const binding = "When I bind books, I always use linen thread.";
  const denied = { kind: "explicit", topic: "bind books", axis: "thread", ids: ["m1"],
    choice: "use linen thread", quote: binding };
  for (const texts of [
    [report + "我改主意了。"],
    [report, "刚在复述同学的原话。接下来再讨论。"],
    [report, "我反悔了。现在还没想好。"],
    [binding, "I've changed", "my mind."],
    [binding, "That was how I worked as a trainee. I no longer do that."],
    [binding, "@Is that still your routine?", "No, I stopped doing that. I am undecided now."],
    [binding, "Sorry, I was repeating my brother's words. I have no set routine."],
  ]) {
    const input = [chat("a", texts, start)];
    const snapshot = structuredClone(input);
    const sent: string[] = [];
    const reviewed = await reviewHistory(input, { mode: "deep", model: model([stale, denied], sent) });
    for (const drafts of [local(input), replay(input), reviewed.drafts]) {
      assert.doesNotMatch(JSON.stringify(drafts), /给结论|linen thread/, texts.join("/"));
    }
    assert.doesNotMatch(JSON.stringify(historyWindow(input, "hybrid")) + sent.join(""), /给结论|linen thread/);
    assert.deepEqual(input, snapshot);
  }
});

test("an ownership clarification preserves only the prior evidence, never someone else's habit", () => {
  const prior = "我写便签时一般先标日期。";
  for (const learn of [local, replay]) {
    const baseline = learn([chat("a", [prior], start)]);
    assert.equal(baseline.length, 1);
    for (const reply of ["那是我自己的习惯。", "其实是我本人的偏好。", "那是我写便签时的习惯。",
      "那是我小时候养成的习惯，现在也照做。", "刚才不是在转述，是我自己的习惯。"]) {
      assert.deepEqual(learn([chat("a", [prior, reply], start)]), baseline, reply);
      assert.deepEqual(learn([chat("a", [reply], start)]), [], reply);
    }
    for (const reply of ["那是我家人的习惯。", "那是我自己团队的要求。", "那不是我自己的习惯。",
      "那是我本人的习惯，但我现在不用了。", "那是我自己的习惯，但别保存。", "我没有固定的顺序。"]) {
      assert.deepEqual(learn([chat("a", [prior, reply], start)]), [], reply);
    }
  }
});

test("a clarification cannot borrow a speaker, a named object or a later thread", () => {
  const old = chat("a", [report], start);
  const late = chat("a", [report, "我改主意了。"], start);
  late.turns[1]!.created_at = new Date(start + 46_000).toISOString();
  for (const learn of [local, replay]) {
    const baseline = learn([old]);
    assert.equal(baseline.length, 1);
    for (const reply of ["@我改主意了。", "我没有反悔。", "刚才那个预约我取消了。", "我改主意了吗？"]) {
      assert.deepEqual(learn([chat("a", [report, reply], start)]), baseline, reply);
    }
    assert.deepEqual(learn([late]), baseline);
    assert.deepEqual(learn([old, chat("b", ["我反悔了。"], start + 1_000)]), baseline);
    assert.deepEqual(learn([chat("a", [report, "我反悔了。", report], start)]), baseline);
    assert.deepEqual(learn([chat("a", [report, "我反悔了。"])]), []);
  }
});

test("a named retraction has the same local result across adjacent message boundaries", () => {
  for (const learn of [local, replay]) for (const at of [start, undefined]) {
    const run = (...tail: string[]) => learn([chat("s", [report, ...tail], at)]).map(d => d.value);
    assert.deepEqual(run(), ["写周报时，先给结论。"]);
    for (const tail of [[label + "我收回"], [label, "我收回"], ["我撤回" + label],
      ["关于" + label + "，", "嗯。", "这条我撤回。"], [label, "这个默认", "我撤了"]]) {
      assert.deepEqual(run(...tail), [], tail.join("/"));
    }
    for (const tail of [["海报配色的偏好", "我收回"], [label, "换个话题吧", "我收回"],
      [label, "海报配色", "我收回"], [label, "@好的", "我收回"], ["@" + label, "我收回"],
      [label, "我没说要撤回"], [label, "这次我收回"], [label, "我不收回"], [label, "收回吗？"],
      [label, "同事说我收回"], [label, "“我收回”"], ["朋友" + label, "我收回"], [label, "今天的例外", "我撤了"],
      ["今天" + label, "我收回"], [label, "如果我收回呢"], [label, ...Array(8).fill("嗯"), "我收回"]]) {
      assert.deepEqual(run(...tail), run(), tail.join("/"));
    }
    assert.deepEqual(run(label, "我收回", report), run());
    assert.deepEqual(run(notes, label, "我收回"), ["写笔记时，先给结论。"]);
    assert.deepEqual(run(notes, label, "我收回", "写笔记的偏好", "我收回"), []);
  }
});

test("additive withdrawals do not lose their second subject or consume an uncertain statement", () => {
  for (const learn of [local, replay]) {
    const run = (tail: string) => learn([chat("s", [report, notes, label, "我收回", "写笔记的偏好", tail], start)]);
    for (const tail of ["我也收回", "这条我也撤回了啊", "嗯，那条我同样取消。", "这项也一并撤销吧。"]) {
      assert.deepEqual(run(tail), [], tail);
    }
    for (const tail of ["我差点也收回", "我还没有收回", "如果我也收回", "我是否也该撤回", "这条我不撤回", "我也撤回吗"]) {
      assert.deepEqual(run(tail).map(d => d.value), ["写笔记时，先给结论。"], tail);
    }
  }
});

test("a withdrawal of an English experience needs the full subject and action, even across clauses", () => {
  const old = "I enjoy poetry more when the reader pauses at every stanza.";
  const other = "I enjoy poetry more when the translator keeps the original rhyme.";
  const rows = (object: string, action = "I take it back.") =>
    historyWindow([chat("s", [old, other, "My preference for " + object, action], start)], "deep").rows.map(r => r.sample.user);
  assert.deepEqual(rows("poetry readings"), [other]);
  assert.deepEqual(rows("poetry translations", "I also take it back."), [old]);
  assert.deepEqual(rows("reading poetry", "I withdraw it too."), [other]);
  for (const target of ["poetry", "readings", "prose readings", "poetry performances", "modern poetry readings"]) {
    assert.deepEqual(rows(target), [old, other]);
  }
  for (const action of ["I nearly took it back.", "I almost withdraw it.", "I might withdraw that too."]) {
    assert.deepEqual(rows("poetry readings", action).slice(0, 2), [old, other]);
  }
  const algebra = "I understand algebra better when the explanation starts with a graph.";
  const exercise = "I understand algebra better when the exercise starts with a graph.";
  const effects = (target: string) => local([chat("s", [algebra, exercise, "My preference for " + target, "I take it back."], start)]);
  assert.deepEqual(effects("algebra explanations"), local([chat("s", [exercise], start)]));
  assert.equal(effects("analysis explanations").length, 2);
  assert.equal(effects("algebra").length, 2);
});

test("time bounds apply to the short reference, with no cross-session or cross-partition stitching", () => {
  const data = chat("s", [report, label, "我收回"], start);
  for (const [gap, count] of [[45_000, 0], [45_001, 1], [-200, 1]] as const) {
    data.turns[2]!.created_at = new Date(start + 1000 + gap).toISOString();
    assert.equal(local([data]).length, count, String(gap));
  }
  const first = chat("first", [report], start);
  const next = chat("next", [label, "我收回"], start + 60_000);
  assert.deepEqual(local([next, first]), []);
  for (const sessions of [[first, { ...next, partition_id: "private" }], [first, chat("next", [label, "我收回"])],
    [first, chat("old", [label, "我收回"], start - 60_000)],
    [chat("first", [report, label], start), chat("second", ["我收回"], start + 3000)]]) {
    assert.deepEqual(local(sessions), local([first]));
  }
});

test("a retracted field leaves other fields and messages intact in both local and review paths", async () => {
  const pack = "我挑防潮袋时，图案偏好波点，材质偏好亚麻。";
  for (const tail of [["防潮袋的图案", "这项默认", "我撤了"], ["请撤回防潮袋图案的偏好。"],
    ["防潮袋图案", "之前的设置", "我收回"]]) {
    const data = [chat("s", [pack, ...tail], start)];
    const original = structuredClone(data);
    for (const learn of [local, replay]) {
      assert.deepEqual(learn(data).map(d => d.value), ["挑防潮袋时，材质偏好亚麻。"]);
    }
    for (const mode of ["hybrid", "deep"] as const) {
      const sent: string[] = [];
      const result = await reviewHistory(data, { mode, model: model([
        { ...stale, topic: "挑防潮袋", axis: "图案", quote: "图案偏好波点", choice: "图案偏好波点" },
        { ...stale, topic: "挑防潮袋", axis: "材质", quote: "材质偏好亚麻", choice: "材质偏好亚麻" },
      ], sent) });
      assert.doesNotMatch(JSON.stringify([result, sent]), /波点|图案/);
      assert.match(sent.join(""), /材质偏好亚麻/);
      assert.equal(result.drafts.length, 1, mode);
    }
    assert.deepEqual(data, original);
  }
  assert.equal(local([chat("s", [pack, "防潮袋的容量", "我收回"])]).length, 2);
  const separate = pack.replace("波点，", "波点；");
  assert.deepEqual(local([chat("s", [separate, "防潮袋图案", "我收回"])]).map(d => d.value),
    ["挑防潮袋时，材质偏好亚麻。"]);
});

test("a later withdrawal applies to the whole verified fragment run, including a separated method", () => {
  const fragments = ["我写周报时", "习惯", "先给结论"];
  for (const tail of [[label, "我取消"], [label + "我收回"]]) {
    const data = [chat("s", [...fragments, ...tail], start)];
    assert.deepEqual(local(data), []);
    assert.deepEqual(historyWindow(data, "deep").rows, []);
  }
  const other = [chat("s", [...fragments, "海报配色的偏好", "我收回"], start)];
  assert.equal(local(other).length, 1);
  assert.deepEqual(historyWindow(other, "deep").rows.map(row => row.sample.user), fragments);
});

test("a valid quotation of a shared value cannot restore the retracted attribute", async () => {
  const sessions = [chat("s", ["我挑画册时，封面偏好墨绿，封底偏好墨绿。", "画册的封面", "我收回"])];
  for (const mode of ["hybrid", "deep"] as const) {
    const proposed = { ...stale, topic: "挑画册", quote: "偏好墨绿", choice: "偏好墨绿" };
    const check = await reviewHistory(sessions, { mode, model: model([
      { ...proposed, axis: "封面" }, { ...proposed, axis: "颜色", choice: "封面偏好墨绿" },
      { ...proposed, axis: "封底", choice: "封底偏好墨绿" },
    ]) });
    assert.equal(check.drafts.length, 1);
    assert.doesNotMatch(JSON.stringify(check), /封面/);
    assert.match(check.drafts[0]!.value, /封底/);
    assert.equal(check.memory.observations.length, 1);
  }
});

test("rejected words never reach review or provide proof, even with stale model output", async () => {
  for (const mode of ["local", "hybrid", "deep"] as const) {
    const sent: string[] = [];
    const data = [chat("s", [report, label, "我收回"])];
    const result = await reviewHistory(data, { mode, model: model([stale], sent) });
    assert.deepEqual(result.drafts, []);
    assert.deepEqual(result.memory.observations, []);
    assert.deepEqual(sent, []);
    data[0]!.turns.push(...chat("s", [notes]).turns);
    assert.equal(historyWindow(data, "deep").rows[0]?.sample.id, "m4");
    const fallback = await reviewHistory(data, { mode, model: model([stale], sent) });
    assert.doesNotMatch(JSON.stringify([fallback, sent]), /写周报|收回/);
  }
});

test("withdrawal evicts cached proof by chat and evidence, reinstatement gets its own review", async () => {
  const old = chat("s", [report, notes]);
  const info = { ...stale, topic: "写笔记", ids: ["m2"], quote: notes };
  const prior = await reviewHistory([old], { mode: "deep", model: model([stale, info]) });
  assert.equal(prior.memory.observations.length, 2);
  const changed = chat("s", [report, notes, label, "我收回"]);
  for (const mode of ["local", "hybrid", "deep"] as const) {
    const result = await reviewHistory([changed], { mode, model: model([]), memory: prior.memory });
    assert.deepEqual(result.memory.observations, prior.memory.observations.slice(1));
    assert.equal(result.usage.requests, 0);
  }
  const current = chat("s", [report, notes, label, "我收回", report]);
  const renewed = await reviewHistory([current], { mode: "deep", model: model([{ ...stale, ids: ["m5"] }]), memory: prior.memory });
  assert.equal(renewed.drafts.length, 1);
  assert.equal(renewed.drafts[0]?.observation_count, 1);
  assert.doesNotMatch(JSON.stringify(renewed.memory), /写笔记|写周报|收回|结论/);
});

test("English bare withdrawals require the same unambiguous speaker and subject", () => {
  const en = "For weekly reports, I usually start with the conclusion.";
  const scope = "My preference for weekly reports";
  const run = (...tail: string[]) => local([chat("s", [en, ...tail], start)]);
  assert.equal(run().length, 1);
  for (const tail of [[scope, "I take it back."], [scope, "I withdraw it."], [scope, "Um", "Scratch that."],
    ["I retract my preference for weekly reports."]]) assert.deepEqual(run(...tail), []);
  for (const tail of [["My preference for weekly trips", "I take that back."], [scope, "I did not retract it."],
    [scope, "For now, I withdraw it."], [scope, "@OK", "Scratch that."], ["My friend prefers weekly reports", "I retract it."]]) {
    assert.deepEqual(run(...tail), run());
  }
});

test("English inflections and noun phrases refer to the complete activity, not words in an unrelated method", async () => {
  for (const [old, topic, wrong] of [
    ["I usually start by checking the spine when I bind a notebook.", "binding notebooks", "binding magazines"],
    ["When I design a leaflet, I usually begin with the headline.", "leaflet designing", "printing leaflets"],
    ["I usually compare prices when I choose a movie.", "choosing movies", "choosing movie theaters"],
    ["When I repair a bicycle, I start by checking the chain.", "bicycle repair", "bicycle tire repair"],
    ["I usually check the scale when I draw a map.", "drawing maps", "reading maps"],
  ] as const) {
    const before = [chat("s", [old], start)];
    const input = (name: string) => [chat("s", [old, "My preference for " + name, "I withdraw it."], start)];
    assert.equal(local(before).length, 1);
    assert.deepEqual(local(input(wrong)), local(before), wrong);
    assert.equal(historyWindow(input(wrong), "deep").rows[0]?.sample.user, old);
    assert.deepEqual(replay(input(topic)), [], topic);
    for (const mode of ["local", "hybrid", "deep"] as const) {
      const sent: string[] = [];
      const reviewed = await reviewHistory(input(topic), { mode, model: model([{ ...stale, topic, quote: old }], sent) });
      assert.deepEqual(reviewed.drafts, [], topic);
      assert.deepEqual(sent, [], topic);
    }
  }
  const unrelated = "When I teach a workshop, I usually show a video about binding notebooks.";
  const later = chat("s", [unrelated, "My preference for binding notebooks", "I take that back."]);
  assert.deepEqual(historyWindow([later], "deep").rows.map(r => r.sample.user), [unrelated]);
  const travel = "For business travel, I prefer overnight trains.";
  const different = chat("s", [travel, "My preference for the travel business", "I take that back."]);
  assert.deepEqual(historyWindow([different], "deep").rows.map(r => r.sample.user), [travel]);
});

test("spoken corrections and requests to remove a preference stay bound to their source", () => {
  const old = "我练琴时通常先做手指热身。";
  const other = "我攀岩时通常先做手指热身。";
  const corrections = ["之前那个练琴的约定撤掉，现在我没有固定的做法了。",
    "先算了，刚刚我说的作废，我还没定好。", "把它从我的个人偏好里拿掉。", "请把刚才那条从个人偏好中移除。"];
  for (const correction of corrections) {
    const input = [chat("s", [other, old, correction], start)];
    for (const mode of ["deep", "hybrid"] as const) {
      assert.deepEqual(historyWindow(input, mode).rows.map(r => r.sample.user), [other], correction);
    }
    assert.deepEqual(local(input), local([chat("s", [other])]));
  }
  for (const control of ["我并没有从个人偏好中拿掉它。", "只是这次从个人偏好里拿掉。", "从个人偏好里拿掉了吗？",
    "同学说要把它从个人偏好里删掉。", "上次那个练舞的约定撤掉，我现在没有固定选择。"]) {
    assert.deepEqual(local([chat("s", [old, control], start)]), local([chat("s", [old])]), control);
  }
  const late = chat("s", [old, corrections[2]!], start);
  late.turns[1]!.created_at = new Date(start + 46_000).toISOString();
  for (const source of [late, chat("s", [old, "@嗯。", corrections[2]!], start)]) {
    assert.deepEqual(local([source]), local([chat("s", [old])]));
  }
});

test("changing one named value does not make the rejected value a global prohibition", () => {
  const old = "我录音时习惯用 WAV。";
  const keep = "我剪辑时习惯用 WAV。";
  const data = [chat("s", [old, keep, "录音那事", "WAV 不要了", "以后都换成 FLAC。"], start)];
  for (const learn of [local, replay]) {
    const drafts = learn(data).map(d => d.value);
    assert.equal(drafts.length, 2);
    assert.ok(drafts.some(value => /录音.*FLAC/.test(value)));
    assert.ok(drafts.some(value => /剪辑.*WAV/.test(value)));
    assert.ok(!drafts.some(value => /录音.*WAV/.test(value)));
  }
  assert.deepEqual(historyWindow(data, "deep").rows.map(r => r.sample.id), ["m2", "m5"]);
  const retired = [chat("s", [old, keep, "录音那事", "WAV 不要了", "以后都换成 FLAC。", "录音的偏好", "我也撤回"], start)];
  assert.deepEqual(local(retired), local([chat("s", [keep], start)]));
  assert.deepEqual(historyWindow(retired, "deep").rows.map(r => r.sample.user), [keep]);
});

const appointment = "我在办理预约时经常先按地点排列。";
const reordered = ["一直按地点排列的预约", "这个偏好我收回", "还没想好怎么排"];
const replacement = "现在不用旧规则了，往后我办理预约时都按时间来排";
const change = "往后我办理预约时都按时间来排";
function history(...messages: string[]) {
  const input = chat("booking", [appointment, ...messages], start);
  input.turns.forEach((t, i) => { t.created_at = new Date(start + 20_000 * i).toISOString(); });
  return input;
}

test("a reworded method and an obsolete rule are filtered before both single and mixed dispatch", async () => {
  const fillers = Array.from({ length: 11 }, (_, i) =>
    chat("music" + i, ["我排练第" + (i + 1) + "首曲子时习惯先默唱。"], start - (i + 1) * 1000));
  for (const tail of [reordered, ["现在不用旧规则了。"], ["现在这个规则不用了。"],
      [appointment, replacement], [appointment + replacement], [replacement]]) {
    for (const input of [[history(...tail)], [history(...tail), ...fillers]]) {
      const revised = tail.join("").includes(change);
      for (const mode of ["hybrid", "deep"] as const) {
        const sent: string[] = [];
        const result = await reviewHistory(input, { mode, model: model([
          { ...stale, topic: "办理预约", choice: "先按地点排列", quote: appointment },
        ], sent) });
        const inWindow = historyWindow(input, mode).rows.map(row => row.sample.user);
        assert.doesNotMatch(inWindow.join(""), /地点|旧规则|我收回/);
        assert.doesNotMatch(sent.join(""), /地点|旧规则|我收回/);
        assert.doesNotMatch(result.drafts.map(d => d.value).join(""), /地点/);
        if (input.length > 1) assert.match(sent.join(""), /曲子/);
        if (revised) assert.ok(inWindow.some(t => t.includes(change)));
      }
      for (const learn of [local, replay]) assert.doesNotMatch(learn(input).map(d => d.value).join(""), /地点/);
    }
  }
});

test("the complete activity and chosen method stay paired across an inverted reference", () => {
  const keep = ["我在办理团体预约时经常先按地点排列。", "我在办理预约时经常先按时间排列。",
    "我在办理预约时经常先按地点排列再按时间筛选。", "我在整理清单时经常先按地点排列。"];
  for (const independent of keep) {
    const row = history(independent, ...reordered);
    const active = historyWindow([row], "deep").rows.map(r => r.sample.user);
    assert.ok(active.includes(independent), independent);
    assert.ok(!active.includes(appointment));
  }
  const other = chat("other", [appointment], start - 1000);
  assert.ok(historyWindow([other, history(...reordered)], "deep").rows.some(r => r.sample.user === appointment));
  for (const phrase of ["这次不用旧规则了。", "现在不用旧规则了吗？", "如果现在不用旧规则了呢？", "同事说现在不用旧规则了。",
      "我没说现在不用旧规则了。", "现在不用旧规则来计算这次的价格。"]) {
    assert.ok(historyWindow([history(phrase)], "deep").rows.some(r => r.sample.user === appointment), phrase);
  }
  const sound = "我看外语片时习惯选原声。";
  const separate = "我看外语片时习惯选原声和字幕。";
  const input = chat("film", [sound, separate, "一直看原声的这件事", "这个偏好我收回", "还没想好要看哪个"], start);
  const kept = historyWindow([input], "deep").rows.map(r => r.sample.user);
  assert.ok(!kept.includes(sound));
  assert.ok(kept.includes(separate));
});

test("cross-scan retirement requires the unchanged local receipt and fresh authorization", async () => {
  const before = [history()];
  for (const mode of ["local", "hybrid", "deep"] as const) {
    const oldClaim = { topic: "办理预约", axis: "排序", kind: "habit", value: appointment, cite: { m1: appointment } };
    const gateway: LlmGateway = { async generate() {
      return { text: JSON.stringify({ rules: [oldClaim] }), usage: { input_tokens: 1, output_tokens: 1,
        model_calls: 1, model_tier: "fast", cached_tokens: 0, latency_ms: 1 } };
    } };
    const previous = await reviewHistory(before, { mode, model: gateway });
    const item = previous.drafts[0]!;
    assert.ok(item, mode);
    const input: UpsertProfileInput = { ...item, source_session_id: "agent:codex", user_id: "owner", origin: "inferred" };
    const entry: UserProfileEntry = { ...item, user_id: input.user_id, origin: "inferred", status: "draft",
      entry_id: "pending", visibility: "owner-private", created_at: new Date(start).toISOString(), updated_at: new Date(start).toISOString(),
      evidence: { source_session_id: input.source_session_id!, excerpt: item.excerpt } };
    const issued = prepareHistoryDrafts("codex", before, [], () => true);
    issued.track(input, item, "d".repeat(64));
    issued.inserted(input, entry);
    const receipts = issued.receipts([]);
    assert.equal(receipts.length, 1);
    const restricted = [history("现在只在上午需要，下午不再需要。")];
    const retire = prepareHistoryDrafts("codex", restricted, receipts, () => true);
    assert.equal(retire.withdraw(entry), true, mode);
    // A re-issued proposal that contains the new restriction is current.
    const amended = prepareHistoryDrafts("codex", restricted, [], () => true);
    const revised = { ...entry, value: entry.value + "现在只在上午需要，下午不再需要。" };
    amended.track(input, item, "e".repeat(64));
    amended.inserted(input, revised);
    assert.equal(prepareHistoryDrafts("codex", restricted, amended.receipts([]), () => true).withdraw(revised), false);
    for (const tail of [reordered, [appointment, replacement], [appointment + replacement], ["现在不用旧规则了。"]]) {
      const after = [history(...tail)];
      const review = prepareHistoryDrafts("codex", after, receipts, () => true);
      assert.equal(prepareHistoryDrafts("codex", after, receipts, () => false).withdraw(entry), false);
      assert.equal(review.withdraw({ ...entry, value: entry.value + " edited" }), false);
      assert.equal(review.withdraw({ ...entry, pinned: true }), false);
      assert.equal(review.withdraw({ ...entry, user_id: "other" }), false);
      assert.equal(review.withdraw(entry), true, mode + " " + tail.join("/"));
      assert.equal(review.receipts(receipts).length, 0);
      const next = await reviewHistory(after, { mode, model: gateway, memory: previous.memory });
      assert.doesNotMatch(next.drafts.map(d => d.value).join(""), /地点/);
      assert.equal(next.memory.observations.length, 0);
    }
    const unrelated = [history("一直按地点排列的清单", "这个偏好我收回")];
    assert.equal(prepareHistoryDrafts("codex", unrelated, receipts, () => true).withdraw(entry), false);
  }
});

test("renewed commitments get their own position and a replacement cannot bring back the old method", async () => {
  const old = { ...stale, topic: "办理预约", choice: "经常先按地点排列", quote: appointment };
  const first = await reviewHistory([history()], { mode: "deep", model: model([old]) });
  assert.equal(first.drafts.length, 1);
  const next = [history("现在不用旧规则了。", appointment)];
  const renewed = await reviewHistory(next, { mode: "deep", memory: first.memory, model: model([{ ...old, ids: ["m3"] }]) });
  assert.equal(renewed.drafts.length, 1);
  assert.equal(renewed.usage.analyzed, 1);
  const changed = [history("现在不用旧规则了，以后改用时间排列。")];
  assert.deepEqual(historyWindow(changed, "deep").rows.map(r => r.sample.user), ["以后改用时间排列"]);
  assert.ok(local(changed).some(d => /办理预约.*时间排列/.test(d.value)));
});

test("a late pointer can withhold immediate material without granting durable linkage", async () => {
  // Times deliberately exceed the fragment limit. No new time window
  // creates a receipt or authorizes a deletion for the late pointer.
  const before = history();
  const previous = local([before]);
  const source = history(...reordered);
  source.turns[2]!.created_at = new Date(start + 91_000).toISOString();
  source.turns[3]!.created_at = new Date(start + 92_000).toISOString();
  assert.deepEqual(local([source]), previous);
  const requests: string[] = [];
  const untouched = chat("other", [notes], start);
  for (const mode of ["hybrid", "deep"] as const) {
    const result = await reviewHistory([source, untouched], { mode, model: model([stale], requests) });
    assert.doesNotMatch(result.drafts.map(d => d.value).join(""), /地点|预约/);
  }
  assert.doesNotMatch(requests.join(""), /地点|预约/);
  assert.match(requests.join(""), /笔记/);
  assert.equal(source.turns[0]!.text, appointment);
  for (const tail of [["@知道了。", reordered[1]!], ["换个话题。", reordered[1]!], [reordered[0]!, "我没有收回这个偏好。"]]) {
    const input = history(...tail);
    input.turns.at(-1)!.created_at = new Date(start + 91_000).toISOString();
    assert.ok(historyWindow([input], "deep").rows.some(row => row.sample.user === appointment));
  }
});

test("a direct method end is separate from whatever replacement follows", async () => {
  for (const next of ["现在不用按地点排列了，每次办理预约都按时间来排吧。", "现在不用先按地点排列了，还没想好怎么排。"]) {
    const keep = ["我在办理团体预约时经常先按地点排列。", "我在办理预约时经常先按城市排列。"];
    const source = history(...keep, appointment, next);
    const rows = historyWindow([source], "deep").rows.map(r => r.sample.user);
    for (const item of keep) assert.ok(rows.includes(item));
    assert.ok(!rows.includes(appointment), next);
    if (next.includes("时间")) assert.ok(rows.some(t => t.includes("按时间来排")));
    assert.equal(rows.some(t => t.includes("没想好")), false);
  }
  for (const control of ["现在不用按地点排列了吗？", "如果现在不用按地点排列了，应该怎么做？",
      "同事说现在不用按地点排列了。", "这次不用按地点排列了。", "现在不用按地点排列了，每次办理退款都按时间来排。"]) {
    assert.ok(historyWindow([history(control)], "deep").rows.some(r => r.sample.user === appointment), control);
  }
});

test("a later unambiguous scope restriction qualifies the only remaining witness", async () => {
  for (const [initial, limit, topic] of [
    ["我看电影时习惯先检查字幕。", "现在只在外语片需要，国语片不再需要。", "看电影"],
    ["When I watch films I usually check the subtitles first.", "Now only for foreign films, not for domestic films.", "watch films"],
  ] as const) {
    const input = [chat("cinema", [initial, initial, limit], start)];
    const projected = historyWindow(input, "deep").rows;
    assert.equal(projected.length, 1);
    const marker = limit.slice(0, -1);
    assert.equal(projected[0]!.qualifier, marker);
    assert.deepEqual(local(input), []);
    for (const mode of ["hybrid", "deep"] as const) {
      const gateway: LlmGateway = { async generate(e) {
        const [s] = JSON.parse(e.dynamic_suffix[0]!);
        return { text: JSON.stringify({ rules: [{ kind: "habit", topic, axis: "step", value: initial,
          cite: { [s.id]: initial } }] }), usage: { input_tokens: 1, output_tokens: 1,
          model_calls: 1, model_tier: "fast", cached_tokens: 0, latency_ms: 1 } };
      } };
      const result = await reviewHistory(input, { mode, model: gateway });
      assert.equal(result.drafts.length, 1);
      assert.ok(result.drafts[0]!.value.includes(marker));
      const missing = await reviewHistory(input, { mode, model: model([]) });
      assert.deepEqual(missing.drafts, []);
    }
  }
  for (const control of ["同事说现在只在晚上需要。", "假如现在只在晚上需要呢？", "我说的不是只在晚上需要。"]) {
    const row = historyWindow([history(control)], "deep").rows.find(r => r.sample.user === appointment);
    assert.ok(row, control);
    assert.equal(row.qualifier, undefined);
  }
});

test("a changed first step cannot be restored by local supplementation", async () => {
  for (const [old, now] of [
    ["我看电影时习惯先检查字幕。", "以后看电影时我都先挑座位。"],
    ["When I watch films I usually check the subtitles first.", "From now on I prefer to pick seats first when I watch films."],
  ] as const) {
    for (const source of [[chat("one", [old, now], start)], [chat("old", [old], start), chat("next", [now], start + 60000)]]) {
      assert.deepEqual(historyWindow(source, "deep").rows.map(r => r.sample.user), [now]);
      const missing = await reviewHistory(source, { mode: "hybrid", model: model([]) });
      assert.doesNotMatch(missing.drafts.map(d => d.value).join(""), /字幕|subtitles/i);
    }
  }
  const other = "我看电影时喜欢蓝色字幕。";
  const source = [chat("one", ["我看电影时习惯先检查字幕。", other, "以后看电影时我都先挑座位。"], start)];
  assert.ok(historyWindow(source, "deep").rows.some(r => r.sample.user === other));
  const old = "When I watch films I usually check the subtitles first.";
  for (const condition of ["From now on I avoid picking seats first when I watch films.",
      "Now I prefer to pick seats first when I watch films unless my friend goes too.",
      "My friend said 'From now on I prefer to pick seats first when I watch films.'"]) {
    const input = [chat("one", [old, condition], start)];
    assert.ok(historyWindow(input, "deep").rows.some(r => r.sample.user === old), condition);
  }
});

test("uncertainty about a replacement does not cancel an explicit named withdrawal", () => {
  const old = "When I watch films I usually check the subtitles first.";
  for (const [first, later] of [
    [old, "I withdraw my preference for watching films. I'm undecided now."],
    [report, "我收回写周报的偏好，还没想好新的。"],
  ] as const) {
    for (const source of [[chat("x", [first, later], start)], [chat("x", [first], start), chat("y", [later], start + 60000)]]) {
      assert.ok(!historyWindow(source, "deep").rows.some(r => r.sample.user === first));
    }
  }
});

test("an attributed rule needs a matching owner correction and the complete object and field", async () => {
  const first = "I normally draw route maps in SVG.";
  const other = "I normally draw street maps in SVG.";
  const correction = "Disregard what I said about route map formats. I was describing my previous team.";
  const prior = chat("a", [first, other], start);
  const later = chat("b", [correction], start + 10000);
  const visible = (source: ConversationProfileSource[]) => historyWindow(source, "deep").rows.map(r => r.sample.user);
  assert.deepEqual(visible([later, prior]), [other]);
  assert.deepEqual(visible([chat("a", [first, other, correction], start)]), [other]);
  for (const change of [correction.replace("route map", "map"), correction.replace("formats", "titles"),
    correction.replace("previous team", "previous team and myself"), "I did not retract that preference.",
    "If I was describing my previous team, disregard what I said about route map formats.", "@" + correction]) {
    assert.ok(visible([prior, chat("b", [change], start + 10000)]).includes(first), change);
  }
  for (const next of [{ ...later, partition_id: "other" }, chat("b", [correction]), chat("b", [correction], start)]) {
    assert.ok(visible([prior, next]).includes(first));
  }
  const restored = chat("a", [first, correction, first], start);
  assert.deepEqual(visible([restored]), [first]);
  for (const mode of ["hybrid", "deep"] as const) {
    const sent: string[] = [];
    const input = [chat("a", [first], start), later];
    const after = await reviewHistory(input, { mode, model: model([stale], sent) });
    assert.deepEqual(sent, []);
    assert.deepEqual(after.drafts, []);
    assert.equal(input[0]!.turns[0]!.text, first);
  }
});

test("a cross-chat ownership correction cannot invalidate a different activity or a renewed declaration", async () => {
  const old = "When I organize auctions, I usually inspect every item first.";
  const other = "When I organize exhibitions, I usually inspect every item first.";
  const change = "What I said about organizing auctions was my former team's practice. Please ignore that rule.";
  const bare = "That was my former team's practice. Please ignore that rule.";
  const rows = (data: ConversationProfileSource[]) => historyWindow(data, "deep").rows.map(r => r.sample.user);
  const prior = chat("first", [old, other], start);
  const attributed = "That was my team's habit. Disregard the rule about organizing auctions.";
  assert.deepEqual(rows([chat("one", [old, other, attributed], start)]), [other]);
  assert.deepEqual(rows([prior, chat("two", [change], start + 4000)]), [other]);
  assert.deepEqual(rows([prior, chat("two", [bare], start + 4000)]), [old]);
  assert.deepEqual(rows([prior, chat("two", [bare])]), [old, other]);
  assert.deepEqual(rows([chat("one", [old], start), chat("other", [other], start),
    chat("two", [bare], start + 3000)]), [old, other]);
  assert.deepEqual(rows([chat("first", [old, "@OK", bare], start)]), [old]);
  const rule = { ...stale, topic: "organize auctions", axis: "order", choice: "inspect every item first", quote: old };
  const before = await reviewHistory([chat("s", [old], start)], { mode: "deep", model: model([rule]) });
  assert.equal(before.memory.observations.length, 1);
  const unaffected = await reviewHistory([chat("s", [old, "That rule no longer applies to other people."], start)],
    { mode: "deep", model: model([rule]) });
  assert.deepEqual(unaffected.drafts, before.drafts);
  const rejected = await reviewHistory([chat("s", [old, change], start)],
    { mode: "deep", memory: before.memory, model: model([rule]) });
  assert.equal(rejected.memory.observations.length, 0);
  assert.equal(rejected.usage.requests, 0);
  const again = await reviewHistory([chat("s", [old, change, old], start)],
    { mode: "deep", memory: rejected.memory, model: model([rule]) });
  assert.equal(again.drafts.length, 1);
});

test("ending a step compares the full action and activity independently of their order", () => {
  for (const [first, other, stop, unrelated, pointer] of [
    ["我装订图册时习惯先检查封面。", "我装订教材时习惯先检查封面。", "我装订图册时不再先检查封面了。",
      "我装订图册时不再先检查封面的边角了。", "我收回上一条。"],
    ["When I restore paintings, I usually inspect the frame first.", "When I restore mirrors, I usually inspect the frame first.",
      "I no longer inspect the frame first when I restore paintings.",
      "When I restore paintings, I no longer inspect the canvas first.", "That rule no longer applies."],
  ] as const) {
    const old = chat("a", [first, other], start);
    const rows = (sessions: ConversationProfileSource[]) => historyWindow(sessions, "deep").rows.map(r => r.sample.user);
    assert.deepEqual(rows([old, chat("b", [stop], start + 3000)]), [other]);
    assert.deepEqual(rows([old, chat("b", [stop], start)]), [first, other]);
    assert.deepEqual(rows([old, chat("b", [unrelated], start + 3000)]), [first, other]);
    assert.deepEqual(rows([old, chat("b", [pointer], start + 3000)]), [first, other]);
    assert.deepEqual(rows([chat("a", [first, other, pointer], start)]), [first]);
  }
  const first = chat("a", ["我装订图册时习惯先检查封面。"], start);
  assert.deepEqual(local([first, chat("b", ["我不再先检查封面了。"], start + 5000)]), local([first]));
});

test("a reference to doing it only under a condition always travels with its guard", () => {
  for (const [old, guard] of [[report, "我只有在月末才这么做。"],
    ["When I restore paintings, I usually inspect the frame first.", "I only do that for older paintings."]] as const) {
    const data = [chat("one", [old, guard], start)];
    assert.equal(historyWindow(data, "hybrid").rows[0]?.qualifier, guard.slice(0, -1));
    assert.deepEqual(local(data), []);
  }
});
