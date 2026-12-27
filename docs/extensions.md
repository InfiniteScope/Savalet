# 在 Savalet 中使用和开发扩展

要让 Work 学会按固定步骤整理资料，可以导入一份技能，也可以把多项技能、提示词和参考资料放到自己的插件目录里，在独立仓库开发和分享。想查询电脑上的文献服务，可以连接它的 MCP 端点。需要增加 Savalet 自身的功能时，可以提交原生插件。

这里的 MCP 连接由 Savalet 发起。要让 Codex 等外部 Agent 使用 Savalet 中的资料，请打开「设置 → 跨端接入」。

## Work 怎么选工具

启用多个扩展后，可以直接说要做的事，例如「帮我核对舞美部的设备库存，雾机还剩几台？」。工具多时，Work 优先展示与问题相关的能力。中途出现新的线索，模型可以继续查找其他工具。是否调用仍由模型决定。

展开对话中的工具记录，可以分清这几步。

- **查找可用工具** 只调整下一步展示的工具列表，没有执行插件。
- **已查看候选** 表示在本机查阅了技能或 MCP 的用途。查看目录不会连接 MCP 服务。使用云端模型时，模型可以看到本轮返回的候选名称和简短说明。
- **已读取技能资料** 或 **已查询本机服务** 表示已经读取。还要核对答案里是否用对了资料。

若几个来源很相近，在问题里写明服务名、技能名或具体用途。明确指定技能还可以用下方的 `/skill`。授权已撤销时请重新确认后开启新请求。兼容脚本仍须用 `/plugin` 显式调用。详见[多插件对照测试](tool-selection-evaluation.md)。

## 制作和使用个人插件

1. 复制[会议小助手示例](../examples/vendor/meeting-notes)到自己的目录，或用[个人插件脚手架](plugin-development.md)创建并检查插件。一个目录对应一个插件，无需将文件提交给 Savalet。
2. 在本机「设置 → 插件 → 我的插件 → 导入目录」选中该目录。核对每项技能、提示词、参考资料和跳过提示。确认信任整个插件后，勾选授权并点击「授权并启用」。使用云端模型时，它可能收到资源名称、简介和按需读取的文本。
3. 在 Work 选择「写入前确认」，关闭「仅知识库」。试试「用会议小助手整理纪要。周五决定先给老用户开放试用，小李周一发邀请，后续是否扩容待定。」展开工具记录，检查 `skill.read` 是否读取了纪要技能和 `references/actions.md`。工具记录中的 `@1` 等编号只在本轮有效。也可以请它用 `meeting-notes--agenda` 准备下次会议。
4. 修改源文件后，点击已安装的插件名称，选择「更新」，重新选择目录并核对授权。更新保留原启停状态，取消或失败保留旧版本。应用保存已授权文本的快照，不监听源目录。关闭开关或移除时，原件仍归你管理。

### 在 Work 指定技能或提示词

模型没有主动使用技能时，打开「我的插件」，点已启用的插件名称，展开所需资源，点击「复制 Work 指令」。把指令粘贴到本机 Work 的消息开头，在空格后补上任务。下面这条消息会指定会议小助手来整理纪要。

```text
/skill meeting-notes--minutes 今天决定先给老用户开放试用，小李周一发邀请。是否扩容下周再议。
```

复制操作只写入指令和资源标识。发送时 Work 重新核对授权，先调用 `skill.read` 读取正文第一页，再让模型作答。检查工具记录可以确认是否读取成功。长文续读、引用参考资料和落实具体要求仍取决于所选模型。资源被停用、移除或当前权限不支持时，Work 会提示原因。核对插件状态，关闭「仅知识库」和「自动写入」后重试。指令也适用于独立技能，例如 `/skill compare-papers 对比这两篇文章`。

### 目录与兼容范围

| 来源 | 可导入的文本 |
| --- | --- |
| Savalet | `savalet.plugin.json` 使用示例中的 `schema: 1`、稳定的 `id`、名称、版本和简介，`skills` 列技能目录或文件，`prompts` 列提示词文件。只导入清单列出的资源及对应参考资料。 |
| 无清单 | 根目录 `SKILL.md`、`skills/<name>/SKILL.md`、`skills/<name>.md`、`prompts/<name>.md`。插件标识取自目录名，更新时请保持目录名不变。 |
| [DSH 文件系统技能](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/skill/skill-filesystem/README.md) | 单个技能目录的 `SKILL.md`，或插件内 `skills/<name>/SKILL.md` 与 `skills/<name>.md`。只复用带名称、描述和正文的静态技能。 |
| [Pi 包](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md) | `package.json` 中有 `pi` 时只读取 `pi.skills` 和 `pi.prompts` 声明的资源。支持 `skills/`、`prompts/` 和 `resources/` 下的同名目录，允许开头的 `./`、独立路径段 `*`、`**`、`*.md` 和 `!` 排除项。无法解释排除项时跳过该类资源。无 `pi` 声明时使用标准目录。 |

