# Android 测试版

这是 Savalet Mobile 0.1.0-alpha.4。应用标识为 `site.infinitescope.savalet.alpha`，与桌面版本各自编号。支持 Android 8.0+ 的 ARM64 与 x86_64，建议先更新系统 WebView。Android 8.0 为安装下限，当前版本在 Android 16 模拟器上验收。

## 扫码或粘贴密钥

安装 `Savalet-Mobile-0.1.0-alpha.4.apk` 前核对发件人和 SHA-256。同签名可覆盖安装，保留手写笔记。知识库与流式对话需要同步更新电脑端。开发者在仓库根目录安装依赖后可运行 `pnpm --filter @savalet/app-desktop dev`。旧电脑端仍可用原来的笔记或普通对话。重启电脑端会结束旧授权，先保留需要的临时笔记、对话和副本，再重新配对。

1. 电脑打开「设置 → 跨端接入 → 手机配对」。两台设备在同一网络时点「开启共享」，默认自动选择网络。手机使用 5G 等不同网络时，请先[配置中继](mobile-relay.md)，勾选「本次共享允许公网中继」再开启，等待电脑连上中继。不要设置公网端口映射。
2. 手机点「同步 → 配对电脑 → 扫描配对码」，对准电脑。也可以在电脑点「复制密钥」，通过可信渠道传给自己的手机并粘贴完整邀请。无需手输 IP、端口和证书。在手机核对地址和指纹片段，点「配对电脑」。邀请五分钟内有效，只能成功使用一次。不要把邀请、截图或二维码发到群聊或问题报告。
3. 保持电脑面板打开，在 45 秒内核对刚刚发起的请求。设备名由手机填写。遇到意外请求请拒绝并换新邀请。默认只读，可单独勾选「允许新增笔记」和「允许使用电脑上的模型对话」，最后点「批准配对」。可刷新邀请配对另一台手机。
4. 手机保存凭据后自动回传确认。电脑显示手机已确认后即可使用。若手机提示确认中断，点重试即可。5 分钟内未确认的临时授权会自动撤销。需要重扫时先刷新邀请。
5. 电脑点「停止共享」会清空临时区并使所有配对失效。关闭设置不影响连接，退出桌面服务或共享满七天会停止。电脑可随时撤销单台设备。原有安装版没有「手机配对」时，请更新桌面程序或使用上述开发版。

## 读电脑上的资料

1. 在电脑批准配对时展开「只读知识库」，勾选要分享的目录。也可以等手机确认后，找到对应设备，选择目录并点「保存授权」。每台设备分别设置。默认不开放目录，勾选对话也不会自动开放目录。
2. 打开手机「知识库」，点刷新，选目录翻页或搜索已授权资料。点文件看正文。只有目录记录、尚未成功索引的文件无法预览。冻结的目录不可读。这里只读已索引文本，暂不传原始 PDF、图片、附件或整盘文件。
3. 在阅读页按需保存离线副本。单篇上限 1 MiB，总计 12 MiB，保存在应用内。更新时先检查版本，内容相同不重复传正文。更新中断或文档变更时不会用半篇覆盖旧稿。目录与正文在线取用，不做全库后台镜像或双向写回。
4. 需要问资料时点「问这篇」「问这个目录」或「问全部目录」。核对接收方后再发送。仅本轮按选择重新读取资料。长文可能只取开头及相关节选，引用可回到资料。没有匹配时请改用更具体的关键词或直接选文档。

电脑撤销目录后立即拒绝新的对应读取。离线设备需要下次联网核对授权后才会清理失效副本。已生成的答复可能含原文，撤销目录不会擦除聊天记录或已复制的文字。仅授权适合保存在该手机、适合发送给所选模型的资料。

## 对话和笔记

- 在手机打开「对话」，确认输入框上方的模型和主机后发送。电脑需保持运行。消息经电脑转交给桌面选定的模型，可能产生模型费用。模型凭据保留在电脑。更换接收方需要重新配对。未配置模型不影响配对和笔记。
- 回答按流显示，支持标题、引用、嵌套列表、表格与代码复制。只在模型接口实际提供思考片段时显示思考过程，不写入历史。可以停止生成。中断后不会自动重发，服务商可能已计费。
- 对话历史保存在手机，可新建、切换和删除。每轮发送当前消息、该线程最近 8 条消息（每条最多 4,000 个 UTF-16 代码单元）和本轮明确选择的资料节选。普通对话不自动检索，不附加桌面历史、手写笔记或画像。历史回复中已有的引用文字可能再次发送。手机端无法运行桌面工具。已收到回复但本机写入失败时，重存不会重新请求模型。
- 手机点「接收新资料」同步本次共享区。允许追加时选择要发送的手写记录，电脑可查看和复制最新 20 条。所有已授权设备共享该区。发送中断后先接收并核对回执，避免重复上传。
- 手机撤销或仅清除本机配对时，会删除下载副本和本机对话，保留手写笔记。电脑撤销后，手机下一次收到凭据失效响应时才清理。仅清除本机配对时，请另在电脑撤销设备。清除前请保留需要的内容。

