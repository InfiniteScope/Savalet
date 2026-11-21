/**
 * 兼容模式（服务端尚未提供 `/api/auth/*`）下的一次性 Token 暂存。
 *
 * 只使用 `sessionStorage`：关闭标签页即失效，绝不写入浏览器本地持久化存储。
 * 正常路径（local 自动鉴权 / server 会话 Cookie）完全不会触碰这里。
 */
const LEGACY_TOKEN_KEY = "savalet.owner_token";

export function readLegacyToken(): string {
  try {
    return sessionStorage.getItem(LEGACY_TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

export function writeLegacyToken(token: string): void {
  try {
    if (token.length > 0) sessionStorage.setItem(LEGACY_TOKEN_KEY, token);
    else sessionStorage.removeItem(LEGACY_TOKEN_KEY);
  } catch {
    /* 浏览器禁用 sessionStorage 时，Token 仅在内存中生效。 */
  }
}

export function clearLegacyToken(): void {
  writeLegacyToken("");
}
