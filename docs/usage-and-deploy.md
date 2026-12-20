# 本机运行与部署

## 准备配置

在仓库根目录执行[本地试用命令](../README.md)。Node.js 24 可直接加载项目的 TypeScript 入口。需要桌面窗口时选用[桌面命令](../apps/desktop/README.md)，无需再开一份 `pnpm start`。

1. 需要自定义目录时，将 [savalet.example.yaml](../config/savalet.example.yaml) 复制为 `config/savalet.local.yaml`。已有本机配置请保留。只登记指定目录，区分 `blog-public` 和私人作用域。也可通过 `SAVALET_CONFIG` 指定配置路径。
2. 参照 [.env.example](../.env.example) 将所用服务的密钥放在 `.env.local`。模型和向量服务分别使用 `SAVALET_LLM_API_KEY`、`SAVALET_EMBED_API_KEY` 等变量，名称与所选配置一致。不要把密钥写进前端或提交私人配置。
3. [启动器](../scripts/start-local.mjs)读取环境和[应用配置](../apps/server/src/config.ts)。`local` 模式未配置主人令牌时会生成临时令牌。本机直连可通过 `/api/auth/local-bootstrap` 建立主人会话。转发请求不享受本机自动登录，身份和写入权限由服务端核验，见[接口 §13](init/interface-contracts.md)。

在「设置 → 模型与 RAG」选择服务商并粘贴密钥，读取目录后可按名称筛选模型。向量和重排使用各自的配置。目录按服务商声明的用途或模型名分类，找不到时可查看完整目录。自建服务可展开连接设置填写最终地址，手动刷新目录或输入模型 ID。通过连接测试后再保存。切换协议、主机或端口时，设置页会清空尚未提交的密钥。原服务保存的密钥不会转交给新地址。模型请求遇到 HTTP 重定向会停止。

在「设置 → 跨端接入」重新扫描时，Savalet 检查可执行文件和启动脚本，单独列出仅有配置的记录。未列出的 CLI 可用命令名查找。没有自动配置适配器时，复制本机 MCP 配置，按目标客户端的格式手动合并。

## 启动与排障

需要在关窗后继续向外部 Agent 提供本机资料和偏好时，见[独立核心与工作台复用](core.md)。以下为默认完整模式。

| 服务 | 默认回环地址 | 覆盖项 |
|---|---|---|
| Web 工作台与 API | `http://127.0.0.1:8787` | `SAVALET_SERVER_PORT` |
| Rust 数据面 | `http://127.0.0.1:8788/ipc/v1` | `SAVALET_IPC_ENDPOINT` |
| 按需启用的向量与解析桥 | `127.0.0.1:8789` | `SAVALET_EMBED_BRIDGE_ENDPOINT`、`SAVALET_PARSE_BRIDGE_ENDPOINT` |

- 以启动日志中的实际地址为准，工作台可通过 `GET /health` 检查。Windows 本机模式遇到默认回环端口被系统拒绝绑定时可改用系统分配的端口。端口占用、显式非默认端口及其他错误要看实际报错。
- 前端构建后重启对应服务以加载新的静态资源。Windows 下若文件被占用，先从托盘彻底退出对应的测试实例。若临时目录没有写权限，可在当前终端将 `TEMP` 和 `TMP` 临时指向 `target/` 下独立的可写目录。
- 如果提示数据服务版本过旧或无法识别 `--index-stdin`，请同步更新桌面端与数据服务。从源码运行时用 `cargo build --release -p savaletd` 重新构建，退出并重启。此参数用于在首次扫描前应用旧库的分区设置。
- 仅查询已索引内容可按[CLI 与 MCP 指南](../skills/savalet-context/SKILL.md)使用离线只读适配器。变更索引或执行路径校验需要可用的 IPC 服务。

## 新用户快速入门

执行 `pnpm --filter @savalet/app-desktop dev` 启动桌面端时，会先显示开屏窗口等待本地服务就绪，再进入主工作台。引导面向桌面启动与本地主人会话，浏览器直连 `pnpm start` 进入本地主人工作台也可按同样顺序操作。本地主人首次进入工作台时会展示教程，可按以下步骤上手。

