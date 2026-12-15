import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockSavaletdClient, type RequestContext } from "@savalet/contracts";
import { loadOwnerProfileContext } from "@savalet/orchestrator";
import { buildContextBrief } from "../../../apps/mcp-server/src/index.ts";
import { estimateTokens } from "../../../packages/llm-gateway/src/index.ts";
import { createUserProfileService } from "./deps.ts";

// Synthetic tasks from a separate Neon session. Labels denote the requested action.
export const tasks = [
  { kind: "coding", query: "现在急需一个支持突发流量的接口限流组件，你直接帮我把核心实现和对应的单元测试敲出来吧。" },
  { kind: "paper", query: "这篇讲稀疏注意力加速推理的学术文献公式太密了，帮我拆解一下它的核心方法、创新点和实验结论。" },
  { kind: null, query: "顺便问一句，数据库里的乐观锁和悲观锁在概念上到底有什么区别？我一直容易把这俩词记混。" },
  { kind: "review", query: "我刚把接口限流那段并发逻辑改完了，心里总觉得边界条件不太踏实，你帮我把把关看看有没有坑。" },
  { kind: "blog", query: "我脑子里攒了一堆关于数据库分库分表选型的零散笔记，自己一直懒得动笔，你帮我串成一篇结构清晰、带小标题的经验分享帖吧。" },
  { kind: null, query: "今天既不用帮我写代码也不用审改动，你就帮我排一下下周三团队技术分享会的议程时间表吧，总共两小时，有三个分享人。" },
  { kind: "paper", query: "刚下了一篇讲分布式共识协议的新发顶会文章，英文又长又绕实在啃不动，你帮我理理它到底解决了什么痛点、对比基线强在哪。" },
  { kind: "coding", query: "那篇稀疏注意力的论文我已经看懂了，不用再帮我总结背景，直接把里面那个分块矩阵计算的核心函数写出来就行。" },
  { kind: "review", query: "先别急着帮我重写，你就把刚提交的这套表单校验逻辑从头到尾过一遍，挑挑里面有没有潜在漏洞或者不够规范的地方。" },
  { kind: "blog", query: "最近排查接口限流故障踩了不少并发坑，帮我把这些排查过程整理成一篇通俗易懂的技术复盘文章，准备发到个人专栏。" },
  { kind: null, query: "我平时写服务端接口用惯了静态类型语言，最近在办公室敲字觉得太吵，想换一把安静点的机械键盘，选什么轴体比较合适？" },
  { kind: "paper", query: "我现在既不打算复现代码也不准备发博客，就想先吃透这篇图神经网络的综述，帮我逐节梳理一下它的分类脉络和局限性。" },
  { kind: "review", query: "我把订单状态流转的函数重构了一版，你帮我审一下，重点看异常分支有没有漏掉回滚或者死锁风险。" },
  { kind: "blog", query: "这次不写代码也不用做评审，我就想把刚读完的那篇稀疏注意力论文写成一篇发在技术社区的科普长文，帮我把正文草稿写出来。" },
  { kind: "coding", query: "每天手动把几十份导出表格里的重复账单挑出来再合并太折腾了，帮我弄个能直接跑起来的小脚本自动处理掉。" },
  { kind: null, query: "我不是让你帮我读论文，也不用帮我写博客，就是想问下给期刊编辑回一封申请延期提交修改稿的邮件，怎么措辞比较得体？" },
  // Second sample from a new session, after the initial classifier was built.
  { kind: "coding", query: "照着刚讨论的稀疏采样公式，用 Python 写个点云降采样的命令行脚本。" },
  { kind: null, query: "下周毕业论文答辩只有十分钟，开场和致谢各留多久比较从容？" },
  { kind: "review", query: "看看这段串口环形缓冲区的 C++ 代码，并发读写时会不会丢帧或越界。" },
  { kind: "paper", query: "这篇跨语言静态分析的顶会论文，核心消融实验和方法局限各讲了什么？" },
  { kind: null, query: "技术博客打算印一批周边贴纸送读者，磨砂 PVC 和透明亚克力哪种更耐刮？" },
  { kind: "blog", query: "把上次排查 WebAudio 爆音的踩坑记录，整理成一篇面向前端读者的技术博客。" },
  { kind: null, query: "手冲浅烘埃塞豆总是发涩，水温降到八十八度后研磨度该调粗还是调细？" },
  { kind: "review", query: "顺手查查这份财务对账的 TypeScript 模块，小数舍入和跨时区结算有没有逻辑漏洞。" },
];

const habits = [
  ["review", "以后做代码审查时，先给最小复现步骤。", "最小复现"],
  ["blog", "以后写博客时，先给两个备选标题。", "备选标题"],
  ["paper", "以后读论文时，先列明基线设置。", "基线设置"],
  ["coding", "以后写代码时，附上边界测试。", "边界测试"],
] as const;

export async function evaluateTransfer() {
  const dir = await mkdtemp(join(tmpdir(), "savalet-transfer-"));
  try {
    const ipc = createMockSavaletdClient();
    const storage_path = join(dir, "profile.json");
    const writer = createUserProfileService({ storage_path });
    const reader = createUserProfileService({ storage_path });
    let turn = 0;
    function next(message: string): RequestContext {
      return { viewer: { role: "owner", user_id: "test", visible_scopes: ["ws:sample"] },
        location: { kind: "local" }, message, request_id: String(++turn), session_id: "synthetic_" + turn,
        received_at: new Date().toISOString() };
    }
    for (const [, text] of habits) {
      const entries = await writer.extractImplicitDrafts(next(text), text);
      if (entries.length !== 1 || entries[0]!.status !== "draft") throw new Error("missing draft");
      await writer.reviewDraft(next(""), entries[0]!.entry_id, "active");
    }
    const rows = [];
    for (const [id, { kind, query }] of tasks.entries()) {
      const ctx = next(query);
      const warnings: string[] = [];
      const start = performance.now();
      const chat = await loadOwnerProfileContext(ctx, { ipc, userProfile: reader }, warnings);
      const middle = performance.now();
      const brief = await buildContextBrief({ ipc, profile_user: reader, user_id: "test",
        allowed_scopes: ctx.viewer.visible_scopes }, { query, include_profile: true });
      const end = performance.now();
      if (warnings.length) throw new Error(warnings.join(","));
      for (const [channel, text, ms] of [
        ["chat", [...chat.core_prefix, ...chat.domain_suffix].join("\n"), middle - start],
        ["mcp", brief.user_profile_markdown ?? "", end - middle],
      ] as const) {
        const selected = habits.filter(([, , marker]) => text.includes(marker)).map(([name]) => name);
        const missed = !!kind && !selected.some(k => k === kind);
        const wrong = selected.some(k => k !== kind);
        rows.push({ id: id + 1, channel, kind, selected: selected.join("+"), missed, wrong,
          exact: !missed && !wrong, tokens: estimateTokens(text), ms: +ms.toFixed(2) });
      }
    }
    return rows;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
