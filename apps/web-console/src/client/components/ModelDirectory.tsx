import { useEffect, useRef, useState } from "react";
import { discoverProviderModels } from "../lib/api.ts";
import type { DiscoverModelsResult, LlmProtocol, EmbeddingProtocol } from "../lib/types.ts";

type Kind = "llm" | "embedding" | "rerank";
interface Provider {
  provider_name: string;
  base_url: string;
  protocol: LlmProtocol | "local_hash" | "disabled";
}

// Only service endpoints are shipped. A provider can expose multiple types of model.
const providers: Array<Provider & { kinds: Kind[] }> = [
  { provider_name: "DeepSeek", protocol: "openai", base_url: "https://api.deepseek.com", kinds: ["llm"] },
  { provider_name: "OpenAI", protocol: "openai", base_url: "https://api.openai.com/v1", kinds: ["llm", "embedding"] },
  { provider_name: "Google Gemini", protocol: "gemini", base_url: "https://generativelanguage.googleapis.com", kinds: ["llm", "embedding"] },
  { provider_name: "Anthropic", protocol: "anthropic", base_url: "https://api.anthropic.com", kinds: ["llm"] },
  { provider_name: "通义千问 · 百炼", protocol: "openai", base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1", kinds: ["llm", "embedding"] },
  { provider_name: "Moonshot Kimi", protocol: "openai", base_url: "https://api.moonshot.cn/v1", kinds: ["llm"] },
  { provider_name: "智谱 GLM", protocol: "openai", base_url: "https://open.bigmodel.cn/api/paas/v4", kinds: ["llm", "embedding"] },
  { provider_name: "SiliconFlow", protocol: "openai", base_url: "https://api.siliconflow.cn/v1", kinds: ["llm", "embedding", "rerank"] },
  { provider_name: "OpenRouter", protocol: "openai", base_url: "https://openrouter.ai/api/v1", kinds: ["llm"] },
  { provider_name: "Jina AI", protocol: "openai", base_url: "https://api.jina.ai/v1", kinds: ["embedding", "rerank"] },
  { provider_name: "Cohere", protocol: "openai", base_url: "https://api.cohere.com/v2", kinds: ["rerank"] },
  { provider_name: "Ollama 本地", protocol: "openai", base_url: "http://127.0.0.1:11434/v1", kinds: ["llm", "embedding"] },
  { provider_name: "本地重排服务", protocol: "openai", base_url: "http://127.0.0.1:9997/v1", kinds: ["rerank"] },
  { provider_name: "本地哈希", protocol: "local_hash", base_url: "", kinds: ["embedding"] },
  { provider_name: "仅关键词检索", protocol: "disabled", base_url: "", kinds: ["embedding"] },
];

export function findService(kind: Kind, baseUrl: string, protocol: Provider["protocol"]) {
  const url = baseUrl.trim().replace(/\/+$/, "").replace(/\/(?:embeddings|rerank|chat\/completions)$/i, "");
  return providers.find(p => p.kinds.includes(kind) && p.base_url === url && p.protocol === protocol);
}

export function ServicePicker({ kind, baseUrl, protocol, onSelect }: {
  kind: Kind; baseUrl: string; protocol: LlmProtocol | EmbeddingProtocol; onSelect: (p: Provider) => void;
}) {
  const current = findService(kind, baseUrl, protocol);
  return <label className="v2-mc-field">
    <span className="v2-mc-label">{kind === "embedding" ? "检索方式或服务商" : "服务商"}</span>
    <select className="v2-mc-select" value={current?.provider_name ?? ""}
      onChange={event => onSelect(providers.find(p => p.provider_name === event.target.value) ??
        { provider_name: "", base_url: "", protocol: "openai" })}>
      {providers.filter(p => p.kinds.includes(kind)).map(p =>
        <option key={p.provider_name} value={p.provider_name}>{p.provider_name}</option>)}
      <option value="">自定义服务</option>
    </select>
  </label>;
}

export function ModelDirectory({ kind, baseUrl, protocol, providerId, apiKey, hasKey, value, onChange }: {
  kind: Kind; baseUrl: string; protocol: LlmProtocol; providerId?: string | undefined;
  apiKey: string; hasKey: boolean; value: string; onChange: (id: string) => void;
}) {
  const [result, setResult] = useState<DiscoverModelsResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [limit, setLimit] = useState(32);
  const [refresh, setRefresh] = useState(0);
  const lastRefresh = useRef(0);
  const current = useRef({ value, onChange });
  current.current = { value, onChange };
  useEffect(() => {
    const manual = refresh !== lastRefresh.current;
    lastRefresh.current = refresh;
    setResult(null);
    setLoading(false);
    setShowAll(false);
    setQuery("");
    setLimit(32);
    const provider = findService(kind, baseUrl, protocol);
    const auto = provider && (apiKey.trim() || (!current.current.value &&
      (hasKey || provider.base_url.startsWith("http://127.0.0.1:"))));
    if (!baseUrl.trim() || (!manual && !auto)) return;
    const request = new AbortController();
    const timer = setTimeout(async () => {
      setLoading(true);
      try {
        const response = await discoverProviderModels({
          kind, protocol, base_url: baseUrl.trim(), ...(providerId ? { provider_id: providerId } : {}),
          ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
        }, request.signal);
        if (request.signal.aborted) return;
        setResult(response);
        if (!response.models.length) setShowAll(true);
        if (!current.current.value.trim() && response.models[0]) current.current.onChange(response.models[0]);
      } catch {
        if (!request.signal.aborted) setResult({ models: [], warning: "读取目录失败，请检查服务地址和密钥，或手动填写模型 ID。" });
      } finally {
        if (!request.signal.aborted) setLoading(false);
      }
    }, manual ? 0 : 600);
    return () => { clearTimeout(timer); request.abort(); };
  }, [kind, baseUrl, protocol, providerId, apiKey, hasKey, refresh]);

  const listed = result ? [...result.models, ...(showAll ? result.others ?? [] : [])] : [];
  const filtered = listed.filter(id => id.toLowerCase().includes(query.toLowerCase().trim()));
  return <div className="v2-model-directory">
    <div className="v2-mc-input-group">
      <input className="v2-mc-input" value={value} aria-label="模型 ID" placeholder="从目录选择，或输入模型 ID"
        autoComplete="off" onChange={event => onChange(event.target.value)} />
      <button type="button" className="v2-btn-quiet" disabled={loading || !baseUrl.trim()}
        onClick={() => setRefresh(n => n + 1)}>{loading ? "读取中…" : "刷新目录"}</button>
    </div>
    <div className="v2-mc-hint" role="status">
      {loading ? "正在读取模型列表…" : result?.warning || (result
        ? result.models.length ? `匹配 ${result.models.length} 个模型 · 选择后测试连接`
          : listed.length ? "未识别到匹配的模型，请从完整目录选择。" : "列表为空，请手动填写模型 ID。"
        : findService(kind, baseUrl, protocol) && !hasKey && baseUrl.startsWith("https:")
          ? "输入密钥后自动读取目录。测试连接前不会调用模型。" : "刷新目录查看服务可用的模型，也可直接输入 ID。")}
    </div>
    {result && (result.models.length > 0 || !!result.others?.length) && <>
      <div className="v2-mc-input-group">
        <input className="v2-mc-input" type="search" aria-label="搜索模型目录" placeholder="按名称筛选"
          value={query} onChange={e => { setQuery(e.target.value); setLimit(32); }}/>
        {!!result.others?.length && !!result.models.length && <button type="button" className="v2-btn-quiet"
          aria-pressed={showAll} onClick={() => { setShowAll(!showAll); setLimit(32); }}>
          {showAll ? "仅看匹配" : `全部 ${result.models.length + result.others.length}`}</button>}
      </div>
      <div className="v2-directory-list">
        {filtered.slice(0, limit).map(id => <button key={id} type="button" aria-pressed={value === id}
          onClick={() => onChange(id)}>{id}</button>)}
        {!filtered.length && <span className="v2-mc-hint">没有匹配项</span>}
        {filtered.length > limit && <button type="button" onClick={() => setLimit(n => n + 64)}>显示更多</button>}
      </div>
    </>}
  </div>;
}
