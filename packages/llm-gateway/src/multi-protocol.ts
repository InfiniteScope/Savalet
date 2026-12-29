import type { AnswerUsage, ExecutionBudget } from "@savalet/contracts";
import {
  LlmGatewayError,
  OpenAiCompatibleGateway,
  StreamOutputBudget,
  assemblePromptMessages,
  assertBudget,
  createActivityTimeoutController,
  createToolNameCodec,
  readGatewayJson,
  estimateTokens,
  type ActivityTimeoutController,
  type GatewayRequestOptions,
  type GatewayResponse,
  type GatewayStreamDelta,
  type LlmGateway,
  type LlmToolCall,
  type PromptEnvelope,
  type ToolNameCodec,
} from "./index.ts";

/** 支持的大语言模型协议格式。 */
export type LlmProtocol = "openai" | "anthropic" | "gemini";

export interface LlmTargetConfig {
  protocol: LlmProtocol;
  baseUrl: string;
  apiKey?: string;
  model: string;
  capabilities?: { reasoning?: boolean; vision?: boolean };
  timeout_ms?: number;
  temperature?: number;
  extra_headers?: Record<string, string>;
  fetch_impl?: typeof fetch;
}

export interface LlmConnectionTestResult {
  ok: boolean;
  protocol: LlmProtocol;
  model: string;
  latency_ms: number;
  preview?: string;
  error_code?: string;
  error_message?: string;
}

const ANTHROPIC_DEFAULT_VERSION = "2023-06-01";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegInt(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

export function sanitizeProtocolError(message: string): string {
  return message
    .replace(/sk-ant-[A-Za-z0-9_-]{8,}/g, "<redacted-secret>")
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "<redacted-secret>")
    .replace(/AIza[0-9A-Za-z_-]{16,}/g, "<redacted-secret>")
    .replace(/\b[0-9a-f]{16,}\.[A-Za-z0-9_-]{8,}/gi, "<redacted-secret>")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/\-=]{8,}/gi, "$1 <redacted-secret>")
    .replace(/(key|api_key|token)=([^&\s]+)/gi, "$1=<redacted>")
    .slice(0, 400);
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
    // 消费端回调异常不影响主网关返回。
  }
}

function assertValidUrl(raw: string, label: string): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new LlmGatewayError("CONFIG_ERROR", `${label} baseUrl 不能为空`);
  }
  const trimmed = raw.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new LlmGatewayError("CONFIG_ERROR", `${label} baseUrl 不是合法 URL：${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new LlmGatewayError("CONFIG_ERROR", `${label} baseUrl 只允许 http/https 协议`);
  }
  return trimmed;
}

/** 构造规范化的交替对话数组（Anthropic 与 Gemini 均要求 user 开头且相邻同角色合并）。 */
function buildAlternatingTurns(
  envelope: PromptEnvelope,
): { system: string; turns: Array<{ role: "user" | "assistant"; content: string }> } {
  const { system, user } = assemblePromptMessages(envelope);
  const raw: Array<{ role: "user" | "assistant"; content: string }> = [];
  if (Array.isArray(envelope.history)) {
    for (const item of envelope.history) {
      if (
        item &&
        (item.role === "user" || item.role === "assistant") &&
        typeof item.content === "string" &&
        item.content.trim().length > 0
      ) {
        raw.push({ role: item.role, content: item.content });
      }
    }
  }
  raw.push({ role: "user", content: user.length > 0 ? user : "（空输入）" });

  const merged: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (const turn of raw) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === turn.role) {
      prev.content = `${prev.content}\n\n${turn.content}`;
    } else {
      merged.push({ ...turn });
    }
  }
  if (merged[0]?.role !== "user") {
    merged.unshift({ role: "user", content: "（继续对话）" });
  }
  return { system, turns: merged };
}

function notifyStreamActivity(
  guard: ActivityTimeoutController,
  onActivity?: () => void,
): void {
  guard.touch();
  try {
    onActivity?.();
  } catch {
    // 活动回调异常不影响主流程。
  }
}

// ---------- Anthropic Messages API 适配器 ----------

export function resolveAnthropicMessagesUrl(baseUrl: string): string {
  const trimmed = assertValidUrl(baseUrl, "Anthropic");
  if (trimmed.endsWith("/messages")) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed}/messages`;
  return `${trimmed}/v1/messages`;
}

export class AnthropicGateway implements LlmGateway {
  private readonly target: LlmTargetConfig;
  private readonly endpoint: string;
  private readonly fetchImpl: typeof fetch;

