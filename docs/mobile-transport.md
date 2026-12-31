# 手机与电脑的连接试验

## 桌面内置配对

日常使用按[手机配对指南](mobile-android.md)操作。电脑主人管理邀请和权限。二维码与复制密钥使用同一份一次性邀请。手机只连接专用 HTTPS 端口，无法调用管理端口。

临时模式的证书与授权随服务停止而失效。选择记住设备后，电脑在应用数据目录的 `.mobile/paired.sqlite` 保存服务身份、授权和笔记，身份最长有效 90 天。这个文件含私钥，请勿加入知识库或对外分享。暂停服务保留配对，关闭自动启动。允许自动启动时，重启 Savalet 可恢复服务。忘记全部配对会清除该服务身份、授权与共享笔记。

手机可以离线解除本机配对。支持此能力的电脑在配对时另发 `revokeToken`，只允许向 `/api/mobile/revoke` 提交空对象以撤销该设备。手机删除访问凭据，在本机加密队列里保留撤销凭据和连接信息，等再次能连接电脑时投递。电脑收到前授权仍在，丢失手机时请直接在电脑端撤销。旧服务未签发撤销凭据时，离线忘记仅在本机生效。已下载的副本无法远程擦除。

### 直连、换网与中继

自动模式过滤常见虚拟网卡，优先选择物理网卡，最多监听 4 个本机私网 IPv4。手动模式可指定一个地址。Android 优先用最近成功的路径，提示在内存中保留 30 秒，到期后重新优先尝试直连。连接被拒绝时立即尝试下一条路径，迟迟没有响应时错开并行尝试其他地址与已授权的[加密中继](mobile-relay.md)。中继可能在直连尝试期间收到连接请求，能看到连接时间与流量大小。中继转来的内层 TLS 只进入独立配对处理器，不支持任意地址转发。

只有第一条通过认证的连接可以发送 HTTP 请求。其余候选同时取消，已发送的请求或服务端返回的错误不会切换路径重试。每条连接都核验完整 SHA-256 证书指纹、自签名、有效期和证书名称。旧证书必须匹配原 IP。新持久化证书含固定的 DNS 名称 `peer.savalet.invalid`，允许同一身份更换私网 IP。该名称只用作证书标记，无需解析到公网。

