import type { AnswerUsage, ExecutionBudget, ModelTier, ReasoningEffort, ToolCall } from "@savalet/contracts";

/** 多轮历史消息（置于稳定系统前缀之后、本轮动态证据与提问之前，最大化命中前缀缓存）。 */
export interface PromptHistoryMessage {
  role: "user" | "assistant";
  content: string;
}

/**
 * 前缀缓存友好的提示词分段信封（稳定内容放前面，单调追加历史放中间，动态内容放最后）。
 */
export interface PromptEnvelope {
  stable_prefix: string[];
  history?: PromptHistoryMessage[];
  dynamic_suffix: string[];
  /** Transient projection of the current step's already rendered read receipts.
   * Never stored in conversation history. No arguments, provider IDs or reasoning. */
  read_receipts?: {
    summary: string;
    block: string;
    entries: readonly { name: string; wire: string; step: number; text: string }[];
  };
}

export type LlmToolCall = ToolCall;

export interface GatewayToolSpec {
  name: string;
  description: string;
  /** OpenAI-compatible function parameters JSON Schema。 */
  parameters: Record<string, unknown>;
}

const WIRE_TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * 协议层工具名双向编解码器：
 * Savalet 内部工具使用命名空间点号格式（如 `knowledge.search`、`research.outline_read`），
 * 而 OpenAI / DeepSeek / Anthropic / Gemini 要求函数名符合 `^[A-Za-z0-9_-]{1,64}$`。
 * 发往上游时编码为合法线名（`.` → `__`），解析 `tool_calls` 时再无损还原为内部名。
 */
export interface ToolNameCodec {
  toWire(original: string): string;
  fromWire(wire: string): string;
}

export function createToolNameCodec(tools?: readonly GatewayToolSpec[]): ToolNameCodec {
  const originalToWire = new Map<string, string>();
  const wireToOriginal = new Map<string, string>();
  const usedWireNames = new Set<string>();

  if (Array.isArray(tools)) {
    for (const tool of tools) {
      const original = typeof tool?.name === "string" ? tool.name : "";
      if (!original || originalToWire.has(original)) continue;

      let candidate = WIRE_TOOL_NAME_RE.test(original)
        ? original
        : original
            .replace(/\./g, "__")
            .replace(/[^A-Za-z0-9_-]/g, "_")
            .replace(/^[^A-Za-z0-9_]+/, "");
      if (!candidate) candidate = "tool";
      if (candidate.length > 64) candidate = candidate.slice(0, 64);

      let unique = candidate;
      let suffix = 2;
      while (usedWireNames.has(unique)) {
        const tag = `_${suffix}`;
        unique = `${candidate.slice(0, Math.max(1, 64 - tag.length))}${tag}`;
        suffix += 1;
      }

      usedWireNames.add(unique);
      originalToWire.set(original, unique);
      wireToOriginal.set(unique, original);
    }
  }

  return {
    toWire: (original) => originalToWire.get(original) ?? original,
    fromWire: (wire) => wireToOriginal.get(wire) ?? wire,
  };
}

export interface GatewayStreamDelta {
  kind: "reasoning" | "text";
  delta: string;
}

export interface GatewayRequestOptions {
  /** Owner-supplied bytes for the final user turn only. Never put in text history. */
  images?: readonly { mime: "image/png" | "image/jpeg" | "image/webp"; data: string }[];
  tools?: GatewayToolSpec[];
  tool_choice?: "auto" | "none";
  temperature?: number;
  reasoning_effort?: ReasoningEffort;
  /** Only for bounded extraction on endpoints supporting an explicit opt-out. */
  disable_thinking?: boolean;
  /** Bounded work on local Ollama Qwen only. Never inferred from prompt text or sent to other models. */
  local_qwen_output?: "text" | "json_object";
  signal?: AbortSignal;
  /** 传入后启用真实 SSE 流式输出，逐块回调思考过程与正文。 */
  onDelta?: (chunk: GatewayStreamDelta) => void;
  /** 上游返回响应头或任意流式数据块（含思考、正文、工具参数与心跳）时触发，用于续期空闲超时看门狗。 */
  onActivity?: () => void;
}

export interface ActivityTimeoutController {
  controller: AbortController;
  timeoutPromise: Promise<never>;
  touch: () => void;
  isTimedOut: () => boolean;
  isAbortedExternally: () => boolean;
  timeoutMessage: () => string;
  cleanup: () => void;
}

/**
 * 活动感知空闲超时控制器：
 * - 只要上游仍在持续吐出响应头或流式分块（思考/正文/工具参数），就自动重置空闲计时器；
 * - 真正静默超过 `idleTimeoutMs` 或达到单步绝对安全上限 `maxWallMs` 时才中止请求并抛出 `TIMEOUT`。
 */
export function createActivityTimeoutController(
  idleTimeoutMs: number,
  tierLabel: string,
  externalSignal?: AbortSignal,
  labelPrefix = "模型",
): ActivityTimeoutController {
  const safeIdleMs = Math.max(1, Math.floor(idleTimeoutMs));
  const maxWallMs =
    safeIdleMs >= 1000
      ? Math.max(safeIdleMs * 6, 600_000)
      : Math.max(safeIdleMs * 6, safeIdleMs);
  const controller = new AbortController();
  let settled = false;
  let timedOut = false;
  let abortedExternally = false;
  let lastTimeoutMessage = `${labelPrefix}无响应超时（静默 >${safeIdleMs}ms，档位 ${tierLabel}）`;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let wallTimer: ReturnType<typeof setTimeout> | undefined;
  let rejectTimeout: ((reason?: unknown) => void) | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject;
  });
  // 防止在 fetch 完成与开始读流之间的微任务缝隙里触发未捕获拒绝。
  timeoutPromise.catch(() => {});

  const fireTimeout = (message: string): void => {
    if (settled || timedOut || abortedExternally) return;
    timedOut = true;
    lastTimeoutMessage = message;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    if (wallTimer) {
      clearTimeout(wallTimer);
      wallTimer = undefined;
    }
    controller.abort();
    rejectTimeout?.(new LlmGatewayError("TIMEOUT", message));
  };

  const resetIdleTimer = (): void => {
    if (settled || timedOut || abortedExternally) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      fireTimeout(`${labelPrefix}无响应超时（静默 >${safeIdleMs}ms，档位 ${tierLabel}）`);
    }, safeIdleMs);
  };

  const onExternalAbort = (): void => {
    if (settled || timedOut) return;
    abortedExternally = true;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    if (wallTimer) {
      clearTimeout(wallTimer);
      wallTimer = undefined;
    }
    controller.abort();
    // fetch wrappers and body readers need not observe AbortSignal. End
    // every pending race as well, since the timers were just cleared.
    rejectTimeout?.(new LlmGatewayError("ABORTED", "模型请求已被调用方取消"));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      throw new LlmGatewayError("ABORTED", "模型请求已被调用方取消");
    }
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  resetIdleTimer();
  wallTimer = setTimeout(() => {
    fireTimeout(`${labelPrefix}单步总耗时超过上限（>${maxWallMs}ms，档位 ${tierLabel}）`);
  }, maxWallMs);

  return {
    controller,
    timeoutPromise,
    touch: () => {
      resetIdleTimer();
    },
    isTimedOut: () => timedOut,
    isAbortedExternally: () => abortedExternally,
    timeoutMessage: () => lastTimeoutMessage,
    cleanup: () => {
      settled = true;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      if (wallTimer) {
        clearTimeout(wallTimer);
        wallTimer = undefined;
      }
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    },
  };
}

