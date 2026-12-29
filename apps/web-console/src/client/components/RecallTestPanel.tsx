/**
 * 零模型消耗的「召回测试」实验台（挂载于 设置 → 模型配置 → 召回测试，并支持从检索设置与分区详情直达）。
 *
 * - 支持全库 / 单分区 / 单目录范围测试；
 * - 支持临时试调 Top-K、相邻分块、检索模式、向量融合权重、相似度阈值、单文档上限与重排开关，
 *   调出满意效果后可一键应用为全局默认或目标分区覆盖；
 * - 完整透明展示词法排名、向量余弦分、重排分、融合总分与去重后的前后相邻上下文；
 * - 严守 CSP 零内联属性约束。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import {
  ApiError,
  runRecallTest,
  saveRagSettings,
  updateKnowledgePartition,
} from "../lib/api.ts";
import type {
  KnowledgePartitionInfo,
  ModelRegistrySnapshot,
  RagRetrievalSettings,
  RagSettingsSnapshot,
  RecallTestHit,
  RecallTestResponse,
  SearchMode,
} from "../lib/types.ts";
import { modelDiagnostic, modelError } from "../lib/model-services.ts";
import { allFrozen, folderLabel } from "../lib/folder-activity.ts";
import { SearchIcon } from "./icons.tsx";
import { RecallMissNotebook } from "./RecallMissNotebook.tsx";

// Queries can identify private material. Keep history in the open panel only.
const MAX_HISTORY = 20;

interface RecallHistoryItem {
  id: number;
  query: string;
  ts: number;
}

export interface RecallTestPanelProps {
  en: boolean;
  partitions: KnowledgePartitionInfo[];
  ragSettings: RagSettingsSnapshot | null;
  modelRegistry: ModelRegistrySnapshot | null;
  initialPartitionId?: string | null;
  onOpenRagParams?: () => void;
  onRagSettingsUpdated?: (next: RagSettingsSnapshot) => void;
  onPartitionUpdated?: () => Promise<void> | void;
  onNotify?: (message: string) => void;
}

function scopeLabel(value: string, en: boolean): string {
  if (!en) return value;
  if (value === "全部默认检索范围") return "Default search scope";
  return value.replace(/^分区 · /, "Partition · ").replace(/^目录 · /, "Folder · ");
}

function formatScoreValue(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "-";
  return value.toFixed(3);
}

function buildCitationMarkdown(hit: RecallTestHit, en: boolean): string {
  const path = hit.locator.path || hit.source_id || hit.doc_id;
  const start = hit.locator.start_line;
  const end = hit.locator.end_line;
  const lineRange = typeof start === "number" ? ` L${start}${typeof end === "number" ? `-${end}` : ""}` : "";
  const heading = hit.heading ? ` · ${hit.heading}` : "";
  const reference = `\`${path}${lineRange}\` · \`${hit.evidence_id}\``;
  const source = en ? `Source · ${hit.title}${heading} (${reference})` : `来源：${hit.title}${heading}（${reference}）`;
  return `> ${hit.text.replace(/\n/g, "\n> ")}\n\n${source}`;
}

function RecallHitCard({ en, hit, rank }: { en: boolean; hit: RecallTestHit; rank: number }) {
  const tr = (zh: string, english: string) => en ? english : zh;
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  const path = hit.locator.path || hit.source_id || hit.doc_id;
  const lineSpan =
    typeof hit.locator.start_line === "number"
      ? `L${hit.locator.start_line}-${hit.locator.end_line ?? hit.locator.start_line}`
      : "";
  const hasAdjacent = Boolean(
    (hit.context_before && hit.context_before.trim().length > 0) ||
      (hit.context_after && hit.context_after.trim().length > 0),
  );
  const ctxSpan =
    hasAdjacent &&
    typeof hit.context_start_line === "number" &&
    typeof hit.context_end_line === "number"
      ? `${tr("扩展", "Context")} L${hit.context_start_line}-${hit.context_end_line}`
      : "";

  const bd = hit.score_breakdown;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(buildCitationMarkdown(hit, en));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      /* ignore */
    }
  };

  return (
    <article className="v2-rt-hit-card">
      <div className="v2-rt-hit-head">
        <span className="v2-rt-rank">#{rank}</span>
        <div className="v2-rt-hit-title-wrap">
          <div className="v2-rt-hit-title-row">
            <strong className="v2-rt-hit-title" title={hit.title}>
              {hit.title}
            </strong>
            {hit.heading ? (
              <span className="v2-rt-heading-pill" title={hit.heading}>
                § {hit.heading}
              </span>
            ) : null}
          </div>
          <div className="v2-rt-hit-meta">
            {hit.partition_name ? <span className="v2-rt-tag">{hit.partition_name}</span> : null}
            <code className="v2-rt-path" title={path}>
              {path}
            </code>
            {lineSpan ? <span className="v2-rt-mono">{lineSpan}</span> : null}
            {ctxSpan ? <span className="v2-rt-tag subtle">{ctxSpan}</span> : null}
          </div>
        </div>
        <div className="v2-rt-hit-actions">
          <button type="button" className="v2-btn-quiet" onClick={() => void handleCopy()}>
            {copied ? tr("已复制", "Copied") : tr("复制引用", "Copy citation")}
          </button>
          <button
            type="button"
            className="v2-btn-quiet"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
          >
            {expanded ? tr("收起", "Collapse") : hasAdjacent ? tr("展开含相邻块", "Show context") : tr("展开全文", "Show full text")}
          </button>
        </div>
      </div>

      <div className="v2-rt-score-row">
        {bd?.rerank_score !== undefined ? (
          <span className="v2-rt-score-chip rerank">
            {tr("重排", "Rerank")} {Math.round(bd.rerank_score * 100)}% ({bd.rerank_score.toFixed(3)})
          </span>
        ) : null}
        <span className={bd?.rerank_score === undefined ? "v2-rt-score-chip primary" : "v2-rt-score-chip"}>
          {tr("融合", "Fused")} {formatScoreValue(bd?.fused_score ?? hit.score)}
        </span>
        {bd?.lexical_rank !== undefined ? (
          <span className="v2-rt-score-chip">{tr("词法", "Lexical")} #{bd.lexical_rank}</span>
        ) : null}
        {bd?.vector_score !== undefined ? (
          <span className="v2-rt-score-chip">{tr("向量", "Vector")} {bd.vector_score.toFixed(3)}</span>
        ) : null}
        {bd?.quality_weight !== undefined && bd.quality_weight < 0.99 ? (
          <span className="v2-rt-score-chip warn">{tr("降权", "Weight")} ×{bd.quality_weight.toFixed(2)}</span>
        ) : null}
      </div>

      <div className="v2-rt-hit-body">
        {expanded ? (
          <div className="v2-rt-context-stack">
            {hit.context_before ? (
              <div className="v2-rt-ctx-block adjacent">
                <div className="v2-rt-ctx-label">{tr("相邻前文", "Preceding text")}</div>
                <pre className="v2-rt-pre">{hit.context_before}</pre>
              </div>
            ) : null}
            <div className="v2-rt-ctx-block anchor">
              <div className="v2-rt-ctx-label">
                {tr("命中主块", "Matched chunk")} {lineSpan ? `(${lineSpan})` : ""}
              </div>
              <pre className="v2-rt-pre">{hit.text}</pre>
            </div>
            {hit.context_after ? (
              <div className="v2-rt-ctx-block adjacent">
                <div className="v2-rt-ctx-label">{tr("相邻后文", "Following text")}</div>
                <pre className="v2-rt-pre">{hit.context_after}</pre>
              </div>
            ) : null}
          </div>
        ) : (
          <p className="v2-rt-preview">{hit.text}</p>
        )}
      </div>
    </article>
  );
}

