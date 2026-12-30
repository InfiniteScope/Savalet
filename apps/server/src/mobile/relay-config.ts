import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
export type RelayConfig = { host: string; token: string; until?: number };
export const DEFAULT_HOST = "savalet.infinitescope.site";

export function relayConfig(file: string | undefined): RelayConfig | undefined {
  if (!file || !isAbsolute(file)) return;
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 2048) return;
    const { host, token, until } = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    if (typeof host !== "string" || host.length > 253 || !host.includes(".") || /\.localhost$/i.test(host) ||
        host.split(".").some(v => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(v)) ||
        !/^[a-z]/i.test(host.split(".").at(-1) ?? "") || typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token) ||
        (until !== undefined && (!Number.isSafeInteger(until) || until <= Date.now()))) return;
    return { host: host.toLowerCase(), token, until };
  } catch { return; }
}
