#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { main } from "./index.ts";

const entry = process.argv[1];
const isMain = typeof entry === "string" && import.meta.url === pathToFileURL(entry).href;

if (isMain) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    // stdout 保留给 JSON-RPC；启动诊断只能写 stderr。
    process.stderr.write(`[savalet-mcp] 启动失败：${message.slice(0, 300)}\n`);
    process.exitCode = 1;
  });
}

export { main };