记住设备并使用自动选址后，电脑可在同网段回应 `_savalet._tcp.` 服务查询。Android 在已知路径迟缓或失败时，通过[系统网络服务发现](https://developer.android.com/develop/connectivity/wifi/use-nsd)短暂查找电脑，单次最多等待 1.2 秒。实例名 `sv-<指纹前 16 位>` 能被同网段设备看到，可用于辨认同一服务，不包含设备名或凭据。发现结果只提供一个待验证的私网 IPv4 与端口。认证后手机可通过 `confirm` 更新私网地址列表，保留原指纹和中继授权。路由器隔离客户端、拦截组播或[系统限制局域网访问](https://developer.android.com/privacy-and-security/local-network-permission)时可能找不到电脑，仍可尝试已知地址或此前授权的中继。

### 手机端资料与回答

桌面内置配对与确认可返回 `capabilities:{stream,knowledge,profile?,upload?,agent?,digest?,autoKnowledge?,remembered?,origins?}`。其中 `origins` 为自动模式下的地址列表。实际授权每次在服务端判定。下列接口均需本次设备的 Bearer 凭据，仅接受 POST。独立命令行工具与浏览器演示不开放这些接口。

| 接口 | 请求 | 返回 |
| --- | --- | --- |
| `/api/mobile/knowledge` | `{op:"list"}` | 获准且当前可用的目录名称和标识 |
| 同上 | `{op:"files",workspaceId,cursor?}` | 目录内每批最多 20 个安全条目，可能只有目录记录 |
| 同上 | `{op:"search",q,workspaceId?,cursor?}` | 在所选或全部获准目录内进行词法检索，逐条复核，最多 10 条。指定目录时可同时传 `docId,version`，只取该版文档内最多 3 段 |
| 同上 | `{op:"read",workspaceId,docId,version?,cursor?,download?,ifVersion?}` | `{item,text,next?,unchanged?}`。首批可用 `ifVersion` 检查离线副本，此时不能同时传版本或游标。后续按原版本和服务器返回的游标继续，版本变化返回 409 |
| 同上 | `{op:"pdf",workspaceId,docId,version,page}` 或用 `figure` 代替 `page` | 受版本和目录授权约束的单页原图、定位与图文线索，重查原件后才返回 |
| `/api/mobile/transfer` | `{op:"submit",workspaceId,nonce,text,docId?,version?}` 或 `{op:"status"}` | 本机待审稿及按设备隔离的回执。电脑端经主人接口 `resolve_upload` 逐条确认。修订必须命中该设备在当前授权内获批的新建文件记录 |
| `/api/mobile/profile` | `list`、`propose`、`withdraw` | 全局偏好与当前手机的待审建议，编辑需提供版本。撤权后再次检查读写权限 |
| 同上 | `{op:"topics"}` | 需画像授权。仅返回 `{topics}`，最多 24 个已确认的全局兴趣词，供手机本次匹配 |
| `/api/mobile/digest` | `{}` | 需单独授权「发现内容」。返回 `{enabled,items}`，最多 64 条已缓存的公开文章，只含标题、摘录、日期和 HTTPS 链接。手机不发送匹配词，不触发电脑抓取。详见[接口约定](init/interface-contracts.md#手机临时配对) |
| `/api/mobile/chat-stream` | `{message,history,knowledge?,agent?,autoKnowledge?}` | NDJSON，阶段 `status`、可选的 `thinking` 、`text` 和仅限 Agent 的 `tool`，以含完整正文及可选来源的 `done` 或 `error` 结束。无终帧视作中断 |

设备提交的路径、摘录和访问范围不作为授权。服务端复核注册、冻结状态、可见性与版本，分页游标绑定查询。普通页最多 120 行、8192 个 UTF-16 代码单元，显式下载最多合并六页。单设备资料请求上限为同时 3 次、每分钟 180 次。设备离线时不会远程擦除副本。

省略 `knowledge` 时不会开放资料工具。只有明确提供 `agent:true` 且电脑另行授权，才允许调用手机工具集，未附资料时限数字与日期计算。空对象搜索全部授权目录，`{workspaceId}` 限单目录，`{workspaceId,docId,version}` 限单篇。仅服务端重取的正文与节选进入本轮提示，资料视为不可信输入。检查授权后才调用已批准的模型。普通对话明确指定资料但没有证据时返回 `knowledge_empty`。若电脑授权自动检索，手机可同时提交 `knowledge:{}` 与 `autoKnowledge:true`，此时未命中也可请模型说明缺少依据后给出通用回答。中断不重发，已开始响应后用错误帧结束。旧客户端仍可使用 `/api/mobile/chat`。

## 独立命令行配对与电脑分享摘录

先看 [APK 安装、配对和撤销](mobile-android.md)。在仓库根目录运行以下两条命令之一。将地址换成电脑的可信私网 IPv4。默认只分享本次服务里输入或导入的样例。第二条额外允许电脑使用指定工作区的本地索引。须安装仓库依赖并使用有权限的本机配置，替换示例工作区编号。仅用适合分发的非敏感资料试验。

```sh
pnpm mobile:secure --host 192.168.1.20
pnpm mobile:secure --host 192.168.1.20 --workspace ws_example
```

1. 从电脑复制以 `https://` 开头的整段邀请，包含两处竖线。在手机粘贴并请求配对。核对请求后，在电脑输入 `allow 六位编号` 授予只读，或加上 ` append` 允许向临时库追加笔记。
2. 指定了工作区时，在电脑输入 `find 关键词` 本地预览一条摘录。手机无法发起检索。输入 `discard` 可放弃。下一次查询也会丢弃旧预览。
3. 确认可以把预览中的原文交给本次服务**所有已配对和之后配对的设备**，再在 60 秒内输入 `share 预览编号`。分享前会重新检查权限、冻结状态、证据版本和正文。内容变化或无法核对时须重新预览。已分享的副本不能远程收回。
4. 手机点「接收新资料」。手机发送的笔记只写入电脑临时库。电脑输入 `quit` 后临时库和授权失效。请提前用 `list` 和 `export 笔记编号` 留存所需测试记录。

独立原生服务不提供网页或通用 IPC。仅开放配对、同步与撤销路由。配对多一步电脑确认，授权分为只读和允许追加。证书与临时库均不跨进程保留。

## 浏览器连接试验

以下说明针对 [网页演示版](mobile-alpha.md)，使用同源网页和独立桌面进程。只用合成笔记。进程不读 Savalet 私人库、配置、画像或索引，不暴露桌面工具和 IPC。多种链路的测试程序与 APK 模拟器验收独立。尚未验收 IPA、真机跨网、后台唤醒或耗电。

## 在电脑上试用

在仓库根目录运行以下命令。实测 Node 24.15，无需额外运行时依赖。

```sh
node apps/mobile-peer/server.ts --memory
```

1. 打开终端输出的地址，默认是 `http://127.0.0.1:8789`。在终端输入 `add 一条合成笔记`。
2. 在页面的同步区输入设备名和终端显示的一次性码。配对即允许这台设备读取测试库所有现有和未来笔记、向库中追加笔记，有效七天。码限五分钟内使用一次。只将码交给预期设备。当前由电脑签发并交付配对码，尚无扫码和电脑二次批准步骤。
3. 手动接收，检查笔记。再从手机逐条选中要发送的本机笔记并确认。断网或丢失回执后，用原记录重试。发生编号冲突时保留两边原文，确认内容后可另建笔记。
4. 电脑输入 `devices` 查看设备 ID、名称和过期时间（Unix 毫秒），用 `revoke <deviceId>` 撤销指定设备。设备名由对方填写，不能用于认证。撤销立刻阻止后续同步。已下载的内容无法远程擦除，离线设备要重新联机同步或在页面主动清理配对缓存。

`code` 换码，`cancel` 取消未使用的码。两项均不影响已配对设备。`quit` 关服。`--port 0` 选择随机端口。去掉 `--memory` 时会独占并复用 `artifacts/tests/mobile-peer/alpha.sqlite`，设备授权跨重启保留。电脑测试库明文存储笔记，手机浏览器用 IndexedDB 保存笔记和设备凭据，尚未接入系统钥匙串。内存模式退出也不会清空浏览器数据。

### 手动交换 Markdown

只在 `artifacts/tests/mobile-peer/` 操作。把获准的合成摘录另存为 UTF-8 文件，例如 `sample-intro.md`。在终端输入 `import sample-intro.md`，成功后库内所有已配对设备均可接收。文件名限 `sample-` 后接 1–60 位英文字母、数字、短横线或下划线，再接 `.md`。每次导入产生一条新笔记。拒绝链接、目录和多重硬链接。

可用独立的合成工作区试一遍。先在原来的 [Savalet CLI](cli.md) 运行 `savalet brief "查询词" --workspace 示例工作区ID --no-profile --mode lexical --top-k 1 --format md`，检查标题、路径和正文，只将允许所有测试设备看到的片段手动保存。也能从 `savalet_brief` 取 `include_profile: false` 的 Markdown。请勿把命令输出直接管道传给配对控制台，控制台会把每一行当作命令。

`list` 列出最近 20 条的编号和时间。`export <noteId>` 按原文新建随机命名的 `sample-*.md`，不覆盖文件。内存模式下显式导出的文件也会保留。外来文本应先人工审阅。手机不能指定电脑路径、触发导出、写回原工作区或执行文本中的指令。

## 手机上如何接入

服务只在电脑回环地址监听。下列方案均无需另租公网主机。先用单一可信入口并保持地址稳定。浏览器把不同协议、域名或端口当作不同来源，切换后会有各自独立的本机笔记、配对状态和缓存。

| 条件 | 接入方法 | 实测边界 |
|---|---|---|
| Android 开发机已授权 USB 调试 | 在电脑上用 [ADB 反向转发](https://developer.android.com/develop/ui/views/layout/webapps/access-local-server) `adb reverse tcp:8789 tcp:8789`，手机浏览器访问 `http://127.0.0.1:8789`。结束后移除映射并关闭不再需要的调试授权 | 仅测同构 TCP 转发，没接 USB 或 Android |
| 已有受控 SSH，手机支持本地端口转发 | 核对电脑主机密钥，使用专用受限账号，将手机 `127.0.0.1:8789` 转到电脑 `127.0.0.1:8789`。见 [OpenSSH 本地转发](https://man.openbsd.org/ssh.1) 与 [PermitOpen 等限制](https://man.openbsd.org/sshd_config.5)。隧道要保持在线 | 实测隔离 SSH 服务与客户端，未启用系统 SSH，未测试手机后台保活 |
| 已有私有组网或可信局域网 HTTPS 反代 | 两端需可互达，手机信任证书，反代位于桌面本机，只允许目标设备访问。可参考 [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) 的私网 HTTPS 与访问控制。组网可能依赖第三方协调或中继 | 实测本机 HTTPS 反代和移动尺寸浏览器。未使用真实组网、DERP 或公网服务 |

例如，已有私网 HTTPS 入口时，把下面的示例域名换成实际完整地址，末尾不带斜线。

```sh
node apps/mobile-peer/server.ts --memory --origin https://desktop.example.test
```

将独立站点根路径代理到 `http://127.0.0.1:8789`，保留原始 Host、Origin 和 Authorization，禁用代理缓存和敏感请求日志。手机用该 HTTPS 地址打开。若返回 403，先检查原始域名、端口和协议是否逐项一致。`--origin` 仅配置期望来源，不创建证书、隧道、DNS 记录或外网监听。切勿转发整个工作台、公开端口或将此测试站与其他业务共用来源。

## 传输实测

Windows、Node 24.15、SQLite 3.51.3、Python 3.13.5、Paramiko 5.1.0、cryptography 49.0.0。每条路径各跑三轮，每轮新建独立落盘库，TLS 1.3 连接到同一套同步处理代码。每轮 100 批，每批 4 条、正文共 12 KiB，完整比对回读内容、编号、时间、游标及是否还有后页。批次号为 10 的倍数时，客户端在服务端已提交后只读响应前 17 字节就断开，保留旧游标，建立新 TLS 连接重发。SSH 重建转发通道，底层 SSH 会话保留。

下表为三轮各自统计量的中位数，单位毫秒。常规耗时每轮 90 次，包含网络、SQLite 提交和响应解析。配对包含建链，SSH 还包含测试密钥生成。恢复每轮 10 次，从重发开始计时，P95 按向上取整的秩计算，等于该轮最慢恢复。括号列出各轮常规 P95 的最小值和最大值。

| 本机路径 | 配对 | 常规 P50 | 常规 P95（范围） | 恢复 P95 |
|---|---:|---:|---:|---:|
| TLS 直连 | 12.53 | 3.53 | 5.84（4.67–6.83） | 27.00 |
| TCP 端口转发 | 23.05 | 3.78 | 17.59（5.49–31.51） | 41.84 |
| SSH direct-tcpip | 39.66 | 3.95 | 5.20（5.18–35.61） | 32.49 |
| 双端主动拨入，透传 TLS 字节 | 39.32 | 3.62 | 5.06（4.91–14.91） | 56.12 |
| 中继两向每个接收块各延迟 15 ms | 133.02 | 49.88 | 65.90（65.59–173.20） | 135.22 |
| 每次中断在直连和中继间切换 | 22.17 | 3.66 | 4.99（4.97–12.37） | 52.40 |

1,800 批共 7,200 条笔记逐条一致，180 次重发均未重复写入，含 30 次同源切换。18 轮撤销后旧凭据均返回 401。另用 Edge 159.0、390 × 844 触摸模拟和一次性测试证书实测 HTTPS 反向代理，页面能配对、接收、断网刷新并读回笔记。

首轮开发基线采用 SQLite 回滚日志，直连常规 P50 为 10.44 ms。改用 [WAL](https://www.sqlite.org/wal.html) 及 FULL 同步后重测，保留每批提交，减少重复建日志的开销。早期 SSH 测试关闭线程偶发 EOF，已调整通道收尾顺序，表中为修复后连续三轮。机器负载和线程调度会改变尾部耗时，不能按几毫秒差距给真实网络排序。

**建议优先选择已有可信直连或专网。** 稳定连接时几种路径耗时接近，重连和额外延迟更能拉开差距。测试中的中继、故障和切换均由台架控制，应用未内置公网中继、自动选路或打洞。未测真机、NAT、运营商网络、带宽限制、随机丢包、耗电和长时间运行。

[IMC 2026 的 DCUtR 研究](https://arxiv.org/abs/2604.12484) 在 IPFS 网络中测得约 70% 的打洞阶段成功率，前提是中继预留与公网地址发现已成功。这个条件比例不能换算为手机可达率。[Tailscale 的路径选择](https://tailscale.com/docs/reference/connection-types) 和 [Syncthing 的中继设计](https://docs.syncthing.net/users/relaying.html) 均保留中继与直连两类路径。未来真机试验应分别记录首次可达率、实际走过的路径、Wi-Fi 与蜂窝切换后恢复时间、后台断连、耗电和中继流量。

## 复现与接口

从仓库根目录执行。Python 测量需要上述 Paramiko、cryptography，浏览器试验另需 Playwright 与 Edge。临时目录按仓库约定设为 `artifacts/tmp`，落盘样例位于 `artifacts/tests`。以下 PowerShell 示例结束后还原环境。

```powershell
node scripts/run-check.mjs node --test apps/mobile-peer/tests/peer.test.ts
$oldTemp, $oldTmp, $oldTmpDir = $env:TEMP, $env:TMP, $env:TMPDIR
try {
  $env:TEMP = $env:TMP = $env:TMPDIR = (New-Item -ItemType Directory -Force artifacts/tmp).FullName
  foreach ($round in 1..3) {
    python -B apps/mobile-peer/tests/transport.py
    if ($LASTEXITCODE -ne 0) { throw "Transport run $round failed" }
  }
  python -B apps/mobile-peer/tests/https_proxy.py
} finally {
  $env:TEMP, $env:TMP, $env:TMPDIR = $oldTemp, $oldTmp, $oldTmpDir
}
```

[HTTP 入口](../apps/server/src/mobile/http.ts) 的数据接口只接受 JSON POST，请求体最多 1 MiB。原生模式拒绝浏览器来源与静态资源，网页试验限同源。下列接口独立于桌面管理接口和 Savalet Rust IPC。

| 路径 | 请求 | 成功结果 |
|---|---|---|
| `/api/mobile/pair` | `{code, deviceName}` | `{deviceId, token, libraryId, scope:"mobile-demo", access, chat?, chatTarget?}` |
| `/api/mobile/sync` | Bearer 凭据，`{cursor, changes}` | 整批原子提交后返回 `{cursor, changes, hasMore}` |
| `/api/mobile/chat` | 仅桌面内置配对并单独授权，Bearer 凭据和 `{message, history}` | 仅返回 `{text}`。历史为 0–4 对用户与助手消息，不接受其他角色或工具。每台设备限单个并发、每分钟 12 次，超时 90 秒。 |
| `/api/mobile/revoke` | Bearer 凭据，`{}` | 仅撤销当前设备，返回 `{ok:true}` |

[测试库](../apps/server/src/mobile/library.ts) 只保存随机设备令牌摘要，最多 16 台有效设备、4,096 条笔记。名称限 1–64 个 UTF-16 代码单元，禁止控制符与格式控制字符。每批至多 20 条 `{id,text,createdAt}`，编号限 1–80 个英文字母、数字、短横线或下划线，正文非空且最多 8,192 个 UTF-16 代码单元，时间为 UTC 毫秒 ISO 字符串。

从游标 0 起按入库顺序每页最多返回 20 条。响应中的条目可能早于本批写入。只有收到有效完整响应，才在手机同一事务中更新回执与游标。编号和内容相同的重放不追加，编号相同但正文或时间冲突时整批回滚。错误响应为 `{error}`。400 检查格式，401 重新配对，403 核对来源，409 检查冲突或游标，413 减少单批大小，507 检查容量，503 检查服务和模型。对话的 403 表示未授权或接收方已变更，429 表示正在处理或过于频繁。对话不自动重试，已发给模型的请求可能计费。
