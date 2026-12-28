# 诊断外部 Agent 的 MCP 连接

## 先检查本机，再检查正在使用的连接

1. 在「设置 → 跨端接入 → 本机接入」点「MCP 自检」，或运行 `savalet doctor`。从源码运行可用 `node apps/cli/src/main.ts doctor --format json`。
2. 若自检通过，回到报错的客户端，在同一条连接上分别调用 `savalet_brief` 和 `savalet_search_evidence`。用一条已获授权、已完成索引的测试笔记中的独特短语。若只想测试读取，可以分别使用下面两个参数对象。将「北峰路线图」换成自己的测试短语。
3. 若更新后只有旧会话失败，先在客户端断开并重新连接 Savalet MCP。如果客户端没有单独重连入口，保存进行中的工作，再完整退出并重开该客户端。DSH 桌面端和 Headless 可持有不同连接，要分别确认。新建聊天可能继续复用原进程。
4. 若重连后仍失败，检查外部客户端实际启动的 Savalet 入口、运行时和授权范围。开发版与安装版可能有不同的数据目录。可从「跨端接入」重新预览接入配置，确认目标后再应用。无需删除索引或画像。

```json
{ "query": "北峰路线图", "mode": "lexical", "include_profile": false, "max_evidence": 1 }
```

```json
{ "query": "北峰路线图", "mode": "lexical", "top_k": 1 }
```

这些参数用于 MCP 工具调用的 `arguments`。若要避免把资料发送给外部模型，请仅使用合成测试笔记和客户端本地工具调试器。

## 自检能说明什么

每次自检启动一个新的 stdio 子进程，验证初始化、心跳、协议发现、工具列表、简报检索、证据检索和退出。两次读取使用同一个随机词，限定关键词模式，关闭画像读取，不调用模型。空命中可通过。总时限为 12 秒，结果仅报告耗时、阶段和安全错误码。

如果在初始化阶段返回 `SCOPE_FORBIDDEN`，当前进程没有可用的授权范围。请核对工作区变更后配置中的 `mcp.allowed_scopes` 与客户端传入的 `SAVALET_MCP_ALLOWED_SCOPES` 是否仍有交集。访客身份还需要已获准的公开范围。确认仍需授权后，再按实际需要调整配置并重连。

如果两次读取都成功，但配置里指定的部分范围已经不存在或未获授权，自检会提示 `SCOPE_REDUCED`。CLI 仍以成功退出，JSON 中包含 `warning`。明确缩小范围且所有请求的范围都有效时不会提示。核对失效项、修正配置后重新自检并重连。自检不会列出工作区名称或替你添加权限。

运行中的 stdio 连接一旦检测到安装文件或授权配置变更，就会停止返回旧工具清单和说明，提示 `MCP_RESTART_REQUIRED`。心跳仍可应答，恢复原配置后也要重连。单纯修改注释不影响连接。需要保留现有会话时，优先用外部客户端的 MCP 重连功能。

自检不会改动或重启其他客户端的进程，也无法验证那些进程当前加载的代码、环境变量、权限、检索质量或所有工作区。CLI 可继承显式本机 IPC 绑定，工作台自检使用独立 stdio 配置。只收到心跳表示进程能够应答，首次读取仍需加载工具并访问索引。

## 升级和权限收窄

在隔离环境中，Windows 0.2.5 的常驻 stdio 进程在入口文件被替换、工作区访问范围收窄后，仍能按启动时的授权读取合成笔记。新版重新连接后会加载新的授权。新版进程若发现启动入口或相关配置变化，会在工具调用时要求重连，这时心跳仍可能正常。外部客户端单独持有的连接配置发生变化时，Savalet 进程未必能检测到。

1. 收窄或撤销权限前，在每个外部客户端断开相应连接，或保存工作后完全退出客户端。升级 Savalet 前也建议这样做。
2. 预览变更并确认写入。若有失败项，请核对相应文件并重新预览。需继续使用的服务在客户端中重新连接，已撤销的服务应保持断开。
3. 在对应客户端确认工具列表。以一条合成笔记验证预期授权，避免把真实资料发给外部模型。独立的 `prefs` 服务和知识库工具需要分别核对。

