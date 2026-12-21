import { useEffect, useRef, useState } from "react";
import type { ProfileScenario, ScenarioChange } from "@savalet/contracts";
import { ApiError, profileScenarios } from "../lib/api.ts";

export function useScenarios(revision?: unknown) {
  const [items, setItems] = useState<ProfileScenario[]>([]);
  const [failed, setFailed] = useState(false);
  const version = useRef(0);
  useEffect(() => {
    const id = ++version.current;
    void profileScenarios().then(data => {
      if (id !== version.current) return;
      setItems(data);
      setFailed(false);
    }, () => { if (id === version.current) setFailed(true); });
    return () => { version.current++; };
  }, [revision]);
  return { items, failed, replace(data: ProfileScenario[]) {
    version.current++;
    setFailed(false);
    setItems(data);
  } };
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
    const change: ScenarioChange = editing
      ? remove ? { action: "delete", scope: editing.scope } : { action: "update", scope: editing.scope, ...data }
      : { action: "create", ...data };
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
        <h2 id="prof-scenes-title">{t("我的场景", "My scenarios")}</h2>
        <p>{t("问题里提到场景名或关键词时，Savalet 会优先参考这个场景的偏好。已接入的 Agent 查询画像时也会用到它。", "Mention the name or a keyword to use this scenario’s preferences. Connected agents can use them when they request your profile.")}</p>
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
        <p>{editing && !editing.custom
          ? t("保存后将按你写的名称和关键词匹配，原有偏好会保留。", "Saving replaces automatic matching for this scenario and keeps its preferences.")
          : t("用逗号分隔，最多 12 个。两个字以上的名称和关键词可自动匹配。", "Separate up to 12 keywords with commas. Use at least two characters for matching.")}</p>
        {error && <p className="prof-scene-error" role="alert">{error}</p>}
        {confirm && <p role="alert">{t("确定删除这个场景吗？", "Delete this scenario?")}</p>}
        <div className="prof-scene-actions">
          {editing?.custom && <button className="ghost-btn prof-scene-remove" type="button" disabled={saving}
            onClick={() => confirm ? void save(true) : setConfirm(true)}>
            {confirm ? t("确认删除", "Confirm delete") : t("删除场景", "Delete")}
          </button>}
          <button className="ghost-btn" type="button" disabled={saving}
            onClick={() => confirm ? setConfirm(false) : onClose()}>{t("取消", "Cancel")}</button>
          {!confirm && <button type="submit" className="primary-btn" disabled={saving || !label.trim()}>
            {editing ? t("保存修改", "Save") : t("创建场景", "Create")}
          </button>}
        </div>
      </form>
    </dialog>
  );
}
