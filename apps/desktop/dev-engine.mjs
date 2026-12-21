import { spawnSync } from "node:child_process";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktop = fileURLToPath(new URL(".", import.meta.url));
const root = resolve(desktop, "../..");

export function desktopEnvironment(action, env = process.env, run = spawnSync) {
  if (action !== "dev" || env.SAVALET_CORE_ENDPOINT?.trim() || env.SAVALET_CORE_ATTACHED === "1") return env;
  return { ...env, SAVALET_DESKTOP_DEV_DAEMON: buildDevEngine(env, run) };
}

// Build before Tauri starts its sidecar readiness deadline. Cargo checks source
// fingerprints even when a previous binary has the same version or a newer mtime.
function buildDevEngine(env, run) {
  const target = env.CARGO_TARGET_DIR ? resolve(desktop, env.CARGO_TARGET_DIR, "desktop-engine")
    : process.platform === "win32" && env.LOCALAPPDATA
    ? join(env.LOCALAPPDATA, "Savalet", "build", "desktop-engine")
    : join(root, "target", "desktop-engine");
  const args = ["build", "--locked", "-p", "savaletd", "--bin", "savaletd",
    "--target-dir", target, "--message-format=json-render-diagnostics"];
  if (env.SAVALET_DAEMON_PROFILE === "release") args.push("--release");
  const result = run("cargo", args, {
    cwd: root, env, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024, windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Failed to build the development savaletd");
  for (const line of result.stdout.split("\n")) {
    if (!line.trim()) continue;
    const artifact = JSON.parse(line);
    if (artifact.reason === "compiler-artifact" && artifact.target?.name === "savaletd" &&
        artifact.target.kind.includes("bin") && artifact.executable && isAbsolute(artifact.executable)) {
      return artifact.executable;
    }
  }
  throw new Error("Cargo did not report the development savaletd executable");
}
