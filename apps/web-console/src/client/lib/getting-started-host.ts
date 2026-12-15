import type { HarnessSettingsSnapshot } from "./types.ts";
import type { UiLanguage } from "./theme.ts";

/**
 * 首次使用引导（GettingStarted）宿主判定与状态合并纯逻辑。
 *
 * - 状态完全以服务端主人鉴权的 `harness-settings` 为准，不写入浏览器本地存储，天然独立于端口；
 * - 仅在主人视角确认、初始化数据就绪且无重叠弹窗时自动弹出一次；
 * - 仅合并 `onboarding` 字段并保持其余设置段引用不变，避免覆盖用户在设置窗口中尚未保存的草稿。
 */

export type GettingStartedOpenSource = "auto" | "replay";
export type GettingStartedPostCloseTab = "help" | "models" | null;
export type GettingStartedAutoDecision = "wait" | "open" | "skip";

export interface GettingStartedAutoCheckInput {
  authReady: boolean;
  ownerView: boolean;
  publicAtlasRoute: boolean;
  harnessLoaded: boolean;
  sessionsLoaded: boolean;
  harnessSettings: HarnessSettingsSnapshot | null;
  savedSessionsCount: number;
  hasBlockingOverlay: boolean;
  guideOpen: boolean;
  autoDecided: boolean;
}

export function evaluateGettingStartedAutoOpen(
  input: GettingStartedAutoCheckInput,
): GettingStartedAutoDecision {
  if (input.autoDecided || input.guideOpen) return "skip";
  if (!input.authReady || !input.ownerView || input.publicAtlasRoute) return "wait";
  if (!input.harnessLoaded || !input.sessionsLoaded) return "wait";
  if (!input.harnessSettings) return "skip";
  if (input.harnessSettings.onboarding?.getting_started_seen !== false) return "skip";
  if (input.savedSessionsCount > 0) return "skip";
  if (input.hasBlockingOverlay) return "skip";
  return "open";
}

export function shouldPersistGettingStartedSeen(input: {
  ownerView: boolean;
  harnessSettings: HarnessSettingsSnapshot | null;
  persistedLocally: boolean;
}): boolean {
  if (!input.ownerView) return false;
  if (input.persistedLocally) return false;
  if (input.harnessSettings?.onboarding?.getting_started_seen === true) return false;
  return true;
}

export function resolveGuideCloseDestination(
  source: GettingStartedOpenSource | null,
  action: "dismiss" | "open_models",
): GettingStartedPostCloseTab {
  if (action === "open_models") return "models";
  if (source === "replay") return "help";
  return null;
}

/**
 * 仅合并 `onboarding` 与 `updated_at`，保持 `instructions` / `orchestration` / `safety`
 * 对象引用不变，避免设置子面板的草稿同步 effect 误覆写用户未保存的编辑内容。
 */
export function mergeOnboardingSnapshot(
  prev: HarnessSettingsSnapshot | null,
  incoming: HarnessSettingsSnapshot,
): HarnessSettingsSnapshot {
  if (!prev) return incoming;
  return {
    ...prev,
    updated_at: incoming.updated_at || prev.updated_at,
    onboarding: incoming.onboarding ?? { getting_started_seen: true },
  };
}

/**
 * 合并拉取或回传的 Harness 设置快照：一旦本会话已确认持久化 `getting_started_seen: true`，
 * 防止乱序返回的旧响应把状态回退为 `false`。
 */
export function mergeFetchedHarnessSettings(
  prev: HarnessSettingsSnapshot | null,
  fetched: HarnessSettingsSnapshot,
  localSeenConfirmed: boolean,
): HarnessSettingsSnapshot {
  if (!localSeenConfirmed || fetched.onboarding?.getting_started_seen === true) {
    return fetched;
  }
  return {
    ...fetched,
    onboarding: {
      ...(fetched.onboarding ?? prev?.onboarding ?? {}),
      getting_started_seen: true,
    },
  };
}

export function shouldBlockGlobalShortcuts(state: {
  settingsOpen: boolean;
  guideOpen: boolean;
  loginOpen: boolean;
  approvalOpen: boolean;
}): boolean {
  return state.settingsOpen || state.guideOpen || state.loginOpen || state.approvalOpen;
}

export function gettingStartedSaveFailedMessage(language: UiLanguage): string {
  return language === "en"
    ? "Guide closed, but completion state could not be saved and may appear again next launch."
    : "已关闭引导，但完成状态暂未保存，下次启动可能会再次提示。";
}
