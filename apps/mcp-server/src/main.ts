#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { isPreferenceClient, isPromptHook } from "@savalet/contracts/agent-clients";
import { main } from "./stdio.ts";

const entry = process.argv[1];
const isMain = typeof entry === "string" && import.meta.url === pathToFileURL(entry).href;

if (isMain && process.argv[2]?.startsWith("--prompt-hook=")) {
  const client = process.argv[2].slice("--prompt-hook=".length);
  const timer = setTimeout(() => process.exit(0), 3000);
  timer.unref();
  try {
    if (process.argv.length === 3 && isPromptHook(client)) {
      const { submitPrompt } = await import("./prompt-hook.ts");
      await submitPrompt(client, process.stdin);
    }
  } catch { /* Hooks never interrupt a user submission. */ }
  finally {
    clearTimeout(timer);
    process.stdin.destroy();
    if (client === "cursor") process.stdout.write(JSON.stringify({ continue: true }) + "\n");
  }
} else if (isMain) {
  const flags = process.argv.slice(2).filter(arg => arg.startsWith("--feedback-client"));
  const source = flags[0]?.match(/^--feedback-client=(.+)$/)?.[1];
  const feedback = isPreferenceClient(source) ? source : undefined;
  if (flags.length && (!feedback || flags.length !== 1 || process.argv.includes("--preferences-only"))) {
    process.stderr.write("[savalet-mcp] 请选择一种有效的偏好接入模式\n");
    process.exitCode = 2;
  } else main(process.env, process.argv.includes("--preferences-only") || !!feedback, feedback).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    // stdout 保留给 JSON-RPC；启动诊断只能写 stderr。
    process.stderr.write(`[savalet-mcp] 启动失败：${message.slice(0, 300)}\n`);
    process.exitCode = 1;
  });
}

export { main };
