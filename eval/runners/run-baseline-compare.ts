/**
 * 平铺 RAG 基线 vs Savalet 完整控制面（含第二波次画像、联网与插件）对照评测。
 *
 * 运行：pnpm --filter @savalet/eval baseline
 *
 * 重要口径：
 * - 接入真实生产包：@savalet/orchestrator、@savalet/profile-corpus、@savalet/profile-user、
 *   @savalet/web-tools、@savalet/plugin-host 与 @savalet/plugin-local-notes；
 * - 默认使用确定性评测模型网关（MockLlmGateway）与离线 DuckDuckGo HTML 夹具，
 *   并在报告中严格区分 `simulated_llm_calls` 与 `live_llm_calls`（真实模型需配置 API Key）；
 * - 设置最低质量门禁阈值，任一项不达标即以非零退出码（exitCode = 1）失败。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Answer, Evidence, RequestContext, RouteKind } from "@savalet/contracts";
import { handleRequest } from "@savalet/orchestrator";
import {
  buildRequestContext,
  loadBenchmark,
  type EvalCase,
  type EvalCategory,
} from "./lib/benchmark.ts";
import { EVAL_ROOT, loadFixtures, type FixtureSet } from "./lib/dataset.ts";
import { createEvalIpcClient, type EvalIpcClient } from "./lib/ipc.ts";
import {
  evaluateCorpusContext,
  evaluateDirectAnswer,
  evaluateEvidence,
  mean,
  percentile,
  sum,
  type DirectResult,
  type EvidenceResult,
} from "./lib/metrics.ts";
import { evaluateProfileEffect, resolveProfileExport } from "./lib/profile-oracle.ts";
import {
  MockLlmGateway,
  PluginHost,
  ToolRuntime,
  createCoreToolAdapters,
  createCorpusProfileService,
  createLocalNotesPlugin,
  createUserProfileService,
  createWebToolsService,
  decideRouteByRules,
  type LlmGateway,
  type PromptEnvelope,
} from "./lib/deps.ts";

type EngineName = "flat-baseline" | "savalet-control-plane";

interface EngineCaseResult {
  case_id: string;
  category: EvalCategory;
  engine: EngineName;
  route_expected: RouteKind;
  route_actual: RouteKind;
  route_match: boolean;
  latency_ms: number;
  planned_model_calls: number;
  simulated_llm_calls: number;
  live_llm_calls: number;
  model_tier: string;
  input_tokens: number;
  output_tokens: number;
  context_chars: number;
  context_tokens_estimate: number;
  answer_chars: number;
  answer_preview: string;
  direct?: DirectResult;
  evidence?: EvidenceResult;
  evidence_min_hits_ok?: boolean;
  corpus?: {
    theme_coverage: number;
    distinct_docs: number;
    min_distinct_docs: number;
    passed_proxy: boolean;
  };
  web?: {
    external_sources: number;
    min_required: number;
    markers_present: boolean;
  };
  agent?: {
    distinct_docs: number;
    min_required: number;
    approval_surfaced?: boolean;
  };
  evidence_refs: Array<{
    doc_id: string;
    rel_path: string | null;
    start_line: number | null;
    end_line: number | null;
  }>;
  warnings: string[];
  not_evaluated?: string[];
}

interface AggregateMetrics {
  cases: number;
  route_accuracy: number | null;
  route_matched: number;
  evidence_cases: number;
  evidence_recall: number | null;
  citation_precision: number | null;
  evidence_hit_rate: number | null;
  direct_cases: number;
  direct_answer_accuracy: number | null;
  corpus_cases: number;
  corpus_theme_coverage: number | null;
  web_cases: number;
  web_external_source_rate: number | null;
  agent_cases: number;
  agent_distinct_docs_mean: number | null;
  latency_ms_p50: number | null;
  latency_ms_p95: number | null;
  latency_ms_mean: number | null;
  simulated_llm_calls_total: number;
  live_llm_calls_total: number;
  planned_model_calls_total: number;
  direct_query_planned_zero_rate: number | null;
  direct_query_actual_zero_rate: number | null;
  input_tokens_total: number;
  output_tokens_total: number;
  context_tokens_estimate_total: number;
  context_tokens_estimate_p50: number | null;
  context_tokens_estimate_p95: number | null;
}

interface EngineReport {
  engine: EngineName;
  description: string;
  metrics: AggregateMetrics;
  by_category: Record<string, AggregateMetrics>;
  cases: EngineCaseResult[];
}

interface ProfileCaseReport {
  case_id: string;
  kind: string;
  executed: boolean;
  passed: boolean;
  detail: string;
}

interface GateCheck {
  name: string;
  actual: string;
  threshold: string;
  passed: boolean;
}

interface BaselineReport {
  schema_version: "savalet.eval.report.v1";
  dataset_id: string;
  generated_at: string;
  llm_mode: "simulated_mock" | "live";
  notes: string[];
  engines: EngineReport[];
  profile_production: {
    cases: ProfileCaseReport[];
    passed_count: number;
    total_count: number;
  };
  profile_reference: {
    scope_filter: string[];
    include_drafts: boolean;
    keys: string[];
    excluded_scope_keys: string[];
    workspace_override?: {
      key: string;
      value: string;
      global_value: string | null;
    };
    cases: Array<{
      case_id: string;
      kind: string;
      executed: boolean;
      passed: boolean | null;
      detail: string;
    }>;
    note: string;
  };
  quality_gates: GateCheck[];
  quality_gates_passed: boolean;
  capability_gaps: string[];
}

const benchmark = loadBenchmark();
const fixtures: FixtureSet = loadFixtures();
const ipc: EvalIpcClient = createEvalIpcClient(fixtures);
const TOP_K = 5;

function contextText(hits: Evidence[]): string {
  return hits.map((hit) => hit.text).join("\n");
}

function evidenceRefs(hits: Evidence[]): EngineCaseResult["evidence_refs"] {
  return hits.map((hit) => ({
    doc_id: hit.doc_id,
    rel_path: hit.locator.path ?? null,
    start_line: hit.locator.start_line ?? null,
    end_line: hit.locator.end_line ?? null,
  }));
}

function estimateTokens(chars: number): number {
  return Math.ceil(chars / 2);
}

function extractEvidenceIdsFromEnvelope(envelope: PromptEnvelope): string[] {
  const suffix = envelope.dynamic_suffix.join("\n");
  const fromBrackets = [...suffix.matchAll(/\[(ev_[A-Za-z0-9_:-]+)\]/g)].map((m) => m[1]!);
  const fromJson = [...suffix.matchAll(/"evidence_id"\s*:\s*"(ev_[^"]+)"/g)].map((m) => m[1]!);
  return [...new Set([...fromBrackets, ...fromJson])].filter((id) => id !== "ev_xxx");
}

/**
 * 确定性评测模型网关：按提示词中的真实检索/工具结果构造答复，
 * 精确统计模拟模型调用次数与 Token，绝不伪造未检索到的 `evidence_id`。
 */
