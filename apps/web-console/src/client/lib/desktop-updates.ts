import type { DesktopBuilds, DesktopTarget, UpdateAction, UpdateMode, UpdateState } from "./api.ts";

export const RELEASES_URL = "https://github.com/InfiniteScope/Savalet/releases";
export const RETRY_INTERVAL = 15 * 60_000;
const DAY = 24 * 60 * 60_000;
const STARTUP_BACKOFF = [2_000, 8_000, 30_000, 120_000];

type Snapshot = Pick<UpdateState, "mode" | "phase" | "can_download">;

export function bridgeRetryDelay(state: Snapshot | undefined, attempts: number) {
  if (state && (state.phase !== "idle" || state.mode === "manual")) return null;
  return STARTUP_BACKOFF[attempts] ?? null;
}

export function resumeAutoChecks(previous: UpdateMode | undefined, state: Snapshot | undefined) {
  return previous === "manual" && state?.phase === "idle" && state.mode !== "manual";
}

export function nextAutoCheck(state: Snapshot, retries: number) {
  if (state.mode === "manual") return null;
  switch (state.phase) {
    case "check_failed": return retries < 3 ? RETRY_INTERVAL : DAY;
    case "available": return state.can_download === false ? DAY : null;
    case "idle":
    case "saved":
    case "current": return DAY;
    default: return null;
  }
}

export function canRetryDownload(state: UpdateState) {
  // Older hosts could not distinguish signature failures from interrupted downloads.
  return state.phase === "download_failed" && !!state.next &&
    (state.issue === "network" || state.issue === "download" || state.issue === "install");
}

function targetFor(platform: string, arch?: string): DesktopTarget | undefined {
  if (/^win/i.test(platform)) return "win-x64";
  const cpu = arch || platform.split(/\s+/).at(-1);
  const suffix = cpu === "aarch64" || cpu === "arm64" ? "arm64"
    : cpu === "x86_64" || cpu === "x64" ? "x64" : undefined;
  if (!suffix) return;
  if (/mac/i.test(platform)) return `mac-${suffix}`;
  if (/linux/i.test(platform)) return `linux-${suffix}`;
}

const validVersion = (s?: string | null): s is string =>
  typeof s === "string" && /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(s);

// Older development hosts and non-Windows shells have no native installer.
// The public catalog can report a version, but can never authorize an installation.
export async function resolveUpdate(
  raw: UpdateState, action: UpdateAction, previous: UpdateState | undefined,
  fallback: string, readCatalog: () => Promise<DesktopBuilds>,
): Promise<UpdateState> {
  if (raw.phase !== "disabled") return raw;
  const last = previous?.can_download === false && raw.version === previous.version ? previous : undefined;
  const mode = action === "mode-manual" ? "manual" : action === "mode-check" ? "check"
    : last?.mode ?? (raw.mode === "manual" ? "manual" : "check");
  const state: UpdateState = {
    ...raw, phase: "idle", next: null, issue: null, received: 0, total: null,
    ...last, mode, installable: false, can_download: false,
  };
  if (action !== "check" && (action !== "auto" || mode === "manual")) return state;
  const target = targetFor(raw.platform || fallback, raw.arch);
  let builds: DesktopBuilds;
  try {
    builds = await readCatalog();
  } catch {
    return { ...state, phase: "check_failed", issue: "network" };
  }
  const version = target && builds[target]?.version;
  if (!validVersion(version) || !validVersion(raw.version) ||
      version.localeCompare(last?.next ?? raw.version, "en", { numeric: true }) < 0) {
    return { ...state, phase: "check_failed", issue: "manifest" };
  }
  return version === raw.version
    ? { ...state, phase: "current", issue: null, next: null }
    : { ...state, phase: "available", issue: null, next: version };
}

// Only construct links for the main repository's exact platform filenames.
// Never let a stale public index replace a newer version found by the updater.
export function installerLink(state: UpdateState | undefined, fallback: string, builds?: DesktopBuilds) {
  const target = targetFor(state?.platform || fallback, state?.arch);
  if (!target) return;
  const published = builds?.[target];
  const offered = state && (state.can_download === false || ["available", "downloading", "download_failed", "ready", "saving", "saved", "installing"].includes(state.phase))
    ? state.next : undefined;
  const versions = [state?.version, offered, published?.version].filter(validVersion);
  const version = versions.sort((a, b) => b.localeCompare(a, "en", { numeric: true }))[0];
  if (!version) return;
  const [os, cpu] = target.split("-");
  const label = os === "win" ? "Windows x64" : os === "mac" ? (cpu === "arm64" ? "macOS · Apple Silicon" : "macOS · Intel") : "Linux " + cpu;
  const filename = os === "win" ? `Savalet_${version}_x64-setup.exe`
    : os === "mac" ? `Savalet-${version}-macOS-${cpu}.dmg` : `Savalet-${version}-Linux-${cpu}.deb`;
  const base = `${RELEASES_URL}/download/v${version}/`;
  return {
    filename, label, target, version, url: base + filename, checksums: base + "SHA256SUMS",
    current: version === state?.version, preview: version === published?.version && published.preview,
  };
}

