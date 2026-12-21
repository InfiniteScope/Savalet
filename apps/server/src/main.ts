#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { loadAppConfig, loadDotEnvFiles, createEmbeddingBridgeServer, startServerFromConfig } from "./index.ts";

const USAGE = `Savalet HTTP + SSE 网关

用法：
  savalet-server [--config <path>] [--port <port>] [--host <host>] [--embed-bridge-only]

环境变量：
  SAVALET_CONFIG           配置文件路径
  SAVALET_SERVER_HOST      监听地址（默认 127.0.0.1）
  SAVALET_SERVER_PORT      监听端口（默认 8787）
  SAVALET_IPC_ENDPOINT     savaletd Local IPC 地址
  SAVALET_OWNER_TOKEN      本地主人管理接口 Token（必需才能开启管理接口）
  SAVALET_LLM_BASE_URL     OpenAI-compatible 接口地址
  SAVALET_LLM_MODEL        模型 ID（也可分设 SAVALET_LLM_FAST_MODEL 和 SAVALET_LLM_MAIN_MODEL）
  SAVALET_LLM_API_KEY      OpenAI-compatible 模型 Key
  SAVALET_EMBED_BASE_URL   向量模型服务地址
  SAVALET_EMBED_MODEL      向量模型 ID
  SAVALET_EMBED_API_KEY    向量模型服务的 API Key`;

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  loadDotEnvFiles();
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        config: { type: "string" },
        port: { type: "string" },
        host: { type: "string" },
        "embed-bridge-only": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: false,
      strict: true,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[savalet-server] 参数不合法：${message}\n${USAGE}\n`);
    process.exitCode = 2;
    return;
  }

  if (parsed.values.help === true) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  if (typeof parsed.values.port === "string") {
    if (!/^\d{1,5}$/.test(parsed.values.port) || Number(parsed.values.port) > 65535) {
      process.stderr.write("[savalet-server] --port 必须是 1-65535 的整数\n");
      process.exitCode = 2;
      return;
    }
    process.env.SAVALET_SERVER_PORT = parsed.values.port;
  }
  if (typeof parsed.values.host === "string" && parsed.values.host.length > 0) {
    process.env.SAVALET_SERVER_HOST = parsed.values.host;
  }

  if (parsed.values["embed-bridge-only"] === true) {
    const loaded = loadAppConfig({
      ...(typeof parsed.values.config === "string" ? { config_path: parsed.values.config } : {}),
    });
    const bridge = createEmbeddingBridgeServer({ config: loaded.config });
    await bridge.listen();
    process.stdout.write(`Savalet Embedding Bridge 已启动：${bridge.endpoint ?? "(未知地址)"}\n`);
    await new Promise<void>((resolve) => {
      const done = () => {
        process.off("SIGINT", done);
        process.off("SIGTERM", done);
        resolve();
      };
      process.once("SIGINT", done);
      process.once("SIGTERM", done);
    });
    await bridge.close();
    return;
  }

  const { server, source_path } = await startServerFromConfig({
    ...(typeof parsed.values.config === "string"
      ? { config_path: parsed.values.config }
      : {}),
  });
  process.stdout.write(`Savalet 服务已启动：${server.url ?? "(未知地址)"}\n`);
  process.stdout.write(`配置文件：${source_path ?? "(使用安全默认值)"}\n`);
  process.stdout.write("按 Ctrl+C 停止。\n");
  await new Promise<void>((resolve) => {
    const done = () => {
      process.off("SIGINT", done);
      process.off("SIGTERM", done);
      resolve();
    };
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
  });
  await server.close();
  process.stdout.write("Savalet 服务已停止。\n");
}

const entry = process.argv[1];
const isMain = typeof entry === "string" && import.meta.url === pathToFileURL(entry).href;
if (isMain) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[savalet-server] 启动失败：${message.slice(0, 300)}\n`);
    process.exitCode = 1;
  });
}
