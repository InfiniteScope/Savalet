# 独立运行 Savalet Core

如果平时主要在其他 Agent 里查资料、读取偏好，可以只运行一个 `savaletd`。需要对话、Work 或管理资料时再打开工作台。日常使用远端向量、PDF 等富文档解析、完整 MCP 工具或定时发现时，继续用[完整模式](usage-and-deploy.md)。两种模式共用会话和画像文件格式。

| 使用方式 | 运行时 | 退出工作台后 |
|---|---|---|
| `pnpm start` 或默认桌面启动 | Node 托管 Rust 和需要的桥接服务 | 一起退出 |
| `savaletd --core` | Rust 提供文件监听、检索、简报、偏好查询和本机 IPC | 可独立运行，支持桌面连接 |
| `savaletd --core --workbench` | 同一 Rust 服务按需启动一个 Node 工作台 | 工作台空闲后释放，Rust 继续响应 |

## 用新目录试用

以下示例在仓库根目录用 PowerShell 7 执行。构建需要 Rust 1.89 或更高版本。已有二进制可跳过构建。独立查询不需要 Node、pnpm 或模型密钥。

```powershell
cargo build --release -p savaletd
$bin = (Resolve-Path .\target\release\savaletd.exe).Path
$homeDir = Join-Path $env:LOCALAPPDATA "Savalet\CoreDemo"
New-Item -ItemType Directory -Force -Path (Split-Path $homeDir) | Out-Null
& $bin --init-core $homeDir
$env:SAVALET_CONFIG = Join-Path $homeDir "config\savalet.local.yaml"
```

`--init-core` 只创建新目录。再次启动同一个库时跳过初始化。往其中的 `notes` 放入一篇 Markdown 笔记。生成的配置只读挂载该目录，启用本地哈希和文件监听。索引、会话和画像保存在该目录下的 `.savalet/data`。Rust 命令用 `--config` 指定配置，环境变量 `SAVALET_CONFIG` 供工作台使用。旧配置里的相对路径按启动目录解析。

### 启动与查询

一次启动核心和交互终端，Windows 会分配可用回环端口。以下凭据只保存在当前 PowerShell 会话中。长期接入请从自己的密钥管理工具加载两枚独立随机凭据。

```powershell
$env:SAVALET_CORE_TOKEN = [guid]::NewGuid().ToString("N")
$env:SAVALET_IPC_TOKEN = [guid]::NewGuid().ToString("N")
$env:SAVALET_CORE_SCOPES = "ws:notes"
& $bin --config $env:SAVALET_CONFIG --core --port 0 --tui
```

输入关键词，按回车查看资料和行号。输入 `:prefs 问题` 读取相关偏好，输入 `:quit` 结束本次前台服务。若终端只用于常驻服务，省略 `--tui`，按 Ctrl+C 停止。

- 默认凭据只有 `blog-public` 范围。上面的示例改为只允许 `ws:notes`。仅在信任客户端时，可在启动前改为 `ws:notes,user_profile`。新库没有偏好时不会虚构内容。
- 外部 Agent 的 MCP 地址为 `http://127.0.0.1:<实际端口>/mcp`，请求头使用 `Authorization: Bearer <SAVALET_CORE_TOKEN 的值>`。HTTP 简报走同一端口的 `POST /api/context/brief`。只给客户端这一枚外部令牌，禁止把工作台所在终端的整个环境传给它。
- 一个进程使用一组授权范围。想改变范围或轮换令牌时重启 Core。对不同信任等级的客户端使用完整模式的独立授权，勿共享私人令牌。`SAVALET_IPC_TOKEN` 是管理凭据，不能交给外部 Agent。纯只读部署可省略它，由 Core 生成进程内密钥。
- 连接已运行的服务时，另一个终端需要配置路径、实际端口和本次查询对应的凭据。以下以 8788 为例。单独用 `--tui` 时 `:quit` 只断开客户端。

```powershell
$bin = (Resolve-Path .\target\release\savaletd.exe).Path
$env:SAVALET_CONFIG = Join-Path $env:LOCALAPPDATA "Savalet\CoreDemo\config\savalet.local.yaml"
$port = 8788  # 换成启动日志中的端口
$target = @("--config", $env:SAVALET_CONFIG, "--port", $port)
# 先从密钥管理工具加载同一枚 SAVALET_CORE_TOKEN
& $bin @target --brief "笔记中的关键词"
& $bin @target --prefs "帮我设计一个设置页"
```

