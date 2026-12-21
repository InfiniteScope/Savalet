import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { isPromptHook, type PromptHook } from "./agent-clients.ts";

// Offline access is confined to the two fixed device-local controls. A
// project, event body or transcript path cannot select a file to read.
function localControl(file: string, optional = false) {
  let stat;
  try { stat = lstatSync(file); }
  catch (err) {
    if (optional && (err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024 ||
      relative(file, realpathSync(file))) throw Error("Invalid settings file");
  const fd = openSync(file, "r");
  try {
    const actual = fstatSync(fd);
    if (!actual.isFile() || actual.ino !== stat.ino || actual.dev !== stat.dev ||
        actual.size !== stat.size || actual.nlink !== 1) throw Error("Settings changed");
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw Error("Incomplete settings");
    const parsed = JSON.parse(bytes.toString());
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw Error("Invalid settings");
    return parsed;
  } finally { closeSync(fd); }
}

export function promptGrant(profile: string, id: PromptHook): number | undefined {
  if (!isPromptHook(id)) return;
  try {
    const dir = dirname(profile);
    const grant = localControl(join(dir, "agent-learning.json"))[id];
    if (!Number.isSafeInteger(grant?.since) || grant.since <= 0 || grant.since > Date.now() ||
        !Array.isArray(grant.handled) || grant.handled.length !== 0) return;
    // Missing settings use the server's default. An explicit opt-out wins
    // even when a crash prevented the normal removal of per-client grants.
    const settings = localControl(join(dir, "harness-settings.json"), true);
    const enabled = settings.safety?.auto_extract_profile_drafts;
    if (enabled === undefined || enabled === true) return grant.since;
  } catch { /* Missing, revoked, truncated or invalid authorization. */ }
  return;
}