技能文件头写法见下文。技能的同级 `references/` 可包含最多 12 份 Markdown 或纯文本资料。提示词文件可以直接写正文，文件名去掉 `.md` 后作为资源名，可在 YAML 文件头加 `description`。模板变量如 `$1` 按原文保留。插件标识最长 48 位，技能名和提示词名最长 64 位，均使用小写英文、数字和单个连字符。Work 用 `插件标识--资源名` 区分不同插件的同名技能。npm 包名或目录名包含其他字符时会转换为稳定的标识，以预览为准。

每包最多 12 个技能和提示词。选择独立的 UTF-8 文本目录，避免夹带私人资料。导入最多 64 个候选文件，单个最多 128 KiB，合计最多 300 KiB。「导入目录」和「仅预览文本」不会执行代码、安装依赖或启动服务。声明 `disable-model-invocation: true` 的资源会跳过。

## 让 Work 查询 DSH 知识库

如果已经在 DSH 里整理了文档，用[宿主桥接](../examples/dsh-bridge/README.md)可以保留原来的插件和索引。当前只接入 `dsh-knowledge@0.5.2` 的只读检索。其他插件的能力见[兼容实测](plugin-compatibility.md)。

1. 在 DSH 中勾选允许检索的库，按安装说明加载桥接。未指定库时 DSH 可能开放全部库。已配置全局重排的 DSH 需要单独的无重排配置。
2. 打开「设置 → 插件 → 我的插件 → 连接 DSH」。粘贴本机配对码，核对端口、版本和范围后授权。先在详情里用已知文档名试搜，这一步无需模型。配对码要像密码一样保管。
3. 在本机 Work 选「只读」或「写入前确认」，关闭「仅知识库」。直接提问，例如「白桦摄影展的入选作品要交几张，交给谁？」。模型决定是否查询，展开工具记录可看到 `dsh.search`。资料片段可能发给当前模型。模型也可能选择不调用，参见[实测与边界](dsh-bridge-evaluation.md)。
4. 关闭开关可以停用。断开连接会撤销 Savalet 保存的授权，DSH 里的原件和插件保持不变。修改 DSH 的库范围后需重新配对。之前的问答仍保存在当前会话，使用桥接的轮次不参与后续自动上下文或偏好提炼。

Savalet 按需向同机已运行的 DSH 发送本轮提问中的检索词，走 DSH 原生工具和权限检查。桥接只回传标题与摘录。不开启后台同步，也不把 DSH 原生插件载入 Savalet 进程。配对只允许这一项检索，不能执行任意插件。Codex 等外部客户端不会继承此权限。

## 复用 DSH 和 Pi 工具

打开「设置 → 插件 → 我的插件」，按来源选择操作。

1. **已装在本机**时，点击「扫描 DSH / Pi」。扫描只读取清单和文件信息。看到「工具待检测」表示找到了入口，实际能否运行还需要检测。若只需要技能或模板，选择「仅预览文本」。
2. **手头有单个脚本**时，点「选择脚本」，选取可信的入口文件并指定来源。可以用[两份术语查询示例](../examples/compat/README.md)练习。
3. 点击「隔离检测工具」。这一步会执行入口的初始化和注册代码。核对来源、摘要、同包文本与工具列表，只勾选需要的工具，再确认授权。不要选择含有密钥的文件。
4. 展开已安装的插件，输入文本试用。也可以复制 Work 指令，粘贴到本机 Work 的消息开头。下面假设导入示例时将插件命名为 `dsh-glossary`。

```text
/plugin dsh-glossary/lookup_term API
```

工具会返回 `Application Programming Interface`。无参数工具省略末尾的查询词。请单独发送这条指令，避免附带文件、路径、账号或密钥。指令本轮只运行所选工具，直接显示文本。Work 的历史记录会保留指令与结果，两者均不进入后续模型上下文、压缩摘要和偏好学习。普通对话没有调用脚本的权限。

### 支持的接口

