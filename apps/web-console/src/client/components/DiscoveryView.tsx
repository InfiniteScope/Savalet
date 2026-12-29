import { useEffect, useMemo, useRef, useState } from "react";
import type { DiscoveryAction, DiscoveryPaper, DiscoveryState, DiscoveryTranslation, DiscoveryTranslationMode } from "@savalet/contracts";
import type { WorkspaceInfo } from "../lib/types.ts";
import { discoveryRequest, markEntry, saveTranslationMode } from "../lib/api.ts";
import { applyDiscoveryMark, deviceTranslationStatus, includesSource, initialFilters, readingList, sourceGroups, type ReadingFilters, type ReadingTab } from "../lib/discover.ts";
import { glossaryChanged, TranslationPack, useTranslationPack } from "./TranslationPack.tsx";
import { DiscoveryCard } from "./DiscoveryCard.tsx";
import { DiscoveryNote } from "./DiscoveryNote.tsx";
import { DiscoverySettings } from "./DiscoverySettings.tsx";
import { CloseIcon, KeyboardIcon, RefreshIcon, SearchIcon, SettingsIcon } from "./icons.tsx";

const pageSize = 12;

export function DiscoveryView({ en, onBack, workspaces, onSaved }: {
  en: boolean; onSaved: (message: string) => void; onBack: () => void; workspaces: WorkspaceInfo[];
}) {
  const t = (zh: string, english: string) => en ? english : zh;
  const [state, setState] = useState<DiscoveryState>();
  const [edit, setEdit] = useState(false);
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState<DiscoveryAction>();
  const [notice, setNotice] = useState("");
  const [savedBeforeFailure, setSavedBeforeFailure] = useState(false);
  const [paper, setPaper] = useState<DiscoveryPaper | null>(null);
  const [filters, setFilters] = useState(initialFilters);
  const [limit, setLimit] = useState(pageSize);
  const [selected, setSelected] = useState("");
  const [help, setHelp] = useState(false);
  const pack = useTranslationPack();
  const [showPack, setShowPack] = useState(false);
  const [device, setDevice] = useState("unavailable");
  const mode = state?.translation_mode ?? "local";
  const [savingMode, setSavingMode] = useState(false);
  const [failedMode, setFailedMode] = useState<DiscoveryTranslationMode>();
  async function changeMode(next: DiscoveryTranslationMode) {
    if (busy || savingMode || next === mode) return;
    setFailedMode(undefined);
    setSavingMode(true);
    try {
      const saved = await saveTranslationMode(next);
      if (saved.translation_mode !== next) throw Error("MODE_NOT_SAVED");
      setState(prev => prev && { ...prev, translation_mode: next });
      onSaved(t("翻译方式已保存", "Translation mode saved"));
    } catch {
      setFailedMode(next);
    } finally { setSavingMode(false); }
  }
  // Only device results live here. The server stores model translations
  // alongside their original article and invalidates them on content changes.
  const [translations, setTranslations] = useState(new Map<string, DiscoveryTranslation>());
  const offlineIds = useRef(new Set<string>());
  const glossaryVersion = useRef(0);
  useEffect(() => {
    function invalidateOffline() {
      glossaryVersion.current++;
      const stale = offlineIds.current;
      offlineIds.current = new Set();
      setTranslations(prev => new Map([...prev].filter(([id]) => !stale.has(id))));
    }
    window.addEventListener(glossaryChanged, invalidateOffline);
    return () => window.removeEventListener(glossaryChanged, invalidateOffline);
  }, []);
  const version = glossaryVersion.current;
  const search = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    void deviceTranslationStatus().then(status => { if (alive) setDevice(status); });
    discoveryRequest().then(s => {
      if (!alive) return;
      setState(s);
      setEdit(!s.configured);
    }).catch(() => { if (alive) setFailed(true); }).finally(() => { if (alive) setBusy(false); });
    return () => { alive = false; };
  }, []);

  const filterVersion = useRef(0);
  const filter = (changes: Partial<ReadingFilters>) => {
    filterVersion.current++;
    setFilters(prev => ({ ...prev, ...changes }));
    setLimit(pageSize);
    setSelected("");
  };
  async function run(action?: DiscoveryAction) {
    if (busy || savingMode) return;
    setBusy(true);
    setRetry(undefined);
    setNotice("");
    setFailed(false);
    setSavedBeforeFailure(false);
    try {
      if (action?.action === "mark" && state) {
        const version = filterVersion.current;
        const { id, mark } = await markEntry(action);
        if (id !== action.id || mark !== action.mark) throw Error("MARK_NOT_SAVED");
        setState(prev => prev && applyDiscoveryMark(prev, id, mark));
        setNotice(mark === "saved" ? t("已加入稍后阅读", "Saved for later")
          : mark === "hidden" ? t("已隐藏，可在「已隐藏」中恢复", "Hidden. Restore from Hidden.")
          : t("已移除标记", "Mark removed"));
        // Continue reading at the same position when the current card leaves the list.
        const index = rows.findIndex(row => row.id === id);
        if (version === filterVersion.current && index >= 0 && filters.tab !== "all" && rows.length > 1) {
          const nextIndex = index + 1 < rows.length ? index + 1 : index - 1;
          const next = rows[nextIndex]!;
          setSelected(next.id);
          requestAnimationFrame(() => {
            if (version === filterVersion.current) root.current?.querySelectorAll("article")[Math.min(index, nextIndex)]?.focus({ preventScroll: true });
          });
        }
        return;
      }
      let next = await discoveryRequest(action);
      if (!action) setEdit(!next.configured);
      if (action?.action === "refresh" && !next.issue && !next.unavailable_sources?.length) {
        const known = new Set(state && [...state.papers, ...state.other].map(p => p.id));
        const count = [...next.papers, ...next.other].filter(p => !known.has(p.id)).length;
        setNotice(next.checked_at === state?.checked_at
          ? t("距离上次刷新不足一分钟，已更新本机匹配。", "Refreshed local matches. Feeds refresh once per minute.")
          : count ? t("新增 ", "New items · ") + count : t("已检查订阅，没有新增文章。", "Feeds checked. No new items."));
      }
      if (action?.action === "settings") {
        setState(next);
        setEdit(false);
        filter(initialFilters);
        if (next.sources.length && next.issue !== "disabled") {
          try { next = await discoveryRequest({ action: "refresh" }); }
          catch { setSavedBeforeFailure(true); return; }
        }
        onSaved(t("兴趣与来源已保存", "Interests and sources saved"));
      }
      const previous = new Map(state && [...state.papers, ...state.other].map(p => [p.id, p]));
      setTranslations(prev => {
        const keep = new Map<string, DiscoveryTranslation>();
        for (const p of [...next.papers, ...next.other]) {
          const translated = prev.get(p.id);
          if (!translated) continue;
          const old = previous.get(p.id);
          if (old?.title === p.title && old.summary === p.summary) keep.set(p.id, translated);
        }
        return keep;
      });
      setState(next);
    } catch { setFailed(true); setRetry(action); }
    finally { setBusy(false); }
  }

  const results = useMemo(() => state && readingList(state, filters, translations), [state, filters, translations]);
  const rows = results?.items ?? [];
  const current = rows.findIndex(p => p.id === selected);
  const focusRow = (index: number) => {
    const row = rows[index];
    if (!row) return;
    setSelected(row.id);
    if (index >= limit) setLimit(index + pageSize);
    requestAnimationFrame(() => {
      const node = root.current?.querySelectorAll("article")[index];
      node?.focus({ preventScroll: true });
      node?.scrollIntoView({ block: "nearest" });
    });
  };
  useEffect(() => {
    if (!state || edit || paper) return;
    const shortcut = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || !root.current?.getClientRects().length || e.ctrlKey || e.metaKey || e.altKey ||
        (e.shiftKey && e.key !== "?") || document.querySelector('dialog[open], [aria-modal="true"], [role="listbox"]')) return;
      const target = e.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select, [role=textbox], .v2-term-dock"))) return;
      if (target !== document.body && target instanceof Element && !root.current?.contains(target) && !target.closest(".v2-nav-row.active")) return;
      const key = e.key.toLowerCase();
      if (e.repeat && key !== "j" && key !== "k") return;
      if (key === "/") search.current?.select();
      else if (key === "?") setHelp(!help);
      else if (key === "escape" && root.current?.querySelector("[data-action=cancel-translation]")) {
        root.current.querySelector<HTMLButtonElement>("[data-action=cancel-translation]")?.click();
      }
      else if (key === "escape" && help) setHelp(false);
      else if (key === "escape") filter(initialFilters);
      else if (key === "j" || key === "k") focusRow(current < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, current + (key === "j" ? 1 : -1))));
      else if (key === "o" || key === "s" || key === "t" || (key === "enter" && target instanceof HTMLElement && target.matches("article"))) {
        const card = root.current?.querySelectorAll("article")[Math.max(current, 0)];
        if (!card) return;
        const selector = key === "s" ? '[data-action="save"]' : key === "t" ? '[data-action="translate"]' : "h3 a";
        card.querySelector<HTMLElement>(selector)?.click();
      } else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  });

  const lists = { recommended: state?.topics.length || state?.tracking_workspace ? t("关注", "Following") : t("订阅动态", "Feed"),
    explore: t("探索", "Explore"), updates: t("知识后续", "Updates"),
    all: t("全部", "All"), saved: t("稍后阅读", "Saved"), hidden: t("已隐藏", "Hidden") };
  const availableSources = state?.source_options.filter(source => state.sources.includes(source.id) ||
    state.papers.some(item => (item.blog?.source ?? "arxiv") === source.id)) ?? [];
  const sourceSubset = (key: string) => {
    const count = availableSources.filter(({ id }) => includesSource(key, id)).length;
    return count > 0 && count < availableSources.length;
  };
  const problem = {
    disabled: t("订阅源联网刷新已关闭，仍可查看本机收录的内容。", "Online feed updates are off. Cached items are available."),
    empty: t("arXiv 暂无更新。", "No updates from arXiv."),
    unavailable: t("暂时无法更新 arXiv，保留上次内容。", "Could not update arXiv. Previous results retained."),
    limited: t("arXiv 暂时限流，请稍后重试。", "arXiv rate limit reached. Try later."),
  };
  const query = (value: string) => filter({ query: value, ...(value.trim() && filters.tab === "recommended" ? { tab: "all" } : {}) });
  const keys = [["/", t("搜索", "Search")], ["J / K", t("下一篇 / 上一篇", "Next / previous")],
    ["O", t("打开原文", "Open")], ["T", t("翻译", "Translate")], ["S", t("切换收藏", "Save / unsave")],
    ["Esc", t("清除筛选", "Clear filters")], ["?", t("快捷键", "Shortcuts")]];
  return <div className="v2-subview" ref={root}>
    <header className="v2-stage-header">
      <div className="v2-stage-header-left">
        <span className="v2-stage-title">{t("发现", "Discover")}</span>
        {state?.daily && state.sources.length > 0 && state.issue !== "disabled" &&
          <span className="v2-scope-pill">{t("每日更新", "Daily")}</span>}
      </div>
      <div className="v2-stage-header-actions">
        <button className="v2-ghost-pill" aria-expanded={showPack} onClick={() => {
          setShowPack(!showPack);
          if (!showPack) root.current?.querySelector(".v2-page-scroll")?.scrollTo(0, 0);
        }}>{t("离线语言包", "Offline pack")}
          {pack.pack?.state === "downloading" && " · " + Math.floor(100 * pack.pack.received / pack.pack.total) + "%"}
          {pack.pack?.state === "paused" && t(" · 已暂停", " · Paused")}
          {pack.pack?.state === "failed" && t(" · 重试", " · Retry")}
        </button>
        <button className="v2-ghost-pill" onClick={onBack}>{t("返回对话", "Back to chat")}</button>
      </div>
    </header>
    <div className="v2-page-scroll">
      <div className="v2-page-inner discover">
        {showPack && <TranslationPack en={en} controller={pack}/>}
        <div className="discover-bar">
          <h2>{t("知识简报", "Reading digest")}</h2>
          {state && <div className="v2-seg-pills discover-engine" role="group" aria-label={t("翻译方式", "Translation mode")}>
            {(["local", "llm"] as const).map(engine => <button type="button" key={engine} data-engine={engine}
              className={"v2-seg-pill" + (mode === engine ? " active" : "")} aria-pressed={mode === engine}
              aria-disabled={busy || savingMode} onClick={() => void changeMode(engine)}>
              {engine === "local" ? t("本机翻译", "On device") : t("LLM 翻译", "LLM translation")}
            </button>)}
          </div>}
          {state && !edit && <>
            <button className="v2-ghost-pill" aria-expanded={help} title={t("快捷键 · ?", "Shortcuts · ?")}
              aria-label={t("快捷键", "Shortcuts")} onClick={() => setHelp(!help)}><KeyboardIcon width={17} height={17}/></button>
            <button className="v2-btn-pill" disabled={busy || savingMode} onClick={() => { setFailed(false); setEdit(true); }}>
              <SettingsIcon width={15} height={15}/>{t("兴趣与来源", "Interests & sources")}</button>
            <button className="v2-btn-pill primary" disabled={busy || savingMode || !state.sources.length || state.issue === "disabled"}
              onClick={() => void run({ action: "refresh" })}><RefreshIcon width={15} height={15}/>{t("刷新", "Refresh")}</button>
          </>}
        </div>
        {savingMode && <p role="status">{t("正在保存翻译方式…", "Saving translation mode…")}</p>}
        {failedMode && <p role="alert">{t("翻译方式未保存，仍使用原选项。", "Could not save. Your previous mode is still selected.")}
          <button className="v2-btn-pill" disabled={busy} onClick={() => void changeMode(failedMode)}>{t("重试", "Retry")}</button></p>}
        {mode === "llm" && <p className="discover-meta discover-cost">{t(
          "点击文章下方的「LLM 翻译」或按 T，将标题和摘要发给已配置的模型，可能产生费用。",
          "Click LLM translate under an article or press T to send its title and excerpt to your configured model. Charges may apply.")}</p>}
        {savedBeforeFailure && <p role="alert">{t("设置已保存，简报刷新失败。可点击「刷新」重试。", "Settings saved. Could not refresh the digest. Select Refresh to retry.")}</p>}
        {failed && !edit && <p role="alert">{retry?.action === "mark"
          ? t("标记未保存，原来的状态已保留。请检查标记是否已满 300 条。", "Mark not saved. Your previous selection remains. Check the 300-item limit.")
          : t("简报读取失败，已保留上次结果。", "Could not load the digest. Previous results retained.")}
          <button className="v2-btn-pill" disabled={busy || savingMode} onClick={() => void run(retry)}>{t("重试", "Retry")}</button></p>}
        {notice && !busy && !edit && <p role="status" className="discover-meta">{notice}</p>}
        {busy && <p role="status">{t("正在更新简报…", "Updating…")}</p>}
        {state?.issue && !busy && <p className="discover-notice" role="status">{problem[state.issue]}</p>}
        {edit && state && <DiscoverySettings state={state} busy={busy || savingMode} failed={failed} en={en} onCancel={() => { setFailed(false); setEdit(false); }} onSave={run}/>}
        {!edit && state && results && <>
          <p className="discover-meta">{[state.sources.length + t(" 个来源", " sources"), state.topics.length + t(" 个主题", " topics"),
            state.checked_at && t("更新于 ", "Updated ") + new Date(state.checked_at).toLocaleString(en ? "en" : "zh-CN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })]
            .filter(Boolean).join(" · ")}</p>
          {state.interests_unavailable && <div className="discover-bar discover-notice discover-interests" role="status">
            <p>{t("暂时读不到已确认的兴趣，本次简报未使用它们推荐。", "Confirmed interests are unavailable. This digest was ranked without them.")}</p>
            <button className="v2-btn-pill" disabled={busy || savingMode} onClick={() => void run()}>{t("重新读取", "Retry reading")}</button>
          </div>}
          {help && <div className="discover-keys">{keys.map(([key, label]) => <span key={key}><kbd>{key}</kbd>{label}</span>)}</div>}
          {!busy && state.issue !== "disabled" && !!state.unavailable_sources?.length &&
            <p role="status">{t("暂时无法更新", "Unavailable")} · {state.unavailable_sources.join(" / ")}</p>}
          <div className="discover-bar discover-tools">
            <label className="discover-search">
              <SearchIcon width={16} height={16}/>
              <input ref={search} type="text" aria-label={t("搜索简报", "Search digest")} maxLength={128} value={filters.query}
                placeholder={t("搜索标题、作者、摘要或域名", "Search titles, authors, excerpts or domains")}
                onChange={e => query(e.target.value)}
                onKeyDown={e => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === "Escape") { e.preventDefault(); filter(initialFilters); search.current?.blur(); }
                  if (e.key === "ArrowDown" || e.key === "Enter") { e.preventDefault(); focusRow(0); }
                }}/>
              {filters.query ? <button aria-label={t("清除搜索", "Clear search")} onClick={() => { query(""); search.current?.focus(); }}>
                <CloseIcon width={14} height={14}/></button> : <kbd>/</kbd>}
            </label>
            {(availableSources.length > 1 || !!filters.source) && <select className="select-input" aria-label={t("筛选来源", "Filter source")} value={filters.source}
              onChange={e => filter({ source: e.target.value })}>
              <option value="">{t("全部来源", "All sources")}</option>
              {sourceSubset("papers") && <option value="papers">{t("论文", "Papers")}</option>}
              {sourceSubset("blogs") && <option value="blogs">{t("博客与社区", "Blogs & community")}</option>}
              {sourceSubset("zh") && <option value="zh">{t("全部中文来源", "All Chinese sources")}</option>}
              {sourceGroups.filter(([key]) => sourceSubset(key)).map(([key, zh, english]) =>
                <option value={key} key={key}>{t(zh, english)}</option>)}
              {availableSources.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>}
            {!!state.topics.length && <select className="select-input" aria-label={t("筛选主题", "Filter topic")} value={filters.topic}
              onChange={e => filter({ topic: e.target.value })}>
              <option value="">{t("全部主题", "All topics")}</option>
              {state.topics.map(s => <option key={s} value={s}>{s}</option>)}
            </select>}
          </div>
          <div className="discover-tabs">
            {(Object.keys(lists) as ReadingTab[]).map(key => <button key={key} data-list={key} aria-pressed={filters.tab === key}
              onClick={() => filter({ tab: key })}>{lists[key]} <span>{results.counts[key]}</span></button>)}
            <button className="discover-sort" aria-pressed={filters.newest} onClick={() => filter({ newest: !filters.newest })}>
              {t("最新优先", "Newest first")}</button>
          </div>
          {filters.tab === "explore" && <p className="discover-meta">{filters.newest || filters.query
            ? t("只看订阅范围内、关注主题和知识后续以外的文章。", "Subscribed items outside your topics and library updates.")
            : t("交替展示不同订阅源，看看关注主题和知识后续以外的内容。", "Alternating sources outside your topics and library updates.")}</p>}
          {filters.tab === "updates" && <div className="discover-bar discover-notice">
            {!state.tracking_workspace ? <p>{t("选择私人目录，在订阅中查找晚于已有笔记的相近文章。", "Choose a private folder to find similar articles published after your notes.")}</p>
              : state.tracking?.status === "ready" ? <p>{t("已比对文件名与日期 · ", "File names and dates checked · ") + state.tracking.checked}
                {state.tracking.truncated && t("（仅检查前 200 项）", " (first 200 entries only)")}
                {t("。标题相近仅供参考。", ". Similar titles suggest a possible connection.")}</p>
              : <p role="alert">{state.tracking?.status === "frozen"
                ? t("目录已冻结，暂停追踪。可更换目录。", "Folder frozen. Tracking paused. You can choose a different folder.")
                : t("无法核对目录，请重试或更换目录。", "Folder unavailable. Retry or choose another folder.")}</p>}
            <button className="v2-btn-pill" disabled={busy || savingMode} onClick={() => { setFailed(false); setEdit(true); }}>
              {state.tracking_workspace ? t("管理追踪", "Manage tracking") : t("选择目录", "Choose folder")}</button>
            {state.tracking_workspace && <button className="v2-ghost-pill" disabled={busy || savingMode} onClick={() => void run()}>
              {state.tracking?.status === "ready" ? t("重新比对", "Check again") : t("重试", "Retry")}</button>}
          </div>}
          {!busy && !rows.length && (filters.tab !== "updates" || state.tracking?.status === "ready") && <div className="discover-empty">
            {filters.query || filters.topic || filters.source ? <>
              <p>{t("当前筛选下没有结果。", "No results with these filters.")}</p>
              <button className="v2-btn-pill" onClick={() => filter({ ...initialFilters, tab: filters.tab })}>{t("清除筛选", "Clear filters")}</button>
            </> : (filters.tab === "recommended" || filters.tab === "explore" || filters.tab === "updates") && !state.sources.length ? <>
              <p>{t("还没有订阅来源。选择来源后，就能在这里浏览更新。", "Choose a source to start reading updates here.")}</p>
              <button className="v2-btn-pill" onClick={() => { setFailed(false); setEdit(true); }}>{t("选择来源", "Choose sources")}</button>
              {!!results.counts.saved && <button className="v2-btn-pill" onClick={() => filter({ tab: "saved" })}>
                {t("查看收藏", "View saved items")}</button>}
            </> : filters.tab === "updates" ? <p>{state.tracking?.checked
              ? t("暂时没有日期更晚且标题相近的未标记文章。", "No unmarked articles with a later date and a similar title.")
              : t("没有可比对的已索引资料。", "No eligible indexed files.")}</p>
            : filters.tab === "recommended" && results.counts.all ? <>
              <p>{state.topics.length ? t("暂时没有匹配关注主题的新内容。", "No new items match your topics.")
                : t("暂时没有新内容。", "No new items yet.")}</p>
              <button className="v2-btn-pill" onClick={() => filter({ tab: "all" })}>{t("浏览全部", "Browse all")}</button>
            </> : <p>{t("这里还没有内容。", "Nothing here yet.")}</p>}
          </div>}
          {rows.slice(0, limit).map(p => {
            const translation = mode === "llm" ? p.translation : translations.get(p.id);
            return <DiscoveryCard key={JSON.stringify([mode, p.id, p.title, p.summary])} item={p} translation={translation} en={en}
              mode={mode} busy={busy || savingMode} device={device} pack={pack}
              offline={state.issue === "disabled"} selected={selected === p.id} onSelect={() => setSelected(p.id)}
              onAbstract={summary => {
                setTranslations(prev => {
                  const next = new Map(prev);
                  next.delete(p.id);
                  return next;
                });
                const update = (list: DiscoveryState["papers"]) => list.map(entry =>
                  entry.id === p.id && entry.title === p.title ? { ...entry, summary, translation: undefined } : entry);
                setState(prev => prev && { ...prev, papers: update(prev.papers), other: update(prev.other) });
              }}
              onTranslated={result => {
                if (mode === "llm") {
                  const update = (list: DiscoveryState["papers"]) => list.map(entry =>
                    entry.id === p.id && entry.title === p.title && entry.summary === p.summary
                      ? { ...entry, translation: result } : entry);
                  setState(prev => prev && { ...prev, papers: update(prev.papers), other: update(prev.other) });
                  return;
                }
                if (pack.pack?.state === "ready") {
                  if (version !== glossaryVersion.current) return;
                  offlineIds.current.add(p.id);
                } else offlineIds.current.delete(p.id);
                if (pack.pack?.state !== "ready") setDevice("available");
                setTranslations(prev => new Map(prev).set(p.id, result));
              }}
              onMark={mark => void run({ action: "mark", id: p.id, mark })}
              onNote={() => setPaper({ id: p.id, blog: p.blog, title: p.title, summary: p.summary,
                authors: p.authors, published: p.published, translation })}/>;
          })}
          {rows.length > limit && <button className="v2-btn-pill" onClick={() => setLimit(limit + pageSize)}>{t("查看更多", "Show more")}</button>}
        </>}
      </div>
    </div>
    {paper && <DiscoveryNote item={paper} en={en} workspaces={workspaces} onClose={() => setPaper(null)}
      onIndexed={path => { onSaved(t("已入库 · ", "Indexed · ") + path); setPaper(null); }}/>}
  </div>;
}
