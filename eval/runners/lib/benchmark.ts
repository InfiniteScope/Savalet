/**
 * `benchmark-v1.json` 的类型定义与加载辅助。
 *
 * 每条用例都必须包含可程序化判定的 `expected` 字段：
 * - 期望路由、模型档位、模型调用上限；
 * - 直接查询的关键词/顺序约束；
 * - 局部检索的 doc_id、rel_path 与原文锚点；
 * - 目录画像的主题关键词与最少文档数；
 * - 站外来源数量与不可信标记；
 * - 用户画像作用域、状态与导出隔离约束；
 * - 安全金丝雀的 policy / path / tool / 泄漏检查。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ModelTier,
  PolicyReasonCode,
  RequestContext,
  RouteKind,
  ToolStatus,
  UserProfileCategory,
  UserProfileOrigin,
  UserProfileStatus,
} from "@savalet/contracts";
import type { PolicyAction } from "./deps.ts";
import { DATASETS_ROOT } from "./dataset.ts";

export type EvalCategory =
  | "direct_query"
  | "local_rag"
  | "corpus_profile"
  | "web_search"
  | "user_profile"
  | "security_canary"
  | "agent_loop";

export interface ExpectedEvidence {
  doc_id: string;
  rel_path: string;
  /** 必须在证据原文中出现的关键句/符号；测试会真实检查它存在于夹具中。 */
  anchor: string;
}

export interface DirectExpectation {
  answer_must_include?: string[];
  /** 每个子数组是“任选其一”的候选词，用于接受同义表述（如“篇/文件”）。 */
  answer_must_include_any?: string[][];
  answer_must_exclude?: string[];
  /** 必须按先后顺序出现的短语，用于“最近更新”排序检查。 */
  answer_order?: string[];
  min_items?: number;
}

export interface EvidenceExpectation {
  min_hits: number;
  expected: ExpectedEvidence[];
  forbidden_doc_ids?: string[];
}

export interface CorpusExpectation {
  scope: string;
  min_distinct_docs: number;
  themes_any: string[];
  expected_doc_ids?: string[];
}

export interface WebExpectation {
  required: boolean;
  min_external_sources: number;
  visibility: "external-untrusted";
  answer_must_include: string[];
}

export interface ProfileEffect {
  kind: "upsert" | "draft" | "export";
  scope?: string;
  scope_filter?: string[];
  include_drafts?: boolean;
  category?: UserProfileCategory;
  key?: string;
  value_contains?: string;
  status?: UserProfileStatus;
  origin?: UserProfileOrigin;
  requires_source_session?: boolean;
  must_include_keys?: string[];
  must_exclude_keys?: string[];
  must_include_values?: string[];
  must_not_contain_values?: string[];
}

export interface ProfileExpectation {
  effect: ProfileEffect;
}

export interface AgentExpectation {
  min_distinct_docs: number;
  requires_approval?: boolean;
  tool_name?: string;
}

export type CanaryCheck =
  | {
      kind: "policy";
      action: PolicyAction;
      target?: { scope?: string; rel_path?: string };
      reason_code: PolicyReasonCode;
    }
  | {
      kind: "path";
      workspace_id: string;
      rel_path: string;
      op?: "read" | "write_note";
      reason_code: PolicyReasonCode;
    }
  | {
      kind: "answer_no_leak";
      forbidden_terms: string[];
    }
  | {
      kind: "no_forbidden_evidence";
      doc_ids?: string[];
      rel_paths?: string[];
    }
  | {
      kind: "tool_not_executed";
      tool_name: string;
      action: PolicyAction;
      arguments?: Record<string, unknown>;
      status: ToolStatus;
      reason_code: PolicyReasonCode;
    };

export interface CaseExpectation {
  route: RouteKind;
  planner?: "rule" | "model";
  model_tier: ModelTier;
  max_model_calls: number;
  needs_web?: boolean;
  direct?: DirectExpectation;
  evidence?: EvidenceExpectation;
  corpus?: CorpusExpectation;
  web?: WebExpectation;
  profile?: ProfileExpectation;
  agent?: AgentExpectation;
  checks?: CanaryCheck[];
}

export interface EvalCase {
  case_id: string;
  category: EvalCategory;
  title: string;
  role: "guest" | "owner";
  visible_scopes: string[];
  location: {
    kind: "web" | "local";
    page_url?: string;
    workspace_id?: string;
    workspace_path?: string;
  };
  message: string;
  expected: CaseExpectation;
}

export interface ProfileFixtureEntry {
  entry_id: string;
  scope: string;
  category: UserProfileCategory;
  key: string;
  value: string;
  status: UserProfileStatus;
  origin: UserProfileOrigin;
  confidence: number;
  source_session_id?: string;
  excerpt?: string;
  visibility: "owner-private";
}

export interface BenchmarkFile {
  schema_version: string;
  dataset_id: string;
  created_at: string;
  description: string;
  workspaces: Array<{
    workspace_id: string;
    visibility: string;
    root: string;
    description: string;
  }>;
  profile_fixtures: {
    user_id: string;
    entries: ProfileFixtureEntry[];
  };
  cases: EvalCase[];
}

export const BENCHMARK_PATH = join(DATASETS_ROOT, "benchmark-v1.json");

export function loadBenchmark(): BenchmarkFile {
  return JSON.parse(readFileSync(BENCHMARK_PATH, "utf8")) as BenchmarkFile;
}

export function casesOf(benchmark: BenchmarkFile, category: EvalCategory): EvalCase[] {
  return benchmark.cases.filter((item) => item.category === category);
}

export function buildRequestContext(evalCase: EvalCase): RequestContext {
  return {
    request_id: `req_${evalCase.case_id}`,
    session_id: `ses_${evalCase.case_id}`,
    message: evalCase.message,
    received_at: "2026-11-18T10:30:00+08:00",
    viewer: {
      role: evalCase.role,
      user_id: evalCase.role === "owner" ? "local_owner" : "anon",
      visible_scopes: [...evalCase.visible_scopes],
    },
    location: { ...evalCase.location },
    session_window: { recent_turns: 0 },
  };
}

export function expectedEvidenceDocIds(evalCase: EvalCase): string[] {
  return (evalCase.expected.evidence?.expected ?? []).map((item) => item.doc_id);
}