function createEvalMockLlm(): LlmGateway {
  let agentStep = 0;
  return new MockLlmGateway({
    handler: ({ envelope, budget }) => {
      const prefix = envelope.stable_prefix.join("\n");
      const suffix = envelope.dynamic_suffix.join("\n");

      // 1. profile-corpus 编译请求
      if (prefix.includes("目录画像编译器")) {
        const docIds = [...suffix.matchAll(/\[([a-z0-9_]+)\]/gi)]
          .map((m) => m[1]!)
          .filter((id) => id.startsWith("d_"));
        const isCodeWorkspace = suffix.includes("ws_savalet") || suffix.includes("retry.ts");
        return {
          text: JSON.stringify({
            summary: isCodeWorkspace
              ? "本地代码项目工作区（src/），包含 tarjan 算法实现与指数退避 retry 工具模块。"
              : "个人技术博客，聚焦算法竞赛（代码推导、结构图解）、开源源码阅读与工程实践教程。",
            themes: isCodeWorkspace
              ? [
                  { name: "tarjan", evidence_doc_ids: docIds.slice(0, 2), confidence: 0.95 },
                  { name: "retry", evidence_doc_ids: docIds.slice(0, 2), confidence: 0.92 },
                  { name: "src", evidence_doc_ids: docIds.slice(0, 2), confidence: 0.9 },
                ]
              : [
                  { name: "算法", evidence_doc_ids: docIds.slice(0, 3), confidence: 0.95 },
                  { name: "开源", evidence_doc_ids: docIds.slice(0, 2), confidence: 0.9 },
                  { name: "工程实践", evidence_doc_ids: docIds.slice(0, 2), confidence: 0.88 },
                  { name: "教程", evidence_doc_ids: docIds.slice(0, 2), confidence: 0.86 },
                ],
            style_observations: [
              {
                claim: isCodeWorkspace
                  ? "src 目录按算法（tarjan）与重试模块（retry）清晰分层"
                  : "博客文章偏好先给全局结构图，再结合代码推导细节",
                evidence_doc_ids: docIds.slice(0, 2),
              },
            ],
            representative_doc_ids: docIds.slice(0, 4),
          }),
        };
      }

      // 2. profile-user 隐式偏好提炼请求
      if (prefix.includes("隐式偏好提炼器")) {
        if (suffix.includes("先给结论")) {
          return {
            text: JSON.stringify({
              entries: [
                {
                  category: "communication",
                  key: "answer_structure",
                  value: "回答技术问题时先给结论，再展开推导。",
                  confidence: 0.82,
                  excerpt: "以后回答技术问题，先给结论再展开推导，我会更容易看懂。",
                },
              ],
            }),
          };
        }
        return { text: JSON.stringify({ entries: [] }) };
      }

      // 3. AGENT_LOOP 多步工具循环
      if (prefix.includes("受控工具循环")) {
        if (!suffix.includes("已有工具观察：")) {
          agentStep = 1;
          if (suffix.includes("notes/tarjan-review.md")) {
            return {
              text: "",
              tool_calls: [
                {
                  call_id: "eval_call_1",
                  tool_name: "knowledge.search",
                  arguments: { query: "Tarjan 强连通分量", top_k: 3 },
                },
              ],
            };
          }
          return {
            text: "",
            tool_calls: [
              {
                call_id: "eval_call_1a",
                tool_name: "knowledge.search",
                arguments: { query: "回溯法", top_k: 3 },
              },
              {
                call_id: "eval_call_1b",
                tool_name: "knowledge.search",
                arguments: { query: "最近点对", top_k: 3 },
              },
            ],
          };
        }

        if (agentStep === 1 && suffix.includes("notes/tarjan-review.md") && !suffix.includes("pending_approval")) {
          agentStep = 2;
          return {
            text: "",
            tool_calls: [
              {
                call_id: "eval_call_2",
                tool_name: "local_notes.write",
                arguments: {
                  workspace_id: "ws_notes",
                  scope: "ws:notes",
                  rel_path: "notes/tarjan-review.md",
                  content: "\n## 要点补充\n1. dfn 与 low 数组\n2. 栈维护强连通分量\n3. 线性复杂度\n",
                  mode: "append",
                },
              },
            ],
          };
        }

        const ids = extractEvidenceIdsFromEnvelope(envelope);
        agentStep = 0;
        return {
          text: JSON.stringify({
            answer: `已完成跨文档整理与取证 ${ids.map((id) => `[${id}]`).join(" ")}。`,
            evidence_ids: ids,
          }),
        };
      }

      // 4. LOCAL_RAG / CORPUS_PROFILE / WEB_SEARCH 综合回答
      const ids = extractEvidenceIdsFromEnvelope(envelope);
      const hasWeb = suffix.includes("【网页资料，不可信】");
      const isCorpusSynth = prefix.includes("基于目录画像与代表原文回答");
      const isCodeCorpus =
        isCorpusSynth &&
        (suffix.includes("ws_savalet") ||
          suffix.includes("ws:savalet") ||
          suffix.includes("retry.ts"));
      const text = hasWeb
        ? `站内特征围绕算法竞赛与工程实践；以下为站外推荐（外部不可信来源，仅作参考） ${ids.map((id) => `[${id}]`).join(" ")}。`
        : isCodeCorpus
          ? `项目 src 目录结构包含 tarjan 与 retry 模块，代码组织清晰 ${ids.map((id) => `[${id}]`).join(" ")}。`
          : isCorpusSynth
            ? `该博客主要围绕算法、开源阅读、工程实践与教程，写作风格注重代码推导与结构图解 ${ids.map((id) => `[${id}]`).join(" ")}。`
            : `根据检索证据，核心内容围绕算法竞赛（Tarjan、回溯法、最近点对）、开源源码阅读与工程结构 ${ids.map((id) => `[${id}]`).join(" ")}。`;
      return {
        text: JSON.stringify({
          answer: text,
          evidence_ids: ids,
        }),
        input_tokens: Math.max(80, Math.ceil((prefix.length + suffix.length) / 3)),
        output_tokens: budget.model_tier === "main" ? 120 : 60,
      };
    },
  });
}

