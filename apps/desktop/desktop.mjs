import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { desktopEnvironment } from "./dev-engine.mjs";

const action = process.argv[2];
if (action !== "dev" && action !== "build") throw new Error("Expected dev or build");
const args = action === "dev" ? ["run"] : ["build", "--release"];
args.push("--locked", "--manifest-path", "src-tauri/Cargo.toml");

// Windows 仓库可能带有低完整性标签，仓库内编译的 exe 会继承该标签。
// 使用当前用户的构建目录，不修改目录 ACL、进程令牌或已有的 Cargo 环境配置。
if (process.platform === "win32" && process.env.LOCALAPPDATA && !process.env.CARGO_TARGET_DIR) {
  args.push("--target-dir", join(process.env.LOCALAPPDATA, "Savalet", "build", "desktop"));
}
const result = spawnSync("cargo", [...args, ...process.argv.slice(3)], {
  cwd: new URL(".", import.meta.url),
  env: desktopEnvironment(action),
  stdio: "inherit",
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
