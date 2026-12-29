# 本机 Ollama 管理

Savalet 仅在本机主人打开模型设置时检查 Ollama。Windows、macOS 和 Linux 都使用 `http://127.0.0.1:11434`。Savalet 不附带模型权重，也不在启动时下载 Ollama 或模型。

## 首次使用

1. 如果提示未找到服务，可从 [Ollama 官网](https://ollama.com/download)安装，或自行启动已经安装在自定义路径的 Ollama，再刷新状态。
2. 如果已检测到本地程序但尚未运行，点击启动。已有服务会直接复用。使用系统服务管理 Ollama 的 Linux 用户可先按[官方说明](https://docs.ollama.com/linux)启动该服务，以便沿用原来服务账户的模型目录。
3. 选择要用的模型，确认磁盘空间和网络后再下载。只下载缺失的标签，已有同名模型不会被自动更新。下载不会切换当前聊天模型或重建知识库索引。
4. 首次推理时 Ollama 可按需加载模型。需要预热时，加载操作仅发送空输入，不发送对话、文档或凭据。

## 下载与选型

| 用途 | 模型 | 官方目录所列文件大小 |
|---|---|---|
| 通用聊天与工具调用 | [Qwen3.5 4B](https://ollama.com/library/qwen3.5:4b) | 约 3.3–4.0 GB |
| 较小的聊天模型 | [Qwen3.5 2B](https://ollama.com/library/qwen3.5:2b) | 约 2.7–3.1 GB |
| 入门与轻量任务 | [Qwen3.5 0.8B](https://ollama.com/library/qwen3.5:0.8b) | 约 1.2–1.3 GB |
| 1024 维文本向量 | [Qwen3 Embedding 0.6B](https://ollama.com/library/qwen3-embedding:0.6b) | 约 639 MB |

三个聊天模型的许可见上表模型页，向量模型见 [Qwen 官方模型卡](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B)，均为 Apache-2.0。实际文件大小随后端和标签修订变化。推理还需上下文、缓存等额外内存。这里选择体积较小的明确标签，[Qwen3.6](https://ollama.com/library/qwen3.6) 和 [Gemma 4](https://ollama.com/library/gemma4) 的最小本地版本在官方目录中分别约为 18 GB 和 4.6 GB 起。

## 运行与恢复

- **下载进度** 来自 Ollama 的[分层进度流](https://docs.ollama.com/api/pull)。新层出现时总大小可能增加。只有流报告成功并在[本机列表](https://docs.ollama.com/api/tags)中确认标签后，才显示成功。服务返回的详细报错、文件路径和其他模型名称不会传给界面。
- **取消和重试** 只会断开当前任务的请求，不删除文件，不强制停止其他使用者的下载。Ollama 可能保留已下载的分层，重试会重新检查安装状态。已完成或取消的旧任务编号不能取消新任务。
- **内存释放** 预热前先检查[驻留列表](https://docs.ollama.com/api/ps)。模型已驻留时直接复用，冷载则使用空输入并请求 `keep_alive: "5m"`。若之后继续调用，驻留时间由后续请求及 [Ollama 的设置](https://docs.ollama.com/faq)决定。Ollama 按自身内存策略调度模型。
- **进程** 仅在点击启动且本机端口拒绝连接时运行标准安装目录里的 `ollama serve`。新进程绑定本机，禁用云端推理和自动清理，允许显式下载。Savalet 退出时关闭自己的任务与连接，保留独立服务进程，不发送关停、删除或强制卸载命令。
- **未找到程序** 表示标准位置没有找到可执行文件。检查 [Windows 官方安装路径](https://docs.ollama.com/windows)、[macOS 应用程序目录](https://docs.ollama.com/macos)或 Linux 的 `/usr/bin`、`/usr/local/bin`。自定义安装仍可手动启动。若 11434 已被其他程序占用，或服务响应无法辨认，不会替用户结束进程或改连其他地址。
- **下载失败** 检查磁盘空间、网络与 Ollama 版本，解决原因后再重试。启动后若模型列表为空，先确认所用系统账户和模型目录，避免重复下载。

## 接口与边界

仅接受本机直连、有效主人令牌或已签发的主人会话。拒绝转发头和跨源请求。所有写操作还要求同源证据及 JSON 请求体。运行时不能通过 URL、环境设置或请求体替换管理端口、指定可执行路径、命令行参数或任意模型名。

| 请求 | 结果 |
|---|---|
| `GET /api/admin/ollama` | 服务状态、版本、四个允许模型的安装与驻留情况，及本次服务运行期间最后一个任务 |
| `POST /api/admin/ollama` + `{"action":"start"}` | 用户明确启动本机服务 |
| `POST /api/admin/ollama` + `{"action":"pull","model":"qwen3.5:4b"}` | 下载缺失的指定模型 |
| `POST /api/admin/ollama` + `{"action":"load","model":"qwen3.5:4b"}` | 预热已安装模型 |
| `POST /api/admin/ollama` + `{"action":"cancel","job_id":"当前任务编号"}` | 取消下载或预热请求 |

同一服务一次只执行一个管理任务。HTTP 202 表示已受理，实际结果以查询返回的 `job.state` 为准。任务运行时可每秒查询一次，终态为 `succeeded`、`failed` 或 `cancelled`。HTTP 409 表示已有任务，400 表示参数或任务号无效，403 表示本机或主人身份不满足要求。

失败时优先根据 `job.error` 处理。磁盘不足为 `OLLAMA_NO_SPACE`，版本过低为 `OLLAMA_UPDATE_REQUIRED`，未安装模型为 `OLLAMA_MODEL_MISSING`，任务超时为 `OLLAMA_TIMEOUT`。没有任务会在失败后静默重试。