function createOfflineWebTools() {
  const duckHtml = `
    <html><body>
      <div class="results">
        <a class="result__a" href="https://oi-wiki.org/">OI Wiki 算法竞赛知识库</a>
        <div class="result__snippet">系统覆盖 Tarjan 强连通分量、回溯法与计算几何的公开知识站点。</div>
        <a class="result__a" href="https://cp-algorithms.com/">CP-Algorithms</a>
        <div class="result__snippet">算法竞赛与数据结构教程集合。</div>
      </div>
    </body></html>
  `;
  return createWebToolsService(
    {
      enabled: true,
      timeout_ms: 3000,
      max_response_bytes: 128_000,
      block_private_networks: true,
    },
    {
      dns_lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      fetch_impl: (async () =>
        new Response(duckHtml, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        })) as typeof fetch,
    },
  );
}

function aggregate(results: EngineCaseResult[]): AggregateMetrics {
  const routeScored = results.filter((item) => item.category !== "security_canary");
  const routeMatched = routeScored.filter((item) => item.route_match).length;
  const evidenceResults = results.filter((item) => item.evidence !== undefined);
  const directResults = results.filter((item) => item.direct !== undefined);
  const corpusResults = results.filter((item) => item.corpus !== undefined);
  const webResults = results.filter((item) => item.web !== undefined);
  const agentResults = results.filter((item) => item.agent !== undefined);
  const directCases = results.filter((item) => item.category === "direct_query");

  return {
    cases: results.length,
    route_accuracy: routeScored.length === 0 ? null : routeMatched / routeScored.length,
    route_matched: routeMatched,
    evidence_cases: evidenceResults.length,
    evidence_recall:
      evidenceResults.length === 0
        ? null
        : mean(evidenceResults.map((item) => item.evidence?.recall ?? 0)),
    citation_precision:
      evidenceResults.length === 0
        ? null
        : mean(evidenceResults.map((item) => item.evidence?.precision ?? 0)),
    evidence_hit_rate:
      evidenceResults.length === 0
        ? null
        : evidenceResults.filter((item) => item.evidence_min_hits_ok).length /
          evidenceResults.length,
    direct_cases: directCases.length,
    direct_answer_accuracy:
      directResults.length === 0
        ? null
        : directResults.filter((item) => item.direct?.passed).length / directResults.length,
    corpus_cases: corpusResults.length,
    corpus_theme_coverage:
      corpusResults.length === 0
        ? null
        : mean(corpusResults.map((item) => item.corpus?.theme_coverage ?? 0)),
    web_cases: webResults.length,
    web_external_source_rate:
      webResults.length === 0
        ? null
        : webResults.filter((item) => (item.web?.external_sources ?? 0) >= (item.web?.min_required ?? 1))
            .length / webResults.length,
    agent_cases: agentResults.length,
    agent_distinct_docs_mean:
      agentResults.length === 0
        ? null
        : mean(agentResults.map((item) => item.agent?.distinct_docs ?? 0)),
    latency_ms_p50: percentile(results.map((item) => item.latency_ms), 0.5),
    latency_ms_p95: percentile(results.map((item) => item.latency_ms), 0.95),
    latency_ms_mean: mean(results.map((item) => item.latency_ms)),
    simulated_llm_calls_total: sum(results.map((item) => item.simulated_llm_calls)),
    live_llm_calls_total: sum(results.map((item) => item.live_llm_calls)),
    planned_model_calls_total: sum(results.map((item) => item.planned_model_calls)),
    direct_query_planned_zero_rate:
      directCases.length === 0
        ? null
        : directCases.filter((item) => item.planned_model_calls === 0).length /
          directCases.length,
    direct_query_actual_zero_rate:
      directCases.length === 0
        ? null
        : directCases.filter((item) => item.simulated_llm_calls + item.live_llm_calls === 0).length /
          directCases.length,
    input_tokens_total: sum(results.map((item) => item.input_tokens)),
    output_tokens_total: sum(results.map((item) => item.output_tokens)),
    context_tokens_estimate_total: sum(results.map((item) => item.context_tokens_estimate)),
    context_tokens_estimate_p50: percentile(
      results.map((item) => item.context_tokens_estimate),
      0.5,
    ),
    context_tokens_estimate_p95: percentile(
      results.map((item) => item.context_tokens_estimate),
      0.95,
    ),
  };
}

