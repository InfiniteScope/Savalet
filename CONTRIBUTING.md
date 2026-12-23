# 参与 Savalet 开发

[从源码启动](README.md#从源码运行) · [按任务查文档](docs/README.md) · [接口约定](docs/init/interface-contracts.md)

## 提交之前

- 复现问题时使用隔离的测试目录和虚构资料。请勿提交对话记录、个人画像、模型凭据、签名私钥、机器配置或含私人路径的日志。分享截图前检查侧栏、路径和通知。
- 配置示例放在 [.env.example](.env.example) 和 [config/savalet.example.yaml](config/savalet.example.yaml)。[接入技能](skills/savalet-context/SKILL.md)与[更新公钥](apps/desktop/src-tauri/updater.pub)随产品发布。本机 Agent 配置、临时任务和自动生成的评测报告留在本地。
- 描述要解决的问题、复现步骤、改动范围、验证结果和还没覆盖的情况。提交信息先写英文摘要，再写中文说明。

## 模块边界

Rust 负责存储、索引、路径检查，TypeScript 负责请求编排。通过本地 IPC 传递数据。改动协议时同步 Rust 与 TypeScript 类型、调用方和测试。Node 原生运行 TypeScript，相对导入写明 `.ts` 后缀，类型用 `import type`。

由服务端识别访问者并检查授权范围。所有工具调用经过策略和审计，写入限于已授权目标。测试既要覆盖允许的操作，也要验证越权读取、路径逃逸、插件停用和未确认写入都会被拒绝。外部 Agent 提交的偏好先进入草稿。

<a id="plugins"></a>
## 贡献插件

请先看[扩展指南](docs/extensions.md)，里面有可直接试用的技能、MCP 支持范围和[原生插件 SDK 示例](packages/plugin-host/examples/sources.ts)。

当前原生插件随应用一起构建，与服务端运行在同一进程。新增插件通过 Pull Request 评审后进入内置目录。安装版没有第三方插件市场，也不会扫描任意目录执行代码。

例如，要让用户从一篇文献中提取引用信息，可以先做一个只读工具。建议在 PR 中附一篇虚构文献，说明预期返回的字段、原文位置以及作者缺失时的行为。可按以下步骤实现。

1. 参考 [research-agent](plugins/research-agent/) 在 `plugins/<id>/` 建立工作区包。按 [SavaletPlugin](packages/plugin-host/src/index.ts) 定义 `manifest`，声明唯一 ID、版本、路由、工具和所需服务。在 `createContributions()` 返回工具及可选的钩子，启停和撤销由宿主管理。当前工作台在 `context.assemble` 派发上下文提示。
2. 给工具定义参数、长度限制和结果格式。在当前请求的可见范围内解析文档 ID，经授权的 IPC 接口读取正文。通过 [tool-runtime](packages/tool-runtime/) 和 [policy-core](packages/policy-core/) 走权限与审计，拒绝读取范围外的资料。不要直接读取数据库、启动 Shell 或把原文发给外部服务。
3. 在 [服务端依赖](apps/server/package.json) 中引用工作区包，在 [runtime.ts](apps/server/src/runtime.ts) 按运行环境注册，在 [plugin-settings.ts](apps/server/src/plugin-settings.ts) 声明使用范围、默认开关和权限说明。新增依赖后运行 `pnpm install` 并核对锁文件。需要面向用户的操作提示时参考 [工作台指南](#webui)。
4. 在插件包和[服务端集成测试](apps/server/src/server.test.ts)中覆盖正常调用、无权访问、错误参数、停用和卸载后工具不可调用、重装后按设置启用。涉及写入时，另测拒绝确认后未修改文件。提交时附测试命令和结果。

仅需让外部 Agent 查询 Savalet 时，先看 [MCP 服务](apps/mcp-server/) 和 [Savalet 技能](skills/savalet-context/SKILL.md)。其他宿主的脚本、工具权限和事件钩子需逐项适配。

<a id="webui"></a>
## 工作台界面

按[交互验收表](docs/ui-acceptance.md)区分即时保存、表单提交、一次性操作和授权，实际核对重开、失败回滚与重试。

- 遵循 CSP。样式用 CSS 类，动态图形用 SVG 几何属性。避免内联样式、注入 HTML、动态执行代码和外部 CDN。
- 请求集中在 [api.ts](apps/web-console/src/client/lib/api.ts)，只向同源发送凭据。不要把令牌写入浏览器存储。
- 检查窄窗口的文字和弹层。悬停引用时保留阅读位置，点击才定位原文，再次点击可取消选中。
- 构建后重启测试服务以加载新资源，在浅色和深色下验证交互，检查控制台及 CSP 错误。

## 按改动范围验证

在仓库根目录选择相关命令。跨模块改动同时验证上下游。

临时脚本放在 `artifacts/scripts/`，日志放在 `artifacts/logs/`。整个 `artifacts/` 目录已由 Git 忽略。可复用的回归测试依然随源码提交。

`pnpm test`、各包的 `test` 和 `pnpm test:rust` 为每次运行分配独立的 `artifacts/tests/` 子目录，结束时清理。临时脚本可用 `node scripts/run-check.mjs node artifacts/scripts/example.mjs` 运行，单个 Rust 包可用 `node scripts/run-check.mjs cargo test -p savalet-security`。其他工具可为当前进程设置 `TEMP`、`TMP`、`TMPDIR` 指向仓库内已创建的 `artifacts/tmp/`，无需修改系统环境变量。桌面编译缓存放在 `artifacts/build/native/`，正式安装包仍在 `release/`。

| 改动 | 检查 |
|---|---|
| 文档 | 核对命令和链接，执行 `git diff --check` |
| Rust 数据面 | `cargo build -p savaletd`、`pnpm test:rust` |
| TypeScript | `pnpm typecheck`、`pnpm test`，单包可用 `pnpm --filter @savalet/app-server test` |
| 工作台 | `pnpm build:web`、`pnpm --filter @savalet/app-web-console typecheck`、`pnpm --filter @savalet/app-web-console test` |
| 桌面宿主 | `pnpm --filter @savalet/app-desktop test:rust`，按[平台指南](docs/desktop-platforms.md)验证启动与退出 |
| 检索、路由或偏好 | `pnpm --filter @savalet/eval test`、`pnpm eval:baseline`，见[评测说明](eval/README.md) |
| 官网 | [站点预览和浏览器测试](apps/site/README.md#验收) |