1. 在左侧「设置 → 模型与 RAG」优先配置对话模型并测试连通后保存，向量模型为可选项，不作为阅读资料的前置条件。
2. 在右侧「知识库」点击「添加目录」或「粘贴路径」挂载本机资料目录并等待索引。
3. 在对话区提问，点击回答中的引用标记，即可在右侧「证据」核对原文与行号。
4. 在左侧「用户画像」手动补充术语和回答偏好，或在「待审建议」审核后续草稿。

已有用户或跳过引导后，随时可在「设置 → 使用帮助」中点击重看按钮重新打开教程。

## 用 Work 修改项目、核对数据和交付文件

选择一个具体工作区，开启「本地文件写入」，并只给目标目录开放写入权限。默认逐次确认。只有本机主人主动选择「自动写入」时，文件操作才可免确认。项目验证脚本始终单独确认。

- **改代码**。例如「在这个 TypeScript 项目里按 spec.md 实现暂停，直接改代码并补测试，不要改文档」。Work 会记录读过的源码和写入回执。精确修订需要唯一匹配原文，修改前保留备份。仅开启本地文件写入即可修订。
- **核对两张表**。例如「按 order_id 关联 orders.csv 和 refunds.csv，按组汇总已支付订单，扣除全部已批准退款，写入 summary.json」。把源表放在同一工作区，每张最多 512 KiB。CSV、TSV 使用 UTF-8，JSON 使用对象数组，Excel 需单张值表。公式或合并单元格需先转成普通数据。
- **生成文件**。例如「把 sales.csv 做成 sales.xlsx，保留原列，增加差额和达成率公式，底部汇总」。可新建带有限公式的 Excel、分节 Word 和逐页可编辑的 PowerPoint。已有 Office 文件不会被覆盖或追加，请指定新文件名。

### 任务中断后怎样继续

在原对话里展开输入框上方的「任务」。可以查看已读路径、修改过的文件、回读和脚本状态。文件回读只核对已写入的字节。Office 另有文件结构校验。只有在桌面端确认脚本、执行成功且没有超时后，任务才会显示「脚本通过」。

- **自动写入**下，取消、模型中断、预算用尽或写入失败未修复时，服务会尝试整组回滚。进程突然退出时，重启后在原会话选择续做或回滚。系统会核对最后一笔写入实际落盘的版本。
- **逐次确认**下，已确认的修改保留。批准后可继续下一步。脚本验证失败时先核对输出，再决定续做或回滚。重新发起任务后旧确认按钮失效。
- **断点续做**要求保持原知识库范围、严格检索设置与附件。已回滚的文件需要显式选择「自动写入」，点击「恢复并续做」才会恢复已做的部分。原附件过期时需重新上传并发起新任务。
- **回滚**恢复旧文件原始内容，新建文件改名为带 `.savalet-bak.` 的备份。发现第三方修改、工作区被替换或权限收紧时会停止。核对冲突文件，保留自己的编辑后再决定是否重试。无法撤回脚本或其他程序产生的副作用。

此功能覆盖本机主人在 Work 中通过受控文件工具完成的修改。每项任务最多记录 80 个文件，去重后的历史版本共 48 MiB。删除会话将清理对应的私有断点，工作区及目录内的备份仍保留。

## 切换版本与备份

