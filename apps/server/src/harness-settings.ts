import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ReasoningEffort } from "@savalet/contracts";

export type { ReasoningEffort } from "@savalet/contracts";

/**
 * Savalet Agent Harness 个性化运行设置存储（对标 Claude Code / Codex / Kimi Code）。
 *
 * - 持久化于 `<data_dir>/harness-settings.json`；
 * - 仅允许已鉴权主人读写，公开访客永远隔离（不读取主人自定义指令与编排偏置）；
 * - 严格守住安全红线：自定义指令注入在不可覆盖的系统安全底线之后，严禁削弱任何权限校验；
 * - `onboarding.getting_started_seen` 记录首次使用引导的一次性完成状态（独立于端口与浏览器本地存储）：
 *   1) 若磁盘已有非空旧版持久化设置（缺少 `onboarding` 字段），默认视为 `true` 以免打扰已配置的老用户；
 *   2) 若服务端启动时检测到已有历史会话或用户已配置模型（`assume_getting_started_seen: true`），在无显式磁盘记录时默认视为 `true`；
 *   3) 若无上述可靠历史使用信号，则默认 `false`，按首次引导功能上线后的首次访问弹出一次；
 *   4) 磁盘显式保存的布尔值始终优先；重置 Harness 设置不会清空 `onboarding.getting_started_seen`。
 */

export type ResponseTone = "partner" | "concise" | "deep" | "academic";
export type OutputLanguagePref = "auto" | "zh" | "en";
export type CitationDensity = "standard" | "strict" | "minimal";
export type DefaultPermissionMode = "controlled_write" | "read_only";

export interface HarnessInstructionsSettings {
  tone: ResponseTone;
  output_language: OutputLanguagePref;
  citation_density: CitationDensity;
  /** 全局自定义指令（类似 CLAUDE.md / AGENTS.md），最多 4000 字符，仅对主人会话生效。 */
  custom_prompt: string;
}

export interface HarnessOrchestrationSettings {
  /** AGENT_LOOP 最大取证步数（0 自动，2–32 固定）。 */
  max_agent_steps: number;
  /** 单次回复最大输出 Token（0 = 跟随路由默认，否则 1024–65536）。 */
  max_output_tokens: number;
  /** 采样温度（0.0–1.2，默认 0.2）。 */
  temperature: number;
  /** 思考/推理努力度（auto | low | medium | high）。 */
  reasoning_effort: ReasoningEffort;
  /** 单步模型超时上限（秒，15–180，默认 60）。 */
  step_timeout_sec: number;
  /** 上下文压缩时保留的最近原文尾窗轮数（2–8，默认 4）。 */
  compaction_tail_turns: number;
  /** 规则未命中时是否允许调用 fast 模型兜底路由分类。 */
  enable_model_router_fallback: boolean;
}

export interface HarnessSafetySettings {
  /** 新建对话默认写权限模式（受控写入逐次确认 | 严格只读）。 */
  default_permission_mode: DefaultPermissionMode;
  /** 新建对话默认是否开启「仅限知识库内回答」。 */
  default_strict_grounding: boolean;
  /** 是否允许执行站外安全联网检索（关闭则强制拦截外网请求）。 */
  allow_web_search: boolean;
  /** 对话结束后是否后台 0-LLM 自动提炼用户画像草稿。 */
  auto_extract_profile_drafts: boolean;
  /** 允许受信任的本机外部 Agent 批注免审直接 active（默认关闭，仅写入 Savalet 独立批注层，绝不改原文件）。 */
  auto_approve_local_agent_annotations: boolean;
}

export interface HarnessOnboardingSettings {
  /** 是否已完成、跳过或关闭首次引导（手动重播不受此状态限制）。 */
  getting_started_seen: boolean;
}

/** 用户自定义的全局快捷键覆盖映射（动作 ID → 规范组合键，如 `Mod+B`；未列出则使用内置默认）。 */
export type HarnessShortcutsSettings = Record<string, string>;
/** 局部更新时允许传 `null` 或空字符串以恢复对应动作的默认快捷键。 */
export type HarnessShortcutsPatch = Record<string, string | null>;

export interface HarnessSettingsSnapshot {
  schema_version: "savalet.harness_settings.v1";
  updated_at: string;
  instructions: HarnessInstructionsSettings;
  orchestration: HarnessOrchestrationSettings;
  safety: HarnessSafetySettings;
  onboarding: HarnessOnboardingSettings;
  shortcuts: HarnessShortcutsSettings;
}

