#!/usr/bin/env node
/**
 * Savalet 本机一体化启动器。
 *
 * 按安全依赖顺序拉起三个本机组件，并用 Ctrl+C 统一优雅退出：
 * 1. 回环 Embedding 桥（Node 24 原生 fetch 代理智谱 GLM / OpenAI，仅监听 127.0.0.1，Rust 数据面不持有公网密钥）；
 * 2. Rust 数据面守护进程 savaletd（安全校验、目录编目、混合检索、文件监听）；
 * 3. TypeScript 统一 HTTP/SSE 服务与 Web 控制台（http://127.0.0.1:8787）。
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { boundIpcAddress, isLoopbackHost, watchManagedDaemon } from "./managed-daemon.mjs";
import { join, resolve } from "node:path";
import process from "node:process";
import { createInterface } from "node:readline";
import { enableCompileCache } from "node:module";

// Let V8 reuse compiled modules across desktop launches and extension wakes.
// Node honours NODE_DISABLE_COMPILE_CACHE and reports an unwritable cache without throwing.
if (!process.env.NODE_COMPILE_CACHE) enableCompileCache();
const {
  createEmbeddingBridgeServer,
  createIpcClient,
  createKnowledgeOrgStore,
  createModelRegistryStore,
  embeddingRuntime,
  createRagSettingsStore,
  createSavaletLogger,
  createServerFromConfig,
  DEFAULT_RAG_CHUNKING,
  findConfigPath,
  loadAppConfig,
  loadDotEnvFiles,
  parserFingerprint,
  readOwnerToken,
  redactText,
} = await import("../apps/server/src/index.ts");

const cwd = process.cwd();
const packaged = process.env.SAVALET_PACKAGED_ROOT;
const supervised = process.env.SAVALET_CORE_ATTACHED === "1";
const historyNonce = supervised && process.env.SAVALET_HISTORY_HOST === "1" &&
  /^[0-9a-f]{32}$/.test(process.env.SAVALET_HISTORY_NONCE ?? "") ? process.env.SAVALET_HISTORY_NONCE : undefined;
delete process.env.SAVALET_HISTORY_NONCE;
const desktopParent = !supervised && process.env.SAVALET_DESKTOP_HOST === "1"
  && process.env.SAVALET_DESKTOP_PARENT_PIPE === "1";
// Only accept the dev host's build result, never a value from a project .env.
const desktopDaemon = desktopParent && !packaged && process.env.SAVALET_DESKTOP_DEV_DAEMON;
delete process.env.SAVALET_DESKTOP_DEV_DAEMON;
const reused = process.env.SAVALET_CORE_ENDPOINT?.trim();
const attached = supervised || Boolean(reused);
const attachedEndpoint = reused || process.env.SAVALET_IPC_ENDPOINT;

// The core owns stdin. Keep an active stream alive and stop on parent exit.
function manageExtension(server, port) {
  const seconds = Number(process.env.SAVALET_CORE_IDLE_SECONDS || 300);
  const idleMs = Number.isFinite(seconds) ? Math.min(86400, Math.max(2, seconds)) * 1000 : 300000;
  let timer;
  let active = 0;
  const reset = () => {
    clearTimeout(timer);
    if (!active) timer = setTimeout(() => {
      if (!appServer.canSleep()) reset();
      else {
        if (historyNonce) console.log("SAVALET_HISTORY_SLEEP " + historyNonce);
        void shutdown();
      }
    }, idleMs);
  };
  server.prependListener("request", (req, res) => {
    // Polling from the progress ring should not extend the supervised
    // service's idle lease.
    if (req.method === "GET" && req.url === "/api/admin/background-tasks") return;
    active++;
    clearTimeout(timer);
    res.once("close", () => { active--; reset(); });
  });
  const parent = createInterface({ input: process.stdin });
  parent.on("line", line => {
    if (line === "wake") reset();
    if (historyNonce && /^history [a-z-]{1,40}$/.test(line)) {
      reset();
      appServer.historyChanged(line.slice(8));
    }
  });
  parent.once("close", () => void shutdown());
  reset();
  console.log(`SAVALET_EXTENSION_READY ${port}`);
}

async function listenLocal(listen, { host, port, defaultPort, local, label }) {
  try {
    return await listen(port, host);
  } catch (error) {
    if (process.platform !== "win32" || !local || !isLoopbackHost(host) ||
        port !== defaultPort || error?.code !== "EACCES") {
      throw error;
    }
    const address = await listen(0, host);
    console.warn(`[launcher] Windows 拒绝绑定${label}端口 ${port}，已改用回环端口 ${address.port}`);
    return address;
  }
}

function resolveSavaletdBinary(savaletLogger) {
  const exe = process.platform === "win32" ? "savaletd.exe" : "savaletd";
  if (packaged) return { command: join(packaged, exe), prefixArgs: [] };
  if (desktopDaemon) return { command: desktopDaemon, prefixArgs: [] };
  const preferred = process.env.SAVALET_DAEMON_PROFILE;
  const explicitProfile = preferred === "release" || preferred === "debug" ? preferred : null;
  const profiles = explicitProfile ? [explicitProfile] : ["release", "debug"];
  let selected;
  for (const profile of profiles) {
    const candidate = resolve(cwd, "target", profile, exe);
    const stat = statSync(candidate, { throwIfNoEntry: false });
    if (stat?.isFile() && (!selected || stat.mtimeMs > selected.stat.mtimeMs)) {
      selected = { candidate, stat };
    }
  }
  if (selected) {
    const mtime = selected.stat.mtime.toISOString();
    console.log(`[savaletd] 使用本地二进制文件 (mtime ${mtime})`);
    savaletLogger.info("launcher", "daemon_binary", "已选择 savaletd 二进制文件", {
      mtime,
    });
    return { command: selected.candidate, prefixArgs: [] };
  }
  const profileArgs = explicitProfile === "release" ? ["--release"] : [];
  return { command: "cargo", prefixArgs: ["run", "--offline", ...profileArgs, "-p", "savaletd", "--"] };
}

// A new database is scanned before IPC is ready. Pass the same index.configure
// fields as the server, without giving the daemon access to private TS stores.
function startupIndexSettings(config, dataDir, ragSettings) {
  const orgPath = process.env.SAVALET_KNOWLEDGE_ORG_PATH?.trim();
  const org = createKnowledgeOrgStore({
    file_path: orgPath ? resolve(cwd, orgPath) : join(dataDir, "knowledge-org.json"),
  });
  org.syncWithWorkspaces(config.workspaces, { persist: false });
  const { chunking, workspace_overrides } = ragSettings.buildIndexConfigureParams(
    config.workspaces, org.list().partitions,
  );
  const customChunks = Object.entries(DEFAULT_RAG_CHUNKING).some(([key, value]) => chunking[key] !== value);
  const overrides = workspace_overrides
    .filter(row => row.embed_enabled === false || row.chunking)
    .map(row => ({
      workspace_id: row.workspace_id,
      ...(row.embed_enabled === false ? { embed_enabled: false } : {}),
      ...(row.chunking ? { chunking: row.chunking } : {}),
    }));
  if (!customChunks && overrides.length === 0) return null;
  return { ...(customChunks ? { chunking } : {}), workspace_overrides: overrides };
}

function startSavaletd(config, configPath, savaletLogger, embedding, initialIndex) {
  return new Promise((resolveReady, rejectReady) => {
    const bin = resolveSavaletdBinary(savaletLogger);
    const ipcPort = new URL(config.ipc.endpoint).port || "8788";
    const args = [...bin.prefixArgs];
    if (packaged) args.push("--policy", join(packaged, "config", "policy.default.yaml"));
    if (configPath) args.push("--config", configPath);
    args.push("--port", ipcPort);
    if (initialIndex) args.push("--index-stdin");

    // Keep OS/build settings. Only the control plane needs model, search, parser and desktop credentials.
    const privateNames = new Set([config.llm.api_key_env, config.embedding.api_key_env,
      config.local_admin.owner_token_env, config.document_parser.mineru_api_key_env,
      config.web_tools.search_api_key_env].filter(Boolean).map(name => name.toUpperCase()));
    const allowed = new Set(["SAVALET_IPC_TOKEN", "SAVALET_PARSE_BRIDGE_ENDPOINT",
      "SAVALET_DOCUMENT_PARSER_FINGERPRINT", "SAVALET_MAX_EMBED_FILE_BYTES", "SAVALET_MAX_EMBED_CHUNKS_PER_FILE"]);
    const daemonEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => {
      const key = name.toUpperCase();
      if (key === "SAVALET_IPC_TOKEN") return true;
      return !privateNames.has(key) && (!key.startsWith("SAVALET_") || allowed.has(key));
    }));
    daemonEnv.SAVALET_EMBED_RUNTIME = JSON.stringify(embedding);
    if (bridge?.endpoint) {
      daemonEnv.SAVALET_EMBED_BRIDGE_ENDPOINT = bridge.endpoint;
      daemonEnv.SAVALET_EMBED_PARTIAL_V1 = partialBatchToken;
    }
    if (config.deployment.mode === "local") {
      daemonEnv.SAVALET_LOCAL_IPC_PORT_FALLBACK = "1";
    }

    const child = spawn(bin.command, args, {
      cwd,
      env: daemonEnv,
      windowsHide: true,
      detached: process.platform !== "win32" && !desktopParent,
      stdio: [initialIndex ? "pipe" : "ignore", "pipe", "pipe"],
    });
    daemonChild = child;
    daemonClosed = new Promise((resolveClosed) => child.once("close", resolveClosed));
    daemonWatch = watchManagedDaemon(child, () => {
      const message = "本机数据服务意外退出，工作台仍保持打开。请先保存工作，再重启 Savalet 恢复知识库服务。";
      console.error(message);
      savaletLogger.error("launcher", "daemon_disconnected", message);
    });

    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        rejectReady(new Error("等待 savaletd 启动超时（60s）"));
      }
    }, 60_000);

    let lastError = "";
    let lastStderr = "";
    if (initialIndex) {
      // Use a private pipe rather than putting per-directory settings in the command line.
      child.stdin.on("error", error => { lastStderr = `发送初始索引设置失败：${error.message}`; });
      child.stdin.end(JSON.stringify(initialIndex));
    }
    const readyPrefix = "savaletd listening on ";
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
      if (line.startsWith(readyPrefix)) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveReady(line.slice(readyPrefix.length));
      } else if (line.trim().length > 0) {
        const text = redactText(line.trim());
        console.log(`[savaletd] ${text}`);
        savaletLogger.info("savaletd", "stdout", text);
      }
    });

    createInterface({ input: child.stderr, crlfDelay: Infinity }).on("line", (line) => {
      const trimmed = redactText(line.trim());
      if (trimmed.length === 0) return;
      lastStderr = trimmed;
      const isError = /(^savaletd: |失败|异常|error|panic)/i.test(trimmed);
      const isWarn = /(跳过|降级|warn|超时)/i.test(trimmed);
      if (isError) lastError = trimmed;
      console.error(`[savaletd] ${trimmed}`);
      savaletLogger.record({
        level: isError ? "error" : isWarn ? "warn" : "info",
        source: "savaletd",
        event: "daemon_log",
        message: trimmed,
      });
    });

    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectReady(err);
      }
    });

    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        const detail = lastError.includes("未知参数: --index-stdin")
          ? "数据服务版本过旧，无法在首次扫描前应用分区设置。请更新 Savalet 或运行 cargo build --release -p savaletd。"
          : lastError || lastStderr;
        rejectReady(new Error(detail || `savaletd 提前退出（exit=${code ?? "null"}）`));
      }
    });
  });
}

let daemonChild = null;
let daemonClosed = null;
let daemonWatch = null;
let appServer = null;
let bridge = null;
// Only this launcher's own embedding bridge and its child share the capability.
const partialBatchToken = randomBytes(32).toString("hex");
let savaletLogger;
let startupStage = "读取本地配置";
let shutdownPromise = null;
let shutdownCode = 0;

async function stopDaemon() {
  daemonWatch?.stop();
  const child = daemonChild;
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) {
    await daemonClosed;
    return;
  }

  if (process.platform === "win32") {
    // Cargo can be the direct child when no binary has been built yet.
    await new Promise((done) => {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.once("error", done);
      killer.once("close", done);
    });
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  } else {
    const signalGroup = (signal) => {
      try {
        // The desktop owns the process group. Never signal the host or the user’s terminal.
        process.kill(desktopParent ? child.pid : -child.pid, signal);
      } catch (err) {
        if (err.code !== "ESRCH") throw err;
      }
    };
    signalGroup("SIGTERM");
    const escalation = setTimeout(() => signalGroup("SIGKILL"), 2000);
    await daemonClosed.finally(() => clearTimeout(escalation));
    return;
  }
  await daemonClosed;
}

function shutdown(exitCode = 0) {
  shutdownCode = Math.max(shutdownCode, exitCode);
  shutdownPromise ??= (async () => {
    console.log("\n正在停止 Savalet 服务…");
    await Promise.allSettled([stopDaemon(), appServer?.close(), bridge?.close()]);
    process.exit(shutdownCode);
  })();
  return shutdownPromise;
}

process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());

if (desktopParent) {
  // An open pipe costs no timers. EOF also covers a crashed host.
  process.stdin.once("end", () => void shutdown());
  process.stdin.once("error", () => void shutdown(1));
  process.stdin.resume();
  // The host's startup log reader may already be gone on abnormal exit.
  process.stderr.on("error", () => void shutdown(1));
  process.stdout.on("error", () => void shutdown(1));
}

async function startLocal() {
  loadDotEnvFiles(cwd, process.env);
  // A desktop sidecar can share an existing Rust core. Only a launcher started
  // by the core itself follows the idle timer and parent pipe.
  if (attached) {
    if (!process.env.SAVALET_IPC_TOKEN) throw new Error("连接核心需要独立的 SAVALET_IPC_TOKEN");
    process.env.SAVALET_CORE_ATTACHED = "1";
    process.env.SAVALET_IPC_ENDPOINT = attachedEndpoint;
    for (const key of ["SAVALET_SESSIONS_DIR", "SAVALET_PROFILE_USER_PATH", "SAVALET_MODELS_PATH",
      "SAVALET_KNOWLEDGE_ORG_PATH", "SAVALET_RAG_SETTINGS_PATH"]) {
      if (process.env[key]?.trim()) throw new Error(`核心模式统一使用 storage.data_dir，请移除 ${key}`);
    }
  } else {
    delete process.env.SAVALET_CORE_ATTACHED;
  }
  delete process.env.SAVALET_CORE_TOKEN;
  process.env.SAVALET_IPC_TOKEN ||= randomBytes(32).toString("base64url");

  let loaded = loadAppConfig({ cwd, env: process.env });
  if (!attached && loaded.config.deployment.mode === "local") {
    const { activateTransfer } = await import("../apps/server/src/data-transfer.ts");
    const { persistLocalWorkspacesDetailed } = await import("../apps/server/src/server.ts");
    const dataDir = resolve(cwd, loaded.config.storage.data_dir);
    const source = loaded.source_path;
    const target = source && !source.endsWith(".example.yaml") ? source : join(cwd, "config", "savalet.local.yaml");
    startupStage = "恢复本机数据";
    let workspacesChanged = false;
    activateTransfer({ cwd, dataDir, workspaces: loaded.config.workspaces }, roots => {
      if (persistLocalWorkspacesDetailed(target, roots) !== "persisted") throw new Error("无法保存知识库目录。");
      workspacesChanged = true;
    });
    if (workspacesChanged) loaded = loadAppConfig({ cwd, env: process.env });
  }
  const config = loaded.config;
  const configPath = loaded.source_path ?? findConfigPath({ cwd, env: process.env });
  const local = config.deployment.mode === "local";
  if (attached && (!local || !attachedEndpoint || attachedEndpoint !== config.ipc.endpoint ||
      !isLoopbackHost(new URL(attachedEndpoint).hostname))) {
    throw new Error("工作台扩展只能连接本机核心");
  }
  const dataDir = resolve(cwd, config.storage.data_dir);
  if (attached) {
    startupStage = "连接本机常驻核心";
    const { createCoreClient } = await import("../packages/contracts/src/core.ts");
    const core = createCoreClient(attachedEndpoint, process.env.SAVALET_IPC_TOKEN);
    if (!configPath) throw new Error("缺少常驻核心的配置路径");
    try {
      const reply = await core.attach({ config_path: resolve(cwd, configPath), data_dir: dataDir,
        sqlite_path: resolve(cwd, config.storage.sqlite_path), supervised });
      if (reply.attached !== true) throw new Error("无效的核心响应");
    } catch (error) {
      if (error.message === "WORKBENCH_MODE_CONFLICT") throw new Error("桌面端复用核心时，请移除 --workbench 参数");
      if (error.message === "CORE_STORAGE_MISMATCH") throw new Error("工作台与常驻核心的配置或数据目录不一致");
      throw error;
    }
  }
  const logDir = process.env.SAVALET_LOG_DIR?.trim();
  savaletLogger = createSavaletLogger({
    log_dir: logDir ? resolve(cwd, logDir) : join(dataDir, "logs"),
    persist: true,
    mirror_console: false,
  });
  savaletLogger.info("launcher", "startup", "正在启动 Savalet 本机一体化服务", {
    config_source: configPath ? "file" : "default",
    deployment_mode: config.deployment.mode,
  });

  // 本地零配置的主人密钥仅保留在进程环境中。
  const generatedOwnerToken = local && !readOwnerToken(config, process.env);
  if (generatedOwnerToken) {
    process.env[config.local_admin.owner_token_env] = randomBytes(32).toString("base64url");
    process.env.SAVALET_LOCAL_EPHEMERAL_TOKEN = "1";
  }

  const modelsPath = process.env.SAVALET_MODELS_PATH?.trim();
  const modelRegistry = createModelRegistryStore({
    config,
    env: process.env,
    file_path: modelsPath ? resolve(cwd, modelsPath) : join(dataDir, "models.json"),
  });
  const ragSettingsPath = process.env.SAVALET_RAG_SETTINGS_PATH?.trim();
  const ragSettings = createRagSettingsStore({
    config,
    env: process.env,
    file_path: ragSettingsPath ? resolve(cwd, ragSettingsPath) : join(dataDir, "rag-settings.json"),
  });

  startupStage = "启动向量与文档解析桥";
  const activeEmbed = modelRegistry.getActiveEmbeddingTarget();
  const embedding = embeddingRuntime(activeEmbed);
  const activeParser = ragSettings.getEffectiveDocumentParserConfig().config;
  // The local owner can add a provider after startup, even on a new profile
  // with parser and semantic search disabled. Keep the bridge available for
  // index.configure without contacting a provider until the owner enables it.
  const needsEmbedBridge =
    local ||
    embedding.mode === "bridge" ||
    config.embedding.provider === "remote_openai_compat" ||
    config.embedding.provider === "loopback_http" ||
    config.embedding.provider === "bridge";
  const needsParseBridge = activeParser.provider !== "disabled";
  if (!attached && (needsEmbedBridge || needsParseBridge)) {
    bridge = createEmbeddingBridgeServer({
      config,
      env: process.env,
      savalet_logger: savaletLogger,
      resolve_embedding: () => modelRegistry.getActiveEmbeddingTarget(),
      require_binding: true,
      partial_batch_token: partialBatchToken,
      resolve_document_parser: () => ragSettings.getEffectiveDocumentParserConfig(),
    });
    const endpoint = new URL(config.embedding.bridge_endpoint);
    await listenLocal(bridge.listen, {
      host: endpoint.hostname.replace(/^\[|\]$/g, ""),
      port: packaged || (local && embedding.mode !== "bridge" && !needsParseBridge) ? 0 : Number(endpoint.port || 8789),
      defaultPort: 8789,
      local,
      label: "解析桥",
    });
    const hasEmbedUpstream =
      embedding.mode === "bridge" && (Boolean(activeEmbed.api_key) || embedding.local);
    if (needsEmbedBridge) {
      process.env.SAVALET_EMBED_BRIDGE_ENDPOINT = bridge.endpoint ?? config.embedding.bridge_endpoint;
      if (hasEmbedUpstream) {
        console.log(`[1/3] 回环桥已启动：Embedding ${bridge.endpoint} -> ${activeEmbed.model_id} (${activeEmbed.protocol}, ${activeEmbed.dimensions} 维)`);
      } else {
        console.warn("[1/3] 回环桥已启动（可在 Web 设置 → 模型配置中配置并测试 Embedding，未配置前按词法 FTS5 降级运行）");
      }
    } else {
      console.log(`[1/3] 回环文档解析桥已启动：${bridge.parse_endpoint}`);
    }
    if (needsParseBridge) {
      process.env.SAVALET_PARSE_BRIDGE_ENDPOINT =
        bridge.parse_endpoint ?? config.document_parser.bridge_endpoint;
      process.env.SAVALET_DOCUMENT_PARSER_FINGERPRINT = parserFingerprint(activeParser);
      console.log(`      富文档解析：${process.env.SAVALET_PARSE_BRIDGE_ENDPOINT}（模式 ${activeParser.provider}，上限 ${activeParser.max_file_mb} MiB）`);
    }
  } else if (!attached) {
    console.log(`[1/3] Embedding 模式：${activeEmbed.protocol}，富文档解析已关闭（无需启动回环桥）`);
  }

  startupStage = "启动 Rust 数据面";
  const ipc = boundIpcAddress(attached ? new URL("/ipc/v1", attachedEndpoint).href : await startSavaletd(
    config, configPath, savaletLogger, embedding, startupIndexSettings(config, dataDir, ragSettings),
  ));
  if (!attached) {
    // Only this launcher owns the child. Reused cores use their explicit
    // configuration and attach handshake, never the managed-child probe.
    process.env.SAVALET_IPC_ENDPOINT = ipc;
    const client = createIpcClient({ ...config, ipc: { ...config.ipc, endpoint: ipc } }, process.env);
    await daemonWatch.verify(() => client.health());
  }
  console.log(`[2/3] Rust 数据面 savaletd 已就绪：${ipc}`);

  startupStage = "启动工作台 HTTP 服务";
  const started = await createServerFromConfig({
    history_host: historyNonce ? sources => console.log("SAVALET_HISTORY_WATCH " + historyNonce + " " + JSON.stringify(sources)) : undefined,
    cwd,
    env: process.env,
    savalet_logger: savaletLogger,
    model_registry: modelRegistry,
    embedding_health: () => bridge?.recentHealth(),
    rag_settings: ragSettings,
    ...(configPath ? { config_path: configPath } : {}),
  });
  appServer = started.server;
  const address = await listenLocal(appServer.listen, {
    host: attached ? "127.0.0.1" : appServer.config.server.host,
    port: attached || packaged ? 0 : appServer.config.server.port,
    defaultPort: 8787,
    local,
    label: "工作台",
  });
  const desktop = process.env.SAVALET_DESKTOP_HOST === "1";
  if (desktop) {
    if (desktopParent && packaged && local && cwd === process.env.SAVALET_HOME) {
      try {
        const { publishDesktop } = await import("../apps/cli/src/agent/desktop.ts");
        publishDesktop(cwd, address.port, process.env.SAVALET_DESKTOP_INSTANCE_ID);
      } catch {
        console.warn("未能写入终端连接信息。可用 savalet tui --server 指定工作台地址。");
      }
    }
    if (local && !attached) {
      const { rememberDataLocation } = await import("../apps/server/src/data-transfer.ts");
      rememberDataLocation(dataDir);
    }
  }
  daemonWatch?.ready();
  if (desktop) {
    // 桌面壳随后仍通过 /health 校验本次启动的实例 ID。
    console.error(`SAVALET_READY_PORT ${address.port}`);
  }
  if (supervised) manageExtension(appServer.server, address.port);

  const routingSummary = modelRegistry.getRoutingSummary();
  const ownerConfigured = Boolean(readOwnerToken(config, process.env));
  console.log(`[3/3] Web 控制台与 API 网关已启动：${appServer.url}`);
  console.log(`      配置来源：${started.source_path ? "本机配置文件" : "默认设置"}`);
  console.log(`      日志：${started.log_file ? "已写入本机日志文件" : "内存模式"}`);
  console.log(`      运行模式：${config.deployment.mode === "local" ? "个人工作台" : "服务器"}`);
  if (appServer.runtime.plugin_host.isEnabled("blog-public")) console.log("      公开问答：已启用");
  console.log(
    `      LLM：${
      routingSummary.configured
        ? `${routingSummary.fast_model} / ${routingSummary.main_model}${routingSummary.smart_routing_enabled ? "（智能路由）" : "（单模型）"}`
      : "未配置（可在设置 → 模型与 RAG 中添加并测试）"
    }`,
  );
  console.log(
    `      管理访问：${
      generatedOwnerToken
        ? "已自动生成本机临时会话密钥（仅内存，不写入磁盘）"
        : ownerConfigured
          ? "已配置访问令牌"
          : "未配置访问令牌"
    }`,
  );
  console.log(attached ? "退出工作台后常驻核心将继续运行。" : "按 Ctrl+C 停止全部服务。");
}

try {
  await startLocal();
} catch (error) {
  const detail = redactText(error instanceof Error ? error.message : String(error))
    .replace(/\s+/g, " ").slice(0, 800);
  const message = `${startupStage}失败：${detail}`;
  console.error(`Savalet 启动失败：${message}`);
  savaletLogger?.error("launcher", "startup_failed", message);
  await shutdown(1);
}
