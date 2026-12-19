# Windows 桌面安装与更新

## 安装和使用

运行 `Savalet_<版本>_x64-setup.exe`，默认安装到当前用户的 `%LOCALAPPDATA%\Savalet`。安装包包含工作台、Node.js、savaletd、PDF 解析器、CLI 与 MCP 入口。电脑上缺少 WebView2 时，内置引导程序需要联网安装运行时，详见 [Tauri Windows 安装说明](https://v2.tauri.app/distribute/windows-installer/)。

首次启动在 `%LOCALAPPDATA%\io.infinitescope.savalet` 下创建独立配置与数据目录。初始工作区为空。开发版的密钥、历史记录和知识库不会被自动导入。先添加资料目录，在设置中配置模型。程序更新保留该目录，卸载时如选择清除应用数据会删除它。

从源码开发版切换后，如果历史对话为空，请在「设置 → 存储与数据 → 当前数据位置」核对目录。默认情况下，安装版使用 `%LOCALAPPDATA%\io.infinitescope.savalet\.savalet\data`，开发版使用仓库下的 `.savalet/data`。自定义路径以页面显示为准。在原仓库执行 `pnpm --filter @savalet/app-desktop dev` 会先构建工作台再打开开发版。不要让两个进程同时写入同一份数据。

桌面版仅提供个人工作台。服务器的「公开问答」插件决定匿名问答、图谱与公开资料访问是否开放。在「设置 → 官方插件」展开已安装的插件可卸载并清除该插件的设置，用户文件和对话保留。选择「可重新安装」中的插件可从应用内置文件恢复，再手动启用。

在「设置 → 官方插件」启用终端。对话与终端共用标签栏，左侧固定显示「对话主题 · 知识库范围」。打开历史对话或切回聊天时，终端仍在后台运行。关闭运行中的终端需要确认，退出应用会结束全部终端进程。

点击顶部「终端」或标签栏的加号，选择工作区或使用系统文件夹选择器。输入文字筛选子目录，上下键选择，右键或 Enter 进入，左键返回上级，Ctrl + Enter 在当前目录打开 Shell。点击 OpenCode、Claude Code 或 Kimi 等按钮可在这里启动本机已安装且在 PATH 中的 CLI。切换路径时新开标签，保留原来的进程。选择文件夹不会把资料加入知识库。

在「设置 → 关于」选择更新方式。默认在启动时和运行期间每 24 小时检查一次 GitHub 发布清单。手动模式仅在点击检查时联网。自动下载模式会在发现更新后下载并验签。三种方式都需要用户确认安装。安装前先保存工作，结束终端会话并等待当前任务完成。当前会话退出后，如仍未安装，下次启动需重新下载。

## 构建与签名

在 Windows x64 上使用 Node.js 24、pnpm、支持文件锁的 Rust 1.89 或更新版、MSVC 构建工具和 Windows SDK。在仓库根目录运行以下命令。

```powershell
pnpm install --frozen-lockfile
pnpm package:windows -Notes "本次版本的更新说明"
```

[打包脚本](../scripts/windows/package.ps1)从 [Tauri 配置](../apps/desktop/src-tauri/tauri.conf.json)读取三段式版本号，构建前端与 Rust 服务，再按[文件清单](../scripts/windows/stage.mjs)组装运行时。初次构建需要联网获取打包工具与 Node 授权文本。开发命令生成的单个桌面程序仍依赖工作区。

成品直接写入仓库根目录下的 `release\`，该目录由 Git 忽略。安装包、签名和 ZIP 按版本命名，`latest.json` 和 `SHA256SUMS` 对应最近一次构建。若工作区带有低完整性标签，直接运行安装包可能无法写入安装目录。请将同名 ZIP 解压到用户的“下载”目录，再运行其中的安装包。ZIP 仅供本地使用，应用内更新仍使用已签名的 EXE。

更新公钥在 [updater.pub](../apps/desktop/src-tauri/updater.pub)。匹配私钥由 Windows DPAPI 加密存放在原签名账户的 `%LOCALAPPDATA%\InfiniteScope\SavaletSigning\updater.dpapi`。请在公开首版前为签名密钥制定可恢复的离线备份，在另一台机器验证恢复流程。仅复制 DPAPI 文件不能保证换机可用。不要将私钥、加密副本或本地配置放入 Git 或发布附件。

`-InitSigning` 只用于尚无任何公私钥的新项目。已有安装依赖原公钥，丢失私钥后重新生成的密钥无法直接为旧客户端提供更新。参见 [Tauri 更新签名](https://v2.tauri.app/plugin/updater/)。Windows Authenticode 代码签名需要单独配置。在更新签名生成后修改安装文件会导致验签失败。

## 发布检查

1. 先在隔离环境安装旧版，测试有新版本、签名异常、版本不符、安装后重启、数据保留及手动模式。检查包内第三方授权、校验值、Windows 签名和干净系统的首次启动。
2. 经授权后，向独立公开仓库 `InfiniteScope/Savalet-Releases` 发布正式 Release。标签必须是 `v<版本>`。只上传同一批次的安装包、对应 `.exe.sig`、`latest.json` 和 `SHA256SUMS`。保持文件名不变，检查清单中的版本、说明和下载地址。主仓库可继续私有。
3. 确认匿名访问 `https://github.com/InfiniteScope/Savalet-Releases/releases/latest/download/latest.json` 和安装包均可用。使用上一版检查、下载、确认重启，并核对配置与索引。公开渠道就绪前，检查更新可能提示暂时无法获取版本。
4. 如需修正已发布内容，递增版本并重新签名。客户端限制下载地址，验证签名和版本，拒绝降级。不要重复使用已发布版本号。