| 插件使用的能力 | 在 Savalet 中的处理 |
| --- | --- |
| [DSH 工具](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/tool.md) | 通过 `apply(ctx)`、`ctx.tools.register` 和 `defineTool` 注册。支持文本输出、局部 `tools/result` 和 `ctx.effect` 清理。 |
| [Pi 扩展](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md) | 支持默认导出、`pi.registerTool`、部分 TypeBox 定义和本次调用内的启动、结果与关闭事件。 |
| 多入口、相对依赖、宿主知识服务、UI、文件、网络、命令和常驻任务 | 暂不直接运行。可单独导入符合要求的文本。若原宿主已有可信的只读 HTTP MCP 端点，可在「技能与 MCP」另行连接和授权。 |

脚本限一个 UTF-8 文件，最多 128 KiB，支持 JS、MJS、基础 CJS 及可擦除类型的 TS。每包最多 12 个工具。支持无参数、一个字符串和最多 8 个固定数值字段组成的扁平对象。参数用 1–2000 个字符输入，对象使用单行 JSON，例如 `{"dist":10,"min":50,"sec":0}`。DSH 结构化输出可由脚本的 render 转成文本。设置页试用与 Work 均支持最多 12000 字符的纯文本结果。不要把脚本运行环境当作完整的 Node.js 或 Cordis。

### 发现、授权与执行

```mermaid
flowchart TD
    UI["我的插件"] --> Scan["扫描清单与文件信息"]
    Scan --> Text["仅预览文本"]
    Scan --> Probe["隔离检测入口"]
    UI -->|选择单个脚本| Probe
    Probe --> Review["核对来源并勾选工具"]
    Text --> Store["本机授权与副本"]
    Review --> Store
    Store -->|技能或提示词| Skill["Work /skill 读取文本"]
    Store -->|指定工具| Run["设置页试用或 Work /plugin"]
    Run --> Policy["检查身份、授权、输入并记录审计"]
    Policy --> Guest["临时进程内的 QuickJS 和 DSH 或 Pi 接口"]
    Guest --> Result["校验输出并显示纯文本"]
```

代码入口依次为[本机扫描](../apps/server/src/extensions/compat-discovery.ts)、[授权存储](../apps/server/src/extensions/store.ts)、[Work 调用](../apps/server/src/extensions/tools.ts)和[运行器](../apps/server/src/extensions/compat.ts)。[兼容接口](../apps/server/src/extensions/compat-bridge.ts)在[隔离进程](../apps/server/src/extensions/compat-worker.mjs)内运行。DSH 和 Pi 的注册方式不同，但在授权页都只展示工具名、用途和输入字段。检测和实际调用各自初始化一遍，避免不同插件和会话共享内存。

