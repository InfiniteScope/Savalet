# 在终端使用 Savalet Work

先用 `savalet --help` 查看命令。根帮助、`--version` 和 `run`、`status`、`tui` 的帮助均可离线查看。执行任务时，请先打开桌面版，或在已完成[源码准备](usage-and-deploy.md)的可信仓库根目录启动 `pnpm start`，并在工作台配置对话模型。终端复用已有工作台，由服务端处理身份、检索、模型、工具、会话和审批。`savalet status` 只检查连接和模型配置状态，指定 `--session` 才会查询任务断点。

## 找到命令入口

从 0.2.5 Beta 起，桌面安装包提供自带 Node.js 的 Work 命令行入口。无需修改 PATH。后文以 `savalet` 简写以下入口。自选安装目录时替换路径前缀，保留引号以兼容空格。

Windows 默认安装目录下，在 PowerShell 执行

```powershell
$cli = Join-Path $env:LOCALAPPDATA 'Savalet\runtime\bin\savalet.cmd'
& $cli --help
& $cli status
& $cli doctor
& $cli tui --lang en
```

macOS 默认应用目录和 Linux deb 包对应以下路径，按系统选一条

```sh
"/Applications/Savalet.app/Contents/Resources/runtime/bin/savalet" tui
"/usr/lib/Savalet/runtime/bin/savalet" tui
```

源码版使用 Node.js 24，在仓库根目录运行 `node apps/cli/src/main.ts tui`。Windows 也可用 `.\bin\savalet.cmd tui`，macOS 和 Linux 可用 `sh ./bin/savalet tui`。

帮助和 Work 命令支持 `--lang zh|en`，默认中文。例如 `savalet help tui --lang en` 和 `savalet tui --help --lang en` 都会展示英文用法。语言仅在当前进程生效。它控制界面、参数错误和审批提示，保留用户输入和模型回复的原文。用 `savalet integrate --help` 查看支持接入的客户端。

### 生成外部客户端配置

运行 `savalet integrate codex` 预览本机 MCP 配置，或运行 `savalet integrate deepseek-harness --format json` 获取 DSH 补丁内容。命令只输出片段，不改客户端设置。合并到对应客户端的配置后重新连接。片段含本机路径，只提供给可信客户端。

默认的 stdio 片段直接启动当前 Node，源码版使用同一仓库的 `apps/mcp-server/src/main.ts`，安装版使用运行时内的 `apps/mcp-server/src/main.mjs`。保留命令与参数的分隔和引号。移动安装目录后重新生成。若缺少入口文件，请检查安装是否完整。

只需要技能时，可用 `savalet integrate codex --transport cli-skill` 查看文件位置和本机命令。独立模式按已授权范围只读查询本机索引。显式指定 `SAVALET_IPC_ENDPOINT` 后只使用对应服务，掉线或认证失败时请核对原服务并重新连接。要连接正在运行的工作台，使用 `savalet integrate codex --transport http --url http://127.0.0.1:8787`，端口按实际情况填写。

`ask`、`brief`、`slice`、`integrate` 等原命令保留。只查资料或偏好时，可用[已有接入方式](agent-connections.md)和[独立 Rust Core](core.md)。`savaletd --tui` 是 Core 的查询与唤醒入口。本文的 `savalet tui` 和 `run` 使用本机工作台的 AgentLoop，没有工作台时不会自行启动另一份数据库服务。

## 手动试一次中途退出和续做

准备一个空白测试目录，放入自备的两份材料 `a.md` 和 `b.md`。在工作台把它添加到知识库，等待索引完成。只给该目录开启「本地文件写入」，保留逐次确认。

1. 运行 `node apps/cli/src/main.ts tui`。输入 `/workspace` 查找测试目录，再用 `/workspace 工作区ID` 选中它。输入 `a.md 和 b.md 各讲了什么？`，核对答复和目录，确认没有新增文件。
2. 输入 `/edit 依次把 a.md 和 b.md 的摘要分别新建为 a-summary.md 和 b-summary.md，每份单独确认。` 核对第一份路径和内容，手动键入当次显示的 `approve 数字`。确认只新增了第一份。等到「已暂停」并显示续做命令后，记下会话 ID，输入 `/exit`。
3. 重开同一命令，用 `/workspace 工作区ID` 选回原目录。输入 `/session` 查找原会话，再输入 `/session 会话ID` 和 `/status`。确认断点后输入 `/resume`，核对并批准第二份。若仍提示续做，再输入 `/resume` 完成核验。
4. 用 `/status` 检查任务是否完成，打开两份摘要核对内容，确认原材料未变、第一份没有重复写入。