  constructor(target: LlmTargetConfig) {
    if (!target.model || target.model.trim().length === 0) {
      throw new LlmGatewayError("CONFIG_ERROR", "Anthropic model 不能为空");
    }
    const fetchImpl = target.fetch_impl ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") {
      throw new LlmGatewayError("CONFIG_ERROR", "当前 Node.js 运行时不支持原生 fetch");
    }
    this.target = target;
    this.endpoint = resolveAnthropicMessagesUrl(target.baseUrl);
    this.fetchImpl = fetchImpl;
  }

  async generate(
    envelope: PromptEnvelope,
    budget: ExecutionBudget,
    options: GatewayRequestOptions = {},
  ): Promise<GatewayResponse> {
    const estimate = assertBudget(envelope, budget, options);
    const { system, turns } = buildAlternatingTurns(envelope);
    const streaming = typeof options.onDelta === "function";

    const requestBody: Record<string, unknown> = {
      model: this.target.model,
      max_tokens: budget.max_output_tokens,
      messages: !options.images?.length ? turns : [
        ...turns.slice(0, -1),
        { role: "user", content: [
          { type: "text", text: turns.at(-1)!.content },
          ...options.images.map(image => ({ type: "image", source: {
            type: "base64", media_type: image.mime, data: image.data,
          } })),
        ] },
      ],
      stream: streaming,
    };
    if (system.length > 0) {
      requestBody.system = system;
    }
    const temperature = options.temperature ?? this.target.temperature;
    if (typeof temperature === "number" && Number.isFinite(temperature)) {
      requestBody.temperature = temperature;
    }
    const toolCodec = createToolNameCodec(options.tools);
    if (Array.isArray(options.tools) && options.tools.length > 0) {
      requestBody.tools = options.tools.map((tool) => ({
        name: toolCodec.toWire(tool.name),
        description: tool.description ?? "",
        input_schema: tool.parameters ?? { type: "object", properties: {} },
      }));
      if (options.tool_choice === "none") {
        requestBody.tool_choice = { type: "none" };
      } else {
        requestBody.tool_choice = { type: "auto" };
      }
    }

    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: streaming ? "text/event-stream, application/json" : "application/json",
      "anthropic-version": ANTHROPIC_DEFAULT_VERSION,
    };
    if (typeof this.target.apiKey === "string" && this.target.apiKey.length > 0) {
      headers["x-api-key"] = this.target.apiKey;
    }
    if (this.target.extra_headers) {
      for (const [k, v] of Object.entries(this.target.extra_headers)) {
        if (typeof v === "string") headers[k] = v;
      }
    }

    const budgetTimeout = Math.max(1, Math.floor(budget.timeout_ms));
    const configuredTimeout =
      typeof this.target.timeout_ms === "number" && this.target.timeout_ms > 0
        ? Math.floor(this.target.timeout_ms)
        : budgetTimeout;
    const timeoutMs = Math.max(1, Math.min(budgetTimeout, configuredTimeout));
    const guard = createActivityTimeoutController(timeoutMs, budget.model_tier, options.signal, "Anthropic");
    const startedAt = Date.now();

    try {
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
        throw new LlmGatewayError("UPSTREAM_ERROR", "无法连接 Anthropic 接口", { cause });
      }
      notifyStreamActivity(guard, options.onActivity);

      const contentType = String(response.headers.get("content-type") ?? "").toLowerCase();
      if (!response.ok) {
        let msg = `Anthropic 请求失败（HTTP ${response.status}）`;
        try {
          const errJson = await readGatewayJson(response, guard);
          if (isRecord(errJson)) {
            const inner = isRecord(errJson.error) ? errJson.error : errJson;
            if (typeof inner.message === "string" && inner.message.trim().length > 0) {
              msg = sanitizeProtocolError(inner.message);
            }
          }
        } catch (cause) {
          if (cause instanceof LlmGatewayError) throw cause;
          // 忽略非 JSON 错误体
        }
        throw new LlmGatewayError("UPSTREAM_ERROR", msg, { status: response.status });
      }

      if (contentType.includes("text/event-stream") && response.body) {
        return await this.parseStreamResponse(
          response,
          budget,
          estimate.input_tokens,
          startedAt,
          options,
          guard,
          toolCodec,
        );
      }

      let data: unknown;
      try {
        data = await readGatewayJson(response, guard);
      } catch (cause) {
        if (cause instanceof LlmGatewayError) throw cause;
        throw new LlmGatewayError("INVALID_RESPONSE", "Anthropic 返回了非 JSON 响应", {
          status: response.status,
          cause,
        });
      }
      if (!isRecord(data)) {
        throw new LlmGatewayError("INVALID_RESPONSE", "Anthropic 响应不是 JSON 对象", {
          status: response.status,
        });
      }
      return this.parseJsonPayload(
        data,
        response.status,
        budget,
        estimate.input_tokens,
        startedAt,
        options,
        toolCodec,
      );
    } finally {
      guard.cleanup();
    }
  }

  private parseJsonPayload(
    data: Record<string, unknown>,
    status: number,
    budget: ExecutionBudget,
    estimatedInput: number,
    startedAt: number,
    options: GatewayRequestOptions,
    toolCodec: ToolNameCodec,
  ): GatewayResponse {
    const blocks = Array.isArray(data.content) ? data.content : [];
    const texts: string[] = [];
    const thinkings: string[] = [];
    const toolCalls: LlmToolCall[] = [];

    blocks.forEach((block, index) => {
      if (!isRecord(block)) return;
      if (block.type === "text" && typeof block.text === "string") {
        texts.push(block.text);
      } else if (block.type === "thinking" && typeof block.thinking === "string") {
        thinkings.push(block.thinking);
      } else if (block.type === "tool_use" && typeof block.name === "string") {
        toolCalls.push({
          call_id: typeof block.id === "string" && block.id.length > 0 ? block.id : `ant_call_${index}`,
          tool_name: toolCodec.fromWire(block.name),
          arguments: isRecord(block.input) ? block.input : {},
        });
      }
    });

    const text = texts.join("");
    const reasoning = thinkings.join("");
    if (text.length === 0 && reasoning.length === 0 && toolCalls.length === 0 && data.stop_reason !== "max_tokens") {
      throw new LlmGatewayError("INVALID_RESPONSE", "Anthropic 响应既没有正文也没有工具调用", { status });
    }

    if (typeof options.onDelta === "function") {
      emitDelta(options.onDelta, "reasoning", reasoning);
      emitDelta(options.onDelta, "text", text);
    }

    const usageRaw = isRecord(data.usage) ? data.usage : {};
    const inputTokens = nonNegInt(usageRaw.input_tokens, 0) || estimatedInput;
    const outputTokens =
      nonNegInt(usageRaw.output_tokens, 0) ||
      estimateTokens(reasoning + text + (toolCalls.length > 0 ? JSON.stringify(toolCalls) : ""));
    const cachedTokens = nonNegInt(usageRaw.cache_read_input_tokens, 0);

    return this.buildCheckedResponse(
      { text, reasoning, toolCalls, inputTokens, outputTokens, cachedTokens, truncated: data.stop_reason === "max_tokens" },
      budget,
      status,
      startedAt,
    );
  }

  private async parseStreamResponse(
    response: Response,
    budget: ExecutionBudget,
    estimatedInput: number,
    startedAt: number,
    options: GatewayRequestOptions,
    guard: ActivityTimeoutController,
    toolCodec: ToolNameCodec,
  ): Promise<GatewayResponse> {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let text = "";
    let reasoning = "";
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let stopReason: string | null = null;
    let sawData = false;
    const outputBudget = new StreamOutputBudget();
    const toolMap = new Map<number, { id: string; name: string; json: string }>();

    const handleFrame = (rawData: string): void => {
      if (!rawData || rawData === "[DONE]") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawData);
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;
      sawData = true;
      const type = parsed.type;
      if (type === "message_start" && isRecord(parsed.message) && isRecord(parsed.message.usage)) {
        const u = parsed.message.usage;
        inputTokens = nonNegInt(u.input_tokens, inputTokens);
        cachedTokens = nonNegInt(u.cache_read_input_tokens, cachedTokens);
      } else if (type === "message_delta") {
        if (isRecord(parsed.delta) && typeof parsed.delta.stop_reason === "string") {
          stopReason = parsed.delta.stop_reason;
        }
        if (isRecord(parsed.usage)) {
          outputTokens = nonNegInt(parsed.usage.output_tokens, outputTokens);
        }
      } else if (type === "content_block_start" && isRecord(parsed.content_block)) {
        const idx = typeof parsed.index === "number" ? parsed.index : toolMap.size;
        const block = parsed.content_block;
        if (block.type === "tool_use" && typeof block.name === "string") {
          const json = isRecord(block.input) && Object.keys(block.input).length > 0
            ? JSON.stringify(block.input) : "";
          outputBudget.addArguments(json);
          toolMap.set(idx, {
            id: typeof block.id === "string" ? block.id : `ant_call_${idx}`,
            name: block.name,
            json,
          });
        }
      } else if (type === "content_block_delta" && isRecord(parsed.delta)) {
        const delta = parsed.delta;
        const idx = typeof parsed.index === "number" ? parsed.index : 0;
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          text += delta.text;
          emitDelta(options.onDelta, "text", delta.text);
        } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          reasoning += delta.thinking;
          emitDelta(options.onDelta, "reasoning", delta.thinking);
        } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          const current = toolMap.get(idx);
          if (current) {
            outputBudget.addArguments(delta.partial_json);
            current.json += delta.partial_json;
          }
        }
      }
    };

    const flushBlock = (block: string): void => {
      const dataLines: string[] = [];
      for (const line of block.replace(/\r\n/g, "\n").split("\n")) {
        const trimmed = line.trim();
        if (trimmed.startsWith("data:")) dataLines.push(trimmed.slice(5).trimStart());
      }
      if (dataLines.length > 0) handleFrame(dataLines.join("\n").trim());
    };

    try {
      await Promise.race([
        (async () => {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            outputBudget.addStreamBytes(chunk.value.byteLength);
            if (chunk.value && chunk.value.byteLength > 0) {
              notifyStreamActivity(guard, options.onActivity);
            }
            buffer = `${buffer}${decoder.decode(chunk.value, { stream: true })}`.replace(/\r\n/g, "\n");
            let sep = buffer.indexOf("\n\n");
            while (sep >= 0) {
              flushBlock(buffer.slice(0, sep));
              buffer = buffer.slice(sep + 2);
              sep = buffer.indexOf("\n\n");
            }
          }
          buffer = `${buffer}${decoder.decode()}`.replace(/\r\n/g, "\n");
          if (buffer.trim().length > 0) flushBlock(buffer);
        })(),
        guard.timeoutPromise,
      ]);
    } catch (cause) {
      if (cause instanceof LlmGatewayError) throw cause;
      if (guard.isTimedOut()) {
        throw new LlmGatewayError("TIMEOUT", guard.timeoutMessage(), { status: response.status, cause });
      }
      if (guard.isAbortedExternally()) {
        throw new LlmGatewayError("ABORTED", "模型请求已被调用方取消", { status: response.status, cause });
      }
      throw new LlmGatewayError("UPSTREAM_ERROR", "Anthropic 流式响应中断", { status: response.status, cause });
    } finally {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }

    if (!sawData) {
      throw new LlmGatewayError("INVALID_RESPONSE", "Anthropic 流式响应中无可解析帧", {
        status: response.status,
      });
    }

    const toolCalls: LlmToolCall[] = [...toolMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, entry]) => {
        let args: Record<string, unknown> = {};
        let parseError: string | undefined;
        if (entry.json.trim().length > 0) {
          try {
            const parsed = JSON.parse(entry.json);
            if (isRecord(parsed)) {
              args = parsed;
            } else {
              parseError = "工具参数 JSON 不是对象结构";
            }
          } catch {
            args = {};
            parseError =
              stopReason === "max_tokens"
                ? "工具参数 JSON 因达到单次输出上限（max_tokens）被截断"
                : "工具参数 JSON 格式不完整，无法解析";
          }
        }
        return {
          call_id: entry.id,
          tool_name: toolCodec.fromWire(entry.name),
          arguments: args,
          ...(parseError ? { arguments_parse_error: parseError } : {}),
        };
      });

    if (text.length === 0 && reasoning.length === 0 && toolCalls.length === 0 && stopReason !== "max_tokens") {
      throw new LlmGatewayError("INVALID_RESPONSE", "Anthropic 流式响应无有效内容", {
        status: response.status,
      });
    }

    const finalInput = inputTokens > 0 ? inputTokens : estimatedInput;
    const finalOutput =
      outputTokens > 0
        ? outputTokens
        : estimateTokens(reasoning + text + (toolCalls.length > 0 ? JSON.stringify(toolCalls) : ""));

    return this.buildCheckedResponse(
      { text, reasoning, toolCalls, inputTokens: finalInput, outputTokens: finalOutput, cachedTokens, truncated: stopReason === "max_tokens" },
      budget,
      response.status,
      startedAt,
    );
  }

  private buildCheckedResponse(
    parts: {
      truncated: boolean;
      text: string;
      reasoning: string;
      toolCalls: LlmToolCall[];
      inputTokens: number;
      outputTokens: number;
      cachedTokens: number;
    },
    budget: ExecutionBudget,
    status: number,
    startedAt: number,
  ): GatewayResponse {
    if (parts.inputTokens > budget.max_input_tokens) {
      throw new LlmGatewayError(
        "INPUT_BUDGET_EXCEEDED",
        `模型报告输入 ${parts.inputTokens} tokens，超过上限 ${budget.max_input_tokens}`,
        { status },
      );
    }
    if (parts.outputTokens > budget.max_output_tokens) {
      throw new LlmGatewayError(
        "OUTPUT_BUDGET_EXCEEDED",
        `模型报告输出 ${parts.outputTokens} tokens，超过上限 ${budget.max_output_tokens}`,
        { status },
      );
    }
    const usage: AnswerUsage = {
      model_calls: 1,
      model_tier: budget.model_tier,
      input_tokens: parts.inputTokens,
      output_tokens: parts.outputTokens,
      cached_tokens: parts.cachedTokens,
      latency_ms: Math.max(0, Date.now() - startedAt),
    };
    return {
      text: parts.text,
      ...(parts.truncated ? { output_truncated: true } : {}),
      usage,
      ...(parts.toolCalls.length > 0 ? { tool_calls: parts.toolCalls } : {}),
      ...(parts.reasoning.length > 0 ? { reasoning: parts.reasoning } : {}),
    };
  }
}