## 常见问题

- 相机不可用或未授权时，改用复制密钥。直连失败时检查电脑防火墙、无线网络的设备隔离或在「高级选项」刷新地址。只允许可信私网访问该端口。旧版的单地址邀请在不同网络之间可能无法使用，升级两端并扫描新邀请。
- 证书不匹配时停止连接，核实电脑地址。若服务已重启，请清除旧配对，再扫描新邀请。Android 暂时无法读取密钥时，先解锁手机重试。只有确认密钥丢失后才需清理原配对。
- 测试版仅用非敏感资料。手写笔记和聊天记录存放在本机应用内，不具备独立数据库加密、远程抹除或云端备份。清除应用数据或卸载前自行保留重要内容。

## 兼容旧的命令行配对工具

旧的 `Savalet-Mobile-Peer-alpha.zip` 和以下独立进程仅支持笔记，不提供桌面对话。需 Node 24 和 OpenSSL。解压后运行 `node scripts/pair-mobile.mjs`，或在仓库根目录运行下列命令，把地址换成电脑的私有 IPv4。手机粘贴完整邀请后，在终端输入 `allow 六位编号` 只读，或 `allow 六位编号 append` 允许追加。终端可用 `add hello`、`list`、`devices`、`revoke 设备编号` 和 `quit`。需要分享特定材料时见[电脑摘录预览](mobile-transport.md)。

```sh
node apps/mobile-peer/server.ts --secure --memory --host 192.168.1.20 --port 8789
```

