# DSH 与 Pi 社区插件兼容性实测

2026-12-27 · Windows x64 · Node.js 24.15.0 · Savalet 开发版

从公开发行包中选取的 15 个样本里，**7 个能复用技能或提示模板**，共读到 35 份正文和 50 份参考资料。热门样本没有一个在 Savalet 内完整运行原宿主的扩展功能。另选的两个小型 DSH 计算工具可以直接运行，Pi 的时间工具可以注册，但实际查询失败。

## 可以怎样用

已有 DSH 知识库时，可以另行安装[DSH 宿主桥接](../examples/dsh-bridge/README.md)。它通过原生宿主查询本机 `dsh-knowledge@0.5.2`，单独做了[主动检索对照](dsh-bridge-evaluation.md)。该插件不在下方的 15 包或 3 个单脚本样本内。

先在「我的插件」扫描，预览内容后授权。脚本工具需单独选择。下面的命令用于本机 Work 对话，示例中的标识符来自本次安装，使用时请以自己的插件详情为准。

| 任务 | 本次验证通过的操作 | 没有验证或不提供的能力 |
| --- | --- | --- |
| 准备技术分享 | 读取 dsh-ppt 的调研参考，区分从零调研和已有材料补证两种情况 | 不运行它的 PPTX 生成器 |
| 解释一次代码改动 | 读取 Archify 的 PR 评审参考，确认变更说明该覆盖哪些内容 | 不调用 GitHub 或生成交互式图表 |
| 画任务时间线 | 读取 Outputty 的文本图表规则与甘特图参考 | 不启动 Pi 的 UI |
| 评审桌面应用 | 读取 HolyAgent 的桌面设计检查表，定位平台一致性要求 | 未让模型代写实际评审报告 |
| 换算训练配速 | 调用 DSH 工具，10 公里用时 50 分钟得到每公里 5 分钟、时速 12 公里 | 不访问运动账号或健康数据 |

静态资源可以这样点名。测试直接核对了下列资源的正文和附件，不对模型后续写作质量打分。

```text
/skill dsh-ppt--dsh-ppt 我有一份项目周报，帮我按调研指南列出还需要哪些一手数据。
/skill outputty-pi-ba2dd18c495d--charts 把设计两天、开发三天、验收一天画成文本甘特图。
```

两个 DSH 命令都使用发行包的原始入口。配速工具接收单行 JSON，年龄工具接收一段文字。

```text
/plugin dsh-pace-calc/pace_calc {"dist":10,"min":50,"sec":0}
/plugin liangjiehappy-dsh-calc-age-ddcd7f149cb4/calc_age 2000-01-01
```

## 样本与结果