// ---------- Google Gemini API 适配器 ----------

export function resolveGeminiGenerateUrl(baseUrl: string, model: string, streaming: boolean): string {
  const trimmed = assertValidUrl(baseUrl, "Gemini");
  const cleanModel = model.trim().replace(/^models\//, "");
  const encodedModel = encodeURIComponent(cleanModel);
  const action = streaming ? "streamGenerateContent?alt=sse" : "generateContent";

  if (trimmed.includes(":generateContent") || trimmed.includes(":streamGenerateContent")) {
    return trimmed;
  }
  if (/\/v1(beta|alpha)?$/i.test(trimmed)) {
    return `${trimmed}/models/${encodedModel}:${action}`;
  }
  return `${trimmed}/v1beta/models/${encodedModel}:${action}`;
}

export class GeminiGateway implements LlmGateway {
  private readonly target: LlmTargetConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(target: LlmTargetConfig) {
    if (!target.model || target.model.trim().length === 0) {
      throw new LlmGatewayError("CONFIG_ERROR", "Gemini model 不能为空");
    }
    assertValidUrl(target.baseUrl, "Gemini");
    const fetchImpl = target.fetch_impl ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") {
      throw new LlmGatewayError("CONFIG_ERROR", "当前 Node.js 运行时不支持原生 fetch");
    }
    this.target = target;
    this.fetchImpl = fetchImpl;
  }

  async generate(
    envelope: PromptEnvelope,
    budget: ExecutionBudget,
    options: GatewayRequestOptions = {},
  ): Promise<GatewayResponse> {
    const estimate = assertBudget(envelope, budget, options);
    const { system, turns } = buildAlternatingTurns(envelope);
    const streaming = typeof options.onDelta === "function";
    const endpoint = resolveGeminiGenerateUrl(this.target.baseUrl, this.target.model, streaming);

    const requestBody: Record<string, unknown> = {
      contents: turns.map((turn, index) => ({
        role: turn.role === "assistant" ? "model" : "user",
        parts: [{ text: turn.content }, ...(index === turns.length - 1
          ? (options.images ?? []).map(image => ({ inlineData: { mimeType: image.mime, data: image.data } })) : [])],
      })),
      generationConfig: {
        maxOutputTokens: budget.max_output_tokens,
        ...(typeof (options.temperature ?? this.target.temperature) === "number" &&
        Number.isFinite(options.temperature ?? this.target.temperature)
          ? { temperature: options.temperature ?? this.target.temperature }
          : {}),
      },
    };
    if (system.length > 0) {
      requestBody.systemInstruction = { parts: [{ text: system }] };
    }
    const toolCodec = createToolNameCodec(options.tools);
    if (Array.isArray(options.tools) && options.tools.length > 0) {
      requestBody.tools = [
        {
          functionDeclarations: options.tools.map((tool) => ({
            name: toolCodec.toWire(tool.name),
            description: tool.description ?? "",
            parameters: tool.parameters ?? { type: "object", properties: {} },
          })),
        },
      ];
      if (options.tool_choice === "none") {
        requestBody.toolConfig = { functionCallingConfig: { mode: "NONE" } };
      }
    }

    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: streaming ? "text/event-stream, application/json" : "application/json",
    };
    if (typeof this.target.apiKey === "string" && this.target.apiKey.length > 0) {
      headers["x-goog-api-key"] = this.target.apiKey;
    }
    if (this.target.extra_headers) {
      for (const [k, v] of Object.entries(this.target.extra_headers)) {
        if (typeof v === "string") headers[k] = v;
      }
    }

    const budgetTimeout = Math.max(1, Math.floor(budget.timeout_ms));
    const configuredTimeout =
      typeof this.target.timeout_ms === "number" && this.target.timeout_ms > 0
        ? Math.floor(this.target.timeout_ms)
        : budgetTimeout;
    const timeoutMs = Math.max(1, Math.min(budgetTimeout, configuredTimeout));
    const guard = createActivityTimeoutController(timeoutMs, budget.model_tier, options.signal, "Gemini");
    const startedAt = Date.now();

    try {
      let response: Response;
      try {
        response = await Promise.race([
          this.fetchImpl(endpoint, {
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
        throw new LlmGatewayError("UPSTREAM_ERROR", "无法连接 Gemini 接口", { cause });
      }
      notifyStreamActivity(guard, options.onActivity);

      if (!response.ok) {
        let msg = `Gemini 请求失败（HTTP ${response.status}）`;
        try {
          const errJson = await readGatewayJson(response, guard);
          if (isRecord(errJson)) {
            const inner = isRecord(errJson.error) ? errJson.error : errJson;
            if (typeof inner.message === "string" && inner.message.trim().length > 0) {
              msg = sanitizeProtocolError(inner.message);
            }
          }
        } catch (cause) {
          if (cause instanceof LlmGatewayError) throw cause;
          // 忽略非 JSON 错误体
        }
        throw new LlmGatewayError("UPSTREAM_ERROR", msg, { status: response.status });
      }

      const contentType = String(response.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("text/event-stream") && response.body) {
        return await this.parseStreamResponse(
          response,
          budget,
          estimate.input_tokens,
          startedAt,
          options,
          guard,
          toolCodec,
        );
      }

      let data: unknown;
      try {
        data = await readGatewayJson(response, guard);
      } catch (cause) {
        if (cause instanceof LlmGatewayError) throw cause;
        throw new LlmGatewayError("INVALID_RESPONSE", "Gemini 返回了非 JSON 响应", {
          status: response.status,
          cause,
        });
      }
      if (!isRecord(data)) {
        throw new LlmGatewayError("INVALID_RESPONSE", "Gemini 响应不是 JSON 对象", {
          status: response.status,
        });
      }
      const assembly = createGeminiAssembly();
      appendGeminiChunk(assembly, data, toolCodec);
      return this.finishResponse(
        assembly,
        response.status,
        budget,
        estimate.input_tokens,
        startedAt,
        options,
        true,
      );
    } finally {
      guard.cleanup();
    }
  }

  private async parseStreamResponse(
    response: Response,
    budget: ExecutionBudget,
    estimatedInput: number,
    startedAt: number,
    options: GatewayRequestOptions,
    guard: ActivityTimeoutController,
    toolCodec: ToolNameCodec,
  ): Promise<GatewayResponse> {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const assembly = createGeminiAssembly();
    const outputBudget = new StreamOutputBudget();
    let sawData = false;

    const consumeBlock = (block: string): void => {
      const dataLines: string[] = [];
      for (const line of block.replace(/\r\n/g, "\n").split("\n")) {
        const trimmed = line.trim();
        if (trimmed.startsWith("data:")) dataLines.push(trimmed.slice(5).trimStart());
      }
      const raw = dataLines.join("\n").trim();
      if (!raw || raw === "[DONE]") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        // 单帧损坏不终止流
        return;
      }
      if (!isRecord(parsed)) return;
      sawData = true;
      const extracted = appendGeminiChunk(assembly, parsed, toolCodec, outputBudget);
      emitDelta(options.onDelta, "reasoning", extracted.reasoning);
      emitDelta(options.onDelta, "text", extracted.text);
    };

    try {
      await Promise.race([
        (async () => {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            outputBudget.addStreamBytes(chunk.value.byteLength);
            if (chunk.value && chunk.value.byteLength > 0) {
              notifyStreamActivity(guard, options.onActivity);
            }
            buffer = `${buffer}${decoder.decode(chunk.value, { stream: true })}`.replace(/\r\n/g, "\n");
            let sep = buffer.indexOf("\n\n");
            while (sep >= 0) {
              consumeBlock(buffer.slice(0, sep));
              buffer = buffer.slice(sep + 2);
              sep = buffer.indexOf("\n\n");
            }
          }
          buffer = `${buffer}${decoder.decode()}`.replace(/\r\n/g, "\n");
          if (buffer.trim().length > 0) consumeBlock(buffer);
        })(),
        guard.timeoutPromise,
      ]);
    } catch (cause) {
      if (cause instanceof LlmGatewayError) throw cause;
      if (guard.isTimedOut()) {
        throw new LlmGatewayError("TIMEOUT", guard.timeoutMessage(), { status: response.status, cause });
      }
      if (guard.isAbortedExternally()) {
        throw new LlmGatewayError("ABORTED", "模型请求已被调用方取消", { status: response.status, cause });
      }
      throw new LlmGatewayError("UPSTREAM_ERROR", "Gemini 流式响应中断", { status: response.status, cause });
    } finally {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }

    if (!sawData) {
      throw new LlmGatewayError("INVALID_RESPONSE", "Gemini 流式响应无有效帧", {
        status: response.status,
      });
    }
    return this.finishResponse(
      assembly,
      response.status,
      budget,
      estimatedInput,
      startedAt,
      options,
      false,
    );
  }

  private finishResponse(
    assembly: GeminiAssembly,
    status: number,
    budget: ExecutionBudget,
    estimatedInput: number,
    startedAt: number,
    options: GatewayRequestOptions,
    emitAtEnd: boolean,
  ): GatewayResponse {
    const { text, reasoning, toolCalls, inputTokens, outputTokens, cachedTokens } = assembly;

    if (text.length === 0 && reasoning.length === 0 && toolCalls.length === 0 && !assembly.truncated) {
      throw new LlmGatewayError("INVALID_RESPONSE", "Gemini 响应既没有正文也没有工具调用", { status });
    }

    if (emitAtEnd && typeof options.onDelta === "function") {
      emitDelta(options.onDelta, "reasoning", reasoning);
      emitDelta(options.onDelta, "text", text);
    }

    const finalInput = inputTokens > 0 ? inputTokens : estimatedInput;
    const finalOutput =
      outputTokens > 0
        ? outputTokens
        : estimateTokens(reasoning + text + (toolCalls.length > 0 ? JSON.stringify(toolCalls) : ""));

    if (finalInput > budget.max_input_tokens) {
      throw new LlmGatewayError(
        "INPUT_BUDGET_EXCEEDED",
        `模型报告输入 ${finalInput} tokens，超过上限 ${budget.max_input_tokens}`,
        { status },
      );
    }
    if (finalOutput > budget.max_output_tokens) {
      throw new LlmGatewayError(
        "OUTPUT_BUDGET_EXCEEDED",
        `模型报告输出 ${finalOutput} tokens，超过上限 ${budget.max_output_tokens}`,
        { status },
      );
    }

    return {
      text,
      usage: {
        model_calls: 1,
        model_tier: budget.model_tier,
        input_tokens: finalInput,
        output_tokens: finalOutput,
        cached_tokens: cachedTokens,
        latency_ms: Math.max(0, Date.now() - startedAt),
      },
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      ...(assembly.truncated ? { output_truncated: true } : {}),
      ...(reasoning.length > 0 ? { reasoning } : {}),
    };
  }
}

interface GeminiAssembly {
  truncated?: boolean;
  text: string;
  reasoning: string;
  toolCalls: LlmToolCall[];
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}

function createGeminiAssembly(): GeminiAssembly {
  return { text: "", reasoning: "", toolCalls: [], inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
}

function appendGeminiChunk(
  assembly: GeminiAssembly,
  chunk: Record<string, unknown>,
  toolCodec: ToolNameCodec,
  outputBudget?: StreamOutputBudget,
) {
  if (Array.isArray(chunk.candidates) && chunk.candidates[0]?.finishReason === "MAX_TOKENS") assembly.truncated = true;
  const extracted = extractGeminiParts(chunk, toolCodec, assembly.toolCalls.length);
  for (const call of extracted.toolCalls) {
    if (outputBudget) outputBudget.addArguments(JSON.stringify(call.arguments));
    assembly.toolCalls.push(call);
  }
  assembly.text += extracted.text;
  assembly.reasoning += extracted.reasoning;
  if (isRecord(chunk.usageMetadata)) {
    const usage = chunk.usageMetadata;
    assembly.inputTokens = nonNegInt(usage.promptTokenCount, assembly.inputTokens);
    assembly.outputTokens = nonNegInt(usage.candidatesTokenCount, assembly.outputTokens);
    assembly.cachedTokens = nonNegInt(usage.cachedContentTokenCount, assembly.cachedTokens);
  }
  return extracted;
}

function extractGeminiParts(
  payload: Record<string, unknown>,
  toolCodec: ToolNameCodec,
  callOffset: number,
): {
  text: string;
  reasoning: string;
  toolCalls: LlmToolCall[];
} {
  const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
  const first = isRecord(candidates[0]) ? candidates[0] : {};
  const content = isRecord(first.content) ? first.content : {};
  const parts = Array.isArray(content.parts) ? content.parts : [];
  let text = "";
  let reasoning = "";
  const toolCalls: LlmToolCall[] = [];

  parts.forEach((part) => {
    if (!isRecord(part)) return;
    if (typeof part.text === "string") {
      if (part.thought === true) {
        reasoning += part.text;
      } else {
        text += part.text;
      }
    }
    if (isRecord(part.functionCall) && typeof part.functionCall.name === "string") {
      toolCalls.push({
        call_id: `gem_call_${Date.now()}_${callOffset + toolCalls.length}`,
        tool_name: toolCodec.fromWire(part.functionCall.name),
        arguments: isRecord(part.functionCall.args) ? part.functionCall.args : {},
      });
    }
  });

  return { text, reasoning, toolCalls };
}

// ---------- 统一单目标工厂、动态多协议路由网关与连通性测试 ----------

export function createSingleTargetGateway(target: LlmTargetConfig): LlmGateway {
  if (target.protocol === "anthropic") {
    return new AnthropicGateway(target);
  }
  if (target.protocol === "gemini") {
    return new GeminiGateway(target);
  }
  return new OpenAiCompatibleGateway({
    baseUrl: target.baseUrl,
    ...(target.apiKey !== undefined ? { apiKey: target.apiKey } : {}),
    fastModel: target.model,
    mainModel: target.model,
    ...(target.capabilities ? { model_capabilities: { [target.model]: target.capabilities } } : {}),
    ...(target.timeout_ms !== undefined ? { timeout_ms: target.timeout_ms } : {}),
    ...(target.temperature !== undefined ? { temperature: target.temperature } : {}),
    ...(target.extra_headers ? { extra_headers: target.extra_headers } : {}),
    ...(target.fetch_impl ? { fetch_impl: target.fetch_impl } : {}),
  });
}

export interface MultiProviderGatewayOptions {
  /** 动态按档位解析当前生效的目标模型（支持热更新且允许 fast/main 分属不同协议提供商）。 */
  resolveTarget: (tier: "fast" | "main") => LlmTargetConfig | null;
}

export class MultiProviderGateway implements LlmGateway {
  private readonly resolveTarget: (tier: "fast" | "main") => LlmTargetConfig | null;

  constructor(options: MultiProviderGatewayOptions) {
    this.resolveTarget = options.resolveTarget;
  }

  async generate(
    envelope: PromptEnvelope,
    budget: ExecutionBudget,
    options: GatewayRequestOptions = {},
  ): Promise<GatewayResponse> {
    assertBudget(envelope, budget, options);
    const tier = budget.model_tier === "main" ? "main" : "fast";
    const target = this.resolveTarget(tier);
    if (!target) {
      throw new LlmGatewayError("CONFIG_ERROR", `尚未配置或验证 ${tier} 档可用模型`);
    }
    const delegate = createSingleTargetGateway(target);
    return delegate.generate(envelope, budget, options);
  }
}

export function createMultiProviderGateway(
  options: MultiProviderGatewayOptions,
): MultiProviderGateway {
  return new MultiProviderGateway(options);
}

/**
 * 对任意 OpenAI / Anthropic / Gemini 模型配置执行真实最小连通性测试。
 * 失败时返回脱敏后的诊断错误码与原因，绝不泄露密钥。
 */
export async function testLlmConnection(
  target: LlmTargetConfig,
): Promise<LlmConnectionTestResult> {
  const startedAt = Date.now();
  try {
    const gateway = createSingleTargetGateway({
      ...target,
      timeout_ms: target.timeout_ms ?? 15_000,
    });
    const result = await gateway.generate(
      {
        stable_prefix: ["You are a minimal connectivity check endpoint."],
        dynamic_suffix: ["Reply with OK."],
      },
      {
        model_tier: "fast",
        max_steps: 1,
        max_input_tokens: 2048,
        max_output_tokens: 64,
        timeout_ms: target.timeout_ms ?? 15_000,
      },
      { temperature: 0, local_qwen_output: "text" },
    );
    const preview = (result.text || result.reasoning || "OK").trim().slice(0, 80);
    return {
      ok: true,
      protocol: target.protocol,
      model: target.model,
      latency_ms: Math.max(1, Date.now() - startedAt),
      preview,
    };
  } catch (error) {
    const latency = Math.max(1, Date.now() - startedAt);
    if (error instanceof LlmGatewayError) {
      return {
        ok: false,
        protocol: target.protocol,
        model: target.model,
        latency_ms: latency,
        error_code: error.code,
        error_message: sanitizeProtocolError(error.message),
      };
    }
    return {
      ok: false,
      protocol: target.protocol,
      model: target.model,
      latency_ms: latency,
      error_code: "UPSTREAM_ERROR",
      error_message: sanitizeProtocolError(error instanceof Error ? error.message : String(error)),
    };
  }
}
