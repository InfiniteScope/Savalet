import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { RequestContext, UserProfileEntry } from "@savalet/contracts";
import { createUserProfileService, reviewHistory } from "../../../packages/profile-user/src/index.ts";

export interface RecallGroup {
  name: string;
  entries: UserProfileEntry[];
  cases: [query: string, ...expected: string[]][];
}

// Original 16 questions with the same six synthetic preferences.
const topics = ["数据库事务隔离", "光合作用", "通货膨胀", "神经网络过拟合", "电池循环寿命", "音频降噪"];
const cases: [string, number | null][] = [
  ["如何理解并发读写下的脏读和幻读？", 0],
  ["讲讲植物如何利用阳光把二氧化碳变成糖", 1],
  ["为什么同样的钱能买到的东西变少了，怎么理解这个现象？", 2],
  ["解释下深度学习中训练集满分、测试集很差的现象", 3],
  ["介绍下反复充放电对锂电容量的影响", 4],
  ["讲讲语音里去除环境杂音的办法", 5],
  ["如何理解分布式数据库分片？", null],
  ["介绍一下光学镜头设计", null],
  ["讲讲宇宙膨胀", null],
  ["解释神经网络的激活函数", null],
  ["如何理解循环链表", null],
  ["给我讲讲音频编码格式", null],
  ["只要结论，别举例，解释下通货膨胀", null],
  ["解释光合作用，别用我的偏好", null],
  ["帮我把电池循环寿命的说明翻译成英文", null],
  ["请整理一下音频降噪相关的文档", null],
];
const timestamp = new Date(Date.UTC(2026, 3, 4)).toISOString();
const entries: UserProfileEntry[] = topics.map((topic, i) => ({
  key: "example_" + i, entry_id: String(i), scope: "global", status: "active",
  visibility: "owner-private", user_id: "synthetic", category: "workflow",
  value: "讲" + topic + "时，我习惯用实际数据举例。", origin: "explicit",
  confidence: 1, evidence: { source_session_id: "synthetic", excerpt: "" },
  created_at: timestamp, updated_at: timestamp,
}));

export const original: RecallGroup = {
  name: "original", entries,
  cases: cases.map(([query, n]) => n === null ? [query] : [query, entries[n]!.value]),
};

const sessions = [
  ["录电台节目时，话筒用动圈麦。"],
  ["录电台节目时，话筒请选动圈麦。"],
  ["我录电台节目时，背景音乐偏好轻爵士。"],
  ["我修自行车时习惯先检查刹车。"],
  ["When I visit museums, I usually take the tram."],
  ["放映短片时，字幕用浅黄。"],
  ["放映短片时，字幕请选浅黄。"],
  ["这次写漫画脚本时先列配音员。"],
  ["我修复照片时习惯先去除划痕。", "这条偏好我撤回。"],
  ["我挑露营灯时习惯先确认续航。"],
].map((messages, day) => ({
  session_id: "demo-day-" + (day + 1), title: "",
  turns: messages.map((text, i) => ({
    role: "user" as const, text, created_at: new Date(Date.UTC(2026, 2, day + 1, 10, 0, i * 4)).toISOString(),
  })),
}));
const mic = "录电台节目时，话筒偏好动圈麦。";
const music = "录电台节目时，背景音乐偏好轻爵士。";
const bike = "修自行车时，先检查刹车。";
const travel = "When I visit museums, I usually take the tram.";
const captions = "放映短片时，字幕偏好浅黄。";
const pending = "挑露营灯时，先确认续航。";
const reviewed = [mic, music, bike, travel, captions];

// Exact expected sets are independent of extraction, ranking and model choice.
const historyCases: RecallGroup["cases"] = [
  ["帮我录一期电台节目。", mic, music],
  ["我录电台节目时，话筒偏好哪种？", mic],
  ["我录电台节目常配什么伴奏？", music],
  ["录广播节目的时候，我爱用哪类麦克风？", mic],
  ["录电台节目我常用什么软件？"],
  ["给剧场演出挑个话筒。"],
  ["这次录电台节目别用之前的偏好。"],
  ["帮我录电台节目，这次话筒请用电容麦。", music],
  ["帮我修一下自行车。", bike],
  ["我检修单车一般从哪里开始？", bike],
  ["给自行车轮胎打多少气？"],
  ["How do I normally get to the museum?", travel],
  ["How much do I usually pay to get into the museum?"],
  ["我放映短片时习惯用什么颜色的字幕？", captions],
  ["放映短片时我喜欢什么字体？"],
  ["请写一份漫画脚本。"],
  ["帮我修复照片。"],
  ["帮我挑一盏露营灯。"],
];

export async function historyGroup(): Promise<RecallGroup> {
  const { drafts, usage, error } = await reviewHistory(sessions, { mode: "local", now: Date.parse(timestamp) });
  assert.ok(!error && !usage.requests, "Expected offline history review");
  // A one-off instruction or a withdrawn choice reaching review is a failure,
  // even if it would have been missed by the downstream selector.
  assert.deepEqual(drafts.map(d => d.value).sort(), [...reviewed, pending].sort());
  for (const value of [mic, captions]) assert.equal(drafts.find(d => d.value === value)?.observation_count, 2);

  const root = join(import.meta.dirname, "../../../artifacts/tests");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "preference-recall-"));
  try {
    const owner: RequestContext = {
      request_id: "review", session_id: "review", message: "", received_at: timestamp, location: { kind: "local" },
      viewer: { role: "owner", user_id: "synthetic", visible_scopes: ["global"] },
    };
    const service = createUserProfileService({ storage_path: join(dir, "profile.json") });
    const proposals = await service.proposeFromLocalHistory!(
      { ...owner, session_id: "mcp:local-history" },
      drafts.map(d => ({ ...d, user_id: owner.viewer.user_id, source_session_id: "agent:demo", origin: "inferred" })),
      () => true,
    );
    assert.equal(proposals.length, drafts.length);
    for (const entry of proposals) {
      assert.equal(entry.status, "draft");
      if (reviewed.includes(entry.value)) await service.reviewDraft(owner, entry.entry_id, "active");
    }
    const entries = await service.listEntries(owner);
    assert.deepEqual(entries.filter(e => e.status === "active").map(e => e.value).sort(), [...reviewed].sort());
    assert.deepEqual(entries.filter(e => e.status === "draft").map(e => e.value), [pending]);
    return { name: "history", entries, cases: historyCases };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
