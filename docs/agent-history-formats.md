# 外部 Agent 的本地对话格式

在[跨端接入](agent-connections.md)中，你可以授权外部 Agent 向 Savalet 查询知识与偏好。**读取外部对话需要另行授权**。在「从本机 Agent 对话学习偏好」中逐个开启客户端。默认只整理开启后收到的消息，想同时整理旧对话可以在开启前勾选「近 7 天」。这个选项会自动保存，只影响之后手动开启的客户端。

Savalet 在本机筛选线索，生成待审核建议。助手的回答只用于判断用户在纠正或采纳什么，不能单独证明用户有某种偏好。

举例来说，你在 Kimi 里写下“我写周报时喜欢先放关键数据”，Savalet 可以据此建议一条写周报的习惯。如果同一句话只出现在 Kimi 读取的文件、工具返回值或它自己的回答中，Savalet 会跳过。

## 这六种来源读取哪些文件

下表列出默认目录，`~` 表示运行 Savalet 的本机用户主目录。方括号表示变化的文件名片段。版本以各行链接指向的上游源码快照为准。其他客户端的接入方式见[接入指南](agent-connections.md)。

| 客户端 | 会话文件 | 识别与排除条件 |
|---|---|---|
| Gemini CLI | `~/.gemini/tmp/[项目]/chats/session-[时间]-[短ID].jsonl`，兼容同名 `.json` | 核对[会话头与文件名](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/services/chatRecordingService.ts#L799-L888)。仅取主会话。跳过[显示内容与模型输入不同](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/core/geminiChat.ts#L594-L649)的消息。遇到回退或重写正文、顺序的补丁，整份跳过。 |
| Qwen Code | `~/.qwen/projects/[项目]/chats/[UUID].jsonl` | 核对[来源标记](https://github.com/QwenLM/qwen-code/blob/e693b223cc02cfb14fb687def9c5d9bbc893e375/packages/core/src/services/chatRecordingService.ts#L2760-L2794)、会话和角色。仅在 `real_user` 下接受普通消息和[中途补充](https://github.com/QwenLM/qwen-code/blob/e693b223cc02cfb14fb687def9c5d9bbc893e375/packages/core/src/services/chatRecordingService.ts#L3985-L4017)。跳过外部注入、代理代发、附件展开、回退与派生会话。 |
| Kimi Code | `~/.kimi-code/sessions/[工作区]/[会话]/agents/main/wire.jsonl` | 只读[主 Agent 日志](https://github.com/MoonshotAI/kimi-code/blob/1ebc7b54919140130f93366be90aa65aabaac145/docs/en/configuration/data-locations.md#L79-L89)，识别 [Wire 1.0–1.5](https://github.com/MoonshotAI/kimi-code/blob/1ebc7b54919140130f93366be90aa65aabaac145/packages/agent-core-v2/src/wire/migration/migration.ts#L5-L21) 的已知事件。只用用户来源的原始输入，跳过上下文镜像、技能与任务触发。根据[步骤和轮次](https://github.com/MoonshotAI/kimi-code/blob/1ebc7b54919140130f93366be90aa65aabaac145/packages/agent-core-v2/src/agent/loop/journal.ts#L492-L580)核对最终回答，过滤中断、工具、思考与其他轮次。 |
| GitHub Copilot CLI | `~/.copilot/session-state/[UUID]/events.jsonl` | 核对[目录](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference)和 `session.start`。只取[用户看到的 content](https://github.com/github/copilot-sdk/blob/0100cc3ae007f282f65b523671a472b18fbf2d9d/nodejs/src/generated/session-events.ts#L8046-L8177)，跳过重放检查点、续跑、其他参与者、子代理和模型收到的扩展提示。 |
| Cline | `~/.cline/data/sessions/[ID]/[ID].messages.json` 和同目录 `[ID].json` | 核对[两份文件](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/core/src/services/session-artifacts.ts#L61-L95)均为 v1，ID 一致且[会话可交互](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/core/src/services/session-data.ts#L300-L364)。仅接受用户启动的主会话。过滤派生、导入、定时触发和[合成的用户轮次](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/core/src/session/user-run-messages.ts#L89-L169)。 |
| Roo Code CLI | `~/.vscode-mock/global-storage/tasks/[UUID]/ui_messages.json` 和同目录 `history_item.json` | 仅覆盖[默认 CLI 存储](https://github.com/RooCodeInc/Roo-Code/blob/b867ec9145750d0ae1ff7f02d35406e9bf2a0b16/apps/cli/src/lib/task-history/index.ts#L1-L16)。核对任务 ID 和[首条原始任务](https://github.com/RooCodeInc/Roo-Code/blob/b867ec9145750d0ae1ff7f02d35406e9bf2a0b16/src/core/task/Task.ts#L1892-L1910)。后续仅将 `user_feedback` 视为用户发言。普通 `text` 此时是助手输出。 |

## 为什么刚才的消息没有变成建议

- 开启后再发一条文字消息。刚更改文件的时间不能替代消息自己的时间。缺少时间、时间超出范围、混入附件、命令或工具的消息会被跳过。
- 先确认客户端启用了本地会话保存。自定义存储目录、旧版 Python Kimi CLI 的 `~/.kimi/sessions`、Copilot IDE 记录、Roo Code 编辑器的其他存储位置，以及缺少来源字段的旧版 Qwen 记录均未纳入。缺少可靠的角色和会话归属信息时，Savalet 不会在其他目录里猜测。
- 对需要通读才能判断回退或分支的文件，单文件超过 4 MiB 会跳过。Cline 和 Roo Code 的辅助文件超过 64 KiB 或与会话不符也会跳过。Copilot CLI 支持从已校验的追加位置继续读取。扫描还受总读取量和返回轮次限制。
- 符合格式只说明这句话可以交给[归纳流程](discovery.md#对话里怎样学到偏好)。一次性任务、引用他人的偏好、敏感内容等仍可能被过滤。想立即沿用的习惯可以在用户画像中手动添加。

## 验证与维护

[适配器](../apps/server/src/agent-history-formats.mjs)只接收已解析的记录和必要的元数据。[Worker](../apps/server/src/agent-learning-worker.mjs)统一核对固定路径、链接、读取预算和授权时间。修订格式时请同时更新[回归用例](../apps/server/src/agent-history-formats.test.ts)，用合成记录覆盖真实输入和容易误判的反例。不要提交个人日志、聊天内容或账号信息。

在仓库根目录执行 `node --test apps/server/src/agent-history-formats.test.ts`。用例使用临时主目录，启动真实 Worker 并检查筛选后的草稿。这些测试验证文件契约和本地归纳流程，未启动六款客户端，也不能代表实际用户对话的命中率。
