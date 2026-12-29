import { useEffect, useRef, useState } from "react";
import { settingsConflict } from "../lib/model-services.ts";
import { ApiError, fetchModelRegistry, updateModelRouting } from "../lib/api.ts";
import type { BackgroundModelSlot, ModelRegistrySnapshot, PublicLlmModel } from "../lib/types.ts";
import { ConfirmAction } from "./ActionMenu.tsx";

const slots = ["preference_model_id", "summary_model_id", "translation_model_id"] as const;
type Choice = { slot: BackgroundModelSlot; id: string | null; revision: string };

function destination(model: PublicLlmModel) {
  try { return `${model.model_id} · ${new URL(model.base_url).host}`; }
  catch { return model.model_id; }
}

export function BackgroundModelSlots({ registry, localOwner, en, onRegistryUpdated, onBusy, onNotify }: {
  registry: ModelRegistrySnapshot;
  localOwner: boolean;
  en: boolean;
  onRegistryUpdated: (snapshot: ModelRegistrySnapshot) => void;
  onBusy: (busy: boolean) => void;
  onNotify?: ((message: string) => void) | undefined;
}) {
  const t = (zh: string, english: string) => en ? english : zh;
  const [pending, setPending] = useState<Choice>();
  const [failure, setFailure] = useState<{ choice: Choice; refresh: boolean; conflict?: string | undefined }>();
  const [saving, setSaving] = useState(false);
  const lock = useRef(false);
  const inputs = useRef<Partial<Record<BackgroundModelSlot, HTMLSelectElement | null>>>({});
  const revision = registry.background_revision;
  const live = useRef(revision);
  live.current = revision;
  useEffect(() => {
    live.current = revision;
    return () => { live.current = undefined; };
  }, [revision]);
  const { routing, unavailable_background: paused = [] } = registry;
  const models = registry.llm_models.filter(model => model.verified);
  const labels = {
    preference_model_id: t("偏好归纳", "Preference review"),
    summary_model_id: t("摘要", "Summaries"),
    translation_model_id: t("LLM 翻译", "LLM translation"),
  };
  const content = {
    preference_model_id: t("归纳时可能发送对话片段。切换归纳模型后，外部客户端需重新授权。", "Review may send conversation excerpts. A model change requires new consent for each external client."),
    summary_model_id: t("可能发送待压缩的对话、文档片段、图谱资料及发现页文章。", "This may send chat history for compression, document excerpts, graph material and Discover articles."),
    translation_model_id: t("仅在发现页选用模型翻译时发送文章。离线翻译不受影响。", "Discover sends article text only in LLM translation mode. Offline translation stays offline."),
  };
  const follow = t("跟随原路由", "Follow routing");
  const destinationOf = (choice: Choice) => {
    const ids = choice.id ? [choice.id] : routing.smart_routing_enabled
      ? [routing.fast_model_id ?? routing.main_model_id, ...(choice.slot === "summary_model_id" ? [routing.main_model_id] : [])]
      : [routing.default_model_id ?? routing.main_model_id ?? routing.fast_model_id];
    const targets = ids.map(id => models.find(m => m.id === id) ?? models[0]).filter(Boolean).map(destination);
    return [!choice.id && follow, ...new Set(targets)].filter(Boolean).join(" · ");
  };
  const apply = async (choice: Choice, refresh = false) => {
    if (lock.current || !localOwner || !revision) return;
    setPending(undefined);
    if (!refresh && choice.revision !== revision) return setFailure({ choice, refresh: true });
    lock.current = true;
    setSaving(true);
    setFailure(undefined);
    onBusy(true);
    try {
      const result = refresh ? await fetchModelRegistry() : (await updateModelRouting({
        [choice.slot]: choice.id, expected_background_revision: choice.revision,
      })).registry;
      if (live.current !== revision) return;
      if (!refresh && (!result.background_revision || result.routing[choice.slot] !== choice.id ||
          result.unavailable_background?.includes(choice.slot))) {
        return setFailure({ choice, refresh: true });
      }
      onRegistryUpdated(result);
      onNotify?.(refresh ? t("模型列表已刷新，请重新选择", "Models refreshed. Choose again.") :
        t("后台模型已保存", "Background model saved"));
    } catch (error) {
      if (live.current === revision) setFailure({ choice, conflict: settingsConflict(en, error), refresh: refresh ||
        (error instanceof ApiError && ["BACKGROUND_MODEL_CHANGED", "MODEL_NOT_FOUND", "MODEL_NOT_VERIFIED"].includes(error.code)) });
    } finally {
      lock.current = false;
      setSaving(false);
      onBusy(false);
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) inputs.current[choice.slot]?.focus();
      });
    }
  };
  const stale = failure && (failure.refresh || failure.choice.revision !== revision);
  if (!models.length && !paused.length) return null;
  return <section className="v2-mc-card">
    <div>
      <div className="v2-mc-card-title">{t("后台任务模型", "Background models")}</div>
      <div className="v2-mc-card-desc">{!localOwner
        ? t("请在本机以主人身份修改。", "Only the owner on this device can make changes.")
        : !revision ? t("请更新本地服务后再设置。", "Update the local service to change these settings.")
        : t("可单独指定已验证的模型。不会开启新的任务或授权。", "Assign verified models independently. This does not enable tasks or grant permissions.")}</div>
    </div>
    <div className="v2-mc-route-grid v2-background-models">
      {slots.map(slot => <label className="v2-mc-field" key={slot}>
        <span className="v2-mc-label">{labels[slot]}</span>
        <select ref={element => { inputs.current[slot] = element; }} className="v2-mc-select" aria-label={labels[slot]}
          disabled={!localOwner || !revision || saving} value={paused.includes(slot) ? "__paused" : routing[slot] ?? ""}
          onChange={e => {
            if (!revision || lock.current || !localOwner) return;
            setFailure(undefined);
            setPending({ slot, id: e.target.value || null, revision });
          }}>
          {paused.includes(slot) && <option value="__paused" disabled>{t("已暂停，请重选", "Paused. Choose again")}</option>}
          <option value="">{follow}</option>
          {models.map(model => <option key={model.id} value={model.id}>{model.display_name} · {model.provider_name}</option>)}
        </select>
      </label>)}
    </div>
    {paused.length > 0 && <div className="v2-mc-card-desc" role="status">
      {t("原服务已变更或不可用，暂停的任务不会改用其他模型。", "The original service changed or is unavailable. Paused tasks will not use another model.")}
    </div>}
    {saving && <div role="status">{t("正在更新…", "Updating…")}</div>}
    {failure && <div className="v2-mc-banner err" role="alert">
      {failure.conflict ?? (stale ? t("模型配置可能已变化，请刷新后重选。", "Model settings may have changed. Refresh and choose again.")
        : t("未能确认保存，请重试。", "Could not confirm the change. Try again."))}
      {!failure.conflict && <button type="button" className="v2-btn-pill" onClick={() => {
        if (stale) void apply(failure.choice, true);
        else setPending(failure.choice);
      }}>{stale ? t("刷新", "Refresh") : t("重试", "Retry")}</button>}
    </div>}
    {pending && <ConfirmAction title={en ? `Change ${labels[pending.slot]}?` : `更改「${labels[pending.slot]}」模型？`}
      explanation={`${destinationOf(pending)}${en ? "." : "。"} ${content[pending.slot]} ${t("服务商可能收费。", "Provider charges may apply.")}`}
      cancel={t("取消", "Cancel")} confirm={t("确认保存", "Confirm and save")} destructive={false}
      onCancel={() => setPending(undefined)} onConfirm={() => void apply(pending)} />}
  </section>;
}
