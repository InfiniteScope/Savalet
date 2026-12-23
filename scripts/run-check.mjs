import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { artifactDirectory, nativeTarget, withTemp } from "./artifacts.mjs";

const [tool, ...args] = process.argv.slice(2);
if (!["node", "cargo", "desktop-cargo"].includes(tool)) throw new Error("Unknown test runner");
const scratch = mkdtempSync(join(artifactDirectory("tests"), "run-"));
try {
  const env = withTemp(process.env, scratch);
  if (tool !== "node" && !env.CARGO_TARGET_DIR) {
    env.CARGO_TARGET_DIR = nativeTarget(tool === "desktop-cargo" ? "desktop" : "desktop-engine");
  }
  const result = spawnSync(tool === "node" ? process.execPath : "cargo", args, { env, stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  // WebView2 can keep the profile locked briefly after the test host exits.
  // Retry the same run directory only. Never touch another run or kill a browser.
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(scratch, { recursive: true, force: true });
      break;
    } catch (error) {
      if (attempt >= 6 || !["EBUSY", "EPERM", "ENOTEMPTY", "EACCES"].includes(error.code)) throw error;
      await delay(125 * 2 ** attempt);
    }
  }
}
