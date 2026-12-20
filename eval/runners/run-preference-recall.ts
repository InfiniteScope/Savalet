import type { UserProfileEntry } from "@savalet/contracts";
import { selectTaskContext } from "../../packages/profile-user/src/task-profile.ts";

// Synthetic preferences only. No model secrets, profile files, or real conversations.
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
const timestamp = new Date().toISOString();
const entries: UserProfileEntry[] = topics.map((topic, i) => ({
  key: "example_" + i, entry_id: String(i), scope: "global", status: "active",
  visibility: "owner-private", user_id: "synthetic", category: "workflow",
  value: "讲" + topic + "时，我习惯用实际数据举例。", origin: "explicit",
  confidence: 1, evidence: { source_session_id: "synthetic", excerpt: "" },
  created_at: timestamp, updated_at: timestamp,
}));
const endpoint = { url: "http://127.0.0.1:11434/v1/embeddings", model: process.argv[2] || "qwen3-embedding:0.6b" };

for (const model of [null, endpoint]) {
  let hits = 0, falsePositives = 0, requests = 0;
  const elapsed: number[] = [];
  for (const [query, expected] of cases) {
    const start = performance.now();
    const result = await selectTaskContext(entries, {
      query, user_id: "synthetic", domain: null, scopes: ["global"],
    }, model, async (url, init) => {
      const res = await fetch(url, init);
      if (res.ok) requests++;
      return res;
    });
    elapsed.push(performance.now() - start);
    const correct = expected !== null && result.entries.includes(entries[expected]!);
    if (correct) hits++;
    falsePositives += result.entries.length - Number(correct);
    if (expected !== null && !correct || result.entries.length > Number(correct))
      console.log(query, "expected", expected, "selected", result.entries.map(e => e.key));
  }
  if (model && !requests) throw new Error("No successful local embedding request. Check the model and service.");
  elapsed.sort((a, b) => a - b);
  console.log({ method: model?.model ?? "rules", hits, expected: cases.filter(([, i]) => i !== null).length,
    falsePositives, requests, p50ms: Number(elapsed[Math.floor(elapsed.length / 2)]!.toFixed(2)) });
}
