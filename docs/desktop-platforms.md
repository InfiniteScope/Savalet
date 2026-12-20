# 桌面平台与安装准备

目前可以从源码在 Windows、macOS 和 Linux 上试用。0.2.0 Beta 的安装包以[主仓库实际发布的附件](https://github.com/InfiniteScope/Savalet/releases)为准。功能入口和实测记录见[桌面验收](desktop-beta.md)，Windows 分发、签名和更新见 [Windows 桌面指南](windows-release.md)。

## 在本机体验

用 Node.js 24、pnpm 和 Rust stable。下表是本轮覆盖的组合。非 Windows 的具体开发依赖参考 [Tauri 系统准备](https://v2.tauri.app/start/prerequisites/)。

| 系统 | 架构 | 开发环境 | 图形运行时 |
|---|---|---|---|
| Windows | x64 | MSVC C++ Build Tools、Windows SDK | WebView2 |
| macOS 15 | Apple Silicon、Intel | Xcode Command Line Tools | 系统 WebKit |
| Ubuntu 24.04 | ARM64、x64 | GCC、pkg-config、WebKitGTK 4.1、GTK 3、AppIndicator 等开发包 | WebKitGTK 4.1 |

```sh
# 仅 Ubuntu 24.04 开发环境
sudo apt-get install build-essential pkg-config curl file libssl-dev librsvg2-dev \
  libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev libxdo-dev
```

从仓库根目录启动。桌面命令会编译 WebUI 并托管本地服务。若此前用同一数据目录执行了 `pnpm start`，先将它退出。

```sh
pnpm install --frozen-lockfile
cargo build --locked -p savaletd
pnpm --filter @savalet/app-desktop dev
```

在 **设置 → 常规 → 桌面与后台** 选择关闭行为。托盘能恢复原对话、打开搜索和发现，或彻底退出。关闭到托盘后，当前终端、对话与知识库服务仍在运行。只需检索时可以[单独运行核心](core.md)。

- 在 **官方插件** 启用「桌面悬浮窗」。若系统占用了唤起快捷键，可换另一组合，或直接点击胶囊。macOS 为 ⌘ + ⌥ 搭配空格或 J。
- Linux 需要可用的 StatusNotifierWatcher 才允许收起到托盘。缺少桌面指示器时请使用最小化。原生 Wayland 合成器可能限制跨应用快捷键、置顶和定位，主窗口保留同等知识库操作。
- 开发版默认读仓库数据。安装版的数据根目录与应用资源分离。切换环境时通过 **设置 → 存储与数据** 检查来源和备份，先确认目标再迁移。外部 Agent 启动自带 CLI 或 MCP 时采用相同的[目录规则](../packages/contracts/src/desktop-paths.ts)。

| 安装环境 | 默认用户数据根目录 |
|---|---|
| Windows | `%LOCALAPPDATA%\io.infinitescope.savalet` |
| macOS | `~/Library/Application Support/io.infinitescope.savalet` |
| Linux | `$XDG_DATA_HOME/io.infinitescope.savalet`，未设置或为相对路径时用 `~/.local/share/io.infinitescope.savalet` |

## 维护与验证

[原生检查](../.github/workflows/desktop-check.yml) 手动运行。默认用调试程序演练安装后的资源布局。勾选 `package` 后，在所选原生运行器上构建安装包，挂载 DMG 或解开 DEB，验证临时副本的运行时和系统 WebView，再将安装包和校验文件作为 Actions 产物保存一天。没有创建标签、发布 Release 或写入仓库的步骤。Linux 使用 Xvfb 和独立 D-Bus 会话。测试入口为 [smoke-unix.mjs](../scripts/desktop/smoke-unix.mjs)。

1. 检查 CLI、MCP、Node、原生 canvas、Rust 数据服务与 SQLite 建库。启动主窗和独立浮窗，验证快捷键控制、终端启动/缩放/回收、窗口显隐和退出。
2. 发布前另在实际桌面检查首次启动、托盘图标、快捷键冲突、休眠唤醒、多显示器缩放、中文输入法和从文件管理器拖放。Linux 覆盖有托盘的 X11 与 Wayland。
3. 安装验收需在无开发工具的新账户上完成。验证签名或校验和、安装、启动、打开旧数据备份副本、升级、卸载后数据保留和重装。不要用正在使用的知识库做覆盖测试。

### 构建与分发

在对应系统和 CPU 架构上执行 `pnpm package:unix`。使用官方 Node.js 24 和 Rust native target。脚本随包带上本机 Node 和原生模块，依赖系统 WebView。构建工具使用单独的 npm 锁文件，首次构建自动安装。首次组装会按版本获取 Node 许可、按固定 SHA-256 获取随附字体源码，缓存在 `target/`。文件及 SHA-256 放在仓库的 `release/`，不会覆盖同名产物。命令不上传、不改版本、不发布更新。

- **macOS** 分架构生成 DMG，用户打开后拖入「应用程序」。最低版本按 [Node 24 构建要求](https://github.com/nodejs/node/blob/v24.15.0/BUILDING.md) 设为 13.5。发布前在受控构建机配置 Developer ID 及[签名和公证](https://v2.tauri.app/distribute/sign/macos/)，用 Gatekeeper 检查最终产物。CI 的本地签名（ad hoc）只适合验收，不能代替 Developer ID 与公证。资源在 `Savalet.app/Contents/Resources/runtime/`。
- **Linux** 首批面向 Ubuntu 24.04 的 deb。用系统软件安装器或 `sudo apt install ./实际下载的文件名.deb` 解析系统依赖。资源在 `/usr/lib/Savalet/runtime/`。[Debian 打包说明](https://v2.tauri.app/distribute/debian/) 中的构建机版本会影响可运行系统范围。暂不承诺其他发行版。
- 两端首批按手动安装替换升级验收。在[主仓库 Releases](https://github.com/InfiniteScope/Savalet/releases) 使用与打包版本相符的 `v<版本>` 标签，上传实际验收通过的 `Savalet-<版本>-macOS-<arch>.dmg`、`Savalet-<版本>-Linux-<arch>.deb` 和各自的 `.sha256` 文件。架构为 `arm64` 或 `x64`。[官网下载区](../apps/site/README.md#release-index)按附件逐项开放。Windows 的签名清单只用于 Windows 安装版。

## 移动端方向

优先让 Android 和 iOS 作为个人资料库的轻量客户端。以下是设计计划，当前没有开放移动端接口或网络监听。

1. **只读验证**。电脑保存原库、索引、密钥和个人偏好。手机扫描一次性配对码，电脑确认设备名和允许的目录。用成熟的端到端加密通道连接已配对设备，设备凭据放在系统安全存储中。初次只提供检索、阅读带出处的摘要和收藏。设备可随时撤销，撤销后已签发会话也须失效。
2. **离线和采集**。默认不缓存全文，用户可指定少量资料离线阅读。对系统分享面板传来的链接、文字和文件，先保存在本机待确认队列。主机离线时明确显示待发送。恢复连接后核对目标、版本和权限，按内容和请求 ID 去重，冲突保留两个版本。
3. **跨端偏好**。只同步用户授权的生效条目，跨端新建议先进入草稿。设备被撤销后停止同步，保留本机清理入口。禁止映射主人的完整文件系统、桌面终端或工具执行接口。先测耗电、首屏、弱网断开恢复和撤销授权，再决定是否加入远程问答。
