# 桌面平台与安装准备

Windows、macOS 和 Linux 可从[主仓库发布页](https://github.com/InfiniteScope/Savalet/releases)下载安装包，也可以从源码试用。功能入口和实测记录见[桌面验收](desktop-beta.md)，Windows 分发、签名和更新见 [Windows 桌面指南](windows-release.md)。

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

- 在 macOS 上，按住主窗口顶部的 Savalet 标志、会话标题或空白处即可拖动，松开鼠标后窗口停在新位置。双击同一区域可以放大或还原窗口。左上角的红色按钮沿用上面的关闭设置。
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

**macOS 0.3.0 Beta** 使用临时签名，未经 Apple 公证。浏览器下载后可能被系统拦截。请先核对[发布页](https://github.com/InfiniteScope/Savalet/releases)来源和同版本的 `SHA256SUMS`。校验和只能确认文件与发布版本一致。如果校验不符，或系统提示文件损坏、含有恶意软件或将损坏电脑，请勿运行。

1. 选择 Apple Silicon（arm64）或 Intel（x64）的 DMG。打开终端，输入 `shasum -a 256 `，注意末尾有一个空格。把下载的 DMG 拖进终端，按回车。将结果与清单中同名文件的 64 位校验值逐位核对。
2. 退出旧版，备份数据，打开 DMG，将 Savalet 拖入「应用程序」。复制完成后推出磁盘映像，从「应用程序」双击 Savalet。
3. 如果仅提示无法验证开发者或 Apple 无法检查是否有恶意软件，先关闭提示。确认信任该版本后，在一小时内到「系统设置 → 隐私与安全性」找到 Savalet，点击「仍要打开」，按系统提示确认。只对该应用操作。如无此选项，请参阅 [Apple 官方说明](https://support.apple.com/zh-cn/guide/mac-help/mh40616/mac)。

在目标系统和 CPU 架构上准备官方 Node.js 24 和 Rust native target，在仓库根目录运行 `pnpm install --frozen-lockfile`。脚本随包带上本机 Node 和原生模块，依赖系统 WebView。构建工具使用单独的 npm 锁文件，首次构建自动安装。首次组装会按版本获取 Node 许可、按固定 SHA-256 获取随附字体源码，缓存在 `target/`。脚本不覆盖 `release/` 下的同名产物，不改版本、不创建 GitHub Release。

- **macOS 本机开发和 CI** 执行 `pnpm package:mac:local`，无需开发者账户。直接打开 `artifacts/build/native/desktop/release/bundle/macos/Savalet.app`。每次验证通过后会更新 `target/desktop-test/` 中同名的 `*-local.dmg` 和校验和。它们仅供测试，分享后仍可能被 Gatekeeper 拦截。该应用与已安装版本共用默认数据目录，测试时请使用独立账户或隔离配置。
- **macOS 临时签名公测版** 显式执行 `pnpm package:mac:beta`，再运行 `SAVALET_SMOKE_PACKAGE=adhoc-beta node scripts/desktop/smoke-unix.mjs`。在原生检查中同时勾选 `package` 和 `mac_beta` 可执行相同流程。产物写入 `target/macos-beta/`，不覆盖同名文件。此模式忽略个人开发证书和分发凭据。只在预发布页提供，并注明未经公证、首次打开方式和完整校验清单。不要重命名本机测试包用于分发。
- **macOS 公证版** 配置好分发证书和公证凭据后执行 `pnpm package:unix`。分架构生成 DMG，用户打开后拖入「应用程序」。最低版本按 [Node 24 构建要求](https://github.com/nodejs/node/blob/v24.15.0/BUILDING.md) 设为 13.5。资源在 `Savalet.app/Contents/Resources/runtime/`。
- **Linux** 执行 `pnpm package:unix`。首批面向 Ubuntu 24.04 的 deb。用系统软件安装器或 `sudo apt install ./实际下载的文件名.deb` 解析系统依赖。资源在 `/usr/lib/Savalet/runtime/`。[Debian 打包说明](https://v2.tauri.app/distribute/debian/) 中的构建机版本会影响可运行系统范围。暂不承诺其他发行版。
- 两端首批按手动安装替换升级验收。在[主仓库 Releases](https://github.com/InfiniteScope/Savalet/releases) 使用与打包版本相符的 `v<版本>` 标签，上传实际验收通过的 `Savalet-<版本>-macOS-<arch>.dmg`、`Savalet-<版本>-Linux-<arch>.deb` 和各自的 `.sha256` 文件。架构为 `arm64` 或 `x64`。[官网下载区](../apps/site/README.md#release-index)按附件逐项开放。Windows 的签名清单只用于 Windows 安装版。

#### macOS 本机签名

如果钥匙串中已有 Apple Development 证书，推荐先运行 `security find-identity -v -p codesigning`，把对应行的 40 位十六进制指纹设为 `APPLE_DEVELOPMENT_IDENTITY`。应用、Node、savaletd 和原生模块会使用同一证书，并保留强化运行时。

```sh
export APPLE_DEVELOPMENT_IDENTITY='替换为开发证书指纹'
pnpm package:mac:local
SAVALET_SMOKE_PACKAGE=true node scripts/desktop/smoke-unix.mjs
```

未设置此变量时使用临时签名（ad hoc）。临时签名没有团队标识，macOS 26.6 会阻止启用强化运行时的 Node 加载临时签名的画布模块。因此，仅在临时签名的本机和公测构建中对 Node 省略强化运行时选项。这些构建均不向 Apple 提交公证。

#### macOS 公证版的配置

构建机需要完整 Xcode、Apple Developer Program 团队的 [Developer ID Application 证书及对应私钥](https://developer.apple.com/help/account/certificates/create-developer-id-certificates/)，以及 [Apple 公证服务](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)的访问权限。将凭据保存在钥匙串，勿写入仓库、命令行参数或构建日志。

```sh
# 在构建机上一次性配置，按提示输入团队信息和 App 专用密码
xcrun notarytool store-credentials savalet-notary
security find-identity -v -p codesigning

# 把下方证书示例替换成上一条命令列出的完整名称
export APPLE_SIGNING_IDENTITY='Developer ID Application: Example (AB12345678)'
export APPLE_NOTARY_PROFILE='savalet-notary'
pnpm package:unix
```

脚本为 Node、savaletd、原生模块和应用依次签名，启用强化运行时，仅 Node 获得 JIT 权限。脚本会将应用压缩包和签名后的 DMG 分别提交给 Apple，等待通过并装订票据。挂载后对未修改的应用副本复核脚本所签的每个二进制、团队和票据，使用 Gatekeeper 检查 DMG 和应用，通过后才写入 `release/` 和最终 SHA-256。缺少凭据或验证失败时停止。首次公证可能耗时较长，可用 `xcrun notarytool history --keychain-profile savalet-notary` 查询。

发布前仍要在干净的 Mac 上用浏览器下载，在访达中拖入「应用程序」并首次启动。CI 会在临时副本中加入测试代码，不能用它替代这一检查。

## 移动端方向

Android 可用 [APK 和电脑确认配对](mobile-android.md)，浏览器可用 [移动端网页演示](mobile-alpha.md)。两种独立服务都须手动启动，桌面应用不会自动监听网络。网页演示只监听回环地址，Android 服务可指定电脑私网地址。设备只访问临时分享库。电脑可以[逐条预览并分享摘录](mobile-transport.md)。

以下是后续接入个人资料库的目标，当前测试包暂未提供整库同步。

1. **只读验证**。电脑保存原库、索引、密钥和个人偏好。手机扫描一次性配对码，电脑确认设备名和允许的目录。用成熟的端到端加密通道连接已配对设备，设备凭据放在系统安全存储中。初次只提供检索、阅读带出处的摘要和收藏。设备可随时撤销，撤销后已签发会话也须失效。
2. **离线和采集**。默认不缓存全文，用户可指定少量资料离线阅读。对系统分享面板传来的链接、文字和文件，先保存在本机待确认队列。主机离线时明确显示待发送。恢复连接后核对目标、版本和权限，按内容和请求 ID 去重，冲突保留两个版本。
3. **跨端偏好**。只同步用户授权的生效条目，跨端新建议先进入草稿。设备被撤销后停止同步，保留本机清理入口。禁止映射主人的完整文件系统、桌面终端或工具执行接口。先测耗电、首屏、弱网断开恢复和撤销授权，再决定是否加入远程问答。
