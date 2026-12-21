import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { UiLanguage } from "../lib/theme.ts";
import type {
  ChatModelOverride,
  LlmProtocol,
  LlmRoutingConfig,
  PublicLlmModel,
} from "../lib/types.ts";
import {
  BulbIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  EyeIcon,
  PlusIcon,
  SearchIcon,
  StarIcon,
  CheckIcon,
  WrenchIcon,
} from "./icons.tsx";

export interface ModelPickerPopoverProps {
  language: UiLanguage;
  models: PublicLlmModel[];
  routing: LlmRoutingConfig | null;
  modelOverride: ChatModelOverride;
  saving: boolean;
  onSelectModel: (modelId: string) => void;
  onToggleSmartRouting: (enabled: boolean) => void;
  onToggleFavorite: (modelId: string, favorite: boolean) => void;
  onOpenModelSettings: () => void;
  onClose: () => void;
}

const PROTOCOL_BADGE: Record<LlmProtocol, string> = {
  openai: "OAI",
  anthropic: "ANT",
  gemini: "GEM",
};

export function ModelPickerPopover({
  language,
  models,
  routing,
  modelOverride,
  saving,
  onSelectModel,
  onToggleSmartRouting,
  onToggleFavorite,
  onOpenModelSettings,
  onClose,
}: ModelPickerPopoverProps) {
  const en = language === "en";
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [filterTab, setFilterTab] = useState<"all" | "fav">("all");
  const [collapsedProviders, setCollapsedProviders] = useState<Record<string, boolean>>({});

  const verifiedModels = useMemo(() => models.filter((m) => m.verified), [models]);

  const smartRoutingActive =
    modelOverride === "auto" && (routing ? routing.smart_routing_enabled : true);

  const fastModel = useMemo(
    () => verifiedModels.find((m) => m.id === routing?.fast_model_id) ?? verifiedModels[0] ?? null,
    [verifiedModels, routing],
  );
  const mainModel = useMemo(
    () => verifiedModels.find((m) => m.id === routing?.main_model_id) ?? fastModel,
    [verifiedModels, routing, fastModel],
  );

  const activePinnedId = useMemo(() => {
    if (smartRoutingActive) return null;
    if (modelOverride === "fast") return fastModel?.id ?? null;
    if (modelOverride === "main") return mainModel?.id ?? null;
    if (modelOverride === "auto") return verifiedModels.find(m => m.id === routing?.default_model_id)?.id ?? verifiedModels[0]?.id ?? null;
    return verifiedModels.find(m => m.id === modelOverride || m.model_id === modelOverride)?.id ?? null;
  }, [smartRoutingActive, modelOverride, fastModel, mainModel, routing, verifiedModels]);

  const filteredGroups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = verifiedModels.filter((m) => {
      if (filterTab === "fav" && !m.favorite) return false;
      if (!q) return true;
      return (
        m.display_name.toLowerCase().includes(q) ||
        m.model_id.toLowerCase().includes(q) ||
        m.provider_name.toLowerCase().includes(q) ||
        m.protocol.toLowerCase().includes(q)
      );
    });

    const map = new Map<
      string,
      { providerId: string; providerName: string; protocol: LlmProtocol; items: PublicLlmModel[] }
    >();
    for (const item of filtered) {
      const group = map.get(item.provider_id) ?? {
        providerId: item.provider_id,
        providerName: item.provider_name,
        protocol: item.protocol,
        items: [],
      };
      group.items.push(item);
      map.set(item.provider_id, group);
    }
    return [...map.values()];
  }, [verifiedModels, query, filterTab]);

  const toggleGroup = (providerId: string) => {
    setCollapsedProviders((prev) => ({ ...prev, [providerId]: !prev[providerId] }));
  };

  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    el.scrollTop = 0;
    if (!query.trim()) {
      el.querySelector(".v2-mp-row.selected")?.scrollIntoView({ block: "nearest" });
    }
  }, [activePinnedId, query, filterTab]);

  const count = filteredGroups.reduce((total, group) => total + group.items.length, 0);
  const routes = fastModel && mainModel
    ? fastModel.id === mainModel.id
      ? (en ? "Both routes · " : "简单与复杂 · ") + fastModel.display_name
      : (en ? "Simple " : "简单 ") + fastModel.display_name + (en ? " · Complex " : " · 复杂 ") + mainModel.display_name
    : (en ? "Configure routing in settings" : "请先在设置中配置模型");

  function select(id: string) {
    onSelectModel(id);
    onClose();
  }

  return (
    <div className="v2-model-picker open" role="dialog" aria-label={en ? "Choose model" : "选择对话模型"}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (query) {
            setQuery("");
            search.current?.focus();
          } else onClose();
          return;
        }
        const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(".v2-mp-row-main")];
        const fromSearch = event.target === search.current;
        const index = rows.indexOf(event.target as HTMLButtonElement);
        if (fromSearch && event.key === "Enter") {
          // This dialog is inside the message form. Never submit the draft from search.
          event.preventDefault();
          rows[0]?.click();
        }
        if ((!fromSearch && index < 0) || !["ArrowDown", "ArrowUp"].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === "ArrowDown" ? index + 1 : fromSearch ? rows.length - 1 : index - 1;
        (rows[next] ?? search.current)?.focus();
      }}
    >
      <div className="v2-mp-header">
        <strong>{en ? "Models" : "对话模型"}</strong>
        <span className="v2-mp-count" aria-live="polite">{count}</span>
        <button type="button" className="v2-mp-add-btn" autoFocus={!verifiedModels.length}
          onClick={() => { onClose(); onOpenModelSettings(); }}>
          <PlusIcon width={15} height={15} />{en ? "Add model" : "添加模型"}
        </button>
      </div>
      {verifiedModels.length > 0 && (
        <div className="v2-mp-search-row">
          <div className="v2-mp-search-box">
            <SearchIcon width={15} height={15} />
            <input ref={search} autoFocus type="search" className="v2-mp-search-input"
              placeholder={en ? "Model or provider" : "搜索模型或提供商"} value={query}
              onChange={event => { setQuery(event.target.value); setCollapsedProviders({}); }}
              aria-label={en ? "Search verified models" : "搜索已验证模型"} />
          </div>
          <div className="v2-seg-pills">
            {(["all", "fav"] as const).map(tab => (
              <button key={tab} type="button" aria-pressed={filterTab === tab}
                className={filterTab === tab ? "v2-seg-pill active" : "v2-seg-pill"}
                onClick={() => { setFilterTab(tab); setCollapsedProviders({}); }}>
                {tab === "all" ? (en ? "All" : "全部") : (en ? "Saved" : "收藏")}
              </button>
            ))}
          </div>
        </div>
      )}
      <div ref={list} className="v2-mp-list">
        {verifiedModels.length === 0 ? (
          <p className="v2-mp-empty">{en ? "Add a model and test its connection first." : "添加模型并测试连接后，即可在这里选择。"}</p>
        ) : filteredGroups.length === 0 ? (
          <p className="v2-mp-empty" role="status">
            {filterTab === "fav" && !query.trim()
              ? (en ? "Use the star to save a model." : "点击模型旁的星标即可收藏。")
              : (en ? "No matching models." : "没有匹配的模型")}
          </p>
        ) : filteredGroups.map(group => {
          const collapsed = Boolean(collapsedProviders[group.providerId]);
          return (
            <div key={group.providerId} className="v2-mp-group">
              <button type="button" className="v2-mp-group-head" aria-expanded={!collapsed}
                onClick={() => toggleGroup(group.providerId)}>
                {collapsed ? <ChevronRightIcon width={14} height={14} /> : <ChevronDownIcon width={14} height={14} />}
                <span className="v2-mp-group-name" title={group.providerName}>{group.providerName}</span>
                <span className="v2-mp-proto">{PROTOCOL_BADGE[group.protocol]}</span>
                <span className="v2-mp-group-count">{group.items.length}</span>
              </button>
              {!collapsed && group.items.map(model => {
                const pinned = activePinnedId === model.id;
                const fast = routing?.fast_model_id === model.id;
                const main = routing?.main_model_id === model.id;
                const role = fast && main ? (en ? "Both routes" : "双档") :
                  fast ? (en ? "Simple" : "简单") : main ? (en ? "Complex" : "复杂") : "";
                const saveLabel = model.favorite ? (en ? "Unsave" : "取消收藏") : (en ? "Save" : "收藏模型");
                return (
                  <div key={model.id} className={pinned ? "v2-mp-row selected" : "v2-mp-row"}>
                    <button type="button" disabled={saving} aria-pressed={pinned} className="v2-mp-row-main"
                      title={[model.provider_name, model.model_id, model.last_latency_ms && model.last_latency_ms + " ms"].filter(Boolean).join(" · ")}
                      onClick={() => select(model.id)}>
                      <span className="v2-mp-name">
                        <span>{model.display_name}</span>
                        {model.display_name !== model.model_id && <small>{model.model_id}</small>}
                      </span>
                      <span className="v2-mp-caps">
                        {model.capabilities.vision && <span title={en ? "Vision" : "视觉理解"}><EyeIcon width={14} height={14} /></span>}
                        {model.capabilities.reasoning && <span title={en ? "Reasoning" : "深度推理"}><BulbIcon width={14} height={14} /></span>}
                        {model.capabilities.tools && <span title={en ? "Tools" : "工具调用"}><WrenchIcon width={14} height={14} /></span>}
                        {role && <span className="v2-mp-role-tag">{role}</span>}
                      </span>
                      <span className="v2-mp-check">{pinned && <CheckIcon width={16} height={16} />}</span>
                    </button>
                    <button type="button" disabled={saving} className={model.favorite ? "v2-mp-star active" : "v2-mp-star"}
                      title={saveLabel} aria-label={saveLabel + " · " + model.display_name} aria-pressed={model.favorite}
                      onClick={() => onToggleFavorite(model.id, !model.favorite)}>
                      <StarIcon width={15} height={15} filled={model.favorite} />
                    </button>
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
      {verifiedModels.length > 0 && (
        <div className="v2-mp-route-row">
          <div className="v2-mp-route-info">
            <strong>{en ? "Smart routing" : "智能路由"}</strong>
            <span title={routes}>{routes}</span>
          </div>
          <button type="button" role="switch" disabled={saving} aria-checked={smartRoutingActive}
            aria-label={en ? "Smart routing" : "开启智能路由"}
            className={smartRoutingActive ? "v2-switch on" : "v2-switch"}
            onClick={() => onToggleSmartRouting(!smartRoutingActive)}>
            <span className="v2-switch-thumb" />
          </button>
        </div>
      )}
    </div>
  );
}