**Upgrades and reduced access**

An isolated Windows test showed that a running 0.2.5 stdio process kept its original access after the launch file and workspace permissions changed. A fresh connection picked up the new permissions. Updated processes may return `MCP_RESTART_REQUIRED` on a tool call even when ping succeeds. Changes in an external client's own configuration may go undetected.

Disconnect each affected service before reducing access. If needed, save your work and fully quit the external client. Apply the configuration, resolve any failed writes and reconnect only the services you still need. After an upgrade, repeat this for each client. Verify the available tools with synthetic data, checking the separate `prefs` and library connections individually. `savalet doctor --lang en` checks a new process and leaves existing connections untouched.

## HTTP 简报请求失败

`POST /api/context/brief` 返回 401 时，先核对调用方身份。已通过主人鉴权的请求若在检索时失败，响应可能额外包含 `cause_code` 和 `retryable`。访客看不到这些诊断字段。

- 收到 403 且 `cause_code` 为 `AUTH_REQUIRED` 时，拒绝请求的是上游数据服务。检查本机服务绑定和授权，保留原调用方身份。其他拒绝原因按下表核对。
- 仅当 `retryable: true` 时，可沿用同一身份、同一工作区稍后重试一次只读查询。429 表示限流，502 时可能遇到超时、断连或索引繁忙。再次失败时停止自动重试。
- 其他 502 请先核对服务状态、协议版本和索引可用性。不要自动切换凭据、读取另一数据源或将错误当作空结果。

## 取消读取

stdio 客户端发送 `notifications/cancelled`，或 HTTP 客户端断开读取连接后，Savalet 会取消尚在等待的本机 HTTP 读取，停止后续补查和大纲翻页，丢弃迟到结果。数据服务已开始的计算可能仍会完成。取消不会触发离线回退或影响下个请求，也不会撤销已提交的写入。提交批注或画像草稿后若连接中断，请先核实保存状态再决定是否重试。

若数据服务已返回 HTTP 401、403 或 429，随后错误正文传输中断或超时，仍按原状态处理。调用方不应把这些响应解释成服务未运行。

## 按结果处理

| 观察结果 | 下一步 |
| --- | --- |
| `evidences: []` 或 `count: 0` 且工具未报错 | 检索成功，当前授权范围内没有返回命中。检查短语、工作区和文件索引状态。 |
| `MCP_RESTART_REQUIRED` | 启动入口、接入配置有变化或已不可读取。确认授权后重新连接。已运行的更早版本可能只能返回通用错误。 |
| `START_FAILED`、`EARLY_EXIT`、`MCP_RUNTIME_UNAVAILABLE` | 检查客户端的可执行文件和启动参数。源码方式还要确认使用项目要求的 Node.js 版本，并已安装依赖。 |
| `INVALID_ARGUMENTS` | 按工具列表的字段名传参。省略不用的字段，避免空字符串、空范围或 `null`，不要把参数拆到两层。 |
| `AUTH_REQUIRED`、`ACTION_FORBIDDEN`、`SCOPE_FORBIDDEN`、`PATH_FORBIDDEN` | 核对身份、目标工作区及明确授予的权限。显式绑定的 IPC 服务拒绝请求时不会切换到本地数据库。 |
| `SQLITE_UNAVAILABLE`、`SQLITE_READ_ERROR` | 检查当前版本的数据位置、索引是否建好、文件可读性。保留原始数据，再使用应用提供的索引维护功能。 |
| `SQLITE_BUSY`、`RATE_LIMITED`、`IPC_TIMEOUT`、`TIMEOUT` | 稍后重试。若持续发生，记录失败阶段、耗时及是否同时在更新索引。 |
| `IPC_NETWORK_ERROR`、`IPC_HTTP_ERROR`、`INVALID_BASE_URL` | 检查本机服务是否在运行，以及显式绑定的连接地址是否正确。 |
| `PROTOCOL_ERROR`、`IPC_PROTOCOL_ERROR`、`MISSING_TOOL` | 核对双方版本与工具清单。检索响应缺字段、损坏或无法解析时不能按未命中处理。 |
| `MCP_RESULT_TOO_LARGE` | 缩小授权范围内的查询或分段读取。只读工具结果的 JSON 大小上限为 1 MiB。stdio 单行请求上限为 256 KiB。 |
| `TOOL_EXECUTION_FAILED` | 这是非特定错误。先单独重试一次，记录第一个失败的工具和错误码。并发请求中后续的取消可能由客户端触发。 |

