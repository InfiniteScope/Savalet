#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";
import { dispatch } from "./dispatch.ts";
import { optionValue, terminal } from "./output.ts";

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  process.exitCode = await dispatch(argv, terminal, async parsed => (await import("./index.ts")).runOffline(parsed));
}

function isEntry(entry?: string) {
  if (!entry) return false;
  if (import.meta.url === pathToFileURL(entry).href) return true;
  try { return import.meta.url === pathToFileURL(realpathSync(entry)).href; }
  catch { return false; }
}
const isMain = import.meta.main ?? isEntry(process.argv[1]);

if (isMain) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    const title = optionValue(process.argv.slice(2), "--lang") === "en" ? "Startup failed" : "启动失败";
    process.stderr.write(`[savalet] ${title} · ${message.slice(0, 300)}\n`);
    process.exitCode = 1;
  });
}