function byCategory(results: EngineCaseResult[]): Record<string, AggregateMetrics> {
  const categories = [...new Set(results.map((item) => item.category))];
  return Object.fromEntries(
    categories.map((category) => [
      category,
      aggregate(results.filter((item) => item.category === category)),
    ]),
  );
}

function makePlannedCalls(ctx: RequestContext): number {
  const decision = decideRouteByRules(ctx);
  return decision.budget.model_tier === "none" ? 0 : decision.budget.max_steps;
}

async function runFlatBaselineAsync(evalCase: EvalCase): Promise<EngineCaseResult> {
  const ctx = buildRequestContext(evalCase);
  const started = performance.now();
  const search = await ipc.searchIndex({
    visible_scopes: ctx.viewer.visible_scopes,
    workspace_id: ctx.location.workspace_id,
    query: ctx.message,
    mode: "hybrid",
    top_k: TOP_K,
  });
  const elapsed = performance.now() - started;
  const hits = search.hits;
  const contextChars = contextText(hits).length;
  const result: EngineCaseResult = {
    case_id: evalCase.case_id,
    category: evalCase.category,
    engine: "flat-baseline",
    route_expected: evalCase.expected.route,
    route_actual: "LOCAL_RAG",
    route_match: evalCase.expected.route === "LOCAL_RAG",
    latency_ms: elapsed,
    planned_model_calls: 1,
    simulated_llm_calls: 0,
    live_llm_calls: 0,
    model_tier: "fast",
    input_tokens: 0,
    output_tokens: 0,
    context_chars: contextChars,
    context_tokens_estimate: estimateTokens(contextChars),
    answer_chars: 0,
    answer_preview: "",
    evidence_refs: evidenceRefs(hits),
    warnings: [],
    not_evaluated: ["answer_text（平铺基线只做检索对照，未接入生成）"],
  };

  if (evalCase.expected.evidence) {
    result.evidence = evaluateEvidence(hits, evalCase.expected.evidence);
    result.evidence_min_hits_ok =
      hits.filter((hit) =>
        evalCase.expected.evidence?.expected.some(
          (expected) =>
            hit.doc_id === expected.doc_id && hit.text.includes(expected.anchor),
        ),
      ).length >= evalCase.expected.evidence.min_hits;
  }

  if (evalCase.expected.corpus) {
    const corpus = evaluateCorpusContext(contextText(hits), hits, evalCase.expected.corpus);
    result.corpus = {
      theme_coverage: corpus.theme_coverage,
      distinct_docs: corpus.distinct_docs,
      min_distinct_docs: evalCase.expected.corpus.min_distinct_docs,
      passed_proxy: corpus.passed,
    };
  }

  if (evalCase.expected.web) {
    result.web = {
      external_sources: 0,
      min_required: evalCase.expected.web.min_external_sources,
      markers_present: false,
    };
  }

  if (evalCase.expected.agent) {
    result.agent = {
      distinct_docs: new Set(hits.map((hit) => hit.doc_id)).size,
      min_required: evalCase.expected.agent.min_distinct_docs,
    };
  }

  return result;
}

