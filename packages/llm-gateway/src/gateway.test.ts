import assert from "node:assert/strict";
import test from "node:test";
import type { ExecutionBudget } from "@savalet/contracts";
import {
  LlmGatewayError,
  MockLlmGateway,
  UsageMeter,
  assemblePromptMessages,
  assertBudget,
  createOpenAiCompatibleGateway,
  estimateTokens,
  zeroModelUsage,
  type PromptEnvelope,
} from "./index.ts";

const ENVELOPE: PromptEnvelope = {
  stable_prefix: ["core-rules", "tool-specs"],
  dynamic_suffix: ["time:now", "user:hello"],
};

function budget(overrides: Partial<ExecutionBudget> = {}): ExecutionBudget {
  return {
    model_tier: "fast",
    max_steps: 1,
    max_input_tokens: 12000,
    max_output_tokens: 1500,
    timeout_ms: 1000,
    ...overrides,
  };
}

test("assembles stable prefix separately from dynamic suffix", () => {
  const assembled = assemblePromptMessages({
    stable_prefix: ["core-rules", "tool-specs"],
    dynamic_suffix: ["time:now", "user:hello"],
  });
  assert.equal(assembled.system, "core-rules\n\ntool-specs");
  assert.equal(assembled.user, "time:now\n\nuser:hello");
  assert.equal(zeroModelUsage(5).model_calls, 0);
});

test("budget guard rejects model_tier none and oversized input before any call", async () => {
  const gateway = new MockLlmGateway({ replies: [{ text: "ok" }] });
  await assert.rejects(
    () => gateway.generate(ENVELOPE, budget({ model_tier: "none" })),
    (error: unknown) => error instanceof LlmGatewayError && error.code === "MODEL_TIER_NONE",
  );

  const oversized: PromptEnvelope = {
    stable_prefix: ["x".repeat(4000)],
    dynamic_suffix: [],
  };
  await assert.rejects(
    () => gateway.generate(oversized, budget({ max_input_tokens: 10 })),
    (error: unknown) => error instanceof LlmGatewayError && error.code === "INPUT_BUDGET_EXCEEDED",
  );
  assert.equal(gateway.callCount, 0);
  assert.throws(
    () => assertBudget(ENVELOPE, budget({ max_output_tokens: 0 })),
    (error: unknown) => error instanceof LlmGatewayError && error.code === "OUTPUT_BUDGET_EXCEEDED",
  );
});

test("mock gateway records call count and usage without external network", async () => {
  const gateway = new MockLlmGateway({
    replies: [
      {
        text: "first",
        input_tokens: 10,
        output_tokens: 2,
        cached_tokens: 4,
        latency_ms: 7,
      },
    ],
  });

  const response = await gateway.generate(ENVELOPE, budget());
  assert.equal(gateway.callCount, 1);
  assert.equal(response.text, "first");
  assert.equal(response.usage.model_calls, 1);
  assert.equal(response.usage.model_tier, "fast");
  assert.equal(response.usage.input_tokens, 10);
  assert.equal(response.usage.output_tokens, 2);
  assert.equal(response.usage.cached_tokens, 4);
  assert.equal(response.usage.latency_ms, 7);
  assert.equal(estimateTokens("abc") >= 1, true);
});

test("openai-compatible adapter selects fast/main model and maps usage", async () => {
  const captured: { url?: string; init?: RequestInit } = {};
  const fakeFetch: typeof fetch = async (input, init) => {
    captured.url = String(input);
    captured.init = init;
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "模型回答" } }],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 2,
          prompt_tokens_details: { cached_tokens: 4 },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const gateway = createOpenAiCompatibleGateway({
    baseUrl: "http://127.0.0.1:9999/v1",
    apiKey: "test-key",
    fastModel: "fast-model",
    mainModel: "main-model",
    fetch_impl: fakeFetch,
  });

  const fast = await gateway.generate(ENVELOPE, budget());
  assert.equal(fast.text, "模型回答");
  assert.equal(fast.usage.model_tier, "fast");
  assert.equal(fast.usage.cached_tokens, 4);
  assert.equal(captured.url, "http://127.0.0.1:9999/v1/chat/completions");
  const headers = new Headers(captured.init?.headers);
  assert.equal(headers.get("authorization"), "Bearer test-key");
  const body = JSON.parse(String(captured.init?.body)) as { model: string };
  assert.equal(body.model, "fast-model");

  await gateway.generate(ENVELOPE, budget({ model_tier: "main" }));
  const mainBody = JSON.parse(String(captured.init?.body)) as { model: string };
  assert.equal(mainBody.model, "main-model");
});

