/**
 * 设置 →「检索与分块」栏目：
 * - 召回与上下文调优（即时生效）：Top-K、相邻分块拼接、默认检索模式、向量融合权重、最低相似度阈值、单文档上限、重排开关；
 * - 智能分块策略（仅作用于新入库或重建索引文档）：智能结构分段、分块字符上限（附中/英 Token 约算）、行级重叠字符数、自定义分隔符；
 * - 文档解析器配置（透出内置 / MinerU 本地 / MinerU 云端、超时与最大体积限制）；
 * - 严守 CSP 零内联属性约束。
 */

import { useEffect, useMemo, useState } from "react";
import { ChevronDownIcon, ChevronRightIcon } from "./icons.tsx";
import { ConfirmAction } from "./ActionMenu.tsx";
import type { UiLanguage } from "../lib/theme.ts";
import { ApiError, resetRagSettings, saveRagSettings } from "../lib/api.ts";
import { sameService, serviceOrigin } from "../lib/model-services.ts";
import type {
  DocumentParserProvider,
  ModelRegistrySnapshot,
  RagChunkingSettings,
  RagRetrievalSettings,
  RagSettingsSnapshot,
  SearchMode,
} from "../lib/types.ts";

export interface RagSettingsPanelProps {
  settings: RagSettingsSnapshot | null;
  language?: UiLanguage;
  modelRegistry: ModelRegistrySnapshot | null;
  onSettingsUpdated: (next: RagSettingsSnapshot) => void;
  onOpenRecallTest: () => void;
  onOpenRerankConfig: () => void;
  onNotify?: (message: string) => void;
}

const DEFAULT_RETRIEVAL: RagRetrievalSettings = {
  top_k: 6,
  adjacent_chunks: 1,
  parent_child_enabled: false,
  preference_embedding_enabled: true,
  search_mode: "hybrid",
  rrf_vector_weight: 1.0,
  vector_min_score: 0.38,
  max_chunks_per_doc: 3,
  rerank_enabled: true,
  outline_llm_summary_enabled: false,
};

const DEFAULT_CHUNKING: RagChunkingSettings = {
  smart_chunk: true,
  chunk_size_chars: 1200,
  chunk_overlap_chars: 160,
  chunk_separator: "",
  max_lines_per_chunk: 120,
};

function NumericSetting({ value, min, max, step = 1, label, onChange }: {
  value: number; min: number; max: number; step?: number; label?: string; onChange: (next: number) => void;
}) {
  // Allow intermediate input like "1" while the user is typing "1200".
  const [draft, setDraft] = useState<string | null>(null);
  const normalize = (raw: number) => step === 1 ? Math.trunc(raw) : Math.round(raw * 10) / 10;
  return <input type="number" className={label ? "v2-rag-num-input" : "v2-mc-input"} aria-label={label}
    min={min} max={max} step={step} value={draft ?? value}
    onChange={event => {
      const { value, valueAsNumber } = event.currentTarget;
      setDraft(value);
      if (valueAsNumber >= min && valueAsNumber <= max) onChange(normalize(valueAsNumber));
    }}
    onBlur={event => {
      const raw = event.currentTarget.valueAsNumber;
      if (Number.isFinite(raw)) onChange(Math.max(min, Math.min(max, normalize(raw))));
      setDraft(null);
    }} />;
}

