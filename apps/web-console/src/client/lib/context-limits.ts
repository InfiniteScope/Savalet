/**
 * 模型上下文窗口上限推断与自动压缩阈值预设工具。
 *
 * - 支持 0（关闭自动压缩，仅手动触发）到当前启用模型最大上下文长度之间的任意数值；
 * - 若模型名称中显式包含上下文规格（如 `256k`、`1m`），优先按规格解析，其次按主流模型家族匹配。
 */

import type { HealthPayload, ModelRegistrySnapshot, PublicLlmModel } from "./types.ts";

export const MAX_CONTEXT_TOKEN_HARD_CAP = 2_000_000;
export const DEFAULT_MODEL_MAX_CONTEXT = 128_000;

export function inferModelMaxContextTokens(
  modelId: string | null | undefined,
  protocol?: string | null,
): number {
  const raw = (modelId ?? "").trim().toLowerCase();
  if (!raw) {
    return protocol === "gemini" ? 1_000_000 : protocol === "anthropic" ? 200_000 : DEFAULT_MODEL_MAX_CONTEXT;
  }

  // 1) 模型标识显式标注上下文大小（例如 qwen2.5-1m、moonshot-v1-128k、kimi-k2-256k）
  const explicitM = /(?:^|[-_:/\s])(\d+(?:\.\d+)?)m(?:$|[-_:/\s])/.exec(raw);
  if (explicitM) {
    const parsed = Math.round(Number(explicitM[1]) * 1_000_000);
    if (Number.isFinite(parsed) && parsed >= 32_000) {
      return Math.min(MAX_CONTEXT_TOKEN_HARD_CAP, parsed);
    }
  }
  const explicitK = /(?:^|[-_:/\s])(\d{2,4})k(?:$|[-_:/\s])/.exec(raw);
  if (explicitK) {
    const parsed = Number.parseInt(explicitK[1]!, 10) * 1_000;
    if (Number.isFinite(parsed) && parsed >= 8_000) {
      return Math.min(MAX_CONTEXT_TOKEN_HARD_CAP, parsed);
    }
  }

  // 2) 主流模型家族默认上下文上限
  if (
    raw.includes("gemini-1.5") ||
    raw.includes("gemini-2") ||
    raw.includes("gemini-3") ||
    raw.includes("gemini-4") ||
    raw.includes("gemini")
  ) {
    return 1_000_000;
  }
  if (raw.includes("deepseek-v4") || raw.includes("gpt-4.1") || raw.includes("gpt-5") || raw.includes("llama-4")) {
    return 1_000_000;
  }
  if (raw.includes("kimi-k2") || raw.includes("qwen3") || raw.includes("grok-4") || raw.includes("grok-3")) {
    return 256_000;
  }
  if (
    raw.includes("claude") ||
    /^o[134](?:$|[-_])/.test(raw) ||
    raw.includes("/o1") ||
    raw.includes("/o3") ||
    raw.includes("/o4") ||
    raw.includes("glm-4.5") ||
    raw.includes("glm-4.6")
  ) {
    return 200_000;
  }
  if (
    raw.includes("deepseek") ||
    raw.includes("gpt-4o") ||
    raw.includes("gpt-4-turbo") ||
    raw.includes("qwen") ||
    raw.includes("glm-4") ||
    raw.includes("mistral") ||
    raw.includes("llama-3")
  ) {
    return 128_000;
  }

  if (protocol === "gemini") return 1_000_000;
  if (protocol === "anthropic") return 200_000;
  return DEFAULT_MODEL_MAX_CONTEXT;
}