/** The response body can still stall after headers arrive. Also guard
 * fetch wrappers whose JSON readers ignore the request's AbortSignal. */
export async function readGatewayJson(response: Response, guard: ActivityTimeoutController): Promise<unknown> {
  try {
    return await Promise.race([response.json(), guard.timeoutPromise]);
  } catch (cause) {
    if (guard.isTimedOut()) throw new LlmGatewayError("TIMEOUT", guard.timeoutMessage(), {cause});
    if (guard.isAbortedExternally()) throw new LlmGatewayError("ABORTED", "模型请求已被调用方取消", {cause});
    throw cause;
  }
}

export interface GatewayResponse {
  output_truncated?: boolean;
  text: string;
  usage: AnswerUsage;
  /** 仅在模型请求调用工具时存在。 */
  tool_calls?: LlmToolCall[];
  /** 思考模型（如 DeepSeek reasoning_content）的思考过程。 */
  reasoning?: string;
}

export interface LlmGateway {
  generate(
    envelope: PromptEnvelope,
    budget: ExecutionBudget,
    options?: GatewayRequestOptions,
  ): Promise<GatewayResponse>;
}

export type LlmGatewayErrorCode =
  | "MODEL_TIER_NONE"
  | "INPUT_BUDGET_EXCEEDED"
  | "OUTPUT_BUDGET_EXCEEDED"
  | "TIMEOUT"
  | "ABORTED"
  | "UPSTREAM_ERROR"
  | "INVALID_RESPONSE"
  | "CONFIG_ERROR";

export interface LlmGatewayErrorOptions {
  status?: number;
  cause?: unknown;
}

/** 模型网关规范错误，调用方据此附加 `warnings`，不得静默吞掉。 */
export class LlmGatewayError extends Error {
  readonly code: LlmGatewayErrorCode;
  readonly status: number | undefined;

  constructor(
    code: LlmGatewayErrorCode,
    message: string,
    options: LlmGatewayErrorOptions = {},
  ) {
    super(message);
    this.name = "LlmGatewayError";
    this.code = code;
    this.status = options.status;
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeInteger(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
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
 * 拼装发往 OpenAI-compatible 接口的完整消息数组：
 * `[system(稳定前缀 + 可选检查点摘要), ...history(单调追加的历史轮次), user(本轮动态证据与提问)]`。
 */
export function assembleOpenAiMessages(
  envelope: PromptEnvelope,
): Array<{ role: "system" | "user" | "assistant"; content: string }> {
  const { system, user } = assemblePromptMessages(envelope);
  const result: Array<{ role: "system" | "user" | "assistant"; content: string }> = [];
  if (system.length > 0) {
    result.push({ role: "system", content: system });
  }
  if (Array.isArray(envelope.history)) {
    for (const item of envelope.history) {
      if (
        item &&
        (item.role === "user" || item.role === "assistant") &&
        typeof item.content === "string" &&
        item.content.trim().length > 0
      ) {
        result.push({ role: item.role, content: item.content });
      }
    }
  }
  result.push({ role: "user", content: user.length > 0 ? user : "（空输入）" });
  return result;
}

/** Use the tool role for a contiguous, visible set of completed reads. Keep
 * the ordinary text transcript intact for other transports and whenever
 * the current menu, history or available context has changed. This only
 * changes the request encoding; none of these messages can be dispatched. */
function projectReadReceipts(
  envelope: PromptEnvelope,
  turns: ReturnType<typeof assembleOpenAiMessages>,
  tools: readonly GatewayToolSpec[],
  codec: ToolNameCodec,
  headroom: number,
) {
  const projection = envelope.read_receipts;
  const rows = projection?.entries;
  const question = turns.at(-3);
  const summary = turns.at(-2);
  if (!projection || !rows?.length || headroom <= 0 || question?.role !== "user" ||
      summary?.role !== "assistant" || summary.content !== projection.summary) return;
  const {block} = projection;
  if (!block.endsWith(rows.map(row => row.text).join("\n\n"))) return;
  const segments = envelope.dynamic_suffix.filter(part => part !== block);
  if (segments.length !== envelope.dynamic_suffix.length - 1) return;
  const names = new Set(tools.map(tool => tool.name));
  const pairs = [];
  let overhead = 0;
  for (let i = 0; i < rows.length;) {
    const first = i === 0;
    const step = rows[i]!.step;
    if (!Number.isSafeInteger(step) || step < 0 || (i && rows[i - 1]!.step >= step)) return;
    const calls = [];
    const replies = [];
    do {
      const { name, wire, text } = rows[i]!;
      if (!text || !names.has(name) || codec.toWire(name) !== wire) return;
      // Fresh request-scoped IDs also cover providers that repeat IDs across batches.
      const id = "svr" + String(++i).padStart(6, "0");
      calls.push({ id, type: "function", function: { name: wire, arguments: "{}" } });
      replies.push({ role: "tool", tool_call_id: id, content: text });
    } while (rows[i]?.step === step);
    const assistant = { role: "assistant", content: first ? summary.content : null, tool_calls: calls };
    // The content is already accounted for in the ordinary envelope. Reserve
    // only the extra protocol scaffolding, never shrink a menu or a step budget.
    overhead += estimateTokens(JSON.stringify(calls)) + 32 * (1 + replies.length);
    pairs.push(assistant, ...replies);
  }
  const note = "以下已执行的工具调用仅保留名称和结果，参数已省略。";
  overhead += estimateTokens(note);
  if (overhead > headroom) return;
  return {
    overhead,
    messages: [...turns.slice(0, -3),
      { role: "user", content: [question.content, ...segments, note].filter(Boolean).join("\n\n") },
      ...pairs],
  };
}

/** 粗略但保守的 Token 估算：英文约 4 字符 / Token，CJK 约 1.5 字符 / Token。 */
export function estimateTokens(text: string): number {
  if (typeof text !== "string" || text.length === 0) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint < 128) {
      ascii += 1;
    } else {
      nonAscii += 1;
    }
  }
  return Math.ceil(ascii / 4 + nonAscii / 1.5);
}

export function estimateEnvelopeTokens(
  envelope: PromptEnvelope,
  options: GatewayRequestOptions = {},
): number {
  const stable = Array.isArray(envelope?.stable_prefix) ? envelope.stable_prefix : [];
  const history = Array.isArray(envelope?.history) ? envelope.history : [];
  const dynamic = Array.isArray(envelope?.dynamic_suffix) ? envelope.dynamic_suffix : [];
  let textTokens = 0;
  for (const segment of [...stable, ...dynamic]) {
    textTokens += estimateTokens(typeof segment === "string" ? segment : "");
  }
  for (const turn of history) {
    textTokens += estimateTokens(typeof turn?.content === "string" ? turn.content : "");
  }
  let toolTokens = 0;
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    try {
      toolTokens = estimateTokens(JSON.stringify(options.tools));
    } catch {
      toolTokens = 0;
    }
  }
  const messageOverhead = (stable.length + history.length + dynamic.length) * 4 + 8;
  return textTokens + toolTokens + messageOverhead + (options.images?.length ?? 0) * 1600;
}

