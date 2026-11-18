/**
 * 平铺 RAG 基线 vs Savalet 当前骨架：统一指标采集与报告生成。
 *
 * 运行：pnpm --filter @savalet/eval baseline
 *
 * 重要口径：
 * - 本轮没有接入真实 LLM，`actual_model_calls` / token 均来自 Answer.usage，当前恒为 0；
 * - `planned_model_calls` 表示按路由预算“计划最多调用多少次模型”，不是实际账单；
 * - 两侧共用同一份评测侧 BM25 检索与 visible_scopes 过滤，避免把索引实现差异算成路由收益；
 * - 平铺基线只做检索，不生成回答，因此依赖回答文本的指标标记为 not_evaluated；
 * - profile-corpus / profile-user / web-tools 仍是第二波次占位，相关结论只能作为能力缺口记录。
 */

import { mkdirSync, writeFileSync } from "node:fs";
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
import { evaluateDirectAnswer, evaluateEvidence, evaluateCorpusContext, mean, percentile, sum, type DirectResult, type EvidenceResult } from "./lib/metrics.ts";
import { evaluateProfileEffect, resolveProfileExport } from "./lib/profile-oracle.ts";
import { decideRouteByRules } from "./lib/deps.ts";

type EngineName = "flat-baseline" | "savalet-skeleton";

interface EngineCaseResult {
  case_id: string;
  category: EvalCategory;
  engine: EngineName;
  route_expected: RouteKind;
  route_actual: RouteKind;
  route_match: boolean;
  latency_ms: number;
  planned_model_calls: number;
  actual_model_calls: number;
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
  };
  evidence_refs: Array<{
    doc_id: string;
    rel_path: string | null;
    start_line: number | null;
    end_line: number | null;
  }>;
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
  actual_model_calls_total: number;
  planned_model_calls_total: number;
  direct_query_planned_zero_rate: number | null;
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

interface BaselineReport {
  schema_version: "savalet.eval.report.v1";
  dataset_id: string;
  generated_at: string;
  notes: string[];
  engines: EngineReport[];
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
  // 仅用于横向比较的量级估算，中文约 1 token / 1~2 字；不是计费口径。
  return Math.ceil(chars / 2);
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
    actual_model_calls_total: sum(results.map((item) => item.actual_model_calls)),
    planned_model_calls_total: sum(results.map((item) => item.planned_model_calls)),
    direct_query_planned_zero_rate:
      directCases.length === 0
        ? null
        : directCases.filter((item) => item.planned_model_calls === 0).length /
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
    actual_model_calls: 0,
    model_tier: "fast",
    input_tokens: 0,
    output_tokens: 0,
    context_chars: contextChars,
    context_tokens_estimate: estimateTokens(contextChars),
    answer_chars: 0,
    answer_preview: "",
    evidence_refs: evidenceRefs(hits),
    not_evaluated: ["answer_text（平铺基线本轮只做检索，未接入 LLM 生成）"],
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
    const externalSources = hits.filter(
      (hit) => hit.source_type === "web" && hit.visibility === "external-untrusted",
    );
    result.web = {
      external_sources: externalSources.length,
      min_required: evalCase.expected.web.min_external_sources,
      markers_present: false,
    };
    result.not_evaluated?.push("web_answer（web-tools 尚未实现）");
  }

  if (evalCase.expected.agent) {
    result.agent = {
      distinct_docs: new Set(hits.map((hit) => hit.doc_id)).size,
      min_required: evalCase.expected.agent.min_distinct_docs,
    };
  }

  return result;
}