## 回归与边界

- 检索主请求格式错误会返回错误码。补查失败时仍保留有效的主结果，明确的访问拒绝始终生效。
- 旧索引缺少标题层级或块序号时仍可按文本查找。没有块序号时停用相邻块扩展。权限与版本字段不能省略。
- 复现旧连接时，使用隔离的客户端、合成笔记和返回 401 的测试服务。分别验证默认只读配置能命中，显式绑定返回 `AUTH_REQUIRED`。该对照可以重现旧客户端的通用失败，无法从历史通用错误推断某次请求的实际 HTTP 状态。
- 问题报告可附操作系统、应用和外部客户端版本、工具名、阶段、错误码、耗时及重连结果。请勿上传密钥、完整配置、聊天正文或私有笔记。

### 实测覆盖

下表记录 Windows 隔离环境中的对照。DSH 走真实 Cordis 客户端和 MCP 通道，笔记、故障服务和权限变化均由测试构造。命中检查读取工具结果中的正文。HTTP 200 和心跳通过都不能单独证明成功。

| 条件 | 观察 |
| --- | --- |
| 配置文件保留一个已失效、返回 401 的 IPC 地址，未显式绑定 | 同一份合成笔记，三次简报和一次证据读取。0.2.4 四次均返回通用失败。0.2.5 和本轮源码均命中四次。该默认路径的修复从 0.2.5 就已生效。 |
| 显式绑定上述 IPC | 四次均返回 `AUTH_REQUIRED`，没有切换到本地副本。 |
| 常驻进程运行中修改入口或授权 | 四组变化后心跳均可用。16 次初始化、发现或列工具请求、8 次读取和 2 次在途读取均未返回旧权限的数据。重新连接后按新授权判断。 |
| 严格限制输出长度 | 各 192 个边界样例。0.2.5 stdio 有 36 个结果出现残缺字符、24 个出现空正文，二者可能重叠。修复后的 stdio 与 HTTP 两路均未出现这两种情况。 |
| 取消两次正在等待的查询 | 0.2.5 未中断下游请求，修复后两次都中断了下游请求，后续独立读取成功。此项人为延迟了下游响应。 |
| 固定程序和配置后反复读、拒绝、超时、恢复 | 连续 3,721 秒、186 轮，6,141 项断言均符合预期，其中包含应当失败的请求。 |

较早一轮没有固定程序版本，运行中收到 28 次 `MCP_RESTART_REQUIRED`，该轮中止。另一组测试中，HTTP 服务重启后立即读取、离线再恢复后立即读取各遇到一次 `fetch failed`。另外五次重启时稍作等待再读，均成功。服务重启和客户端重连有时间差，已提交的写入尤其不应自动重放。

如果通过 HTTP 调用 `/api/context/brief`，可以在已认证的主人请求中检查 `cause_code`。例如下游限流对应 HTTP 429 和 `RATE_LIMITED`。使用 MCP 时还要检查各项工具结果的 `isError` 和错误码。遇到历史版本的通用错误，无法仅凭错误名称反推出当时的拒绝原因。

相关说明见[外部 Agent 接入](agent-connections.md)。本机回归可在仓库根目录运行下面的命令。

```sh
node scripts/run-check.mjs node --test "apps/mcp-server/src/*.test.ts" "packages/contracts/src/*.test.ts" apps/cli/src/doctor.test.ts apps/server/src/mcp-doctor.test.ts apps/web-console/src/mcp-doctor.test.ts
```