test("openai-compatible adapter parses tool calls", async () => {
  const fakeFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: "call_abc",
                  type: "function",
                  function: {
                    name: "knowledge.search",
                    arguments: JSON.stringify({ query: "tarjan", top_k: 3 }),
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 20, completion_tokens: 5 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  const gateway = createOpenAiCompatibleGateway({
    baseUrl: "http://127.0.0.1:9999/v1",
    fastModel: "fast-model",
    mainModel: "main-model",
    fetch_impl: fakeFetch,
  });

  const response = await gateway.generate(ENVELOPE, budget(), {
    tools: [
      {
        name: "knowledge.search",
        description: "search",
        parameters: { type: "object", properties: { query: { type: "string" } } },
      },
    ],
  });
  assert.deepEqual(response.tool_calls, [
    {
      call_id: "call_abc",
      tool_name: "knowledge.search",
      arguments: { query: "tarjan", top_k: 3 },
    },
  ]);
});

test("openai-compatible adapter converts upstream errors and enforces output budget", async () => {
  const errorFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({ error: { message: "bad key sk-abcdefghijk" } }),
      { status: 500, headers: { "content-type": "application/json" } },
    );
  const errorGateway = createOpenAiCompatibleGateway({
    baseUrl: "http://127.0.0.1:9999/v1",
    fastModel: "fast-model",
    mainModel: "main-model",
    fetch_impl: errorFetch,
  });
  await assert.rejects(
    () => errorGateway.generate(ENVELOPE, budget()),
    (error: unknown) => {
      assert.equal(error instanceof LlmGatewayError, true);
      if (error instanceof LlmGatewayError) {
        assert.equal(error.code, "UPSTREAM_ERROR");
        assert.doesNotMatch(error.message, /sk-abcdefghijk/);
      }
      return true;
    },
  );

  const outputFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        choices: [{ message: { content: "too long" } }],
        usage: { prompt_tokens: 10, completion_tokens: 500 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  const outputGateway = createOpenAiCompatibleGateway({
    baseUrl: "http://127.0.0.1:9999/v1",
    fastModel: "fast-model",
    mainModel: "main-model",
    fetch_impl: outputFetch,
  });
  await assert.rejects(
    () => outputGateway.generate(ENVELOPE, budget({ max_output_tokens: 100 })),
    (error: unknown) => error instanceof LlmGatewayError && error.code === "OUTPUT_BUDGET_EXCEEDED",
  );
});

test("openai-compatible adapter aborts timed-out requests", async () => {
  const hangingFetch: typeof fetch = (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal) {
        signal.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      }
    });
  const gateway = createOpenAiCompatibleGateway({
    baseUrl: "http://127.0.0.1:9999/v1",
    fastModel: "fast-model",
    mainModel: "main-model",
    fetch_impl: hangingFetch,
  });

  await assert.rejects(
    () => gateway.generate(ENVELOPE, budget({ timeout_ms: 20 })),
    (error: unknown) => error instanceof LlmGatewayError && error.code === "TIMEOUT",
  );
});

test("openai-compatible adapter times out even if fetch ignores abort", async () => {
  const stubbornFetch: typeof fetch = () => new Promise<Response>(() => {});
  const gateway = createOpenAiCompatibleGateway({
    baseUrl: "http://127.0.0.1:9999/v1",
    fastModel: "fast-model",
    mainModel: "main-model",
    fetch_impl: stubbornFetch,
  });

  await assert.rejects(
    () => gateway.generate(ENVELOPE, budget({ timeout_ms: 20 })),
    (error: unknown) => error instanceof LlmGatewayError && error.code === "TIMEOUT",
  );
});

test("openai-compatible adapter parses reasoning_content without requiring visible text", async () => {
  const fakeFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: null,
              reasoning_content: "先分析证据，再判断是否需要工具。",
            },
          },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 8 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  const gateway = createOpenAiCompatibleGateway({
    baseUrl: "http://127.0.0.1:9999/v1",
    fastModel: "fast-model",
    mainModel: "main-model",
    fetch_impl: fakeFetch,
  });

  const response = await gateway.generate(ENVELOPE, budget());
  assert.equal(response.text, "");
  assert.equal(response.reasoning, "先分析证据，再判断是否需要工具。");

  const aliasFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        choices: [{ message: { content: "正文", reasoning: "兼容字段思考" } }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  const aliasGateway = createOpenAiCompatibleGateway({
    baseUrl: "http://127.0.0.1:9999/v1",
    fastModel: "fast-model",
    mainModel: "main-model",
    fetch_impl: aliasFetch,
  });
  const aliasResponse = await aliasGateway.generate(ENVELOPE, budget());
  assert.equal(aliasResponse.reasoning, "兼容字段思考");
  assert.equal(aliasResponse.text, "正文");
});