export interface HarnessSettingsPatch {
  instructions?: Partial<HarnessInstructionsSettings>;
  orchestration?: Partial<HarnessOrchestrationSettings>;
  safety?: Partial<HarnessSafetySettings>;
  onboarding?: Partial<HarnessOnboardingSettings>;
  shortcuts?: HarnessShortcutsPatch;
}

export type ParseHarnessSettingsPatchResult =
  | { ok: true; patch: HarnessSettingsPatch }
  | { ok: false; field: string; message: string };

export type HarnessSettingsSection =
  | "instructions"
  | "orchestration"
  | "safety"
  | "shortcuts"
  | "all";

export interface HarnessSettingsStore {
  getSnapshot(): HarnessSettingsSnapshot;
  update(patch: HarnessSettingsPatch): HarnessSettingsSnapshot;
  reset(section?: HarnessSettingsSection): HarnessSettingsSnapshot;
}

export interface HarnessSettingsStoreOptions {
  file_path?: string;
  now?: () => Date;
  /** 尚无显式 onboarding 记录时（如已有历史会话或用户已配置模型），默认视为已看过首次引导。 */
  assume_getting_started_seen?: boolean;
}

export const DEFAULT_HARNESS_INSTRUCTIONS: HarnessInstructionsSettings = {
  tone: "partner",
  output_language: "auto",
  citation_density: "standard",
  custom_prompt: "",
};

export const DEFAULT_HARNESS_ORCHESTRATION: HarnessOrchestrationSettings = {
  max_agent_steps: 0,
  max_output_tokens: 0,
  temperature: 0.2,
  reasoning_effort: "auto",
  step_timeout_sec: 60,
  compaction_tail_turns: 4,
  enable_model_router_fallback: true,
};

export const DEFAULT_HARNESS_SAFETY: HarnessSafetySettings = {
  default_permission_mode: "controlled_write",
  default_strict_grounding: false,
  allow_web_search: true,
  auto_extract_profile_drafts: true,
  auto_approve_local_agent_annotations: false,
};

export const DEFAULT_HARNESS_ONBOARDING: HarnessOnboardingSettings = {
  getting_started_seen: false,
};

export const DEFAULT_HARNESS_SHORTCUTS: HarnessShortcutsSettings = {};

