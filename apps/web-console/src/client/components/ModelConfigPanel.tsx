/**
 * 设置 →「模型配置」栏目：
 * - 支持任意 OpenAI 兼容、Anthropic Messages、Google Gemini 协议的 LLM 与 Embedding 接入；
 * - API Key 仅保存在本机，前端只显示脱敏掩码；
 * - 强制要求「测试连接」通过后才允许保存并启用，未通过测试坚决拦截；
 * - 支持在已验证 LLM 中自由指定「简单问题模型 (Fast)」与「复杂场景模型 (Main)」用于智能路由；
 * - 严格零内联样式，完全兼容严格 CSP。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ApiError,
  clearRerankModel,
  deleteLlmModel,
  discoverProviderModels,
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
import { RecallTestPanel } from "./RecallTestPanel.tsx";
import { PlusIcon, TrashIcon } from "./icons.tsx";

export type ModelConfigSubTab = "llm" | "embedding" | "rerank" | "rag" | "recall";

export interface ModelConfigPanelProps {
  registry: ModelRegistrySnapshot | null;
  onRegistryUpdated: (snapshot: ModelRegistrySnapshot) => void;
  partitions?: KnowledgePartitionInfo[];
  ragSettings?: RagSettingsSnapshot | null;
  onRagSettingsUpdated?: (next: RagSettingsSnapshot) => void;
  onPartitionUpdated?: () => Promise<void> | void;
  subTab: ModelConfigSubTab;
  onSubTabChange: (next: ModelConfigSubTab) => void;
  initialRecallPartitionId?: string | null;
  onNotify?: (message: string) => void;
}

interface LlmPreset {
  label: string;
  provider_name: string;
  protocol: LlmProtocol;
  base_url: string;
  sample_model: string;
}

const LLM_PRESETS: LlmPreset[] = [
  {
    label: "DeepSeek",
    provider_name: "DeepSeek",
    protocol: "openai",
    base_url: "https://api.deepseek.com",
    sample_model: "deepseek-v4-pro",
  },
  {
    label: "Anthropic",
    provider_name: "Anthropic",
    protocol: "anthropic",
    base_url: "https://api.anthropic.com",
    sample_model: "claude-sonnet-4-5",
  },
  {
    label: "Gemini",
    provider_name: "Google Gemini",
    protocol: "gemini",
    base_url: "https://generativelanguage.googleapis.com",
    sample_model: "gemini-2.5-pro",
  },
  {
    label: "OpenAI",
    provider_name: "OpenAI",
    protocol: "openai",
    base_url: "https://api.openai.com/v1",
    sample_model: "gpt-4.1",
  },
  {
    label: "Moonshot Kimi",
    provider_name: "Moonshot Kimi",
    protocol: "openai",
    base_url: "https://api.moonshot.cn/v1",
    sample_model: "kimi-k2.5",
  },
  {
    label: "智谱 GLM",
    provider_name: "智谱 GLM",
    protocol: "openai",
    base_url: "https://open.bigmodel.cn/api/paas/v4",
    sample_model: "glm-4.5",
  },
  {
    label: "Ollama 本地",
    provider_name: "Ollama 本地",
    protocol: "openai",
    base_url: "http://127.0.0.1:11434/v1",
    sample_model: "qwen3:8b",
  },
];

interface EmbedPreset {
  label: string;
  provider_name: string;
  protocol: EmbeddingProtocol;
  base_url: string;
  model_id: string;
  dimensions: string;
}

const EMBED_PRESETS: EmbedPreset[] = [
  {
    label: "Ollama 本地",
    provider_name: "Ollama 本地",
    protocol: "openai",
    base_url: "http://127.0.0.1:11434/v1",
    model_id: "qwen3-embedding:0.6b",
    dimensions: "1024",
  },
  {
    label: "智谱 GLM",
    provider_name: "智谱 GLM",
    protocol: "openai",
    base_url: "https://open.bigmodel.cn/api/paas/v4/embeddings",
    model_id: "embedding-3",
    dimensions: "1024",
  },
  {
    label: "OpenAI",
    provider_name: "OpenAI",
    protocol: "openai",
    base_url: "https://api.openai.com/v1",
    model_id: "text-embedding-3-small",
    dimensions: "1536",
  },
  {
    label: "Google Gemini",
    provider_name: "Google Gemini",
    protocol: "gemini",
    base_url: "https://generativelanguage.googleapis.com",
    model_id: "gemini-embedding-001",
    dimensions: "768",
  },
  {
    label: "SiliconFlow",
    provider_name: "SiliconFlow",
    protocol: "openai",
    base_url: "https://api.siliconflow.cn/v1",
    model_id: "BAAI/bge-m3",
    dimensions: "",
  },
  {
    label: "离线词法回退",
    provider_name: "本地离线词法回退",
    protocol: "local_hash",
    base_url: "",
    model_id: "local_hash",
    dimensions: "256",
  },
];

interface RerankPreset {
  label: string;
  provider_name: string;
  base_url: string;
  model_id: string;
}

const RERANK_PRESETS: RerankPreset[] = [
  {
    label: "SiliconFlow",
    provider_name: "SiliconFlow",
    base_url: "https://api.siliconflow.cn/v1",
    model_id: "BAAI/bge-reranker-v2-m3",
  },
  {
    label: "Jina AI",
    provider_name: "Jina AI",
    base_url: "https://api.jina.ai/v1",
    model_id: "jina-reranker-v2-base-multilingual",
  },
  {
    label: "Cohere",
    provider_name: "Cohere",
    base_url: "https://api.cohere.com/v2",
    model_id: "rerank-v3.5",
  },
  {
    label: "本机 HTTP 服务",
    provider_name: "本机 Rerank 服务",
    base_url: "http://127.0.0.1:9997/v1",
    model_id: "bge-reranker-v2-m3",
  },
];

const PROTOCOL_LABEL: Record<LlmProtocol, string> = {
  openai: "OpenAI 兼容",
  anthropic: "Anthropic",
  gemini: "Gemini",
};

function sameService(previous: string, next: string): boolean {
  try {
    const url = new URL(next);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password &&
      url.origin === new URL(previous).origin;
  } catch {
    return false;
  }
}

function formatApiError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    return err.detail || `${fallback}（HTTP ${err.status} · ${err.code}）`;
  }
  return err instanceof Error ? err.message : fallback;
}

export function ModelConfigPanel({
  registry,
  onRegistryUpdated,
  partitions = [],
  ragSettings = null,
  onRagSettingsUpdated,
  onPartitionUpdated,
  subTab,
  onSubTabChange: setSubTab,
  initialRecallPartitionId = null,
  onNotify,
}: ModelConfigPanelProps) {
  // ---------- LLM 表单状态 ----------
  const [showLlmForm, setShowLlmForm] = useState(false);
  const [editingModelId, setEditingModelId] = useState<string | null>(null);
  const [editingProviderId, setEditingProviderId] = useState<string | undefined>(undefined);
  const [providerName, setProviderName] = useState("DeepSeek");
  const [protocol, setProtocol] = useState<LlmProtocol>("openai");
  const [baseUrl, setBaseUrl] = useState("https://api.deepseek.com");
  const [apiKey, setApiKey] = useState("");
  const [modelId, setModelId] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [capReasoning, setCapReasoning] = useState(true);
  const [capVision, setCapVision] = useState(false);
  const [capTools, setCapTools] = useState(true);

  const [discovering, setDiscovering] = useState(false);
  const [discoveredModels, setDiscoveredModels] = useState<string[]>([]);
  const [discoverNote, setDiscoverNote] = useState<string | null>(null);

  const [testingLlm, setTestingLlm] = useState(false);
  const [llmTestResult, setLlmTestResult] = useState<LlmTestResult | null>(null);
  const [savingLlm, setSavingLlm] = useState(false);
  const [llmFormError, setLlmFormError] = useState<string | null>(null);
  const [routingBusy, setRoutingBusy] = useState(false);

  // ---------- Embedding 表单状态 ----------
  const [embedProtocol, setEmbedProtocol] = useState<EmbeddingProtocol>(
    registry?.embedding.protocol ?? "openai",
  );
  const [embedProviderName, setEmbedProviderName] = useState(
    registry?.embedding.provider_name ?? "智谱 GLM",
  );
  const [embedBaseUrl, setEmbedBaseUrl] = useState(
    registry?.embedding.base_url ?? "https://open.bigmodel.cn/api/paas/v4/embeddings",
  );
  const [embedApiKey, setEmbedApiKey] = useState("");
  const [embedModelId, setEmbedModelId] = useState(registry?.embedding.model_id ?? "embedding-3");
  const [embedDimensions, setEmbedDimensions] = useState(
    registry?.embedding.dimensions ? String(registry.embedding.dimensions) : "1024",
  );
  const [testingEmbed, setTestingEmbed] = useState(false);
  const [embedTestResult, setEmbedTestResult] = useState<EmbeddingTestResult | null>(null);
  const [savingEmbed, setSavingEmbed] = useState(false);
  const [embedFormError, setEmbedFormError] = useState<string | null>(null);

  // ---------- Rerank 重排表单状态 ----------
  const [rerankProviderName, setRerankProviderName] = useState(
    registry?.rerank?.provider_name || "SiliconFlow",
  );
  const [rerankBaseUrl, setRerankBaseUrl] = useState(
    registry?.rerank?.base_url || "https://api.siliconflow.cn/v1",
  );
  const [rerankApiKey, setRerankApiKey] = useState("");
  const [rerankModelId, setRerankModelId] = useState(
    registry?.rerank?.model_id || "BAAI/bge-reranker-v2-m3",
  );
  const [testingRerank, setTestingRerank] = useState(false);
  const [rerankTestResult, setRerankTestResult] = useState<RerankTestResult | null>(null);
  const [savingRerank, setSavingRerank] = useState(false);
  const [rerankFormError, setRerankFormError] = useState<string | null>(null);
  // A connection test can finish after its model, service or key has changed.
  const revisions = useRef({ llm: 0, embed: 0, rerank: 0, discovery: 0 });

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
    if (registry.rerank.provider_name) setRerankProviderName(registry.rerank.provider_name);
    if (registry.rerank.base_url) setRerankBaseUrl(registry.rerank.base_url);
    if (registry.rerank.model_id) setRerankModelId(registry.rerank.model_id);
  }, [registry?.rerank?.updated_at]);

  const verifiedModels = useMemo(
    () => (registry?.llm_models ?? []).filter((m) => m.verified),
    [registry],
  );

  // 修改任一核心连接字段时立即清除上次测试票据，强制重新测试后才能保存
  const invalidateLlmTest = (serviceChanged = false) => {
    revisions.current.llm++;
    setTestingLlm(false);
    if (serviceChanged) {
      revisions.current.discovery++;
      setDiscovering(false);
      setDiscoveredModels([]);
      setDiscoverNote(null);
    }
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
    setProviderName("DeepSeek");
    setProtocol("openai");
    setBaseUrl("https://api.deepseek.com");
    setApiKey("");
    setModelId("");
    setDisplayName("");
    setCapReasoning(true);
    setCapVision(false);
    setCapTools(true);
    invalidateLlmTest(true);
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
    invalidateLlmTest(true);
    setShowLlmForm(true);
  };

  const applyLlmPreset = (preset: LlmPreset) => {
    if (protocol !== preset.protocol || !sameService(baseUrl, preset.base_url)) setApiKey("");
    setEditingProviderId(undefined);
    setProviderName(preset.provider_name);
    setProtocol(preset.protocol);
    setBaseUrl(preset.base_url);
    setModelId(preset.sample_model);
    setDisplayName(preset.sample_model);
    invalidateLlmTest(true);
  };

  const handleDiscoverModels = async () => {
    const revision = ++revisions.current.discovery;
    setDiscovering(true);
    setDiscoverNote(null);
    setDiscoveredModels([]);
    try {
      const res = await discoverProviderModels({
        ...(editingProviderId ? { provider_id: editingProviderId } : {}),
        protocol,
        base_url: baseUrl.trim(),
        ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
      });
      if (revision !== revisions.current.discovery) return;
      setDiscoveredModels(res.models.slice(0, 24));
      if (res.warning) {
        setDiscoverNote(res.warning);
      } else if (res.models.length === 0) {
        setDiscoverNote("接口未返回模型列表，可直接手动填写模型 ID。");
      } else {
        setDiscoverNote(`已拉取 ${res.models.length} 个模型，点击下方标签可直接填入。`);
      }
    } catch (err) {
      if (revision === revisions.current.discovery) setDiscoverNote(formatApiError(err, "拉取模型列表失败"));
    } finally {
      if (revision === revisions.current.discovery) setDiscovering(false);
    }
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
    try {
      const res = await deleteLlmModel(model.id);
      onRegistryUpdated(res.registry);
      onNotify?.(`已移除模型「${model.display_name}」`);
    } catch (err) {
      setLlmFormError(formatApiError(err, "删除模型失败"));
    }
  };

  const handleUpdateRouting = async (patch: {
    smart_routing_enabled?: boolean;
    fast_model_id?: string | null;
    main_model_id?: string | null;
  }) => {
    setRoutingBusy(true);
    try {
      const res = await updateModelRouting(patch);
      onRegistryUpdated(res.registry);
      onNotify?.("智能路由配置已生效");
    } catch (err) {
      setLlmFormError(formatApiError(err, "更新智能路由失败"));
    } finally {
      setRoutingBusy(false);
    }
  };

  const applyEmbedPreset = (preset: EmbedPreset) => {
    if (embedProtocol !== preset.protocol || !sameService(embedBaseUrl, preset.base_url)) setEmbedApiKey("");
    setEmbedProtocol(preset.protocol);
    setEmbedProviderName(preset.provider_name);
    setEmbedBaseUrl(preset.base_url);
    setEmbedModelId(preset.model_id);
    setEmbedDimensions(preset.dimensions);
    invalidateEmbedTest();
  };

  const handleTestEmbedding = async () => {
    const revision = ++revisions.current.embed;
    setTestingEmbed(true);
    setEmbedFormError(null);
    setEmbedTestResult(null);
    try {
      const parsedDim = Number.parseInt(embedDimensions.trim(), 10);
      const res = await testEmbeddingModel({
        protocol: embedProtocol,
        ...(embedProtocol !== "local_hash" ? { base_url: embedBaseUrl.trim() } : {}),
        ...(embedProtocol !== "local_hash" && embedApiKey.trim()
          ? { api_key: embedApiKey.trim() }
          : {}),
        ...(embedProtocol !== "local_hash" ? { model_id: embedModelId.trim() } : { model_id: "local_hash" }),
        ...(Number.isFinite(parsedDim) && parsedDim > 0 ? { dimensions: parsedDim } : {}),
      });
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
    if (!embedTestResult?.ok || !embedTestResult.test_token) {
      setEmbedFormError("请先点击「测试向量接口」并确保连接通过后再保存。");
      return;
    }
    setSavingEmbed(true);
    setEmbedFormError(null);
    try {
      const parsedDim = Number.parseInt(embedDimensions.trim(), 10);
      const res = await saveEmbeddingModel({
        protocol: embedProtocol,
        provider_name: embedProviderName.trim(),
        ...(embedProtocol !== "local_hash" ? { base_url: embedBaseUrl.trim() } : {}),
        ...(embedProtocol !== "local_hash" && embedApiKey.trim()
          ? { api_key: embedApiKey.trim() }
          : {}),
        model_id: embedProtocol === "local_hash" ? "local_hash" : embedModelId.trim(),
        ...(Number.isFinite(parsedDim) && parsedDim > 0 ? { dimensions: parsedDim } : {}),
        test_token: embedTestResult.test_token,
      });
      onRegistryUpdated(res.registry);
      setEmbedApiKey("");
      setEmbedTestResult(null);
      onNotify?.(`已验证并应用 Embedding 模型「${res.embedding.model_id}」(${res.embedding.dimensions} 维)`);
    } catch (err) {
      invalidateEmbedTest();
      setEmbedFormError(formatApiError(err, "保存 Embedding 失败"));
    } finally {
      setSavingEmbed(false);
    }
  };

  const applyRerankPreset = (preset: RerankPreset) => {
    if (!sameService(rerankBaseUrl, preset.base_url)) setRerankApiKey("");
    setRerankProviderName(preset.provider_name);
    setRerankBaseUrl(preset.base_url);
    setRerankModelId(preset.model_id);
    invalidateRerankTest();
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

  const editingProvider = registry?.providers.find(provider => provider.id === editingProviderId);
  const dimChanged =
    embedTestResult?.ok &&
    registry?.embedding.dimensions &&
    embedTestResult.dimensions !== registry.embedding.dimensions;

  const canSaveLlm = Boolean(llmTestResult?.ok && llmTestResult.test_token) && !savingLlm && !testingLlm;
  const canSaveEmbed =
    Boolean(embedTestResult?.ok && embedTestResult.test_token) && !savingEmbed && !testingEmbed;
  const canSaveRerank =
    Boolean(rerankTestResult?.ok && rerankTestResult.test_token) && !savingRerank && !testingRerank;

  return (
    <div className="v2-mc-root">
      <div className="v2-mc-subtabs" role="tablist" aria-label="模型配置与召回验证分类">
        <button
          type="button"
          role="tab"
          aria-selected={subTab === "llm"}
          className={subTab === "llm" ? "v2-mc-subtab active" : "v2-mc-subtab"}
          onClick={() => setSubTab("llm")}
        >
          大语言模型 (LLM)
          <span className="v2-mc-subtab-badge">{verifiedModels.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === "embedding"}
          className={subTab === "embedding" ? "v2-mc-subtab active" : "v2-mc-subtab"}
          onClick={() => setSubTab("embedding")}
        >
          向量模型
          <span className="v2-mc-subtab-badge">
            {registry?.embedding.dimensions ? `${registry.embedding.dimensions}d` : "未测"}
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === "rerank"}
          className={subTab === "rerank" ? "v2-mc-subtab active" : "v2-mc-subtab"}
          onClick={() => setSubTab("rerank")}
        >
          重排模型
          <span className="v2-mc-subtab-badge">
            {registry?.rerank?.verified
              ? registry.rerank.enabled
                ? "已启"
                : "暂停"
              : "未配"}
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === "rag"}
          className={subTab === "rag" ? "v2-mc-subtab active" : "v2-mc-subtab"}
          onClick={() => setSubTab("rag")}
        >
          RAG 参数
          <span className="v2-mc-subtab-badge">
            K={ragSettings?.retrieval.top_k ?? 6}
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === "recall"}
          className={subTab === "recall" ? "v2-mc-subtab active" : "v2-mc-subtab"}
          onClick={() => setSubTab("recall")}
        >
          召回测试
        </button>
      </div>

      {subTab === "llm" ? (
        <div className="v2-mc-pane">
          {/* 智能双档路由配置卡 */}
          <div className="v2-mc-card">
            <div className="v2-mc-card-head">
              <div>
                <div className="v2-mc-card-title">智能双档路由</div>
                <div className="v2-mc-card-desc">
                  {registry?.routing.smart_routing_enabled
                    ? "按问题复杂度自动选择模型。手动选定模型后，当前对话优先使用该模型。"
                    : "开启后，根据问题复杂度自动选择以下模型。"}
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={Boolean(registry?.routing.smart_routing_enabled)}
                aria-label="开启智能双档路由"
                className={registry?.routing.smart_routing_enabled ? "v2-switch on" : "v2-switch"}
                disabled={routingBusy || verifiedModels.length === 0}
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
              <label className="v2-mc-field">
                <span className="v2-mc-label">简单问答</span>
                <select
                  className="v2-mc-select"
                  value={registry?.routing.fast_model_id ?? ""}
                  disabled={routingBusy || verifiedModels.length === 0}
                  onChange={(event) =>
                    void handleUpdateRouting({ fast_model_id: event.target.value || null })
                  }
                >
                  {verifiedModels.length === 0 ? (
                    <option value="">请先添加并测试模型</option>
                  ) : (
                    verifiedModels.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.provider_name} · {m.display_name}
                      </option>
                    ))
                  )}
                </select>
              </label>

              <label className="v2-mc-field">
                <span className="v2-mc-label">复杂任务</span>
                <select
                  className="v2-mc-select"
                  value={registry?.routing.main_model_id ?? ""}
                  disabled={routingBusy || verifiedModels.length === 0}
                  onChange={(event) =>
                    void handleUpdateRouting({ main_model_id: event.target.value || null })
                  }
                >
                  {verifiedModels.length === 0 ? (
                    <option value="">请先添加并测试模型</option>
                  ) : (
                    verifiedModels.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.provider_name} · {m.display_name}
                      </option>
                    ))
                  )}
                </select>
              </label>
            </div>
          </div>

          {/* 已验证 LLM 列表 */}
          <div className="v2-mc-section-bar">
            <span className="v2-mc-section-title">已验证可用模型（{verifiedModels.length}）</span>
            <button type="button" className="v2-mc-primary-sm" onClick={openAddLlmForm}>
              <PlusIcon width={14} height={14} />
              <span>新增模型</span>
            </button>
          </div>

          {showLlmForm ? (
            <div className="v2-mc-form-card">
              <div className="v2-mc-form-head">
                <span className="v2-mc-card-title">
                  {editingModelId ? "编辑模型配置" : "添加自定义模型"}
                </span>
                <button
                  type="button"
                  className="v2-btn-quiet"
                  onClick={() => {
                    setShowLlmForm(false);
                    resetLlmForm();
                  }}
                >
                  收起
                </button>
              </div>

              <div className="v2-mc-presets">
                {LLM_PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    className={
                      providerName === preset.provider_name && protocol === preset.protocol
                        ? "v2-mc-preset active"
                        : "v2-mc-preset"
                    }
                    onClick={() => applyLlmPreset(preset)}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>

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
                        setProtocol(p);
                        invalidateLlmTest(true);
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
                    placeholder="如 DeepSeek / Anthropic / 自建中转"
                  />
                </label>

                <label className="v2-mc-field">
                  <span className="v2-mc-label">接口 Base URL</span>
                  <input
                    type="url"
                    className="v2-mc-input"
                    value={baseUrl}
                    onChange={(event) => {
                      if (!sameService(baseUrl, event.target.value)) setApiKey("");
                      setBaseUrl(event.target.value);
                      invalidateLlmTest(true);
                    }}
                    placeholder="https://api.deepseek.com"
                  />
                </label>
              </div>

              <label className="v2-mc-field">
                <span className="v2-mc-label">
                  API Key（保存在本机，输入后隐藏）
                </span>
                <input
                  type="password"
                  className="v2-mc-input"
                  value={apiKey}
                  autoComplete="off"
                  onChange={(event) => {
                    setApiKey(event.target.value);
                    invalidateLlmTest(true);
                  }}
                  placeholder={
                    editingProvider?.has_api_key && editingProvider.protocol === protocol && sameService(editingProvider.base_url, baseUrl)
                      ? "留空沿用当前服务的密钥"
                      : "输入 API Key（本地 Ollama 可留空）"
                  }
                />
              </label>

              <div className="v2-mc-grid-2">
                <label className="v2-mc-field">
                  <span className="v2-mc-label">模型 ID（请求参数 model）</span>
                  <div className="v2-mc-input-group">
                    <input
                      type="text"
                      className="v2-mc-input"
                      value={modelId}
                      onChange={(event) => {
                        const next = event.target.value;
                        setModelId(next);
                        if (!displayName || displayName === modelId) setDisplayName(next);
                        invalidateLlmTest();
                      }}
                      placeholder="如 deepseek-v4-pro / claude-sonnet-4-5"
                    />
                    <button
                      type="button"
                      className="v2-btn-quiet"
                      disabled={discovering || !baseUrl.trim()}
                      onClick={() => void handleDiscoverModels()}
                    >
                      {discovering ? "拉取中…" : "拉取列表"}
                    </button>
                  </div>
                </label>

                <label className="v2-mc-field">
                  <span className="v2-mc-label">展示名称</span>
                  <input
                    type="text"
                    className="v2-mc-input"
                    value={displayName}
                    onChange={(event) => setDisplayName(event.target.value)}
                    placeholder="如 DeepSeek V4 Pro"
                  />
                </label>
              </div>

              {discoverNote ? <div className="v2-mc-hint">{discoverNote}</div> : null}
              {discoveredModels.length > 0 ? (
                <div className="v2-mc-chip-pool">
                  {discoveredModels.map((id) => (
                    <button
                      key={id}
                      type="button"
                      className={modelId === id ? "v2-mc-chip active" : "v2-mc-chip"}
                      onClick={() => {
                        setModelId(id);
                        setDisplayName(id);
                        invalidateLlmTest();
                      }}
                    >
                      {id}
                    </button>
                  ))}
                </div>
              ) : null}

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
            {verifiedModels.length === 0 ? (
              <div className="v2-mc-empty-box">
                尚未配置已验证的大语言模型。点击上方「新增模型」，填写任意 OpenAI / Anthropic / Gemini 兼容配置并测试通过即可使用。
              </div>
            ) : (
              verifiedModels.map((model) => {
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
                        {(isFast || isMain) && (
                          <span className="v2-mp-role-tag">{isFast && isMain ? "双档" : isFast ? "简单" : "复杂"}</span>
                        )}
                      </div>
                      <div className="v2-mc-model-meta">
                        <span>{model.provider_name}</span>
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
                        onClick={() => openEditLlmForm(model)}
                      >
                        编辑 / 重测
                      </button>
                      <button
                        type="button"
                        className="v2-icon-btn danger"
                        title="移除模型"
                        aria-label={`移除模型 ${model.display_name}`}
                        onClick={() => void handleDeleteLlm(model)}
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
          {/* 当前生效 Embedding 概览 */}
          <div className="v2-mc-card">
            <div className="v2-mc-card-head">
              <div>
                <div className="v2-mc-card-title">当前生效向量模型</div>
                <div className="v2-mc-card-desc">
                  保存通过测试的 Embedding 后，本机回环向量桥立即热生效，无需重启服务。
                </div>
              </div>
              <span className={registry?.embedding.verified ? "v2-mc-status ok" : "v2-mc-status warn"}>
                {registry?.embedding.verified ? "已验证" : "待测试"}
              </span>
            </div>
            <div className="v2-mc-embed-summary">
              <span>提供商：{registry?.embedding.provider_name ?? "未配置"}</span>
              <span>·</span>
              <span>协议：{registry?.embedding.protocol ?? "openai"}</span>
              <span>·</span>
              <span>模型：{registry?.embedding.model_id ?? "-"}</span>
              <span>·</span>
              <span>维度：{registry?.embedding.dimensions ?? 0} 维</span>
              {registry?.embedding.api_key_masked ? (
                <>
                  <span>·</span>
                  <span>Key {registry.embedding.api_key_masked}</span>
                </>
              ) : null}
            </div>
          </div>

          {/* Embedding 编辑与强制测试表单 */}
          <div className="v2-mc-form-card">
            <div className="v2-mc-presets">
              {EMBED_PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  className={
                    embedProviderName === preset.provider_name && embedProtocol === preset.protocol
                      ? "v2-mc-preset active"
                      : "v2-mc-preset"
                  }
                  onClick={() => applyEmbedPreset(preset)}
                >
                  {preset.label}
                </button>
              ))}
            </div>

            <div className="v2-mc-proto-row">
              <span className="v2-mc-label">Embedding 协议</span>
              <div className="v2-seg-pills">
                {(
                  [
                    ["openai", "OpenAI 兼容"],
                    ["gemini", "Gemini"],
                    ["local_hash", "离线回退"],
                  ] as const
                ).map(([p, label]) => (
                  <button
                    key={p}
                    type="button"
                    className={embedProtocol === p ? "v2-seg-pill active" : "v2-seg-pill"}
                    onClick={() => {
                      if (p === embedProtocol) return;
                      setEmbedApiKey("");
                      setEmbedProtocol(p);
                      if (p === "local_hash") {
                        setEmbedModelId("local_hash");
                        setEmbedDimensions("256");
                      }
                      invalidateEmbedTest();
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {embedProtocol !== "local_hash" ? (
              <>
                <div className="v2-mc-grid-2">
                  <label className="v2-mc-field">
                    <span className="v2-mc-label">提供商名称</span>
                    <input
                      type="text"
                      className="v2-mc-input"
                      value={embedProviderName}
                      onChange={(event) => setEmbedProviderName(event.target.value)}
                      placeholder="如 智谱 GLM / OpenAI / Gemini / Ollama"
                    />
                  </label>

                  <label className="v2-mc-field">
                    <span className="v2-mc-label">接口 Base URL</span>
                    <input
                      type="url"
                      className="v2-mc-input"
                      value={embedBaseUrl}
                      onChange={(event) => {
                        if (!sameService(embedBaseUrl, event.target.value)) setEmbedApiKey("");
                        setEmbedBaseUrl(event.target.value);
                        invalidateEmbedTest();
                      }}
                      placeholder="https://open.bigmodel.cn/api/paas/v4/embeddings"
                    />
                  </label>
                </div>

                <label className="v2-mc-field">
                  <span className="v2-mc-label">API Key（仅保存在本机）</span>
                  <input
                    type="password"
                    className="v2-mc-input"
                    value={embedApiKey}
                    autoComplete="off"
                    onChange={(event) => {
                      setEmbedApiKey(event.target.value);
                      invalidateEmbedTest();
                    }}
                    placeholder={
                      registry?.embedding.has_api_key && embedProtocol === registry.embedding.protocol &&
                        sameService(registry.embedding.base_url, embedBaseUrl)
                        ? `留空沿用 ${registry.embedding.api_key_masked}`
                        : "输入 Embedding API Key（本地 Ollama 可留空）"
                    }
                  />
                </label>

                <div className="v2-mc-grid-2">
                  <label className="v2-mc-field">
                    <span className="v2-mc-label">Embedding 模型 ID</span>
                    <input
                      type="text"
                      className="v2-mc-input"
                      value={embedModelId}
                      onChange={(event) => {
                        setEmbedModelId(event.target.value);
                        invalidateEmbedTest();
                      }}
                      placeholder="如 embedding-3 / text-embedding-3-small"
                    />
                  </label>

                  <label className="v2-mc-field">
                    <span className="v2-mc-label">向量维度（留空由测试自动探测）</span>
                    <input
                      type="number"
                      className="v2-mc-input"
                      value={embedDimensions}
                      onChange={(event) => {
                        setEmbedDimensions(event.target.value);
                        invalidateEmbedTest();
                      }}
                      placeholder="自动探测"
                    />
                  </label>
                </div>
              </>
            ) : (
              <div className="v2-mc-hint">
                离线回退模式不访问外部网络，仅使用本地轻量哈希向量与 SQLite FTS5 词法检索。
              </div>
            )}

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

            {dimChanged ? (
              <div className="v2-mc-banner warn" role="note">
                新模型维度（{embedTestResult?.dimensions} 维）与原维度（{registry?.embedding.dimensions} 维）不同；保存后建议在右侧「知识库」触发重新扫描以重建向量索引。
              </div>
            ) : null}

            {embedFormError ? (
              <div className="v2-mc-banner err" role="alert">
                {embedFormError}
              </div>
            ) : null}

            <div className="v2-mc-form-actions">
              <button
                type="button"
                className="v2-btn-quiet"
                disabled={
                  testingEmbed ||
                  (embedProtocol !== "local_hash" && (!embedBaseUrl.trim() || !embedModelId.trim()))
                }
                onClick={() => void handleTestEmbedding()}
              >
                {testingEmbed ? "正在测试向量接口…" : "1. 测试向量连接"}
              </button>
              <button
                type="button"
                className="v2-mc-primary"
                disabled={!canSaveEmbed}
                title={canSaveEmbed ? "保存并立即热生效" : "必须先通过向量连通性测试才可保存"}
                onClick={() => void handleSaveEmbedding()}
              >
                {savingEmbed ? "应用中…" : "2. 保存并应用 Embedding"}
              </button>
            </div>
          </div>
        </div>
      ) : subTab === "rerank" ? (
        <div className="v2-mc-pane">
          <div className="v2-mc-card">
            <div className="v2-mc-card-head">
              <div>
                <div className="v2-mc-card-title">当前重排模型（Rerank）</div>
                <div className="v2-mc-card-desc">
                  对初召回的词法 + 向量候选做 Cross-Encoder 精排，显著提升复杂长文档检索精度；超时或报错时自动平滑回退原始排序。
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
                      onClick={() => void handleToggleRerankEnabled(!registry.rerank?.enabled)}
                    >
                      <span className="v2-switch-thumb" />
                    </button>
                    <button
                      type="button"
                      className="v2-btn-quiet"
                      disabled={savingRerank}
                      onClick={() => void handleClearRerank()}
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
            <div className="v2-mc-presets">
              {RERANK_PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  className={
                    rerankProviderName === preset.provider_name ? "v2-mc-preset active" : "v2-mc-preset"
                  }
                  onClick={() => applyRerankPreset(preset)}
                >
                  {preset.label}
                </button>
              ))}
            </div>

            <div className="v2-mc-grid-2">
              <label className="v2-mc-field">
                <span className="v2-mc-label">提供商名称</span>
                <input
                  type="text"
                  className="v2-mc-input"
                  value={rerankProviderName}
                  onChange={(e) => setRerankProviderName(e.target.value)}
                  placeholder="如 SiliconFlow / Jina / 本机服务"
                />
              </label>

              <label className="v2-mc-field">
                <span className="v2-mc-label">重排接口 Base URL（自动拼接 /rerank）</span>
                <input
                  type="url"
                  className="v2-mc-input"
                  value={rerankBaseUrl}
                  onChange={(e) => {
                    if (!sameService(rerankBaseUrl, e.target.value)) setRerankApiKey("");
                    setRerankBaseUrl(e.target.value);
                    invalidateRerankTest();
                  }}
                  placeholder="https://api.siliconflow.cn/v1"
                />
              </label>
            </div>

            <div className="v2-mc-grid-2">
              <label className="v2-mc-field">
                <span className="v2-mc-label">重排模型 ID</span>
                <input
                  type="text"
                  className="v2-mc-input"
                  value={rerankModelId}
                  onChange={(e) => {
                    setRerankModelId(e.target.value);
                    invalidateRerankTest();
                  }}
                  placeholder="如 BAAI/bge-reranker-v2-m3"
                />
              </label>

              <label className="v2-mc-field">
                <span className="v2-mc-label">API Key（仅存本机，本机回环可留空）</span>
                <input
                  type="password"
                  className="v2-mc-input"
                  autoComplete="off"
                  value={rerankApiKey}
                  onChange={(e) => {
                    setRerankApiKey(e.target.value);
                    invalidateRerankTest();
                  }}
                  placeholder={
                    registry?.rerank?.has_api_key && sameService(registry.rerank.base_url, rerankBaseUrl)
                      ? `留空沿用 ${registry.rerank.api_key_masked}`
                      : "输入重排服务 API Key"
                  }
                />
              </label>
            </div>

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