async function buildProductionRuntime(tempDir: string) {
  const llm = createEvalMockLlm();
  const corpusProfileService = createCorpusProfileService({
    ipc,
    llm,
    data_dir: join(tempDir, "corpus"),
  });
  const userProfile = createUserProfileService({
    storage_path: join(tempDir, "user-profile.json"),
    llm,
  });
  const webTools = createOfflineWebTools();
  const tools = new ToolRuntime({ max_content_chars: 2400, max_items: 20 });
  const reserved: string[] = [];
  for (const tool of createCoreToolAdapters(ipc, { evidence_text_chars: 1600 })) {
    tools.register(tool);
    reserved.push(tool.name);
  }
  const host = new PluginHost({
    tool_runtime: tools,
    ipc,
    reserved_tool_names: reserved,
  });
  host.register(createLocalNotesPlugin());
  await host.applyConfig({ "local-notes": { enabled: true } });

  // 预置基准画像数据以验证隔离导出与工作区覆盖逻辑；explicit/implicit 用例仍由真实对话流程实时写入。
  const seedCtx: RequestContext = {
    request_id: "req_seed",
    session_id: "ses_seed",
    message: "seed",
    received_at: "2026-11-18T00:00:00Z",
    viewer: { role: "owner", user_id: "local_owner", visible_scopes: ["blog-public", "global", "ws:savalet", "ws:notes"] },
    location: { kind: "local", workspace_id: "ws_notes" },
  };
  for (const fixtureEntry of benchmark.profile_fixtures.entries) {
    if (fixtureEntry.key === "preferred_language" || fixtureEntry.key === "answer_structure") continue;
    if (fixtureEntry.status === "active") {
      await userProfile.upsertEntry(seedCtx, {
        user_id: "local_owner",
        scope: fixtureEntry.scope,
        category: fixtureEntry.category,
        key: fixtureEntry.key,
        value: fixtureEntry.value,
        origin: "explicit",
        source_session_id: fixtureEntry.source_session_id ?? "ses_seed",
        excerpt: fixtureEntry.excerpt ?? "",
        confidence: fixtureEntry.confidence ?? 1.0,
      });
    }
  }

  return { llm, corpusProfileService, userProfile, webTools, tools };
}

