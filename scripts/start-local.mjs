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
import { join, resolve } from "node:path";
import process from "node:process";
import {
  createEmbeddingBridgeServer,
  createModelRegistryStore,
  createRagSettingsStore,
  createSavaletLogger,
  findConfigPath,
  loadAppConfig,
  loadDotEnvFiles,
  parserFingerprint,
  readOwnerToken,
  startServerFromConfig,
} from "../apps/server/src/index.ts";

const cwd = process.cwd();
loadDotEnvFiles(cwd, process.env);
process.env.SAVALET_IPC_TOKEN ||= randomBytes(32).toString("base64url");

const loaded = loadAppConfig({ cwd, env: process.env });
const config = loaded.config;
const configPath = loaded.source_path ?? findConfigPath({ cwd, env: process.env });
const logDir =
  typeof process.env.SAVALET_LOG_DIR === "string" && process.env.SAVALET_LOG_DIR.trim().length > 0
    ? resolve(cwd, process.env.SAVALET_LOG_DIR.trim())
    : join(resolve(cwd, config.storage.data_dir), "logs");
const savaletLogger = createSavaletLogger({
  log_dir: logDir,
  persist: true,
  mirror_console: false,
});
savaletLogger.info("launcher", "startup", "正在启动 Savalet 本机一体化服务", {
  config_path: configPath ?? "(default)",
  deployment_mode: config.deployment.mode,
});

// 本地版零配置：未显式配置主人 Token 时，在内存中生成一次性随机密钥，
// 只注入当前进程与子进程环境，绝不写入磁盘或打印明文。
const ownerTokenConfigured = Boolean(readOwnerToken(config, process.env));
let generatedOwnerToken = false;
if (!ownerTokenConfigured && config.deployment.mode === "local") {
  process.env[config.local_admin.owner_token_env] = randomBytes(32).toString("base64url");
  // 标记该 Token 为本机零配置启动器自动生成的内存密钥，让本机直连回环的无头外部 Agent
  // （Claude Code / OpenCode / Kimi Code / DSH）无需手工抄密钥即可正常读取主人知识库与画像。
  process.env.SAVALET_LOCAL_EPHEMERAL_TOKEN = "1";
  generatedOwnerToken = true;
}

const modelsPath =
  typeof process.env.SAVALET_MODELS_PATH === "string" && process.env.SAVALET_MODELS_PATH.trim().length > 0
    ? resolve(cwd, process.env.SAVALET_MODELS_PATH.trim())
    : join(resolve(cwd, config.storage.data_dir), "models.json");
const modelRegistry = createModelRegistryStore({
  config,
  env: process.env,
  file_path: modelsPath,
});
const ragSettingsPath =
  typeof process.env.SAVALET_RAG_SETTINGS_PATH === "string" &&
  process.env.SAVALET_RAG_SETTINGS_PATH.trim().length > 0
    ? resolve(cwd, process.env.SAVALET_RAG_SETTINGS_PATH.trim())
    : join(resolve(cwd, config.storage.data_dir), "rag-settings.json");
const ragSettings = createRagSettingsStore({
  config,
  env: process.env,
  file_path: ragSettingsPath,
});

let bridge = null;
const activeEmbed = modelRegistry.getActiveEmbeddingTarget();
const activeParser = ragSettings.getEffectiveDocumentParserConfig().config;
const needsEmbedBridge =
  activeEmbed.protocol !== "local_hash" ||
  config.embedding.provider === "remote_openai_compat" ||
  config.embedding.provider === "loopback_http" ||
  config.embedding.provider === "bridge";
const needsParseBridge = activeParser.provider !== "disabled";

if (needsEmbedBridge || needsParseBridge) {
  bridge = createEmbeddingBridgeServer({
    config,
    env: process.env,
    savalet_logger: savaletLogger,
    resolve_embedding: () => modelRegistry.getActiveEmbeddingTarget(),
    resolve_document_parser: () => ragSettings.getEffectiveDocumentParserConfig(),
  });
  try {
    await bridge.listen();
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
    if (code === "EADDRINUSE") {
      const bridgePort = new URL(config.embedding.bridge_endpoint).port || "8789";
      console.error(
        `Savalet 启动失败：端口 127.0.0.1:${bridgePort} 已被旧的 Savalet 进程占用。请先结束残留的 node / savaletd 进程后再重新运行 pnpm start。`,
      );
      process.exit(1);
    }
    throw err;
  }
  const hasEmbedUpstream =
    activeEmbed.protocol !== "local_hash" &&
    (Boolean(activeEmbed.api_key) || /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(activeEmbed.base_url));
  if (needsEmbedBridge && hasEmbedUpstream) {
    process.env.SAVALET_EMBED_BRIDGE_ENDPOINT = bridge.endpoint ?? config.embedding.bridge_endpoint;
    console.log(
      `[1/3] 回环桥已启动：Embedding ${bridge.endpoint} -> ${activeEmbed.model_id} (${activeEmbed.protocol}, ${activeEmbed.dimensions} 维)`,
    );
  } else if (needsEmbedBridge) {
    process.env.SAVALET_EMBED_BRIDGE_ENDPOINT = bridge.endpoint ?? config.embedding.bridge_endpoint;
    console.warn(
      `[1/3] 回环桥已启动（可在 Web 设置 → 模型配置中配置并测试 Embedding，未配置前按词法 FTS5 降级运行）`,
    );
  } else {
    console.log(`[1/3] 回环文档解析桥已启动：${bridge.parse_endpoint}`);
  }
  if (needsParseBridge) {
    process.env.SAVALET_PARSE_BRIDGE_ENDPOINT =
      bridge.parse_endpoint ?? config.document_parser.bridge_endpoint;
    process.env.SAVALET_DOCUMENT_PARSER_FINGERPRINT = parserFingerprint(activeParser);
    console.log(
      `      富文档解析：${process.env.SAVALET_PARSE_BRIDGE_ENDPOINT}（模式 ${activeParser.provider}，上限 ${activeParser.max_file_mb} MiB）`,
    );
  }
} else {
  console.log(`[1/3] Embedding 模式：${activeEmbed.protocol}，富文档解析已关闭（无需启动回环桥）`);
}

