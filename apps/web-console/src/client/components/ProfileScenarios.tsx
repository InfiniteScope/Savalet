import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ProfileScenario, ScenarioChange } from "@savalet/contracts";
import { ApiError, profileScenarios } from "../lib/api.ts";
import { BulbIcon, ChevronLeftIcon, ChevronRightIcon } from "./icons.tsx";

type SuggestedScenario = ProfileScenario & { suggestion: NonNullable<ProfileScenario["suggestion"]> };

export function useScenarios(revision?: unknown) {
  const [data, setData] = useState<ProfileScenario[]>([]);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const version = useRef(0);
  useEffect(() => {
    const id = ++version.current;
    void profileScenarios().then(data => {
      if (id !== version.current) return;
      setData(data);
      setFailed(false);
    }, () => { if (id === version.current) setFailed(true); });
    return () => { version.current++; };
  }, [revision, reload]);
  // Keep proposals out of every scope picker and export, including after a mutation.
  const items = useMemo(() => data.filter(item => !item.suggestion), [data]);
  const suggestions = useMemo(() => data.filter((item): item is SuggestedScenario => !!item.suggestion), [data]);
  return { items, suggestions, failed, retry() { setFailed(false); setReload(n => n + 1); }, replace(data: ProfileScenario[]) {
    version.current++;
    setFailed(false);
    setData(data);
  } };
}