## 复用核心的两种方式

### 桌面窗口

先启动上面的独立 Core。在另一个终端配置相同的 `SAVALET_CONFIG` 和 `SAVALET_IPC_TOKEN`，将端口换成启动日志中的值。在可信的仓库根目录执行以下命令。

```powershell
pnpm install
pnpm build:web
$env:SAVALET_CORE_ENDPOINT = "http://127.0.0.1:8788/ipc/v1"
pnpm --filter @savalet/app-desktop dev
```

也可用 `pnpm start` 连接同一核心。工作台会核对配置、数据目录和 SQLite 文件是否一致。连接后桌面端继续管理自身的 Node 进程、窗口与终端。关窗不影响独立 Core。恢复默认启动前先停止该核心，清除本次试用设置的环境变量或另开一个干净终端。

### 按需使用浏览器工作台

先停止前一个实例。在已安装依赖并构建 WebUI 的可信仓库根目录执行以下命令。不要同时使用桌面复用模式。

```powershell
& $bin --config $env:SAVALET_CONFIG --core --workbench --port 0 --tui
```

输入 `:status` 查看状态，`:wake` 唤起工作台，按输出的地址访问。也可从另一终端用内部凭据执行 `& $bin @target --status` 或 `& $bin @target --wake`。

默认空闲 300 秒释放 Node，可在启动 Core 前用 `SAVALET_CORE_IDLE_SECONDS` 调整到 2–86400 秒。正在处理的请求、待确认的操作、进行中的画像或发现任务会延后释放。页面轮询会重新计时。释放后再次执行 `:wake` 获取新地址，旧地址不会自动转发。Node 休眠时不执行工作台定时任务。

## 数据与兼容性

- 试用建议使用独立目录。旧库需使用本机配置、`document_parser.provider: disabled` 及关键词或本地哈希向量。配置或已保存设置依赖解析桥、远端向量时，启动会在打开索引前报错。请保留原设置，按完整模式使用该库。
- 同一数据目录只允许一个独立 Core。不要同时以完整模式打开同一库。工作台复用时统一按 `storage.data_dir` 定位会话、画像、模型和分区设置，单独覆盖这些路径会被拒绝。
- 原始会话 JSON 仍是正文，SQLite 摘要索引可重建。已有知识库不会自动迁移。恢复完整模式可直接使用兼容配置。
- 轻量 MCP 只提供简报、证据搜索和已授权的任务偏好。画像只用已生效的主人显式或固定偏好，限全局和匹配场景，跳过草稿、工作区偏好及原始对话。简报默认不带偏好，需要显式传 `include_profile: true`。

### 本轮采用哪些偏好

终端 `:prefs`、MCP 偏好工具和附带画像的简报共用[本机规则](../crates/savaletd/src/core/preferences.rs)。请传入完整的本轮问题。已获 `user_profile` 授权时，“别用画像”或 “Skip my preferences” 会在打开画像文件前跳过本次读取。只说“不要表格”仍可采用其他适用偏好。两种说法都不会更改已保存的条目或下次请求的权限。

例如，已钉选的习惯是“给家长写通知时，先列日期”。“根据老师的留言，给家长起草一份通知”可以命中。改成“审阅通知”或“给老师写通知”就会跳过。从历史中学到的 `routine_` 工作流习惯还须在正文写明适用条件，仅凭标签无法匹配。

已撤回的条目和同范围、同类别中明确被替代的旧版本不会作为后备。相互冲突时依次考虑钉选、场景、任务与受众、主人明确填写和更新时间。仍然打平的冲突项都不采用。

独立 Core 只做字面匹配，识别部分中英文句式，不调用画像向量或生成模型。复杂例外、同义改写和跨语言请求可能漏选。需要[完整的任务匹配](preference-selection.md)时请使用工作台或 TypeScript MCP。

[接口与边界](init/interface-contracts.md#core-v1) · [Windows 实测与复现](../eval/runners/reports/core-2026-12-18.md)