function resolveSavaletdBinary() {
  const exe = process.platform === "win32" ? "savaletd.exe" : "savaletd";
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
    console.log(`[savaletd] 使用二进制文件 ${selected.candidate} (mtime ${mtime})`);
    savaletLogger.info("launcher", "daemon_binary", "已选择 savaletd 二进制文件", {
      path: selected.candidate,
      mtime,
    });
    return { command: selected.candidate, prefixArgs: [] };
  }
  const profileArgs = explicitProfile === "release" ? ["--release"] : [];
  return { command: "cargo", prefixArgs: ["run", "--offline", ...profileArgs, "-p", "savaletd", "--"] };
}

function startSavaletd() {
  return new Promise((resolveReady, rejectReady) => {
    const bin = resolveSavaletdBinary();
    const ipcPort = new URL(config.ipc.endpoint).port || "8788";
    const args = [...bin.prefixArgs];
    if (configPath) args.push("--config", configPath);
    args.push("--port", ipcPort);

    // 不向 Rust 数据面子进程透传桌面桥接令牌（savaletd 无需调用桌面端 PTY 或文件对话框）。
    const daemonEnv = { ...process.env };
    delete daemonEnv.SAVALET_DESKTOP_BRIDGE_TOKEN;
    delete daemonEnv.SAVALET_DESKTOP_BRIDGE_URL;
    delete daemonEnv.SAVALET_DESKTOP_HOST;
    delete daemonEnv.SAVALET_DESKTOP_INSTANCE_ID;

    const child = spawn(bin.command, args, {
      cwd,
      env: daemonEnv,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    daemonChild = child;
    daemonClosed = new Promise((resolveClosed) => child.once("close", resolveClosed));

    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        rejectReady(new Error("等待 savaletd 启动超时（60s）"));
      }
    }, 60_000);

    let stdoutBuffer = "";
    child.stdout.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      stdoutBuffer += text;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim().length > 0) {
          console.log(`[savaletd] ${line}`);
          savaletLogger.info("savaletd", "stdout", line.trim());
        }
        if (!settled && line.includes("savaletd listening on")) {
          settled = true;
          clearTimeout(timer);
          resolveReady();
        }
      }
    });

    let stderrBuffer = "";
    child.stderr.on("data", (chunk) => {
      stderrBuffer += chunk.toString("utf8");
      const lines = stderrBuffer.split(/\r?\n/);
      stderrBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        console.error(`[savaletd] ${trimmed}`);
        const isError = /(失败|异常|error|panic)/i.test(trimmed);
        const isWarn = /(跳过|降级|warn|超时)/i.test(trimmed);
        savaletLogger.record({
          level: isError ? "error" : isWarn ? "warn" : "info",
          source: "savaletd",
          event: "daemon_log",
          message: trimmed,
        });
      }
    });

    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectReady(err);
      }
    });

    child.on("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectReady(new Error(`savaletd 提前退出（exit=${code ?? "null"}）`));
      }
    });
  });
}

let daemonChild = null;
let daemonClosed = null;
let appServer = null;
let shutdownPromise = null;
let shutdownCode = 0;

async function stopDaemon() {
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
        process.kill(-child.pid, signal);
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

try {
  await startSavaletd();
  console.log(`[2/3] Rust 数据面 savaletd 已就绪：${config.ipc.endpoint}`);

  const started = await startServerFromConfig({
    cwd,
    env: process.env,
    savalet_logger: savaletLogger,
    model_registry: modelRegistry,
    rag_settings: ragSettings,
    ...(configPath ? { config_path: configPath } : {}),
  });
  appServer = started.server;

  const routingSummary = modelRegistry.getRoutingSummary();
  const ownerConfigured = Boolean(readOwnerToken(config, process.env));
  console.log(`[3/3] Web 控制台与 API 网关已启动：${appServer.url}`);
  console.log(`      配置文件：${started.source_path ?? "(默认)"}`);
  console.log(`      日志文件：${started.log_file ?? "(内存模式)"}`);
  console.log(`      运行模式：${config.deployment.mode}（本机回环自动鉴权）`);
  console.log(
    `      LLM：${
      routingSummary.configured
        ? `${routingSummary.fast_model} / ${routingSummary.main_model}${routingSummary.smart_routing_enabled ? "（智能路由）" : "（单模型）"}`
        : "未配置（可在设置 → 模型配置中添加并测试）"
    }`,
  );
  console.log(
    `      主人工作台：${
      generatedOwnerToken
        ? "已自动生成本机临时会话密钥（仅内存，不写入磁盘）"
        : ownerConfigured
          ? "已启用 SAVALET_OWNER_TOKEN（本机直连鉴权）"
          : "未配置 Token（仅公开访客只读）"
    }`,
  );
  console.log("按 Ctrl+C 停止全部服务。");
} catch (error) {
  console.error("Savalet 启动失败：", error instanceof Error ? error.message : String(error));
  await shutdown(1);
}