const SHORTCUT_ACTION_ID_RE = /^[a-z][a-z0-9_]{1,40}$/;
const SHORTCUT_COMBO_RE = /^[A-Za-z0-9+\-,./;'[\]\\`= ]{1,40}$/;
const MAX_SHORTCUT_OVERRIDES = 32;

const VALID_TONES: ReadonlySet<string> = new Set(["partner", "concise", "deep", "academic"]);
const VALID_LANGS: ReadonlySet<string> = new Set(["auto", "zh", "en"]);
const VALID_CITATIONS: ReadonlySet<string> = new Set(["standard", "strict", "minimal"]);
const VALID_EFFORTS: ReadonlySet<string> = new Set(["auto", "low", "medium", "high"]);
const VALID_PERMS: ReadonlySet<string> = new Set(["controlled_write", "read_only"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num =
    typeof value === "number" && Number.isFinite(value)
      ? Math.round(value)
      : typeof value === "string" && value.trim().length > 0
        ? Math.round(Number(value))
        : NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function clampFloat(value: unknown, min: number, max: number, fallback: number, digits = 2): number {
  const num =
    typeof value === "number" && Number.isFinite(value)
      ? value
      : typeof value === "string" && value.trim().length > 0
        ? Number(value)
        : NaN;
  if (!Number.isFinite(num)) return fallback;
  const clamped = Math.max(min, Math.min(max, num));
  return Number(clamped.toFixed(digits));
}

function normalizeCustomPrompt(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  // 移除不可见控制字符（保留换行与制表符），限制 4000 字避免提示词前缀膨胀。
  const cleaned = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  return cleaned.trim().slice(0, 4000);
}

export function normalizeHarnessInstructions(
  raw: unknown,
  base: HarnessInstructionsSettings = DEFAULT_HARNESS_INSTRUCTIONS,
): HarnessInstructionsSettings {
  if (!isRecord(raw)) return { ...base };
  return {
    tone:
      typeof raw.tone === "string" && VALID_TONES.has(raw.tone)
        ? (raw.tone as ResponseTone)
        : base.tone,
    output_language:
      typeof raw.output_language === "string" && VALID_LANGS.has(raw.output_language)
        ? (raw.output_language as OutputLanguagePref)
        : base.output_language,
    citation_density:
      typeof raw.citation_density === "string" && VALID_CITATIONS.has(raw.citation_density)
        ? (raw.citation_density as CitationDensity)
        : base.citation_density,
    custom_prompt: normalizeCustomPrompt(raw.custom_prompt, base.custom_prompt),
  };
}

export function normalizeHarnessOrchestration(
  raw: unknown,
  base: HarnessOrchestrationSettings = DEFAULT_HARNESS_ORCHESTRATION,
): HarnessOrchestrationSettings {
  if (!isRecord(raw)) return { ...base };
  const rawMaxOut =
    raw.max_output_tokens === 0 || raw.max_output_tokens === "0"
      ? 0
      : clampInt(raw.max_output_tokens, 1024, 65536, base.max_output_tokens);
  return {
    max_agent_steps: raw.max_agent_steps === 0 ? 0 : clampInt(raw.max_agent_steps, 2, 32, base.max_agent_steps),
    max_output_tokens: raw.max_output_tokens === undefined ? base.max_output_tokens : rawMaxOut,
    temperature: clampFloat(raw.temperature, 0.0, 1.2, base.temperature, 2),
    reasoning_effort:
      typeof raw.reasoning_effort === "string" && VALID_EFFORTS.has(raw.reasoning_effort)
        ? (raw.reasoning_effort as ReasoningEffort)
        : base.reasoning_effort,
    step_timeout_sec: clampInt(raw.step_timeout_sec, 15, 180, base.step_timeout_sec),
    compaction_tail_turns: clampInt(raw.compaction_tail_turns, 2, 8, base.compaction_tail_turns),
    enable_model_router_fallback:
      typeof raw.enable_model_router_fallback === "boolean"
        ? raw.enable_model_router_fallback
        : base.enable_model_router_fallback,
  };
}

export function normalizeHarnessSafety(
  raw: unknown,
  base: HarnessSafetySettings = DEFAULT_HARNESS_SAFETY,
): HarnessSafetySettings {
  if (!isRecord(raw)) return { ...base };
  return {
    default_permission_mode:
      typeof raw.default_permission_mode === "string" && VALID_PERMS.has(raw.default_permission_mode)
        ? (raw.default_permission_mode as DefaultPermissionMode)
        : base.default_permission_mode,
    default_strict_grounding:
      typeof raw.default_strict_grounding === "boolean"
        ? raw.default_strict_grounding
        : base.default_strict_grounding,
    allow_web_search:
      typeof raw.allow_web_search === "boolean" ? raw.allow_web_search : base.allow_web_search,
    auto_extract_profile_drafts:
      typeof raw.auto_extract_profile_drafts === "boolean"
        ? raw.auto_extract_profile_drafts
        : base.auto_extract_profile_drafts,
    auto_approve_local_agent_annotations:
      typeof raw.auto_approve_local_agent_annotations === "boolean"
        ? raw.auto_approve_local_agent_annotations
        : base.auto_approve_local_agent_annotations,
  };
}

export function normalizeHarnessOnboarding(
  raw: unknown,
  base: HarnessOnboardingSettings = DEFAULT_HARNESS_ONBOARDING,
): HarnessOnboardingSettings {
  if (!isRecord(raw)) return { ...base };
  return {
    getting_started_seen:
      typeof raw.getting_started_seen === "boolean"
        ? raw.getting_started_seen
        : base.getting_started_seen,
  };
}

export function normalizeHarnessShortcuts(
  raw: unknown,
  base: HarnessShortcutsSettings = DEFAULT_HARNESS_SHORTCUTS,
): HarnessShortcutsSettings {
  if (!isRecord(raw)) return { ...base };
  const next: HarnessShortcutsSettings = { ...base };
  for (const [actionId, value] of Object.entries(raw)) {
    if (!SHORTCUT_ACTION_ID_RE.test(actionId)) continue;
    if (value === null) {
      delete next[actionId];
      continue;
    }
    if (typeof value !== "string") continue;
    const cleaned = value.trim();
    if (cleaned.length === 0) {
      delete next[actionId];
      continue;
    }
    if (!SHORTCUT_COMBO_RE.test(cleaned)) continue;
    if (!(actionId in next) && Object.keys(next).length >= MAX_SHORTCUT_OVERRIDES) continue;
    next[actionId] = cleaned;
  }
  return next;
}

export function parseHarnessSettingsPatch(raw: unknown): ParseHarnessSettingsPatchResult {
  if (!isRecord(raw)) {
    return { ok: false, field: "body", message: "请求体必须是 JSON 对象" };
  }
  const patch: HarnessSettingsPatch = {};
  if (raw.instructions !== undefined) {
    if (!isRecord(raw.instructions)) {
      return { ok: false, field: "instructions", message: "instructions 必须是对象" };
    }
    patch.instructions = raw.instructions as Partial<HarnessInstructionsSettings>;
  }
  if (raw.orchestration !== undefined) {
    if (!isRecord(raw.orchestration)) {
      return { ok: false, field: "orchestration", message: "orchestration 必须是对象" };
    }
    patch.orchestration = raw.orchestration as Partial<HarnessOrchestrationSettings>;
  }
  if (raw.safety !== undefined) {
    if (!isRecord(raw.safety)) {
      return { ok: false, field: "safety", message: "safety 必须是对象" };
    }
    patch.safety = raw.safety as Partial<HarnessSafetySettings>;
  }
  if (raw.onboarding !== undefined) {
    if (!isRecord(raw.onboarding)) {
      return { ok: false, field: "onboarding", message: "onboarding 必须是对象" };
    }
    const onboarding: Partial<HarnessOnboardingSettings> = {};
    for (const [key, value] of Object.entries(raw.onboarding)) {
      if (key !== "getting_started_seen") {
        return {
          ok: false,
          field: `onboarding.${key}`,
          message: `不支持的 onboarding 字段：${key}`,
        };
      }
      if (typeof value !== "boolean") {
        return {
          ok: false,
          field: "onboarding.getting_started_seen",
          message: "onboarding.getting_started_seen 必须是布尔值",
        };
      }
      onboarding.getting_started_seen = value;
    }
    patch.onboarding = onboarding;
  }
  if (raw.shortcuts !== undefined) {
    if (!isRecord(raw.shortcuts)) {
      return { ok: false, field: "shortcuts", message: "shortcuts 必须是对象" };
    }
    const shortcuts: HarnessShortcutsPatch = {};
    let entryCount = 0;
    for (const [key, value] of Object.entries(raw.shortcuts)) {
      if (!SHORTCUT_ACTION_ID_RE.test(key)) {
        return {
          ok: false,
          field: `shortcuts.${key}`,
          message: `非法的快捷键动作 ID：${key}`,
        };
      }
      entryCount += 1;
      if (entryCount > MAX_SHORTCUT_OVERRIDES) {
        return {
          ok: false,
          field: "shortcuts",
          message: `自定义快捷键条目不能超过 ${MAX_SHORTCUT_OVERRIDES} 项`,
        };
      }
      if (value === null) {
        shortcuts[key] = null;
        continue;
      }
      if (typeof value !== "string") {
        return {
          ok: false,
          field: `shortcuts.${key}`,
          message: "快捷键绑定必须是字符串或 null",
        };
      }
      const trimmed = value.trim();
      if (trimmed.length > 0 && !SHORTCUT_COMBO_RE.test(trimmed)) {
        return {
          ok: false,
          field: `shortcuts.${key}`,
          message: `快捷键组合格式不合法：${trimmed}`,
        };
      }
      shortcuts[key] = trimmed;
    }
    patch.shortcuts = shortcuts;
  }
  return { ok: true, patch };
}

function hasLegacyPersistedSettings(raw: Record<string, unknown>): boolean {
  return (
    isRecord(raw.instructions) ||
    isRecord(raw.orchestration) ||
    isRecord(raw.safety) ||
    (typeof raw.schema_version === "string" && raw.schema_version.trim().length > 0)
  );
}

export function createHarnessSettingsStore(
  options: HarnessSettingsStoreOptions = {},
): HarnessSettingsStore {
  const clock = options.now ?? (() => new Date());
  const filePath = options.file_path;
  const assumeGettingStartedSeen = options.assume_getting_started_seen === true;

  function makeDefaults(): HarnessSettingsSnapshot {
    return {
      schema_version: "savalet.harness_settings.v1",
      updated_at: clock().toISOString(),
      instructions: { ...DEFAULT_HARNESS_INSTRUCTIONS },
      orchestration: { ...DEFAULT_HARNESS_ORCHESTRATION },
      safety: { ...DEFAULT_HARNESS_SAFETY },
      onboarding: {
        getting_started_seen: assumeGettingStartedSeen,
      },
      shortcuts: { ...DEFAULT_HARNESS_SHORTCUTS },
    };
  }

  let state: HarnessSettingsSnapshot = makeDefaults();

  if (filePath && existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      if (isRecord(parsed)) {
        const hasExplicitOnboarding =
          isRecord(parsed.onboarding) &&
          typeof parsed.onboarding.getting_started_seen === "boolean";
        const fallbackOnboarding: HarnessOnboardingSettings = {
          getting_started_seen: assumeGettingStartedSeen || hasLegacyPersistedSettings(parsed),
        };
        state = {
          schema_version: "savalet.harness_settings.v1",
          updated_at:
            typeof parsed.updated_at === "string" && parsed.updated_at.trim().length > 0
              ? parsed.updated_at
              : clock().toISOString(),
          instructions: normalizeHarnessInstructions(parsed.instructions),
          orchestration: normalizeHarnessOrchestration(parsed.orchestration),
          safety: normalizeHarnessSafety(parsed.safety),
          onboarding: hasExplicitOnboarding
            ? normalizeHarnessOnboarding(parsed.onboarding)
            : fallbackOnboarding,
          shortcuts: normalizeHarnessShortcuts(parsed.shortcuts),
        };
      }
    } catch {
      // 配置文件损坏时安全回退默认，避免阻断启动。
      state = makeDefaults();
    }
  }

  function persistSnapshot(candidate: HarnessSettingsSnapshot): void {
    if (!filePath) return;
    const dir = dirname(filePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(candidate, null, 2)}\n`, "utf8");
    renameSync(tmp, filePath);
  }

  function cloneState(): HarnessSettingsSnapshot {
    return {
      schema_version: "savalet.harness_settings.v1",
      updated_at: state.updated_at,
      instructions: { ...state.instructions },
      orchestration: { ...state.orchestration },
      safety: { ...state.safety },
      onboarding: { ...state.onboarding },
      shortcuts: { ...state.shortcuts },
    };
  }

  return {
    getSnapshot(): HarnessSettingsSnapshot {
      return cloneState();
    },

    update(patch: HarnessSettingsPatch): HarnessSettingsSnapshot {
      const candidate: HarnessSettingsSnapshot = {
        schema_version: "savalet.harness_settings.v1",
        updated_at: clock().toISOString(),
        instructions: patch.instructions
          ? normalizeHarnessInstructions(patch.instructions, state.instructions)
          : { ...state.instructions },
        orchestration: patch.orchestration
          ? normalizeHarnessOrchestration(patch.orchestration, state.orchestration)
          : { ...state.orchestration },
        safety: patch.safety
          ? normalizeHarnessSafety(patch.safety, state.safety)
          : { ...state.safety },
        onboarding: patch.onboarding
          ? normalizeHarnessOnboarding(patch.onboarding, state.onboarding)
          : { ...state.onboarding },
        shortcuts: patch.shortcuts
          ? normalizeHarnessShortcuts(patch.shortcuts, state.shortcuts)
          : { ...state.shortcuts },
      };
      // 先原子落盘再发布内存态，避免写入失败时内存被脏改。
      persistSnapshot(candidate);
      state = candidate;
      return cloneState();
    },

    reset(section: HarnessSettingsSection = "all"): HarnessSettingsSnapshot {
      const defaults = makeDefaults();
      const preservedOnboarding: HarnessOnboardingSettings = { ...state.onboarding };
      const candidate: HarnessSettingsSnapshot =
        section === "all"
          ? { ...defaults, onboarding: preservedOnboarding }
          : {
              ...cloneState(),
              updated_at: defaults.updated_at,
              [section]: defaults[section],
              onboarding: preservedOnboarding,
            };
      persistSnapshot(candidate);
      state = candidate;
      return cloneState();
    },
  };
}
