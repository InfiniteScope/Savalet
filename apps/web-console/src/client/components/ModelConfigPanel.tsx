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
import { BackgroundModelSlots } from "./BackgroundModelSlots.tsx";
import { ModelDirectory, ServicePicker } from "./ModelDirectory.tsx";
import type { UiLanguage } from "../lib/theme.ts";
import { findService, modelDiagnostic, modelError, providerKeyHint, providerLabel, sameEmbeddingTarget, sameService, verifiedRevision } from "../lib/model-services.ts";
import { composerModel } from "../lib/composer-choices.ts";
import {
  ApiError,
  clearRerankModel,
  deleteLlmModel,
  fetchModelRegistry,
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
  localOwner: boolean;
  language: UiLanguage;
  onDiscardChanges: (leave: () => void) => void;
  onRegistryUpdated: (snapshot: ModelRegistrySnapshot) => void;
  partitions?: KnowledgePartitionInfo[];
  ragSettings?: RagSettingsSnapshot | null;
  onRagSettingsUpdated?: (next: RagSettingsSnapshot) => void;
  onPartitionUpdated?: () => Promise<void> | void;
  onOpenPartition?: ((id: string) => void) | undefined;
  subTab: ModelConfigSubTab;
  startAdding?: boolean;
  onSubTabChange: (next: ModelConfigSubTab) => void;
  initialRecallPartitionId?: string | null;
  onNotify?: (message: string) => void;
}

