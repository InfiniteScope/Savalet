import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { dirname, join, basename } from "node:path";
import { fileURLToPath } from "node:url";

// Resolve only our own adjacent runtime or a development build. Neither PATH,
// the current workspace nor a tool argument can select an executable.
function engine() {
  const dir = dirname(fileURLToPath(import.meta.url));
  const name = process.platform === "win32" ? "savaletd.exe" : "savaletd";
  if (basename(dir) === "scripts") return join(dir, "..", name);
  const builds = ["debug", "release"].map(profile => join(dir, "../../../target", profile, name));
  return builds.filter(existsSync).sort((a,b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}

export async function extractLocalText(bytes, kind, timeout) {
  if (!["ocr", "doc", "ppt"].includes(kind)) throw new Error("Unknown parser");
  const systemOcr = kind === "ocr" && process.platform !== "win32";
  const binary = systemOcr
    ? ["/usr/bin/tesseract", "/opt/homebrew/bin/tesseract", "/usr/local/bin/tesseract"].find(existsSync)
    : engine();
  if (!binary || !existsSync(binary)) return null;
  const args = systemOcr ? ["stdin", "stdout", "-l", "chi_sim+eng"] : ["--extract-stdin", kind];
  return new Promise(resolve => {
    const child = execFile(binary, args, {
      windowsHide: true, timeout: Math.min(15000, Math.max(1000, timeout)), maxBuffer: 8 << 20,
      env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : { LANG: "C.UTF-8", OMP_THREAD_LIMIT: "1" },
    }, (err, stdout) => resolve(err ? null : stdout.trim()));
    child.stdin.on("error", () => {}); // A rejected format may close the pipe early.
    child.stdin.end(bytes);
  });
}
