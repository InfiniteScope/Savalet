/**
 * 轻量 Web 控制台静态资源。
 *
 * 不引入任何前端打包框架：页面由原生 HTML + CSS + ESM JavaScript 组成，
 * 由 `@savalet/app-server` 直接静态托管。所有用户内容通过 `textContent`
 * 渲染，避免把工具输出或模型回答当成 HTML 执行。
 */

export interface WebConsoleAsset {
  path: string;
  content_type: string;
  body: string;
}

const INDEX_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>Savalet 知侍 · 控制台</title>
  <link rel="stylesheet" href="/console.css">
</head>
<body>
  <header class="topbar">
    <div class="brand">
      <span class="logo" aria-hidden="true">S</span>
      <div>
        <h1>Savalet 知侍</h1>
        <p>目录知识与局部画像 · 公开访客 / 本地主人双视图</p>
      </div>
    </div>
    <div class="mode-switch" role="group" aria-label="视图模式">
      <button id="mode-guest" class="mode active" type="button">公开访客体验</button>
      <button id="mode-owner" class="mode" type="button">本地主人工作台</button>
    </div>
  </header>

  <div id="owner-banner" class="banner hidden">
    界面切换只改变展示，不会提升权限。主人接口必须由服务端校验本地回环与
    <code>SAVALET_OWNER_TOKEN</code>；请求 JSON 中的 role / visible_scopes 一律不被信任。
  </div>

  <main class="layout">
    <section class="chat-panel">
      <div class="panel-head">
        <h2>对话</h2>
        <div class="head-actions">
          <span id="route-badge" class="badge">待提问</span>
          <button id="new-session" type="button" class="ghost small-btn">新会话</button>
        </div>
      </div>
      <div id="chat-log" class="chat-log" aria-live="polite">
        <div class="empty-hint">
          <p>公开访客只能访问 <code>blog-public</code> 范围，严格只读。</p>
          <p>试试：<button class="chip" type="button" data-question="最近更新了哪些文章？">最近更新了哪些文章？</button>
          <button class="chip" type="button" data-question="Tarjan 算法讲了什么？">Tarjan 算法讲了什么？</button></p>
        </div>
      </div>
      <form id="chat-form" class="composer">
        <label class="sr-only" for="chat-input">问题</label>
        <textarea id="chat-input" rows="2" maxlength="4000" placeholder="问点什么，例如：最近更新了哪些文章？（Enter 发送，Shift+Enter 换行）"></textarea>
        <button id="send" type="submit">发送</button>
        <button id="stop-send" type="button" class="ghost hidden">停止</button>
      </form>
      <div class="status-row">
        <span id="usage" class="muted">Token：- · 耗时：-</span>
        <span id="conn" class="muted">未连接</span>
      </div>
    </section>

    <aside class="side">
      <section class="panel" id="owner-auth">
        <h2>主人鉴权</h2>
        <p class="muted">仅本地主人可用。Token 只保存在当前浏览器会话，不会写入页面源码或 URL。</p>
        <div class="inline-form">
          <label class="sr-only" for="owner-token">主人 Token</label>
          <input id="owner-token" type="password" autocomplete="off" placeholder="SAVALET_OWNER_TOKEN">
          <button id="save-token" type="button">保存</button>
          <button id="clear-token" type="button" class="ghost">清除</button>
        </div>
        <p id="auth-state" class="muted">未提供 Token：所有请求按公开访客处理。</p>
        <div id="workspace-wrap" class="hidden">
          <label for="workspace-select">当前工作区</label>
          <select id="workspace-select"></select>
          <div class="export-row">
            <button id="scan-workspace" type="button" class="ghost small-btn">刷新工作区索引</button>
            <span id="scan-status" class="muted small"></span>
          </div>
          <p class="muted small">工作区根目录由服务端配置决定，前端不能提交或修改。</p>
        </div>
      </section>

      <section class="panel">
        <div class="panel-head">
          <h2>局部用户画像</h2>
          <button id="refresh-profile" type="button" class="ghost">刷新</button>
        </div>
        <p class="muted">隐式偏好先进入草稿，人工确认后才成为 active；公开访客永远读不到本面板。</p>
        <div id="profile-list" class="profile-list">
          <p class="muted">需要主人 Token 才能查看。</p>
        </div>
        <div class="export-row">
          <label for="export-scope">作用域</label>
          <input id="export-scope" type="text" placeholder="global, ws:notes">
          <label class="check"><input id="include-drafts" type="checkbox"> 含草稿</label>
        </div>
        <div class="export-row">
          <button id="export-json" type="button">预览 JSON</button>
          <button id="export-md" type="button">预览 Markdown</button>
        </div>
        <pre id="export-preview" class="preview hidden"></pre>
      </section>

      <section class="panel">
        <h2>引用证据</h2>
        <div id="evidence-list" class="evidence-list">
          <p class="muted">回答后在此显示 evidence 卡片。</p>
        </div>
      </section>
    </aside>
  </main>

  <div id="approval" class="approval hidden" role="dialog" aria-modal="true" aria-labelledby="approval-title">
    <div class="approval-card">
      <h2 id="approval-title">待确认的受控写入</h2>
      <p>模型请求写入受控笔记。确认前不会落盘；确认后服务端仍会重新执行路径与工作区校验。</p>
      <dl>
        <dt>工具</dt><dd id="approval-tool">-</dd>
        <dt>目标</dt><dd id="approval-path">-</dd>
        <dt>模式</dt><dd id="approval-mode">-</dd>
      </dl>
      <pre id="approval-content" class="preview"></pre>
      <div class="approval-actions">
        <button id="approval-cancel" type="button" class="ghost">取消</button>
        <button id="approval-confirm" type="button">确认写入</button>
      </div>
      <p id="approval-status" class="muted"></p>
    </div>
  </div>

  <script type="module" src="/app.js"></script>
