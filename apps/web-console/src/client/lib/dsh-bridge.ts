import type { DshConnection, ExtensionAction, LocalExtension } from "./api.ts";

export function dshPairPort(pair: string) {
  const port = Number(/^SVD1\.([1-9][0-9]{3,4})\.[A-Za-z0-9_-]{43}$/u.exec(pair.trim())?.[1]);
  return port >= 1024 && port <= 65535 ? port : undefined;
}

export function dshKeyword(query: string) {
  return !!query.trim() && query.length <= 180 && !/[\p{Cc}\p{Cf}\\/@]|SVD1\.|\.\./u.test(query);
}

export function dshConnection(entries: LocalExtension[]) {
  const candidates = entries.filter(entry => entry.kind === "dsh");
  if (candidates.length > 1) throw new Error("DSH_CHANGED");
  return candidates[0];
}

function verified(item: LocalExtension | undefined): item is DshConnection {
  return item?.kind === "dsh" && item.name === "DSH" && item.provider === "dsh-knowledge" &&
    ((item.scope === undefined && item.base_count === undefined) ||
      (item.scope === "all" || item.scope === "selected") &&
      typeof item.base_count === "number" && Number.isSafeInteger(item.base_count) && item.base_count > 0) &&
    item.tool === "knowledge_search" && typeof item.enabled === "boolean" && !!item.id &&
    typeof item.version === "string" && !!item.version && typeof item.fingerprint === "string" &&
    /^[a-f0-9]{64}$/.test(item.fingerprint) && Number.isInteger(item.port) && item.port >= 1024 && item.port <= 65535;
}

export function dshPreview(item: LocalExtension | undefined, port: number, existing?: DshConnection) {
  if (!verified(item) || item.port !== port || item.replaces !== existing?.id ||
      item.enabled !== (existing?.enabled ?? true)) throw new Error("DSH_CHANGED");
  return item;
}

// Check the persisted result against the specific preview, without keeping the pairing code.
export function checkDshChange(entries: LocalExtension[], action: Extract<ExtensionAction, { id: string }>,
  expected: DshConnection) {
  const current = dshConnection(entries);
  if (action.action === "remove") {
    if (current || action.id !== expected.id) throw new Error("DSH_CHANGED");
    return undefined;
  }
  if (!verified(current) || current.id !== expected.id || action.id !== current.id ||
      current.fingerprint !== expected.fingerprint || current.port !== expected.port ||
      current.scope !== expected.scope || current.base_count !== expected.base_count ||
      current.version !== expected.version ||
      current.enabled !== (action.action === "toggle" ? action.enabled : expected.enabled)) {
    throw new Error("DSH_CHANGED");
  }
  return current;
}

const errors: Record<string, [string, string]> = {
  DSH_UNAVAILABLE: ["无法连接 DSH。请确认已启动对应的配置和桥接插件。", "Cannot reach DSH. Start the matching profile and bridge."],
  DSH_CHANGED: ["DSH 连接或配置已变化。请刷新，并在必要时重新配对。", "The DSH connection or configuration changed. Refresh and pair again if needed."],
  DSH_BUSY: ["DSH 正忙，请稍后重试。", "DSH is busy. Try again shortly."],
  DSH_DENIED: ["DSH 未允许本次检索。请检查知识库权限和当前模式。", "Search denied. Check DSH knowledge permissions and the current mode."],
  DSH_FAILED: ["DSH 未能完成操作，请检查桥接插件后重试。", "DSH could not complete the operation. Check the bridge and retry."],
  DSH_PAIR_INVALID: ["配对码格式不正确，请从对应配置的配对文件重新复制。", "Invalid pairing code. Copy it again from the file for this DSH profile."],
  DSH_AUTH_FAILED: ["DSH 验证失败。请用当前配置的最新配对码重新配对。", "DSH authentication failed. Pair again with the current profile’s latest code."],
  INVALID_ARGUMENTS: ["请输入 1–180 字的关键词，不含网址、路径、邮件地址、密钥或控制字符。", "Use 1–180 characters without URLs, paths, email addresses, secrets or control characters."],
  PREVIEW_EXPIRED: ["预览已过期，请重新配对。", "Preview expired. Pair again."],
  EXTENSION_EXISTS: ["已有连接。请刷新后重新配对。", "Already paired. Refresh and pair again."],
  RATE_LIMITED: ["请求过于频繁，请稍后重试。", "Too many requests. Try again shortly."],
  LOCAL_ONLY: ["请在本机以主人身份管理连接。", "Manage the connection as the owner on this device."],
};

export function dshMessage(code: string, en: boolean) {
  if (Object.hasOwn(errors, code)) return errors[code][en ? 1 : 0];
  return en ? "Could not confirm the DSH operation. Refresh or retry." : "未能确认 DSH 操作结果，请刷新或重试。";
}

export function dshSearchSummary(text: string) {
  const count = /^DSH · (\d+) 条片段$/.exec(text)?.[1];
  if (count) return "DSH · " + count + (count === "1" ? " excerpt" : " excerpts");
  if (text === "DSH 连接已变化，请重新配对") return "DSH connection changed. Pair again.";
  if (text === "DSH 检索未获授权") return "DSH search not authorized";
  if (text === "请从本轮消息摘取检索词") return "Use a phrase from this message";
  return text ? "DSH search unavailable" : "";
}