在目标版本打开「设置 → 存储与数据」，选择迁移旧数据、创建备份或恢复备份。只读识别旧目录，确认后在下次启动时应用。原资料和索引需要单独保留，模型密钥默认不选。详见[迁移、备份与恢复](windows-release.md#迁移备份与恢复)。

## 切换向量模型与升级旧库

在「设置 → 模型与 RAG → 向量模型」选择检索方式。仅关键词使用本机全文索引，本地哈希无需下载模型。使用 Ollama 等本地服务或远程模型时先测试连接，确认实测维度后保存。显示「待重启」时，先退出并重新启动一体服务，再刷新索引状态。单独启动的数据服务使用自己的启动配置。

模型、地址或维度变化后，旧向量不会混用。升级前没有模型标记的向量也会跳过，原文与关键词检索仍可用。切回原模型可复用尚未被重建替换的匹配向量。服务端在同一个地址和名称下更换了实际模型权重时，请自行重建。

展开索引状态，点「查看分区」，检查「检索与分块设置」里的向量开关，再按需选择「全量重建索引」。增量扫描只处理有变化的文件。重建会按当前配置重新处理所选分区，使用远程解析或向量服务时可能发送正文并产生费用。查看统计和切换模型都不会自动重建。

**让某个分区只用关键词**。在「检索与分块设置」中选择「仅词法」并保存。服务确认后，这个分区不再为新资料生成向量，已有向量也不参与查询。选择「按目录」可以恢复每个目录原来的策略。停用期间新建或重建的资料可能缺少向量，重新开启后可按需重建。

此开关只控制向量检索与建库。跨分区搜索仍可能为其他分区生成查询向量，对话、重排、解析等服务由各自的设置控制。若提示同步失败，请确认本地数据服务正常并重试。

## 给其他对话准备简报

在设置中搜索「导出简报」，或打开「跨端接入 → 导出简报」。默认只分享生效的全局和场景偏好，排除工作区偏好、文件名与待审建议。需要资料背景时可选一个分区或全部可见分区。选择某个画像场景时仍保留全局偏好。要带上对应工作区的偏好，请选择「全部场景」和目标分区。

先展开正文核对，再复制或下载 Markdown。本机直连还可导出到文件夹，包含偏好和清单，选择分区时另附知识库地图与分区摘要。文件名、分区说明和摘要可能含私人信息，分享前也请检查文件清单。导出不调用模型，不会自动同步到其他设备。

```powershell
savalet export-pack --profile-only --domain writing
savalet export-pack --partition "研究笔记" --out ./notes-brief
```

省略知识范围参数时 CLI 和 API 默认包含全部可见分区。分区同名时请使用 ID。旧版本清单、手工修改的文件或移出选定范围的旧摘要可能阻止更新。可换一个空目录，原文件保留。

## OpenCode 和 DSH 按任务读取偏好

在本地模式下打开「设置 → 跨端接入 → 本机接入」，选择「只读偏好」或「知识库与工具」，勾选客户端后点「一键接入」，也可以先点「预览变更」。接入前核对预览指纹，逐文件备份，遇到冲突会跳过该文件并保留其他可写项。写入后重启客户端检查连接。「已配置」只表示文件内容匹配。「断开偏好服务」只移除相应的 `prefs` 配置。若也启用了「知识库与工具」，该接入仍然有效。

新建的 OpenCode 配置采用 [V2 的 `mcp.servers` 格式](https://opencode.ai/docs/mcp-servers/)，已有 V1 结构按原格式维护。遇到 JSONC、自定义同名项、链接或无法确认的补丁时请使用手动配置。DSH 的桌面版和 Headless 分别选择，同一客户端的技能和 MCP 变更合并到一个补丁文件中。识别到已有的自定义技能目录时会保留它。若目录与当前版本不同，同时勾选两项时仅合并可独立写入的 MCP 配置，并在结果中说明。已有 `.deepseek-harness` 目录不会被自动迁移或清除。

本机主人可给已有客户端增加一个独立的 MCP 服务（默认只读） `prefs`。任选下列客户端名，默认仅预览。启用后，客户端模型可以看到本轮选中的偏好，使用远程模型时这些内容会发送给模型服务。仅在信任的客户端和模型上启用。

```powershell
pnpm connect:preferences opencode dsh-headless dsh-desktop
pnpm connect:preferences --apply opencode dsh-headless dsh-desktop
pnpm connect:preferences --remove opencode dsh-headless dsh-desktop
```

[接入命令](../scripts/connect-preferences.ts)针对默认目录中的已有配置，分别为 `~/.config/opencode/opencode.json` 与 `~/.dsh/profiles/{headless,desktop}/cordis.patch.yml`。修改前在原目录备份，不替换已有的 `savalet` 服务。若已有不同的 `prefs` 项会停止合并。重新启动客户端让新配置生效。移除时只清理本命令管理的条目。仓库或 Node 路径要变更时先移除再重新安装。

服务通过本机 Node 启动 `apps/mcp-server/src/main.ts --preferences-only`，无需打开 Savalet 窗口。模型通过工具描述和 MCP 指引判断是否先取偏好，每轮最多建议一次。用“什么是线性规划？”测试，可在工具轨迹查找 `prefs_savalet_get_user_profile` 或 `mcp__prefs__savalet_get_user_profile`。具体调用取决于模型和客户端权限，问候、简单计算等适合直接作答。此模式只接受任务摘要，不接受工作区、草稿、知识检索或写入请求。其他已安装工具仍按各自配置工作。

### 复用运行中的 Savalet

如果需要让客户端搜索知识库，可用 [Streamable HTTP](init/interface-contracts.md#3-mcp-双传输与接入约定) 复用本地服务。这样无需为每次连接另启 MCP 进程。它会提供当前身份可用的整套工具，包括主人可用的批注与画像草稿。只需偏好时请用上面的只读接入。

```powershell
savalet integrate opencode --transport http --url http://127.0.0.1:8787
savalet integrate deepseek-harness --transport http --url http://127.0.0.1:8787
```

命令只生成配置片段。把示例端口换成实际监听端口。已设置主人令牌时，在客户端环境中提供 `SAVALET_OWNER_TOKEN`，不要把值写进仓库。可信单机未配置令牌时，可去掉生成片段中的授权头，直连本地回环地址。管理服务开启后，其他本机进程也可能拥有同样的权限。共用机器建议显式配置令牌。

### 允许客户端提交待审建议

在上述命令中加 `--feedback`。下列两条分别用于预览和启用。要切回只读，重新执行不带 `--feedback` 的 `--apply`，然后重启客户端。切换模式不会清空已提交的建议。

```powershell
pnpm connect:preferences --feedback opencode dsh-headless dsh-desktop
pnpm connect:preferences --apply --feedback opencode dsh-headless dsh-desktop
```

例如在 OpenCode 说“以后做代码审查时，先指出用户会碰到的问题，因为我在手机上看。”打开 Savalet 的「用户画像 → 待审建议」，核对来源、原话和拟采用的做法。采纳后，在 DSH 新对话做代码审查时即可读取该做法。这里的原因保留在本地依据中，不进入任务简报。来源标签表示提交渠道，无法证明模型逐字转述了用户的话。可编辑后采纳或永久忽略。更改已有做法需再次审核，手动保护或置顶的记录请在 Savalet 中直接编辑。

近期关注从最后一次有效观察起保留 30 天的自动推荐权重，过期后记录仍可查看，置顶可继续使用。发现页在已有订阅中优先排列符合置顶、近期、长期关注的资料。仅改变本地顺序，不自动订阅，也不因画像启动联网或定时任务。

## 公开博客部署示例

以下示例面向只提供公开问答的实例。部署参数仍有[待决定项 O006](init/decisions.md)。

从个人版模板部署时，请在独立的服务器配置中替换 `workspaces` 和 `plugins`，下例假设公开资料位于 `./articles`。已在设置中卸载插件的实例需要先在管理界面装回并启用。停用或卸载会同时关闭匿名问答、图谱、MCP 和上下文简报的访客入口。

```yaml
deployment:
  mode: server
workspaces:
  - id: ws_public
    name: 公开资料
    path: ./articles
    visibility: blog-public
    default_depth: deep-index
    allow_owner_write: false
plugins:
  blog-public:
    enabled: true
```

- 使用独立系统用户和受限环境文件，设置 `SAVALET_DEPLOYMENT_MODE=server`。只挂载公开目录，设置 `visibility: blog-public`、`allow_owner_write: false` 和 `SAVALET_LOCAL_ADMIN=false`。该配置关闭管理功能，SSH 转发不会恢复已关闭的功能。
- 应用监听回环，由反向代理终止 HTTPS。禁止代理访问管理接口，数据面和解析桥不对外暴露。对 `POST /api/chat/stream` 关闭缓冲和缓存，保留 SSE 流式输出。
- 以下 Nginx 片段只展示路径转发。按实际环境配置 TLS、限流、公开路由和进程守护。若仅提供问答，另行限制不需公开的鉴权和 MCP 等路由。

```nginx
location /api/admin/ {
    return 403;
}

location /api/chat/stream {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 180s;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}

location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```