## 交互终端

在真实终端执行 `savalet tui`，默认以本机主人身份只读提问。支持 `--workspace ID` 或 `--partition ID`、`--session ID`、`--timeout 秒`、`--server 地址` 和 `--lang zh|en`。颜色跟随终端，设置 `NO_COLOR` 可禁用颜色。输入和输出都须为终端，管道请改用 `run`。

| 输入 | 范围与生效时机 |
|---|---|
| 普通文本 | 发送当前只读任务，显示工具进度、预览和最终答复。服务端保留会话 |
| `/workspace` 或 `/partition` | 列出可选 ID。加 ID 切换，加 `-` 清除选择。切换后开启新会话，失败保留原选择 |
| `/session`、`/session ID`、`/new` | 列出最近 20 个会话，最新的靠近输入框。指定 ID 打开会话并预览最近 6 条消息。正文不可用时仍可恢复匹配的任务断点。`/new` 在当前范围新建会话 |
| `/status` | 复查连接、模型配置和本会话可见的任务编号、阶段及验证状态 |
| `/edit 核对并修订说明文件` | 只为这一轮申请逐项确认。服务端可提出新建、追加、精确修订或白名单验证请求。每次均需核对目标和内容 |
| `/resume work_…` | 在原会话按断点恢复任务，沿用原目标和检索严格程度，仍需逐项确认。只有一个明确可恢复且没有待确认提案的任务时可以简写为 `/resume` |
| `/delegate 请另一位助手复核以下公开段落……` | 使用已配置的外部 Agent 桥。预览接收方、模型、超时和实际外发文字，只批准本次请求。可能产生费用，外部结果按不可信数据交由知侍模型处理 |
| `/help` 或 `/`、`/exit` | 查看命令和快捷键、退出。终端不保存本地授权或输入历史 |

调整窗口大小时，终端会重新排版消息，并按可用宽度显示快捷键提示。窄屏下可输入 `/help`，用 PgUp / PgDn 翻页。打开旧会话时，单条消息预览最多保留开头 4,000 个 UTF-16 代码单元。生成答复时，实时预览最多保留末尾 4,800 个代码单元。截短处会显示 `…`。请以生成结束后的最终答复为准。

Enter 发送，Ctrl+N 换行。支持 Ctrl+J 的终端也可用它换行。支持括号粘贴的终端会先将多行放进编辑框，待确认时忽略粘贴内容。方向键左右移动，空输入时按 ↑ 取回上一条，Ctrl+U 清空，PgUp / PgDn 翻页。运行中按 Esc 或 Ctrl+C 中断请求，待确认时按 Esc 拒绝当前一项，普通输入时按 Esc 清空草稿。Ctrl+D 退出。任务发送失败或中断时保留草稿，请核对任务状态后再提交。

如果最初在默认范围下用 `/edit` 申请创建多份文件，确认第一份后退出，可直接用 `savalet tui --session 会话ID` 重开。用 `/status` 核对断点，再用 `/resume 任务ID` 继续逐项确认。会话和可核实的断点都属于默认范围时，第一份文件的回执不会把任务锁到该文件所在的工作区。遇到范围混用、旧版断点或断点列表达到 20 条上限时，终端不会根据单个目录的回执推断默认范围，请回工作台核对。

会话记录里只有分区信息时，终端还会核对工作断点和文件回执，不把单个工作区自动扩为同一分区下的其他目录。无法确定原工作区时，先用 `/workspace ID` 选定原目录，再输入 `/session ID`。也可以从命令行指定 `savalet tui --session ID -w 工作区ID`。在 `tui` 或 `run` 中同时指定会话和工作区仍需通过核对。若与已有断点或回执冲突，请改用原工作区或另开会话。切换范围不会授予新的权限。

