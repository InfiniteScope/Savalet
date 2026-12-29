# Android 测试版

这是 Savalet Mobile 0.1.0-alpha.1。应用标识为 `site.infinitescope.savalet.alpha`，与桌面版本各自编号。支持 Android 8.0+ 的 ARM64 与 x86_64，建议先更新系统 WebView。Android 8.0 为安装下限，目前仅在 Android 16 模拟器运行过。

## 安装与配对

如果收到含 APK 的测试压缩包或单独的 `Savalet-Mobile-Peer-alpha.zip`，可在电脑解压，按 README.txt 操作。在解压目录运行 `node scripts/pair-mobile.mjs`，输入可信私网地址的序号后直接进行下面第 3 步。仍需 Node 24 和 OpenSSL。此工具不含知识库读取模块。用完整仓库的开发者还可以[在电脑上确认分享单条摘录](mobile-transport.md)。

1. 使用可信测试人员直接提供的 `Savalet-Mobile-0.1.0-alpha.1.apk`。核对发件人另行提供的 SHA-256。手机安装后即使没有电脑，也能写笔记、阅读、搜索和收藏。
2. 在可信私网的电脑上进入仓库，使用 Node 24 和 OpenSSL，启动下列命令。将示例地址换成分配给电脑的私有 IPv4。只允许测试手机访问此端口。命令行显示的邀请包含地址、完整证书指纹和一次性码，五分钟有效。不要公开发送、截图或写入问题报告。
3. 手机点「同步 → 配对电脑」，粘贴整段邀请，核对来源、地址和指纹，点「配对电脑」。45 秒内在电脑确认刚发起的请求，输入 `allow 六位编号` 只读，或 `allow 六位编号 append` 同时允许追加。设备名由手机填写，不能单凭名字信任。意外请求用 `deny 六位编号` 拒绝。
4. 手机点「接收新资料」。允许追加的设备可选中本机笔记、检查目标后发送。测试电脑的 `add hello` 添加样例，`list` 查看编号和时间，`devices` 查看授权，`revoke 设备编号` 撤销指定授权。
5. 断网后先点「接收新资料」，确认上一次发送是否成功，再决定是否重发。电脑主动撤销后，手机下一次同步收到拒绝才会清理下载副本。手机可主动撤销配对，离线时可只清理本机配对，之后还要在电脑上撤销。手机手写记录会保留。桌面服务退出后临时资料、设备授权和证书均失效，再次使用需新邀请。看到身份变化时核实电脑，在手机清理旧配对后重新连接。
6. Android 暂时无法读取配对密钥时，下载副本和配对信息均保留。解锁手机后重试。若密钥已丢失，可在电脑撤销旧授权，手机主动清理本机配对后重新连接。这会删除旧下载副本，保留手写记录。

```sh
node apps/mobile-peer/server.ts --secure --memory --host 192.168.1.20 --port 8789
```