export interface BudgetCheckResult {
  input_tokens: number;
}

/**
 * 单次模型调用的预算闸门。
 *
 * - `model_tier: none` 永远不进入模型网关；
 * - 输入估算超过上限时在发请求前拒绝；
 * - 输出上限与超时小于等于 0 视为配置错误。
 */
export function assertBudget(
  envelope: PromptEnvelope,
  budget: ExecutionBudget,
  options: GatewayRequestOptions = {},
): BudgetCheckResult {
  if (!budget || typeof budget !== "object") {
    throw new LlmGatewayError("CONFIG_ERROR", "缺少 ExecutionBudget");
  }
  if (!envelope || typeof envelope !== "object") {
    throw new LlmGatewayError("CONFIG_ERROR", "缺少 PromptEnvelope");
  }
  if (budget.model_tier === "none") {
    throw new LlmGatewayError("MODEL_TIER_NONE", "当前预算禁止模型调用（model_tier=none）");
  }
  if (budget.model_tier !== "fast" && budget.model_tier !== "main") {
    throw new LlmGatewayError("CONFIG_ERROR", `未知模型档位：${String(budget.model_tier)}`);
  }
  if (!Number.isFinite(budget.max_input_tokens) || budget.max_input_tokens <= 0) {
    throw new LlmGatewayError("INPUT_BUDGET_EXCEEDED", "max_input_tokens 未配置或小于等于 0");
  }
  if (!Number.isFinite(budget.max_output_tokens) || budget.max_output_tokens <= 0) {
    throw new LlmGatewayError("OUTPUT_BUDGET_EXCEEDED", "max_output_tokens 未配置或小于等于 0");
  }
  if (!Number.isFinite(budget.timeout_ms) || budget.timeout_ms <= 0) {
    throw new LlmGatewayError("TIMEOUT", "timeout_ms 未配置或小于等于 0");
  }

  const inputTokens = estimateEnvelopeTokens(envelope, options);
  if (inputTokens > budget.max_input_tokens) {
    throw new LlmGatewayError(
      "INPUT_BUDGET_EXCEEDED",
      `输入估算 ${inputTokens} tokens，超过上限 ${budget.max_input_tokens}`,
    );
  }
  return { input_tokens: inputTokens };
}

/**
 * 构建零模型调用的用量统计（供 DIRECT_QUERY 使用）。
 */
export function zeroModelUsage(latencyMs: number, tier: ModelTier = "none"): AnswerUsage {
  return {
    model_calls: 0,
    model_tier: tier,
    input_tokens: 0,
    output_tokens: 0,
    cached_tokens: 0,
    latency_ms: Math.max(0, Math.floor(latencyMs)),
  };
}

const TIER_RANK: Record<ModelTier, number> = { none: 0, fast: 1, main: 2 };

function higherTier(a: ModelTier, b: ModelTier): ModelTier {
  return TIER_RANK[a] >= TIER_RANK[b] ? a : b;
}

export function mergeUsage(a: AnswerUsage, b: AnswerUsage): AnswerUsage {
  return {
    model_calls: a.model_calls + b.model_calls,
    model_tier: higherTier(a.model_tier, b.model_tier),
    input_tokens: a.input_tokens + b.input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
    cached_tokens: a.cached_tokens + b.cached_tokens,
    latency_ms: a.latency_ms + b.latency_ms,
  };
}

/** 汇总一次请求内多次模型调用的用量。 */
export class UsageMeter {
  private modelCalls = 0;
  private inputTokens = 0;
  private outputTokens = 0;
  private cachedTokens = 0;
  private tier: ModelTier = "none";

  record(usage: AnswerUsage): void {
    if (!usage) return;
    this.modelCalls += nonNegativeInteger(usage.model_calls);
    this.inputTokens += nonNegativeInteger(usage.input_tokens);
    this.outputTokens += nonNegativeInteger(usage.output_tokens);
    this.cachedTokens += nonNegativeInteger(usage.cached_tokens);
    this.tier = higherTier(this.tier, usage.model_tier);
  }

  get calls(): number {
    return this.modelCalls;
  }

  total(latencyMs: number, fallbackTier: ModelTier = "none"): AnswerUsage {
    return {
      model_calls: this.modelCalls,
      model_tier: this.modelCalls > 0 ? this.tier : fallbackTier,
      input_tokens: this.inputTokens,
      output_tokens: this.outputTokens,
      cached_tokens: this.cachedTokens,
      latency_ms: Math.max(0, Math.floor(latencyMs)),
    };
  }
}

// ---------- Mock 网关（离线单测） ----------

export interface MockGatewayCall {
  envelope: PromptEnvelope;
  budget: ExecutionBudget;
  options: GatewayRequestOptions;
  call_index: number;
}