使用回环地址可配合开发机上的 [ADB 反向端口转发](https://developer.android.com/develop/ui/views/layout/webapps/access-local-server)。仅在可信开发机、已授权设备上操作。测试结束执行 `adb reverse --remove tcp:8789` 并关闭不再需要的调试授权。

```sh
adb reverse tcp:8789 tcp:8789
node apps/mobile-peer/server.ts --secure --memory --host 127.0.0.1 --port 8789
```

## 边界与实现

- [Tauri 2 宿主](../apps/mobile/src-tauri/src/android.rs) 嵌入随包发布的界面。只注册扫码、配对、同步、只读资料、对话、停止生成、撤销和本机清除的命令，不提供任意 URL 请求、文件或 Shell 工具。浏览器版本和 APK 的存储互相独立。
- [Android 插件](../apps/mobile/src-tauri/android/PeerPlugin.kt) 将资料读取、流式回答和配对或笔记操作分开调度，最多同时两次读取、一次回答和一次状态写入。手机用 [Android Keystore](https://developer.android.com/privacy-and-security/keystore) 生成 AES-GCM 密钥，封存地址、证书指纹、授权类型和访问令牌。传给网页的随机句柄只在本机有效。撤销成功或服务端明确告知授权失效后清理凭据。离线和证书校验失败时保留原配对，避免暂时故障造成数据丢失。
- [传输](../apps/mobile/src-tauri/android/PeerTransport.kt) 仅向邀请中的专用 HTTPS 地址和固定 API 路径发请求，不走代理、不跟随重定向。每次连接核对带外传递的证书指纹、IP、证书有效期与自签名，保留系统 HTTPS 主机名检查。可选的 [WSS 中继](../apps/mobile/src-tauri/android/PeerRelay.kt) 仅接受公开地址和有效公网证书，内层连接使用同样的指纹校验。不会安装全局 CA。当前没有通知唤醒或后台自动上传。
- 参见 [Tauri 移动插件指南](https://v2.tauri.app/develop/plugins/develop-mobile/)、[签名指南](https://v2.tauri.app/distribute/sign/android/) 和 [16 KiB 内存页适配](https://developer.android.com/guide/practices/page-sizes)。

## 方案和依赖

参考 [Syncthing 设备 ID 二维码](https://github.com/syncthing/syncthing/issues/9055) 和 [LocalSend 协议的设备指纹](https://github.com/localsend/protocol)。Savalet 沿用自己的配对协议，暂不兼容这两个协议。邀请内包含地址、一次性码与完整证书指纹，不需要公网中转、广播发现或在线二维码服务。桌面按需加载 [uqr](https://github.com/unjs/uqr) 和 [selfsigned](https://github.com/jfromaniello/selfsigned)。手机点扫码时才申请相机权限，用 [ZXing Android Embedded](https://github.com/journeyapps/zxing-android-embedded) 在本机识别，不依赖 Google Play 服务。普通网址不会被打开。

## Windows 构建

使用 PowerShell 7。安装 JDK、Android SDK platform 36、build-tools 36.0.0 和 NDK。指定 `JAVA_HOME`、`ANDROID_HOME` 和 `NDK_HOME`。实测 Oracle JDK 24、NDK r27d、Rust 1.96、仓库已有的 Tauri CLI 2.13.1。首次安装编译目标和 JS 构建工具需联网。

```powershell
rustup target add aarch64-linux-android x86_64-linux-android
npm ci --prefix scripts/desktop --ignore-scripts --no-audit --no-fund
pnpm --filter @savalet/mobile build:android
pwsh -File scripts/android/companion.ps1
pwsh -File scripts/android/companion.ps1 -WithApk
```

[构建脚本](../scripts/android/package.ps1) 将 Android Studio 工程生成在被忽略的 `apps/mobile/src-tauri/gen/android` 中。修改 Kotlin 时编辑 `apps/mobile/src-tauri/android` 下的源文件，下一次运行会覆盖生成工程中的对应文件。Gradle 缓存及 Rust 输出位于 `artifacts/build/android`。构建后核对签名、原生 ABI、ZIP 与 ELF 段对齐，再复制至 `release/`。

首次运行创建独立测试签名，保存在 `artifacts/build/android/signing`。密码由当前 Windows 用户的 DPAPI 保护。清理构建缓存时保留该目录，否则无法覆盖安装。若签名文件缺失但 `release/` 已有移动安装包，脚本会停止并要求恢复原签名。复制前还会逐一核对现有移动 APK 的签名证书。不要共享整个构建目录，不要上传密钥或密码。该密钥仅用于内部测试分发。

## 在电脑上预览和操作 Android

Windows 上使用 PowerShell 7.4 或更高版本、支持硬件加速的 [Android Emulator](https://developer.android.com/studio/run/emulator)、platform-tools 和 `system-images;android-36;default;x86_64`。SDK 放在 `artifacts/build/android/sdk`，也可以通过 `-SdkRoot` 指定。构建或放入与应用版本一致的 APK 后执行以下命令。

```powershell
pwsh -File scripts/android/emulator.ps1 start -Visible
pwsh -File scripts/android/emulator.ps1 install
pwsh -File scripts/android/emulator.ps1 launch
pwsh -File scripts/android/emulator.ps1 screenshot
pwsh -File scripts/android/emulator.ps1 stop
```

[专用脚本](../scripts/android/emulator.ps1) 只操作项目模拟器。省略 `-Visible` 时可无窗口运行。可用 `status` 查版本、`tap -X 100 -Y 200` 点击、`key -Key BACK` 返回。启动前用 `-CameraImage` 指定项目测试目录内的合成二维码 PNG。用 `reverse -TunnelPort 8789` 转发隔离测试服务，结束用 `unreverse -TunnelPort 8789`。设备、截图和日志分别在 `artifacts/build/android/lab`、`artifacts/tests/android` 和 `artifacts/logs/android` 下。截图可能含配对码，禁止公开。停止模拟器保留测试数据。

排查真机特有问题时，可在自己的可信电脑上用 [Android 调试桥](https://developer.android.com/tools/adb)。连接数据线，在手机开发者选项启用 USB 调试，解锁并核对电脑的授权提示。用 `adb devices -l` 确认设备后，明确指定测试机，按需查看当前屏幕或应用日志。此授权影响整台设备，先关闭敏感内容，测试后断开并撤销 USB 调试授权。Savalet 配对本身不会让电脑看到手机屏幕。

桌面 Markdown 解析器改动后执行 `pnpm --filter @savalet/mobile parser`，再运行 `pnpm --filter @savalet/mobile test`，核对桌面与手机的流式输入解析结果。

## 验收要点

使用隔离 Android 测试设备，禁止使用已有私人手机或长期库来自动化验收。每次分别确认首次安装、覆盖安装、错误指纹、正确配对、重启后接收、选择上传、只读授权、手机撤销和电脑撤销。测试时不要记录邀请内容。检查系统导航按钮和输入法是否遮挡确认区。保留机型、系统版本、网络方式、耗时和错误提示，不公开设备编号或笔记内容。

使用 `-WithApk` 生成含当前 APK、说明和独立配对工具的测试 ZIP。该包不含桌面安装程序，已发布的 0.3.0 Beta 没有手机配对面板。

### Alpha 4 实测

Android 16 x86_64 项目模拟器覆盖安装 Alpha 3，保留手写笔记。虚拟摄像头扫码，经测试公网中继连接独立桌面配对服务。使用真实 Rust 索引、合成图书馆资料和模拟模型，检查按目录浏览、Markdown 阅读、附文档提问、思考片段与正文分流、来源、表格、代码块、保存离线及断网重启。Edge 补测不同语言、窄屏、深浅主题、旧版兼容、撤权与失败恢复。另用模拟的模型服务检查实际网关的流式协议。未使用个人资料、真实付费模型、ARM64 实机或运营商蜂窝网络。

独立性能抽测使用同一台电脑上的协议客户端和桌面服务，通过真实公网中继访问 26 份合成文档。读取一篇 1,601 行、78,418 字节的正文，按阅读页逐个请求为 14 次、7.492 秒，批量下载为 3 次、1.873 秒。拼接后与原文比较时忽略末尾空白。重新核对未变版本用 1 次请求，响应 JSON 274 字节、0.438 秒。该大小不含 HTTP、TLS 和中继开销。单次样本用于检查往返次数，不代表不同网络的平均速度。另用独立索引验证超出前四页的附录内容可通过文档内检索取回。

### Alpha 3 实测

Windows 11 配合 Android 16 x86_64 模拟器。覆盖安装后保留 Alpha 2 配对，续聊时模拟模型收到前一轮的两条消息。虚拟相机扫码验证第一地址不可达时可切换到第二地址。关闭所有 ADB 反向转发，通过实际公网中继配对、发送合成笔记、强制退出后继续第二轮对话、撤销。另用模拟器自身无监听端口复验直连失败后自动转中继。故意在收到上传后断线，第二个端点没有收到重复请求。桌面经过中英文、明暗主题、窄屏、长码识别及真实回环授权测试。

未使用真实个人资料和付费模型。仍需在 ARM64 真机、运营商蜂窝网络和真实 Wi-Fi 之间验证切换、相机对焦与系统省电策略。自建中继使用本机模拟公网证书环境验证。

### Alpha 2 实测

Android 16 模拟器使用虚拟摄像头和 ADB 反向转发。验证扫码、粘贴邀请、HTTPS 配对、两轮对话和进程重启。覆盖安装保留 Alpha 1 手写笔记。拒绝相机权限、扫码取消和普通网址均可回到配对表单。电脑测试用隔离的临时库和模拟模型，另用本机兼容接口校验实际消息与权限。Edge 回环测试覆盖授权、临时笔记、撤销和停止。尚未覆盖真机镜头、ARM64 系统和真实路由器。

### Alpha 1 实测

Windows 11、Android 16 AOSP 模拟器（API 36、x86_64、720 × 1520、WebView 133、4 KiB 内存页）。用 ADB 反向转发连接本机真实 HTTPS 服务，全程使用内存库和合成笔记。

- 首次安装后修正了品牌图标缺失、系统导航遮挡底部选项以及英文单数文案。覆盖安装保留本机手写内容。
- 追加权限轮次中，故意更换一位证书指纹后请求被拒绝。使用正确邀请，电脑确认后接收 1 条。强制结束应用，重开后再接收 1 条，选中手机手写记录上传，电脑端列出 3 条。电脑撤销后再次同步，手机清除 2 条下载副本，保留手写记录。
- 补上 Android 16 KiB ELF 段对齐及校验后再次覆盖安装，验证只读配对、强制重启、接收 2 条和上传按钮不可用。手机主动撤销后电脑设备列表为空。
- 最终版在模拟器复验错误指纹拦截、正确配对和接收。中断端口转发后发送笔记，界面提示结果待确认。恢复连接并重启应用，接收检查后重发成功。电脑列出 2 条，手机主动清理本机配对后仅保留 1 条手写记录。另用浏览器模拟原生桥密钥库不可用及回执丢失，验证保留副本、显示恢复方法与主动清理。不包含实机密钥损坏测试。
- 测试签名 V2/V3 及 APK 内 ARM64、x86_64 两种架构的 ZIP 与 ELF 对齐检查通过。没有在 ARM64 硬件、16 KiB 页设备、真实 Wi-Fi 或蜂窝网络运行。未测不同厂商的省电策略、系统键盘和后台网络切换。
