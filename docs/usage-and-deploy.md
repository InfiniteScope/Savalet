# Savalet 本机运行与服务器部署指南

本文说明如何在**个人电脑本地**安全跑通 Savalet（含 Web 控制台、DeepSeek 对话与智谱 GLM 向量检索），以及后续如何将它部署到 **VPS（云服务器）** 上长期运行。

---

## 1. 密钥与私有配置隔离原则

为了防止 API Key 或私人目录路径被误提交到 GitHub 或泄露给前端页面：

1. **环境变量放 `.env.local`**：存放 `SAVALET_OWNER_TOKEN`、`SAVALET_LLM_API_KEY`、`SAVALET_EMBED_API_KEY`；
2. **本机工作区路径放 `config/savalet.local.yaml`**：存放你的本地工作区目录（如博客源码、个人笔记、代码仓库）以及非敏感模型名称；
3. `.gitignore` 已忽略 `.env`、`.env.*`（`.env.example` 除外）、`config/savalet.local.yaml` 和 `.savalet/`；
4. Rust 数据面 `savaletd` **不读取也不持有外部 API Key**，外部 GLM Embedding 请求通过控制面提供的本机回环代理桥（`127.0.0.1:8789`）转发，避免数据面直接访问公网。

---

## 2. 本机快速启动（Windows / macOS / Linux）

### 第一步：构建 Rust 数据面

```bash
cargo build -p savaletd
```

### 第二步：准备本机配置与环境变量

1. 复制 `.env.example` 为 `.env.local`，填入你的真实密钥：
   - `SAVALET_OWNER_TOKEN`：本机主人操作密码（自己随机设定一段长字符串即可）；
   - `SAVALET_LLM_API_KEY`：DeepSeek API Key；
   - `SAVALET_EMBED_API_KEY`：智谱 GLM API Key。
2. 复制 `config/savalet.example.yaml` 为 `config/savalet.local.yaml`，按需填写：
   - `llm.base_url`: `https://api.deepseek.com`
   - `llm.fast_model` / `llm.main_model`: 注意 DeepSeek API 实际对外暴露的模型名是 `deepseek-flash`（对应 DeepSeek-V4.1-Flash）与 `deepseek-v4-pro`；
   - `embedding`: `provider: remote_openai_compat`、`model: embedding-3`、`base_url: https://open.bigmodel.cn/api/paas/v4/embeddings`、`dimensions: 1024`、`bridge_endpoint: http://127.0.0.1:8789/embeddings`；
   - `workspaces`: 只登记需要被检索或记笔记的受控目录（公开博客用 `visibility: blog-public`，私人目录用 `visibility: owner-private` 或 `ws:<名称>`）。

### 第三步：一键启动全部本机服务

```bash
pnpm start
```

启动器会依次拉起：
1. 本机回环 Embedding 桥（`http://127.0.0.1:8789/embeddings`）
2. Rust 数据面守护进程 `savaletd`（`http://127.0.0.1:8788/ipc/v1`）
3. Web 控制台与 HTTP/SSE 服务（`http://127.0.0.1:8787`）

浏览器打开 `http://127.0.0.1:8787` 即可使用：
- **公开访客体验**：仅能问答 `blog-public` 范围内的文档，严格只读；
- **本地主人工作台**：输入 `.env.local` 中的 `SAVALET_OWNER_TOKEN` 并点击保存，可校验工作区列表、手动触发索引扫描、查看与审核局部用户画像草稿，以及在模型请求写入受控笔记时弹出人工确认。

---

## 3. WebUI 与服务端的通信机制

- Web 控制台静态页面（`/`、`/app.js`、`/console.css`）与 API（`/health`、`/api/chat`、`/api/chat/stream`、`/api/admin/*`）由同一个 `@savalet/app-server` 同源托管，不依赖前端打包工具，也无需放开跨域通配符；
- 对话流式接口 `POST /api/chat/stream` 使用 **SSE（Server-Sent Events）** 协议，服务端显式设置 `X-Accel-Buffering: no` 与 `Cache-Control: no-cache, no-transform` 防止反向代理缓存分片；
- 前端顶部视图切换按钮只影响展示，真实权限完全由服务端按“本机直连回环 + `Authorization: Bearer <SAVALET_OWNER_TOKEN>`”判定。一旦校验未通过或请求经过反代代理转发（携带 `X-Forwarded-For` / `X-Real-IP` / `Forwarded` 头），所有管理接口返回 `403 AUTH_REQUIRED`，对话接口降级为 `guest`。

---

## 4. 部署到服务器（VPS）与生产安全清单

当你准备在个人博客服务器部署 InfBlog 公开问答时：

1. **进程隔离与密钥文件**：
   - 将仓库部署在独立系统用户（如 `savalet`）目录下，密钥放在 `/etc/savalet/savalet.env`（权限 `chmod 600`），不要放进代码库或容器镜像；
   - 公网服务器上建议在配置中明确关闭本地管理端或移除私人工作区：仅挂载公开博客目录（`visibility: blog-public`、`allow_owner_write: false`），并设置 `SAVALET_LOCAL_ADMIN=false`。
2. **反向代理配置（Nginx 示例）**：
   - `app-server` 保持只监听 `127.0.0.1:8787`，对外由 Nginx/Caddy 终止 HTTPS；
   - 必须关闭 SSE 代理缓冲并拒绝外部访问 `/api/admin/`：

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

3. **如需在远程维护服务器上执行主人管理操作**：
   - 不要放开公网 `/api/admin/`，改用 SSH 端口转发在本机直连：`ssh -L 8787:127.0.0.1:8787 user@your-vps`。