test("openai-compatible adapter streams SSE reasoning, text, tool calls and usage", async () => {
  const captured: { body?: Record<string, unknown> } = {};
  const frames = [
    'data: {"choices":[{"delta":{"reasoning_content":"先想"}}]}\n\n',
    'data: {"choices":[{"delta":{"reasoning":"一想"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"# 标题"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"\\n\\n正文"}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"knowledge.search","arguments":"{\\"query\\""}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":":\\"tarjan\\"}"}}]}}]}\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
    "data: [DONE]\n\n",
  ];
  const fakeFetch: typeof fetch = async (_input, init) => {
    captured.body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) controller.enqueue(encoder.encode(frame));
        controller.close();
      },
    });
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    });
  };
  const gateway = createOpenAiCompatibleGateway({
    baseUrl: "http://127.0.0.1:9999/v1",
    fastModel: "fast-model",
    mainModel: "main-model",
    fetch_impl: fakeFetch,
  });

  const deltas: Array<{ kind: string; delta: string }> = [];
  const response = await gateway.generate(ENVELOPE, budget(), {
    onDelta: (chunk) => deltas.push(chunk),
  });

  assert.equal(captured.body?.stream, true);
  assert.deepEqual(captured.body?.stream_options, { include_usage: true });
  assert.equal(response.reasoning, "先想一想");
  assert.equal(response.text, "# 标题\n\n正文");
  assert.deepEqual(response.tool_calls, [
    {
      call_id: "call_1",
      tool_name: "knowledge.search",
      arguments: { query: "tarjan" },
    },
  ]);
  assert.equal(response.usage.input_tokens, 10);
  assert.equal(response.usage.output_tokens, 5);
  assert.deepEqual(
    deltas.filter((chunk) => chunk.kind === "reasoning").map((chunk) => chunk.delta),
    ["先想", "一想"],
  );
  assert.equal(
    deltas.filter((chunk) => chunk.kind === "text").map((chunk) => chunk.delta).join(""),
    "# 标题\n\n正文",
  );
});

test("onDelta still works when upstream ignores stream and returns JSON", async () => {
  const captured: { body?: Record<string, unknown> } = {};
  const fakeFetch: typeof fetch = async (_input, init) => {
    captured.body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "普通 JSON 回答", reasoning_content: "普通 JSON 思考" } }],
        usage: { prompt_tokens: 10, completion_tokens: 6 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const gateway = createOpenAiCompatibleGateway({
    baseUrl: "http://127.0.0.1:9999/v1",
    fastModel: "fast-model",
    mainModel: "main-model",
    fetch_impl: fakeFetch,
  });

  const deltas: Array<{ kind: string; delta: string }> = [];
  const response = await gateway.generate(ENVELOPE, budget(), {
    onDelta: (chunk) => deltas.push(chunk),
  });
  assert.equal(captured.body?.stream, true);
  assert.equal(response.text, "普通 JSON 回答");
  assert.equal(response.reasoning, "普通 JSON 思考");
  assert.deepEqual(deltas, [
    { kind: "reasoning", delta: "普通 JSON 思考" },
    { kind: "text", delta: "普通 JSON 回答" },
  ]);
});

test("mock gateway supports reasoning and onDelta hooks", async () => {
  const gateway = new MockLlmGateway({
    replies: [{ text: "Mock 正文", reasoning: "Mock 思考" }],
  });
  const deltas: Array<{ kind: string; delta: string }> = [];
  const response = await gateway.generate(ENVELOPE, budget(), {
    onDelta: (chunk) => deltas.push(chunk),
  });
  assert.equal(response.reasoning, "Mock 思考");
  assert.deepEqual(deltas, [
    { kind: "reasoning", delta: "Mock 思考" },
    { kind: "text", delta: "Mock 正文" },
  ]);
});

test("usage meter aggregates model calls, tokens and highest tier", () => {
  const meter = new UsageMeter();
  meter.record({
    model_calls: 1,
    model_tier: "fast",
    input_tokens: 10,
    output_tokens: 2,
    cached_tokens: 1,
    latency_ms: 5,
  });
  meter.record({
    model_calls: 1,
    model_tier: "main",
    input_tokens: 20,
    output_tokens: 4,
    cached_tokens: 0,
    latency_ms: 8,
  });
  const total = meter.total(20, "none");
  assert.equal(total.model_calls, 2);
  assert.equal(total.model_tier, "main");
  assert.equal(total.input_tokens, 30);
  assert.equal(total.output_tokens, 6);
  assert.equal(total.cached_tokens, 1);
  assert.equal(total.latency_ms, 20);
});