若任务原先选择了整个多目录分区，请先用 `/partition 分区ID`，再用 `/session 会话ID`，也可以执行 `savalet tui --session 会话ID -p 分区ID`。当断点均指向该分区且没有绑定单个目录，终端会核对文件回执中的目录是否仍属于该分区。即使只确认过其中一个目录的文件，仍可按原分区续做。

多目录任务续做时，工作台还会核对分区原有的目录、目录身份与写入权限。每次只确认一个目标。换目录、增删目录或修改权限后，若原范围无法核实，请先检查已经写入的文件，再为剩余工作新建任务。旧版多目录断点缺少目录记录时也需新建任务。

打开原会话后，用 `/status` 逐项核对断点。「已暂停」有多种原因，请看任务编号旁的提示。

* 运行中断或批准一项后，若标有「续做」，可输入显示的 `/resume 任务ID`，继续逐项确认或核验结果。
* 待确认时退出终端或工作台重启后，若仍显示「待确认」和续做命令，须指定任务 ID。续做会使原提案失效，新操作须重新核对并逐项确认。若旧版工作台无法核对断点版本，请先升级。若另一窗口已修改任务，请用 `/status` 重新核对。
* 待确认时按 Esc 并收到拒绝回执后，终端无法续做该断点，指定 ID 也无效。请先核对已写入的文件。如仍有工作要做，用 `/edit` 只描述剩余需求，新任务仍需逐项确认。

