#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isPreferenceClient, isPromptHook } from "@savalet/contracts/agent-clients";
import { McpScopeError } from "./config.ts";
import { main } from "./stdio.ts";

// Node resolves symlinks and Windows junctions when loading the module, but
// argv[1] may still name the launcher's link. Older Node lacks import.meta.main.
function isEntry(entry: string | undefined) {
  if (!entry) return false;
  if (import.meta.url === pathToFileURL(entry).href) return true;
  try { return import.meta.url === pathToFileURL(realpathSync(entry)).href; }
  catch { return false; }
}
const isMain = import.meta.main ?? isEntry(process.argv[1]);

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
  const checkAccess = process.argv.length === 3 && process.argv[2] === "--check-access";
  const flags = process.argv.slice(2).filter(arg => arg.startsWith("--feedback-client"));
  const source = flags[0]?.match(/^--feedback-client=(.+)$/)?.[1];
  const feedback = isPreferenceClient(source) ? source : undefined;
  if (flags.length && (!feedback || flags.length !== 1 || process.argv.includes("--preferences-only"))) {
    process.stderr.write("[savalet-mcp] 请选择一种有效的偏好接入模式\n");
    process.exitCode = 2;
  } else main(process.env, process.argv.includes("--preferences-only") || !!feedback,
      feedback, undefined, new URL(import.meta.url), checkAccess).catch(error => {
    // 启动异常可能含配置路径或私密值，不能直接转给外部客户端。
    process.stderr.write("[savalet-mcp] 启动失败，请核对安装、配置和当前访问授权。\n");
    // EX_NOPERM is reserved for the doctor's own startup check. No scope
    // names, configuration values or startup exception text cross the pipe.
    process.exitCode = checkAccess && error instanceof McpScopeError ? 77 : 1;
  });
}

export { main };
