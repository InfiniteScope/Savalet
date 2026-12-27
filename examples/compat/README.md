# 用一份术语表试运行 DSH 和 Pi 工具

在 Savalet 的插件管理页点击「选择脚本」，打开下面任一目录中的 `index.js`。选对脚本来源后点击「隔离检测工具」，核对工具名称和用途，再授权启用。在插件详情中输入 `API` 试用，预期结果是 `Application Programming Interface`。术语表就在入口文件中，查询本身不需要联网或安装依赖。

两个目录都可以独立复制。手动添加两个示例时，建议分别使用 `dsh-glossary` 和 `pi-glossary` 作为插件标识，方便区分。页面中的「导入目录」用于技能和提示词。

| 样例 | 原宿主的注册方式 | 参数 | 文本输出 |
| --- | --- | --- | --- |
| [dsh-glossary](dsh-glossary/index.js) | `apply(ctx)` 中通过 `ctx.tools.register` 注册 `lookup_term` | `query` | `execute` 返回字符串，`output.render` 生成文本块 |
| [pi-glossary](pi-glossary/index.js) | 默认导出函数通过 `pi.registerTool` 注册 `lookup_term_pi` | `query` | `execute` 返回带 `content` 的工具结果 |

## 哪些已有工具适合尝试

- 单文件工具可以不带参数，或接收一个字符串。参数名由原工具声明。宿主把查询传到这个字段，只取工具输出中的文本。
- 每次预览和调用都在新的隔离环境中加载插件。预览会执行注册和初始化代码，工具函数只在调用时执行。不要依赖上一次调用的内存状态。
- 兼容层提供 `defineTool`、`Type.Object`、`Type.String`、`Type.Optional` 的有限实现。DSH 可使用 `ctx.effect` 和 `tools/result`，Pi 可使用 `session_start`、`tool_result` 和 `session_shutdown`。事件范围仅限这次调用，拿不到其他工具结果和用户会话。
- 依赖文件系统、网络、子进程、宿主数据库、界面、完整服务容器或其他运行时包的扩展不在当前范围内。发现插件目录后还需要检查入口和工具声明。若原插件需要这些能力，请保留在原宿主中运行。

## 试用上游原版示例

1. 打开 [DSH 工具开发教程](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/tool.md)，将首个 TypeScript 代码块完整保存为 `greet.ts`。选择它并指定来源 DSH，授权 `greet`。
2. 下载 [Pi 官方 hello.ts](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/extensions/hello.ts)，指定来源 Pi，授权 `hello`。
3. 从插件详情复制 Work 指令，在末尾加空格和 `Ada` 后发送。两个工具都使用名为 `name` 的参数，并返回 `Hello, Ada!`。