使用回环地址可配合开发机上的 [ADB 反向端口转发](https://developer.android.com/develop/ui/views/layout/webapps/access-local-server)。仅在可信开发机、已授权设备上操作。测试结束执行 `adb reverse --remove tcp:8789` 并关闭不再需要的调试授权。

```sh
adb reverse tcp:8789 tcp:8789
node apps/mobile-peer/server.ts --secure --memory --host 127.0.0.1 --port 8789
```

**仅用非敏感测试资料。** 所有配对设备都能接收这一临时库里的全部记录，授权有效至电脑服务退出或满七天。应用没有系统级远程擦除。笔记留在应用 WebView 的本地存储中，不提供独立的笔记数据库加密或云端备份。清除应用数据或卸载前自行保留重要内容。

## 边界与实现

- [Tauri 2 宿主](../apps/mobile/src-tauri/src/android.rs) 嵌入随包发布的界面。只注册配对、同步、撤销和本机清除的命令，不提供任意 URL 请求、文件或 Shell 工具。浏览器版本和 APK 的存储互相独立。
- [Android 插件](../apps/mobile/src-tauri/android/PeerPlugin.kt) 在独立串行线程处理网络。手机用 [Android Keystore](https://developer.android.com/privacy-and-security/keystore) 生成 AES-GCM 密钥，封存地址、证书指纹、授权类型和访问令牌。传给网页的随机句柄只在本机有效。撤销成功或服务端明确告知授权失效后清理凭据。离线和证书校验失败时保留原配对，避免暂时故障造成数据丢失。
- [传输](../apps/mobile/src-tauri/android/PeerTls.kt) 仅允许 HTTPS、指定私有 IPv4 地址和固定 API 路径，不走代理、不跟随重定向。每次连接核对带外传递的证书指纹、IP、证书有效期与自签名，保留系统 HTTPS 主机名检查。不会安装全局 CA。当前没有公网自动穿透、通知唤醒或后台自动上传。
- 参见 [Tauri 移动插件指南](https://v2.tauri.app/develop/plugins/develop-mobile/)、[签名指南](https://v2.tauri.app/distribute/sign/android/) 和 [16 KiB 内存页适配](https://developer.android.com/guide/practices/page-sizes)。

## Windows 构建

使用 PowerShell 7。安装 JDK、Android SDK platform 36、build-tools 36.0.0 和 NDK。指定 `JAVA_HOME`、`ANDROID_HOME` 和 `NDK_HOME`。实测 Oracle JDK 24、NDK r27d、Rust 1.96、仓库已有的 Tauri CLI 2.13.1。首次安装编译目标和 JS 构建工具需联网。

```powershell
rustup target add aarch64-linux-android x86_64-linux-android
npm ci --prefix scripts/desktop --ignore-scripts --no-audit --no-fund
pnpm --filter @savalet/mobile build:android
pwsh -File scripts/android/companion.ps1
```

[构建脚本](../scripts/android/package.ps1) 将 Android Studio 工程生成在被忽略的 `apps/mobile/src-tauri/gen/android` 中。修改 Kotlin 时编辑 `apps/mobile/src-tauri/android` 下的源文件，下一次运行会覆盖生成工程中的对应文件。Gradle 缓存及 Rust 输出位于 `artifacts/build/android`。构建后核对签名、原生 ABI、ZIP 与 ELF 段对齐，再复制至 `release/`。

首次运行创建独立测试签名，保存在 `artifacts/build/android/signing`。密码由当前 Windows 用户的 DPAPI 保护。清理构建缓存时保留该目录，否则无法覆盖安装。若签名文件缺失但 `release/` 已有移动安装包，脚本会停止并要求恢复原签名。复制前还会逐一核对现有移动 APK 的签名证书。不要共享整个构建目录，不要上传密钥或密码。该密钥仅用于内部测试分发。

## 验收要点

使用隔离 Android 测试设备，禁止使用已有私人手机或长期库来自动化验收。每次分别确认首次安装、覆盖安装、错误指纹、正确配对、重启后接收、选择上传、只读授权、手机撤销和电脑撤销。测试时不要记录邀请内容。检查系统导航按钮和输入法是否遮挡确认区。保留机型、系统版本、网络方式、耗时和错误提示，不公开设备编号或笔记内容。

### 2026-12-30 实测

Windows 11、Android 16 AOSP 模拟器（API 36、x86_64、720 × 1520、WebView 133、4 KiB 内存页）。用 ADB 反向转发连接本机真实 HTTPS 服务，全程使用内存库和合成笔记。

- 首次安装后修正了品牌图标缺失、系统导航遮挡底部选项以及英文单数文案。覆盖安装保留本机手写内容。
- 追加权限轮次中，故意更换一位证书指纹后请求被拒绝。使用正确邀请，电脑确认后接收 1 条。强制结束应用，重开后再接收 1 条，选中手机手写记录上传，电脑端列出 3 条。电脑撤销后再次同步，手机清除 2 条下载副本，保留手写记录。
- 补上 Android 16 KiB ELF 段对齐及校验后再次覆盖安装，验证只读配对、强制重启、接收 2 条和上传按钮不可用。手机主动撤销后电脑设备列表为空。
- 最终版在模拟器复验错误指纹拦截、正确配对和接收。中断端口转发后发送笔记，界面提示结果待确认。恢复连接并重启应用，接收检查后重发成功。电脑列出 2 条，手机主动清理本机配对后仅保留 1 条手写记录。另用浏览器模拟原生桥密钥库不可用及回执丢失，验证保留副本、显示恢复方法与主动清理。不包含实机密钥损坏测试。
- 测试签名 V2/V3 及 APK 内 ARM64、x86_64 两种架构的 ZIP 与 ELF 对齐检查通过。没有在 ARM64 硬件、16 KiB 页设备、真实 Wi-Fi 或蜂窝网络运行。未测不同厂商的省电策略、系统键盘和后台网络切换。