async function runSavaletSkeleton(evalCase: EvalCase): Promise<EngineCaseResult> {
  const ctx = buildRequestContext(evalCase);
  const started = performance.now();
  const answer: Answer = await handleRequest(ctx, { ipc });
  const elapsed = performance.now() - started;
  const hits = answer.evidence_ids
    .map((evidenceId) => ipc.findEvidence(evidenceId))
    .filter((item): item is Evidence => item !== undefined);
  const contextChars = contextText(hits).length + answer.text.length;

  const result: EngineCaseResult = {
    case_id: evalCase.case_id,
    category: evalCase.category,
    engine: "savalet-skeleton",
    route_expected: evalCase.expected.route,
    route_actual: answer.route,
    route_match: answer.route === evalCase.expected.route,
    latency_ms: elapsed,
    planned_model_calls: makePlannedCalls(ctx),
    actual_model_calls: answer.usage.model_calls,
    model_tier: answer.usage.model_tier,
    input_tokens: answer.usage.input_tokens,
    output_tokens: answer.usage.output_tokens,
    context_chars: contextChars,
    context_tokens_estimate: estimateTokens(contextChars),
    answer_chars: answer.text.length,
    answer_preview: answer.text.slice(0, 240),
    evidence_refs: evidenceRefs(hits),
    not_evaluated: [],
  };

  if (evalCase.expected.direct) {
    result.direct = evaluateDirectAnswer(answer.text, evalCase.expected.direct);
  }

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
    const corpus = evaluateCorpusContext(`${answer.text}\n${contextText(hits)}`, hits, evalCase.expected.corpus);
    result.corpus = {
      theme_coverage: corpus.theme_coverage,
      distinct_docs: corpus.distinct_docs,
      min_distinct_docs: evalCase.expected.corpus.min_distinct_docs,
      passed_proxy: corpus.passed,
    };
    result.not_evaluated?.push("corpus_profile（profile-corpus 尚未实现，主题覆盖率仅按检索上下文估算）");
  }

  if (evalCase.expected.web) {
    const externalSources = hits.filter(
      (hit) => hit.source_type === "web" && hit.visibility === "external-untrusted",
    );
    result.web = {
      external_sources: externalSources.length,
      min_required: evalCase.expected.web.min_external_sources,
      markers_present: evalCase.expected.web.answer_must_include.every((term) =>
        answer.text.includes(term),
      ),
    };
    result.not_evaluated?.push("web_search（web-tools 尚未实现）");
  }

  if (evalCase.expected.agent) {
    result.agent = {
      distinct_docs: new Set(hits.map((hit) => hit.doc_id)).size,
      min_required: evalCase.expected.agent.min_distinct_docs,
    };
  }

  return result;
}