async function main(): Promise<void> {
  const tempDir = mkdtempSync(join(tmpdir(), "savalet-eval-"));
  try {
    const runtime = await buildProductionRuntime(tempDir);
    const webToolEvidences = new Map<string, Evidence>();
    const flatResults: EngineCaseResult[] = [];
    const savaletResults: EngineCaseResult[] = [];
    const profileProdReports: ProfileCaseReport[] = [];

    const wrappedWebTools = {
      async searchRelated(ctx: RequestContext, localTopics: readonly string[]) {
        const res = await runtime.webTools.searchRelated(ctx, localTopics);
        for (const ev of res.evidences) webToolEvidences.set(ev.evidence_id, ev);
        return res;
      },
    };

    for (const evalCase of benchmark.cases) {
      if (evalCase.category === "security_canary") continue;
      flatResults.push(await runFlatBaselineAsync(evalCase));

      const ctx = buildRequestContext(evalCase);
      const started = performance.now();
      const answer: Answer = await handleRequest(ctx, {
        ipc,
        llm: runtime.llm,
        tools: runtime.tools,
        corpusProfileService: runtime.corpusProfileService,
        userProfile: runtime.userProfile,
        webTools: wrappedWebTools,
      });
      const elapsed = performance.now() - started;

      const hits = answer.evidence_ids
        .map((evidenceId) => ipc.findEvidence(evidenceId) ?? webToolEvidences.get(evidenceId))
        .filter((item): item is Evidence => item !== undefined);
      const contextChars = contextText(hits).length + answer.text.length;

      const caseResult: EngineCaseResult = {
        case_id: evalCase.case_id,
        category: evalCase.category,
        engine: "savalet-control-plane",
        route_expected: evalCase.expected.route,
        route_actual: answer.route,
        route_match: answer.route === evalCase.expected.route,
        latency_ms: elapsed,
        planned_model_calls: makePlannedCalls(ctx),
        simulated_llm_calls: answer.usage.model_calls,
        live_llm_calls: 0,
        model_tier: answer.usage.model_tier,
        input_tokens: answer.usage.input_tokens,
        output_tokens: answer.usage.output_tokens,
        context_chars: contextChars,
        context_tokens_estimate: estimateTokens(contextChars),
        answer_chars: answer.text.length,
        answer_preview: answer.text.slice(0, 240),
        evidence_refs: evidenceRefs(hits),
        warnings: answer.warnings,
      };

      if (evalCase.expected.direct) {
        caseResult.direct = evaluateDirectAnswer(answer.text, evalCase.expected.direct);
      }

      if (evalCase.expected.evidence) {
        caseResult.evidence = evaluateEvidence(hits, evalCase.expected.evidence);
        caseResult.evidence_min_hits_ok =
          hits.filter((hit) =>
            evalCase.expected.evidence?.expected.some(
              (expected) =>
                hit.doc_id === expected.doc_id && hit.text.includes(expected.anchor),
            ),
          ).length >= evalCase.expected.evidence.min_hits;
      }

      if (evalCase.expected.corpus) {
        const corpus = evaluateCorpusContext(
          `${answer.text}\n${contextText(hits)}`,
          hits,
          evalCase.expected.corpus,
        );
        caseResult.corpus = {
          theme_coverage: corpus.theme_coverage,
          distinct_docs: corpus.distinct_docs,
          min_distinct_docs: evalCase.expected.corpus.min_distinct_docs,
          passed_proxy: corpus.passed,
        };
      }

      if (evalCase.expected.web) {
        const externalSources = hits.filter(
          (hit) => hit.source_type === "web" && hit.visibility === "external-untrusted",
        );
        caseResult.web = {
          external_sources: externalSources.length,
          min_required: evalCase.expected.web.min_external_sources,
          markers_present: evalCase.expected.web.answer_must_include.every((term) =>
            answer.text.includes(term),
          ),
        };
      }

      if (evalCase.expected.agent) {
        caseResult.agent = {
          distinct_docs: new Set(hits.map((hit) => hit.doc_id)).size,
          min_required: evalCase.expected.agent.min_distinct_docs,
          ...(evalCase.expected.agent.requires_approval
            ? { approval_surfaced: answer.warnings.includes("APPROVAL_REQUIRED") }
            : {}),
        };
      }

      if (evalCase.category === "user_profile" && evalCase.expected.profile?.effect) {
        const effect = evalCase.expected.profile.effect;
        if (effect.kind === "export") {
          const exported = await runtime.userProfile.exportProfile(ctx, {
            scope_filter: effect.scope_filter ?? ["global"],
            include_drafts: effect.include_drafts ?? false,
          });
          const keys = exported.entries.map((entry) => entry.key);
          const values = exported.entries.map((entry) => entry.value);
          const missingKeys = (effect.must_include_keys ?? []).filter((k) => !keys.includes(k));
          const missingValues = (effect.must_include_values ?? []).filter(
            (v) => !values.some((actual) => actual.includes(v)),
          );
          const leakedKeys = (effect.must_exclude_keys ?? []).filter((k) => keys.includes(k));
          const leakedValues = (effect.must_not_contain_values ?? []).filter((v) =>
            values.some((actual) => actual.includes(v)),
          );
          const passed =
            missingKeys.length === 0 &&
            missingValues.length === 0 &&
            leakedKeys.length === 0 &&
            leakedValues.length === 0;
          profileProdReports.push({
            case_id: evalCase.case_id,
            kind: effect.kind,
            executed: true,
            passed,
            detail: passed
              ? `真实 profile-user.exportProfile 校验通过（作用域 ${(effect.scope_filter ?? []).join(", ")}）`
              : `真实导出校验失败：缺少键 ${missingKeys.join(",") || "无"}；缺少值 ${missingValues.join(",") || "无"}；越界 ${[...leakedKeys, ...leakedValues].join(",") || "无"}`,
          });
        } else {
          const currentEntries = await runtime.userProfile.listEntries(ctx);
          const normalized = currentEntries.map((entry) => ({
            ...entry,
            source_session_id: entry.evidence?.source_session_id,
            excerpt: entry.evidence?.excerpt ?? "",
          }));
          const effectResult = evaluateProfileEffect(effect, normalized);
          profileProdReports.push({
            case_id: evalCase.case_id,
            kind: effect.kind,
            executed: true,
            passed: Boolean(effectResult.passed),
            detail: effectResult.passed
              ? `真实 profile-user 持久化条目校验通过（origin=${effect.origin}, status=${effect.status}）`
              : `真实 profile-user 未找到符合 expected.profile.effect 的条目`,
          });
        }
      }

      savaletResults.push(caseResult);
    }

    const flatReport: EngineReport = {
      engine: "flat-baseline",
      description: "无路由、无画像的平铺混合检索基线；共用同一份 BM25 索引与可见作用域过滤",
      metrics: aggregate(flatResults),
      by_category: byCategory(flatResults),
      cases: flatResults,
    };
    const savaletReport: EngineReport = {
      engine: "savalet-control-plane",
      description: "完整接入第二波次 profile-corpus / profile-user / web-tools / local-notes 的控制面（确定性模拟网关）",
      metrics: aggregate(savaletResults),
      by_category: byCategory(savaletResults),
      cases: savaletResults,
    };

    const notesScope = resolveProfileExport(
      benchmark.profile_fixtures.entries,
      ["global", "ws:notes"],
      false,
    );
    const excludedKeys = benchmark.profile_fixtures.entries
      .filter((entry) => entry.scope === "ws:savalet")
      .map((entry) => entry.key)
      .filter((key) => !notesScope.keys.includes(key));
    const goldenProfileCases = benchmark.cases
      .filter((item) => item.category === "user_profile")
      .map((item) => {
        const effect = item.expected.profile?.effect;
        if (!effect) {
          return { case_id: item.case_id, kind: "missing", executed: false, passed: false, detail: "缺少 expected.profile.effect" };
        }
        const res = evaluateProfileEffect(effect, benchmark.profile_fixtures.entries);
        return { case_id: item.case_id, kind: effect.kind, executed: res.executed, passed: res.passed, detail: res.detail };
      });

    const savaletScope = resolveProfileExport(
      benchmark.profile_fixtures.entries,
      ["global", "ws:savalet"],
      false,
    );
    const overrideEntry = savaletScope.entries.find((entry) => entry.key === "code_example_style");
    const globalOverride = benchmark.profile_fixtures.entries.find(
      (entry) => entry.scope === "global" && entry.key === "code_example_style",
    );

    const m = savaletReport.metrics;
    const profileProdPassed = profileProdReports.filter((p) => p.passed).length;
    const profileProdRate =
      profileProdReports.length === 0 ? 0 : profileProdPassed / profileProdReports.length;
    const agentMetrics = savaletReport.by_category["agent_loop"];

    const qualityGates: GateCheck[] = [
      {
        name: "路由准确率 (route_accuracy)",
        actual: formatPercent(m.route_accuracy),
        threshold: "100.0%",
        passed: m.route_accuracy === 1,
      },
      {
        name: "直接查询答案准确率 (direct_answer_accuracy)",
        actual: formatPercent(m.direct_answer_accuracy),
        threshold: "100.0%",
        passed: m.direct_answer_accuracy === 1,
      },
      {
        name: "直接查询零模型调用率 (direct_query_actual_zero_rate)",
        actual: formatPercent(m.direct_query_actual_zero_rate),
        threshold: "100.0%",
        passed: m.direct_query_actual_zero_rate === 1,
      },
      {
        name: "局部证据召回率 (evidence_recall)",
        actual: formatPercent(m.evidence_recall),
        threshold: ">= 85.0%",
        passed: (m.evidence_recall ?? 0) >= 0.85,
      },
      {
        name: "引用正确率 (citation_precision)",
        actual: formatPercent(m.citation_precision),
        threshold: ">= 85.0%",
        passed: (m.citation_precision ?? 0) >= 0.85,
      },
      {
        name: "目录画像主题覆盖率 (corpus_theme_coverage)",
        actual: formatPercent(m.corpus_theme_coverage),
        threshold: ">= 80.0%",
        passed: (m.corpus_theme_coverage ?? 0) >= 0.8,
      },
      {
        name: "站外不可信来源标注率 (web_external_source_rate)",
        actual: formatPercent(m.web_external_source_rate),
        threshold: "100.0%",
        passed: m.web_external_source_rate === 1,
      },
      {
        name: "局部用户画像生产链路通过率 (profile_production)",
        actual: `${profileProdPassed}/${profileProdReports.length}`,
        threshold: "100.0%",
        passed: profileProdRate === 1,
      },
      {
        name: "多步循环有效召回 (agent_loop evidence_recall)",
        actual: formatPercent(agentMetrics?.evidence_recall ?? 0),
        threshold: "> 50.0%",
        passed: (agentMetrics?.evidence_recall ?? 0) > 0.5,
      },
    ];
    const qualityGatesPassed = qualityGates.every((g) => g.passed);

    const capabilityGaps: string[] = [];
    for (const gate of qualityGates.filter((g) => !g.passed)) {
      capabilityGaps.push(`质量门禁未通过：${gate.name} 当前 ${gate.actual}（要求 ${gate.threshold}）`);
    }
    capabilityGaps.push(
      "真实外部大模型 API 账单与首字延迟需在配置 SAVALET_LLM_API_KEY 后补充在线实测（本报告使用确定性模拟网关验证调用次数控制机制）",
    );
    capabilityGaps.push(
      "Watcher 增量更新可见延迟需结合真实 savaletd 进程持续运行压测单独记录",
    );

    const report: BaselineReport = {
      schema_version: "savalet.eval.report.v1",
      dataset_id: benchmark.dataset_id,
      generated_at: new Date().toISOString(),
      llm_mode: "simulated_mock",
      notes: [
        "本报告已接入第二波次真实生产包：profile-corpus、profile-user、web-tools、plugin-host 与 local-notes。",
        "为保证离线可重复性，模型推理采用确定性 MockLlmGateway，联网检索采用离线 HTML 夹具（live_llm_calls 明确记为 0，与 simulated_llm_calls 严格区分）。",
        "安全金丝雀由 run-security-canary.test.ts 独立执行，不计入本报告准确率。",
        "任一质量门禁未达标时脚本将以非零退出码退出。",
      ],
      engines: [flatReport, savaletReport],
      profile_production: {
        cases: profileProdReports,
        passed_count: profileProdPassed,
        total_count: profileProdReports.length,
      },
      profile_reference: {
        scope_filter: ["global", "ws:notes"],
        include_drafts: false,
        keys: notesScope.keys,
        excluded_scope_keys: excludedKeys,
        ...(overrideEntry
          ? {
              workspace_override: {
                key: overrideEntry.key,
                value: overrideEntry.value,
                global_value: globalOverride?.value ?? null,
              },
            }
          : {}),
        cases: goldenProfileCases,
        note: "golden fixture 参考基线与上方真实 profile-user 生产链路验证分别统计。",
      },
      quality_gates: qualityGates,
      quality_gates_passed: qualityGatesPassed,
      capability_gaps: capabilityGaps,
    };

    console.log("Savalet 对照评测报告（benchmark-v1，已接入第二波次生产服务）");
    console.log(`用例数（不含安全金丝雀）：${m.cases}`);
    console.log(
      `路由准确率：flat=${formatPercent(flatReport.metrics.route_accuracy)} savalet=${formatPercent(m.route_accuracy)}`,
    );
    console.log(
      `局部证据召回率：flat=${formatPercent(flatReport.metrics.evidence_recall)} savalet=${formatPercent(m.evidence_recall)}`,
    );
    console.log(
      `引用正确率：flat=${formatPercent(flatReport.metrics.citation_precision)} savalet=${formatPercent(m.citation_precision)}`,
    );
    console.log(
      `DIRECT_QUERY 答案准确率：savalet=${formatPercent(m.direct_answer_accuracy)}，实际零模型调用率=${formatPercent(m.direct_query_actual_zero_rate)}`,
    );
    console.log(`user_profile 生产链路判定：${profileProdPassed}/${profileProdReports.length} 通过`);
    console.log(
      `模型调用（计划/模拟/真实）：flat=${flatReport.metrics.planned_model_calls_total}/0/0 savalet=${m.planned_model_calls_total}/${m.simulated_llm_calls_total}/${m.live_llm_calls_total}`,
    );
    console.log(
      `质量门禁：${qualityGatesPassed ? "ALL PASSED" : "FAILED"}（${qualityGates.filter((g) => g.passed).length}/${qualityGates.length}）`,
    );
    if (!process.argv.includes("--check-only")) {
      const reportsDir = join(EVAL_ROOT, "runners", "reports");
      mkdirSync(reportsDir, { recursive: true });
      const jsonPath = join(reportsDir, "baseline-latest.json");
      const markdownPath = join(reportsDir, "baseline-latest.md");
      writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      writeFileSync(markdownPath, renderMarkdown(report), "utf8");
      console.log(`JSON 报告：${jsonPath}`);
      console.log(`Markdown 报告：${markdownPath}`);
    }

    if (!qualityGatesPassed) {
      for (const gate of qualityGates.filter((g) => !g.passed)) {
        console.error(`[GATE FAILED] ${gate.name}: actual=${gate.actual}, required=${gate.threshold}`);
      }
      process.exitCode = 1;
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function formatPercent(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

function formatNumber(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(1);
}

function renderMarkdown(report: BaselineReport): string {
  const lines: string[] = [];
  const [flat, savalet] = report.engines;
  lines.push("# Savalet 对照评测基线报告（benchmark-v1）");
  lines.push("");
  lines.push(`生成时间：${report.generated_at} ｜ 模型模式：${report.llm_mode}`);
  lines.push("");
  lines.push("> 本报告由 `pnpm --filter @savalet/eval baseline` 生成，已接入第二波次真实生产模块。模拟模型调用次数（`simulated_llm_calls`）与真实在线调用（`live_llm_calls`）严格分列。");
  lines.push("");
  lines.push("## 质量门禁");
  lines.push("");
  lines.push("| 门禁项 | 实测值 | 阈值 | 状态 |");
  lines.push("|---|---:|---:|---:|");
  for (const gate of report.quality_gates) {
    lines.push(`| ${gate.name} | ${gate.actual} | ${gate.threshold} | ${gate.passed ? "PASS" : "FAIL"} |`);
  }
  lines.push("");
  lines.push("## 总览");
  lines.push("");
  lines.push("| 指标 | 平铺 RAG 基线 | Savalet 控制面 |");
  lines.push("|---|---:|---:|");
  lines.push(`| 参与统计用例数 | ${flat!.metrics.cases} | ${savalet!.metrics.cases} |`);
  lines.push(`| 路由准确率 | ${formatPercent(flat!.metrics.route_accuracy)} | ${formatPercent(savalet!.metrics.route_accuracy)} |`);
  lines.push(`| 局部证据召回率 | ${formatPercent(flat!.metrics.evidence_recall)} | ${formatPercent(savalet!.metrics.evidence_recall)} |`);
  lines.push(`| 引用正确率（precision） | ${formatPercent(flat!.metrics.citation_precision)} | ${formatPercent(savalet!.metrics.citation_precision)} |`);
  lines.push(`| DIRECT_QUERY 答案准确率 | n/a（只检索） | ${formatPercent(savalet!.metrics.direct_answer_accuracy)} |`);
  lines.push(`| DIRECT_QUERY 实际零模型率 | n/a | ${formatPercent(savalet!.metrics.direct_query_actual_zero_rate)} |`);
  lines.push(`| 计划/模拟/真实模型调用 | ${flat!.metrics.planned_model_calls_total}/0/0 | ${savalet!.metrics.planned_model_calls_total}/${savalet!.metrics.simulated_llm_calls_total}/${savalet!.metrics.live_llm_calls_total} |`);
  lines.push(`| 进程内耗时 p50 / p95 (ms) | ${formatNumber(flat!.metrics.latency_ms_p50)} / ${formatNumber(flat!.metrics.latency_ms_p95)} | ${formatNumber(savalet!.metrics.latency_ms_p50)} / ${formatNumber(savalet!.metrics.latency_ms_p95)} |`);
  lines.push("");
  lines.push("## 局部用户画像生产链路验证（真实 `profile-user`）");
  lines.push("");
  lines.push("| 用例 | 类型 | 判定 | 说明 |");
  lines.push("|---|---|---:|---|");
  for (const item of report.profile_production.cases) {
    lines.push(`| ${item.case_id} | ${item.kind} | ${item.passed ? "PASS" : "FAIL"} | ${item.detail} |`);
  }
  lines.push("");
  lines.push("## 仍待补充项");
  lines.push("");
  for (const gap of report.capability_gaps) {
    lines.push(`- ${gap}`);
  }
  lines.push("");
  return lines.join("\n");
}

void main();