export interface MockGatewayReply {
  text?: string;
  reasoning?: string;
  tool_calls?: LlmToolCall[];
  input_tokens?: number;
  output_tokens?: number;
  cached_tokens?: number;
  latency_ms?: number;
}

export type MockGatewayHandler = (
  call: MockGatewayCall,
) => MockGatewayReply | Promise<MockGatewayReply>;

export interface MockGatewayOptions {
  handler?: MockGatewayHandler;
  /** 按调用序号返回固定回复；超出后复用最后一条。 */
  replies?: MockGatewayReply[];
  /** 默认仍执行预算闸门，避免测试绕过真实约束。 */
  enforce_budget?: boolean;
  latency_ms?: number;
}

export class MockLlmGateway implements LlmGateway {
  readonly calls: MockGatewayCall[] = [];
  private readonly options: MockGatewayOptions;

  constructor(options: MockGatewayOptions = {}) {
    this.options = options;
  }

  get callCount(): number {
    return this.calls.length;
  }

  async generate(
    envelope: PromptEnvelope,
    budget: ExecutionBudget,
    options: GatewayRequestOptions = {},
  ): Promise<GatewayResponse> {
    if (this.options.enforce_budget !== false) {
      assertBudget(envelope, budget, options);
    }

    const callIndex = this.calls.length;
    const call: MockGatewayCall = { envelope, budget, options, call_index: callIndex };
    this.calls.push(call);

    let reply: MockGatewayReply;
    if (this.options.handler) {
      reply = (await this.options.handler(call)) ?? {};
    } else if (Array.isArray(this.options.replies) && this.options.replies.length > 0) {
      reply = this.options.replies[Math.min(callIndex, this.options.replies.length - 1)] ?? {};
    } else {
      reply = { text: `mock-response-${callIndex + 1}` };
    }

    const text = typeof reply.text === "string" ? reply.text : "";
    const reasoning = typeof reply.reasoning === "string" ? reply.reasoning : "";
    const toolCalls = Array.isArray(reply.tool_calls) ? reply.tool_calls : [];
    const estimatedInput = estimateEnvelopeTokens(envelope, options);
    const inputTokens =
      reply.input_tokens !== undefined ? nonNegativeInteger(reply.input_tokens) : estimatedInput;
    const outputTokens =
      reply.output_tokens !== undefined
        ? nonNegativeInteger(reply.output_tokens)
        : estimateTokens(
            reasoning + text + (toolCalls.length > 0 ? JSON.stringify(toolCalls) : ""),
          );

    if (inputTokens > budget.max_input_tokens) {
      throw new LlmGatewayError(
        "INPUT_BUDGET_EXCEEDED",
        `输入 ${inputTokens} tokens，超过上限 ${budget.max_input_tokens}`,
      );
    }
    if (outputTokens > budget.max_output_tokens) {
      throw new LlmGatewayError(
        "OUTPUT_BUDGET_EXCEEDED",
        `输出 ${outputTokens} tokens，超过上限 ${budget.max_output_tokens}`,
      );
    }

    if (typeof options.onDelta === "function") {
      try {
        if (reasoning.length > 0) options.onDelta({ kind: "reasoning", delta: reasoning });
        if (text.length > 0) options.onDelta({ kind: "text", delta: text });
      } catch {
        // 前端消费端异常不得破坏网关返回。
      }
    }

    return {
      text,
      usage: {
        model_calls: 1,
        model_tier: budget.model_tier,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cached_tokens: nonNegativeInteger(reply.cached_tokens),
        latency_ms: nonNegativeInteger(reply.latency_ms ?? this.options.latency_ms),
      },
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      ...(reasoning.length > 0 ? { reasoning } : {}),
    };
  }
}

export function createMockLlmGateway(options: MockGatewayOptions = {}): MockLlmGateway {
  return new MockLlmGateway(options);
}

// ---------- OpenAI-compatible 双档适配器 ----------

export interface OpenAiCompatibleConfig {
  /** 例如 `https://api.openai.com/v1`，也接受已经带 `/chat/completions` 的完整地址。 */
  baseUrl: string;
  apiKey?: string;
  fastModel: string;
  mainModel: string;
  model_capabilities?: Readonly<Record<string, { reasoning?: boolean }>>;
  timeout_ms?: number;
  temperature?: number;
  organization?: string;
  extra_headers?: Record<string, string>;
  /** 便于离线单测注入；默认使用 Node.js 原生 `fetch`。 */
  fetch_impl?: typeof fetch;
}

function sanitizeErrorMessage(message: string): string {
  return message
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "<redacted-secret>")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/\-=]{8,}/gi, "$1 <redacted-secret>")
    .slice(0, 400);
}

// A single in-flight request may take several steps. Use a fresh random nonce,
// never a user, device or local conversation identifier. No disk state.
const openCodeRequests = new WeakMap<AbortSignal, string>();
function goRequestNonce(signal?: AbortSignal): string {
  const current = signal && openCodeRequests.get(signal);
  if (current) return current;
  const nonce = "ses_" + crypto.randomUUID().replaceAll("-", "");
  if (signal) openCodeRequests.set(signal, nonce);
  return nonce;
}

function resolveChatCompletionsUrl(baseUrl: string): string {
  if (typeof baseUrl !== "string" || baseUrl.trim().length === 0) {
    throw new LlmGatewayError("CONFIG_ERROR", "OpenAI-compatible baseUrl 不能为空");
  }
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  try {
    new URL(trimmed);
  } catch {
    throw new LlmGatewayError("CONFIG_ERROR", `OpenAI-compatible baseUrl 不是合法 URL：${baseUrl}`);
  }
  return trimmed.endsWith("/chat/completions") ? trimmed : `${trimmed}/chat/completions`;
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (isRecord(part) && typeof part.text === "string") return part.text;
        return "";
      })
      .join("");
  }
  return "";
}

