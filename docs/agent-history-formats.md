# 外部 Agent 的本地对话格式

在[跨端接入](agent-connections.md)中，你可以授权外部 Agent 向 Savalet 查询知识与偏好。**读取外部对话需要另行授权**。在「从本机 Agent 对话学习偏好」中逐个开启客户端。默认只整理开启后收到的消息，想同时整理旧对话可以在开启前勾选「近 7 天」。这个选项会自动保存，只影响之后手动开启的客户端。

默认在本机按规则整理，零模型请求。智能和深度需[另行授权](agent-connections.md#从本机对话学习偏好)。助手的回答只用于判断用户在纠正或采纳什么，不能单独证明用户有某种偏好。

### 模型归纳如何工作

1. 读取器核对主会话、时间和角色，跳过明确拒绝学习的对话。上游日志在扫描期间变化时重新核对身份，重试一次仍不稳定则暂时跳过该文件。
2. [本机筛选](../packages/profile-user/src/history-window.ts)排除常见凭证、路径、长内容、疑似指令等。智能模式保留选择、习惯、采纳、纠正、撤回和不同对话中用词相近的发言。深度模式跳过这一步意图筛选，仍保留安全检查。两者均不把会话标题、原始标识和文件位置作为字段发送。
3. 每来源积累约 15 条候选或等待 45 秒后开始。每批至多 20 条，片段估算上限 5,000 Token，可带上最多 5 条相关旧线索帮助消歧。自动任务每轮最多 4 批，剩余内容排队。「检查长对话」单次最多 16 批，若仍有余量需手动再次检查。该操作仅增加本轮本地读取量，与深度学习模式分别控制。
4. [模型归纳](../packages/profile-user/src/history-review.ts)按活动、维度和选择返回证据编号与短引文。本机验证发言存在、引文出自用户、做法与证据相关，检查临时要求和明确撤回。智能和深度都要区分个人的长期选择与当前交付要求。只提到某个项目、临时改动或对本次成品的期望，不能单独证明长期习惯。混在任务中的个人选择需要独立的原话支持。用户在后一句说明持续多年的做法时，核对是否指向同一个选择。一次弱线索只观察。跨对话重复的做法须在每段引用里找到支持，避免把只在其中一次出现的要求合并进来。不同场景同一维度分开，冲突提示复核。文字相似和模型判断仍可能出错，结果只进待审，不修改手写偏好。
5. [本机游标](../apps/server/src/agent-review-store.ts)按授权代次隔离。每来源保留最多 4,096 个已处理指纹及 160 条弱线索等证据的散列和时间。整理时忽略超过七天的观察。授权变化后旧游标失效。按月用量不含对话正文。权限、游标和用量不随备份迁移。

同一句里的临时例外可能让系统漏掉长期喜好。不同说法缺少共同用词时，模型有时能理解其中的关联，本机仍可能因为证据不足而跳过。已生成的建议不会随归纳规则变化而重新处理。需要清理旧建议时，可在「用户画像 → 待审建议」中多选并「忽略所选」。

当前按同一来源内的会话合并，不跨来源拼接原文。不同措辞能否归到同一维度取决于场景、维度与做法是否能被归一化。这里没有额外调用向量服务。跨 Agent 复用依靠用户确认后的画像。

举例来说，你在 Kimi 里写下“我写周报时喜欢先放关键数据”，Savalet 可以据此建议一条写周报的习惯。如果同一句话只出现在 Kimi 读取的文件、工具返回值或它自己的回答中，Savalet 会跳过。

## 怎样判断有没有读到对话

「已读」统计本次可用于分析的主会话数和用户发言数。助手回复、空白、工具输出和明确拒绝学习的会话都不计入。去掉首尾空白后正文完全相同的输入，在「去重后」只计一次，原始发言数不变。看到「已读」但没有新增建议时，可以查看是否发现了明确偏好、是否已有同样的建议。只有一句问题的会话也能计入已读。一次提问通常不足以说明长期习惯。

「部分记录」表示本次读取触及了文件、行或轮次限制，或有记录无法核实。若提示「部分记录格式无法解析，已跳过」，可能是会话头不受支持、记录损坏或消息过大而读不完整。可读范围内的拒绝学习会排除本轮对应会话。超过授权期或客户端读取窗口的发言无法判断。已产生的建议可以在「用户画像 → 待审建议」中删除。

要扩大授权时间，可在已开启的客户端下选择「补读近 7 天」并确认。要检查超长的 Codex 日志，可展开「检查长对话」，选择「开始本机检查」。这两项操作彼此独立。若检查超时，本次进度不会保存，可再次尝试。

## 如何定位本机记录

使用当前系统账户的主目录及平台原生路径分隔符。下文统一用 `~/` 表示，Windows 通常对应 `%USERPROFILE%`。Savalet 不会遍历其他用户目录或从历史消息中获取路径。

- 启动 Savalet 时可继承客户端的 `CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`XDG_DATA_HOME`（OpenCode）、`WORKBUDDY_CONFIG_DIR`、`QODER_CONFIG_DIR` 或 `QODERCN_CONFIG_DIR`。按客户端追加相应的 `sessions`、`projects` 或 `opencode` 子目录。Qoder 两个版本可分别迁移。只有客户端自己进程内设置的环境变量，Savalet 无法自动获知。
- 其他位置可用 `SAVALET_HISTORY_<来源>_DIR` 在启动前指定**记录目录**，优先于上述变量。来源为大写 ID，将连字符改为下划线，WorkBuddy 和 Qoder 省略 `-history`。例如 `SAVALET_HISTORY_ANTIGRAVITY_CLI_DIR` 指向 CLI 的 `brain`，`SAVALET_HISTORY_WORKBUDDY_DIR` 指向 `projects`，`SAVALET_HISTORY_OPENCODE_DIR` 指向包含数据库的目录。使用绝对本机路径或 `~/`，不接受盘根、整个主目录、网络共享路径或上跳片段。符号链接也会阻止读取。
- 重启后在「跨端接入 → 本机记录」核对自定义目录，再开启来源。路径变更后旧授权暂停，关闭再开启才会使用新位置。需要重新选择是否补读、是否发送给模型。自定义位置由工作台直接监听，开启期间会保持后台进程。默认位置可由桌面宿主监听和唤醒。
- WorkBuddy 和 Qoder 的「新消息事件」与「本机记录」分别授权。只接收新消息不授予日志访问权。Gemini CLI 旧记录仍可独立读取。

## Antigravity、WorkBuddy 与 Qoder

| 来源 | 记录和适用范围 |
|---|---|
| Antigravity 桌面版和 CLI | 分别检查 `~/.gemini/antigravity/brain` 和 `~/.gemini/antigravity-cli/brain` 下的 `<UUID>/.system_generated/logs/transcript.jsonl`。只读已完成且明确由用户提交的 `USER_INPUT` 中的请求段，忽略模型思考、元数据、附件及截断内容。不会读取完整副本或解码会话数据库。此来源不使用上一条模型回复判断采纳。参考[客户端记录说明](https://github.com/google-antigravity/antigravity-cli/issues/672)。 |
| WorkBuddy | 从 `~/.workbuddy/projects` 和 `~/.workbuddy-ai/projects` 匹配项目目录下的 UUID JSONL，核对用户提问标记或明确的输入来源。检测到相邻的 `workbuddy.db` 时，只读会话元数据，排除已删及明确标记的自动化记录。账号归属不明时停止读取。只有单独日志时无法核实软删除状态。参考[公开记录格式](https://github.com/TencentCloud/TencentDB-Agent-Memory/issues/1741)。 |
| Qoder | 分别支持[国际版](https://docs.qoder.com/zh/cli/sessions) `~/.qoder/projects` 和[国内版](https://docs.qoder.cn/en/cli/sessions) `~/.qoder-cn/projects`。匹配项目目录下的 UUID JSONL 或 [IDE](https://qoder.mintlify.app/extensions/hooks) 的 `transcript/<UUID>.jsonl`。优先使用原始输入，跳过可识别的派生任务。与 Qwen Code 的日志格式和授权均独立。 |

只识别上表描述的本地格式。云端记录、未知版本、结构不明的消息及不能核实来源的内容可能被跳过。Antigravity 在 Windows 上用本机记录核对过，WorkBuddy 和 Qoder 已用合成记录、临时目录和本机数据库测试，尚待真实客户端版本验证。

## Codex 与 OpenCode

### Codex

读取 `~/.codex/sessions/年/月/日/rollout-*.jsonl`。日期目录表示会话创建时间，几个月前创建的线程今天仍可能有新消息。扫描从新到旧查找实际存在的日期目录，最多遍历 4,096 个目录，检查 8,192 个匹配文件的属性，超限时提示仅检查了部分记录。逐条核对消息时间，限授权范围内的近 7 天。临时会话没有本机记录可读。

并行任务有时会留下大量子会话。只按修改时间截取最近的文件，可能恰好漏掉全部主会话。现在按修改时间连续检查最多 512 个文件头，可核实的分支、子任务和审查代理记录不占 64 个候选文件的名额。前 2 KiB 已能证明属于子任务时立即跳过。其余记录仍核对完整文件头，最多取 16 个有可用发言的主会话。检查文件头也计入读取预算。遇到整段拒绝学习的会话时，即使其中有可用发言，也不提交给归纳模型。

- 校验 `session_meta` 和线程归属后，从 `event_msg` 的 `user_message` 或已完成的 `UserMessage` 读取输入。图文消息只取独立的用户文字，忽略图片、路径和图片说明。混有工具、技能或无法核实的标注时放弃该条。不会从 `response_item` 恢复用户发言，避免把上下文或重放的指令算进去。
- 常规整理每次最多读 12 MiB，每段对话通常保留最近 48 条消息。按顺序检查，记录太长时会显示超出上限的日志数。未完整检查的日志不参与本轮归纳，避免错过中途提出的拒绝学习。
- 「检查长对话」单次最多读 2 GiB，读取时间预算为 25 秒。按顺序分块读取，跳过大图和长工具行，每段最多保留最近 256 条消息。遇到过大的用户记录，无法核实其中是否有拒绝学习的要求时，整段跳过。检查不会扩大授权时间，也不会让后台一直扫描大文件。短期缓存有效时，后续检查可以从已核验的追加位置继续。关闭 Codex 学习开关可以中止读取。

排查“0 条”时可对照[合成记录测试](../apps/server/src/agent-history-formats.test.ts)。仅测试进程 `NODE_ENV=test` 可为单次 Codex 读取指定 `workerData.diagnostics=true`，不允许复用线程。成功时只返回 `stats` 和 `counts`，不返回正文、标识、摘要、路径或续读位置。`files` 为本轮文件候选总数，`considered` 为核实文件头后计入名额的数量，`readableBeforeTrim` 为经过消息筛选但尚未核对整段对话的发言数。后续出现拒绝学习或无法核实的超大记录时，整段对话仍会排除。各项计数表示不同环节，不能相加当作读取总数。

### OpenCode

只读打开 `~/.local/share/opencode/opencode.db`。从最近 384 条消息记录中选择授权期内的主会话，最多取 64 段，每段最多保留 48 条消息。

- 旧版核对 `session`、`message` 和 `part`，从属于同一消息的普通文字块读取用户输入。新版核对 `session_v2`、`session_message` 和 `session_part`，直接使用用户消息的 `text` 字段。两套表并存时只用新版，迁移不完整时停止读取。
- 跳过派生会话、附件、重插的过期消息、合成和压缩内容。消息记录最多取 16,384 个字符，单个内容块最多取 8,192 个字符。附件过大导致用户消息无法完整解析时，整段会话跳过。只在用户有后续反馈时读取相邻的有效回答。工具调用、推理块和失败的回复不能证明采纳。

## 其他六种客户端的文件格式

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

- 开启后再发一条文字消息。刚更改文件的时间不能替代消息自己的时间。缺少时间、时间超出范围、正文超过 600 个字符或无法区分本人输入和附件、命令、工具输出时，消息会被跳过。
- 先确认客户端启用了本地会话保存。未指定的自定义存储目录、旧版 Python Kimi CLI 的 `~/.kimi/sessions`、Copilot IDE 记录、Roo Code 编辑器的其他存储位置，以及缺少来源字段的旧版 Qwen 记录均未纳入。缺少可靠的角色和会话归属信息时，Savalet 不会在其他目录里猜测。
- 对需要通读才能判断回退或分支的文件，通常单文件超过 4 MiB 会跳过。Antigravity 在来源总预算内按行顺序读取，行过大时跳过整份记录。Cline 和 Roo Code 的辅助文件超过 64 KiB 或与会话不符也会跳过。Copilot CLI 支持从已校验的追加位置继续读取。扫描还受总读取量和返回轮次限制。
- 符合格式只说明这句话可以交给[归纳流程](discovery.md#对话里怎样学到偏好)。一次性任务、引用他人的偏好、敏感内容等仍可能被过滤。想立即沿用的习惯可以在用户画像中手动添加。

## 验证与维护

[适配器](../apps/server/src/agent-history-formats.mjs)只接收已解析的记录和必要的元数据。[Worker](../apps/server/src/agent-learning-worker.mjs)统一核对固定路径、链接、读取预算和授权时间。修订格式时请同时更新[回归用例](../apps/server/src/agent-history-formats.test.ts)，用合成记录覆盖真实输入和容易误判的反例。不要提交个人日志、聊天内容或账号信息。

在仓库根目录执行 `node --test apps/server/src/agent-history-formats.test.ts apps/server/src/agent-project-transcripts.test.ts apps/server/src/agent-learning-opencode.test.ts apps/server/src/agent-learning.test.ts`。用例使用临时主目录，启动真实 Worker，核对已读计数、授权、长会话和筛选后的草稿。这些测试验证文件契约和本地归纳流程，未启动外部客户端，也不能代表实际用户对话的命中率。
