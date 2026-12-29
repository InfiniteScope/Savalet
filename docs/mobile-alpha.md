# Savalet 移动端 Alpha

同一个仓库，独立的 [手机界面](../apps/mobile/public/) 和 [电脑配对服务](../apps/mobile-peer/)。这版用可添加到主屏幕的 Web 应用验证手机操作，桌面安装包和常驻服务保持原状。**只放合成笔记**。电脑端使用独立测试库，手机没有原知识库、画像、工具、终端或任意文件访问入口。

## 在电脑上试用

在仓库根目录用 Node 24 运行，手机界面无额外安装或编译步骤。

```sh
pnpm mobile:alpha
```

1. 保持控制台打开。在同一台电脑的浏览器打开 [本机预览](http://127.0.0.1:8789/)，等右上角出现“可离线使用”。关掉网络后可重开该地址。
2. 点“记一条”，输入两行测试文字并保存。点击标题阅读，点书签收藏。搜索框只查此浏览器已有的笔记，可用空格分隔关键词。
3. 回控制台输入 `add 电脑测试记录`。在“同步 → 配对电脑”填写设备名称、控制台显示的配对码。码只能用一次，5 分钟内有效。过期后输入 `code` 换码，`cancel` 废止当前码。
4. 点“接收新资料”读到电脑笔记。再点“选择要发送的笔记”，逐条勾选，核对目标后发送。电脑控制台用 `list` 查记录，`devices` 查设备。开第二个浏览器配置文件并签发新码，可模拟第二台设备。
5. 点“撤销配对”，或从电脑输入 `revoke <设备编号>`。输入 `quit` 关闭服务。使用 `--memory` 时，电脑测试库随进程退出丢弃。手机端数据仍在该浏览器内。

**连接真机**时，手机上的 `127.0.0.1` 指向手机自身。请先按[连接方式和实测](mobile-transport.md)建立可信连接，使用固定的独立来源。离线启动依赖[安全上下文中的 Service Worker](https://developer.mozilla.org/en-US/docs/Web/API/Service_Worker_API/Using_Service_Workers)，勿直接暴露明文局域网端口。可按 [iPhone Safari 指南](https://support.apple.com/guide/iphone/bookmark-a-website-iph42ab2f3a7/ios)添加到主屏幕，或按 [Android Chrome 指南](https://support.google.com/chrome/answer/9658361?co=GENIE.Platform%3DAndroid&hl=zh-Hans)安装 Web 应用。先从计划使用的入口打开，再配对。更换协议、域名、端口或浏览器配置后，本机存储可能隔离。

## 操作边界

| 入口 | 生效范围与时间 | 失败与恢复 |
|---|---|---|
| 资料 → 记一条 | 仅在“存到本机”后写入。首行为标题，正文与链接按纯文本展示。最多 8192 个 UTF-16 代码单元 | 取消和 Esc 保护未提交内容。写失败仍可继续编辑。系统强制关闭页面时草稿可能丢失 |
| 资料、收藏 | 收藏立即写回本机。搜索临时生效。语言和明暗主题跟随系统 | 写失败保持上次状态，点书签重试。空库、无收藏和无匹配分别提示 |
| 同步 → 配对电脑 | 设备凭据有效期 7 天，可读整个测试库并追加内容。配对本身不传笔记 | 网络故障后检查电脑设备清单，撤销未完成配对后重试。配对码不要截图或分享 |
| 接收新资料 | 手动下载新增全文，每页 20 条，每次最多 200 条，留在此设备供离线阅读 | 每页与游标一起提交。断网后点接收继续。内容冲突则停止，不覆盖原文 |
| 选择要发送的笔记 | 每次最多 20 条。仅限在本机创建、尚未上传且未绑定其他库的笔记。发送同时接收增量 | 确认后即绑定目标库。未收到回执时，先接收核对，再向原库重试。相同编号和内容可安全重发 |
| 撤销配对 | 取消该设备在电脑上的权限，清除本机凭据和下载副本，保留本机手写笔记。既有上传仍可被其他已配对设备读取 | 电脑端撤销后，手机下一次请求收到 401 时才清理副本。离线时可选“仅清除此设备的配对”，之后需在电脑另行撤销 |

[IndexedDB](https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API) 保存笔记、收藏、配对凭据与增量位置，浏览器清理站点数据会丢失这些内容。服务工作线程仅缓存白名单中的界面文件。此版没有系统密钥库保护、应用层端到端加密、后台同步、远程擦除或自动备份。设备和浏览器环境应自行信任。尚未支持原库读取、编辑、删除、附件、系统分享面板和远程问答。

## 为什么先独立目录

同仓便于同一项改动一起验证协议、权限、界面和回归测试。手机界面只依赖浏览器标准接口，不导入桌面控制台或桌面 Tauri 权限。界面使用三个带文字标签的固定入口，采集操作独立于导航，参考 [Apple 标签栏](https://developer.apple.com/design/human-interface-guidelines/tab-bars/) 和 [Android 紧凑导航](https://developer.android.com/develop/ui/compose/components/navigation-bar)。本机先保存、后同步的流程参考开源笔记应用 [Joplin 的同步设计](https://joplinapp.org/help/dev/spec/sync/)，这里的上传均由用户显式发起。

暂不同时维护 SwiftUI 和 Compose 两套界面。下一步可在 `apps/mobile` 内独立创建 Tauri 2 宿主，将静态界面随包发布。把当前同源请求、存储和授权迁到受限的 Rust 接口，凭据留在宿主侧。系统分享、文件选择和安全存储用 [Tauri 的 Swift 与 Kotlin 插件](https://v2.tauri.app/develop/plugins/develop-mobile/)，参考 [Apple Keychain](https://developer.apple.com/documentation/security/keychain-services) 和 [Android Keystore](https://developer.android.com/privacy-and-security/keystore)。不加载带有原生调用权限的远程页面。接入真实资料前需单独完成主机确认、范围授权、密钥保护、加密通道及可选离线副本。

在目标手机上比较冷启动、搜索响应、长列表滚动、输入法遮挡、后台续传、内存与电量。若主要瓶颈在检索，优先把本机扫描换成有索引的查询。若经调优后问题仍集中在 WebView 的输入、无障碍或滚动，再用同一批资料和操作对照原生界面。当前没有真机性能证据支持双端重写。

## 可重复验证

```sh
node scripts/run-check.mjs node --test apps/mobile/tests/library.test.mjs
python -B apps/mobile/tests/interaction.py --channel msedge
```

浏览器验证需 Python Playwright 和已安装的 Edge，也可使用 `--channel chrome`。脚本启动独立端口和内存库，使用合成资料。可加 `--screenshots` 在 `artifacts/tests/` 留下截图。改动静态资源时同步更新 [sw.js](../apps/mobile/public/sw.js) 的缓存版本和[服务端白名单](../apps/mobile-peer/http.ts)，关闭旧标签页后重开。图标由仓库的 [SVG 母版](../assets/brand/savalet-icon-light.svg) 用桌面工程已有的 Tauri CLI 输出 192 和 512 像素规格。

Windows 上 5 项逻辑测试及 Edge、Chrome 两轮浏览器交互均通过。每轮用两个独立浏览器环境连接真实回环 HTTP 服务和内存数据库，覆盖中英文、明暗主题、320 至 1152 像素视口、点击与键盘、离线刷新、取消与重试、单次码、选择上传、跨页撤销、服务重启换库及 201 条分批接收。断网、触摸与一次存储写失败由测试框架模拟。

每轮另用三个独立环境，分别模拟浏览器不支持跨页通知、禁止创建通知通道和通知发送失败。三种情况下本机保存、收藏、配对、接收与撤销均正常。通知不可用时，切回页面会重新读取本机记录。尚未验证 iOS Safari、Android 实机安装、系统输入法、低电量和后台行为。