function parseToolCalls(
  raw: unknown,
  callIndex: number,
  codec?: ToolNameCodec,
  finishReason?: string,
): LlmToolCall[] {
  if (!Array.isArray(raw)) return [];
  const calls: LlmToolCall[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    if (!isRecord(entry)) continue;
    const fn: Record<string, unknown> = isRecord(entry.function) ? entry.function : {};
    const name = typeof fn.name === "string" ? fn.name : "";
    if (name.length === 0) continue;

    let args: Record<string, unknown> = {};
    let parseError: string | undefined;
    if (typeof fn.arguments === "string" && fn.arguments.trim().length > 0) {
      try {
        const parsed = JSON.parse(fn.arguments);
        if (isRecord(parsed)) {
          args = parsed;
        } else {
          parseError = "工具参数 JSON 不是对象结构";
        }
      } catch {
        args = {};
        parseError =
          finishReason === "length"
            ? "工具参数 JSON 因达到单次输出上限（max_tokens）被截断"
            : "工具参数 JSON 格式不完整，无法解析";
      }
    } else if (isRecord(fn.arguments)) {
      args = fn.arguments;
    } else if (fn.arguments !== undefined && typeof fn.arguments !== "string") {
      parseError = "工具参数 JSON 不是对象结构";
    }

    calls.push({
      call_id:
        typeof entry.id === "string" && entry.id.length > 0
          ? entry.id
          : `call_${callIndex}_${index}`,
      tool_name: codec ? codec.fromWire(name) : name,
      arguments: args,
      ...(parseError ? { arguments_parse_error: parseError } : {}),
    });
  }
  return calls;
}

function extractReasoningText(message: Record<string, unknown>): string {
  const value = message.reasoning_content ?? message.reasoning;
  return typeof value === "string" ? value : "";
}

function parseUsageBody(usageBody: Record<string, unknown>): {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  hasUsage: boolean;
} {
  const promptDetails: Record<string, unknown> = isRecord(usageBody.prompt_tokens_details)
    ? usageBody.prompt_tokens_details
    : {};
  let cachedTokens = nonNegativeInteger(promptDetails.cached_tokens);
  if (cachedTokens === 0) {
    cachedTokens = nonNegativeInteger(usageBody.cache_read_input_tokens);
  }
  return {
    inputTokens: nonNegativeInteger(usageBody.prompt_tokens),
    outputTokens: nonNegativeInteger(usageBody.completion_tokens),
    cachedTokens,
    hasUsage: Object.keys(usageBody).length > 0,
  };
}

interface StreamToolCallState {
  id: string;
  name: string;
  arguments: string;
}

const MAX_STREAM_BYTES = 4 * 1024 * 1024;
const MAX_STREAM_ARGUMENT_BYTES = 1024 * 1024;
const MAX_STREAM_FALLBACK_BYTES = 64 * 1024;

export class StreamOutputBudget {
  #streamBytes = 0;
  #argumentBytes = 0;

  addStreamBytes(bytes: number): void {
    this.#streamBytes += bytes;
    if (this.#streamBytes > MAX_STREAM_BYTES) {
      throw new LlmGatewayError("OUTPUT_BUDGET_EXCEEDED", "模型流式响应超过 4 MiB");
    }
  }

  addArguments(fragment: string): void {
    this.#argumentBytes += Buffer.byteLength(fragment, "utf8");
    if (this.#argumentBytes > MAX_STREAM_ARGUMENT_BYTES) {
      throw new LlmGatewayError("OUTPUT_BUDGET_EXCEEDED", "模型流式工具参数超过 1 MiB");
    }
  }
}

interface StreamAssembly {
  text: string;
  reasoning: string;
  toolCalls: Map<number, StreamToolCallState>;
  usage: Record<string, unknown> | null;
  finishReason: string | null;
  sawData: boolean;
  raw: string;
  budget: StreamOutputBudget;
}

function createStreamAssembly(): StreamAssembly {
  return {
    text: "",
    reasoning: "",
    toolCalls: new Map<number, StreamToolCallState>(),
    usage: null,
    finishReason: null,
    sawData: false,
    raw: "",
    budget: new StreamOutputBudget(),
  };
}

function emitDelta(
  onDelta: GatewayRequestOptions["onDelta"],
  kind: GatewayStreamDelta["kind"],
  delta: string,
): void {
  if (typeof onDelta !== "function" || delta.length === 0) return;
  try {
    onDelta({ kind, delta });
  } catch {
    // 消费端异常不得影响流式解析。
  }
}

function processStreamPayload(
  payload: unknown,
  state: StreamAssembly,
  onDelta: GatewayRequestOptions["onDelta"],
): void {
  if (!isRecord(payload)) return;
  state.sawData = true;
  state.raw = "";

  if (isRecord(payload.usage)) {
    state.usage = payload.usage;
  }

  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  for (const rawChoice of choices) {
    if (!isRecord(rawChoice)) continue;
    if (typeof rawChoice.finish_reason === "string" && rawChoice.finish_reason.length > 0) {
      state.finishReason = rawChoice.finish_reason;
    }
    const delta: Record<string, unknown> = isRecord(rawChoice.delta)
      ? rawChoice.delta
      : isRecord(rawChoice.message)
        ? rawChoice.message
        : {};

    const reasoningDelta = extractReasoningText(delta);
    if (reasoningDelta.length > 0) {
      state.reasoning += reasoningDelta;
      emitDelta(onDelta, "reasoning", reasoningDelta);
    }

    const contentDelta = extractMessageText(delta.content);
    if (contentDelta.length > 0) {
      state.text += contentDelta;
      emitDelta(onDelta, "text", contentDelta);
    }

    const rawToolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    rawToolCalls.forEach((rawCall, fallbackIndex) => {
      if (!isRecord(rawCall)) return;
      const index =
        typeof rawCall.index === "number" && Number.isFinite(rawCall.index)
          ? Math.max(0, Math.floor(rawCall.index))
          : fallbackIndex;
      const fn: Record<string, unknown> = isRecord(rawCall.function) ? rawCall.function : {};
      const current = state.toolCalls.get(index) ?? { id: "", name: "", arguments: "" };
      if (typeof rawCall.id === "string" && rawCall.id.length > 0) current.id = rawCall.id;
      if (typeof fn.name === "string" && fn.name.length > 0) {
        // 多数服务商只在首帧给出完整函数名；若重复给出同名，不要盲目拼接。
        if (current.name.length === 0) {
          current.name = fn.name;
        } else if (fn.name !== current.name && !current.name.endsWith(fn.name)) {
          current.name += fn.name;
        }
      }
      const fragment = typeof fn.arguments === "string" ? fn.arguments :
        isRecord(fn.arguments) ? JSON.stringify(fn.arguments) : "";
      if (fragment) {
        state.budget.addArguments(fragment);
        current.arguments += fragment;
      }
      state.toolCalls.set(index, current);
    });
  }
}

