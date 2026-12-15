import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMockSavaletdClient, type RequestContext } from "@savalet/contracts";
import { loadOwnerProfileContext } from "@savalet/orchestrator";
import { buildContextBrief } from "../../apps/mcp-server/src/index.ts";
import { createUserProfileService } from "./lib/deps.ts";

// All four habits coexist. Related words alone should not activate another task.
const cases = [
  {
    learn: "以后做代码审查时，最后单独补一段回滚方案，因为上线出问题时我需要立刻照着操作。",
    apply: "帮我给星澜商城的优惠券核销接口做一下代码审查，看看有没有并发扣减漏洞。",
    override: "顺手帮我给星澜商城的新用户注册模块做代码审查，只是小改文案校验，这次不用回滚方案。",
    unrelated: "下周团队搬迁青石园区新办公室，帮我写一份机房断电演练的回滚方案。",
    marker: "回滚方案"
  },
  {
    learn: "以后写博客时，文末都加一个避坑清单，因为读者最爱收藏能直接省时间的实操提醒。",
    apply: "我要写博客介绍自己在青禾笔记项目里迁移本地索引的经历，帮我起草一篇初稿。",
    override: "今天想写博客发一篇青禾笔记三周年随笔，偏轻松纪念向，这次不用避坑清单。",
    unrelated: "我打算五月去海岚岛自驾游，帮我整理一份租车和民宿预订的避坑清单。",
    marker: "避坑清单"
  },
  {
    learn: "以后读论文时，先把实验的复现条件单独列出来，因为我常要快速判断团队机器能不能跑起来。",
    apply: "帮我读论文《流萤稀疏注意力在端侧语音压缩中的应用》，总结一下它的核心创新和主要实验结论。",
    override: "帮我快速读论文《风铃多模态对齐综述》，只抓领域演进脉络就行，这次不用复现条件。",
    unrelated: "客服反馈霜叶手冲壶在低温下偶尔报温控故障，帮我整理给售后排查用的复现条件。",
    marker: "复现条件"
  },
  {
    learn: "以后写代码时，顺手在末尾附上排错提示，因为接手维护的同事经常卡在环境配置上。",
    apply: "帮我写代码实现一个云帆物流的包裹分拣优先级队列，支持按加急标签和超时时间排序。",
    override: "帮我写代码做一个云帆物流的面单号格式正则校验函数，逻辑很简单，这次不用排错提示。",
    unrelated: "我在给松果牌家用咖啡机写售后卡片，帮我拟几条常见的水箱报错排错提示。",
    marker: "排错提示"
  }
];

test("reviewed routines carry across sessions, yield to one-off instructions and stay task-specific", async t => {
  const dir = await mkdtemp(join(tmpdir(), "savalet-routines-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storage_path = join(dir, "profile.json");
  const writer = createUserProfileService({ storage_path });
  const reader = createUserProfileService({ storage_path });
  const ipc = createMockSavaletdClient();
  let turn = 0;
  function session(message: string): RequestContext {
    return {
      viewer: { role: "owner", user_id: "sample", visible_scopes: ["ws:notes"] },
      session_id: "session_" + ++turn, request_id: "eval_" + turn, message,
      location: { kind: "local" }, received_at: new Date().toISOString(),
    };
  }
  async function check(query: string, expected: string[]) {
    const ctx = session(query);
    const warnings: string[] = [];
    const chat = await loadOwnerProfileContext(ctx, { ipc, userProfile: reader }, warnings);
    const brief = await buildContextBrief({
      ipc, profile_user: reader, user_id: "sample", allowed_scopes: ctx.viewer.visible_scopes,
    }, { query, include_profile: true });
    assert.deepEqual(warnings, []);
    for (const text of [[...chat.core_prefix, ...chat.domain_suffix].join("\n"), brief.user_profile_markdown ?? ""]) {
      assert.ok(!cases.some(c => text.includes(c.learn.split("因为")[1]!)), "reason leaked");
      assert.deepEqual(cases.filter(c => text.includes(c.marker)).map(c => c.marker), expected, query);
    }
  }
  for (const c of cases) {
    const drafts = await writer.extractImplicitDrafts(session(c.learn), c.learn);
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0]!.status, "draft");
    await check(c.apply, []);
    await writer.reviewDraft(session(""), drafts[0]!.entry_id, "active");
  }
  await check("不需要写代码，给我列一下输入字段。", []);
  await check("什么是代码审查？", []);
  await check("别写代码，请帮我审一下这个 PR。", ["回滚方案"]);
  await check("阅读这篇博客，帮我概括主要观点。", []);
  await check("帮我写代码审查报告，重点检查异常分支。", ["回滚方案"]);
  for (const c of cases) {
    await check(c.apply, [c.marker]);
    await check(c.override, []);
    await check(c.unrelated, []);
    await check(c.apply, [c.marker]);
  }
});