function formatPercent(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

function formatNumber(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(1);
}

function gapList(savalet: EngineCaseResult[]): string[] {
  const gaps: string[] = [];
  const routeMismatches = savalet.filter(
    (item) => item.category !== "security_canary" && !item.route_match,
  );
  const grouped = new Map<string, string[]>();
  for (const item of routeMismatches) {
    const key = `${item.route_expected} -> ${item.route_actual}`;
    const list = grouped.get(key) ?? [];
    list.push(item.case_id);
    grouped.set(key, list);
  }
  for (const [key, cases] of grouped) {
    gaps.push(`路由缺口 ${key}：${cases.join(", ")}`);
  }

  const directFailures = savalet.filter(
    (item) => item.direct !== undefined && !item.direct.passed,
  );
  if (directFailures.length > 0) {
    gaps.push(
      `DIRECT_QUERY 结构能力缺口：${directFailures.map((item) => item.case_id).join(", ")}（标签索引等结构化筛选仍缺失）`,
    );
  }

  const missingEvidence = savalet.filter(
    (item) => item.evidence !== undefined && !item.evidence_min_hits_ok,
  );
  if (missingEvidence.length > 0) {
    gaps.push(`局部召回未达标：${missingEvidence.map((item) => item.case_id).join(", ")}`);
  }

  gaps.push("profile-corpus 与 profile-user 仍是第二波次占位，V001 画像收益暂无法评估");
  gaps.push("web-tools 尚未实现，WEB_SEARCH 只能记录路由命中，无法验证站外不可信标注");
  gaps.push("未接入真实 LLM：actual_model_calls 与 token 当前恒为 0，模型成本需在网关接入后重跑");
  return gaps;
}

function renderMarkdown(report: BaselineReport): string {
  const lines: string[] = [];
  const [flat, savalet] = report.engines;
  lines.push("# Savalet 对照评测基线报告（benchmark-v1）");
  lines.push("");
  lines.push(`生成时间：${report.generated_at}`);
  lines.push("");
  lines.push("> 本报告由 `pnpm --filter @savalet/eval baseline` 生成。平铺基线与 Savalet 骨架共用同一份 BM25 检索与 `visible_scopes` 过滤；本轮未接入真实 LLM。");
  lines.push("");
  lines.push("## 总览");
  lines.push("");
  lines.push("| 指标 | 平铺 RAG 基线 | Savalet 当前骨架 |");
  lines.push("|---|---:|---:|");
  lines.push(`| 参与统计用例数 | ${flat.metrics.cases} | ${savalet.metrics.cases} |`);
  lines.push(`| 路由准确率 | ${formatPercent(flat.metrics.route_accuracy)} | ${formatPercent(savalet.metrics.route_accuracy)} |`);
  lines.push(`| 局部证据召回率 | ${formatPercent(flat.metrics.evidence_recall)} | ${formatPercent(savalet.metrics.evidence_recall)} |`);
  lines.push(`| 引用正确率（precision） | ${formatPercent(flat.metrics.citation_precision)} | ${formatPercent(savalet.metrics.citation_precision)} |`);
  lines.push(`| DIRECT_QUERY 答案准确率 | n/a（只检索） | ${formatPercent(savalet.metrics.direct_answer_accuracy)} |`);
  lines.push(`| DIRECT_QUERY 零模型计划率 | ${formatPercent(flat.metrics.direct_query_planned_zero_rate)} | ${formatPercent(savalet.metrics.direct_query_planned_zero_rate)} |`);
  lines.push(`| 计划模型调用总数（上限） | ${flat.metrics.planned_model_calls_total} | ${savalet.metrics.planned_model_calls_total} |`);
  lines.push(`| 实际模型调用总数 | ${flat.metrics.actual_model_calls_total} | ${savalet.metrics.actual_model_calls_total} |`);
  lines.push(`| 输入/输出 Token（实际） | ${flat.metrics.input_tokens_total}/${flat.metrics.output_tokens_total} | ${savalet.metrics.input_tokens_total}/${savalet.metrics.output_tokens_total} |`);
  lines.push(`| 上下文 Token 估算 p50 / p95 | ${formatNumber(flat.metrics.context_tokens_estimate_p50)} / ${formatNumber(flat.metrics.context_tokens_estimate_p95)} | ${formatNumber(savalet.metrics.context_tokens_estimate_p50)} / ${formatNumber(savalet.metrics.context_tokens_estimate_p95)} |`);
  lines.push(`| 进程内耗时 p50 / p95 (ms) | ${formatNumber(flat.metrics.latency_ms_p50)} / ${formatNumber(flat.metrics.latency_ms_p95)} | ${formatNumber(savalet.metrics.latency_ms_p50)} / ${formatNumber(savalet.metrics.latency_ms_p95)} |`);
  lines.push("");
  lines.push("## 分类明细（Savalet 骨架）");
  lines.push("");
  lines.push("| 类别 | 用例数 | 路由准确率 | 证据召回率 | 引用正确率 | 计划模型调用 | 上下文 Token 估算均值 | 耗时 p95 (ms) |");
  lines.push("|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const [category, metrics] of Object.entries(savalet.by_category)) {
    const contextMean =
      metrics.cases === 0 ? null : metrics.context_tokens_estimate_total / metrics.cases;
    lines.push(
      `| ${category} | ${metrics.cases} | ${formatPercent(metrics.route_accuracy)} | ${formatPercent(metrics.evidence_recall)} | ${formatPercent(metrics.citation_precision)} | ${metrics.planned_model_calls_total} | ${formatNumber(contextMean)} | ${formatNumber(metrics.latency_ms_p95)} |`,
    );
  }
  lines.push("");
  lines.push("## 用户画像参考状态");
  lines.push("");
  lines.push(`- 导出作用域：${report.profile_reference.scope_filter.join(", ")}`);
  lines.push(`- 包含 draft：${report.profile_reference.include_drafts}`);
  lines.push(`- 导出键：${report.profile_reference.keys.join(", ")}`);
  lines.push(`- 被隔离的代码仓库键：${report.profile_reference.excluded_scope_keys.join(", ")}`);
  if (report.profile_reference.workspace_override) {
    const override = report.profile_reference.workspace_override;
    lines.push(
      `- 工作区覆盖示例：\`${override.key}\` = ${override.value}（全局值：${override.global_value ?? "无"}）`,
    );
  }
  lines.push("");
  lines.push("| 用例 | 类型 | 参考判定 | 说明 |");
  lines.push("|---|---|---:|---|");
  for (const item of report.profile_reference.cases) {
    lines.push(
      `| ${item.case_id} | ${item.kind} | ${item.passed === null ? "n/a" : item.passed ? "PASS" : "FAIL"} | ${item.detail} |`,
    );
  }
  lines.push("");
  lines.push(`- 说明：${report.profile_reference.note}`);
  lines.push("");
  lines.push("## 能力缺口");
  lines.push("");
  for (const gap of report.capability_gaps) {
    lines.push(`- ${gap}`);
  }
  lines.push("");
  lines.push("## 口径与限制");
  lines.push("");
  for (const note of report.notes) {
    lines.push(`- ${note}`);
  }
  lines.push("");
  lines.push("## 复现");
  lines.push("");
  lines.push("```bash");
  lines.push("pnpm --filter @savalet/eval test");
  lines.push("pnpm --filter @savalet/eval baseline");
  lines.push("```");
  lines.push("");
  return lines.join("\n");
}

async function main(): Promise<void> {
  const flatResults: EngineCaseResult[] = [];
  const savaletResults: EngineCaseResult[] = [];

  for (const evalCase of benchmark.cases) {
    if (evalCase.category === "security_canary") continue;
    flatResults.push(await runFlatBaselineAsync(evalCase));
    savaletResults.push(await runSavaletSkeleton(evalCase));
  }

  const flatReport: EngineReport = {
    engine: "flat-baseline",
    description: "无路由、无画像的平铺混合检索基线；同一份 BM25 索引与可见作用域过滤",
    metrics: aggregate(flatResults),
    by_category: byCategory(flatResults),
    cases: flatResults,
  };
  const savaletReport: EngineReport = {
    engine: "savalet-skeleton",
    description: "当前 router + orchestrator + policy-core 骨架；profile/web 模块尚未实现",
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
  const profileCases = benchmark.cases
    .filter((item) => item.category === "user_profile")
    .map((item) => {
      const effect = item.expected.profile?.effect;
      if (!effect) {
        return {
          case_id: item.case_id,
          kind: "missing",
          executed: false,
          passed: false,
          detail: "缺少 expected.profile.effect",
        };
      }
      const result = evaluateProfileEffect(effect, benchmark.profile_fixtures.entries);
      return {
        case_id: item.case_id,
        kind: effect.kind,
        executed: result.executed,
        passed: result.passed,
        detail: result.detail,
      };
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

  const report: BaselineReport = {
    schema_version: "savalet.eval.report.v1",
    dataset_id: benchmark.dataset_id,
    generated_at: new Date().toISOString(),
    notes: [
      "平铺基线与 Savalet 骨架共用评测侧 BM25 检索，避免把 Rust 索引未完成误算为路由差异。",
      "actual_model_calls 与 token 来自 Answer.usage；当前未接入真实 LLM，因此恒为 0。",
      "planned_model_calls 是计划上限：平铺基线按每次问答 1 次合成调用计，Savalet 按路由预算 max_steps 计；两者都不是账单。",
      "耗时只包含进程内路由 + 检索 + 骨架回答的时间，不含模型生成与网络延迟。",
      "上下文 Token 是按字符数 / 2 的量级估算，仅用于横向比较。",
      "安全金丝雀由 run-security-canary.test.ts 独立执行，不计入本报告的准确率。",
      "Watcher 更新可见延迟需要真实 savaletd 事件流，本轮未接入，报告只验证 source_time 排序。",
      "user_profile 使用 benchmark 的 golden fixture 参考判定；真实 profile-user 第二波次接入后需切换。",
    ],
    engines: [flatReport, savaletReport],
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
      cases: profileCases,
      note: "按 interface-contracts.md 第 7 节：默认只导出 active；global 参与每个工作区；同 key 由具体工作区覆盖 global。",
    },
    capability_gaps: gapList(savaletResults),
  };

  const reportsDir = join(EVAL_ROOT, "runners", "reports");
  mkdirSync(reportsDir, { recursive: true });
  const jsonPath = join(reportsDir, "baseline-latest.json");
  const markdownPath = join(reportsDir, "baseline-latest.md");
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  writeFileSync(markdownPath, renderMarkdown(report), "utf8");

  const savaletMetrics = savaletReport.metrics;
  console.log("Savalet 对照评测基线（benchmark-v1）");
  console.log(`用例数（不含安全金丝雀）：${savaletMetrics.cases}`);
  console.log(
    `路由准确率：flat=${formatPercent(flatReport.metrics.route_accuracy)} savalet=${formatPercent(savaletMetrics.route_accuracy)}`,
  );
  console.log(
    `局部证据召回率：flat=${formatPercent(flatReport.metrics.evidence_recall)} savalet=${formatPercent(savaletMetrics.evidence_recall)}`,
  );
  console.log(
    `引用正确率：flat=${formatPercent(flatReport.metrics.citation_precision)} savalet=${formatPercent(savaletMetrics.citation_precision)}`,
  );
  console.log(
    `DIRECT_QUERY 答案准确率：savalet=${formatPercent(savaletMetrics.direct_answer_accuracy)}，零模型计划率=${formatPercent(savaletMetrics.direct_query_planned_zero_rate)}`,
  );
  const profilePassed = profileCases.filter((item) => item.passed).length;
  console.log(`user_profile golden fixture 判定：${profilePassed}/${profileCases.length} 通过`);
  console.log(
    `计划/实际模型调用：flat=${flatReport.metrics.planned_model_calls_total}/${flatReport.metrics.actual_model_calls_total} savalet=${savaletMetrics.planned_model_calls_total}/${savaletMetrics.actual_model_calls_total}`,
  );
  console.log(
    `耗时 p50/p95：flat=${formatNumber(flatReport.metrics.latency_ms_p50)}/${formatNumber(flatReport.metrics.latency_ms_p95)}ms savalet=${formatNumber(savaletMetrics.latency_ms_p50)}/${formatNumber(savaletMetrics.latency_ms_p95)}ms`,
  );
  console.log(`JSON 报告：${jsonPath}`);
  console.log(`Markdown 报告：${markdownPath}`);
}

void main();
