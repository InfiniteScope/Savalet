import { spawnSync } from "node:child_process";
import { nativeTarget, withTemp } from "../../scripts/artifacts.mjs";
import { desktopEnvironment } from "./dev-engine.mjs";

const action = process.argv[2];
if (action !== "dev" && action !== "build") throw new Error("Expected dev or build");
const args = action === "dev" ? ["run"] : ["build", "--release"];
args.push("--locked", "--manifest-path", "src-tauri/Cargo.toml");

if (!process.env.CARGO_TARGET_DIR && !process.argv.slice(3).some(arg => /^--target-dir(?:=|$)/.test(arg))) {
  args.push("--target-dir", nativeTarget("desktop"));
}
const result = spawnSync("cargo", [...args, ...process.argv.slice(3)], {
  cwd: new URL(".", import.meta.url),
  env: desktopEnvironment(action, withTemp(process.env)),
  stdio: "inherit",
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
