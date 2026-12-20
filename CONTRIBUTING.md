# 参与 Savalet 开发

[从源码启动](README.md#从源码运行) · [按任务查文档](docs/README.md) · [接口约定](docs/init/interface-contracts.md)

## 提交之前

- 复现问题时使用隔离的测试目录和虚构资料。请勿提交对话记录、个人画像、模型凭据、签名私钥、机器配置或含私人路径的日志。分享截图前检查侧栏、路径和通知。
- 配置示例放在 [.env.example](.env.example) 和 [config/savalet.example.yaml](config/savalet.example.yaml)。[接入技能](skills/savalet-context/SKILL.md)与[更新公钥](apps/desktop/src-tauri/updater.pub)随产品发布。本机 Agent 配置、临时任务和自动生成的评测报告留在本地。
- 描述要解决的问题、复现步骤、改动范围、验证结果和还没覆盖的情况。提交信息先写英文摘要，再写中文说明。

## 模块边界

Rust 负责存储、索引、路径检查，TypeScript 负责请求编排。通过本地 IPC 传递数据。改动协议时同步 Rust 与 TypeScript 类型、调用方和测试。Node 原生运行 TypeScript，相对导入写明 `.ts` 后缀，类型用 `import type`。

由服务端识别访问者并检查授权范围。所有工具调用经过策略和审计，写入限于已授权目标。测试既要覆盖允许的操作，也要验证越权读取、路径逃逸、插件停用和未确认写入都会被拒绝。外部 Agent 提交的偏好先进入草稿。

<a id="webui"></a>
## 工作台界面

- 遵循 CSP。样式用 CSS 类，动态图形用 SVG 几何属性。避免内联样式、注入 HTML、动态执行代码和外部 CDN。
- 请求集中在 [api.ts](apps/web-console/src/client/lib/api.ts)，只向同源发送凭据。不要把令牌写入浏览器存储。
- 检查窄窗口的文字和弹层。悬停引用时保留阅读位置，点击才定位原文，再次点击可取消选中。
- 构建后重启测试服务以加载新资源，在浅色和深色下验证交互，检查控制台及 CSP 错误。

## 按改动范围验证

在仓库根目录选择相关命令。跨模块改动同时验证上下游。

| 改动 | 检查 |
|---|---|
| 文档 | 核对命令和链接，执行 `git diff --check` |
| Rust 数据面 | `cargo build -p savaletd`、`cargo test --workspace` |
| TypeScript | `pnpm typecheck`、`pnpm test`，单包可用 `pnpm --filter @savalet/app-server test` |
| 工作台 | `pnpm build:web`、`pnpm --filter @savalet/app-web-console typecheck`、`pnpm --filter @savalet/app-web-console test` |
| 桌面宿主 | `pnpm --filter @savalet/app-desktop test:rust`，按[平台指南](docs/desktop-platforms.md)验证启动与退出 |
| 检索、路由或偏好 | `pnpm --filter @savalet/eval test`、`pnpm eval:baseline`，见[评测说明](eval/README.md) |
| 官网 | [站点预览和浏览器测试](apps/site/README.md#验收) |