export function ScenarioSuggestions({ suggestions, en, disabled, onDecision }: {
  suggestions: SuggestedScenario[];
  en: boolean;
  disabled: boolean;
  onDecision(next: ProfileScenario[], accepted?: SuggestedScenario): void;
}) {
  const [selected, setSelected] = useState("");
  const [editing, setEditing] = useState<SuggestedScenario>();
  // The owner may start typing while a decision is in flight. Let the latest
  // form state determine whether to open a composer or navigate to Review.
  const latestDecision = useRef(onDecision);
  useLayoutEffect(() => { latestDecision.current = onDecision; }, [onDecision]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const t = (zh: string, english: string) => en ? english : zh;
  const index = Math.max(0, suggestions.findIndex(item => item.scope === selected));
  const item = suggestions[index];
  if (!item) return null;
  const { conversations, documents, drafts } = item.suggestion;
  const sources = [
    conversations && t(conversations + " 段对话", conversations + (conversations === 1 ? " chat" : " chats")),
    documents && t(documents + " 份资料", documents + (documents === 1 ? " document" : " documents")),
  ].filter(Boolean).join(" · ");
  const busy = disabled || saving;
  function move(step: number) {
    setSelected(suggestions[(index + step + suggestions.length) % suggestions.length].scope);
    setError("");
  }
  async function decide(action: "accept" | "dismiss") {
    if (busy) return;
    setSaving(true);
    setError("");
    try {
      const next = await profileScenarios({ action, scope: item.scope });
      latestDecision.current(next, action === "accept" ? item : undefined);
    } catch (reason) {
      setError(reason instanceof ApiError && reason.detail ? reason.detail :
        t("暂时无法处理这条建议，请稍后重试。", "Couldn't update this suggestion. Try again later."));
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="prof-scene-suggestions" aria-label={t("场景建议", "Suggested scenarios")}>
      <div className="prof-suggestion-meta">
        <BulbIcon width={15} height={15} />{t("场景建议", "Suggested scenario")}
        {suggestions.length > 1 && <div className="prof-suggestion-pager">
          <button type="button" className="v2-icon-btn" disabled={saving} onClick={() => move(-1)}
            aria-label={t("上一条场景建议", "Previous scenario")}><ChevronLeftIcon width={14} height={14} /></button>
          <span>{index + 1} / {suggestions.length}</span>
          <button type="button" className="v2-icon-btn" disabled={saving} onClick={() => move(1)}
            aria-label={t("下一条场景建议", "Next scenario")}><ChevronRightIcon width={14} height={14} /></button>
        </div>}
      </div>
      <div className="prof-suggestion-body" aria-live="polite" aria-atomic="true">
        <div className="prof-suggestion-source"><strong>{item.label}</strong><span>{sources}</span></div>
        {item.keywords.length > 0 && <p>{t("也会匹配", "Also matches ")}{item.keywords.map(word =>
          t("「" + word + "」", "“" + word + "”")).join(t("、", ", "))}</p>}
        <p>{drafts
          ? t("采纳后会归入 " + drafts + " 条待审偏好，仍需你确认。已生效的偏好保持不变。",
            drafts + (drafts === 1 ? " preference will move here for review." : " preferences will move here for review.") + " Active preferences stay unchanged.")
          : t("暂无待审偏好。采纳后可以为这个场景添加偏好，已有偏好保持不变。",
            "No pending preferences yet. You can add one after accepting. Active preferences stay unchanged.")}</p>
      </div>
      <div className="prof-suggestion-actions">
        <button type="button" className="prof-link" onClick={() => void decide("dismiss")} disabled={busy}
          title={t("不再建议这个场景", "Stop suggesting this scenario")}>{t("忽略", "Dismiss")}</button>
        <button type="button" className="ghost-btn prof-btn-xs" disabled={busy}
          onClick={() => { setEditing(item); setError(""); }}>{t("调整", "Edit")}</button>
        <button type="button" className="primary-btn prof-btn-xs" disabled={busy}
          onClick={() => void decide("accept")}>{t("采纳场景", "Accept scenario")}</button>
      </div>
      {error && <p className="prof-scene-error" role="alert">{error}</p>}
      {editing && <ScenarioManager scenarios={[]} initial={editing} en={en} onClose={() => setEditing(undefined)}
        onSave={next => { setEditing(undefined); latestDecision.current(next, editing); }} />}
    </section>
  );
}

export function ScenarioManager({ scenarios, initial, en, onClose, onSave }: {
  scenarios: ProfileScenario[];
  initial?: ProfileScenario;
  en: boolean;
  onClose(): void;
  onSave(next: ProfileScenario[], selected?: string, removed?: string): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [editing, setEditing] = useState(initial);
  const [label, setLabel] = useState(initial?.label ?? "");
  const [keywords, setKeywords] = useState(initial?.keywords.join(", ") ?? "");
  const [confirm, setConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const t = (zh: string, english: string) => en ? english : zh;
  const suggestion = editing?.suggestion;
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    field.current?.focus();
    return () => node.close();
  }, []);
  function pick(item?: ProfileScenario) {
    setEditing(item);
    setLabel(item?.label ?? "");
    setKeywords(item?.keywords.join(", ") ?? "");
    setError("");
    setConfirm(false);
    field.current?.focus();
  }
  async function save(remove = false) {
    if (saving) return;
    const data = { label: label.trim(), keywords: keywords.split(/[,，、;；\n]/).map(k => k.trim()).filter(Boolean) };
    let change: ScenarioChange;
    if (!editing) change = { action: "create", ...data };
    else if (suggestion) change = { action: "accept", scope: editing.scope, ...data };
    else if (remove) change = { action: "delete", scope: editing.scope };
    else change = { action: "update", scope: editing.scope, ...data };
    setSaving(true);
    setError("");
    try {
      const next = await profileScenarios(change);
      const selected = editing?.scope ?? next.find(s => s.label === data.label)?.scope;
      onSave(next, remove ? undefined : selected, remove ? editing?.scope : undefined);
    } catch (reason) {
      setError(reason instanceof ApiError && reason.detail ? reason.detail :
        t("保存失败，请检查名称和关键词后重试。", "Couldn't save. Check the name and keywords and try again."));
      setSaving(false);
      setConfirm(false);
    }
  }
  return (
    <dialog className="prof-scenes" ref={dialog} aria-labelledby="prof-scenes-title"
      onCancel={e => { e.preventDefault(); if (!saving) onClose(); }}
      onKeyDown={e => e.stopPropagation()}>
      <form onSubmit={e => { e.preventDefault(); if (!confirm) void save(); }}>
        <h2 id="prof-scenes-title">{suggestion ? t("调整场景建议", "Edit suggested scenario") : t("我的场景", "My scenarios")}</h2>
        <p>{suggestion?.drafts
          ? t("采纳后会归入原建议匹配的 " + suggestion.drafts + " 条待审偏好。改动只影响以后的匹配。",
            "The original matches will still need review. Your edits apply to future matches.")
          : t("场景名能帮助 Savalet 选用合适的偏好。开启本机语义匹配后，换个说法也能找到相关场景。",
            "Scenario names help Savalet find relevant preferences. Local semantic matching can also recognize different wording.")}</p>
        {scenarios.length > 0 && <div className="prof-scene-list">
          <button type="button" className="prof-preset-chip" aria-pressed={!editing} disabled={saving}
            onClick={() => pick()}>＋ {t("新建", "New")}</button>
          {scenarios.map(s => <button type="button" className="prof-preset-chip" key={s.scope}
            disabled={saving} aria-pressed={s.scope === editing?.scope} onClick={() => pick(s)}>{s.label}</button>)}
        </div>}
        <label>{t("场景名称", "Name")}
          <input className="text-input" required maxLength={32} ref={field} value={label}
            disabled={saving || confirm} onChange={e => setLabel(e.target.value)}
            placeholder={t("例如，家庭旅行", "e.g. Family trips")} />
        </label>
        <label>{t("关键词（可选）", "Keywords (optional)")}
          <input className="text-input" value={keywords} maxLength={420} disabled={saving || confirm}
            onChange={e => setKeywords(e.target.value)} placeholder={t("亲子游，带孩子出行", "Travel with kids, family holiday")} />
        </label>
        <p>{editing && !editing.custom && !suggestion
          ? t("保存后将按你写的名称和关键词匹配，原有偏好会保留。", "Saving replaces automatic matching for this scenario and keeps its preferences.")
          : t("用逗号分隔，最多 12 个。两个字以上的名称和关键词可自动匹配。", "Separate up to 12 keywords with commas. Use at least two characters for matching.")}</p>
        {error && <p className="prof-scene-error" role="alert">{error}</p>}
        {confirm && <p role="alert">{t("确定删除这个场景吗？", "Delete this scenario?")}</p>}
        <div className="prof-scene-actions">
          {editing?.custom && !suggestion && <button className="ghost-btn prof-scene-remove" type="button" disabled={saving}
            onClick={() => confirm ? void save(true) : setConfirm(true)}>
            {confirm ? t("确认删除", "Confirm delete") : t("删除场景", "Delete")}
          </button>}
          <button className="ghost-btn" type="button" disabled={saving}
            onClick={() => confirm ? setConfirm(false) : onClose()}>{t("取消", "Cancel")}</button>
          {!confirm && <button type="submit" className="primary-btn" disabled={saving || !label.trim()}>
            {suggestion ? t("采纳场景", "Accept scenario") : editing ? t("保存修改", "Save") : t("创建场景", "Create")}
          </button>}
        </div>
      </form>
    </dialog>
  );
}