依据 [DSH 插件与 profile 说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/reference/README.md)、[社区目录](https://github.com/HackSing/dsh-plugins)、[Pi 包目录](https://pi.dev/packages) 和 [Pi 扩展约定](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md) 确认布局。按 [dsh-plugin](https://registry.npmjs.org/-/v1/search?text=keywords%3Adsh-plugin&size=250) 和 [pi-package](https://registry.npmjs.org/-/v1/search?text=keywords%3Api-package&size=250) 检索 npm，从各自前 250 条中按用途、分发方式与下载量选样。月下载量取自检索时的 `downloads.monthly`，覆盖该包所有版本，含自动化下载，不能换算为活跃用户。这个样本用于定位兼容问题，不能据此外推整个生态。

表中的「读取」均通过了预览、授权、重开存储、正文和附件分页读取、撤销检查。「注册失败」表示原始入口已送进 QuickJS 进行注册探测。多入口、目录声明和超限文件只检查了清单或源码，没有运行脚本。表中的依赖说明来自只读检查，未逐项移除依赖做因果验证。

### DSH

| 锁定的 npm 版本 | 月下载量 | 读取正文 / 附件 | 工具或界面的实测边界 |
| --- | ---: | ---: | --- |
| [dsh-union-search 0.41.84](https://www.npmjs.com/package/dsh-union-search/v/0.41.84) | 465,054 | — | 多入口，含客户端，未联网搜索 |
| [dsh-cost-meter 1.9.133](https://www.npmjs.com/package/dsh-cost-meter/v/1.9.133) | 243,057 | — | 多入口，含客户端，未读取用量和账单 |
| [dsh-cheso-design 0.1.13](https://www.npmjs.com/package/dsh-cheso-design/v/0.1.13) | 231,193 | — | 多入口，含客户端 |
| [dsh-cheso-translate 0.1.4](https://www.npmjs.com/package/dsh-cheso-translate/v/0.1.4) | 199,421 | — | 多入口，未调用翻译服务 |
| [dsh-ppt 1.3.5](https://www.npmjs.com/package/dsh-ppt/v/1.3.5) | 54,631 | 1 / 10 | 多入口，保留技能和调研、数据、版式等资料 |
| [@tt-a1i/archify-dsh 1.2.0](https://www.npmjs.com/package/@tt-a1i/archify-dsh/v/1.2.0) | 52,025 | 1 / 11 | 注册失败，入口依赖 Node 模块与路径解析 |
| [dsh-reading-inbox 0.150.1](https://www.npmjs.com/package/dsh-reading-inbox/v/0.150.1) | 34,785 | — | 多入口，未启动订阅、归档或数据库 |

### Pi

| 锁定的 npm 版本 | 月下载量 | 读取正文 / 附件 | 工具或界面的实测边界 |
| --- | ---: | ---: | --- |
| [pi-mcp-adapter 7.0.1](https://www.npmjs.com/package/pi-mcp-adapter/v/7.0.1) | 3,014,605 | — | 入口 157,331 字节，超出 128 KiB 上限，扫描跳过。可另行配置 Savalet 自带的只读 MCP |
| [modern-web-guidance 1.0.5](https://www.npmjs.com/package/modern-web-guidance/v/1.0.5) | 1,890,519 | 2 / 0 | 读取 Web 开发与扩展指南，未执行附带脚本 |
| [pi-subagents 0.91.0](https://www.npmjs.com/package/pi-subagents/v/0.91.0) | 842,321 | 7 / 0 | 读取 1 个技能和 6 个提示模板。启动入口依赖 Node，注册失败，不能据此派出子 Agent |
| [pi-web-access 0.49.0](https://www.npmjs.com/package/pi-web-access/v/0.49.0) | 744,216 | — | `pi.extensions` 声明目录 `./dist`，未解析为单脚本 |
| [@dietrichgebert/ponytail 5.4.0](https://www.npmjs.com/package/@dietrichgebert/ponytail/v/5.4.0) | 324,612 | 6 / 0 | 可读代码评审指南。入口使用 `node:module`，注册失败 |
| [pi-context-view 0.10.0](https://www.npmjs.com/package/pi-context-view/v/0.10.0) | 155,968 | — | 注册失败，依赖 Pi 的命令、上下文及本地模块 |
| [pi-holyagent-skills 0.5.1](https://www.npmjs.com/package/pi-holyagent-skills/v/0.5.1) | 43,898 | 9 / 11 | 可读桌面、移动端、终端、Web 等设计和工作指南 |
| [@outputty/pi 0.66.0](https://www.npmjs.com/package/@outputty/pi/v/0.66.0) | 27,772 | 9 / 18 | 多入口，按清单读取图表、文档、计划等内容 |

## 单脚本工具的改动与验证

另选小工具验证两个具体问题，结果单列，不并入上述 15 包。原兼容层接受零参数或一个字符串参数，DSH 的显式输出只接受字符串。现在还可声明最多 8 个固定数字字段，宿主和沙箱各校验一次。字段必须全部是数字，绝对值不超过 `Number.MAX_SAFE_INTEGER`。必填项齐全、无额外键、无重复键才能通过。未声明必填项时允许 `{}`。字符串与数字混合、多层对象、数组和未实现的参数约束仍不支持。

DSH 的结构化结果可以在 QuickJS 内经插件自己的 `render` 转成纯文本。原始对象留在虚拟机内，不能用它向宿主申请文件、网络、模型或终端能力。注册不会自动调用工具。授权后每次调用都会重建独立执行环境。

| 额外的真实发行包 | 改动前的注册探测 | 改动后的实际调用 | 调用耗时 p50 / p95 |
| --- | --- | --- | --- |
| [dsh-pace-calc 0.1.1](https://www.npmjs.com/package/dsh-pace-calc/v/0.1.1) | 不支持，110.5 ms | 3 个可选数字参数，结构化输出。12/12 次配速和速度正确 | 130.33 / 204.87 ms |
| [@liangjiehappy/dsh-calc-age 0.1.0](https://www.npmjs.com/package/@liangjiehappy/dsh-calc-age/v/0.1.0) | 不支持，120.8 ms | 生日字符串，结构化输出。12/12 次生日和周岁正确 | 132.34 / 143.53 ms |
| [pi-datetime-extension 0.1.0](https://www.npmjs.com/package/pi-datetime-extension/v/0.1.0) | 注册成功 | 输入 `UTC` 实际执行失败。源文件要求 `Intl.DateTimeFormat`，独立探针确认当前虚拟机没有 `Intl` | 单次失败 153.76 ms |

配速输入为 10 公里 50 分、5 公里 22 分 30 秒、2.5 公里 15 分、空对象取默认值。生日为 2000-01-01、1990-06-12、2004-02-29、1994-12-31。每组重复三轮。按总秒数和距离独立复算配速与速度，按插件返回日期和生日计算周岁，并检查返回日期与系统时间相符。未核验生肖、星座等附加信息。年龄与配速均在临时存储授权后重载，通过 `pluginCommand → withExtensions → plugin.run` 调用。未使用真实账号或 LLM，未连接外部网站。

## 如何复测

1. 从上表选定版本，读取 npm registry 的版本元数据，例如 [dsh-pace-calc 0.1.1](https://registry.npmjs.org/dsh-pace-calc/0.1.1)。仅下载 registry 同源的 `dist.tarball`，按 `dist.integrity` 核对 SHA-512。不要运行 npm 安装脚本。
2. 在仓库 `artifacts/tests/` 下新建隔离根目录。按归档成员逐个提取 `package/` 下的 `package.json`、JS/TS 单脚本和 Markdown/TXT 资源。只保留普通文件，排除链接、绝对路径、越界路径、隐藏目录和嵌套依赖。DSH 放到 `<home>/.dsh/profiles/isolated/node_modules/<包名>/`，Pi 放到 `<home>/.pi/agent/npm/node_modules/<包名>/`，保留包名中的命名空间。不要复制个人设置、聊天记录和凭证。
3. 用 [发现器](../apps/server/src/extensions/compat-discovery.ts) 的 `new CompatDiscovery({home,env:{}}).scan()` 核对候选数量。各包用独立空目录构造 [ExtensionStore](../apps/server/src/extensions/store.ts)，同一实例先调用 `manage({action:"scan_plugins"})`。取候选 id，再以 `preview_candidate` 或 `preview_runtime` 预览。两个动作分别走 [静态解析](../apps/server/src/extensions/vendor.ts) 和 [QuickJS 注册探测](../apps/server/src/extensions/compat.ts)。不要在 Node 中直接导入插件源文件。
4. 检查预览后，以预览 id 和 `confirm:true` 调用 `grant`，脚本还要逐个给出授权的工具名。重建存储后以 `test_runtime` 试用，或走上文的命令链。测试期间每次新建存储都要重新获得扫描票据。35 份资源超过单个存储的 32 项容量，所以每包独立验收。
5. 静态资源测试用 [skill.read](../apps/server/src/extensions/tools.ts) 按 `next_offset` 读完正文及所有附件。核对 Archify 的 `pr-review.md`、dsh-ppt 的 `research-plan.md`、Outputty 的 `gantt.txt`，以及另外四包的评审、平台设计、Web 检索与多人讨论段落。关闭授权，再确认同一轮不能继续读取。

15 包合并扫描没有截断，14 个出现在列表中，1 个超限跳过。连续 6 次扫描耗时 46–61 ms。独立授权后，85 份正文和附件共 283 次分页读取，单页 p50 为 0.13 ms，p95 为 0.41 ms。脚本调用指标包含新建 Worker 和执行结果返回，不含下载、用户确认与界面渲染。按最近秩法计算分位数，12 次调用的 p95 即最大值。改动前注册失败的插件没有可比的调用耗时。数据来自同一台 Windows 设备，未在 macOS、Linux 上复测。

仓库自带的回归测试使用独立构造的示例，覆盖参数、授权撤销和跨进程边界。第三方发行包与实测快照不随仓库分发。

```sh
node scripts/run-check.mjs node --test apps/server/src/extensions/compat-discovery.test.ts apps/server/src/extensions/compat-bridge.test.ts apps/server/src/extensions/compat.test.ts
```
