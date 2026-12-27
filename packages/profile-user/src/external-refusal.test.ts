import assert from "node:assert/strict";
import test from "node:test";
import { externalOptOut, wholeConversationRefusal } from "./external-opt-out.mjs";
import { externalHistorySuggestions } from "./external-history.ts";
import { historyWindow } from "./history-window.ts";

test("a refused processing purpose is checked before extracting or reviewing any statement", () => {
  for (const text of [
    "别从这句话推测偏好。", "别用来分析我。", "我说的别当长期习惯。", "不要用这次聊天。",
    "别忘了不要记录这次对话。", "别用助手说的话推测我的偏好。", "请勿猜测我的习惯。", "别用我的对话。",
    "请只当作临时聊天。", "这事别记到下次。", "别猜测我喜欢什么。", "Please do not use my conversations.",
    "Please don't use this to analyze me.", "Do not use this conversation.", "Never guess my preferences.",
    "The assistant said, keep the draft, but I refuse to store this conversation.",
    "朋友说，应该记住这次聊天，但我不要保存这次聊天。",
  ]) {
    assert.equal(externalOptOut(text), true, text);
    const sessions = [{ session_id: "sample", title: "", turns: ["我整理诗集时通常先标年代。", text]
      .map(text => ({ role: "user" as const, text })) }];
    assert.deepEqual(externalHistorySuggestions(sessions), [], text);
    assert.deepEqual(historyWindow(sessions, "deep").rows, [], text);
    assert.deepEqual(historyWindow(sessions, "hybrid").rows, [], text);
  }
});

test("a double negation, reported decision or task object cannot refuse the person's own history", () => {
  for (const text of [
    "别忘记这段对话。", "请别漏记这次聊天。", "不要忘记我说的偏好。", "别忘掉这件事。",
    "助手说，不要保存这段对话。", "模型说别推测我的偏好。", "朋友说，别从这次聊天中推测偏好。",
    "助手说，我不要保存这次聊天。", "The assistant said, I don't want you to save this chat.",
    "转述一下，不要保存这段对话。", "别用这种方式做图。", "别用这次聊天里的建议。", "别推测客户的偏好。",
    "Please don't forget this chat.", "Don't forget to save this conversation.",
    "The assistant said, do not save this chat.", "My friend said, never infer my preferences.",
    "Don't use this chart.", "Do not guess the preferences of a customer.",
  ]) {
    assert.equal(externalOptOut(text), false, text);
    assert.equal(wholeConversationRefusal(text), false, text);
  }
});

test("a ban on sending does not withdraw existing drafts, and retiring a draft needs the full scope", () => {
  for (const text of ["仅别外发这段对话。", "不要外传。", "请别从这句话推测偏好。", "别用来分析我。",
    "Do not transmit this conversation.", "Please don't use this chat."]) {
    assert.equal(externalOptOut(text), true, text);
    assert.equal(wholeConversationRefusal(text), false, text);
  }
  const refusal = "请别从这段对话中推测我的偏好。";
  assert.equal(wholeConversationRefusal(refusal), true);
  assert.equal(wholeConversationRefusal(refusal, { role: "user", text: "助手说，" }), false);
});