function finalizeStreamToolCalls(state: StreamAssembly, codec?: ToolNameCodec): LlmToolCall[] {
  const calls: LlmToolCall[] = [];
  const entries = [...state.toolCalls.entries()].sort((a, b) => a[0] - b[0]);
  for (const [index, entry] of entries) {
    if (entry.name.length === 0) continue;
    let args: Record<string, unknown> = {};
    let parseError: string | undefined;
    if (entry.arguments.trim().length > 0) {
      try {
        const parsed = JSON.parse(entry.arguments);
        if (isRecord(parsed)) {
          args = parsed;
        } else {
          parseError = "工具参数 JSON 不是对象结构";
        }
      } catch {
        args = {};
        parseError =
          state.finishReason === "length"
            ? "工具参数 JSON 因达到单次输出上限（max_tokens）被截断"
            : "工具参数 JSON 格式不完整，无法解析";
      }
    }
    calls.push({
      call_id: entry.id.length > 0 ? entry.id : `call_stream_${index}`,
      tool_name: codec ? codec.fromWire(entry.name) : entry.name,
      arguments: args,
      ...(parseError ? { arguments_parse_error: parseError } : {}),
    });
  }
  return calls;
}

async function consumeSseResponse(
  response: Response,
  onDelta: GatewayRequestOptions["onDelta"],
  onChunk?: () => void,
): Promise<StreamAssembly> {
  const state = createStreamAssembly();
  const body = response.body;
  if (!body) return state;

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let rawBytes = 0;

  const retainFallback = (decoded: string): void => {
    if (state.sawData || rawBytes > MAX_STREAM_FALLBACK_BYTES) return;
    rawBytes += Buffer.byteLength(decoded, "utf8");
    state.raw = rawBytes <= MAX_STREAM_FALLBACK_BYTES ? state.raw + decoded : "";
  };

  const flushBlock = (block: string): void => {
    const dataLines: string[] = [];
    for (const rawLine of block.replace(/\r\n/g, "\n").split("\n")) {
      const line = rawLine.trim();
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    const data = dataLines.join("\n").trim();
    if (data.length === 0 || data === "[DONE]") return;
    let payload: unknown;
    try {
      payload = JSON.parse(data);
    } catch {
      // 单帧损坏不终止整个流；其余帧继续解析。
      return;
    }
    processStreamPayload(payload, state, onDelta);
  };

  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      state.budget.addStreamBytes(chunk.value.byteLength);
      if (chunk.value && chunk.value.byteLength > 0) {
        onChunk?.();
      }
      const decoded = decoder.decode(chunk.value, { stream: true });
      retainFallback(decoded);
      // 统一处理 \n\n 与 \r\n\r\n 两种 SSE 分帧。
      buffer = `${buffer}${decoded}`.replace(/\r\n/g, "\n");
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        flushBlock(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf("\n\n");
      }
    }
    const tail = decoder.decode();
    retainFallback(tail);
    buffer = `${buffer}${tail}`.replace(/\r\n/g, "\n");
    if (buffer.trim().length > 0) flushBlock(buffer);
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }

  // 某些兼容端点声明 event-stream 却直接返回普通 JSON；这里兜底按 JSON 解析。
  if (!state.sawData && state.raw.trim().startsWith("{")) {
    let payload: unknown;
    try {
      payload = JSON.parse(state.raw);
    } catch {
      // 保持 sawData=false，由调用方报告 INVALID_RESPONSE。
    }
    processStreamPayload(payload, state, onDelta);
  }
  return state;
}

/**
 * OpenAI-compatible 双档模型适配器。
 *
 * 按 `ExecutionBudget.model_tier` 在 `fastModel` / `mainModel` 之间自动选档，
 * 使用原生 `fetch`，不引入重型 SDK；所有错误转换为 `LlmGatewayError`。
 */
export class OpenAiCompatibleGateway implements LlmGateway {
  private readonly config: OpenAiCompatibleConfig;
  private readonly endpoint: string;
  private readonly fetchImpl: typeof fetch;
  private readonly textReceiptModels = new Set<string>();