- **发现**由本机服务按需完成。默认检查 `~/.dsh` 的 vendor、技能和各 profile 的插件目录，以及 `~/.pi/agent` 的扩展、技能、提示词、npm 和 git 包。支持绝对路径环境变量 `DSH_HOME`、`DSH_PROFILE_DIR` 和 `PI_CODING_AGENT_DIR`。未覆盖的位置可手动选取。扫描最多检查 16 个 DSH profile、2048 个目录项，返回最多 96 个候选。重新扫描或超过三分钟后需重新选择。
- **授权**绑定预览时的脚本副本、SHA-256 摘要和勾选的工具。摘要只用于检查副本一致性，无法证明作者身份。修改原目录不会改动已授权的副本。更新需要重新预览、授权，保存成功后才会替换旧版本。
- **执行**时服务按需启动短生命周期进程，在 [QuickJS WebAssembly](https://github.com/justjake/quickjs-emscripten) 中只提供受限的注册接口和本次工具输入。未向脚本开放 Node、其他工具、聊天历史或用户画像。每次调用重建环境，最多同时运行两个进程，QuickJS 堆限 16 MiB，执行时间目标上限 400 毫秒，外层进程超时 5 秒。堆限不包含 Node 和 WebAssembly 引擎本身。耗时或不兼容的脚本可能被中止。

## 导入单个技能

1. 在「设置 → 插件 → 技能与 MCP」选择「导入技能」。
2. 选择 `SKILL.md`，有需要再选 `references/` 下的 Markdown 或纯文本资料。逐份核对预览，点击「授权并启用」。
3. 在 Work 中试试「请用对比阅读的方法整理这两篇论文」。展开工具记录，可以检查是否调用了 `skill.read`。

可将下面的内容保存为 `SKILL.md` 试用。

```markdown
---
name: compare-papers
description: 对比阅读两篇论文，整理各自的结论和适用范围。
---

先分别找出论文要解决的问题和所用数据。对齐评估指标后再比较结果。
如果实验条件不同，请标注哪些数字不能直接比较。为关键结论附上原文出处。
```

支持 [Agent Skills](https://agentskills.io/specification) 的静态文本部分。导入时只保存所选文件的副本。名称为 1–64 位小写英文和数字，单词之间用一个连字符。描述最多 1024 字符。每个文件最多 128 KiB，参考资料最多 12 个，单个技能保存后最多 300 KiB。不会跟随链接读取文件、执行脚本或采用 `allowed-tools` 提权。

个人插件和独立技能都在本机根据当前消息与资源名称、描述中的共同用词排序。模型先看到本轮编号、类型和是否匹配，需要时再读取简介、正文或指定的参考资料。描述写清用途有助于发现技能。更新独立技能时，移除旧授权再导入即可。

## 连接本机 MCP 服务

1. 自行启动信任的本机服务，确认支持无需登录的 Streamable HTTP。
2. 选择「连接 MCP」，输入便于识别的名称和地址，例如 `http://127.0.0.1:8000/mcp`。点击「查看工具」只请求服务信息和工具清单。
3. 逐个检查用途和数据来源，勾选需要的只读工具，每个服务最多 12 个。点击「授权并启用」。
4. 在 Work 中用服务名和关键词提问，例如「帮我在文献库查询固态电池的论文」。展开 `mcp.read` 查看调用记录。

地址仅支持 `127.0.0.1` 或 `localhost`、1024–65535 端口和 `/mcp` 路径。连接固定到本机 IPv4，拒绝重定向、查询串、凭据和其他地址。不会启动外部进程。支持 [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) 的工具查询子集，以及[旧版初始化流程](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)。

只列出明确声明只读、名称为查询类、无参数或可用单个关键词查询的工具。声明有破坏性、开放网络访问、执行命令、文件访问、动态请求头等能力的工具会被过滤。只传服务名可查看已授权清单。实际调用前重新检查服务信息和工具定义，发生变化时需要重新授权。只接收文本，最多取前 3000 字符。服务超时、无文本结果或不支持该协议时会停止本次查询。

**请只授权自己信任的内容和服务。** 只读声明由服务提供，Savalet 无法约束外部进程的真实行为。查询词只能从本轮用户消息摘取，最多 180 字符，并过滤常见凭据、路径和网址。请避免在消息中输入敏感信息。所选模型可能收到技能内容、工具清单和查询结果。如果使用云端模型，这些内容会交给对应的模型服务。

## 停用和移除

个人插件、单个技能和 MCP 仅供本机直连的主人在 Work 中使用。日常 Chat、仅知识库、自动写入和访客会话不会获得这些工具。导入内容和服务返回值均作为不可信资料处理，不能授予新权限。

这一轮读取过扩展内容后，联网搜索的关键词需来自用户当前消息，网页地址需由用户提供或来自本轮联网搜索结果。这样可以阻止技能正文里的指令直接把私有内容拼进搜索词或网址。

在设置中关闭开关即可停用。展开名称后可移除本机副本和授权，保留原文件与服务。撤销会中止尚未完成的请求，重新启用从下一轮生效。已发出的数据无法收回。授权保存在应用数据目录的 `extensions.json`。个人插件内的技能、提示词和已授权脚本工具各计一项，独立技能和 MCP 连接也各计一项。含停用项在内最多 32 项、合计 4 MiB。

## 开发原生插件

原生 TypeScript 插件与宿主同进程运行，需要代码审查并随应用构建。SDK 在当前工作区提供。阅读[贡献说明](../CONTRIBUTING.md#贡献插件)了解审核和注册流程。

- 从 [阅读清单示例](../packages/plugin-host/examples/sources.ts) 开始。通过 `@savalet/plugin-host/sdk` 导入 `definePlugin`、`knowledgeReader`，声明 ID、版本、工具和可选上下文钩子。工具自动加上插件 ID 前缀，例如 `reading-list.sources`。
- `knowledgeReader` 只接受 `query`。它沿用当前用户的知识库可见范围和工作区，通过本地 IPC 搜索。插件可在 `summarize` 中整理获准的证据。不得从参数扩张权限、直接访问私有存储或执行任意命令。
- 从 `@savalet/plugin-host/testing` 导入 `testPlugin`，注入测试数据后经真实的插件宿主、策略、工具运行时和审计试用。参考[示例测试](../packages/plugin-host/src/sdk.test.ts)，覆盖访客、越界数据、非法参数与停用。示例只在测试中注册。
- 在仓库根目录运行以下命令。

```sh
pnpm --filter @savalet/plugin-host test
node scripts/run-check.mjs node --test "apps/server/src/extensions/*.test.ts"
```
