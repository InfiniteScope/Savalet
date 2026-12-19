import { useEffect, useId, useMemo, useRef, useState } from "react";
import { t } from "../lib/i18n.ts";
import { helpTopics, matchesTopic, type GuideEnvironment, type GuideTarget } from "../lib/handbook.ts";
import { formatKeyComboParts } from "../lib/shortcuts.ts";
import { ArrowOutIcon, BookIcon, ChevronDownIcon, CloseIcon, RefreshIcon, SearchIcon } from "./icons.tsx";
import "./UsageHelp.css";

export interface HelpPosition { query: string; topic?: string }

export interface UsageHelpProps extends GuideEnvironment {
  canManage: boolean;
  guideLinesShortcut: string;
  initial?: HelpPosition;
  onNavigateTab: (tab: GuideTarget, position?: HelpPosition) => void;
  onReplayGuide: () => void;
}

export function UsageHelp({
  language, local, desktop, canManage, guideLinesShortcut, onNavigateTab, onReplayGuide, initial,
}: UsageHelpProps) {
  const en = language === "en";
  const [query, setQuery] = useState(initial?.query ?? "");
  const prefix = useId();
  const search = useRef<HTMLInputElement>(null);
  const library = useMemo(() => helpTopics({ language, local, desktop }), [language, local, desktop]);
  const visible = library.filter(topic => matchesTopic(topic, query));
  const [active, setActive] = useState<string | null>(initial?.topic ?? visible[0]?.id ?? null);
  useEffect(() => {
    if (!initial) return;
    if (initial.topic) {
      const handle = document.getElementById(prefix + "-title-" + initial.topic);
      handle?.focus({ preventScroll: true });
      handle?.closest("section")?.scrollIntoView({ block: "nearest" });
    } else search.current?.focus({ preventScroll: true });
  }, [initial, prefix]);
  const keys = formatKeyComboParts(guideLinesShortcut);
  if (!canManage) return null;

  function updateQuery(value: string) {
    setQuery(value);
    setActive(value.trim() ? library.find(topic => matchesTopic(topic, value))?.id ?? null : null);
  }

  function reveal(id: string) {
    setActive(id);
    requestAnimationFrame(() => {
      const handle = document.getElementById(prefix + "-title-" + id);
      handle?.focus({ preventScroll: true });
      handle?.scrollIntoView({ block: "nearest" });
    });
  }

  return <div className="sv-help">
    <div className="sv-help-intro">
      <BookIcon width={22} height={22}/>
      <div>
        <h3>{en ? "First time here?" : "从哪里开始？"}</h3>
        <p>{en ? "Search for a task below or replay the tour." : "在下方搜索问题，或按图解熟悉工作台。"}</p>
      </div>
      <button type="button" className="v2-btn-pill" onClick={onReplayGuide}>
        <RefreshIcon width={14} height={14}/>{t(language, "settings.help.replayGuide")}
      </button>
    </div>
    <div className="sv-help-search">
      <SearchIcon width={16} height={16}/>
      <input type="search" ref={search} autoComplete="off" value={query} onChange={e => updateQuery(e.target.value)}
        aria-label={en ? "Search help" : "搜索帮助"}
        placeholder={en ? "Search for a task, feature or problem" : "搜索操作或问题，如：接入、备份、搜不到资料"}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape" && query) {
            e.preventDefault();
            e.stopPropagation();
            updateQuery("");
          }
          if ((e.key === "Enter" || e.key === "ArrowDown") && visible.length) {
            e.preventDefault();
            reveal(visible[0].id);
          }
        }}/>
      {query && <button type="button" aria-label={en ? "Clear" : "清空帮助搜索"}
        onClick={() => { updateQuery(""); search.current?.focus(); }}><CloseIcon width={16} height={16}/></button>}
    </div>
    <div className="sv-help-section" role="status">
      <h3>{query.trim() ? (en ? "Matches" : "匹配结果") : (en ? "How to" : "操作指南")}</h3>
      <span>{visible.length}</span>
    </div>
    {visible.map((topic, i) => {
      const open = active === topic.id;
      const title = prefix + "-title-" + topic.id;
      const panel = prefix + "-body-" + topic.id;
      return <section key={topic.id} className="sv-help-topic" data-open={open}>
        <h4><button className="sv-help-title" type="button" id={title} aria-controls={panel} aria-expanded={open}
          onClick={() => {
            setActive(open ? null : topic.id);
            if (!open) requestAnimationFrame(() => document.getElementById(title)
              ?.closest("section")?.scrollIntoView({ block: "nearest" }));
          }}
          onKeyDown={e => {
            if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
            e.preventDefault();
            const next = Math.min(Math.max(0, i + (e.key === "ArrowUp" ? -1 : 1)), visible.length - 1);
            document.getElementById(prefix + "-title-" + visible[next].id)?.focus();
          }}>
          <span>{topic.label}</span><strong>{topic.title}</strong><ChevronDownIcon width={16} height={16}/>
        </button></h4>
        <div id={panel} role="region" aria-labelledby={title} hidden={!open} className="sv-help-answer">
          {open && <>
            <ol>{topic.steps.map((step, n) => <li key={n}>{step}
              {n === 2 && topic.id === "citations" && <span className="sv-help-combo">
                {keys.map(key => <kbd key={key} className="sv-help-kbd">{key}</kbd>)}
              </span>}
            </li>)}</ol>
            <div className="sv-help-links">
              <button type="button" onClick={() => onNavigateTab(topic.destination, { query, topic: topic.id })}>
                {topic.action}<ArrowOutIcon width={14} height={14}/>
              </button>
              {["citations", "work"].includes(topic.id) && <button type="button" onClick={() => onNavigateTab("shortcuts", { query, topic: topic.id })}>
                {t(language, "settings.tab.shortcuts")}<ArrowOutIcon width={14} height={14}/>
              </button>}
              {topic.id === "desktop" && <button type="button" onClick={() => onNavigateTab("plugins", { query, topic: topic.id })}>
                {t(language, "settings.tab.plugins")}<ArrowOutIcon width={14} height={14}/>
              </button>}
              {topic.id === "profile" && <button type="button" onClick={() => onNavigateTab("security", { query, topic: topic.id })}>
                {t(language, "settings.tab.security")}<ArrowOutIcon width={14} height={14}/>
              </button>}
            </div>
          </>}
        </div>
      </section>;
    })}
    {!visible.length && <div className="sv-help-empty">
      <p>{en ? "No matches. Try “MCP”, “folder” or “history”." : "没找到对应操作，试试「接入」「目录」或「归档」。"}</p>
      <button type="button" className="v2-btn-pill" onClick={() => { updateQuery(""); search.current?.focus(); }}>
        {en ? "Show all" : "查看全部"}
      </button>
    </div>}
  </div>;
}