export function ModelConfigPanel({
  registry,
  localOwner,
  language,
  onDiscardChanges,
  onRegistryUpdated,
  partitions = [],
  ragSettings = null,
  onRagSettingsUpdated,
  onPartitionUpdated,
  onOpenPartition,
  subTab,
  startAdding = false,
  onSubTabChange: setSubTab,
  initialRecallPartitionId = null,
  onNotify,
}: ModelConfigPanelProps) {
  const en = language === "en";
  const tr = (zh: string, english: string) => en ? english : zh;
  const protocolLabels: Record<LlmProtocol, string> = {
    openai: tr("OpenAI 兼容", "OpenAI-compatible"),
    anthropic: "Anthropic",
    gemini: "Google Gemini",
  };

  // ---------- LLM 表单状态 ----------
  const [formOpen, setShowLlmForm] = useState<boolean | null>(startAdding ? true : null);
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
  const [markWeights, setMarkWeights] = useState(false);
  const [embedConflict, setEmbedConflict] = useState(false);
  const [reloadPhase, setReloadPhase] = useState<"confirm" | "loading">();
  const refreshingEmbed = reloadPhase === "loading";
  const embedActions = useRef<HTMLDivElement>(null);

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

  function restoreEmbedding(saved: ModelRegistrySnapshot["embedding"]) {
    invalidateEmbedTest();
    setMarkWeights(false);
    setEmbedApiKey("");
    setEmbedProtocol(saved.protocol);
    setEmbedProviderName(saved.provider_name);
    setEmbedBaseUrl(saved.base_url);
    setEmbedModelId(saved.model_id);
    setEmbedDimensions(String(saved.dimensions || ""));
  }

  useEffect(() => {
    if (registry) restoreEmbedding(registry.embedding);
    return () => { revisions.current.embed++; };
  }, [registry?.embedding.updated_at, registry?.embedding.weights_revision]);

  useEffect(() => {
    if (!localOwner && markWeights) {
      setMarkWeights(false);
      invalidateEmbedTest();
    } else if (markWeights) {
      embedActions.current?.scrollIntoView({ block: "nearest" });
    }
  }, [localOwner, markWeights, embedTestResult, embedFormError]);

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
    setEmbedConflict(false);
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
      if (revision === revisions.current.llm) setLlmFormError(modelError(en, err, tr("模型连接测试异常", "Could not test the connection.")));
    } finally {
      if (revision === revisions.current.llm) setTestingLlm(false);
    }
  };

  const handleSaveLlm = async () => {
    if (!llmTestResult?.ok || !llmTestResult.test_token) {
      setLlmFormError(tr("请先点击「测试连接」并确保测试通过后再保存。", "Test the connection successfully before saving."));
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
      onNotify?.(tr(`已验证并保存模型「${res.model.display_name}」`, `Verified and saved “${res.model.display_name}”`));
      setShowLlmForm(false);
      resetLlmForm();
    } catch (err) {
      invalidateLlmTest();
      setLlmFormError(modelError(en, err, tr("保存模型失败", "Could not save the model. Test again and retry.")));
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
      onNotify?.(tr(`已移除模型「${model.display_name}」`, `Removed “${model.display_name}”`));
    } catch (err) {
      setRegistryError(modelError(en, err, tr("删除模型失败", "Could not remove the model.")));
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
      onNotify?.(tr("智能路由配置已生效", "Model routing updated"));
    } catch (err) {
      setRegistryError(modelError(en, err, tr("更新智能路由失败", "Could not update model routing.")));
    } finally {
      setRoutingBusy(false);
    }
  };


  const localIndex = embedProtocol === "local_hash" || embedProtocol === "disabled";
  const requestedDimension = embedDimensions.trim() ? Number(embedDimensions) : undefined;
  const validDimension = requestedDimension === undefined ||
    (Number.isInteger(requestedDimension) && requestedDimension >= 1 && requestedDimension <= 8192);
  const embedding = registry?.embedding;
  const canMarkWeights = !!embedding && localOwner && sameEmbeddingTarget(embedding,
    { protocol: embedProtocol, base_url: embedBaseUrl, model_id: embedModelId });
  const changingWeights = canMarkWeights && markWeights;
  const testedRevision = changingWeights && embedding && embedTestResult ? verifiedRevision(embedding, embedTestResult) : undefined;
  const embeddingInput = {
    protocol: embedProtocol, model_id: localIndex ? embedProtocol : embedModelId.trim(),
    ...(!localIndex ? { base_url: embedBaseUrl.trim() } : {}),
    ...(!localIndex && embedApiKey.trim() ? { api_key: embedApiKey.trim() } : {}),
    ...(requestedDimension && embedProtocol !== "disabled" ? { dimensions: requestedDimension } : {}),
    ...(changingWeights ? { mark_weights_changed: true as const, expected_weights_revision: embedding?.weights_revision ?? null } : {}),
  };
  const staleEmbedding = () => {
    invalidateEmbedTest();
    setEmbedConflict(true);
    setEmbedFormError(tr("向量设置已变化或测试已过期。请刷新设置后重新测试。", "These settings changed or the test expired. Refresh and test again."));
  };
  const reportEmbedError = (error: unknown, fallback: string) => {
    if (error instanceof ApiError && error.code === "EMBEDDING_TEST_STALE") return staleEmbedding();
    invalidateEmbedTest();
    setEmbedFormError(modelError(en, error, fallback));
  };
  const reloadEmbedding = async () => {
    if (refreshingEmbed) return;
    const revision = ++revisions.current.embed;
    setReloadPhase("loading");
    try {
      const next = await fetchModelRegistry();
      if (revision !== revisions.current.embed) return;
      restoreEmbedding(next.embedding);
      onRegistryUpdated(next);
    } catch {
      if (revision === revisions.current.embed) setEmbedFormError(tr("刷新失败。修改仍保留，请重试。", "Refresh failed. Your edits are still here. Try again."));
    } finally {
      setReloadPhase(undefined);
    }
  };
  const handleTestEmbedding = async () => {
    if (localIndex || !validDimension || testingEmbed || savingEmbed || refreshingEmbed) return;
    const revision = ++revisions.current.embed;
    setTestingEmbed(true);
    setEmbedConflict(false);
    setEmbedFormError(null);
    setEmbedTestResult(null);
    try {
      const res = await testEmbeddingModel(embeddingInput);
      if (revision !== revisions.current.embed) return;
      if (res.ok && changingWeights && (!embedding || !verifiedRevision(embedding, res))) {
        setEmbedFormError(tr("服务未确认新的权重版本。请更新本机服务后重新测试。", "The service did not confirm a new revision. Update the local service and test again."));
        return;
      }
      setEmbedTestResult(res);
      if (res.ok && res.dimensions > 0) {
        setEmbedDimensions(String(res.dimensions));
      }
    } catch (err) {
      if (revision === revisions.current.embed) reportEmbedError(err, tr("Embedding 测试异常", "Could not test the embedding model."));
    } finally {
      if (revision === revisions.current.embed) setTestingEmbed(false);
    }
  };

  const handleSaveEmbedding = async () => {
    if (!canSaveEmbed) {
      setEmbedFormError(tr("请检查维度并先测试向量连接。", "Check the dimensions and test the embedding model before saving."));
      return;
    }
    setSavingEmbed(true);
    setEmbedFormError(null);
    try {
      const res = await saveEmbeddingModel({
        ...embeddingInput,
        provider_name: embedProviderName.trim(),
        ...(embedTestResult?.test_token ? { test_token: embedTestResult.test_token } : {}),
        ...(testedRevision ? { weights_revision: testedRevision } : {}),
      });
      if (testedRevision && (res.embedding.weights_revision !== testedRevision || res.registry.embedding.weights_revision !== testedRevision)) {
        return staleEmbedding();
      }
      onRegistryUpdated(res.registry);
      setMarkWeights(false);
      setEmbedApiKey("");
      setEmbedTestResult(null);
      onNotify?.(!res.applied ? tr("配置已保存，数据服务尚未确认。请重启 Savalet 后核对。", "Settings saved. Restart Savalet to check whether the data service applied them.")
        : testedRevision ? tr("权重变更已标记。请按需手动重建分区索引。", "New revision saved. Rebuild affected partitions manually as needed.")
        : res.embedding.protocol === "disabled" ? tr("已切换为仅关键词检索", "Switched to keyword search only")
        : res.changed ? tr("向量配置已应用。旧索引保留，未自动重建。", "Embedding settings applied. The existing index is unchanged. Rebuild it manually if needed.") : tr("向量配置已应用", "Embedding settings applied"));
    } catch (err) {
      reportEmbedError(err, tr("保存 Embedding 失败", "Could not save the embedding settings."));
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
      if (revision === revisions.current.rerank) setRerankFormError(modelError(en, err, tr("重排接口测试异常", "Could not test the reranker.")));
    } finally {
      if (revision === revisions.current.rerank) setTestingRerank(false);
    }
  };

  const handleSaveRerank = async () => {
    if (!rerankTestResult?.ok || !rerankTestResult.test_token) {
      setRerankFormError(tr("请先点击「1. 测试重排接口」并确保测试通过后再保存。", "Test the reranker successfully before saving."));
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
      onNotify?.(tr(`已验证并启用重排模型「${res.rerank.model_id}」`, `Verified and enabled reranker “${res.rerank.model_id}”`));
    } catch (err) {
      invalidateRerankTest();
      setRerankFormError(modelError(en, err, tr("保存重排模型失败", "Could not save the reranker. Test again and retry.")));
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
      onNotify?.(nextEnabled ? tr("已启用重排模型", "Reranker enabled") : tr("已暂停重排模型", "Reranker paused"));
    } catch (err) {
      setRerankFormError(modelError(en, err, tr("切换重排状态失败", "Could not change the reranker status.")));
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
      onNotify?.(tr("已清空重排模型配置", "Reranker settings removed"));
    } catch (err) {
      setRerankFormError(modelError(en, err, tr("清空重排配置失败", "Could not remove the reranker settings.")));
    } finally {
      setSavingRerank(false);
    }
  };

  const routes = registry?.routing.smart_routing_enabled
    ? [["fast_model_id", tr("简单问答", "Simple questions"), registry.routing.fast_model_id], ["main_model_id", tr("复杂任务", "Complex tasks"), registry.routing.main_model_id]] as const
    : [["default_model_id", tr("默认模型", "Default model"), composerModel(registry?.routing)]] as const;
  const editingProvider = registry?.providers.find(provider => provider.id === editingProviderId);
  const keyHint = providerKeyHint(baseUrl, protocol, en);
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
  const embedDirty = embedding && (changingWeights || embedApiKey !== "" || embedProtocol !== embedding.protocol ||
    embedProviderName !== embedding.provider_name || embedBaseUrl !== (embedding.base_url ?? "") ||
    embedModelId !== embedding.model_id || embedDimensions !== String(embedding.dimensions || ""));
  const rerank = registry?.rerank;
  const rerankDirty = rerankApiKey !== "" || rerankProviderName !== (rerank?.provider_name ?? "") ||
    rerankBaseUrl !== (rerank?.base_url ?? "") || rerankModelId !== (rerank?.model_id ?? "");
  const busy = routingBusy || savingLlm || savingEmbed || savingRerank;
  const canSaveLlm = Boolean(llmTestResult?.ok && llmTestResult.test_token) && !savingLlm && !testingLlm;
  const canSaveEmbed =
    validDimension && (localIndex || Boolean(embedTestResult?.ok && embedTestResult.test_token)) &&
    (!changingWeights || Boolean(testedRevision)) && !savingEmbed && !testingEmbed && !refreshingEmbed;
  const canSaveRerank =
    Boolean(rerankTestResult?.ok && rerankTestResult.test_token) && !savingRerank && !testingRerank;

  return (
    <div className="v2-mc-root" inert={busy || refreshingEmbed}
      data-settings-draft={busy ? "saving" : llmDirty || embedDirty || rerankDirty ? "models" : undefined}>
      {reloadPhase === "confirm" && <ConfirmAction
        title={tr("刷新向量设置？", "Refresh embedding settings?")}
        explanation={tr("刷新成功后将放弃本页的向量设置草稿，恢复为最近保存的配置。", "After a successful refresh, the last saved embedding settings will replace these unsaved edits.")}
        cancel={tr("取消", "Cancel")} confirm={tr("刷新", "Refresh")} destructive={false}
        onCancel={() => setReloadPhase(undefined)} onConfirm={() => void reloadEmbedding()}
      />}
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
      <div className="v2-mc-subtabs" role="tablist" aria-label={tr("模型配置与召回验证分类", "Model and retrieval settings")}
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
          ["llm", tr("大语言模型 (LLM)", "Chat models"), tr("对话", "Chat"), verifiedModels.length],
          ["embedding", tr("向量模型", "Embeddings"), tr("向量", "Embed"), registry?.embedding.protocol === "disabled" ? tr("关闭", "Off") :
            registry?.embedding.dimensions ? `${registry.embedding.dimensions}d` : tr("未测", "Untested")],
          ["rerank", tr("重排模型", "Reranker"), tr("重排", "Rerank"), registry?.rerank?.verified ? registry.rerank.enabled ? tr("已启", "On") : tr("暂停", "Paused") : tr("未配", "Unset")],
          ["rag", tr("RAG 参数", "RAG settings"), tr("检索", "RAG"), `K=${ragSettings?.retrieval.top_k ?? "—"}`],
          ["recall", tr("召回测试", "Recall test"), tr("测试", "Test"), null],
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
                <div className="v2-mc-card-title">{tr("按任务选择模型", "Select models by task")}</div>
                <div className="v2-mc-card-desc">
                  {registry?.routing.smart_routing_enabled
                    ? tr("按问题复杂度自动选择模型。手动选定模型后，将关闭自动选择。", "Savalet chooses a model based on task complexity. Picking a model manually turns off automatic selection.")
                    : tr("对话使用默认模型。开启后可按问题复杂度自动选择。", "Chats use the default model. Turn this on to select by complexity.")}
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={Boolean(registry?.routing.smart_routing_enabled)}
                aria-label={tr("开启按任务选择模型", "Select models by task")}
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
                      <option key={model.id} value={model.id}>{providerLabel(model.provider_name, en)} · {model.display_name}</option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
          </div>}

          {registry && <BackgroundModelSlots registry={registry} localOwner={localOwner} en={en}
            onRegistryUpdated={onRegistryUpdated} onBusy={setRoutingBusy} onNotify={onNotify} />}
          {!showLlmForm && <div className="v2-mc-section-bar">
            <span className="v2-mc-section-title">
              {verifiedModels.length ? tr(`已接入的模型（${verifiedModels.length}）`, `Connected models (${verifiedModels.length})`) : tr("接入对话模型", "Connect a chat model")}
            </span>
            <button type="button" className="v2-mc-primary-sm" onClick={openAddLlmForm}>
              <PlusIcon width={14} height={14} />
              <span>{tr("新增模型", "Add model")}</span>
            </button>
          </div>}

          {showLlmForm ? (
            <div className="v2-mc-form-card" ref={llmForm}>
              <div className="v2-mc-form-head">
                <span className="v2-mc-card-title">
                  {editingModelId ? tr("编辑模型配置", "Edit model") : verifiedModels.length ? tr("添加模型", "Add model") : tr("接入第一个对话模型", "Connect your first chat model")}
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
                  {tr("收起", "Collapse")}
                </button>
              </div>

              {!verifiedModels.length && <p className="v2-mc-card-desc">
                {tr("先选服务商。使用云端模型时填入 API Key，使用本地模型时先启动服务。选好模型后测试连接并保存。", "Choose a provider. Enter an API key for a cloud model or start the local service. Select a model, test the connection and save.")}
              </p>}
              <div className="v2-mc-grid-2">
                <ServicePicker en={en} kind="llm" protocol={protocol} baseUrl={selectedUrl} onSelect={p => {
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
                  aria-describedby={keyHint ? "llm-key-help" : undefined}
                  autoComplete="off"
                  onChange={(event) => {
                    setApiKey(event.target.value);
                    invalidateLlmTest();
                  }}
                  placeholder={
                    !baseUrl.trim() ? tr("请先选择服务商或填写服务地址", "Choose a provider or enter a URL first") :
                    editingProvider?.has_api_key && editingProvider.protocol === protocol && sameService(editingProvider.base_url, baseUrl)
                      ? tr("留空沿用当前服务的密钥", "Leave blank to keep the saved key")
                      : tr("输入 API Key（本地服务可留空）", "API key (optional for local services)")
                  }
                />
              </label>
              </div>
              {selectedUrl !== null && <>
              {keyHint && <p className="v2-mc-card-desc" id="llm-key-help">{keyHint}</p>}
              <details className="v2-provider-options" open={!findService("llm", baseUrl, protocol) || undefined}>
                <summary>{tr("连接设置", "Connection settings")} · {protocolLabels[protocol]}</summary>
              <div className="v2-mc-proto-row">
                <span className="v2-mc-label">{tr("接口协议格式", "Protocol")}</span>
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
                      {protocolLabels[p]}
                    </button>
                  ))}
                </div>
              </div>

              <div className="v2-mc-grid-2">
                <label className="v2-mc-field">
                  <span className="v2-mc-label">{tr("提供商名称", "Provider name")}</span>
                  <input
                    type="text"
                    className="v2-mc-input"
                    value={providerLabel(providerName, en)}
                    onChange={(event) => setProviderName(event.target.value)}
                    placeholder={tr("用于区分不同服务", "Name this service")}
                  />
                </label>

                <label className="v2-mc-field">
                  <span className="v2-mc-label">{tr("接口 Base URL", "Base URL")}</span>
                  <input
                    type="url"
                    className="v2-mc-input"
                    value={baseUrl}
                    onChange={(event) => {
                      setEditingProviderId(undefined); setApiKey("");
                      setBaseUrl(event.target.value);
                      invalidateLlmTest();
                    }}
                    placeholder={tr("填写服务商提供的接口地址", "Enter the provider’s API URL")}
                  />
                </label>
              </div>
              </details>
              <ModelDirectory en={en} kind="llm" baseUrl={baseUrl} protocol={protocol} apiKey={apiKey} providerId={editingProviderId}
                hasKey={Boolean(editingProvider?.has_api_key && editingProvider.protocol === protocol && sameService(editingProvider.base_url, baseUrl))}
                value={modelId} onChange={id => {
                  if (displayName === modelId) setDisplayName("");
                  setModelId(id); invalidateLlmTest();
                }}/>
              <details className="v2-provider-options">
                <summary>{tr("显示名称与模型能力", "Display name and capabilities")}</summary>
                <label className="v2-mc-field">
                  <span className="v2-mc-label">{tr("展示名称", "Display name")}</span>
                  <input
                    type="text"
                    className="v2-mc-input"
                    value={displayName}
                    onChange={(event) => setDisplayName(event.target.value)}
                    placeholder={tr("默认使用模型 ID", "Defaults to the model ID")}
                  />
                </label>
              <div className="v2-mc-caps-row">
                <span className="v2-mc-label">{tr("模型能力标签", "Capabilities")}</span>
                <label className="v2-mc-check">
                  <input
                    type="checkbox"
                    checked={capReasoning}
                    onChange={(event) => setCapReasoning(event.target.checked)}
                  />
                  <span>{tr("推理", "Reasoning")}</span>
                </label>
                <label className="v2-mc-check">
                  <input
                    type="checkbox"
                    checked={capVision}
                    onChange={(event) => setCapVision(event.target.checked)}
                  />
                  <span>{tr("视觉", "Vision")}</span>
                </label>
                <label className="v2-mc-check">
                  <input
                    type="checkbox"
                    checked={capTools}
                    onChange={(event) => setCapTools(event.target.checked)}
                  />
                  <span>{tr("工具调用", "Tool calls")}</span>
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
                      <strong>{tr("连接测试通过", "Connected")}</strong> · {llmTestResult.model} ({protocolLabels[llmTestResult.protocol]}) · {tr("耗时 ", "")}
                      {llmTestResult.latency_ms}ms
                      {llmTestResult.preview ? tr(` · 响应：${llmTestResult.preview}`, ` · Response “${llmTestResult.preview}”`) : ""}
                    </>
                  ) : (
                    <>
                      <strong>{tr("连接测试未通过，无法保存：", "Connection failed. Test again before saving. ")}</strong>
                      {modelDiagnostic(en, llmTestResult)}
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
                  {testingLlm ? tr("正在测试连通性…", "Testing…") : tr("1. 测试连接", "1. Test connection")}
                </button>
                <button
                  type="button"
                  className="v2-mc-primary"
                  disabled={!canSaveLlm}
                  title={canSaveLlm ? tr("保存并启用该模型", "Save and enable this model") : tr("必须先通过连接测试才可保存", "Test the connection successfully before saving")}
                  onClick={() => void handleSaveLlm()}
                >
                  {savingLlm ? tr("保存中…", "Saving…") : tr("2. 保存并启用模型", "2. Save and enable model")}
                </button>
              </div>
            </div>
          ) : null}

          <div className="v2-mc-list">
            {!registry?.llm_models.length ? (
              !showLlmForm && <div className="v2-mc-empty-box">
                {tr("添加并验证一个对话模型后，就可以在对话中提问。向量和重排模型可以稍后设置。", "Add and verify a chat model to start chatting. You can set up embeddings and reranking later.")}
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
                          {protocolLabels[model.protocol]}
                        </span>
                        {!model.verified && <span className="v2-mc-status warn">{tr("需重新测试", "Retest required")}</span>}
                        {composerModel(registry.routing) === model.id && <span className="v2-mp-role-tag">{tr("默认", "Default")}</span>}
                        {registry.routing.smart_routing_enabled && (isFast || isMain) && (
                          <span className="v2-mp-role-tag">{isFast && isMain ? tr("双档", "Both") : isFast ? tr("简单", "Simple") : tr("复杂", "Complex")}</span>
                        )}
                      </div>
                      <div className="v2-mc-model-meta">
                        <span>{providerLabel(model.provider_name, en)}</span>
                        {model.source === "env_default" && !model.last_tested_at && <span>{tr("来自配置", "From configuration")}</span>}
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
                            <span>{tr("实测 ", "Latency ")}{model.last_latency_ms}ms</span>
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
                        {tr("编辑 / 重测", "Edit / retest")}
                      </button>
                      <button
                        type="button"
                        className="v2-icon-btn danger"
                        title={tr("移除模型", "Remove model")}
                        aria-label={tr(`移除模型 ${model.display_name}`, `Remove model ${model.display_name}`)}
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
          {registry && <EmbeddingStatusCard en={en} key={registry.embedding.updated_at + (registry.embedding.weights_revision ?? "")}
            saved={registry.embedding} partitions={partitions} onOpenPartition={onOpenPartition} />}
          <fieldset className="v2-mc-form-card mc-embed-form" disabled={savingEmbed || refreshingEmbed} aria-label={tr("选择检索方式", "Choose a search method")}>
            <div className="v2-mc-grid-2">
              <ServicePicker en={en} kind="embedding" protocol={embedProtocol} baseUrl={selectedEmbedUrl} onSelect={p => {
                if (p.protocol === "anthropic") return;
                setMarkWeights(false);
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
                      !embedBaseUrl.trim() ? tr("请先选择服务商或填写服务地址", "Choose a provider or enter a URL first") :
                      registry?.embedding.has_api_key && embedProtocol === registry.embedding.protocol &&
                        sameService(registry.embedding.base_url, embedBaseUrl)
                        ? tr(`留空沿用 ${registry.embedding.api_key_masked}`, `Leave blank to keep ${registry.embedding.api_key_masked}`)
                        : tr("输入 API Key（本地服务可留空）", "API key (optional for local services)")
                    }
                  />
                </label>
              )}
            </div>
            {selectedEmbedUrl === null ? null : !localIndex ? (
              <>
                <details className="v2-provider-options" open={!findService("embedding", embedBaseUrl, embedProtocol) || undefined}>
                  <summary>{tr("连接设置与向量维度", "Connection and dimensions")}</summary>
                  <label className="v2-mc-field">
                    <span className="v2-mc-label">{tr("接口格式", "Protocol")}</span>
                    <select className="v2-mc-select" value={embedProtocol} onChange={e => {
                      setMarkWeights(false);
                      setEmbedApiKey(""); setEmbedModelId(""); setEmbedDimensions("");
                      setEmbedProtocol(e.target.value === "gemini" ? "gemini" : "openai"); invalidateEmbedTest();
                    }}>
                      <option value="openai">{protocolLabels.openai}</option>
                      <option value="gemini">Google Gemini</option>
                    </select>
                  </label>
                <div className="v2-mc-grid-2">
                  <label className="v2-mc-field">
                    <span className="v2-mc-label">{tr("提供商名称", "Provider name")}</span>
                    <input
                      type="text"
                      className="v2-mc-input"
                      value={providerLabel(embedProviderName, en)}
                      onChange={(event) => { setEmbedProviderName(event.target.value); invalidateEmbedTest(); }}
                      placeholder={tr("用于区分不同服务", "Name this service")}
                    />
                  </label>

                  <label className="v2-mc-field">
                    <span className="v2-mc-label">{tr("接口 Base URL", "Base URL")}</span>
                    <input
                      type="url"
                      className="v2-mc-input"
                      value={embedBaseUrl}
                      onChange={(event) => {
                        setEmbedApiKey("");
                        setMarkWeights(false);
                        setEmbedBaseUrl(event.target.value);
                        invalidateEmbedTest();
                      }}
                      placeholder={tr("填写服务商提供的接口地址", "Enter the provider’s API URL")}
                    />
                  </label>
                </div>
                  <label className="v2-mc-field">
                    <span className="v2-mc-label">{tr("向量维度（留空由测试自动探测）", "Dimensions (leave blank to detect during testing)")}</span>
                    <input
                      type="number"
                      className="v2-mc-input"
                      min={1} max={8192} step={1} aria-invalid={!validDimension}
                      value={embedDimensions}
                      onChange={(event) => {
                        setEmbedDimensions(event.target.value);
                        invalidateEmbedTest();
                      }}
                      placeholder={tr("自动探测", "Detect automatically")}
                    />
                  </label>
                </details>
                <ModelDirectory en={en} kind="embedding" baseUrl={embedBaseUrl} protocol={embedProtocol === "gemini" ? "gemini" : "openai"}
                  apiKey={embedApiKey} hasKey={Boolean(registry?.embedding.has_api_key &&
                    registry.embedding.protocol === embedProtocol && sameService(registry.embedding.base_url, embedBaseUrl))}
                  value={embedModelId} onChange={id => {
                    setMarkWeights(false); setEmbedModelId(id); setEmbedDimensions(""); invalidateEmbedTest();
                  }}/>
                {canMarkWeights && <label className="mc-weight-change">
                  <input type="checkbox" checked={changingWeights}
                    aria-describedby={changingWeights ? "mc-weight-impact" : undefined}
                    onChange={event => { setMarkWeights(event.currentTarget.checked); invalidateEmbedTest(); }}/>
                  {tr("本次保存时标记同名模型已更换权重", "Mark this model’s weights as changed on save")}
                </label>}
                {changingWeights && <div className="v2-mc-banner warn" id="mc-weight-impact" role="status">
                  {tr("仅在服务地址和模型 ID 不变、权重已更新时使用。保存后旧向量将失效，资料仍可按关键词查找。不会自动重建。恢复向量检索需手动重建相关分区，远程服务可能收费。",
                    "Use only if the weights changed at the same URL and model ID. Saving invalidates old vectors. Keyword search remains available. Rebuild affected partitions manually to restore vector search. Remote services may charge for this.")}
                </div>}
              </>
            ) : (
              <div className="v2-mc-hint">
                {embedProtocol === "disabled"
                  ? tr("只按关键词检索，停止向量计算。保留现有索引，不调用向量服务。", "Use keyword search only. Savalet keeps the index and stops calling the embedding service.")
                  : tr(`本机计算 ${requestedDimension ?? 256} 维哈希向量，适合词语相近的资料。无需下载模型，也不访问外部服务。`,
                    `Use ${requestedDimension ?? 256}-dimensional hash vectors for similar wording. This runs locally, without downloads or external services.`)}
              </div>
            )}
            {!validDimension && <div className="v2-mc-banner err" role="alert">{tr("维度请输入 1 至 8192 的整数，或留空自动探测。", "Enter a whole number from 1 to 8192 or leave blank for automatic detection.")}</div>}
            {embedTestResult ? (
              <div
                className={embedTestResult.ok ? "v2-mc-banner ok" : "v2-mc-banner err"}
                role="status"
              >
                {embedTestResult.ok ? (
                  <>
                    <strong>{tr("向量测试通过", "Embedding test passed")}</strong> · {embedTestResult.model_id} · {tr("实测维度 ", "")}
                    <strong>{embedTestResult.dimensions}{tr(" 维", " dimensions")}</strong> · {tr("耗时 ", "")}{embedTestResult.latency_ms}ms
                  </>
                ) : (
                  <>
                    <strong>{tr("向量测试未通过，无法保存：", "Embedding test failed. Test again before saving. ")}</strong>
                    {modelDiagnostic(en, embedTestResult)}
                  </>
                )}
              </div>
            ) : null}

            {embeddingChanged && !changingWeights && (
              <div className="v2-mc-banner warn" role="note">
                {tr("新旧模型的向量不能混用。切换后，未匹配的资料仍可按关键词查找，可按分区手动重建索引。", "Vectors from different models cannot be combined. Keyword search still works for unmatched documents. Rebuild each affected partition as needed.")}
              </div>
            )}
            {embedFormError ? (
              <div className="v2-mc-banner err" role="alert">
                {embedFormError}
                {embedConflict && <button type="button" className="v2-btn-quiet" disabled={refreshingEmbed}
                  onClick={() => embedDirty ? setReloadPhase("confirm") : void reloadEmbedding()}>
                  {refreshingEmbed ? tr("刷新中…", "Refreshing…") : tr("刷新向量设置", "Refresh settings")}
                </button>}
              </div>
            ) : null}

            <div className="v2-mc-form-actions" ref={embedActions}>
              {!localIndex && (
                <button type="button" className="v2-btn-quiet"
                  disabled={!validDimension || testingEmbed || !embedBaseUrl.trim() || !embedModelId.trim()}
                  onClick={() => void handleTestEmbedding()}>
                  {testingEmbed ? tr("正在测试…", "Testing…") : tr("1. 测试向量连接", "1. Test embeddings")}
                </button>
              )}
              <button type="button" className="v2-mc-primary" disabled={!canSaveEmbed}
                onClick={() => void handleSaveEmbedding()}>
                {savingEmbed ? tr("保存中…", "Saving…") : changingWeights ? tr("2. 保存权重变更标记", "2. Save new revision")
                  : embedProtocol === "disabled" ? tr("应用仅关键词检索", "Apply keyword search only")
                  : embedProtocol === "local_hash" ? tr("应用本地哈希", "Apply local hashing") : tr("2. 保存并应用", "2. Save and apply")}
              </button>
            </div>
          </fieldset>
        </div>
      ) : subTab === "rerank" ? (
        <div className="v2-mc-pane">
          <div className="v2-mc-card">
            <div className="v2-mc-card-head">
              <div>
                <div className="v2-mc-card-title">{tr("当前重排模型（Rerank）", "Current reranker")}</div>
                <div className="v2-mc-card-desc">
                  {tr("让模型按问题与资料的相关性重新排序。服务超时或出错时，保留原始顺序。", "Rank results by relevance to your question. If the service times out or fails, Savalet keeps the original order.")}
                </div>
              </div>
              <div className="v2-btn-row">
                {registry?.rerank?.verified ? (
                  <>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={Boolean(registry.rerank.enabled)}
                      aria-label={tr("启用或暂停重排模型", "Enable or pause the reranker")}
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
                      {tr("移除", "Remove")}
                    </button>
                  </>
                ) : (
                  <span className="v2-mc-status warn">{tr("未配置", "Not configured")}</span>
                )}
              </div>
            </div>
            {registry?.rerank?.verified ? (
              <div className="v2-mc-embed-summary">
                <span>{tr("提供商：", "Provider ")}{providerLabel(registry.rerank.provider_name, en) || tr("自定义", "Custom")}</span>
                <span>·</span>
                <span>{tr("模型：", "Model ")}{registry.rerank.model_id}</span>
                <span>·</span>
                <span>{tr("状态：", "")}{registry.rerank.enabled ? tr("已启用", "Enabled") : tr("已暂停", "Paused")}</span>
                {registry.rerank.api_key_masked ? (
                  <>
                    <span>·</span>
                    <span>Key {registry.rerank.api_key_masked}</span>
                  </>
                ) : null}
                {registry.rerank.last_latency_ms ? (
                  <>
                    <span>·</span>
                    <span>{tr("实测 ", "Latency ")}{registry.rerank.last_latency_ms}ms</span>
                  </>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="v2-mc-form-card">
            <div className="v2-mc-grid-2">
              <ServicePicker en={en} kind="rerank" baseUrl={selectedRerankUrl} protocol="openai" onSelect={p => {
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
                    !rerankBaseUrl.trim() ? tr("请先选择服务商或填写服务地址", "Choose a provider or enter a URL first") :
                    registry?.rerank?.has_api_key && sameService(registry.rerank.base_url, rerankBaseUrl)
                      ? tr(`留空沿用 ${registry.rerank.api_key_masked}`, `Leave blank to keep ${registry.rerank.api_key_masked}`)
                      : tr("输入重排服务 API Key", "Enter the reranker API key")
                  }
                />
              </label>
            </div>
            {selectedRerankUrl !== null && <>
            <details className="v2-provider-options" open={!findService("rerank", rerankBaseUrl, "openai") || undefined}>
              <summary>{tr("重排服务设置", "Reranker settings")}</summary>
            <div className="v2-mc-grid-2">
              <label className="v2-mc-field">
                <span className="v2-mc-label">{tr("提供商名称", "Provider name")}</span>
                <input
                  type="text"
                  className="v2-mc-input"
                  value={providerLabel(rerankProviderName, en)}
                  onChange={(e) => setRerankProviderName(e.target.value)}
                  placeholder={tr("用于区分不同服务", "Name this service")}
                />
              </label>

              <label className="v2-mc-field">
                <span className="v2-mc-label">{tr("重排接口 Base URL（自动拼接 /rerank）", "Base URL (/rerank is added automatically)")}</span>
                <input
                  type="url"
                  className="v2-mc-input"
                  value={rerankBaseUrl}
                  onChange={(e) => {
                    setRerankApiKey("");
                    setRerankBaseUrl(e.target.value);
                    invalidateRerankTest();
                  }}
                  placeholder={tr("填写服务商提供的接口地址", "Enter the provider’s API URL")}
                />
              </label>
            </div>
            </details>
            <ModelDirectory en={en} kind="rerank" baseUrl={rerankBaseUrl} protocol="openai" apiKey={rerankApiKey}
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
                    <strong>{tr("重排测试通过", "Reranker test passed")}</strong> · {rerankTestResult.model_id} · {tr("耗时 ", "")}
                    {rerankTestResult.latency_ms}ms
                    {typeof rerankTestResult.top_score === "number"
                      ? tr(` · 最高相关度 ${rerankTestResult.top_score.toFixed(3)}`, ` · Top score ${rerankTestResult.top_score.toFixed(3)}`)
                      : ""}
                  </>
                ) : (
                  <>
                    <strong>{tr("重排测试未通过，无法保存：", "Reranker test failed. Test again before saving. ")}</strong>
                    {modelDiagnostic(en, rerankTestResult)}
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
                {testingRerank ? tr("正在测试重排接口…", "Testing…") : tr("1. 测试重排接口", "1. Test reranker")}
              </button>
              <button
                type="button"
                className="v2-mc-primary"
                disabled={!canSaveRerank}
                title={canSaveRerank ? tr("保存并启用该重排模型", "Save and enable this reranker") : tr("必须先通过重排连通测试才可保存", "Test the reranker successfully before saving")}
                onClick={() => void handleSaveRerank()}
              >
                {savingRerank ? tr("保存中…", "Saving…") : tr("2. 保存并启用重排", "2. Save and enable reranker")}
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
            en={en}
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
