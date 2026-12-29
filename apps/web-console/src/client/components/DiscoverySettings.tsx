import { useRef, useState } from "react";
import type { DiscoveryAction, DiscoverySource, DiscoveryState } from "@savalet/contracts";
import { availableSuggestions, includesSource, inputTopics, sourceGroups } from "../lib/discover.ts";
import { CheckIcon, CloseIcon, PlusIcon } from "./icons.tsx";

export function DiscoverySettings({ state, busy, en, onCancel, onSave }: {
  state: DiscoveryState; busy: boolean; en: boolean; onCancel: () => void; onSave: (action: DiscoveryAction) => void;
}) {
  const t = (zh: string, english: string) => en ? english : zh;
  const [topics, setTopics] = useState(state.topics);
  const [custom, setCustom] = useState("");
  const [editing, setEditing] = useState("");
  const [show, setShow] = useState(state.show_suggestions);
  const [daily, setDaily] = useState(state.daily);
  const [sources, setSources] = useState<DiscoverySource[]>(state.sources);
  const [group, setGroup] = useState("");
  const choices = state.source_options.filter(({ id }) => includesSource(group, id));
  const available = sourceGroups.filter(([key]) => state.source_options.some(({ id }) => includesSource(key, id)));
  const field = useRef<HTMLInputElement>(null);
  const replacements = inputTopics([], custom);
  const next = editing ? inputTopics(topics.flatMap(topic => topic === editing ? replacements : [topic]), "") : inputTopics(topics, custom);
  const error = (editing || custom.trim()) && !replacements.length ? t("请输入主题名称或取消编辑。", "Enter a topic or cancel editing.")
    : editing && next.length < topics.length + replacements.length - 1 ? t("该主题已存在。", "This topic already exists.")
    : next.length > 12 ? t("最多关注 12 个主题。", "Choose up to 12 topics.")
    : next.some(topic => topic.length > 64 || !topic.split("|").some(v => v.trim()))
      ? t("每个主题需含关键词，最长 64 个字符。", "Enter a keyword of up to 64 characters for each topic.") : "";
  const add = () => {
    if (error) return;
    setTopics(next);
    setEditing("");
    setCustom("");
    field.current?.focus();
  };
  const remove = (name: string) => setTopics(topics.filter(s => s !== name));
  const suggested = availableSuggestions(state.suggestions, next);
  return <form className="discover-form" onSubmit={event => {
    event.preventDefault();
    if (!busy && !error) onSave({ action: "settings", sources, topics: next, daily: daily && !!sources.length, show_suggestions: show });
  }} onKeyDown={e => {
    if (!e.nativeEvent.isComposing && e.key === "Escape" && !busy) {
      e.preventDefault();
      if (custom || editing) { setEditing(""); setCustom(""); } else onCancel();
    }
  }}>
    <fieldset disabled={busy}>
      <div className="discover-bar">
        <strong>{t("阅读来源", "Sources")} <small>{sources.length} / {state.source_options.length}</small></strong>
        {available.length > 1 && <select className="select-input" aria-label={t("来源分类", "Source category")}
          value={group} onChange={e => setGroup(e.target.value)}>
          <option value="">{t("全部分类", "All categories")}</option>
          {available.map(([key, zh, english]) => <option key={key} value={key}>{t(zh, english)}</option>)}
        </select>}
        <button type="button" className="v2-ghost-pill" disabled={choices.every(s => sources.includes(s.id))}
          onClick={() => setSources([...new Set([...sources, ...choices.map(s => s.id)])])}>
          {group ? t("全选本组", "Select group") : t("全选", "All")}</button>
        <button type="button" className="v2-ghost-pill" disabled={!choices.some(s => sources.includes(s.id))}
          onClick={() => setSources(sources.filter(id => !includesSource(group, id)))}>
          {group ? t("清空本组", "Clear group") : t("清空", "Clear")}</button>
      </div>
      <div className="discover-grid">
        {choices.map(({ id, name }) => <button type="button" key={id} aria-pressed={sources.includes(id)}
          onClick={() => setSources(sources.includes(id) ? sources.filter(s => s !== id) : [...sources, id])}>
          {sources.includes(id) ? <CheckIcon width={15} height={15}/> : <PlusIcon width={15} height={15}/>}
          {name}
        </button>)}
      </div>
      <p>{sources.length
        ? t("只更新你选中的来源。取消订阅后仍可查看收藏。", "Only selected sources refresh. Saved items remain available when you unsubscribe.")
        : state.sources.length
          ? t("保存后暂停更新，保留收藏与隐藏记录。", "Updates will pause. Saved and hidden items are kept.")
          : t("选择想读的来源。也可以先保存主题，稍后再订阅。", "Choose what to read, or save topics now and subscribe later.")}</p>
    </fieldset>
    <fieldset disabled={busy}>
      <div className="discover-bar">
        <strong>{t("关注主题", "Topics")} <small>{next.length} / 12</small></strong>
        {!!topics.length && <button type="button" className="v2-ghost-pill" onClick={() => { setTopics([]); setEditing(""); setCustom(""); }}>
          {t("清空主题", "Clear topics")}</button>}
      </div>
      {!!topics.length && <div className="discover-options">{topics.map(name => <span className="discover-topic" key={name}>
        <button type="button" disabled={!!custom || !!editing} title={t("编辑", "Edit")} onClick={() => {
          setEditing(name); setCustom(name); field.current?.focus();
        }}>{name}</button>
        <button type="button" disabled={!!editing} aria-label={t("移除 ", "Remove ") + name} onClick={() => remove(name)}><CloseIcon width={14} height={14}/></button>
      </span>)}</div>}
      <div className="discover-bar discover-add">
        <input ref={field} value={custom} onChange={e => setCustom(e.target.value)}
          onPaste={e => {
            const raw = e.clipboardData.getData("text");
            if (!/[\r\n]/.test(raw)) return;
            e.preventDefault();
            const input = e.currentTarget;
            setCustom(custom.slice(0, input.selectionStart ?? 0) + raw.replace(/[\r\n]+/g, ",") + custom.slice(input.selectionEnd ?? 0));
          }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter") { e.preventDefault(); add(); }
          }}
          aria-label={t("添加主题", "Add topics")} placeholder={t("输入主题，回车添加。用逗号分隔多个主题", "Press Enter to add. Separate topics with commas")}/>
        <button type="button" className="v2-btn-pill" disabled={!!error || !custom.trim()} onClick={add}>
          {editing ? t("替换", "Replace") : <><PlusIcon width={15} height={15}/>{t("添加", "Add")}</>}</button>
        {editing && <button type="button" className="v2-ghost-pill" onClick={() => { setEditing(""); setCustom(""); }}>
          {t("取消编辑", "Cancel edit")}</button>}
      </div>
      {error && <p role="alert">{error}</p>}
      <p>{t("留空可浏览所选来源的全部内容。用 | 合并同一主题的不同写法，例如 摄影 | photography。",
        "Leave blank to browse all selected sources. Group alternate names with |, such as photography | 摄影.")}</p>
      <label><input type="checkbox" checked={show} onChange={e => setShow(e.target.checked)}/>
        {t("用已确认的兴趣建议主题、调整排序", "Suggest and rank topics using confirmed interests")}</label>
      {show && !!suggested.length && <p>{t("点选后加入关注主题。保存后生效。", "Select a suggestion to add it to your topics, then save.")}</p>}
      {show && !!suggested.length && <div className="discover-options">{suggested.map(name =>
        <button type="button" className="v2-btn-pill" key={name} disabled={next.length >= 12}
          onClick={() => setTopics(inputTopics(topics, name))}><PlusIcon width={14} height={14}/>{name}</button>)}</div>}
    </fieldset>
    <label><input type="checkbox" checked={daily && !!sources.length} disabled={busy || !sources.length || state.issue === "disabled"}
      onChange={e => setDaily(e.target.checked)}/>{t("每天自动更新一次", "Refresh once a day")}</label>
    <p>{t("主题和搜索词仅在本机匹配。使用模型翻译或总结时才发送所选内容。", "Topics and searches stay local. Only model translation and summaries send selected content to your model.")}</p>
    <div className="discover-bar">
      <button disabled={busy || !!error} className="v2-btn-pill primary">
        {sources.length && state.issue !== "disabled" ? t("保存并刷新", "Save and refresh") : t("保存", "Save")}</button>
      <button type="button" className="v2-btn-pill" disabled={busy} onClick={onCancel}>{t("取消", "Cancel")}</button>
    </div>
  </form>;
}