export function RagSettingsPanel({
  settings,
  language = "zh",
  modelRegistry,
  onSettingsUpdated,
  onOpenRecallTest,
  onOpenRerankConfig,
  onNotify,
}: RagSettingsPanelProps) {
  const en = language === "en";
  const [confirmReset, setConfirmReset] = useState(false);
  const [retrieval, setRetrieval] = useState<RagRetrievalSettings>(
    settings?.retrieval ?? DEFAULT_RETRIEVAL,
  );
  const [chunking, setChunking] = useState<RagChunkingSettings>(
    settings?.chunking ?? DEFAULT_CHUNKING,
  );
  const [parserProvider, setParserProvider] = useState<DocumentParserProvider>(
    settings?.document_parser.provider ?? "builtin",
  );
  const [parserTimeoutSec, setParserTimeoutSec] = useState<number>(
    Math.round((settings?.document_parser.timeout_ms ?? 120_000) / 1000),
  );
  const [parserMaxMb, setParserMaxMb] = useState<number>(
    settings?.document_parser.max_file_mb ?? 64,
  );
  const [mineruLocalUrl, setMineruLocalUrl] = useState<string>(
    settings?.document_parser.mineru_local_url ?? "",
  );
  const [mineruApiHost, setMineruApiHost] = useState<string>(
    settings?.document_parser.mineru_api_host ?? "https://mineru.net",
  );
  const [mineruApiKey, setMineruApiKey] = useState<string>("");

  const [showAdvancedChunk, setShowAdvancedChunk] = useState(false);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!settings) return;
    setRetrieval({ ...settings.retrieval });
    setChunking({ ...settings.chunking });
    setParserProvider(settings.document_parser.provider);
    setParserTimeoutSec(Math.round(settings.document_parser.timeout_ms / 1000));
    setParserMaxMb(settings.document_parser.max_file_mb);
    setMineruLocalUrl(settings.document_parser.mineru_local_url);
    setMineruApiHost(settings.document_parser.mineru_api_host);
    setMineruApiKey("");
  }, [settings?.updated_at]);

  const maxOverlap = Math.min(Math.floor(chunking.chunk_size_chars / 2), 1200);
  const estZhTokens = Math.round(chunking.chunk_size_chars / 1.5);
  const estEnTokens = Math.round(chunking.chunk_size_chars / 4);
  const rerank = modelRegistry?.rerank;
  const rerankReady = Boolean(rerank?.verified && rerank.model_id && rerank.enabled);
  const cloudHost = mineruApiHost.trim() || "https://mineru.net";
  const sameHost = settings && sameService(settings.document_parser.mineru_api_host, cloudHost);
  const parserChanged = settings && (parserProvider !== settings.document_parser.provider ||
    parserTimeoutSec !== Math.round(settings.document_parser.timeout_ms / 1000) ||
    parserMaxMb !== settings.document_parser.max_file_mb ||
    (parserProvider === "mineru-local" && mineruLocalUrl !== settings.document_parser.mineru_local_url) ||
    (parserProvider === "mineru-cloud" && (mineruApiHost !== settings.document_parser.mineru_api_host ||
      mineruApiKey.trim().length > 0)));

  const dirty = useMemo(() => {
    if (!settings) return false;
    return (
      JSON.stringify(retrieval) !== JSON.stringify(settings.retrieval) ||
      JSON.stringify(chunking) !== JSON.stringify(settings.chunking) ||
      parserChanged
    );
  }, [
    settings,
    retrieval,
    chunking,
    parserChanged,
  ]);

  const handleSave = async () => {
    if (parserChanged && parserProvider === "mineru-local" && !serviceOrigin(mineruLocalUrl.trim())) {
      setError("请填写有效的 MinerU 本地服务地址。");
      return;
    }
    if (parserChanged && parserProvider === "mineru-cloud") {
      if (!serviceOrigin(cloudHost)) {
        setError("请填写有效的 MinerU 云端服务地址。");
        return;
      }
      if (!mineruApiKey.trim() && !(sameHost && settings?.document_parser.has_mineru_api_key)) {
        setError("请为当前 MinerU 服务填写密钥。切换服务后不会沿用原密钥。");
        return;
      }
    }
    setSaving(true);
    setError(null);
    try {
      const clampedOverlap = Math.min(chunking.chunk_overlap_chars, maxOverlap);
      const res = await saveRagSettings({
        retrieval,
        chunking: { ...chunking, chunk_overlap_chars: clampedOverlap },
        ...(parserChanged ? { document_parser: {
          provider: parserProvider,
          timeout_ms: parserTimeoutSec * 1000,
          max_file_mb: parserMaxMb,
          ...(parserProvider === "mineru-local" ? { mineru_local_url: mineruLocalUrl.trim() } : {}),
          ...(parserProvider === "mineru-cloud" ? {
            mineru_api_host: cloudHost,
            ...(mineruApiKey.trim() ? { mineru_api_key: mineruApiKey.trim() } : {}),
          } : {}),
        } } : {}),
      });
      onSettingsUpdated(res.settings);
      setMineruApiKey("");
      onNotify?.(
        res.index_synced
          ? "已保存检索与分块设置，并同步至本地数据面"
          : "设置已保存，索引服务尚未确认同步。请检查连接后重试。",
      );
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.detail || `保存失败（HTTP ${err.status}）`
          : err instanceof Error
            ? err.message
            : "保存失败",
      );
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    setConfirmReset(false);
    setResetting(true);
    setError(null);
    try {
      const res = await resetRagSettings();
      onSettingsUpdated(res.settings);
      onNotify?.(res.index_synced
        ? en ? "Default retrieval and parser settings restored." : "已恢复检索、分块和解析的默认设置"
        : en ? "Defaults restored. The index service has yet to confirm the change." : "已恢复默认设置，索引服务尚未确认同步。");
    } catch (err) {
      setError(err instanceof Error ? err.message : "重置失败");
    } finally {
      setResetting(false);
    }
  };

  return (
    <div className="v2-rag-root" inert={saving || resetting}
      data-settings-draft={saving || resetting ? "saving" : dirty ? "rag" : undefined}>
      {confirmReset && <ConfirmAction
        title={en ? "Reset retrieval and parser settings?" : "恢复检索、分块和解析的默认设置？"}
        explanation={en
          ? "This replaces saved settings and discards unsaved edits. If the MinerU service address changes, the saved API key for the previous service will be cleared."
          : "将覆盖本页已保存的设置并放弃未保存的修改。如果 MinerU 服务地址发生变化，已保存的旧服务密钥将被清除。"}
        cancel={en ? "Cancel" : "取消"} confirm={en ? "Reset defaults" : "恢复默认"}
        onCancel={() => setConfirmReset(false)} onConfirm={() => void handleReset()}
      />}
      <div className="v2-rag-top-cta">
        <div>
          <div className="v2-mc-card-title">全局 RAG 参数（作用于日常问答、外部 Agent 与文档索引）</div>
          <div className="v2-mc-card-desc">
            检索参数保存后即时生效于正式对话与 MCP 检索；分块与解析设置作用于新入库及重建索引文档。单分区可在右侧「知识库」详情页按需覆写。
          </div>
        </div>
        <button type="button" className="v2-mc-primary-sm" onClick={onOpenRecallTest}>
          召回测试 <ChevronRightIcon />
        </button>
      </div>

      {/* 1. 召回与上下文 */}
      <section className="v2-mc-card">
        <div className="v2-mc-card-head">
          <div>
            <div className="v2-mc-card-title">召回与上下文拼接</div>
            <div className="v2-mc-card-desc">控制单次召回数量、相邻上下文扩展及词法/向量混合排序权重。</div>
          </div>
          <span className="v2-pill-tag confirmed">即时生效</span>
        </div>

        <div className="v2-rag-control-list">
          <div className="v2-rag-row">
            <div className="v2-rag-row-info">
              <span className="v2-setting-label">默认检索模式</span>
              <span className="v2-setting-desc">混合检索同时融合 SQLite FTS5 词法与语义向量（RRF）。</span>
            </div>
            <div className="v2-seg-pills">
              {(
                [
                  ["hybrid", "混合检索"],
                  ["lexical", "纯词法"],
                  ["vector", "纯向量"],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  className={retrieval.search_mode === mode ? "v2-seg-pill active" : "v2-seg-pill"}
                  onClick={() => setRetrieval((prev) => ({ ...prev, search_mode: mode as SearchMode }))}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {([
            ["preference_embedding_enabled", "用语义匹配偏好", "使用已配置的本机向量模型，按问题的意思匹配场景和偏好。关闭或模型不可用时，仍按名称、关键词和适用条件匹配。"],
            ["parent_child_enabled", "父子块检索", "先看同一章节或段落组里有哪些线索，再选出具体原文。适合长文档和跨文件对比，无需重新建索引。"],
          ] as const).map(([key, label, description]) => {
            const enabled = retrieval[key] ?? (key === "preference_embedding_enabled");
            return (
              <div className="v2-rag-row" key={key}>
                <div className="v2-rag-row-info">
                  <span className="v2-setting-label">{label}</span>
                  <span className="v2-setting-desc">{description}</span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={enabled}
                  aria-label={label}
                  className={enabled ? "v2-switch on" : "v2-switch"}
                  onClick={() => setRetrieval((prev) => ({ ...prev, [key]: !enabled }))}
                >
                  <span className="v2-switch-thumb" />
                </button>
              </div>
            );
          })}

          <div className="v2-rag-slider-row">
            <div className="v2-rag-slider-head">
              <div>
                <span className="v2-setting-label">Top-K（最大召回片段数）</span>
                <span className="v2-setting-desc">
                  越大覆盖越广，但会占用更多提示词上下文（1–30，默认 6）。
                </span>
              </div>
              <NumericSetting min={1} max={30} label="Top-K 数值" value={retrieval.top_k}
                onChange={value => setRetrieval(prev => ({ ...prev, top_k: value }))} />
            </div>
            <input
              type="range"
              className="v2-rag-range"
              min={1}
              max={30}
              step={1}
              value={retrieval.top_k}
              aria-label="Top-K 滑块"
              onChange={(e) => setRetrieval((prev) => ({ ...prev, top_k: Number(e.target.value) }))}
            />
          </div>

          <div className="v2-rag-row">
            <div className="v2-rag-row-info">
              <span className="v2-setting-label">上下文拼接（携带相邻分块数）</span>
              <span className="v2-setting-desc">
                每个命中结果前后各附带 N 个同文档相邻分块，自动去重重叠行并保留精确行号。
              </span>
            </div>
            <div className="v2-seg-pills">
              {[0, 1, 2, 3].map((n) => (
                <button
                  key={n}
                  type="button"
                  className={retrieval.adjacent_chunks === n ? "v2-seg-pill active" : "v2-seg-pill"}
                  onClick={() => setRetrieval((prev) => ({ ...prev, adjacent_chunks: n }))}
                >
                  {n === 0 ? "关闭" : `±${n} 块`}
                </button>
              ))}
            </div>
          </div>

          <div className="v2-rag-slider-row">
            <div className="v2-rag-slider-head">
              <div>
                <span className="v2-setting-label">向量融合权重（RRF）</span>
                <span className="v2-setting-desc">
                  1.0 = 词法与向量均衡；调大偏向语义理解，调小偏向精确代码/关键词匹配（0.1–5.0）。
                </span>
              </div>
              <NumericSetting min={0.1} max={5} step={0.1} label="向量融合权重" value={retrieval.rrf_vector_weight}
                onChange={value => setRetrieval(prev => ({ ...prev, rrf_vector_weight: value }))} />
            </div>
            <input
              type="range"
              className="v2-rag-range"
              min={0.1}
              max={5}
              step={0.1}
              value={retrieval.rrf_vector_weight}
              aria-label="向量融合权重滑块"
              onChange={(e) =>
                setRetrieval((prev) => ({ ...prev, rrf_vector_weight: Number(e.target.value) }))
              }
            />
          </div>

          <div className="v2-mc-grid-2">
            <label className="v2-mc-field">
              <span className="v2-mc-label">
                向量最低相似度阈值（{retrieval.vector_min_score.toFixed(2)}）
              </span>
              <input
                type="range"
                className="v2-rag-range"
                min={0}
                max={0.9}
                step={0.02}
                value={retrieval.vector_min_score}
                onChange={(e) =>
                  setRetrieval((prev) => ({ ...prev, vector_min_score: Number(e.target.value) }))
                }
              />
              <span className="v2-rag-micro-hint">低于该余弦相似度的向量候选将被过滤（默认 0.38）</span>
            </label>

            <label className="v2-mc-field">
              <span className="v2-mc-label">
                单文档最大命中块数（{retrieval.max_chunks_per_doc === 0 ? "不限" : `${retrieval.max_chunks_per_doc} 块`}）
              </span>
              <input
                type="range"
                className="v2-rag-range"
                min={0}
                max={10}
                step={1}
                value={retrieval.max_chunks_per_doc}
                onChange={(e) =>
                  setRetrieval((prev) => ({ ...prev, max_chunks_per_doc: Number(e.target.value) }))
                }
              />
              <span className="v2-rag-micro-hint">防止单篇长文档霸占全部 Top-K 席位（0 = 不限）</span>
            </label>
          </div>

          <div className="v2-rag-row">
            <div className="v2-rag-row-info">
              <span className="v2-setting-label">启用重排模型（Rerank）</span>
              <span className="v2-setting-desc">
                {rerankReady
                  ? `当前已验证：${rerank?.provider_name || "Rerank"} · ${rerank?.model_id}（精确编号、文件名命中时跳过重排）`
                  : rerank?.verified ? "重排模型已暂停，请先在「重排模型」中启用。"
                  : "尚未配置重排模型，可在「模型配置 → 重排模型」中接入 SiliconFlow / Jina / 本地接口。"}
              </span>
            </div>
            <div className="v2-btn-row">
              {!rerankReady ? (
                <button type="button" className="v2-btn-quiet" onClick={onOpenRerankConfig}>
                  配置重排模型 <ChevronRightIcon />
                </button>
              ) : (
                <button
                  type="button"
                  role="switch"
                  aria-checked={retrieval.rerank_enabled}
                  aria-label="启用重排模型"
                  className={retrieval.rerank_enabled ? "v2-switch on" : "v2-switch"}
                  onClick={() =>
                    setRetrieval((prev) => ({ ...prev, rerank_enabled: !prev.rerank_enabled }))
                  }
                >
                  <span className="v2-switch-thumb" />
                </button>
              )}
            </div>
          </div>

          <div className="v2-rag-row">
            <div className="v2-rag-row-info">
              <span className="v2-setting-label">分层文档大纲默认启用模型摘要（L0/L1）</span>
              <span className="v2-setting-desc">
                默认在本地解析章节和行号。开启后，首次打开长文大纲会调用快模型生成章节摘要，并在本地缓存。
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={retrieval.outline_llm_summary_enabled === true}
              aria-label="分层文档大纲默认启用模型摘要"
              className={retrieval.outline_llm_summary_enabled ? "v2-switch on" : "v2-switch"}
              onClick={() =>
                setRetrieval((prev) => ({
                  ...prev,
                  outline_llm_summary_enabled: !prev.outline_llm_summary_enabled,
                }))
              }
            >
              <span className="v2-switch-thumb" />
            </button>
          </div>
        </div>
      </section>

      {/* 2. 智能分块策略 */}
      <section className="v2-mc-card">
        <div className="v2-mc-card-head">
          <div>
            <div className="v2-mc-card-title">智能分块策略</div>
            <div className="v2-mc-card-desc">
              按字符上限与完整行对齐切分，确保原文行号溯源与引用辅助线始终精准无漂移。
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={chunking.smart_chunk}
            aria-label="开启智能结构分段"
            className={chunking.smart_chunk ? "v2-switch on" : "v2-switch"}
            onClick={() => setChunking((prev) => ({ ...prev, smart_chunk: !prev.smart_chunk }))}
          >
            <span className="v2-switch-thumb" />
          </button>
        </div>

        <div className="v2-rag-micro-hint">
          {chunking.smart_chunk
            ? "智能结构分段已开启：自动沿 Markdown 标题、代码块围栏（不从代码块内部切开）与段落边界切分，并记录章节路径。"
            : "智能结构分段已关闭：仅按自定义分隔符（默认空行）与字符上限切分。"}
        </div>

        <div className="v2-mc-grid-2">
          <label className="v2-mc-field">
            <span className="v2-mc-label">分块大小（字符上限，200–6000）</span>
            <NumericSetting min={200} max={6000} value={chunking.chunk_size_chars}
              onChange={size => setChunking(prev => ({ ...prev, chunk_size_chars: size }))} />
            <span className="v2-rag-micro-hint">
              约合 {estZhTokens} 中文 Token / {estEnTokens} 英文 Token
              {estZhTokens > 1000 ? "（本机 Ollama 1024 上下文建议 ≤ 1400 字符）" : ""}
            </span>
          </label>

          <label className="v2-mc-field">
            <span className="v2-mc-label">重叠大小（字符数，0–{maxOverlap}）</span>
            <NumericSetting min={0} max={maxOverlap} value={Math.min(maxOverlap, chunking.chunk_overlap_chars)}
              onChange={value => setChunking(prev => ({ ...prev, chunk_overlap_chars: value }))} />
            <span className="v2-rag-micro-hint">按完整行边界自动对齐，避免跨块边界语义被割裂（0 = 无重叠）</span>
          </label>
        </div>

        <button
          type="button"
          className="v2-rag-collapse-btn"
          aria-expanded={showAdvancedChunk}
          onClick={() => setShowAdvancedChunk((v) => !v)}
        >
          {showAdvancedChunk ? <ChevronDownIcon /> : <ChevronRightIcon />}
          <span>高级分块选项</span>
        </button>

        {showAdvancedChunk ? (
          <div className="v2-mc-grid-2">
            <label className="v2-mc-field">
              <span className="v2-mc-label">自定义分隔符（支持 \n / \t 转义，留空走默认）</span>
              <input
                type="text"
                className="v2-mc-input"
                value={chunking.chunk_separator}
                onChange={(e) =>
                  setChunking((prev) => ({ ...prev, chunk_separator: e.target.value.slice(0, 64) }))
                }
                placeholder="例如 --- 或 === 或 \n\n"
              />
            </label>

            <label className="v2-mc-field">
              <span className="v2-mc-label">单块最大行数（10–500，默认 120）</span>
              <NumericSetting min={10} max={500} value={chunking.max_lines_per_chunk}
                onChange={value => setChunking(prev => ({ ...prev, max_lines_per_chunk: value }))} />
            </label>
          </div>
        ) : null}

        <div className="v2-mc-banner warn" role="note">
          分块设置的修改仅对新增或变更的文档生效；若需对存量文档应用新分块规则，请在右侧「知识库」分区详情中触发「全量重建索引」。
        </div>
      </section>

      {/* 3. 文档解析器 */}
      <section className="v2-mc-card">
        <div className="v2-mc-card-head">
          <div>
            <div className="v2-mc-card-title">富文档解析器</div>
            <div className="v2-mc-card-desc">
              控制 PDF / DOCX / PPTX / XLSX / EPUB 的文本提取引擎与安全上限，保存后即时生效。
            </div>
          </div>
        </div>

        <div className="v2-mc-grid-2">
          <label className="v2-mc-field">
            <span className="v2-mc-label">解析服务提供方</span>
            <select
              className="v2-mc-select"
              value={parserProvider}
              onChange={(e) => {
                setMineruApiKey("");
                setParserProvider(e.target.value as DocumentParserProvider);
              }}
            >
              <option value="builtin">内置解析器（pdfjs-dist / mammoth / jszip）</option>
              <option value="mineru-local">MinerU 本地服务（失败自动回退内置）</option>
              <option value="mineru-cloud">MinerU 云端 API（失败自动回退内置）</option>
              <option value="disabled">仅索引纯文本与代码（跳过富文档）</option>
            </select>
          </label>

          <div className="v2-mc-grid-2">
            <label className="v2-mc-field">
              <span className="v2-mc-label">解析超时（秒）</span>
              <NumericSetting min={5} max={600} value={parserTimeoutSec}
                onChange={setParserTimeoutSec} />
            </label>

            <label className="v2-mc-field">
              <span className="v2-mc-label">单文件上限（MB）</span>
              <NumericSetting min={4} max={256} value={parserMaxMb}
                onChange={setParserMaxMb} />
            </label>
          </div>
        </div>

        {parserProvider === "mineru-local" ? (
          <label className="v2-mc-field">
            <span className="v2-mc-label">MinerU 本地服务地址</span>
            <input
              type="url"
              className="v2-mc-input"
              value={mineruLocalUrl}
              onChange={(e) => setMineruLocalUrl(e.target.value)}
              placeholder="http://127.0.0.1:8000"
            />
          </label>
        ) : null}

        {parserProvider === "mineru-cloud" ? (
          <div className="v2-mc-grid-2">
            <label className="v2-mc-field">
              <span className="v2-mc-label">MinerU 云端 API Host</span>
              <input
                type="url"
                className="v2-mc-input"
                value={mineruApiHost}
                onChange={(e) => {
                  setMineruApiKey("");
                  setMineruApiHost(e.target.value);
                }}
                placeholder="https://mineru.net"
              />
            </label>
            <label className="v2-mc-field">
              <span className="v2-mc-label">MinerU API Key（仅存本机，跨服务需重新填写）</span>
              <input
                type="password"
                className="v2-mc-input"
                autoComplete="off"
                value={mineruApiKey}
                onChange={(e) => setMineruApiKey(e.target.value)}
                placeholder={
                  sameHost && settings?.document_parser.has_mineru_api_key
                    ? `已存 ${settings.document_parser.mineru_api_key_masked}；留空保持不变`
                    : "输入 MinerU Token"
                }
              />
            </label>
          </div>
        ) : null}
      </section>

      {error ? (
        <div className="v2-mc-banner err" role="alert">
          {error}
        </div>
      ) : null}

      <div className="v2-rag-footer">
        <button
          type="button"
          className="v2-btn-quiet"
          disabled={saving || resetting}
          onClick={() => setConfirmReset(true)}
        >
          {resetting ? en ? "Resetting…" : "重置中…" : en ? "Reset defaults" : "恢复默认设置"}
        </button>
        <button
          type="button"
          className="v2-mc-primary"
          disabled={saving || resetting || !dirty}
          onClick={() => void handleSave()}
        >
          {saving ? en ? "Saving…" : "保存并同步中…" : dirty ? en ? "Save retrieval settings" : "保存检索与分块设置" : en ? "Saved" : "已保存最新设置"}
        </button>
      </div>
    </div>
  );
}
