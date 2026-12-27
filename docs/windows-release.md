# Windows 桌面安装与更新

## 安装和使用

运行 `Savalet_<版本>_x64-setup.exe`，默认安装到当前用户的 `%LOCALAPPDATA%\Savalet`。安装包包含工作台、Node.js、savaletd、PDF 解析器、CLI 与 MCP 入口。电脑上缺少 WebView2 时，内置引导程序需要联网安装运行时，详见 [Tauri Windows 安装说明](https://v2.tauri.app/distribute/windows-installer/)。

首次启动在 `%LOCALAPPDATA%\io.infinitescope.savalet` 下创建独立配置与数据目录。初始工作区为空。已有开发版数据时，可在「设置 → 存储与数据」选择迁移内容。新用户可直接添加资料目录并配置模型。程序更新保留该目录，卸载时如选择清除应用数据会删除它。

从源码开发版切换后，如果历史对话为空，请在「设置 → 存储与数据 → 当前数据位置」核对目录。默认情况下，安装版使用 `%LOCALAPPDATA%\io.infinitescope.savalet\.savalet\data`，开发版使用仓库下的 `.savalet/data`。自定义路径以页面显示为准。在原仓库执行 `pnpm --filter @savalet/app-desktop dev` 会先构建工作台再打开开发版。不要让两个进程同时写入同一份数据。

桌面版仅提供个人工作台。服务器的「公开问答」插件决定匿名问答、图谱与公开资料访问是否开放。在「设置 → 官方插件」展开已安装的插件可卸载并清除该插件的设置，用户文件和对话保留。选择「可重新安装」中的插件可从应用内置文件恢复，再手动启用。

在「设置 → 官方插件」启用终端。对话与终端共用标签栏，左侧固定显示「对话主题 · 知识库范围」。打开历史对话或切回聊天时，终端仍在后台运行。关闭运行中的终端需要确认，退出应用会结束全部终端进程。

点击顶部「终端」或标签栏的加号，选择工作区或使用系统文件夹选择器。输入文字筛选子目录，上下键选择，右键或 Enter 进入，左键返回上级，Ctrl + Enter 在当前目录打开 Shell。点击 OpenCode、Claude Code 或 Kimi 等按钮可在这里启动本机已安装且在 PATH 中的 CLI。切换路径时新开标签，保留原来的进程。选择文件夹不会把资料加入知识库。

在「设置 → 关于」选择更新方式。默认在启动时和运行期间每 24 小时检查一次 GitHub 发布清单。手动模式仅在点击检查时联网。自动下载模式会在发现更新后下载并验签。三种方式都需要用户确认安装。安装前先保存工作，结束终端会话并等待当前任务完成。当前会话退出后，如仍未安装，下次启动需重新下载。

### 手动下载或升级

打开[官网 Windows 下载区](https://savalet.infinitescope.site/#windows)，点击「下载 Windows x64」。也可进入 [GitHub Releases](https://github.com/InfiniteScope/Savalet/releases)，展开目标版本下的 **Assets**，选择以 `_x64-setup.exe` 结尾的安装包。旁边的 `.sig` 是签名文件，`latest.json` 是更新清单。

1. 在「设置 → 存储与数据」创建备份，另行保留知识库原文件。保存工作，从托盘退出 Savalet。
2. 若旧版提示下载或签名校验失败，请丢弃那次下载的文件，重新从上面的入口下载。以 0.2.5 为例，下载 [Windows x64 安装包](https://github.com/InfiniteScope/Savalet/releases/download/v0.2.5/Savalet_0.2.5_x64-setup.exe)和同版本的 [SHA256SUMS](https://github.com/InfiniteScope/Savalet/releases/download/v0.2.5/SHA256SUMS)。
3. 在下载目录打开 PowerShell，运行 `Get-FileHash .\Savalet_0.2.5_x64-setup.exe -Algorithm SHA256`。核对同名文件的哈希，忽略大小写。如有不符，请停止安装。
4. 校验一致后，运行 EXE 覆盖安装，保留原有数据。重新打开后核对版本、历史对话和偏好。

0.2.0 Beta 只检查正式版。0.2.1 和 0.2.2 Beta 优先读取[测试版清单](../updates/windows-beta.json)，读取失败时只能回退到正式版入口。旧版把网络中断、下载失败和验签失败合并提示。刚发布时，如果还读到缓存的清单，可以稍后手动检查或直接使用官网下载区。

### 0.2.3 Beta 起的更新检查与手动下载

「设置 → 关于」同时显示版本状态、更新方式和手动下载。确认本机版本与测试版清单一致后显示「已是最新版本」。如果没有查到可靠的清单，页面会提示检查失败并保留重试入口。

Windows 开发版和安装版都能选择手动、自动检查或自动下载，选择后立即保存。开发版使用独立的更新偏好与测试版通道。下载验签成功后点击「保存安装包」，选择一个没有同名文件的文件夹。开发版不会自行启动安装程序。要使用最新源码，请在仓库更新后完全退出开发版，再运行 `pnpm --filter @savalet/app-desktop dev`。该命令会增量构建本地内核，避免误用旧的调试程序。

在桌面端「设置 → 关于 → 手动下载」点击安装包文件名，可用默认浏览器直接下载。点击「复制下载链接」即可取得对应安装包的直链。旁边的 `SHA256SUMS` 与安装包属于同一版本。

发现更新后，这里直接显示新版本的安装包。只知道本机版本时，会标明「当前版本」。点击「刷新下载链接」可独立查询官网发布目录，即使自动检查失败也能获取新链接。此操作不改变更新模式，不触发安装。官网和 GitHub 发布页作为备用入口保留。

Windows 测试版检查时请求最新清单，主地址不可用或未发现更新时，从 GitHub Contents API 复查同一文件。两个测试版来源均不可用时，只有更高的正式版可以作为补充。正式版只查询正式通道。

自动检查失败后，工作台每 15 分钟重试，最多 3 次，随后恢复每日检查。下载中断时在本次任务中最多重试 2 次。服务器提供强 ETag 时可以从中断处继续，文件标识或范围不符时从头下载。下载完成和安装前都要校验签名与版本。签名失败会丢弃文件并要求重新检查。手动模式不会自动联网检查。

## 迁移、备份与恢复

在目标版本打开「设置 → 存储与数据」。启动过的个人桌面版在 `%LOCALAPPDATA%\Savalet\data-locations.json` 记录最近使用的目录路径，最多 12 个。扫描会检查这些路径、默认位置和相邻的 `.savalet/backup-日期-时间` 旧副本，不遍历磁盘。旧版本未登记的路径可手动选择项目根目录或数据目录。

- **迁移旧数据**　选中来源并勾选所需内容，预览后确认。同 ID 对话保留当前版本。知识库合并分组和目录引用，新增目录只读，默认关闭向量化。预览会标明缺失、冲突、公开或受保护的目录。其余所选类别以来源记录为准。
- **创建备份**　勾选项目后立即生成带 SHA-256 校验的备份，保存在当前数据目录的 `transfers/manual-…`。迁机、卸载或清理应用数据前，请将整个备份子目录另存到安全位置。校验只用于检测损坏，请仅使用可信备份。
- **恢复备份**　选择手动备份、操作前备份或其他备份文件夹。恢复会替换所选类别，包含恢复时多出来的对话。知识库仍只合并目录和分组，已挂载的目录保留。恢复后如需撤回，可选择对应的操作前备份。

确认迁移或恢复后，完全退出再打开目标版本。重启前可以取消。启动器在服务打开数据前创建 `transfers/safety-…`，完成后可查看结果。中断时会尝试回滚。复用常驻核心时，请先退出核心并以独立模式打开桌面端。

备份涵盖历史对话、用户画像与反馈、知识库组织、批注、模型、应用设置和发现记录。默认只选可用的对话和画像。**备份未加密，勾选模型可能包含明文 API 密钥。** 应用设置保留目标设备的权限和文档解析服务。工作区原始文件、索引与向量、缓存、插件开关和环境变量不随备份迁移。换机时请另行复制原始资料、重新挂载失效路径并建立索引。当前按 `storage.data_dir` 的标准文件布局操作，单次内容上限 128 MiB、批注上限 5 万条。

## 构建与签名

在 Windows x64 上使用 Node.js 24、pnpm、支持文件锁的 Rust 1.89 或更新版、MSVC 构建工具和 Windows SDK。在仓库根目录运行以下命令。

```powershell
pnpm install --frozen-lockfile
pnpm package:windows -Notes "本次版本的更新说明"
```

测试版改用 `pnpm package:windows -Beta -Notes "本次测试版的更新说明"`。打包参数决定客户端使用的通道，GitHub 的预发布标记不会改变已经安装的程序。

打包时桌面端与数据服务的编译缓存分别保存在仓库内的 `artifacts/build/native/desktop/` 和 `artifacts/build/native/desktop-engine/`。每次组装使用独立的 `artifacts/build/windows-stage/` 子目录，临时文件写到 `artifacts/tmp/`。这些路径与安装目录和签名私钥分开。

[打包脚本](../scripts/windows/package.ps1)从 [Tauri 配置](../apps/desktop/src-tauri/tauri.conf.json)读取三段式版本号，构建前端与 Rust 服务，再按[文件清单](../scripts/desktop/stage.mjs)组装运行时。初次构建需要联网获取打包工具、Node 授权文本和固定校验值的 Liberation 字体源码。安装目录的 `runtime/` 含 Apache-2.0 正文、NOTICE 与第三方说明，`runtime/licenses/` 含本机依赖表、许可文本与相关源码。开发命令生成的单个桌面程序仍依赖工作区。

成品直接写入仓库根目录下的 `release\`，该目录由 Git 忽略。安装包、签名和 ZIP 按版本命名，`latest.json` 和 `SHA256SUMS` 对应最近一次构建。若工作区带有低完整性标签，直接运行安装包可能无法写入安装目录。请将同名 ZIP 解压到用户的“下载”目录，再运行其中的安装包。ZIP 仅供本地使用，应用内更新仍使用已签名的 EXE。

更新公钥在 [updater.pub](../apps/desktop/src-tauri/updater.pub)。匹配私钥由 Windows DPAPI 加密存放在原签名账户的 `%LOCALAPPDATA%\InfiniteScope\SavaletSigning\updater.dpapi`。请在公开首版前为签名密钥制定可恢复的离线备份，在另一台机器验证恢复流程。仅复制 DPAPI 文件不能保证换机可用。不要将私钥、加密副本或本地配置放入 Git 或发布附件。

`-InitSigning` 只用于尚无任何公私钥的新项目。已有安装依赖原公钥，丢失私钥后重新生成的密钥无法直接为旧客户端提供更新。参见 [Tauri 更新签名](https://v2.tauri.app/plugin/updater/)。Windows Authenticode 代码签名需要单独配置。在更新签名生成后修改安装文件会导致验签失败。

## 发布检查

**验证安装版启动**　用独立的 Windows 测试账户，分别测试默认安装目录和含中文、空格的非系统盘目录。双击安装目录里的 `Savalet.exe`，等工作台显示后修改一项偏好，再从托盘退出。确认本次启动的 Node 和 `savaletd` 进程都已退出，重新打开应用后偏好仍然生效。开发版和直接运行启动脚本都会跳过安装版的资源目录解析。

1. 先在隔离环境安装旧版，测试有新版本、签名异常、版本不符、安装后重启、数据保留及手动模式。检查包内第三方授权、校验值、Windows 签名和干净系统的首次启动。
2. 经授权后，向[主仓库 Releases](https://github.com/InfiniteScope/Savalet/releases) 发布。标签必须是 `v<三段式数字版本>`。Windows 上传同批次的 `Savalet_<版本>_x64-setup.exe`、对应 `.exe.sig`、`latest.json` 和 `SHA256SUMS`。保持文件名不变，检查清单中的版本、说明和下载地址。其他平台的附件见[桌面平台指南](desktop-platforms.md)。
3. 测试版在 GitHub 勾选 **Pre-release**。[官网](../apps/site/README.md#release-index)可按平台列出公开预发布附件。[GitHub 最新正式版](https://docs.github.com/en/rest/releases/releases#get-the-latest-release)排除草稿和预发布版。正式发布需使用高于测试包的版本并重新签名。不要把缺少 Windows 清单的发行版设为最新正式版。
4. 先确认发布页附件可匿名访问，核对上传的文件摘要和本地签名。随即将同批次的 `release/latest.json` 原样复制到 `updates/windows-beta.json` 并提交到主分支。正式版高于当前测试版时也要同步该文件。检查[测试版清单](https://raw.githubusercontent.com/InfiniteScope/Savalet/main/updates/windows-beta.json)和适用的[正式版清单](https://github.com/InfiniteScope/Savalet/releases/latest/download/latest.json)。使用上一版检查、下载、确认重启，并核对配置与索引。
5. 如需修正已发布内容，递增版本并重新签名。客户端限制下载地址，验证签名和版本，拒绝降级。不要重复使用已发布版本号。

下载与验签可以独立复测。下面的 Windows 测试使用当前源码和模拟的起始版本，访问线上清单并下载一次安装包到内存，还会检查截断文件和错误版本是否被拒绝。它不会启动安装程序。请在本地清单与主分支同步后执行。测试程序编译时会嵌入清单，复制文件可能保留打包时的旧时间戳。先刷新清单的修改时间，避免 Cargo 复用嵌入上一版清单的测试程序。

```powershell
(Get-Item -LiteralPath updates/windows-beta.json).LastWriteTimeUtc = [DateTime]::UtcNow
$env:SAVALET_TEST_FROM = "0.2.4"
cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features packaged --lib verify_live_beta_without_installing -- --ignored --nocapture
```

**内测迁移**　早期 Windows 内测包内置了旧的独立发行地址和下载白名单，切换代码不会改写已安装的客户端。请先备份，再手动安装首个使用主仓库通道的新包一次，此后再用应用内更新。不要将旧包的清单挪到新渠道复用。