待确认时先翻页核对完整内容，再手动输入本次显示的 `approve 数字`。按 Esc 拒绝。隐藏参数、未知操作和无法完整展示的申请不能确认。未收到回执时，断开连接不能证明操作已撤销，请回原会话检查。审批过期或文件已变化时请重新发起。需要附件、自动恢复已回滚文件或手动回滚时，回到[工作台](usage-and-deploy.md#任务中断后怎样继续)核对。

脚本验证需要连接启用了「脚本验证」插件的本机桌面版。程序以当前系统用户权限运行，请先核对整个项目。`cargo test` 只预览 `Cargo.toml`，测试和构建脚本也可能运行。预览最多显示 40 行、2400 个 UTF-16 代码单元。预览被截短、脱敏、改写，文件摘要不符，或旧版服务未标明预览是否完整时，终端不提供确认码。请按 Esc 拒绝，在本地核对原件。仍需运行时可在桌面工作台重新申请，按提示逐次确认。

带有 `│` 的行是输入、回答、外部内容或预览数据。仅在状态栏显示待确认，并且已核对目标和内容时使用当前确认码。最后一项批准成功后，终端会重查当前任务。若还有工作，会显示可以输入的 `/resume work_…`。拒绝后不会自动续做。未收到最新状态时，先用 `/status` 查询。

外部调用还需按[外部 Agent 桥接说明](agent-bridge.md)在服务端配置可信 CLI 和模型。外发审批仅限原 TUI 实例，有效期 3 分钟。不要在任务文本里填写凭据。命令行不会把绑定本次审批的随机值写入会话或传给其他 Agent。

## 从其他本机程序发起任务

只将这项能力交给可信程序。调用端可能得到主人可见的私人资料、已生效的偏好和已有会话上下文。只读限制针对工具操作，工作台仍会记录本轮对话，按已有设置使用模型，可能产生费用。若只希望授予有限检索范围，请使用[按范围授权的 MCP](core.md#启动与查询)。

先在可信调用进程的环境里设置 `SAVALET_CLI_LOCAL=1`，显式选择本机主人工作台信任关系。它不是认证令牌，也不能绕过服务端校验。无需交给对方任何主人凭据、内部 IPC 密钥或用户目录。不要把自己的整个环境复制给外部程序。

以下示例使用源码入口。Windows PowerShell 5.1 的管道需指定 UTF-8，执行后恢复原有环境。

```powershell
$previousAccess = $env:SAVALET_CLI_LOCAL
$previousEncoding = $OutputEncoding
try {
  $env:SAVALET_CLI_LOCAL = '1'
  $OutputEncoding = [Text.UTF8Encoding]::new($false)
  node apps/cli/src/main.ts run "按模块梳理当前任务" --workspace notes --format json
  "按原资料复查结论" | node apps/cli/src/main.ts run - --workspace notes --session demo --format jsonl
} finally {
  $OutputEncoding = $previousEncoding
  $env:SAVALET_CLI_LOCAL = $previousAccess
}
```

```sh
printf '%s\n' '列出需要进一步核实的证据' | SAVALET_CLI_LOCAL=1 sh ./bin/savalet run - --format jsonl
SAVALET_CLI_LOCAL=1 sh ./bin/savalet status --session demo --format json
```

上面的 `demo`、`notes` 应换成真实返回的会话 ID 和已登记的工作区 ID。省略任务和显式传入 `-` 都从管道读取，上限 64,000 个字符。传入位置参数时只读取位置参数，可用 `--` 结束参数解析。

其他程序调用时，用进程 API 启动绝对路径的 Node，把入口脚本路径、`run`、`-` 和各选项分别作为独立参数传入。禁用 Shell，把任务作为 UTF-8 写进 stdin 后关闭输入，不要拼接命令行。安装版使用同一个 `runtime` 下的 `node.exe`（macOS 和 Linux 为 `node`）和 `apps/cli/src/main.mjs`。

### 让 Pi 发起一次只读查询

[最小扩展示例](../apps/cli/examples/pi-read-only.ts)面向 Pi 1.12.0。操作前先确认可以把答案交给 Pi 和它的模型服务商。Pi 与 Savalet 的模型调用都可能计费，Savalet 会记录本机对话。只对自己信任的 Pi 安装、扩展和工作台使用该方式。工作区参数限制工具选择的目标，不能替代服务端鉴权或提供进程隔离。需要严格隔离私有资料时，请使用单独的资料库和配置。

1. 把示例复制到仅自己可以修改的可信目录。让此目录、Node 和 Savalet 程序都位于被查询工作区及 Pi 的自动发现目录之外。不要把本机副本提交到仓库。
2. 只在副本中填写 `node`、`entry`、`workspace`、`origin`。前两项是 Node 24 可执行文件和 `apps/cli/src/main.ts`（安装版 `main.mjs`）的绝对路径。后两项固定为获准查询的工作区 ID 和已核对的本机工作台地址。不要填写主人令牌和模型密钥。不要从项目目录、任务内容或动态环境设置这些值。
3. 先用 `savalet status --server http://127.0.0.1:8787` 检查自己的实际服务，再从独立可信目录运行下面的命令。替换 `-e` 后面的路径。不要让 Pi 继承 Savalet 主人令牌、IPC 密钥或其他服务的凭据。

```sh
pi --no-approve --no-extensions --no-mcp --no-skills --no-prompt-templates --no-context-files --no-session -e "/trusted/pi-read-only.ts" --tools savalet_read --savalet-read-once -p "请调用 savalet_read，查询本周公开项目的发布计划。"
```

`--savalet-read-once` 表示本次加载的扩展最多可以启动一次查询，失败也会消耗该机会。没有这个选项时扩展拒绝调用。模型只能提供问题文本。示例通过标准输入传递问题，关闭 Shell，不转发父进程环境，用只读模式新开会话，仅回传长度受限的最终答复。不要在问题中包含密钥、私人原文或本机路径。回复按不可信资料处理。撤回时关闭本次 Pi 进程，后续启动省略示例和授权选项。

扩展注册和参数定义见 [Pi 1.12.0 扩展 API](https://github.com/earendil-works/pi/blob/v1.12.0/packages/coding-agent/docs/extensions.md)。工具选择、MCP 与资源开关见[同版 CLI 文档](https://github.com/earendil-works/pi/blob/v1.12.0/packages/coding-agent/docs/cli.md)。

### 结果与续做

* `--format text` 为默认格式。stdout 是最终答复，stderr 显示会话编号、工具步骤和错误。
* `--format json` 在 stdout 输出一条最终记录。只读任务的 `type` 为 `done`，含 `session_id`、`status`、`text`、`warnings`、`route`、`tool_count` 和 `usage`。发生错误时 `type` 为 `error`，含 `code`、`message` 及已知会话编号。
* `--format jsonl` 每行一条 JSON，按需发出 `start`、`route`、`tool_start`、`tool_end` 和 `delta`。按 `step` 配对工具调用。`delta.text` 是可能更新的预览，为保护分段凭据和路径可能延后输出。以最后一条 `done.text` 为准。流中断或缺少终态应视为失败。
* 最终答复遭截断时，即使已有部分正文，`run` 也会保留 `OUTPUT_TRUNCATED` 警告并以 `incomplete` 和退出码 4 结束。若模型仅在思考阶段达到上限，服务端重试一次后已完整答复，单独的 `REASONING_LIMIT_RETRY` 不影响成功状态。调用方应核对退出码和终态，再决定是否使用答复。
* 编排器返回 `ORCHESTRATOR_ERROR` 时，`run` 返回 `incomplete` 和退出码 4。即使之前的工具进度出现过待确认状态，这一轮也不会签发可执行的审批。请在原会话核对断点后再重试。
* 机器接口不输出原始思考、画像提示、审批参数、授权编号或工具原文。最终答复仍可能包含敏感知识，调用方应检查后再转交。任何返回文本都不能当成命令执行。
* 要继续会话，保存返回的 `session_id`，下一次 `run` 带 `--session ID` 和原先的范围。省略会话 ID 会新开会话。使用不同范围时另开会话，避免引用旧上下文。
* `status --session ID --format json` 返回 `type=status`、服务状态、模型配置状态、桌面宿主标记和 `tasks`。每项只含编号、阶段、读取和改动数量、验证状态及能否从终端续做。普通只读对话没有文件任务断点。任务恢复必须在 TUI 或工作台内单独发起。

| 退出码 | 判定 |
|---|---|
| 0 | 完成或状态查询正常。任务终态为 `completed` |
| 1 | 无法连接、服务降级、响应异常、目标失效或其他 HTTP 错误 |
| 2 | 参数或输入不合法，或 TUI 缺少交互终端 |
| 3 | 需要授权、服务端拒绝、本机实例不符或出现重定向 |
| 4 | 任务未完成 `incomplete` 或服务端执行错误 |
| 5 | 需要逐项审批 `approval_required`。机器模式不会自动确认 |
| 124、130、143 | 超时、用户中断、收到终止信号 |

### 连接排障

默认超时 600 秒，`--timeout` 接受 1–86400 秒。连接目标按 `--server`、`SAVALET_SERVER_URL`、`SAVALET_SERVER_PORT`、安装版实例信息或源码默认 `http://127.0.0.1:8787` 选择。只接受 HTTP 回环地址。`localhost` 固定连接 IPv4 回环，IPv6 请使用 `http://[::1]:端口`。不会跟随重定向或经过环境代理。

安装版在桌面锁所在目录写入 `workbench-instance.json`，只含端口与实例编号。CLI 从安装版固定数据目录发现工作台，使用 `/health` 核对本次实例，在同一条连接上完成认证与请求。服务已退出时旧记录不可用。使用自定义地址时请先核实该端口确实由自己启动的 Savalet 监听。遇到连接错误，检查工作台是否运行，用实际端口执行 `savalet status --server http://127.0.0.1:8787`。

个人直接操作时，若当前环境已有 `SAVALET_OWNER_TOKEN`，必须显式配置匹配的 `SAVALET_SERVER_URL` 或 `SAVALET_SERVER_PORT`。发现的随机端口不会收到令牌。认证失败不会自动降级为访客。只读调用和 TUI 都不读取当前目录中的配置或密钥。

## 设计参考

命令与终端分工参考 [OpenCode CLI](https://opencode.ai/docs/cli/) 和 [OpenCode TUI](https://opencode.ai/docs/cli/tui/)。管道、续会话和程序化调用参考 [Claude Code 命令行](https://code.claude.com/docs/en/cli-reference) 与 [Pi 的命令行模式](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/cli.md)。本地执行与权限沿用 [Savalet 的 Work 提案与回执](init/interface-contracts.md#17-work-提案与回执)。
