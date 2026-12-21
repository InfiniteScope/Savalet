/**
 * 设置 →「模型配置」栏目：
 * - 支持任意 OpenAI 兼容、Anthropic Messages、Google Gemini 协议的 LLM 与 Embedding 接入；
 * - API Key 仅保存在本机，前端只显示脱敏掩码；
 * - 强制要求「测试连接」通过后才允许保存并启用，未通过测试坚决拦截；
 * - 支持在已验证 LLM 中自由指定「简单问题模型 (Fast)」与「复杂场景模型 (Main)」用于智能路由；
 * - 严格零内联样式，完全兼容严格 CSP。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { ConfirmAction } from "./ActionMenu.tsx";
import { ModelDirectory, ServicePicker } from "./ModelDirectory.tsx";
import type { UiLanguage } from "../lib/theme.ts";
import { findService, sameService } from "../lib/model-services.ts";
import { composerModel } from "../lib/composer-choices.ts";
import {
  ApiError,
  clearRerankModel,
  deleteLlmModel,

  saveEmbeddingModel,
  saveLlmModel,
  saveRerankModel,
  testEmbeddingModel,
  testLlmModel,
  testRerankModel,
  updateModelRouting,
} from "../lib/api.ts";
import type {
  EmbeddingProtocol,
  EmbeddingTestResult,
  KnowledgePartitionInfo,
  LlmProtocol,
  LlmTestResult,
  ModelRegistrySnapshot,
  PublicLlmModel,
  RagSettingsSnapshot,
  RerankTestResult,
} from "../lib/types.ts";
import { RagSettingsPanel } from "./RagSettingsPanel.tsx";
import { EmbeddingStatusCard } from "./EmbeddingIndexStatus.tsx";
import { RecallTestPanel } from "./RecallTestPanel.tsx";
import { PlusIcon, TrashIcon } from "./icons.tsx";

export type ModelConfigSubTab = "llm" | "embedding" | "rerank" | "rag" | "recall";

export interface ModelConfigPanelProps {
  registry: ModelRegistrySnapshot | null;
  language: UiLanguage;
  onDiscardChanges: (leave: () => void) => void;
  onRegistryUpdated: (snapshot: ModelRegistrySnapshot) => void;
  partitions?: KnowledgePartitionInfo[];
  ragSettings?: RagSettingsSnapshot | null;
  onRagSettingsUpdated?: (next: RagSettingsSnapshot) => void;
  onPartitionUpdated?: () => Promise<void> | void;
  onOpenPartition?: ((id: string) => void) | undefined;
  subTab: ModelConfigSubTab;
  onSubTabChange: (next: ModelConfigSubTab) => void;
  initialRecallPartitionId?: string | null;
  onNotify?: (message: string) => void;
}


const PROTOCOL_LABEL: Record<LlmProtocol, string> = {
  openai: "OpenAI 兼容",
  anthropic: "Anthropic",
  gemini: "Google Gemini",
};

function formatApiError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    return err.detail || `${fallback}（HTTP ${err.status} · ${err.code}）`;
  }
  return err instanceof Error ? err.message : fallback;
}

export function ModelConfigPanel({
  registry,
  language,
  onDiscardChanges,
  onRegistryUpdated,
  partitions = [],
  ragSettings = null,
  onRagSettingsUpdated,
  onPartitionUpdated,
  onOpenPartition,
  subTab,
  onSubTabChange: setSubTab,
  initialRecallPartitionId = null,
  onNotify,
}: ModelConfigPanelProps) {
  // ---------- LLM 表单状态 ----------
  const [formOpen, setShowLlmForm] = useState<boolean | null>(null);
  const llmForm = useRef<HTMLDivElement>(null);
  const [editingModelId, setEditingModelId] = useState<string | null>(null);
  const [editingProviderId, setEditingProviderId] = useState<string | undefined>(undefined);
  const [providerName, setProviderName] = useState("");
  const [protocol, setProtocol] = useState<LlmProtocol>("openai");
  const [selectedUrl, setBaseUrl] = useState<string | null>(null);
  const baseUrl = selectedUrl ?? "";
  const [apiKey, setApiKey] = useState("");
  const [modelId, setModelId] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [capReasoning, setCapReasoning] = useState(true);
  const [capVision, setCapVision] = useState(false);
  const [capTools, setCapTools] = useState(true);



  const [testingLlm, setTestingLlm] = useState(false);
  const [llmTestResult, setLlmTestResult] = useState<LlmTestResult | null>(null);
  const [savingLlm, setSavingLlm] = useState(false);
  const [llmFormError, setLlmFormError] = useState<string | null>(null);
  const [routingBusy, setRoutingBusy] = useState(false);
  const [registryError, setRegistryError] = useState("");
  const [removing, setRemoving] = useState<PublicLlmModel | "rerank" | null>(null);

  // ---------- Embedding 表单状态 ----------
  const [embedProtocol, setEmbedProtocol] = useState<EmbeddingProtocol>(
    registry?.embedding.protocol ?? "openai",
  );
  const [embedProviderName, setEmbedProviderName] = useState(registry?.embedding.provider_name ?? "");
  const [selectedEmbedUrl, setEmbedBaseUrl] = useState<string | null>(registry?.embedding.base_url ?? null);
  const embedBaseUrl = selectedEmbedUrl ?? "";
  const [embedApiKey, setEmbedApiKey] = useState("");
  const [embedModelId, setEmbedModelId] = useState(registry?.embedding.model_id ?? "");
  const [embedDimensions, setEmbedDimensions] = useState(
    registry?.embedding.dimensions ? String(registry.embedding.dimensions) : "",
  );
  const [testingEmbed, setTestingEmbed] = useState(false);
  const [embedTestResult, setEmbedTestResult] = useState<EmbeddingTestResult | null>(null);
  const [savingEmbed, setSavingEmbed] = useState(false);
  const [embedFormError, setEmbedFormError] = useState<string | null>(null);

  // ---------- Rerank 重排表单状态 ----------
  const [rerankProviderName, setRerankProviderName] = useState(registry?.rerank?.provider_name ?? "");
  const [selectedRerankUrl, setRerankBaseUrl] = useState<string | null>(registry?.rerank?.base_url || null);
  const rerankBaseUrl = selectedRerankUrl ?? "";
  const [rerankApiKey, setRerankApiKey] = useState("");
  const [rerankModelId, setRerankModelId] = useState(
    registry?.rerank?.model_id || "",
  );
  const [testingRerank, setTestingRerank] = useState(false);
  const [rerankTestResult, setRerankTestResult] = useState<RerankTestResult | null>(null);
  const [savingRerank, setSavingRerank] = useState(false);
  const [rerankFormError, setRerankFormError] = useState<string | null>(null);
  // A connection test can finish after its model, service or key has changed.
  const revisions = useRef({ llm: 0, embed: 0, rerank: 0 });

  useEffect(() => {
    if (!registry) return;
    invalidateEmbedTest();
    setEmbedApiKey("");
    setEmbedProtocol(registry.embedding.protocol);
    setEmbedProviderName(registry.embedding.provider_name);
    setEmbedBaseUrl(registry.embedding.base_url);
    setEmbedModelId(registry.embedding.model_id);
    setEmbedDimensions(String(registry.embedding.dimensions || ""));
  }, [registry?.embedding.updated_at]);

  useEffect(() => {
    if (!registry?.rerank) return;
    invalidateRerankTest();
    setRerankApiKey("");
    setRerankProviderName(registry.rerank.provider_name);
    setRerankBaseUrl(registry.rerank.base_url || null);
    setRerankModelId(registry.rerank.model_id);
  }, [registry?.rerank?.updated_at]);

  const verifiedModels = useMemo(
    () => (registry?.llm_models ?? []).filter((m) => m.verified),
    [registry],
  );

  // A new library needs one working model before routing can be useful.
  const showLlmForm = formOpen ?? (registry != null && verifiedModels.length === 0);
  useEffect(() => {
    if (formOpen) llmForm.current?.scrollIntoView({ block: "nearest" });
  }, [formOpen, editingModelId]);

  // 修改任一核心连接字段时立即清除上次测试票据，强制重新测试后才能保存
  const invalidateLlmTest = () => {
    revisions.current.llm++;
    setTestingLlm(false);
    setLlmTestResult(null);
    setLlmFormError(null);
  };

  const invalidateEmbedTest = () => {
    revisions.current.embed++;
    setTestingEmbed(false);
    setEmbedTestResult(null);
    setEmbedFormError(null);
  };

  const invalidateRerankTest = () => {
    revisions.current.rerank++;
    setTestingRerank(false);
    setRerankTestResult(null);
    setRerankFormError(null);
  };

  const resetLlmForm = () => {
    setEditingModelId(null);
    setEditingProviderId(undefined);
    setProviderName("");
    setProtocol("openai");
    setBaseUrl(null);
    setApiKey("");
    setModelId("");
    setDisplayName("");
    setCapReasoning(true);
    setCapVision(false);
    setCapTools(true);
    invalidateLlmTest();
  };

  const openAddLlmForm = () => {
    resetLlmForm();
    setShowLlmForm(true);
  };

  const openEditLlmForm = (model: PublicLlmModel) => {
    setEditingModelId(model.id);
    setEditingProviderId(model.provider_id);
    setProviderName(model.provider_name);
    setProtocol(model.protocol);
    setBaseUrl(model.base_url);
    setApiKey(""); // 留空沿用本地已存密钥
    setModelId(model.model_id);
    setDisplayName(model.display_name);
    setCapReasoning(model.capabilities.reasoning);
    setCapVision(model.capabilities.vision);
    setCapTools(model.capabilities.tools);
    invalidateLlmTest();
    setShowLlmForm(true);
  };


  const handleTestLlm = async () => {
    const revision = ++revisions.current.llm;
    setTestingLlm(true);
    setLlmFormError(null);
    setLlmTestResult(null);
    try {
      const res = await testLlmModel({
        ...(editingProviderId ? { provider_id: editingProviderId } : {}),
        protocol,
        base_url: baseUrl.trim(),
        ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
        model_id: modelId.trim(),
      });
      if (revision !== revisions.current.llm) return;
      setLlmTestResult(res);
    } catch (err) {
      if (revision === revisions.current.llm) setLlmFormError(formatApiError(err, "模型连接测试异常"));
    } finally {
      if (revision === revisions.current.llm) setTestingLlm(false);
    }
  };

  const handleSaveLlm = async () => {
    if (!llmTestResult?.ok || !llmTestResult.test_token) {
      setLlmFormError("请先点击「测试连接」并确保测试通过后再保存。");
      return;
    }
    setSavingLlm(true);
    setLlmFormError(null);
    try {
      const res = await saveLlmModel({
        ...(editingModelId ? { id: editingModelId } : {}),
        ...(editingProviderId ? { provider_id: editingProviderId } : {}),
        provider_name: providerName.trim(),
        protocol,
        base_url: baseUrl.trim(),
        ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
        model_id: modelId.trim(),
        display_name: (displayName.trim() || modelId.trim()),
        capabilities: {
          reasoning: capReasoning,
          vision: capVision,
          tools: capTools,
        },
        test_token: llmTestResult.test_token,
      });
      onRegistryUpdated(res.registry);
      onNotify?.(`已验证并保存模型「${res.model.display_name}」`);
      setShowLlmForm(false);
      resetLlmForm();
    } catch (err) {
      invalidateLlmTest();
      setLlmFormError(formatApiError(err, "保存模型失败"));
    } finally {
      setSavingLlm(false);
    }
  };

  const handleDeleteLlm = async (model: PublicLlmModel) => {
    setRegistryError("");
    setRoutingBusy(true);
    try {
      const res = await deleteLlmModel(model.id);
      onRegistryUpdated(res.registry);
      if (model.id === editingModelId) {
        setShowLlmForm(false);
        resetLlmForm();
      }
      onNotify?.(`已移除模型「${model.display_name}」`);
    } catch (err) {
      setRegistryError(formatApiError(err, "删除模型失败"));
    } finally {
      setRoutingBusy(false);
    }
  };

  const handleUpdateRouting = async (patch: {
    smart_routing_enabled?: boolean;
    fast_model_id?: string | null;
    main_model_id?: string | null;
    default_model_id?: string;
  }) => {
    setRegistryError("");
    setRoutingBusy(true);
    try {
      const res = await updateModelRouting(patch);
      onRegistryUpdated(res.registry);
      onNotify?.("智能路由配置已生效");
    } catch (err) {
      setRegistryError(formatApiError(err, "更新智能路由失败"));
    } finally {
      setRoutingBusy(false);
    }
  };


  const localIndex = embedProtocol === "local_hash" || embedProtocol === "disabled";
  const requestedDimension = embedDimensions.trim() ? Number(embedDimensions) : undefined;
  const validDimension = requestedDimension === undefined ||
    (Number.isInteger(requestedDimension) && requestedDimension >= 1 && requestedDimension <= 8192);
  const embeddingInput = {
    protocol: embedProtocol, model_id: localIndex ? embedProtocol : embedModelId.trim(),
    ...(!localIndex ? { base_url: embedBaseUrl.trim() } : {}),
    ...(!localIndex && embedApiKey.trim() ? { api_key: embedApiKey.trim() } : {}),
    ...(requestedDimension && embedProtocol !== "disabled" ? { dimensions: requestedDimension } : {}),
  };
  const handleTestEmbedding = async () => {
    if (localIndex || !validDimension) return;
    const revision = ++revisions.current.embed;
    setTestingEmbed(true);
    setEmbedFormError(null);
    setEmbedTestResult(null);
    try {
      const res = await testEmbeddingModel(embeddingInput);
      if (revision !== revisions.current.embed) return;
      setEmbedTestResult(res);
      if (res.ok && res.dimensions > 0) {
        setEmbedDimensions(String(res.dimensions));
      }
    } catch (err) {
      if (revision === revisions.current.embed) setEmbedFormError(formatApiError(err, "Embedding 测试异常"));
    } finally {
      if (revision === revisions.current.embed) setTestingEmbed(false);
    }
  };

  const handleSaveEmbedding = async () => {
    if (!validDimension || (!localIndex && (!embedTestResult?.ok || !embedTestResult.test_token))) {
      setEmbedFormError("请检查维度并先测试向量连接。");
      return;
    }
    setSavingEmbed(true);
    setEmbedFormError(null);
    try {
      const res = await saveEmbeddingModel({
        ...embeddingInput,
        provider_name: embedProviderName.trim(),
        ...(embedTestResult?.test_token ? { test_token: embedTestResult.test_token } : {}),
      });
      onRegistryUpdated(res.registry);
      setEmbedApiKey("");
      setEmbedTestResult(null);
      onNotify?.(!res.applied ? "配置已保存，数据服务尚未确认。请重启 Savalet 后核对。"
        : res.embedding.protocol === "disabled" ? "已切换为仅关键词检索"
        : res.changed ? "向量配置已应用。旧索引保留，未自动重建。" : "向量配置已应用");
    } catch (err) {
      invalidateEmbedTest();
      setEmbedFormError(formatApiError(err, "保存 Embedding 失败"));
    } finally {
      setSavingEmbed(false);
    }
  };


  const handleTestRerank = async () => {
    const revision = ++revisions.current.rerank;
    setTestingRerank(true);
    setRerankFormError(null);
    setRerankTestResult(null);
    try {
      const res = await testRerankModel({
        base_url: rerankBaseUrl.trim(),
        ...(rerankApiKey.trim() ? { api_key: rerankApiKey.trim() } : {}),
        model_id: rerankModelId.trim(),
      });
      if (revision !== revisions.current.rerank) return;
      setRerankTestResult(res);
    } catch (err) {
      if (revision === revisions.current.rerank) setRerankFormError(formatApiError(err, "重排接口测试异常"));
    } finally {
      if (revision === revisions.current.rerank) setTestingRerank(false);
    }
  };

  const handleSaveRerank = async () => {
    if (!rerankTestResult?.ok || !rerankTestResult.test_token) {
      setRerankFormError("请先点击「1. 测试重排接口」并确保测试通过后再保存。");
      return;
    }
    setSavingRerank(true);
    setRerankFormError(null);
    try {
      const res = await saveRerankModel({
        enabled: true,
        provider_name: rerankProviderName.trim(),
        base_url: rerankBaseUrl.trim(),
        ...(rerankApiKey.trim() ? { api_key: rerankApiKey.trim() } : {}),
        model_id: rerankModelId.trim(),
        test_token: rerankTestResult.test_token,
      });
      onRegistryUpdated(res.registry);
      setRerankApiKey("");
      setRerankTestResult(null);
      onNotify?.(`已验证并启用重排模型「${res.rerank.model_id}」`);
    } catch (err) {
      invalidateRerankTest();
      setRerankFormError(formatApiError(err, "保存重排模型失败"));
    } finally {
      setSavingRerank(false);
    }
  };

  const handleToggleRerankEnabled = async (nextEnabled: boolean) => {
    setSavingRerank(true);
    setRerankFormError(null);
    try {
      const res = await saveRerankModel({ enabled: nextEnabled });
      onRegistryUpdated(res.registry);
      onNotify?.(nextEnabled ? "已启用重排模型" : "已暂停重排模型");
    } catch (err) {
      setRerankFormError(formatApiError(err, "切换重排状态失败"));
    } finally {
      setSavingRerank(false);
    }
  };

  const handleClearRerank = async () => {
    setSavingRerank(true);
    setRerankFormError(null);
    try {
      const res = await clearRerankModel();
      onRegistryUpdated(res.registry);
      setRerankApiKey("");
      invalidateRerankTest();
      onNotify?.("已清空重排模型配置");
    } catch (err) {
      setRerankFormError(formatApiError(err, "清空重排配置失败"));
    } finally {
      setSavingRerank(false);
    }
  };

  const routes = registry?.routing.smart_routing_enabled
    ? [["fast_model_id", "简单问答", registry.routing.fast_model_id], ["main_model_id", "复杂任务", registry.routing.main_model_id]] as const
    : [["default_model_id", "默认模型", composerModel(registry?.routing)]] as const;
  const editingProvider = registry?.providers.find(provider => provider.id === editingProviderId);
  const embeddingChanged = embedTestResult?.ok && (embedTestResult.changes_index ??
    (registry && (registry.embedding.model_id !== embedTestResult.model_id ||
      registry.embedding.dimensions !== embedTestResult.dimensions)));

  const editing = registry?.llm_models.find(model => model.id === editingModelId);
  const llmDirty = showLlmForm && (
    apiKey !== "" || providerName !== (editing?.provider_name ?? "") || protocol !== (editing?.protocol ?? "openai") ||
    baseUrl !== (editing?.base_url ?? "") || modelId !== (editing?.model_id ?? "") ||
    displayName !== (editing?.display_name ?? "") || capReasoning !== (editing?.capabilities.reasoning ?? true) ||
    capVision !== (editing?.capabilities.vision ?? false) || capTools !== (editing?.capabilities.tools ?? true)
  );
  const embedding = registry?.embedding;
  const embedDirty = embedding && (embedApiKey !== "" || embedProtocol !== embedding.protocol ||
    embedProviderName !== embedding.provider_name || embedBaseUrl !== (embedding.base_url ?? "") ||
    embedModelId !== embedding.model_id || embedDimensions !== String(embedding.dimensions || ""));
  const rerank = registry?.rerank;
  const rerankDirty = rerankApiKey !== "" || rerankProviderName !== (rerank?.provider_name ?? "") ||
    rerankBaseUrl !== (rerank?.base_url ?? "") || rerankModelId !== (rerank?.model_id ?? "");
  const busy = routingBusy || savingLlm || savingEmbed || savingRerank;
  const en = language === "en";
  const canSaveLlm = Boolean(llmTestResult?.ok && llmTestResult.test_token) && !savingLlm && !testingLlm;
  const canSaveEmbed =
    validDimension && (localIndex || Boolean(embedTestResult?.ok && embedTestResult.test_token)) &&
    !savingEmbed && !testingEmbed;
  const canSaveRerank =
    Boolean(rerankTestResult?.ok && rerankTestResult.test_token) && !savingRerank && !testingRerank;

  return (
    <div className="v2-mc-root" inert={busy}
      data-settings-draft={busy ? "saving" : llmDirty || embedDirty || rerankDirty ? "models" : undefined}>
      {removing && <ConfirmAction
        title={removing === "rerank"
          ? en ? "Remove the reranker?" : "移除重排模型？"
          : en ? `Remove “${removing.display_name}”?` : `移除「${removing.display_name}」？`}
        explanation={removing === "rerank"
          ? en ? "This removes the reranker settings and saved key. To keep the settings, pause reranking instead."
            : "将删除重排配置和已保存的密钥。若要保留配置，可关闭重排开关。"
          : en ? "This removes the model from routing. If no other model uses its provider, the saved provider key will also be removed."
            : "此模型将退出路由。若没有其他模型使用该服务商，还会删除服务商配置和密钥。"}
        cancel={en ? "Cancel" : "取消"}
        confirm={en ? "Remove" : "移除"}
        onCancel={() => setRemoving(null)}
        onConfirm={() => {
          setRemoving(null);
          if (removing === "rerank") void handleClearRerank();
          else void handleDeleteLlm(removing);
        }}
      />}
      <div className="v2-mc-subtabs" role="tablist" aria-label="模型配置与召回验证分类"
        onKeyDown={event => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
          const current = tabs.findIndex(tab => tab === document.activeElement);
          const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 :
            (current + tabs.length + (event.key === "ArrowRight" ? 1 : -1)) % tabs.length;
          tabs[next]?.focus();
          tabs[next]?.click();
        }}>
        {([
          ["llm", "大语言模型 (LLM)", "对话", verifiedModels.length],
          ["embedding", "向量模型", "向量", registry?.embedding.protocol === "disabled" ? "关闭" :
            registry?.embedding.dimensions ? `${registry.embedding.dimensions}d` : "未测"],
          ["rerank", "重排模型", "重排", registry?.rerank?.verified ? registry.rerank.enabled ? "已启" : "暂停" : "未配"],
          ["rag", "RAG 参数", "检索", `K=${ragSettings?.retrieval.top_k ?? "—"}`],
          ["recall", "召回测试", "测试", null],
        ] as const).map(([key, title, short, count]) => (
          <button key={key} type="button" role="tab" aria-label={title} title={title}
            tabIndex={subTab === key ? 0 : -1} aria-selected={subTab === key}
            className={subTab === key ? "v2-mc-subtab active" : "v2-mc-subtab"}
            onClick={() => setSubTab(key)}>
            <span className="mc-tab-title">{title}</span>
            <span className="mc-tab-short">{short}</span>
            {count !== null && <span className="v2-mc-subtab-badge">{count}</span>}
          </button>
        ))}
      </div>
      {(subTab === "rag" || subTab === "recall") && !ragSettings ? null : subTab === "llm" ? (
        <div className="v2-mc-pane">
          {registryError && <div className="v2-mc-banner err" role="alert">{registryError}</div>}
          {verifiedModels.length > 0 && <div className="v2-mc-card">
            <div className="v2-mc-card-head">
              <div>
                <div className="v2-mc-card-title">按任务选择模型</div>
                <div className="v2-mc-card-desc">
                  {registry?.routing.smart_routing_enabled
                    ? "按问题复杂度自动选择模型。手动选定模型后，将关闭自动选择。"
                    : "所有任务都使用默认模型。开启后可按任务复杂度自动选择。"}
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={Boolean(registry?.routing.smart_routing_enabled)}
                aria-label="开启按任务选择模型"
                className={registry?.routing.smart_routing_enabled ? "v2-switch on" : "v2-switch"}
                disabled={routingBusy}
                onClick={() =>
                  void handleUpdateRouting({
                    smart_routing_enabled: !registry?.routing.smart_routing_enabled,
                  })
                }
              >
                <span className="v2-switch-thumb" />
              </button>
            </div>

            <div className="v2-mc-route-grid">
              {routes.map(([field, title, value]) => (
                <label key={field} className="v2-mc-field">
                  <span className="v2-mc-label">{title}</span>
                  <select
                    className="v2-mc-select"
                    value={value ?? ""}
                    disabled={routingBusy}
                    onChange={event => void handleUpdateRouting({ [field]: event.target.value })}
                  >
                    {verifiedModels.map(model => (
                      <option key={model.id} value={model.id}>{model.provider_name} · {model.display_name}</option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
          </div>}

          {!showLlmForm && <div className="v2-mc-section-bar">
            <span className="v2-mc-section-title">
              {verifiedModels.length ? "已接入的模型（" + verifiedModels.length + "）" : "接入对话模型"}
            </span>
            <button type="button" className="v2-mc-primary-sm" onClick={openAddLlmForm}>
              <PlusIcon width={14} height={14} />
              <span>新增模型</span>
            </button>
          </div>}

          {showLlmForm ? (
            <div className="v2-mc-form-card" ref={llmForm}>
              <div className="v2-mc-form-head">
                <span className="v2-mc-card-title">
                  {editingModelId ? "编辑模型配置" : verifiedModels.length ? "添加模型" : "接入第一个对话模型"}
                </span>
                <button
                  type="button"
                  className="v2-btn-quiet"
                  onClick={() => {
                    const close = () => { setShowLlmForm(false); resetLlmForm(); };
                    if (llmDirty) onDiscardChanges(close);
                    else close();
                  }}
                >
                  收起
                </button>
              </div>

              {!verifiedModels.length && <p className="v2-mc-card-desc">
                先选服务商。使用云端模型时填入 API Key，使用本地模型时先启动服务。选好模型后测试连接并保存。
              </p>}
              <div className="v2-mc-grid-2">
                <ServicePicker kind="llm" protocol={protocol} baseUrl={selectedUrl} onSelect={p => {
                  if (p.protocol === "disabled" || p.protocol === "local_hash") return;
                  setApiKey("");
                  const stored = registry?.providers.find(v => v.protocol === p.protocol && v.base_url === p.base_url);
                  setEditingProviderId(stored?.id);
                  setProviderName(stored?.name || p.provider_name);
                  setProtocol(p.protocol);
                  setBaseUrl(p.base_url);
                  setModelId("");
                  setDisplayName("");
                  invalidateLlmTest();
                }}/>
              <label className="v2-mc-field">
                <span className="v2-mc-label">
                  API Key
                </span>
                <input
                  type="password"
                  className="v2-mc-input"
                  disabled={!baseUrl.trim()}
                  value={apiKey}
                  autoComplete="off"
                  onChange={(event) => {
                    setApiKey(event.target.value);
                    invalidateLlmTest();
                  }}
                  placeholder={
                    !baseUrl.trim() ? "请先选择服务商或填写服务地址" :
                    editingProvider?.has_api_key && editingProvider.protocol === protocol && sameService(editingProvider.base_url, baseUrl)
                      ? "留空沿用当前服务的密钥"
                      : "输入 API Key（本地服务可留空）"
                  }
                />
              </label>
              </div>
              {selectedUrl !== null && <>
              <details className="v2-provider-options" open={!findService("llm", baseUrl, protocol) || undefined}>
                <summary>连接设置 · {PROTOCOL_LABEL[protocol]}</summary>
              <div className="v2-mc-proto-row">
                <span className="v2-mc-label">接口协议格式</span>
                <div className="v2-seg-pills">
                  {(["openai", "anthropic", "gemini"] as LlmProtocol[]).map((p) => (
                    <button
                      key={p}
                      type="button"
                      className={protocol === p ? "v2-seg-pill active" : "v2-seg-pill"}
                      onClick={() => {
                        if (protocol === p) return;
                        setApiKey("");
                        setEditingProviderId(undefined); setModelId(""); setProtocol(p);
                        invalidateLlmTest();
                      }}
                    >
                      {PROTOCOL_LABEL[p]}
                    </button>
                  ))}
                </div>
              </div>

              <div className="v2-mc-grid-2">
                <label className="v2-mc-field">
                  <span className="v2-mc-label">提供商名称</span>
                  <input
                    type="text"
                    className="v2-mc-input"
                    value={providerName}
                    onChange={(event) => setProviderName(event.target.value)}
                    placeholder="用于区分不同服务"
                  />
                </label>

                <label className="v2-mc-field">
                  <span className="v2-mc-label">接口 Base URL</span>
                  <input
                    type="url"
                    className="v2-mc-input"
                    value={baseUrl}
                    onChange={(event) => {
                      setEditingProviderId(undefined); setApiKey("");
                      setBaseUrl(event.target.value);
                      invalidateLlmTest();
                    }}
                    placeholder="填写服务商提供的接口地址"
                  />
                </label>
              </div>
              </details>
              <ModelDirectory kind="llm" baseUrl={baseUrl} protocol={protocol} apiKey={apiKey} providerId={editingProviderId}
                hasKey={Boolean(editingProvider?.has_api_key && editingProvider.protocol === protocol && sameService(editingProvider.base_url, baseUrl))}
                value={modelId} onChange={id => {
                  if (displayName === modelId) setDisplayName("");
                  setModelId(id); invalidateLlmTest();
                }}/>
              <details className="v2-provider-options">
                <summary>显示名称与模型能力</summary>
                <label className="v2-mc-field">
                  <span className="v2-mc-label">展示名称</span>
                  <input
                    type="text"
                    className="v2-mc-input"
                    value={displayName}
                    onChange={(event) => setDisplayName(event.target.value)}
                    placeholder="默认使用模型 ID"
                  />
                </label>
              <div className="v2-mc-caps-row">
                <span className="v2-mc-label">模型能力标签</span>
                <label className="v2-mc-check">
                  <input
                    type="checkbox"
                    checked={capReasoning}
                    onChange={(event) => setCapReasoning(event.target.checked)}
                  />
                  <span>推理</span>
                </label>
                <label className="v2-mc-check">
                  <input
                    type="checkbox"
                    checked={capVision}
                    onChange={(event) => setCapVision(event.target.checked)}
                  />
                  <span>视觉</span>
                </label>
                <label className="v2-mc-check">
                  <input
                    type="checkbox"
                    checked={capTools}
                    onChange={(event) => setCapTools(event.target.checked)}
                  />
                  <span>工具调用</span>
                </label>
              </div>
              </details>
              </>}

              {llmTestResult ? (
                <div
                  className={
                    llmTestResult.ok ? "v2-mc-banner ok" : "v2-mc-banner err"
                  }
                  role="status"
                >
                  {llmTestResult.ok ? (
                    <>
                      <strong>连接测试通过</strong> · {llmTestResult.model}（{PROTOCOL_LABEL[llmTestResult.protocol]}）· 耗时{" "}
                      {llmTestResult.latency_ms}ms
                      {llmTestResult.preview ? ` · 响应：${llmTestResult.preview}` : ""}
                    </>
                  ) : (
                    <>
                      <strong>连接测试未通过，无法保存</strong>：
                      {llmTestResult.error_message || llmTestResult.error_code || "请求失败"}
                    </>
                  )}
                </div>
              ) : null}

              {llmFormError ? (
                <div className="v2-mc-banner err" role="alert">
                  {llmFormError}
                </div>
              ) : null}

              <div className="v2-mc-form-actions">
                <button
                  type="button"
                  className="v2-btn-quiet"
                  disabled={testingLlm || !baseUrl.trim() || !modelId.trim()}
                  onClick={() => void handleTestLlm()}
                >
                  {testingLlm ? "正在测试连通性…" : "1. 测试连接"}
                </button>
                <button
                  type="button"
                  className="v2-mc-primary"
                  disabled={!canSaveLlm}
                  title={canSaveLlm ? "保存并启用该模型" : "必须先通过连接测试才可保存"}
                  onClick={() => void handleSaveLlm()}
                >
                  {savingLlm ? "保存中…" : "2. 保存并启用模型"}
                </button>
              </div>
            </div>
          ) : null}

          <div className="v2-mc-list">
            {!registry?.llm_models.length ? (
              !showLlmForm && <div className="v2-mc-empty-box">
                添加并验证一个对话模型后，就可以在对话中提问。向量和重排模型可以稍后设置。
              </div>
            ) : (
              registry.llm_models.map((model) => {
                const provider = registry?.providers.find((p) => p.id === model.provider_id);
                const isFast = registry?.routing.fast_model_id === model.id;
                const isMain = registry?.routing.main_model_id === model.id;
                return (
                  <div key={model.id} className="v2-mc-model-item">
                    <div className="v2-mc-model-main">
                      <div className="v2-mc-model-top">
                        <span className="v2-mc-model-name">{model.display_name}</span>
                        <span className={`v2-mp-proto proto-${model.protocol}`}>
                          {PROTOCOL_LABEL[model.protocol]}
                        </span>
                        {!model.verified && <span className="v2-mc-status warn">需重新测试</span>}
                        {composerModel(registry.routing) === model.id && <span className="v2-mp-role-tag">默认</span>}
                        {registry.routing.smart_routing_enabled && (isFast || isMain) && (
                          <span className="v2-mp-role-tag">{isFast && isMain ? "双档" : isFast ? "简单" : "复杂"}</span>
                        )}
                      </div>
                      <div className="v2-mc-model-meta">
                        <span>{model.provider_name}</span>
                        {model.source === "env_default" && !model.last_tested_at && <span>来自配置</span>}
                        <span>·</span>
                        <code>{model.model_id}</code>
                        {provider?.api_key_masked ? (
                          <>
                            <span>·</span>
                            <span>Key {provider.api_key_masked}</span>
                          </>
                        ) : null}
                        {model.last_latency_ms ? (
                          <>
                            <span>·</span>
                            <span>实测 {model.last_latency_ms}ms</span>
                          </>
                        ) : null}
                      </div>
                    </div>
                    <div className="v2-mc-model-actions">
                      <button
                        type="button"
                        className="v2-btn-quiet"
                        onClick={() => llmDirty ? onDiscardChanges(() => openEditLlmForm(model)) : openEditLlmForm(model)}
                      >
                        编辑 / 重测
                      </button>
                      <button
                        type="button"
                        className="v2-icon-btn danger"
                        title="移除模型"
                        aria-label={`移除模型 ${model.display_name}`}
                        onClick={() => setRemoving(model)}
                      >
                        <TrashIcon width={14} height={14} />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      ) : subTab === "embedding" ? (
        <div className="v2-mc-pane">
          {registry && <EmbeddingStatusCard key={registry.embedding.updated_at}
            saved={registry.embedding} partitions={partitions} onOpenPartition={onOpenPartition} />}
          <fieldset className="v2-mc-form-card mc-embed-form" disabled={savingEmbed} aria-label="选择检索方式">
            <div className="v2-mc-grid-2">
              <ServicePicker kind="embedding" protocol={embedProtocol} baseUrl={selectedEmbedUrl} onSelect={p => {
                if (p.protocol === "anthropic") return;
                setEmbedApiKey(""); setEmbedProviderName(p.provider_name);
                setEmbedProtocol(p.protocol); setEmbedBaseUrl(p.base_url);
                setEmbedModelId(p.protocol === "local_hash" || p.protocol === "disabled" ? p.protocol : "");
                setEmbedDimensions(p.protocol === "local_hash" ? "256" : "");
                invalidateEmbedTest();
              }}/>
              {!localIndex && (
                <label className="v2-mc-field">
                  <span className="v2-mc-label">API Key</span>
                  <input
                    type="password"
                    className="v2-mc-input"
                    disabled={!embedBaseUrl.trim()}
                    value={embedApiKey}
                    autoComplete="off"
                    onChange={(event) => {
                      setEmbedApiKey(event.target.value);
                      invalidateEmbedTest();
                    }}
                    placeholder={
                      !embedBaseUrl.trim() ? "请先选择服务商或填写服务地址" :
                      registry?.embedding.has_api_key && embedProtocol === registry.embedding.protocol &&
                        sameService(registry.embedding.base_url, embedBaseUrl)
                        ? `留空沿用 ${registry.embedding.api_key_masked}`
                        : "输入 API Key（本地服务可留空）"
                    }
                  />
                </label>
              )}
            </div>
            {selectedEmbedUrl === null ? null : !localIndex ? (
              <>
                <details className="v2-provider-options" open={!findService("embedding", embedBaseUrl, embedProtocol) || undefined}>
                  <summary>连接设置与向量维度</summary>
                  <label className="v2-mc-field">
                    <span className="v2-mc-label">接口格式</span>
                    <select className="v2-mc-select" value={embedProtocol} onChange={e => {
                      setEmbedApiKey(""); setEmbedModelId(""); setEmbedDimensions("");
                      setEmbedProtocol(e.target.value === "gemini" ? "gemini" : "openai"); invalidateEmbedTest();
                    }}>
                      <option value="openai">OpenAI 兼容</option>
                      <option value="gemini">Google Gemini</option>
                    </select>
                  </label>
                <div className="v2-mc-grid-2">
                  <label className="v2-mc-field">
                    <span className="v2-mc-label">提供商名称</span>
                    <input
                      type="text"
                      className="v2-mc-input"
                      value={embedProviderName}
                      onChange={(event) => setEmbedProviderName(event.target.value)}
                      placeholder="用于区分不同服务"
                    />
                  </label>

                  <label className="v2-mc-field">
                    <span className="v2-mc-label">接口 Base URL</span>
                    <input
                      type="url"
                      className="v2-mc-input"
                      value={embedBaseUrl}
                      onChange={(event) => {
                        setEmbedApiKey("");
                        setEmbedBaseUrl(event.target.value);
                        invalidateEmbedTest();
                      }}
                      placeholder="填写服务商提供的接口地址"
                    />
                  </label>
                </div>
                  <label className="v2-mc-field">
                    <span className="v2-mc-label">向量维度（留空由测试自动探测）</span>
                    <input
                      type="number"
                      className="v2-mc-input"
                      min={1} max={8192} step={1} aria-invalid={!validDimension}
                      value={embedDimensions}
                      onChange={(event) => {
                        setEmbedDimensions(event.target.value);
                        invalidateEmbedTest();
                      }}
                      placeholder="自动探测"
                    />
                  </label>
                </details>
                <ModelDirectory kind="embedding" baseUrl={embedBaseUrl} protocol={embedProtocol === "gemini" ? "gemini" : "openai"}
                  apiKey={embedApiKey} hasKey={Boolean(registry?.embedding.has_api_key &&
                    registry.embedding.protocol === embedProtocol && sameService(registry.embedding.base_url, embedBaseUrl))}
                  value={embedModelId} onChange={id => {
                    setEmbedModelId(id); setEmbedDimensions(""); invalidateEmbedTest();
                  }}/>
              </>
            ) : (
              <div className="v2-mc-hint">
                {embedProtocol === "disabled"
                  ? "只按关键词检索，停止向量计算。保留现有索引，不调用向量服务。"
                  : `本机计算 ${requestedDimension ?? 256} 维哈希向量，适合词语相近的资料。无需下载模型，也不访问外部服务。`}
              </div>
            )}
            {!validDimension && <div className="v2-mc-banner err" role="alert">维度请输入 1 至 8192 的整数，或留空自动探测。</div>}
            {embedTestResult ? (
              <div
                className={embedTestResult.ok ? "v2-mc-banner ok" : "v2-mc-banner err"}
                role="status"
              >
                {embedTestResult.ok ? (
                  <>
                    <strong>向量测试通过</strong> · {embedTestResult.model_id} · 实测维度{" "}
                    <strong>{embedTestResult.dimensions} 维</strong> · 耗时 {embedTestResult.latency_ms}ms
                  </>
                ) : (
                  <>
                    <strong>向量测试未通过，无法保存</strong>：
                    {embedTestResult.error_message || embedTestResult.error_code || "请求失败"}
                  </>
                )}
              </div>
            ) : null}

            {embeddingChanged && (
              <div className="v2-mc-banner warn" role="note">
                新旧模型的向量不能混用。切换后，未匹配的资料仍可按关键词查找，可按分区手动重建索引。
              </div>
            )}
            {embedFormError ? (
              <div className="v2-mc-banner err" role="alert">
                {embedFormError}
              </div>
            ) : null}

            <div className="v2-mc-form-actions">
              {!localIndex && (
                <button type="button" className="v2-btn-quiet"
                  disabled={!validDimension || testingEmbed || !embedBaseUrl.trim() || !embedModelId.trim()}
                  onClick={() => void handleTestEmbedding()}>
                  {testingEmbed ? "正在测试…" : "1. 测试向量连接"}
                </button>
              )}
              <button type="button" className="v2-mc-primary" disabled={!canSaveEmbed}
                onClick={() => void handleSaveEmbedding()}>
                {savingEmbed ? "保存中…" : embedProtocol === "disabled" ? "应用仅关键词检索"
                  : embedProtocol === "local_hash" ? "应用本地哈希" : "2. 保存并应用"}
              </button>
            </div>
          </fieldset>
        </div>
      ) : subTab === "rerank" ? (
        <div className="v2-mc-pane">
          <div className="v2-mc-card">
            <div className="v2-mc-card-head">
              <div>
                <div className="v2-mc-card-title">当前重排模型（Rerank）</div>
                <div className="v2-mc-card-desc">
                  让模型按问题与资料的相关性重新排序。服务超时或出错时，保留原始顺序。
                </div>
              </div>
              <div className="v2-btn-row">
                {registry?.rerank?.verified ? (
                  <>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={Boolean(registry.rerank.enabled)}
                      aria-label="启用或暂停重排模型"
                      className={registry.rerank.enabled ? "v2-switch on" : "v2-switch"}
                      disabled={savingRerank}
                      onClick={() => {
                        const change = () => void handleToggleRerankEnabled(!registry.rerank?.enabled);
                        if (rerankDirty) onDiscardChanges(change);
                        else change();
                      }}
                    >
                      <span className="v2-switch-thumb" />
                    </button>
                    <button
                      type="button"
                      className="v2-btn-quiet"
                      disabled={savingRerank}
                      onClick={() => setRemoving("rerank")}
                    >
                      移除
                    </button>
                  </>
                ) : (
                  <span className="v2-mc-status warn">未配置</span>
                )}
              </div>
            </div>
            {registry?.rerank?.verified ? (
              <div className="v2-mc-embed-summary">
                <span>提供商：{registry.rerank.provider_name || "自定义"}</span>
                <span>·</span>
                <span>模型：{registry.rerank.model_id}</span>
                <span>·</span>
                <span>状态：{registry.rerank.enabled ? "已启用" : "已暂停"}</span>
                {registry.rerank.api_key_masked ? (
                  <>
                    <span>·</span>
                    <span>Key {registry.rerank.api_key_masked}</span>
                  </>
                ) : null}
                {registry.rerank.last_latency_ms ? (
                  <>
                    <span>·</span>
                    <span>实测 {registry.rerank.last_latency_ms}ms</span>
                  </>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="v2-mc-form-card">
            <div className="v2-mc-grid-2">
              <ServicePicker kind="rerank" baseUrl={selectedRerankUrl} protocol="openai" onSelect={p => {
                setRerankApiKey(""); setRerankProviderName(p.provider_name);
                setRerankBaseUrl(p.base_url); setRerankModelId(""); invalidateRerankTest();
              }}/>
              <label className="v2-mc-field">
                <span className="v2-mc-label">API Key</span>
                <input
                  type="password"
                  className="v2-mc-input"
                  autoComplete="off"
                  disabled={!rerankBaseUrl.trim()}
                  value={rerankApiKey}
                  onChange={(e) => {
                    setRerankApiKey(e.target.value);
                    invalidateRerankTest();
                  }}
                  placeholder={
                    !rerankBaseUrl.trim() ? "请先选择服务商或填写服务地址" :
                    registry?.rerank?.has_api_key && sameService(registry.rerank.base_url, rerankBaseUrl)
                      ? `留空沿用 ${registry.rerank.api_key_masked}`
                      : "输入重排服务 API Key"
                  }
                />
              </label>
            </div>
            {selectedRerankUrl !== null && <>
            <details className="v2-provider-options" open={!findService("rerank", rerankBaseUrl, "openai") || undefined}>
              <summary>重排服务设置</summary>
            <div className="v2-mc-grid-2">
              <label className="v2-mc-field">
                <span className="v2-mc-label">提供商名称</span>
                <input
                  type="text"
                  className="v2-mc-input"
                  value={rerankProviderName}
                  onChange={(e) => setRerankProviderName(e.target.value)}
                  placeholder="用于区分不同服务"
                />
              </label>

              <label className="v2-mc-field">
                <span className="v2-mc-label">重排接口 Base URL（自动拼接 /rerank）</span>
                <input
                  type="url"
                  className="v2-mc-input"
                  value={rerankBaseUrl}
                  onChange={(e) => {
                    setRerankApiKey("");
                    setRerankBaseUrl(e.target.value);
                    invalidateRerankTest();
                  }}
                  placeholder="填写服务商提供的接口地址"
                />
              </label>
            </div>
            </details>
            <ModelDirectory kind="rerank" baseUrl={rerankBaseUrl} protocol="openai" apiKey={rerankApiKey}
              hasKey={Boolean(registry?.rerank?.has_api_key && sameService(registry.rerank.base_url, rerankBaseUrl))}
              value={rerankModelId} onChange={id => { setRerankModelId(id); invalidateRerankTest(); }}/>
            </>}

            {rerankTestResult ? (
              <div
                className={rerankTestResult.ok ? "v2-mc-banner ok" : "v2-mc-banner err"}
                role="status"
              >
                {rerankTestResult.ok ? (
                  <>
                    <strong>重排测试通过</strong> · {rerankTestResult.model_id} · 耗时{" "}
                    {rerankTestResult.latency_ms}ms
                    {typeof rerankTestResult.top_score === "number"
                      ? ` · 最高相关度 ${rerankTestResult.top_score.toFixed(3)}`
                      : ""}
                  </>
                ) : (
                  <>
                    <strong>重排测试未通过，无法保存</strong>：
                    {rerankTestResult.error_message || rerankTestResult.error_code || "请求失败"}
                  </>
                )}
              </div>
            ) : null}

            {rerankFormError ? (
              <div className="v2-mc-banner err" role="alert">
                {rerankFormError}
              </div>
            ) : null}

            <div className="v2-mc-form-actions">
              <button
                type="button"
                className="v2-btn-quiet"
                disabled={testingRerank || !rerankBaseUrl.trim() || !rerankModelId.trim()}
                onClick={() => void handleTestRerank()}
              >
                {testingRerank ? "正在测试重排接口…" : "1. 测试重排接口"}
              </button>
              <button
                type="button"
                className="v2-mc-primary"
                disabled={!canSaveRerank}
                title={canSaveRerank ? "保存并启用该重排模型" : "必须先通过重排连通测试才可保存"}
                onClick={() => void handleSaveRerank()}
              >
                {savingRerank ? "保存中…" : "2. 保存并启用重排"}
              </button>
            </div>
          </div>
        </div>
      ) : subTab === "rag" ? (
        <div className="v2-mc-pane">
          <RagSettingsPanel
            language={language}
            settings={ragSettings}
            modelRegistry={registry}
            onSettingsUpdated={(next) => onRagSettingsUpdated?.(next)}
            onOpenRecallTest={() => setSubTab("recall")}
            onOpenRerankConfig={() => setSubTab("rerank")}
            {...(onNotify ? { onNotify } : {})}
          />
        </div>
      ) : (
        <div className="v2-mc-pane">
          <RecallTestPanel
            partitions={partitions}
            ragSettings={ragSettings}
            modelRegistry={registry}
            initialPartitionId={initialRecallPartitionId}
            onOpenRagParams={() => setSubTab("rag")}
            {...(onRagSettingsUpdated ? { onRagSettingsUpdated } : {})}
            {...(onPartitionUpdated ? { onPartitionUpdated } : {})}
            {...(onNotify ? { onNotify } : {})}
          />
        </div>
      )}
    </div>
  );
}
