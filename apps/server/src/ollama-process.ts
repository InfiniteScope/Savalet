import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

function candidates() {
  if (process.platform === "win32") {
    const paths: string[] = [];
    const { LOCALAPPDATA, ProgramFiles } = process.env;
    if (LOCALAPPDATA && isAbsolute(LOCALAPPDATA)) paths.push(join(LOCALAPPDATA, "Programs", "Ollama", "ollama.exe"));
    if (ProgramFiles && isAbsolute(ProgramFiles)) paths.push(join(ProgramFiles, "Ollama", "ollama.exe"));
    return paths;
  }
  if (process.platform === "darwin") return [
    "/Applications/Ollama.app/Contents/Resources/ollama",
    "/opt/homebrew/bin/ollama", "/usr/local/bin/ollama",
  ];
  return ["/usr/local/bin/ollama", "/usr/bin/ollama", "/bin/ollama"];
}

function serverEnvironment() {
  // Forward OS installation and device settings only. The app's session,
  // IPC and provider credentials do not belong in a detached process.
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "HOME", "USER", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "ProgramFiles",
    "SystemRoot", "SystemDrive", "TMP", "TEMP", "TMPDIR", "LANG", "LC_ALL", "PATH",
    "CUDA_VISIBLE_DEVICES", "ROCR_VISIBLE_DEVICES", "HIP_VISIBLE_DEVICES", "OLLAMA_MODELS",
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  if (env.OLLAMA_MODELS && !isAbsolute(env.OLLAMA_MODELS)) throw new Error("Relative model directory");
  return {
    ...env, OLLAMA_HOST: "127.0.0.1:11434", OLLAMA_KEEP_ALIVE: "5m",
    OLLAMA_NOPRUNE: "true", OLLAMA_NO_CLOUD: "1",
  };
}

// Detection does not execute a binary. Only an explicit owner action may
// call the returned launcher. No PATH lookup, shell, sudo or service manager.
export async function localOllama(): Promise<(() => Promise<void>) | undefined> {
  for (const file of candidates()) {
    try {
      if (!(await stat(file)).isFile()) continue;
      await access(file, constants.X_OK);
    } catch {
      continue;
    }
    return () => new Promise<void>((resolve, reject) => {
      const child = spawn(file, ["serve"], {
        cwd: dirname(file), env: serverEnvironment(), windowsHide: true,
        stdio: "ignore", shell: false, detached: true,
      });
      child.once("error", reject);
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    });
  }
  return undefined;
}
