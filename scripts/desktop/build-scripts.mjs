import { build } from "esbuild";
import { realpathSync } from "node:fs";

export function buildScripts(destination, identity) {
  return build({
    entryPoints: {
      "scripts/start-local": "scripts/start-local.mjs",
      "scripts/agent-learning-worker": "apps/server/src/agent-learning-worker.mjs",
      "scripts/compat-worker": "apps/server/src/extensions/compat-worker.mjs",
      "apps/mcp-server/src/main": "apps/mcp-server/src/main.ts",
      "apps/cli/src/main": "apps/cli/src/main.ts",
      // The lazy offline CLI resolves its fallback root three directories up.
      "apps/cli/src/index": "apps/cli/src/index.ts",
    },
    // Keep dynamic imports lazy and share code across the four launchers.
    // Workers, local extraction and ../dist all resolve from scripts/ via import.meta.url.
    splitting: true, chunkNames: "scripts/[name]-[hash]",
    outdir: destination, outExtension: { ".js": ".mjs" }, platform: "node", target: "node24",
    format: "esm", bundle: true, minify: true, legalComments: "eof", metafile: true, write: false,
    // The UMD wrapper passes require as a parameter. Its relative impl/*
    // imports would otherwise be looked up next to the staged launcher.
    alias: { "jsonc-parser": realpathSync("apps/server/node_modules/jsonc-parser/lib/esm/main.js") },
    inject: ["scripts/desktop/runtime-home.mjs"],
    define: { SAVALET_DESKTOP_IDENTIFIER: JSON.stringify(identity) },
    banner: { js: "import {createRequire as __create} from 'node:module';const require=__create(import.meta.url);" },
  });
}