export function manualDownload(platform: string, en: boolean) {
  const windows = /^win/i.test(platform);
  const url = "https://savalet.infinitescope.site/" + (windows ? "#windows" : "#beta");
  const hint = windows
    ? en ? "Choose Windows x64. In GitHub Assets, download the file ending in x64-setup.exe."
      : "选择 Windows x64。在 GitHub 发布页的 Assets 下，下载以 x64-setup.exe 结尾的安装包。"
    : /mac/i.test(platform)
    ? en ? "Choose the macOS .dmg for Apple silicon (arm64) or Intel (x64)."
      : "选择 macOS 的 .dmg 安装包。苹果芯片选 arm64，Intel 芯片选 x64。"
    : /linux/i.test(platform)
    ? en ? "On Debian or Ubuntu, choose the Linux .deb for your processor (x64 or arm64)."
      : "Debian 或 Ubuntu 用户请按处理器选择 Linux 的 x64 或 arm64 版 .deb 安装包。"
    : en ? "Choose your system and processor on the downloads page."
      : "进入官网下载页，按操作系统和处理器选择安装包。";
  return { url, hint };
}

export function updateMessage(state: UpdateState, en: boolean, installer?: ReturnType<typeof installerLink>): string {
  const tr = (zh: string, english: string) => en ? english : zh;
  const mb = (value: number) => (value / 1048576).toFixed(1);
  switch (state.phase) {
    case "disabled":
    case "idle": return tr("尚未检查更新", "Not checked yet");
    case "checking": return tr("正在检查更新…", "Checking for updates…");
    case "current":
      if (installer && !installer.current) {
        return tr(`官网已发布 ${installer.version}，可在下方手动下载。`, `Version ${installer.version} is available for manual download below.`);
      }
      if (state.channel === "stable") return tr("已是最新正式版", "Up to date on the stable channel");
      return tr("已是最新版本", "Up to date");
    case "available": return state.can_download === false
      ? tr("发现新版本，可在下方手动下载。", "Update available. Download it below.")
      : tr("发现新版本", "Update available");
    case "downloading": return tr("正在下载", "Downloading") + " " + mb(state.received) + (state.total ? " / " + mb(state.total) : "") + " MB";
    case "ready":
      if (state.issue === "save") return tr("未能保存，请检查目录权限或选择没有同名文件的目录。", "Choose a writable folder without a file of the same name.");
      return state.installable === false
        ? tr("签名已验证，可以保存安装包", "Signature verified. Ready to save")
        : tr("签名已验证，可以安装", "Signature verified. Ready to install");
    case "saving": return tr("正在保存安装包…", "Saving installer…");
    case "saved": return tr("安装包已保存", "Installer saved");
    case "installing": return tr("正在启动安装程序…", "Starting installer…");
    case "check_failed":
    case "download_failed":
      switch (state.issue) {
        case "network": return tr("无法连接更新服务，请检查网络后重试。", "Could not reach the update service. Check your connection and retry.");
        case "manifest": return tr("更新清单不可用，请稍后重试或前往 GitHub 发布页核对版本。", "Update information unavailable. Retry later or check GitHub Releases.");
        case "signature": return tr("安装包未通过签名校验，已停止更新。请勿运行该文件。", "Signature verification failed. Update stopped. Do not run this file.");
        case "install": return tr("安装程序未能启动，请保存工作后手动安装。", "Could not start the installer. Save your work and install manually.");
        case "download": return tr("安装包下载失败，请重试或在下方手动下载。", "Download failed. Retry or download manually below.");
        default: return state.phase === "check_failed"
          ? tr("未能检查更新，请稍后重试。", "Could not check for updates. Try again later.")
          : tr("未能完成更新，请重新检查或在下方手动下载。", "Could not complete the update. Check again or download manually below.");
      }
  }
}