function findActiveModel(
  registry: ModelRegistrySnapshot | null,
  modelOverride?: string,
): PublicLlmModel | null {
  if (!registry || registry.llm_models.length === 0) return null;
  const models = registry.llm_models;
  const routing = registry.routing;

  if (modelOverride && modelOverride !== "auto" && modelOverride !== "fast" && modelOverride !== "main") {
    const pinned = models.find((m) => m.id === modelOverride || m.model_id === modelOverride);
    if (pinned) return pinned;
  }
  if (modelOverride === "fast" && routing.fast_model_id) {
    const fast = models.find((m) => m.id === routing.fast_model_id);
    if (fast) return fast;
  }
  if (routing.main_model_id) {
    const main = models.find((m) => m.id === routing.main_model_id);
    if (main) return main;
  }
  if (routing.default_model_id) {
    const def = models.find((m) => m.id === routing.default_model_id);
    if (def) return def;
  }
  return models.find((m) => m.verified) ?? models[0] ?? null;
}

export interface ActiveModelContextLimit {
  /** 滑块与输入框允许的最大值（不小于当前已保存阈值，避免截断已有配置）。 */
  maxTokens: number;
  /** 当前模型自身的推断上下文上限。 */
  inferredMaxTokens: number;
  /** 用于界面简要提示的模型名称。 */
  modelLabel: string;
}

export function resolveActiveModelContextLimit(input: {
  modelRegistry: ModelRegistrySnapshot | null;
  modelOverride?: string;
  health: HealthPayload | null;
  currentThreshold?: number;
}): ActiveModelContextLimit {
  const active = findActiveModel(input.modelRegistry, input.modelOverride);
  const rawModelId =
    active?.model_id ??
    input.health?.llm?.main_model ??
    input.health?.llm?.fast_model ??
    "";
  const modelLabel =
    active?.display_name?.trim() ||
    active?.model_id?.trim() ||
    input.health?.llm?.main_model?.trim() ||
    input.health?.llm?.fast_model?.trim() ||
    "Default";

  const inferredMaxTokens = inferModelMaxContextTokens(rawModelId, active?.protocol ?? null);
  const current =
    typeof input.currentThreshold === "number" && Number.isFinite(input.currentThreshold)
      ? Math.max(0, Math.floor(input.currentThreshold))
      : 0;
  const maxTokens = Math.min(MAX_CONTEXT_TOKEN_HARD_CAP, Math.max(inferredMaxTokens, current));
  return { maxTokens, inferredMaxTokens, modelLabel };
}

/** 根据模型上限生成精简预设档位（含 0 = 关闭自动压缩，最多 6 个选项，避免界面拥挤）。 */
export function buildContextThresholdPresets(maxTokens: number): number[] {
  const cap = Math.max(16_000, Math.min(MAX_CONTEXT_TOKEN_HARD_CAP, Math.round(maxTokens)));
  let candidates: number[];
  if (cap >= 1_000_000) {
    candidates = [0, 64_000, 128_000, 256_000, 512_000, cap];
  } else if (cap >= 256_000) {
    candidates = [0, 32_000, 64_000, 128_000, 256_000];
  } else if (cap >= 200_000) {
    candidates = [0, 32_000, 64_000, 128_000, cap];
  } else if (cap >= 128_000) {
    candidates = [0, 32_000, 64_000, 96_000, 128_000];
  } else {
    candidates = [0, Math.round(cap * 0.25), Math.round(cap * 0.5), Math.round(cap * 0.75), cap];
  }

  const unique: number[] = [];
  for (const val of candidates) {
    const clamped = Math.max(0, Math.min(cap, Math.round(val)));
    if (!unique.includes(clamped)) unique.push(clamped);
  }
  return unique;
}

export function sliderStepForMaxTokens(maxTokens: number): number {
  if (maxTokens >= 500_000) return 4_000;
  if (maxTokens >= 200_000) return 2_000;
  return 1_000;
}

export function formatContextTokensShort(tokens: number, lang: "zh" | "en" = "zh"): string {
  if (tokens <= 0) return lang === "en" ? "Off" : "关闭";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${Number(m.toFixed(2))}M`;
  }
  if (tokens >= 1_000) {
    const k = tokens / 1_000;
    return Number.isInteger(k) ? `${k}k` : `${Number(k.toFixed(1))}k`;
  }
  return `${tokens}`;
}