export function RecallTestPanel({
  en,
  partitions,
  ragSettings,
  modelRegistry,
  initialPartitionId = null,
  onOpenRagParams,
  onRagSettingsUpdated,
  onPartitionUpdated,
  onNotify,
}: RecallTestPanelProps) {
  const tr = (zh: string, english: string) => en ? english : zh;
  const modeLabels: Record<SearchMode, string> = {
    hybrid: tr("混合检索", "Hybrid"),
    lexical: tr("纯词法", "Lexical"),
    vector: tr("纯向量", "Vector"),
  };
  const [scopeKey, setScopeKey] = useState<string>(initialPartitionId ? `pt:${initialPartitionId}` : "all");
  const [query, setQuery] = useState("");
  const [history, setHistory] = useState<RecallHistoryItem[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [showParams, setShowParams] = useState(false);

  const defaultRetrieval = useMemo<RagRetrievalSettings>(
    () =>
      ragSettings?.retrieval ?? {
        top_k: 6,
        adjacent_chunks: 1,
        search_mode: "hybrid",
        rrf_vector_weight: 1.0,
        vector_min_score: 0.38,
        max_chunks_per_doc: 3,
        rerank_enabled: true,
      },
    [ragSettings],
  );

  const selectedPartition = useMemo(() => {
    if (!scopeKey.startsWith("pt:")) return null;
    const id = scopeKey.slice(3);
    return partitions.find((p) => p.id === id) ?? null;
  }, [scopeKey, partitions]);

  const missingPartition = scopeKey.startsWith("pt:") && !selectedPartition;
  const frozen = allFrozen(selectedPartition?.roots ?? []);

  const effectiveBase = useMemo<RagRetrievalSettings>(() => {
    const ov = selectedPartition?.rag_overrides;
    if (!ov) return defaultRetrieval;
    return {
      top_k: ov.top_k ?? defaultRetrieval.top_k,
      adjacent_chunks: ov.adjacent_chunks ?? defaultRetrieval.adjacent_chunks,
      search_mode: ov.search_mode ?? defaultRetrieval.search_mode,
      rrf_vector_weight: ov.rrf_vector_weight ?? defaultRetrieval.rrf_vector_weight,
      vector_min_score: ov.vector_min_score ?? defaultRetrieval.vector_min_score,
      max_chunks_per_doc: ov.max_chunks_per_doc ?? defaultRetrieval.max_chunks_per_doc,
      rerank_enabled: ov.rerank_enabled ?? defaultRetrieval.rerank_enabled,
    };
  }, [defaultRetrieval, selectedPartition]);

  const [testParams, setTestParams] = useState<RagRetrievalSettings>(effectiveBase);
  const [paramsDirty, setParamsDirty] = useState(false);
  const [running, setRunning] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastRun, setLastRun] = useState<{
    scope: string; query: string; params: RagRetrievalSettings; response: RecallTestResponse;
  } | null>(null);
  const result = !missingPartition && !frozen && lastRun && lastRun.scope === scopeKey &&
    lastRun.query === query.trim() && lastRun.params === testParams ? lastRun.response : null;

  useEffect(() => {
    if (initialPartitionId) {
      setScopeKey(`pt:${initialPartitionId}`);
    }
  }, [initialPartitionId]);

  useEffect(() => {
    setTestParams(effectiveBase);
    setParamsDirty(false);
  }, [effectiveBase, scopeKey]);

  const patchParam = <K extends keyof RagRetrievalSettings>(key: K, value: RagRetrievalSettings[K]) => {
    setTestParams((prev) => ({ ...prev, [key]: value }));
    setParamsDirty(true);
  };

  const executeSearch = async (rawQuery: string) => {
    const trimmed = rawQuery.trim();
    if (!trimmed || running || missingPartition || frozen) return;
    setLastRun(null);
    setRunning(true);
    setError(null);
    setShowHistory(false);
    try {
      const partitionId = scopeKey.startsWith("pt:") ? scopeKey.slice(3) : null;
      const workspaceId = scopeKey.startsWith("ws:") ? scopeKey.slice(3) : null;
      const response = await runRecallTest({
        query: trimmed,
        ...(partitionId ? { partition_id: partitionId } : {}),
        ...(workspaceId ? { workspace_id: workspaceId } : {}),
        overrides: testParams,
      });
      setLastRun({ scope: scopeKey, query: trimmed, params: testParams, response });
      const nextHistory: RecallHistoryItem[] = [
        { id: Date.now(), query: trimmed, ts: Date.now() },
        ...history.filter((item) => item.query !== trimmed),
      ].slice(0, MAX_HISTORY);
      setHistory(nextHistory);
    } catch (err) {
      setError(err instanceof ApiError && err.code === "WORKSPACE_FROZEN"
        ? tr("目录已冻结，请先解冻或选择其他范围。", "Unfreeze the folder or choose another scope.")
        : modelError(en, err, tr("召回测试失败", "Recall test failed. Try again.")));
    } finally {
      setRunning(false);
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void executeSearch(query);
  };

  const handleApplyParams = async () => {
    if (missingPartition || applying) return;
    setApplying(true);
    setError(null);
    try {
      if (selectedPartition) {
        await updateKnowledgePartition(selectedPartition.id, {
          rag_overrides: {
            ...(selectedPartition.rag_overrides ?? {}),
            top_k: testParams.top_k,
            adjacent_chunks: testParams.adjacent_chunks,
            search_mode: testParams.search_mode,
            rrf_vector_weight: testParams.rrf_vector_weight,
            vector_min_score: testParams.vector_min_score,
            max_chunks_per_doc: testParams.max_chunks_per_doc,
            rerank_enabled: testParams.rerank_enabled,
          },
        });
        await onPartitionUpdated?.();
        setParamsDirty(false);
        onNotify?.(tr(`已将本次检索参数应用到分区「${selectedPartition.name}」`, `Applied retrieval settings to “${selectedPartition.name}”`));
      } else {
        const res = await saveRagSettings({ retrieval: testParams });
        onRagSettingsUpdated?.(res.settings);
        setParamsDirty(false);
        onNotify?.(res.index_synced ? tr("已将本次检索参数保存为全局默认设置", "Retrieval settings saved as global defaults.") : tr("已保存为全局默认设置，索引服务尚未确认同步。", "Global defaults saved. The index service has yet to confirm the change."));
      }
    } catch (err) {
      setError(modelError(en, err, tr("应用参数失败", "Could not apply these settings. Try again.")));
    } finally {
      setApplying(false);
    }
  };

  const queryInputRef = useRef<HTMLInputElement>(null);
  const rerankConfigured = Boolean(modelRegistry?.rerank?.verified && modelRegistry.rerank.enabled && modelRegistry.rerank.model_id);
  const topScore =
    result && result.hits.length > 0
      ? Math.max(...result.hits.map((h) => (typeof h.score === "number" ? h.score : 0)))
      : 0;

  return (
    <div className="v2-rt-root" inert={applying} data-settings-draft={applying ? "saving" : undefined}>
      <form className="v2-rt-bar" onSubmit={handleSubmit}>
        <select
          className="v2-mc-select v2-rt-scope-select"
          aria-label={tr("选择召回测试范围", "Recall test scope")}
          value={scopeKey}
          onChange={(event) => setScopeKey(event.target.value)}
        >
          {missingPartition && <option disabled value={scopeKey}>{tr("分区不可用，请重新选择", "Partition unavailable. Choose another.")}</option>}
          <option value="all">{tr("全部默认检索范围", "Default search scope")}</option>
          {partitions.map((pt) => (
            <option key={pt.id} value={`pt:${pt.id}`} disabled={allFrozen(pt.roots)}>
              {tr("分区：", "Partition · ")}{pt.name} ({folderLabel(pt.roots, en) || `${pt.indexed_count}/${pt.file_count}`})
            </option>
          ))}
        </select>

        <div className="v2-rt-input-wrap">
          <SearchIcon width={15} height={15} />
          <input
            type="text"
            className="v2-rt-input"
            ref={queryInputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onFocus={() => {
              if (history.length > 0) setShowHistory(true);
            }}
            placeholder={tr("输入测试问题或关键词，验证召回排序与相邻上下文拼接…", "Enter a question or keywords…")}
            aria-label={tr("召回测试查询词", "Recall test query")}
          />
          {history.length > 0 ? (
            <button
              type="button"
              className="v2-rt-hist-btn"
              onClick={() => setShowHistory((v) => !v)}
              title={tr("最近测试记录", "Recent tests")}
              aria-label={tr("展开最近测试记录", "Show recent tests")}
            >
              {tr("历史", "History")}
            </button>
          ) : null}

          {showHistory && history.length > 0 ? (
            <div className="v2-rt-hist-pop" role="listbox" aria-label={tr("历史召回查询", "Recent recall queries")}>
              <div className="v2-rt-hist-head">
                <span>{tr(`最近测试（${history.length}）`, `Recent tests (${history.length})`)}</span>
                <button
                  type="button"
                  className="v2-rt-hist-clear"
                  onClick={() => {
                    setHistory([]);
                    setShowHistory(false);
                  }}
                >
                  {tr("清空", "Clear")}
                </button>
              </div>
              {history.map((item) => (
                <div key={item.id} className="v2-rt-hist-row">
                  <button
                    type="button"
                    className="v2-rt-hist-pick"
                    onClick={() => {
                      setQuery(item.query);
                      void executeSearch(item.query);
                    }}
                  >
                    {item.query}
                  </button>
                  <button
                    type="button"
                    className="v2-rt-hist-del"
                    aria-label={tr("删除该历史", "Remove from history")}
                    onClick={() => {
                      const next = history.filter((h) => h.id !== item.id);
                      setHistory(next);
                    }}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          ) : null}
        </div>

        <button
          type="submit"
          className="v2-mc-primary"
          disabled={running || missingPartition || frozen || query.trim().length === 0}
        >
          {running ? tr("检索中…", "Searching…") : tr("执行测试", "Run test")}
        </button>
      </form>

      <RecallMissNotebook en={en} onUseQuery={(missedQuery) => {
        setQuery(missedQuery);
        queryInputRef.current?.focus();
        setShowHistory(false);
      }} />

      <div className="v2-rt-toolbar">
        <div className="v2-rt-summary-chips">
          <span className="v2-rt-tag">{modeLabels[testParams.search_mode]}</span>
          <span className="v2-rt-tag">Top-K {testParams.top_k}</span>
          <span className="v2-rt-tag">
            {tr("相邻块", "Adjacent chunks")} {testParams.adjacent_chunks === 0 ? tr("关", "off") : `±${testParams.adjacent_chunks}`}
          </span>
          <span className="v2-rt-tag">{tr("向量权重", "Vector weight")} {testParams.rrf_vector_weight.toFixed(1)}</span>
          <span className="v2-rt-tag">
            {tr("重排", "Reranking")} {rerankConfigured && testParams.rerank_enabled ? tr("开", "on") : tr("关", "off")}
          </span>
        </div>
        <div className="v2-rt-toolbar-actions">
          {onOpenRagParams ? (
            <button type="button" className="v2-btn-quiet" onClick={onOpenRagParams}>
              {tr("修改全局 RAG 参数", "Edit global RAG settings")}
            </button>
          ) : null}
          <button
            type="button"
            className={showParams ? "v2-btn-quiet active" : "v2-btn-quiet"}
            onClick={() => setShowParams((v) => !v)}
          >
            {showParams ? tr("收起临时试调", "Hide test settings") : tr("本次临时试调", "Test settings")}
          </button>
          {paramsDirty && !missingPartition ? (
            <button
              type="button"
              className="v2-mc-primary-sm"
              disabled={applying}
              onClick={() => void handleApplyParams()}
            >
              {applying
                ? tr("保存中…", "Saving…")
                : selectedPartition
                  ? tr(`应用到「${selectedPartition.name}」`, `Apply to “${selectedPartition.name}”`)
                  : tr("应用为全局默认", "Apply as global defaults")}
            </button>
          ) : null}
        </div>
      </div>

      {showParams ? (
        <div className="v2-rt-params-card">
          <div className="v2-rt-params-note">
            {tr("此处仅用于本次召回测试的临时对比，不会改动日常问答设置；调优满意后可点击上方「应用」写入，或在「RAG 参数」子签统一配置。", "Changes apply only to this test. Use Apply to save them for the selected partition or as global defaults. You can also edit global defaults under RAG settings.")}
          </div>
          <div className="v2-rt-params-grid">
            <label className="v2-mc-field">
              <span className="v2-mc-label">{tr("检索模式", "Search mode")}</span>
              <select
                className="v2-mc-select"
                value={testParams.search_mode}
                onChange={(e) => patchParam("search_mode", e.target.value as SearchMode)}
              >
                <option value="hybrid">{tr("混合检索（词法 + 向量）", "Hybrid (lexical + vector)")}</option>
                <option value="lexical">{tr("纯词法（FTS5）", "Lexical only (FTS5)")}</option>
                <option value="vector">{tr("纯语义向量", "Vector only")}</option>
              </select>
            </label>

            <label className="v2-mc-field">
              <span className="v2-mc-label">{tr(`Top-K（${testParams.top_k}）`, `Top-K (${testParams.top_k})`)}</span>
              <input
                type="range"
                className="v2-rag-range"
                min={1}
                max={30}
                step={1}
                value={testParams.top_k}
                onChange={(e) => patchParam("top_k", Number(e.target.value))}
              />
            </label>

            <label className="v2-mc-field">
              <span className="v2-mc-label">
                {tr(`相邻分块拼接（${testParams.adjacent_chunks === 0 ? "关闭" : `±${testParams.adjacent_chunks}`}）`,
                  `Adjacent chunks (${testParams.adjacent_chunks === 0 ? "off" : `±${testParams.adjacent_chunks}`})`)}
              </span>
              <input
                type="range"
                className="v2-rag-range"
                min={0}
                max={3}
                step={1}
                value={testParams.adjacent_chunks}
                onChange={(e) => patchParam("adjacent_chunks", Number(e.target.value))}
              />
            </label>

            <label className="v2-mc-field">
              <span className="v2-mc-label">{tr(`向量权重（${testParams.rrf_vector_weight.toFixed(1)}）`, `Vector weight (${testParams.rrf_vector_weight.toFixed(1)})`)}</span>
              <input
                type="range"
                className="v2-rag-range"
                min={0.1}
                max={5.0}
                step={0.1}
                value={testParams.rrf_vector_weight}
                onChange={(e) => patchParam("rrf_vector_weight", Number(e.target.value))}
              />
            </label>

            <label className="v2-mc-field">
              <span className="v2-mc-label">{tr(`向量最低相似度（${testParams.vector_min_score.toFixed(2)}）`, `Minimum vector similarity (${testParams.vector_min_score.toFixed(2)})`)}</span>
              <input
                type="range"
                className="v2-rag-range"
                min={0}
                max={0.9}
                step={0.02}
                value={testParams.vector_min_score}
                onChange={(e) => patchParam("vector_min_score", Number(e.target.value))}
              />
            </label>

            <label className="v2-mc-field">
              <span className="v2-mc-label">
                {tr(`单文档最多命中块（${testParams.max_chunks_per_doc === 0 ? "不限" : testParams.max_chunks_per_doc}）`,
                  `Chunks per document (${testParams.max_chunks_per_doc || "unlimited"})`)}
              </span>
              <input
                type="range"
                className="v2-rag-range"
                min={0}
                max={10}
                step={1}
                value={testParams.max_chunks_per_doc}
                onChange={(e) => patchParam("max_chunks_per_doc", Number(e.target.value))}
              />
            </label>
          </div>

          <div className="v2-rt-params-foot">
            <label className="v2-mc-check">
              <input
                type="checkbox"
                checked={rerankConfigured && testParams.rerank_enabled}
                disabled={!rerankConfigured}
                onChange={(e) => patchParam("rerank_enabled", e.target.checked)}
              />
              <span>
                {rerankConfigured
                  ? tr(`启用重排模型（${modelRegistry?.rerank?.model_id}）`, `Enable reranker (${modelRegistry?.rerank?.model_id})`)
                  : modelRegistry?.rerank?.verified ? tr("重排模型已暂停", "Reranker paused") : tr("重排模型未配置（可切到「重排模型」子标签配置）", "Set up a reranker in the Reranker tab.")}
              </span>
            </label>
            <button
              type="button"
              className="v2-btn-quiet"
              onClick={() => {
                setTestParams(effectiveBase);
                setParamsDirty(false);
              }}
            >
              {tr("还原当前生效值", "Restore saved values")}
            </button>
          </div>
        </div>
      ) : null}

      {error ? (
        <div className="v2-mc-banner err" role="alert">
          {error}
        </div>
      ) : null}

      {result ? (
        <div className="v2-rt-results-wrap">
          {result.rerank.status === "degraded" ? (
            <div className="v2-mc-banner warn" role="status">
              {en ? `Reranking failed. Using the original ranking. ${modelDiagnostic(en, result.rerank)}`
                : `重排模型降级：${result.rerank.error_message || "服务暂不可用，本次已自动回退原始混合排序"}`}
            </div>
          ) : null}

          <div className="v2-rt-diag-bar">
            <span>{tr("范围：", "Scope · ")}{scopeLabel(result.scope_label, en)}</span>
            <span>·</span>
            <span>{tr(`命中 ${result.hits.length} 条`, `Matches (${result.hits.length})`)}</span>
            <span>·</span>
            <span>{tr("总耗时", "Total")} {result.elapsed_ms}ms</span>
            <span>·</span>
            <span>
              {modeLabels[result.diagnostics.effective_mode]} {tr(`（词法 ${result.diagnostics.lexical_hits} / 向量 ${result.diagnostics.vector_hits}）`,
                `(lexical ${result.diagnostics.lexical_hits} / vector ${result.diagnostics.vector_hits})`)}
            </span>
            {result.rerank.status === "applied" ? (
              <>
                <span>·</span>
                <span className="v2-rt-diag-ok">
                  {tr("已重排", "Reranked")} ({result.rerank.model} · {result.rerank.elapsed_ms ?? 0}ms)
                </span>
              </>
            ) : null}
            {result.hits.length > 0 ? (
              <>
                <span>·</span>
                <span>{tr("最高分", "Top score")} {formatScoreValue(topScore)}</span>
              </>
            ) : null}
          </div>

          {result.hits.length === 0 ? (
            <div className="v2-mc-empty-box">
              {tr("未检索到匹配片段。可以尝试调低「向量最低相似度」、切换检索模式或更换关键词重试。", "No matching chunks. Try a lower minimum vector similarity, a different search mode or other keywords.")}
            </div>
          ) : (
            <div className="v2-rt-hit-list">
              {result.hits.map((hit, idx) => (
                <RecallHitCard en={en} key={`${hit.evidence_id}-${idx}`} hit={hit} rank={idx + 1} />
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="v2-mc-empty-box">
          {tr("输入任意问题即可直接测试当前 Embedding、Rerank 与检索参数的真实召回质量（0 次大语言模型调用），并可逐条展开检查相邻分块拼接效果。", "Enter a question to test current embedding, reranking and retrieval settings without calling a chat model. Expand any result to inspect the surrounding text.")}
        </div>
      )}
    </div>
  );
}
