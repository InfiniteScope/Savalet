# 为 Savalet 贡献外部对话适配器

先看[用户授权流程](agent-connections.md#从本机对话学习偏好)和[已核对的客户端格式](agent-history-formats.md)。接入 MCP、主动提交一句偏好、读取本机历史、接收新消息事件是四种独立能力。支持其中一种不会自动授权其他三种。

## 先确定能可靠得到什么

- 有正式的新消息事件，能区分本人输入、工具和子任务时，优先实现事件接收。只需要一条输入就能识别明确的习惯。客户端不用开放历史目录。
- 需要从反复纠正或采纳行为中学习时，请附上游源码或格式文档，说明怎样核对主会话、用户身份、原始文本、时间、相邻回答、回退和分支。只有本机文件格式能可靠表达这些信息，才注册历史来源。
- 若只有云端对话、混在一起的渲染文本或未公开的加密存储，保留手动配置或 MCP 偏好建议。不要模拟按键、监听剪贴板、截屏或遍历用户目录。

适配器随源代码审查、构建和发布。运行中的服务不会从客户端配置载入第三方脚本，管理接口也不接收任意命令或文件路径。贡献时只提交合成样本。实际发布前应记录测试过的客户端版本和平台。

## 贡献本机记录格式

1. 在[共享来源表](../packages/contracts/src/agent-clients.ts)的 `HISTORY_SOURCES` 声明稳定的客户端 ID 和名称。在 [Rust 协议](../crates/savalet-protocol/src/lib.rs)的 `AgentHistorySource` 添加同名枚举，在[监听布局](../crates/savaletd/src/extension/history.rs)增加固定根、目录层级和文件名筛选。这里仅触发检查。
2. 在 [historyFormats](../apps/server/src/agent-history-formats.mjs) 描述默认目录并实现纯解码函数。构建时的[注册表](../apps/server/src/agent-history-registry.mjs)和 [Worker](../apps/server/src/agent-learning-worker.mjs)负责读取、预算和会话边界。不要在解码器中访问文件、网络或画像服务。
3. 根据客户端的原始格式校验角色、会话和输入来源。只允许 `user` 和可用于核实采纳的最终 `assistant`，时间为真实消息的 Unix 毫秒值。缺少时间不能用文件修改时间代替。跳过无关事件时返回 `[]`。若一条用户消息包含附件或属于程序注入，保留一个空文本回合，切断与上个回答的联系。无法确定会话归属、回退或分支语义时返回 `null`，放弃整份文件。

下例采用虚构的单文件格式，仅说明如何限制输入。文件位于 `~/.sample/chats/<id>.json`，只有客户端能保证 `source` 的来源时才有意义。

```js
const sample = {
  root: [".sample", "chats"],
  dirs: [],
  file: /^[a-z0-9-]+\.json$/,
  type: "json",
  decode(doc, { name }) {
    if (doc?.version !== 1 || doc.kind !== "main" || doc.parent ||
        doc.id + ".json" !== name || !Array.isArray(doc.turns)) return null
    const out = []
    for (const row of doc.turns) {
      if (!Number.isSafeInteger(row?.time)) return null
      if (row.role !== "user" && row.role !== "assistant") continue
      const clean = row.role === "user" ? row.source === "typed" : row.source === "final"
      const plain = clean && !row.attachments && typeof row.text === "string"
      out.push({ role: row.role, time: row.time, text: plain ? row.text : "" })
    }
    return out
  }
}
```

JSONL 逐行调用解码器，`context.header` 为首行，`context.dirNames` 为各级目录名。需要辅助元数据时，可声明固定的 `companion` 文件名或 `{id}.json`，从 `context.companion` 读取。只有确认后续记录不会改变之前回合的含义、也无需重放前文状态，才可声明 `incremental: true`。SQLite、压缩日志等特殊格式需要单独评审读取方式。

## 贡献新消息事件

在共享表的 `PROMPT_HOOKS` 注册名称，在[配置片段](../apps/web-console/src/client/lib/prompt-hooks.ts)中复用或增加该客户端支持的结构。启动参数只有本机入口和固定来源 ID。正文通过标准输入的 JSON 传入。不要在命令中拼接用户输入，也不要让客户端自行指定 Savalet 数据路径。

在[事件入口](../apps/mcp-server/src/prompt-hook.ts)校验精确事件名和用户输入字段。遇到空正文、附件、代发、工具结果或歧义时放弃。忽略客户端提供的历史路径，不解释脚本指令。不得拦截发送、返回画像内容或写入生效偏好。参见[接口约定](init/interface-contracts.md)。

## 验收清单

- 使用隔离主目录，核对未授权、授权后首次读取、处理中撤销、总开关关闭和重启。七天回看的默认值应在重启后保留，变更默认值不应授权、触发扫描或改变已有读取范围。消息事件不支持回看。
- 覆盖助手自述、引用、临时任务、敏感内容、拒绝学习、分支与撤销。用不同内容检查同一行为，并用同样措辞替换说话人或任务，检查误收。
- 文件类增加[真实 Worker 用例](../apps/server/src/agent-history-formats.test.ts)，覆盖部分写入、轮转、超限、伴随文件延迟与链接拒绝。消息类增加[事件测试](../apps/mcp-server/src/prompt-hook.test.ts)和[配置测试](../apps/web-console/src/prompt-hooks.test.ts)。
- 验证重复导入不重复提议，待审偏好不对外生效。确认后，同类任务应命中，其他任务或当次有相反要求时应避让。参见[跨任务回归](../packages/profile-user/src/external-history.test.ts)。
- 在仓库根目录运行 `pnpm typecheck` 和 `pnpm test`。如改动 Rust 服务，再运行 `pnpm test:rust`。桌面构建将 Worker 单独打包，需验证构建后的入口能在隔离目录独立运行。分开记录模拟数据、真实客户端和未验证平台。
