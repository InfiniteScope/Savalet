import { createHash, randomUUID } from "node:crypto";
import {
  constants, copyFileSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { replaceStagedFile } from "./local-state.ts";

export const fingerprint = (content: string | null) => content === null ? null :
  createHash("sha256").update(content).digest("hex");

export class AgentConfigError extends Error {}
export class ManualAgentConfig extends AgentConfigError {}

export function readAgentFile(home: string, target: string): string | null {
  // Only paths from the fixed client descriptors are allowed. A linked config
  // stays under the user's own management, including directory junctions.
  const rel = relative(home, target);
  if (!rel || isAbsolute(rel) || rel.split(sep).includes("..")) throw new AgentConfigError("配置路径不可用。");
  let path = home;
  for (const part of rel.split(sep)) {
    path = join(path, part);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return null;
    const file = path === target;
    if (stat.isSymbolicLink() || (file ? !stat.isFile() || stat.nlink > 1 : !stat.isDirectory())) {
      throw new AgentConfigError("路径含链接或类型异常，请使用手动配置。");
    }
    if (file && stat.size > 8 * 1024 * 1024) throw new AgentConfigError("配置文件较大，请使用手动配置。");
  }
  const raw = readFileSync(target, "utf8");
  if (raw.includes("\uFFFD") || raw.includes("\0")) throw new AgentConfigError("配置编码无法识别，已保留原件。");
  return raw;
}

export function writeAgentFile(
  home: string, file: string, before: string | null, content: string | null, stamp: string,
): string | undefined {
  function checkVersion() {
    if (fingerprint(readAgentFile(home, file)) !== before) {
      throw new AgentConfigError("配置已改变，请重新预览。");
    }
  }
  checkVersion();
  if (content === null) {
    if (before === null || !file.endsWith(sep + "savalet-context" + sep + "SKILL.md")) {
      throw new AgentConfigError("无法备份此技能文件。");
    }
    const archive = file + ".savalet-bak." + stamp + "." + randomUUID();
    checkVersion();
    renameSync(file, archive);
    return archive;
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  checkVersion();
  const temp = file + ".savalet-tmp." + randomUUID();
  let staged = false;
  try {
    writeFileSync(temp, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    staged = true;
    if (before !== null) {
      const base = file + ".savalet-bak." + stamp;
      const backup = lstatSync(base, { throwIfNoEntry: false }) ? base + "." + randomUUID() : base;
      checkVersion();
      copyFileSync(file, backup, constants.COPYFILE_EXCL);
      checkVersion();
      replaceStagedFile(temp, file, () => {
        if (readAgentFile(home, temp) !== content || fingerprint(readAgentFile(home, backup)) !== before) {
          throw new AgentConfigError("暂存文件或备份已改变，请重新预览。");
        }
        checkVersion();
      });
      staged = false;
      return backup;
    }
    checkVersion();
    copyFileSync(temp, file, constants.COPYFILE_EXCL);
  } finally {
    if (staged) {
      try { unlinkSync(temp); } catch { /* best effort for our own staging file */ }
    }
  }
}