  constructor(config: OpenAiCompatibleConfig) {
    if (!config || typeof config !== "object") {
      throw new LlmGatewayError("CONFIG_ERROR", "缺少 OpenAI-compatible 配置");
    }
    if (typeof config.fastModel !== "string" || config.fastModel.length === 0) {
      throw new LlmGatewayError("CONFIG_ERROR", "缺少 fastModel");
    }
    if (typeof config.mainModel !== "string" || config.mainModel.length === 0) {
      throw new LlmGatewayError("CONFIG_ERROR", "缺少 mainModel");
    }
    const fetchImpl = config.fetch_impl ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") {
      throw new LlmGatewayError("CONFIG_ERROR", "当前 Node.js 运行时不支持原生 fetch");
    }
    this.config = config;
    this.endpoint = resolveChatCompletionsUrl(config.baseUrl);
    this.fetchImpl = fetchImpl;
  }

  async generate(
    envelope: PromptEnvelope,
    budget: ExecutionBudget,
    options: GatewayRequestOptions = {},
  ): Promise<GatewayResponse> {
    const estimate = assertBudget(envelope, budget, options);
    const model = budget.model_tier === "main" ? this.config.mainModel : this.config.fastModel;
    if (typeof model !== "string" || model.length === 0) {
      throw new LlmGatewayError("CONFIG_ERROR", `未配置 ${budget.model_tier} 档模型`);
    }

    const portableEstimate = estimate.input_tokens;
    const turns = assembleOpenAiMessages(envelope);
    const messages = !options.images?.length ? turns : [
      ...turns.slice(0, -1),
      { role: "user", content: [
        { type: "text", text: turns.at(-1)!.content },
        ...options.images.map(image => ({ type: "image_url", image_url: { url: "data:" + image.mime + ";base64," + image.data } })),
      ] },
    ];
    const streaming = typeof options.onDelta === "function";
    const requestBody: Record<string, unknown> = {
      model,
      messages,
      max_tokens: budget.max_output_tokens,
      stream: streaming,
    };
    if (streaming) {
      requestBody.stream_options = { include_usage: true };
    }
    const effort = options.reasoning_effort;
    const endpoint = new URL(this.endpoint);
    const go = endpoint.origin === "https://opencode.ai" &&
      endpoint.pathname === "/inference/go/openai/v1/chat/completions";
    const kimi = (endpoint.origin === "https://api.moonshot.cn" || go) &&
      /^(?:moonshotai\/)?kimi-k[23](?:[.-]|$)/i.test(model);
    const kimi2 = kimi && /kimi-k2(?:[.-]|$)/i.test(model);
    if (options.disable_thinking && endpoint.origin === "https://api.deepseek.com") {
      requestBody.thinking = { type: "disabled" };
    } else if ((options.disable_thinking || options.local_qwen_output) && (!effort || effort === "auto") &&
        !options.tools?.length && !options.images?.length &&
        /^(?:library\/)?qwen3(?:\.5)?(?::[\w.-]+)?$/i.test(model) && !/(?:^|[-:._])cloud(?:$|[-:._])/i.test(model) &&
        /^(?:localhost|127\.0\.0\.1|\[::1\])$/.test(endpoint.hostname)) {
      // Local Ollama can consume the entire extraction budget on reasoning
      // before it starts the JSON. A prompt suffix alone isn't sufficient.
      requestBody.reasoning_effort = "none";
      if (options.local_qwen_output === "json_object") requestBody.response_format = { type: "json_object" };
    } else if (!kimi2 && effort && effort !== "auto" && this.config.model_capabilities?.[model]?.reasoning === true) {
      if (!(kimi && effort === "medium" && /kimi-k3(?:\.1)?(?:-|$)/i.test(model))) {
        requestBody.reasoning_effort = effort;
      }
    }
    const temperature = options.temperature ?? this.config.temperature;
    // Moonshot K2/K3 fix sampling parameters. A generic temperature (including probe = 0) can be rejected.
    if (!kimi && typeof temperature === "number" && Number.isFinite(temperature)) {
      requestBody.temperature = temperature;
    }
    const toolCodec = createToolNameCodec(options.tools);
    if (Array.isArray(options.tools) && options.tools.length > 0) {
      // Reasoning and signed thought protocols may require the original
      // provider state. Do not reconstruct or return it.
      if (envelope.read_receipts && !options.images?.length && !this.textReceiptModels.has(model) &&
          !this.config.model_capabilities?.[model]?.reasoning &&
          !/deepseek|gemini|claude|anthropic|generativelanguage\.googleapis/i.test(model + " " + this.endpoint)) {
        const projection = projectReadReceipts(envelope, turns, options.tools, toolCodec,
          budget.max_input_tokens - estimate.input_tokens);
        if (projection) {
          requestBody.messages = projection.messages;
          estimate.input_tokens += projection.overhead;
        }
      }
      requestBody.tools = options.tools.map((tool) => ({
        type: "function",
        function: {
          name: toolCodec.toWire(tool.name),
          description: tool.description ?? "",
          parameters: tool.parameters ?? { type: "object", properties: {} },
        },
      }));
      requestBody.tool_choice = options.tool_choice ?? "auto";
    }

    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: streaming ? "text/event-stream, application/json" : "application/json",
    };
    if (typeof this.config.apiKey === "string" && this.config.apiKey.length > 0) {
      headers.authorization = `Bearer ${this.config.apiKey}`;
    }
    if (typeof this.config.organization === "string" && this.config.organization.length > 0) {
      headers["openai-organization"] = this.config.organization;
    }
    if (this.config.extra_headers) {
      for (const [key, value] of Object.entries(this.config.extra_headers)) {
        if (typeof value === "string") headers[key] = value;
      }
    }
    if (go) {
      headers["user-agent"] = "Savalet";
      headers["x-opencode-session"] = goRequestNonce(options.signal);
    }

    const budgetTimeout = Math.max(1, Math.floor(budget.timeout_ms));
    const configuredTimeout =
      typeof this.config.timeout_ms === "number" && this.config.timeout_ms > 0
        ? Math.floor(this.config.timeout_ms)
        : budgetTimeout;
    const timeoutMs = Math.max(1, Math.min(budgetTimeout, configuredTimeout));

    const guard = createActivityTimeoutController(timeoutMs, budget.model_tier, options.signal);
    const notifyActivity = (): void => {
      guard.touch();
      try {
        options.onActivity?.();
      } catch {
        // 活动回调异常不得影响主流程。
      }
    };

    const startedAt = Date.now();
    const send = async () => {
      let response: Response;
      try {
        response = await Promise.race([
          this.fetchImpl(this.endpoint, {
            method: "POST",
            redirect: "error",
            headers,
            body: JSON.stringify(requestBody),
            signal: guard.controller.signal,
          }),
          guard.timeoutPromise,
        ]);
      } catch (cause) {
        if (cause instanceof LlmGatewayError) throw cause;
        if (guard.isTimedOut()) {
          throw new LlmGatewayError("TIMEOUT", guard.timeoutMessage(), { cause });
        }
        if (guard.isAbortedExternally()) {
          throw new LlmGatewayError("ABORTED", "模型请求已被调用方取消", { cause });
        }
        throw new LlmGatewayError("UPSTREAM_ERROR", "无法连接模型服务", { cause });
      }
      notifyActivity();
      return response;
    };
    const readJson = async (response: Response) => {
      let data: unknown;
      try {
        data = await readGatewayJson(response, guard);
      } catch (cause) {
        if (cause instanceof LlmGatewayError) throw cause;
        throw new LlmGatewayError("INVALID_RESPONSE", "模型服务返回了非 JSON 响应", {status: response.status, cause});
      }
      if (!isRecord(data)) {
        throw new LlmGatewayError("INVALID_RESPONSE", "模型服务响应不是 JSON 对象", {status: response.status});
      }
      return data;
    };
    try {
      let response = await send();
      while (!response.ok) {
        const data = await readJson(response);
        const error = isRecord(data.error) ? data.error : data;
        const message = typeof error.message === "string" ? error.message : "";
        // Some compatible endpoints accept tool definitions but reject
        // tool-role history. Only a clear pre-generation validation error
        // permits a single re-encoding. Never repeat a real tool call.
        if (requestBody.messages !== messages && (response.status === 400 || response.status === 422) &&
            !data.usage && !data.choices && !error.usage && !guard.controller.signal.aborted &&
            /tool_call_id|reasoning_content|thought_signature|messages.{0,48}tool_calls|role.{0,14}\btool\b|tool.{0,12}(?:role|message)|last message.{0,30}user/i.test(message)) {
          requestBody.messages = messages;
          estimate.input_tokens = portableEstimate;
          response = await send();
          if (response.ok) this.textReceiptModels.add(model);
          continue;
        }
        throw new LlmGatewayError("UPSTREAM_ERROR",
          message ? sanitizeErrorMessage(message) : `模型服务请求失败（HTTP ${response.status}）`,
          {status: response.status});
      }
      const contentType = String(response.headers.get("content-type") ?? "").toLowerCase();
      const isEventStream = contentType.includes("text/event-stream");
      const latencyMs = Date.now() - startedAt;

      if (!isEventStream) {
        const data = await readJson(response);
        const choices = Array.isArray(data.choices) ? data.choices : [];
        const firstChoice: Record<string, unknown> = isRecord(choices[0]) ? choices[0] : {};
        const message: Record<string, unknown> = isRecord(firstChoice.message)
          ? firstChoice.message
          : {};
        const text = extractMessageText(message.content);
        const reasoning = extractReasoningText(message);
        const finishReason =
          typeof firstChoice.finish_reason === "string" ? firstChoice.finish_reason : undefined;
        const toolCalls = parseToolCalls(message.tool_calls, Date.now(), toolCodec, finishReason);
        if (text.length === 0 && reasoning.length === 0 && toolCalls.length === 0 && finishReason !== "length") {
          throw new LlmGatewayError("INVALID_RESPONSE", "模型响应既没有正文也没有工具调用", {
            status: response.status,
          });
        }

        const usage = parseUsageBody(isRecord(data.usage) ? data.usage : {});
        const inputTokens =
          usage.hasUsage && usage.inputTokens > 0 ? usage.inputTokens : estimate.input_tokens;
        const outputTokens =
          usage.hasUsage && usage.outputTokens > 0
            ? usage.outputTokens
            : estimateTokens(
                reasoning +
                  text +
                  (toolCalls.length > 0 ? JSON.stringify(toolCalls) : ""),
              );

        if (inputTokens > budget.max_input_tokens) {
          throw new LlmGatewayError(
            "INPUT_BUDGET_EXCEEDED",
            `模型报告输入 ${inputTokens} tokens，超过上限 ${budget.max_input_tokens}`,
            { status: response.status },
          );
        }
        if (outputTokens > budget.max_output_tokens) {
          throw new LlmGatewayError(
            "OUTPUT_BUDGET_EXCEEDED",
            `模型报告输出 ${outputTokens} tokens，超过上限 ${budget.max_output_tokens}`,
            { status: response.status },
          );
        }

        // 上游忽略 stream 参数返回普通 JSON 时，仍向调用方补发一次完整增量。
        if (typeof options.onDelta === "function") {
          emitDelta(options.onDelta, "reasoning", reasoning);
          emitDelta(options.onDelta, "text", text);
        }

        return {
          text,
          usage: {
            model_calls: 1,
            model_tier: budget.model_tier,
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            cached_tokens: usage.cachedTokens,
            latency_ms: latencyMs,
          },
          ...(finishReason === "length" ? { output_truncated: true } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          ...(reasoning.length > 0 ? { reasoning } : {}),
        };
      }

      let assembly: StreamAssembly;
      try {
        assembly = await Promise.race([
          consumeSseResponse(response, options.onDelta, notifyActivity),
          guard.timeoutPromise,
        ]);
      } catch (cause) {
        if (cause instanceof LlmGatewayError) throw cause;
        if (guard.isTimedOut()) {
          throw new LlmGatewayError("TIMEOUT", guard.timeoutMessage(), {
            status: response.status,
            cause,
          });
        }
        if (guard.isAbortedExternally()) {
          throw new LlmGatewayError("ABORTED", "模型请求已被调用方取消", {
            status: response.status,
            cause,
          });
        }
        throw new LlmGatewayError("UPSTREAM_ERROR", "模型流式响应中断", {
          status: response.status,
          cause,
        });
      }
      if (!assembly.sawData) {
        throw new LlmGatewayError("INVALID_RESPONSE", "模型流式响应中没有可解析的数据帧", {
          status: response.status,
        });
      }

      const streamToolCalls = finalizeStreamToolCalls(assembly, toolCodec);
      if (
        assembly.text.length === 0 &&
        assembly.reasoning.length === 0 &&
        streamToolCalls.length === 0 && assembly.finishReason !== "length"
      ) {
        throw new LlmGatewayError(
          "INVALID_RESPONSE",
          "模型流式响应既没有正文、思考过程也没有工具调用",
          { status: response.status },
        );
      }

      const usage = parseUsageBody(assembly.usage ?? {});
      const inputTokens =
        usage.hasUsage && usage.inputTokens > 0 ? usage.inputTokens : estimate.input_tokens;
      const outputTokens =
        usage.hasUsage && usage.outputTokens > 0
          ? usage.outputTokens
          : estimateTokens(
              assembly.reasoning +
                assembly.text +
                (streamToolCalls.length > 0 ? JSON.stringify(streamToolCalls) : ""),
            );

      if (inputTokens > budget.max_input_tokens) {
        throw new LlmGatewayError(
          "INPUT_BUDGET_EXCEEDED",
          `模型报告输入 ${inputTokens} tokens，超过上限 ${budget.max_input_tokens}`,
          { status: response.status },
        );
      }
      if (outputTokens > budget.max_output_tokens) {
        throw new LlmGatewayError(
          "OUTPUT_BUDGET_EXCEEDED",
          `模型报告输出 ${outputTokens} tokens，超过上限 ${budget.max_output_tokens}`,
          { status: response.status },
        );
      }

      return {
        text: assembly.text,
        ...(assembly.finishReason === "length" ? { output_truncated: true } : {}),
        usage: {
          model_calls: 1,
          model_tier: budget.model_tier,
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          cached_tokens: usage.cachedTokens,
          latency_ms: Date.now() - startedAt,
        },
        ...(streamToolCalls.length > 0 ? { tool_calls: streamToolCalls } : {}),
        ...(assembly.reasoning.length > 0 ? { reasoning: assembly.reasoning } : {}),
      };
    } finally {
      guard.cleanup();
    }
  }
}

export function createOpenAiCompatibleGateway(
  config: OpenAiCompatibleConfig,
): OpenAiCompatibleGateway {
  return new OpenAiCompatibleGateway(config);
}

export {
  AnthropicGateway,
  GeminiGateway,
  MultiProviderGateway,
  createMultiProviderGateway,
  createSingleTargetGateway,
  resolveAnthropicMessagesUrl,
  resolveGeminiGenerateUrl,
  sanitizeProtocolError,
  testLlmConnection,
  type LlmConnectionTestResult,
  type LlmProtocol,
  type LlmTargetConfig,
  type MultiProviderGatewayOptions,
} from "./multi-protocol.ts";
