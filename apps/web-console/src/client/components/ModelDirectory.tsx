import { useEffect, useRef, useState } from "react";
import { discoverProviderModels } from "../lib/api.ts";
import type { DiscoverModelsResult, LlmProtocol, EmbeddingProtocol } from "../lib/types.ts";

import { directoryWarning, findService, providerLabel, providers, serviceSelection, singleModel, type Kind, type Provider } from "../lib/model-services.ts";

export function ServicePicker({ en, kind, baseUrl, protocol, onSelect }: {
  en: boolean; kind: Kind; baseUrl: string | null; protocol: LlmProtocol | EmbeddingProtocol; onSelect: (p: Provider) => void;
}) {
  const tr = (zh: string, english: string) => en ? english : zh;
  const current = serviceSelection(kind, baseUrl, protocol);
  const services = providers.filter(p => p.kinds.includes(kind)).sort((a, b) =>
    providerLabel(a.provider_name, en).localeCompare(providerLabel(b.provider_name, en), en ? "en" : "zh-CN"));
  return <label className="v2-mc-field">
    <span className="v2-mc-label">{kind === "embedding" ? tr("检索方式或服务商", "Search method or provider") : tr("服务商", "Provider")}</span>
    <select className="v2-mc-select" value={current}
      onChange={event => onSelect(services.find(p => p.provider_name === event.target.value) ??
        { provider_name: "", base_url: "", protocol: "openai" })}>
      <option value="" disabled>{kind === "embedding" ? tr("请选择检索方式或服务商", "Select a search method or provider") : tr("请选择服务商", "Select a provider")}</option>
      {services.map(p =>
        <option key={p.provider_name} value={p.provider_name}>{providerLabel(p.provider_name, en)}</option>)}
      <option value="custom">{tr("自定义服务", "Custom service")}</option>
    </select>
  </label>;
}

export function ModelDirectory({ en, kind, baseUrl, protocol, providerId, apiKey, hasKey, value, onChange }: {
  en: boolean; kind: Kind; baseUrl: string; protocol: LlmProtocol; providerId?: string | undefined;
  apiKey: string; hasKey: boolean; value: string; onChange: (id: string) => void;
}) {
  const tr = (zh: string, english: string) => en ? english : zh;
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
        const only = singleModel(response);
        if (!current.current.value.trim() && only) current.current.onChange(only);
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
      <input className="v2-mc-input" value={value} aria-label={tr("模型 ID", "Model ID")} placeholder={tr("从目录选择，或输入模型 ID", "Select a model or enter its ID")}
        disabled={!baseUrl.trim()}
        autoComplete="off" onChange={event => onChange(event.target.value)} />
      <button type="button" className="v2-btn-quiet" disabled={loading || !baseUrl.trim()}
        onClick={() => setRefresh(n => n + 1)}>{loading ? tr("读取中…", "Loading…") : tr("刷新目录", "Refresh list")}</button>
    </div>
    <div className="v2-mc-hint" role="status">
      {loading ? tr("正在读取模型列表…", "Loading models…") : (result?.warning && directoryWarning(result.warning, en)) || (result
        ? result.models.length ? tr(`匹配 ${result.models.length} 个模型 · 选择后测试连接`, `Matching models (${result.models.length}) · Select a model and test the connection.`)
          : listed.length ? tr("未识别到匹配的模型，请从完整目录选择。", "No matching models found. Choose from the full list.") : tr("列表为空，请手动填写模型 ID。", "No models listed. Enter a model ID manually.")
        : findService(kind, baseUrl, protocol) && !hasKey && baseUrl.startsWith("https:")
          ? tr("输入密钥后自动读取目录。测试连接前不会调用模型。", "Enter an API key to load models. Model requests start when you test the connection.") : tr("刷新目录查看服务可用的模型，也可直接输入 ID。", "Refresh to see available models or enter a model ID."))}
    </div>
    {result && (result.models.length > 0 || !!result.others?.length) && <>
      <div className="v2-mc-input-group">
        <input className="v2-mc-input" type="search" aria-label={tr("搜索模型目录", "Search model list")} placeholder={tr("按名称筛选", "Filter by name")}
          value={query} onChange={e => { setQuery(e.target.value); setLimit(32); }}/>
        {!!result.others?.length && !!result.models.length && <button type="button" className="v2-btn-quiet"
          aria-pressed={showAll} onClick={() => { setShowAll(!showAll); setLimit(32); }}>
          {showAll ? tr("仅看匹配", "Show matches") : tr(`全部 ${result.models.length + result.others.length}`, `All ${result.models.length + result.others.length}`)}</button>}
      </div>
      <div className="v2-directory-list">
        {filtered.slice(0, limit).map(id => <button key={id} type="button" aria-pressed={value === id}
          onClick={() => onChange(id)}>{id}</button>)}
        {!filtered.length && <span className="v2-mc-hint">{tr("没有匹配项", "No matches")}</span>}
        {filtered.length > limit && <button type="button" onClick={() => setLimit(n => n + 64)}>{tr("显示更多", "Show more")}</button>}
      </div>
    </>}
  </div>;
}
