import { homedir } from "node:os";
import { posix, win32 } from "node:path";

/** Match Tauri's app_local_data_dir for installed helpers launched outside the desktop. */
export function desktopDataParent(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string {
  if (platform === "win32") {
    const root = env.LOCALAPPDATA;
    return root && win32.isAbsolute(root) ? root : win32.join(home, "AppData", "Local");
  }
  if (platform === "darwin") return posix.join(home, "Library", "Application Support");
  const root = env.XDG_DATA_HOME;
  return root && posix.isAbsolute(root) ? root : posix.join(home, ".local", "share");
}
