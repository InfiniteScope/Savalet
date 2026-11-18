import type { AnswerUsage, ExecutionBudget, ModelTier } from "@savalet/contracts";

/**
 * 前缀缓存友好的提示词分段信封（稳定内容放前面，动态内容放后面）。
 */
export interface PromptEnvelope {
  stable_prefix: string[];
  dynamic_suffix: string[];
}

export interface GatewayResponse {
  text: string;
  usage: AnswerUsage;
}

export interface LlmGateway {
  generate(envelope: PromptEnvelope, budget: ExecutionBudget): Promise<GatewayResponse>;
}

/**
 * 按“静态在前、动态在后”顺序拼装消息，方便复用模型服务商的 Prompt Cache。
 */
export function assemblePromptMessages(envelope: PromptEnvelope): { system: string; user: string } {
  return {
    system: envelope.stable_prefix.filter(Boolean).join("\n\n"),
    user: envelope.dynamic_suffix.filter(Boolean).join("\n\n"),
  };
}

/**
 * 构建零模型调用的占位用量统计（供 DIRECT_QUERY 使用）。
 */
export function zeroModelUsage(latencyMs: number, tier: ModelTier = "none"): AnswerUsage {
  return {
    model_calls: 0,
    model_tier: tier,
    input_tokens: 0,
    output_tokens: 0,
    cached_tokens: 0,
    latency_ms: latencyMs,
  };
}