</body>
</html>
`;

const CONSOLE_CSS = `:root {
  color-scheme: light;
  --bg: #f4f6f8;
  --panel: #ffffff;
  --ink: #1b2430;
  --muted: #65758b;
  --line: #dce3ec;
  --accent: #0f6b5c;
  --accent-soft: #e3f3ef;
  --warn: #9a5b00;
  --danger: #a12b2b;
  --radius: 12px;
  font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); }
button, input, textarea, select { font: inherit; }
button { cursor: pointer; border: 0; border-radius: 8px; padding: 8px 14px; background: var(--accent); color: #fff; }
button:hover { filter: brightness(1.05); }
button.ghost { background: transparent; color: var(--accent); border: 1px solid var(--line); }
button:disabled { opacity: .55; cursor: not-allowed; }
input, textarea, select { border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; background: #fff; color: var(--ink); width: 100%; }
.topbar { display: flex; flex-wrap: wrap; gap: 16px; align-items: center; justify-content: space-between; padding: 16px 24px; background: #102a26; color: #eaf5f2; }
.brand { display: flex; gap: 12px; align-items: center; }
.logo { width: 40px; height: 40px; border-radius: 10px; display: grid; place-items: center; background: #1f8f78; font-weight: 700; font-size: 22px; }
.brand h1 { margin: 0; font-size: 19px; }
.brand p { margin: 2px 0 0; font-size: 12px; color: #a9c9c2; }
.mode-switch { display: flex; gap: 6px; background: rgba(255,255,255,.08); padding: 4px; border-radius: 10px; }
.mode { background: transparent; color: #cde5df; padding: 7px 12px; }
.mode.active { background: #eaf5f2; color: #102a26; }
.banner { margin: 14px 24px 0; padding: 10px 14px; border: 1px solid #f0d39b; background: #fff7e6; color: var(--warn); border-radius: var(--radius); font-size: 13px; }
.layout { display: grid; grid-template-columns: minmax(0, 1.6fr) minmax(320px, 1fr); gap: 16px; padding: 16px 24px 32px; }
@media (max-width: 980px) { .layout { grid-template-columns: 1fr; } }
.chat-panel, .panel { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); }
.chat-panel { display: flex; flex-direction: column; min-height: 70vh; }
.panel-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 14px 16px; border-bottom: 1px solid var(--line); }
.panel-head h2, .panel h2 { margin: 0; font-size: 15px; }
.head-actions { display: flex; align-items: center; gap: 8px; }
.small-btn { padding: 4px 10px; font-size: 12px; }
.badge { font-size: 12px; padding: 3px 9px; border-radius: 999px; background: var(--accent-soft); color: var(--accent); }
.chat-log { flex: 1; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 12px; max-height: 58vh; }
.empty-hint { color: var(--muted); font-size: 14px; }
.chip { background: var(--accent-soft); color: var(--accent); padding: 5px 10px; border-radius: 999px; font-size: 12px; margin: 2px 4px; }
.msg { max-width: 92%; border-radius: 10px; padding: 10px 12px; white-space: pre-wrap; word-break: break-word; }
.msg.user { align-self: flex-end; background: #e8f1ff; }
.msg.assistant { align-self: flex-start; background: #f7f9fb; border: 1px solid var(--line); }
.msg-meta { font-size: 11px; color: var(--muted); margin-bottom: 4px; }
.msg-body { font-size: 14px; line-height: 1.6; }
.composer { display: flex; gap: 10px; padding: 12px 16px; border-top: 1px solid var(--line); align-items: flex-end; }
.composer textarea { resize: vertical; min-height: 48px; }
.status-row { display: flex; justify-content: space-between; gap: 10px; padding: 0 16px 12px; font-size: 12px; }
.side { display: flex; flex-direction: column; gap: 16px; }
.panel { padding: 14px 16px; }
.panel p { font-size: 13px; line-height: 1.5; }
.muted { color: var(--muted); }
.small { font-size: 12px; }
.inline-form { display: flex; gap: 8px; }
.inline-form input { flex: 1; }
.hidden { display: none !important; }
label { font-size: 12px; color: var(--muted); }
.check { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
.check input { width: auto; }
.profile-list { display: flex; flex-direction: column; gap: 10px; margin: 10px 0; }
.profile-card { border: 1px solid var(--line); border-radius: 10px; padding: 10px; }
.profile-card .meta { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; color: var(--muted); }
.profile-card .value { margin: 6px 0; font-size: 14px; white-space: pre-wrap; }
.profile-card .excerpt { font-size: 12px; color: var(--muted); border-left: 3px solid var(--line); padding-left: 8px; margin: 6px 0; }
.profile-card .actions { display: flex; gap: 6px; }
.tag { padding: 2px 7px; border-radius: 999px; background: #eef2f7; }
.tag.draft { background: #fff1d6; color: var(--warn); }
.tag.active { background: var(--accent-soft); color: var(--accent); }
.tag.rejected { background: #fbe7e7; color: var(--danger); }
.export-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 8px; }
.export-row input[type="text"] { flex: 1; min-width: 120px; }
.preview { background: #0f1b19; color: #d9f2ea; border-radius: 10px; padding: 12px; overflow: auto; max-height: 260px; font-size: 12px; white-space: pre-wrap; word-break: break-word; }
.evidence-list { display: flex; flex-direction: column; gap: 8px; }
.evidence-card { border: 1px dashed var(--line); border-radius: 10px; padding: 10px; font-size: 12px; }
.evidence-card strong { font-size: 13px; }
.approval { position: fixed; inset: 0; background: rgba(10, 20, 18, .55); display: grid; place-items: center; padding: 16px; z-index: 20; }
.approval-card { background: #fff; border-radius: 14px; max-width: 620px; width: 100%; padding: 20px; }
.approval-card h2 { margin-top: 0; }
.approval-card dl { display: grid; grid-template-columns: 70px 1fr; gap: 6px 10px; font-size: 13px; }
.approval-card dt { color: var(--muted); }
.approval-card dd { margin: 0; word-break: break-all; }
.approval-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0,0,0,0); border: 0; }
`;

const APP_JS = `const state = {
  mode: "guest",
  token: "",
  tokenValid: false,
  sessionId: newSessionId(),
  workspaces: [],
  pendingApproval: null,
  busy: false,
  abortController: null
};

const TOKEN_KEY = "savalet.owner_token";

function newSessionId() {
  const random = Math.random().toString(36).slice(2, 10);
  return "web_" + Date.now().toString(36) + "_" + random;
}

function byId(id) {
  return document.getElementById(id);
}

function appendNotice(text, className) {
  const box = byId("evidence-list");
  if (!box) return;
  const para = document.createElement("p");
  para.className = className || "muted";
  para.textContent = text;
  box.appendChild(para);
}

function addMessage(role, text) {
  const log = byId("chat-log");
  if (!log) return null;
  const wrap = document.createElement("div");
  wrap.className = "msg " + role;
  const meta = document.createElement("div");
  meta.className = "msg-meta";
  meta.textContent = role === "user" ? "你" : "Savalet";
  const body = document.createElement("div");
  body.className = "msg-body";
  body.textContent = text || "";
  wrap.appendChild(meta);
  wrap.appendChild(body);
  log.appendChild(wrap);
  log.scrollTop = log.scrollHeight;
  return body;
}

function setBusy(busy) {
  state.busy = busy;
  const send = byId("send");
  if (send) send.disabled = busy;
  const stop = byId("stop-send");
  if (stop) stop.classList.toggle("hidden", !busy);
  const input = byId("chat-input");
  if (input) input.disabled = busy;
}

function setConnection(text) {
  const conn = byId("conn");
  if (conn) conn.textContent = text;
}

function setRoute(route) {
  const badge = byId("route-badge");
  if (badge) badge.textContent = route || "待提问";
}

function setUsage(usage) {
  const target = byId("usage");
  if (!target) return;
  if (!usage || typeof usage !== "object") {
    target.textContent = "Token：- · 耗时：-";
    return;
  }
  const input = Number(usage.input_tokens || 0);
  const output = Number(usage.output_tokens || 0);
  const latency = Number(usage.latency_ms || 0);
  target.textContent = "Token：" + (input + output) + " · 耗时：" + latency + " ms · 模型调用：" + Number(usage.model_calls || 0);
}

function renderEvidence(ids, route) {
  const box = byId("evidence-list");
  if (!box) return;
  box.textContent = "";
  if (!Array.isArray(ids) || ids.length === 0) {
    const none = document.createElement("p");
    none.className = "muted";
    none.textContent = "本次回答没有引用证据。";
    box.appendChild(none);
    return;
  }
  ids.forEach(function(id) {
    const card = document.createElement("div");
    card.className = "evidence-card";
    const title = document.createElement("strong");
    title.textContent = String(id);
    const meta = document.createElement("div");
    meta.className = "muted";
    meta.textContent = "路由：" + (route || "-") + " · 仅显示已通过终审的 evidence_id";
    card.appendChild(title);
    card.appendChild(meta);
    box.appendChild(card);
  });
}

function saveToken(token) {
  state.token = token;
  try {
    if (token) sessionStorage.setItem(TOKEN_KEY, token);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch (error) {
    /* 浏览器禁用 sessionStorage 时仍允许当前页面内使用。 */
  }
  updateAuthUi();
}

function loadToken() {
  try {
    return sessionStorage.getItem(TOKEN_KEY) || "";
  } catch (error) {
    return "";
  }
}

function updateAuthUi() {
  const authState = byId("auth-state");
  const workspaceWrap = byId("workspace-wrap");
  if (!authState || !workspaceWrap) return;
  if (state.token) {
    authState.textContent = state.tokenValid
      ? "Token 校验通过：已加载 " + state.workspaces.length + " 个受控工作区。"
      : "已提供 Token：主人管理请求将附带 Authorization 头，由服务端校验。";
    workspaceWrap.classList.remove("hidden");
  } else {
    state.tokenValid = false;
    authState.textContent = "未提供 Token：所有请求按公开访客处理。";
    workspaceWrap.classList.add("hidden");
  }
}

function setMode(mode) {
  state.mode = mode === "owner" ? "owner" : "guest";
  const guestBtn = byId("mode-guest");
  const ownerBtn = byId("mode-owner");
  const banner = byId("owner-banner");
  if (guestBtn) guestBtn.classList.toggle("active", state.mode === "guest");
  if (ownerBtn) ownerBtn.classList.toggle("active", state.mode === "owner");
  if (banner) banner.classList.toggle("hidden", state.mode !== "owner");
  if (state.mode === "owner") {
    loadWorkspaces();
    refreshProfile();
  } else {
    refreshProfile();
  }
}

function authHeaders() {
  const headers = { "Content-Type": "application/json" };
  if (state.token) headers.Authorization = "Bearer " + state.token;
  return headers;
}

function chatHeaders() {
  const headers = { "Content-Type": "application/json" };
  if (state.mode === "owner" && state.token) {
    headers.Authorization = "Bearer " + state.token;
  }
  return headers;
}

async function adminFetch(path, options) {
  if (!state.token) {
    return { ok: false, status: 401, data: { error: "AUTH_REQUIRED" } };
  }
  const init = Object.assign({ method: "GET" }, options || {});
  init.headers = authHeaders();
  const response = await fetch(path, init);
  let data = null;
  try {
    data = await response.json();
  } catch (error) {
    data = null;
  }
  return { ok: response.ok, status: response.status, data: data };
}

async function loadWorkspaces() {
  const select = byId("workspace-select");
  const authState = byId("auth-state");
  if (!state.token) return;
  const result = await adminFetch("/api/admin/workspaces");
  if (!result.ok || !result.data || !Array.isArray(result.data.workspaces)) {
    state.tokenValid = false;
    if (select) {
      select.textContent = "";
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "无法读取工作区（检查 Token 或本机回环限制）";
      select.appendChild(option);
    }
    if (authState) {
      authState.textContent = "Token 校验未通过或非本机直连（HTTP " + result.status + "）：请求将按公开访客处理。";
    }
    return;
  }
  state.tokenValid = true;
  state.workspaces = result.data.workspaces;
  if (select) {
    select.textContent = "";
    state.workspaces.forEach(function(workspace) {
      const option = document.createElement("option");
      option.value = workspace.id;
      option.textContent = workspace.name + "（" + workspace.id + " · " + workspace.visibility + "）";
      select.appendChild(option);
    });
  }
  updateAuthUi();
}

async function scanSelectedWorkspace() {
  const status = byId("scan-status");
  if (!state.token) {
    if (status) status.textContent = "需要主人 Token";
    return;
  }
  const workspaceId = selectedWorkspace();
  if (status) status.textContent = "正在扫描索引…";
  const result = await adminFetch("/api/admin/scan", {
    method: "POST",
    body: JSON.stringify(workspaceId ? { workspace_id: workspaceId, mode: "incremental" } : { mode: "incremental" })
  });
  if (!result.ok || !result.data || !Array.isArray(result.data.results)) {
    if (status) status.textContent = "扫描失败（" + (result.data && result.data.error ? result.data.error : result.status) + "）";
    return;
  }
  const totalFiles = result.data.results.reduce(function(sum, item) {
    return sum + Number(item.scanned_files || 0);
  }, 0);
  const totalChanges = result.data.results.reduce(function(sum, item) {
    return sum + Number(item.changes_count || 0);
  }, 0);
  if (status) status.textContent = "扫描完成：" + totalFiles + " 文件，" + totalChanges + " 条变更";
}

function resetSession() {
  if (state.abortController) {
    state.abortController.abort();
    state.abortController = null;
  }
  state.sessionId = newSessionId();
  hideApproval();
  const log = byId("chat-log");
  if (log) {
    log.textContent = "";
    const tip = document.createElement("div");
    tip.className = "empty-hint";
    const p = document.createElement("p");
    p.textContent = "已开启新会话（" + state.sessionId + "）。";
    tip.appendChild(p);
    log.appendChild(tip);
  }
  setRoute("待提问");
  setUsage(null);
  renderEvidence([], "-");
  checkHealth();
}

function selectedWorkspace() {
  const select = byId("workspace-select");
  return select && select.value ? select.value : undefined;
}

async function sendChat(message) {
  if (!message || state.busy) return;
  addMessage("user", message);
  const assistant = addMessage("assistant", "");
  if (!assistant) return;
  setBusy(true);
  setConnection("正在处理…");
  setRoute("…");
  setUsage(null);

  const body = {
    message: message,
    session_id: state.sessionId,
    page_url: location.origin + location.pathname
  };
  const workspaceId = selectedWorkspace();
  if (state.mode === "owner" && workspaceId) body.workspace_id = workspaceId;

  const controller = new AbortController();
  state.abortController = controller;
  try {
    const response = await fetch("/api/chat/stream", {
      method: "POST",
      headers: chatHeaders(),
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!response.ok) {
      let errData = null;
      try {
        errData = await response.json();
      } catch (e) {
        errData = null;
      }
      const code = errData && errData.error ? errData.error : response.status;
      if (response.status === 429 && errData && errData.retry_after_ms) {
        assistant.textContent = "请求过于频繁（" + code + "），请约 " + Math.ceil(Number(errData.retry_after_ms) / 1000) + " 秒后重试。";
      } else {
        assistant.textContent = "请求被拒绝：" + response.status + "（" + code + "）";
      }
      setConnection("请求失败");
      return;
    }
    if (!response.body) {
      assistant.textContent = "当前浏览器不支持流式响应。";
      return;
    }
    const handlers = {
      start: function(payload) {
        const serverRole = payload.role || "-";
        setConnection("已连接 · 服务端身份：" + serverRole + " · 请求 " + (payload.request_id || "-"));
        if (state.mode === "owner" && serverRole !== "owner") {
          assistant.textContent = "提示：主人 Token 未通过服务端校验，本次已降级为公开访客只读会话。\\n\\n";
        }
      },
      delta: function(payload) {
        assistant.textContent += payload.text || "";
        const log = byId("chat-log");
        if (log) log.scrollTop = log.scrollHeight;
      },
      approval: function(payload) {
        state.pendingApproval = payload;
        showApproval(payload);
      },
      done: function(payload) {
        const answer = payload.answer || payload;
        if (answer && typeof answer.text === "string") assistant.textContent = answer.text;
        setRoute(answer.route || "-");
        setUsage(answer.usage || null);
        renderEvidence(answer.evidence_ids || [], answer.route);
        if (Array.isArray(answer.warnings) && answer.warnings.length > 0) {
          assistant.textContent += "\\n\\n提示：" + answer.warnings.join("，");
        }
        setConnection("完成");
      },
      error: function(payload) {
        assistant.textContent = "处理失败：" + (payload.reason_code || "INTERNAL_ERROR");
        setConnection("处理失败");
      }
    };
    await readSse(response, handlers);
  } catch (error) {
    if (error && error.name === "AbortError") {
      assistant.textContent = (assistant.textContent ? assistant.textContent + "\\n\\n" : "") + "（已停止本次生成）";
      setConnection("已停止");
    } else {
      assistant.textContent = "网络错误：无法连接 Savalet 服务。";
      setConnection("网络错误");
    }
  } finally {
    if (state.abortController === controller) {
      state.abortController = null;
    }
    setBusy(false);
  }
}

async function readSse(response, handlers) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let index = buffer.indexOf("\\n\\n");
    while (index >= 0) {
      dispatchSseBlock(buffer.slice(0, index), handlers);
      buffer = buffer.slice(index + 2);
      index = buffer.indexOf("\\n\\n");
    }
  }
  if (buffer.trim().length > 0) dispatchSseBlock(buffer, handlers);
}

function dispatchSseBlock(block, handlers) {
  let event = "message";
  const data = [];
  block.split(/\\r?\\n/).forEach(function(line) {
    if (line.indexOf("event:") === 0) event = line.slice(6).trim();
    else if (line.indexOf("data:") === 0) data.push(line.slice(5).replace(/^ /, ""));
  });
  if (data.length === 0) return;
  let payload = null;
  try {
    payload = JSON.parse(data.join("\\n"));
  } catch (error) {
    return;
  }
  const handler = handlers[event];
  if (typeof handler === "function") handler(payload);
}

function showApproval(payload) {
  const dialog = byId("approval");
  if (!dialog || !payload) return;
  const args = payload.arguments || {};
  byId("approval-tool").textContent = payload.tool_name || "local_notes.write";
  byId("approval-path").textContent = String(args.rel_path || "-");
  byId("approval-mode").textContent = String(args.mode || "create");
  byId("approval-content").textContent = String(args.content || "");
  byId("approval-status").textContent = state.token
    ? "确认后将调用主人管理接口；服务端会再次执行 checkPath 校验。"
    : "未提供主人 Token，无法确认写入。";
  byId("approval-confirm").disabled = !state.token || state.mode !== "owner";
  dialog.classList.remove("hidden");
}

function hideApproval() {
  const dialog = byId("approval");
  if (dialog) dialog.classList.add("hidden");
  state.pendingApproval = null;
}

async function confirmApproval() {
  const pending = state.pendingApproval;
  if (!pending) return;
  if (state.mode !== "owner") {
    const status = byId("approval-status");
    if (status) status.textContent = "公开访客视图不能确认写入；请切换到本地主人工作台并完成鉴权。";
    return;
  }
  const args = pending.arguments || {};
  const status = byId("approval-status");
  const button = byId("approval-confirm");
  if (button) button.disabled = true;
  if (status) status.textContent = "正在提交确认…";
  const result = await adminFetch("/api/admin/notes/confirm", {
    method: "POST",
    body: JSON.stringify({
      workspace_id: args.workspace_id,
      rel_path: args.rel_path,
      content: args.content,
      mode: args.mode || "create"
    })
  });
  if (result.ok && result.data && result.data.status === "success") {
    addMessage("assistant", "已写入受控笔记：" + result.data.rel_path + "（" + result.data.bytes_written + " 字节）");
    hideApproval();
    return;
  }
  const reason = result.data && result.data.reason_code ? result.data.reason_code : "WRITE_FAILED";
  if (status) status.textContent = "写入被拒绝或失败：" + reason;
  if (button) button.disabled = false;
}

async function refreshProfile() {
  const box = byId("profile-list");
  if (!box) return;
  if (state.mode !== "owner") {
    box.textContent = "";
    const tip = document.createElement("p");
    tip.className = "muted";
    tip.textContent = "公开访客视图不加载局部用户画像；请切换到本地主人工作台。";
    box.appendChild(tip);
    return;
  }
  if (!state.token) {
    box.textContent = "";
    const tip = document.createElement("p");
    tip.className = "muted";
    tip.textContent = "需要主人 Token 才能查看局部用户画像。";
    box.appendChild(tip);
    return;
  }
  const result = await adminFetch("/api/admin/profile");
  if (!result.ok || !result.data) {
    box.textContent = "";
    const fail = document.createElement("p");
    fail.className = "muted";
    fail.textContent = "读取画像失败：" + (result.data && result.data.error ? result.data.error : result.status);
    box.appendChild(fail);
    return;
  }
  const entries = Array.isArray(result.data.entries) ? result.data.entries : [];
  box.textContent = "";
  if (entries.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "暂无画像条目。";
    box.appendChild(empty);
    return;
  }
  entries.forEach(function(entry) {
    const card = document.createElement("div");
    card.className = "profile-card";

    const meta = document.createElement("div");
    meta.className = "meta";
    const key = document.createElement("span");
    key.textContent = entry.category + " / " + entry.key;
    const status = document.createElement("span");
    status.className = "tag " + entry.status;
    status.textContent = entry.status;
    meta.appendChild(key);
    meta.appendChild(status);

    const value = document.createElement("div");
    value.className = "value";
    value.textContent = entry.value;
    card.appendChild(meta);
    card.appendChild(value);

    if (entry.evidence && entry.evidence.excerpt) {
      const excerpt = document.createElement("div");
      excerpt.className = "excerpt";
      excerpt.textContent = "来源：" + (entry.evidence.source_session_id || "-") + " · " + entry.evidence.excerpt;
      card.appendChild(excerpt);
    }

    const actions = document.createElement("div");
    actions.className = "actions";
    const scopeTag = document.createElement("span");
    scopeTag.className = "tag";
    scopeTag.textContent = entry.scope;
    actions.appendChild(scopeTag);
    if (entry.status === "draft") {
      const confirm = document.createElement("button");
      confirm.type = "button";
      confirm.textContent = "确认";
      confirm.addEventListener("click", function() {
        reviewEntry(entry.entry_id, "confirm");
      });
      const reject = document.createElement("button");
      reject.type = "button";
      reject.className = "ghost";
      reject.textContent = "驳回";
      reject.addEventListener("click", function() {
        reviewEntry(entry.entry_id, "reject");
      });
      actions.appendChild(confirm);
      actions.appendChild(reject);
    }
    card.appendChild(actions);
    box.appendChild(card);
  });
}

async function reviewEntry(entryId, action) {
  const path = action === "confirm" ? "/api/admin/profile/confirm" : "/api/admin/profile/reject";
  const result = await adminFetch(path, {
    method: "POST",
    body: JSON.stringify({ entry_id: entryId })
  });
  if (!result.ok) {
    addMessage("assistant", "画像审核失败：" + (result.data && result.data.error ? result.data.error : result.status));
  }
  await refreshProfile();
}

async function previewExport(format) {
  const box = byId("export-preview");
  if (!box) return;
  box.classList.remove("hidden");
  if (state.mode !== "owner") {
    box.textContent = "公开访客视图不能导出局部用户画像；请切换到本地主人工作台。";
    return;
  }
  if (!state.token) {
    box.textContent = "需要主人 Token 才能导出画像。";
    return;
  }
  const scopeInput = byId("export-scope");
  const scope = scopeInput && scopeInput.value.trim() ? scopeInput.value.trim() : "";
  const includeDrafts = byId("include-drafts") && byId("include-drafts").checked;
  const query = new URLSearchParams();
  if (scope) query.set("scope", scope);
  query.set("include_drafts", includeDrafts ? "true" : "false");
  const result = await adminFetch("/api/admin/profile/export?" + query.toString());
  if (!result.ok || !result.data) {
    box.textContent = "导出失败：" + (result.data && result.data.error ? result.data.error : result.status);
    return;
  }
  if (format === "md") {
    box.textContent = String(result.data.markdown_snippet || "");
  } else {
    box.textContent = JSON.stringify(result.data, null, 2);
  }
}

function connectEvents() {
  const form = byId("chat-form");
  if (form) {
    form.addEventListener("submit", function(event) {
      event.preventDefault();
      const input = byId("chat-input");
      if (!input) return;
      const message = input.value.trim();
      if (!message) return;
      input.value = "";
      sendChat(message);
    });
  }
  const chatInput = byId("chat-input");
  if (chatInput) {
    chatInput.addEventListener("keydown", function(event) {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        if (form) form.requestSubmit();
      }
    });
  }
  const stopBtn = byId("stop-send");
  if (stopBtn) {
    stopBtn.addEventListener("click", function() {
      if (state.abortController) state.abortController.abort();
    });
  }
  const newSessionBtn = byId("new-session");
  if (newSessionBtn) {
    newSessionBtn.addEventListener("click", resetSession);
  }
  const scanBtn = byId("scan-workspace");
  if (scanBtn) {
    scanBtn.addEventListener("click", scanSelectedWorkspace);
  }
  document.querySelectorAll("[data-question]").forEach(function(button) {
    button.addEventListener("click", function() {
      const question = button.getAttribute("data-question");
      if (question) sendChat(question);
    });
  });
  const guestBtn = byId("mode-guest");
  const ownerBtn = byId("mode-owner");
  if (guestBtn) guestBtn.addEventListener("click", function() { setMode("guest"); });
  if (ownerBtn) ownerBtn.addEventListener("click", function() { setMode("owner"); });

  const save = byId("save-token");
  if (save) save.addEventListener("click", function() {
    const input = byId("owner-token");
    const token = input ? input.value.trim() : "";
    saveToken(token);
    if (token) {
      loadWorkspaces();
      refreshProfile();
    }
  });
  const clear = byId("clear-token");
  if (clear) clear.addEventListener("click", function() {
    saveToken("");
    const input = byId("owner-token");
    if (input) input.value = "";
    refreshProfile();
  });
  const refresh = byId("refresh-profile");
  if (refresh) refresh.addEventListener("click", refreshProfile);
  const exportJson = byId("export-json");
  if (exportJson) exportJson.addEventListener("click", function() { previewExport("json"); });
  const exportMd = byId("export-md");
  if (exportMd) exportMd.addEventListener("click", function() { previewExport("md"); });
  const cancel = byId("approval-cancel");
  if (cancel) cancel.addEventListener("click", function() {
    addMessage("assistant", "已取消写入，未落盘。");
    hideApproval();
  });
  const confirm = byId("approval-confirm");
  if (confirm) confirm.addEventListener("click", confirmApproval);
}

async function checkHealth() {
  try {
    const response = await fetch("/health", { headers: { Accept: "application/json" } });
    if (!response.ok) {
      setConnection("服务异常 " + response.status);
      return;
    }
    const data = await response.json();
    const ipcText = data.ipc && data.ipc.ok ? "数据面正常" : "数据面离线";
    const llmText = data.llm && data.llm.configured
      ? "LLM(" + (data.llm.fast_model || "已配置") + ")"
      : "LLM未配置Key";
    setConnection("服务在线 · " + ipcText + " · " + llmText);
  } catch (error) {
    setConnection("无法连接服务");
  }
}

const initialToken = loadToken();
state.token = initialToken;
const tokenInput = byId("owner-token");
if (tokenInput) tokenInput.value = initialToken;
connectEvents();
updateAuthUi();
if (initialToken) {
  loadWorkspaces();
}
checkHealth();
`;

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#1f8f78"/><text x="16" y="22" font-family="Segoe UI, sans-serif" font-size="18" font-weight="700" text-anchor="middle" fill="#eaf5f2">S</text></svg>
`;

export const WEB_CONSOLE_ASSETS: ReadonlyMap<string, WebConsoleAsset> = new Map(
  [
    { path: "/", content_type: "text/html; charset=utf-8", body: INDEX_HTML },
    { path: "/index.html", content_type: "text/html; charset=utf-8", body: INDEX_HTML },
    { path: "/app.js", content_type: "text/javascript; charset=utf-8", body: APP_JS },
    { path: "/console.css", content_type: "text/css; charset=utf-8", body: CONSOLE_CSS },
    { path: "/favicon.svg", content_type: "image/svg+xml", body: FAVICON_SVG },
  ].map((asset) => [asset.path, Object.freeze({ ...asset })]),
);

/**
 * 按精确白名单返回静态资源，拒绝 URL 解码后的 `..`、反斜杠与控制字符。
 * 不读取文件系统，因此不存在目录穿越风险。
 */
export function getWebConsoleAsset(requestPath: string): WebConsoleAsset | null {
  if (typeof requestPath !== "string") return null;
  let decoded = requestPath;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return null;
  }
  if (
    decoded.length === 0 ||
    decoded.length > 200 ||
    /[\u0000-\u001f\u007f]/.test(decoded) ||
    decoded.includes("..") ||
    decoded.includes("\\")
  ) {
    return null;
  }
  const normalized = decoded.startsWith("/") ? decoded : `/${decoded}`;
  return WEB_CONSOLE_ASSETS.get(normalized) ?? null;
}

export function listWebConsoleAssets(): WebConsoleAsset[] {
  return [...WEB_CONSOLE_ASSETS.values()].map((asset) => ({ ...asset }));
}
