import { useEffect, useRef, useState } from "react";
import type { DiscoveryEntry, DiscoveryMark, DiscoveryTranslation, DiscoveryTranslationMode } from "@savalet/contracts";
import { discoveryFeedOnly, discoveryGroup, translationTitle } from "@savalet/contracts/discovery";
import { TranslationPack, type useTranslationPack } from "./TranslationPack.tsx";
import { ApiError, loadPaperAbstract, offlineTranslate, translateEntry } from "../lib/api.ts";
import { deviceTranslate } from "../lib/discover.ts";
import { articleUrl } from "./DiscoveryNote.tsx";
import { ArrowOutIcon, BookmarkNoteIcon, CloseIcon, SparklesDocIcon } from "./icons.tsx";

export function DiscoveryCard({ item, en, busy, offline, selected, device, translation, pack, mode,
  onSelect, onTranslated, onAbstract, onMark, onNote }: {
  item: DiscoveryEntry; en: boolean; busy: boolean; offline: boolean; selected: boolean; device: string;
  pack: ReturnType<typeof useTranslationPack>;
  mode: DiscoveryTranslationMode; translation?: DiscoveryTranslation; onSelect: () => void; onTranslated: (result: DiscoveryTranslation) => void;
  onAbstract: (summary: string) => void; onMark: (mark: DiscoveryMark) => void; onNote: () => void;
}) {
  const t = (zh: string, english: string) => en ? english : zh;
  const [original, setOriginal] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [choice, setChoice] = useState(false);
  const [abstract, setAbstract] = useState<"idle" | "loading" | "failed">("idle");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [download, setDownload] = useState<number | null>(null);
  const job = useRef<AbortController | null>(null);
  useEffect(() => () => job.current?.abort(), []);
  const hn = item.blog?.source === "hackernews";
  const summarize = item.blog && !discoveryFeedOnly(item.blog.source);
  const saved = item.mark === "saved";
  const hidden = item.mark === "hidden";
  const display = (!original && translation) || item;
  const translatable = /[a-z]{2}/i.test(item.title + item.summary) &&
    (!item.blog || discoveryGroup(item.blog.source) === "international" || !/\p{Script=Han}/u.test(item.title + item.summary));
  async function getAbstract() {
    setAbstract("loading");
    setChoice(false);
    try {
      const { summary } = await loadPaperAbstract(item.id);
      onAbstract(summary);
      setOriginal(false);
      setAbstract("idle");
    } catch { setAbstract("failed"); }
  }
  const installed = pack.pack?.state === "ready";
  const local = mode === "local";
  const localReady = installed || device === "available";
  async function localTranslation(signal: AbortSignal) {
    if (!installed) return deviceTranslate(item, signal, setDownload);
    const { prefix, subject } = translationTitle(item.title, item.blog?.source);
    const [title, summary = ""] = await offlineTranslate(item.summary ? [subject, item.summary] : [subject], signal);
    return { title: prefix + title, summary };
  }
  async function translate() {
    if (job.current || busy) return;
    const controller = new AbortController();
    job.current = controller;
    setError("");
    setPending(true);
    if (local && !installed && device === "downloadable") setDownload(0);
    try {
      const translated = local ? await localTranslation(controller.signal) : await translateEntry(item.id, controller.signal);
      if (!controller.signal.aborted) {
        onTranslated(translated);
        setChoice(false);
        setOriginal(false);
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      const code = err instanceof ApiError && err.code;
      if (code === "PACK_INVALID" || code === "PACK_REQUIRED") void pack.refresh();
      setError(code === "TRANSLATION_BUSY" || code === "RATE_LIMITED" ? t("有翻译正在处理，请稍后再试。", "Busy. Try again shortly.")
        : local && !installed && device === "downloadable" ? t("语言包下载或初始化失败，可重试。没有调用模型。", "Language pack setup failed. Retry when connected. No model request was sent.")
        : local ? t("本机翻译失败，未调用云端服务。", "Device translation failed. No model request was sent.")
        : code === "LLM_GATEWAY_NOT_CONFIGURED" ? t("请检查「模型与 RAG」中的 LLM 翻译模型。", "Check the LLM translation model in Models & RAG.")
        : t("翻译失败，请检查模型设置或稍后重试。", "Check your model settings or retry."));
      setChoice(true);
    } finally {
      job.current = null;
      setDownload(null);
      setPending(false);
    }
  }

  const reasons = [
    item.matches.join(" · "),
    item.interest && t("已确认的兴趣", "Confirmed interest"),
    item.feedback === "saved" && t("与稍后阅读相似", "Similar to saved items"),
    item.feedback === "hidden" && t("与隐藏内容相似，降低推荐", "Ranked lower for similarity to hidden items"),
    item.follow_up && t("可能的后续 · ", "Possible follow-up · ") + item.follow_up.title + " (" + item.follow_up.date + ")",
  ].filter(Boolean);
  return <article tabIndex={-1} className={selected ? "selected" : ""} onFocus={onSelect} onPointerDown={onSelect}>
    <div className="discover-meta">
      <strong>{item.blog?.name ?? "arXiv"}</strong>
      {hn && item.blog && <span>{new URL(item.blog.url).hostname.replace(/^www\./, "")}</span>}
      {!item.blog && <span>{item.id}</span>}
      {item.published && <time dateTime={item.published}>{item.published}</time>}
      {!!item.authors.length && <span>{item.authors.join(", ")}</span>}
      {item.blog?.discussion_url && <a href={item.blog.discussion_url} target="_blank" rel="noopener noreferrer">
        {t("查看讨论", "Discussion")} <ArrowOutIcon width={13} height={13}/></a>}
    </div>
    <h3><a href={articleUrl(item)} target="_blank" rel="noopener noreferrer">{display.title} <ArrowOutIcon width={16} height={16}/></a></h3>
    {display.title !== item.title && <div className="discover-original" lang="en">{item.title}</div>}
    {display.summary && <p className={!expanded && display.summary.length > 130 ? "excerpt" : ""}>{display.summary}</p>}
    {!!reasons.length && <div className="discover-reasons">{reasons.join("  ·  ")}</div>}
    <div className="discover-bar">
      {!item.blog && !item.summary && <button className="v2-ghost-pill" disabled={offline || pending || busy || abstract === "loading"}
        title={t("从 arXiv 读取本篇摘要并保存在本机", "Load this abstract from arXiv and cache it locally")}
        onClick={() => void getAbstract()}>{abstract === "loading" ? t("正在获取…", "Loading…")
          : abstract === "failed" ? t("重试获取摘要", "Retry abstract") : t("获取摘要", "Load abstract")}</button>}
      {display.summary.length > 130 && <button className="v2-ghost-pill" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? t("收起", "Less") : t("展开摘要", "Read more")}</button>}
      {translatable && <button className="v2-ghost-pill" data-action="translate" disabled={pending || busy || abstract === "loading"}
        aria-expanded={choice} title={!local && !translation
          ? t("将本篇标题和摘要发给模型，可能产生费用 · T", "Send title and excerpt to the model. Charges may apply · T")
          : t("切换原文与中文翻译 · T", "Translate to Chinese or show original · T")}
        onClick={() => {
          if (translation) setOriginal(!original);
          else if (!choice && (!local || localReady)) void translate();
          else setChoice(!choice);
        }}>
        {pending ? t("翻译中…", "Translating…") : translation ? (original ? t("看译文", "Chinese") : t("看原文", "Original"))
          : !local ? t("LLM 翻译", "LLM translate") : localReady ? t("本机翻译", "Translate locally") : t("译为中文", "Translate to Chinese")}
      </button>}
      {pending && !choice && <button className="v2-ghost-pill" data-action="cancel-translation"
        onClick={() => job.current?.abort()}>{t("取消翻译", "Cancel translation")}</button>}
      {!hidden && <button disabled={busy || (!!summarize && offline)} className="v2-ghost-pill note-action"
        title={summarize ? t("将公开正文发给已配置的模型，生成可编辑的笔记", "Send the public article to your configured model") : undefined}
        onClick={onNote}>
        {summarize ? <SparklesDocIcon width={15} height={15}/> : <BookmarkNoteIcon width={15} height={15}/>}
        {summarize ? t("AI 总结", "AI summary") : t("存为笔记", "Save note")}</button>}
      {!hidden && <button className="v2-ghost-pill" data-action="save" disabled={busy} aria-pressed={saved}
        onClick={() => onMark(saved ? "none" : "saved")}>{saved ? t("取消收藏", "Unsave") : t("稍后阅读", "Save")}</button>}
      {!saved && <button className="v2-ghost-pill" disabled={busy} onClick={() => onMark(hidden ? "none" : "hidden")}>
        {hidden ? t("恢复", "Restore") : t("隐藏", "Hide")}</button>}
    </div>
    {abstract === "failed" && !item.summary && <p role="alert">{t("暂时无法读取摘要，可点标题查看原文。", "Abstract unavailable. Open the title to read the original.")}</p>}
    {choice && <div className="discover-translation">
      {local && !installed && download === null && <TranslationPack en={en} controller={pack}/>}
      {download !== null && <p role="status">{download < 100
        ? t("正在下载本机翻译组件 ", "Downloading translation files ") + download + "%"
        : t("正在本机翻译…", "Translating on device…")}</p>}
      {local && !localReady && !pending && <p>{t("也可以在页首切换到 LLM 翻译。", "You can also select LLM translation at the top of Discover.")}</p>}
      {error && <p role="alert">{error}</p>}
      <div className="discover-bar">
        {!pending && (!local || localReady) && <button disabled={busy} className="v2-btn-pill primary" onClick={() => void translate()}>
          {!local ? t("重试 LLM 翻译", "Retry LLM translation") : t("本机翻译", "Translate locally")}</button>}
        {local && !pending && !installed && device === "downloadable" && <button disabled={busy} className="v2-btn-pill" onClick={() => void translate()}>
          {t("使用浏览器语言包", "Download browser pack")}</button>}
        <button className="v2-ghost-pill" data-action="cancel-translation" aria-label={t("取消", "Cancel")} onClick={() => { job.current?.abort(); setChoice(false); }}>
          <CloseIcon width={15} height={15}/>{pending && t("取消翻译", "Cancel translation")}</button>
      </div>
    </div>}
  </article>;
}
