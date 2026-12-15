import { useEffect, useState } from "react";
import type { DiscoveryAction, DiscoveryMark, DiscoveryPaper, DiscoveryState } from "@savalet/contracts";
import type { WorkspaceInfo } from "../lib/types.ts";
import { discoveryRequest } from "../lib/api.ts";
import { DiscoveryNote, articleUrl } from "./DiscoveryNote.tsx";
import { ArrowOutIcon, SparklesDocIcon, BookmarkNoteIcon, RefreshIcon, SettingsIcon } from "./icons.tsx";

const presets = ["强化学习", "Agent 工程", "检索增强生成", "大模型", "推理", "上下文工程"];
const english = ["Reinforcement learning", "Agent engineering", "RAG", "LLMs", "Reasoning", "Context engineering"];

export function DiscoveryView({ en, onBack, workspaces, onSaved }: { en: boolean; onSaved: (message: string) => void; onBack: () => void; workspaces: WorkspaceInfo[] }) {
  const [state, setState] = useState<DiscoveryState>();
  const [topics, setTopics] = useState<string[]>([]);
  const [custom, setCustom] = useState("");
  const [daily, setDaily] = useState(false);
  const [edit, setEdit] = useState(false);
  const [tab, setTab] = useState<DiscoveryMark>("none");
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const [limit, setLimit] = useState(8);
  const [paper, setPaper] = useState<DiscoveryPaper | null>(null);
  const [blogs, setBlogs] = useState(true);
  const [source, setSource] = useState("all");
  const t = (zh: string, english: string) => en ? english : zh;
  const label = (t: string) => en ? english[presets.indexOf(t)] ?? t : t;
  const reset = (s: DiscoveryState) => { setTopics(s.topics); setDaily(s.daily); setBlogs(s.blogs || !s.topics.length); setCustom(""); };
  useEffect(() => {
    let alive = true;
    discoveryRequest().then(s => {
      if (!alive) return;
      setState(s);
      reset(s);
      setEdit(!s.topics.length);
    }).catch(() => { if (alive) setFailed(true); }).finally(() => { if (alive) setBusy(false); });
    return () => { alive = false; };
  }, []);

  async function run(action: DiscoveryAction) {
    setBusy(true);
    setFailed(false);
    try {
      let next = await discoveryRequest(action);
      if (action.action === "settings") {
        reset(next);
        setState(next);
        setEdit(false);
        setSource("all");
        setTab("none");
        setLimit(8);
        if (next.topics.length && next.issue !== "disabled") next = await discoveryRequest({ action: "refresh" });
      }
      setState(next);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  const feedback = (id: string, mark: DiscoveryMark) => void run({ action: "mark", id, mark });
  const lists = { none: en ? "For you" : "为你精选", saved: en ? "Saved" : "稍后阅读", hidden: en ? "Hidden" : "已隐藏" };
  const list = state?.papers.filter(p => p.mark === tab) ?? [];
  const rows = list.filter(p => source === "all" || (p.blog ? "blogs" : "papers") === source);
  const count = list.filter(p => !!p.blog).length;
  const options = [...new Set([...(state?.suggestions ?? []), ...presets, ...(state?.topics ?? []), ...topics])];
  const customTopic = custom.trim();
  const selection = [...new Set([...topics, ...(customTopic ? [customTopic] : [])])];
  const problem = {
    disabled: en ? "Web access is disabled." : "联网功能已关闭，仍可浏览本地收藏。",
    empty: en ? "No updates from arXiv." : "arXiv 暂无更新，保留上次的推荐。",
    unavailable: en ? "Could not update arXiv. Previous results retained." : "未能获取 arXiv 数据，保留上次的推荐。请稍后重试。",
    limited: en ? "arXiv rate limit reached. Try later." : "arXiv 暂时限流，已有内容已保留，请稍后再试。",
  };

  return <div className="v2-subview">
    <header className="v2-stage-header">
      <div className="v2-stage-header-left">
        <span className="v2-stage-title">{en ? "Discover" : "发现"}</span>
        {state?.daily && <span className="v2-scope-pill">{t("每日更新", "Daily")}</span>}
      </div>
      <div className="v2-stage-header-actions">
        <button className="v2-ghost-pill" onClick={onBack}>{en ? "Back to chat" : "返回对话"}</button>
      </div>
    </header>
    <div className="v2-page-scroll">
      <div className="v2-page-inner discover">
        <div className="discover-bar">
          <h2>{t("知识简报", "Reading digest")}</h2>
          {state && !edit && <>
            <button className="v2-btn-pill" disabled={busy} onClick={() => { reset(state); setEdit(true); }}>
              <SettingsIcon width={15} height={15}/>{t("兴趣与来源", "Interests & sources")}
            </button>
            <button className="v2-btn-pill primary" disabled={busy || !topics.length || state.issue === "disabled"}
              onClick={() => void run({ action: "refresh" })}><RefreshIcon width={15} height={15}/>{t("刷新", "Refresh")}</button>
          </>}
        </div>
        {failed && <p role="alert">{en ? "Could not save or load the digest." : "简报读取或保存失败，请检查本机服务和存储权限。"}</p>}
        {edit && state && <form className="discover-form" onSubmit={e => {
          e.preventDefault();
          void run({ action: "settings", topics: selection, blogs, daily: daily && !!selection.length });
        }}>
          <strong>{en ? "What would you like to read?" : "最近想读哪些方向的内容？"}</strong>
          <div className="discover-options">{options.map(term => <button key={term} type="button" disabled={busy}
            aria-pressed={topics.includes(term)} onClick={() => setTopics(topics.includes(term)
              ? topics.filter(t => t !== term) : [...topics, term])}>
            {label(term)}{state.suggestions.includes(term) && <small>{en ? " · Profile" : " · 画像建议"}</small>}
          </button>)}</div>
          <input maxLength={64} disabled={busy} value={custom} onChange={e => setCustom(e.target.value)}
            aria-label={en ? "Custom keyword" : "自定义关键词"} placeholder={en ? "Add an English keyword, e.g. robotics" : "自定义英文关键词，如 world models"}/>
          <label><input type="checkbox" disabled={busy} checked={blogs} onChange={e => setBlogs(e.target.checked)}/>
            {t("同时订阅技术博客", "Include engineering blogs")} · Hugging Face / GitHub / Cloudflare</label>
          <label><input type="checkbox" disabled={busy || state.issue === "disabled"} checked={daily && !!selection.length}
            onChange={e => setDaily(e.target.checked)}/>{en ? "Refresh daily while the service runs" : "服务运行期间，每天自动更新"}</label>
          <p>{en ? "Up to 12 topics. Matching stays local. Fetch public feeds only. AI summaries send article text to the configured model." :
            "最多 12 个方向。在本机匹配兴趣，不上传画像。点击 AI 总结时才读取博客正文并发送给已配置的模型。"}</p>
          <div className="discover-options">
            <button disabled={busy || selection.length > 12 || (!state.topics.length && !selection.length)}
              className="v2-btn-pill primary">{!selection.length ? (en ? "Unsubscribe" : "取消订阅") :
                (en ? "Save and refresh" : "保存并刷新")}</button>
            {state.topics.length > 0 && <button type="button" className="v2-btn-pill" disabled={busy}
              onClick={() => { reset(state); setEdit(false); }}>{en ? "Cancel" : "取消"}</button>}
          </div>
        </form>}
        {state && !edit && <p className="discover-meta">{state.topics.map(label).join(" · ")}
          {state.daily ? (en ? " · Daily" : " · 每日更新") : (en ? " · Manual" : " · 手动更新")}
          {state.checked_at && " · " + (en ? "Checked " : "上次检查 ") + new Date(state.checked_at).toLocaleString(en ? "en" : "zh-CN")}
        </p>}
        {state && !edit && !state.blogs && !!state.topics.length && <button className="discover-enable" disabled={busy}
          onClick={() => void run({ action: "settings", topics: state.topics, daily: state.daily, blogs: true })}>
          {t("＋ 订阅技术博客", "+ Add engineering blogs")} · Hugging Face / GitHub / Cloudflare</button>}
        {!busy && state?.issue !== "disabled" && !!state?.unavailable_sources?.length &&
          <p role="status">{t("暂时无法更新", "Unavailable")} · {state.unavailable_sources.join(" / ")}</p>}
        {busy ? <p role="status">{en ? "Updating…" : "正在更新简报…"}</p> :
          state?.issue && <p className="discover-notice" role="status">{problem[state.issue]}</p>}
        {state && (state.topics.length > 0 || state.papers.length > 0) && <>
          <div className="discover-tabs">
            {(Object.keys(lists) as DiscoveryMark[]).map(key => <button key={key} aria-pressed={tab === key}
              onClick={() => { setTab(key); setSource("all"); setLimit(8); }}>{lists[key]} {state.papers.filter(p => p.mark === key).length}</button>)}
          </div>
          {(state.blogs || count > 0) && <div className="discover-options discover-sources">
            {[["all", t("全部", "All"), list.length], ["papers", t("论文", "Papers"), list.length - count],
              ["blogs", t("技术博客", "Blogs"), count]].map(([id, name, total]) =>
              <button key={id} aria-pressed={source === id} onClick={() => { setSource(String(id)); setLimit(8); }}>
                {name} <span>{total}</span>
              </button>)}
          </div>}
          {!busy && !rows.length && <p>{tab === "none" ? (en ? "No matches yet. Try another topic." : "暂无匹配内容，可以调整兴趣或稍后再看。") :
            (en ? "Nothing here yet." : "这里还没有内容。")}</p>}
          {rows.slice(0, limit).map(p => <article key={p.id}>
            <div className="discover-meta">
              <strong data-source={p.blog?.source ?? "arxiv"}>{p.blog?.name ?? "arXiv"}</strong>
              {[!p.blog && p.id, p.published, p.authors.join(", ")].filter(Boolean).join(" · ")}
            </div>
            <h3><a href={articleUrl(p)} target="_blank" rel="noopener noreferrer">{p.title} <ArrowOutIcon width={16} height={16}/></a></h3>
            {p.summary && <p>{p.summary}</p>}
            <div className="discover-bar">
              <small>{p.matches.map(label).join(" / ")}
                {p.matches.some(topic => state.suggestions.includes(topic)) && t(" · 符合关注", " · Matches interests")}
              </small>
              {tab !== "hidden" && <button disabled={busy || (!!p.blog && state.issue === "disabled")} className="v2-btn-pill note-action"
                title={p.blog ? t("将公开正文发送给已配置的模型，生成可编辑的笔记", "Send the article to the configured model for an editable summary") : undefined}
                onClick={() => setPaper(p)}>
                {p.blog ? <SparklesDocIcon width={15} height={15}/> : <BookmarkNoteIcon width={15} height={15}/>}
                {p.blog ? t("AI 总结", "AI summary") : t("存为笔记", "Save note")}</button>}
              {tab !== "hidden" && <button className="v2-btn-pill" disabled={busy}
                onClick={() => feedback(p.id, tab === "saved" ? "none" : "saved")}>
                {tab === "saved" ? (en ? "Remove" : "取消收藏") : lists.saved}</button>}
              {tab !== "saved" && <button className="v2-btn-pill" disabled={busy}
                onClick={() => feedback(p.id, tab === "hidden" ? "none" : "hidden")}>
                {tab === "hidden" ? (en ? "Restore" : "恢复") : (en ? "Not interested" : "不感兴趣")}</button>}
            </div>
          </article>)}
          {rows.length > limit && <button className="v2-btn-pill" onClick={() => setLimit(limit + 8)}>{en ? "Show more" : "查看更多"}</button>}
        </>}
      </div>
    </div>
    {paper && <DiscoveryNote item={paper} en={en} workspaces={workspaces} onClose={() => setPaper(null)}
      onIndexed={path => { onSaved(t("已入库 · ", "Indexed · ") + path); setPaper(null); }} />}
  </div>;
}
