/**
 * Chatbox 风格模型选择弹层：
 * - 按提供商分组折叠展示已配置且连通性测试通过的模型；
 * - 支持能力标识（推理 / 视觉 / 工具）、Fast/Main 路由标识与收藏星标；
 * - 底部集成搜索框、全部/收藏切换、「开启智能路由」开关与「+ 添加模型」入口；
 * - 严格零内联样式，完全兼容严格 CSP。
 */

import { useMemo, useState } from "react";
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
  WrenchIcon,
} from "./icons.tsx";

export interface ModelPickerPopoverProps {
  models: PublicLlmModel[];
  routing: LlmRoutingConfig | null;
  modelOverride: ChatModelOverride;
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
  models,
  routing,
  modelOverride,
  onSelectModel,
  onToggleSmartRouting,
  onToggleFavorite,
  onOpenModelSettings,
  onClose,
}: ModelPickerPopoverProps) {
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
    if (modelOverride === "auto") return routing?.default_model_id ?? mainModel?.id ?? null;
    return modelOverride;
  }, [smartRoutingActive, modelOverride, fastModel, mainModel, routing]);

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

  return (
    <div className="v2-model-picker open" role="dialog" aria-label="选择对话模型">
      <div className="v2-mp-header">
        <div className="v2-mp-header-left">
          <span className="v2-mp-title">可用模型</span>
          <span className="v2-mp-count">{verifiedModels.length}</span>
        </div>
        <button
          type="button"
          className="v2-mp-add-btn"
          onClick={() => {
            onClose();
            onOpenModelSettings();
          }}
        >
          <PlusIcon width={14} height={14} />
          <span>添加模型</span>
        </button>
      </div>

      <div className="v2-mp-list" role="listbox" aria-label="已验证模型列表">
        {verifiedModels.length === 0 ? (
          <div className="v2-mp-empty">
            <p className="v2-mp-empty-title">暂无已通过测试的模型</p>
            <p className="v2-mp-empty-desc">
              支持接入任意 OpenAI 兼容、Anthropic 与 Gemini 模型，测试通过后即可在此选用。
            </p>
            <button
              type="button"
              className="v2-mp-empty-cta"
              onClick={() => {
                onClose();
                onOpenModelSettings();
              }}
            >
              <PlusIcon width={14} height={14} />
              <span>前往模型配置</span>
            </button>
          </div>
        ) : filteredGroups.length === 0 ? (
          <div className="v2-mp-empty">
            <p className="v2-mp-empty-desc">
              {filterTab === "fav" ? "尚未收藏任何模型" : "未找到匹配的已验证模型"}
            </p>
          </div>
        ) : (
          filteredGroups.map((group) => {
            const collapsed = Boolean(collapsedProviders[group.providerId]) && query.trim() === "";
            return (
              <div key={group.providerId} className="v2-mp-group">
                <button
                  type="button"
                  className="v2-mp-group-head"
                  aria-expanded={!collapsed}
                  onClick={() => toggleGroup(group.providerId)}
                >
                  <span className="v2-mp-group-left">
                    {collapsed ? (
                      <ChevronRightIcon width={14} height={14} />
                    ) : (
                      <ChevronDownIcon width={14} height={14} />
                    )}
                    <span className={`v2-mp-proto proto-${group.protocol}`}>
                      {PROTOCOL_BADGE[group.protocol]}
                    </span>
                    <span className="v2-mp-group-name">{group.providerName}</span>
                  </span>
                  <span className="v2-mp-group-count">{group.items.length}</span>
                </button>

                {!collapsed ? (
                  <div className="v2-mp-group-items">
                    {group.items.map((model) => {
                      const isPinned = !smartRoutingActive && activePinnedId === model.id;
                      const isFast = routing?.fast_model_id === model.id;
                      const isMain = routing?.main_model_id === model.id;
                      return (
                        <div
                          key={model.id}
                          className={isPinned ? "v2-mp-row selected" : "v2-mp-row"}
                        >
                          <button
                            type="button"
                            role="option"
                            aria-selected={isPinned}
                            className="v2-mp-row-main"
                            title={`${model.provider_name} · ${model.model_id}${model.last_latency_ms ? ` · ${model.last_latency_ms}ms` : ""}`}
                            onClick={() => {
                              onSelectModel(model.id);
                              onClose();
                            }}
                          >
                            <span className="v2-mp-row-name">{model.display_name}</span>
                            <span className="v2-mp-caps">
                              {model.capabilities.vision ? (
                                <span className="v2-mp-cap cap-vision" title="视觉理解">
                                  <EyeIcon width={13} height={13} />
                                </span>
                              ) : null}
                              {model.capabilities.reasoning ? (
                                <span className="v2-mp-cap cap-reason" title="深度推理">
                                  <BulbIcon width={13} height={13} />
                                </span>
                              ) : null}
                              {model.capabilities.tools ? (
                                <span className="v2-mp-cap cap-tool" title="工具调用">
                                  <WrenchIcon width={12} height={12} />
                                </span>
                              ) : null}
                              {isFast ? (
                                <span className="v2-mp-role-tag" title="智能路由简单/快速档">
                                  简单
                                </span>
                              ) : null}
                              {isMain ? (
                                <span className="v2-mp-role-tag main" title="智能路由复杂/深度档">
                                  复杂
                                </span>
                              ) : null}
                            </span>
                            {isPinned ? <span className="v2-mp-check">✓</span> : null}
                          </button>

                          <button
                            type="button"
                            className={model.favorite ? "v2-mp-star active" : "v2-mp-star"}
                            title={model.favorite ? "取消收藏" : "收藏模型"}
                            aria-label={model.favorite ? "取消收藏" : "收藏模型"}
                            onClick={(event) => {
                              event.stopPropagation();
                              onToggleFavorite(model.id, !model.favorite);
                            }}
                          >
                            <StarIcon width={14} height={14} filled={model.favorite} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      {/* Chatbox 风格底部检索栏 + 智能路由开关 */}
      <div className="v2-mp-footer">
        <div className="v2-mp-search-row">
          <div className="v2-mp-search-box">
            <SearchIcon width={14} height={14} />
            <input
              type="text"
              className="v2-mp-search-input"
              placeholder="搜索模型或提供商..."
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              aria-label="搜索已验证模型"
            />
          </div>
          <div className="v2-mp-seg">
            <button
              type="button"
              className={filterTab === "all" ? "v2-mp-seg-btn active" : "v2-mp-seg-btn"}
              onClick={() => setFilterTab("all")}
            >
              全部
            </button>
            <button
              type="button"
              className={filterTab === "fav" ? "v2-mp-seg-btn active" : "v2-mp-seg-btn"}
              onClick={() => setFilterTab("fav")}
            >
              收藏
            </button>
          </div>
        </div>

        <div className="v2-mp-route-row">
          <div className="v2-mp-route-info">
            <span className="v2-mp-route-title">开启智能路由</span>
            <span className="v2-mp-route-sub">
              {fastModel && mainModel
                ? `简单: ${fastModel.display_name} · 复杂: ${mainModel.display_name}`
                : "在设置 → 模型配置中指定简单与复杂模型"}
            </span>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={smartRoutingActive}
            aria-label="开启智能路由"
            className={smartRoutingActive ? "v2-switch on" : "v2-switch"}
            disabled={verifiedModels.length === 0}
            onClick={() => onToggleSmartRouting(!smartRoutingActive)}
          >
            <span className="v2-switch-thumb" />
          </button>
        </div>
      </div>
    </div>
  );
}
