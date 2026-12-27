import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, RefObject } from "react";
import type { KnowledgePartitionInfo } from "../lib/types.ts";
import type { HistoryChat as Chat } from "../lib/session-drafts.ts";
import {
  groupSessions, readSessionGroupMode, SESSION_GROUP_MODE_META, SESSION_GROUP_MODE_ORDER,
  sessionQueryTerms, writeSessionGroupMode, type SessionGroupMode,
} from "../lib/session-grouping.ts";
import { ActionMenu, ConfirmAction } from "./ActionMenu.tsx";
import {
  ArchiveIcon, ChevronDownIcon, CreatedCalendarIcon, DownloadIcon, EditIcon, MoreIcon,
  RecentClockIcon, ScopeFolderIcon, TrashIcon,
} from "./icons.tsx";

type Popup = { anchor: HTMLElement; chat?: Chat | undefined };

const modeIcons = { created: CreatedCalendarIcon, scope: ScopeFolderIcon, updated: RecentClockIcon };
const enModes = { updated: "Recent", created: "Created", scope: "Library" };
const enBuckets: Record<string, string> = {
  today: "Today", yesterday: "Yesterday", last7d: "Last 7 days", last30d: "Last 30 days",
  earlier: "Earlier", "scope:all": "All knowledge",
};

function relativeTime(iso: string, en: boolean): string {
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) return "";
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000));
  if (minutes < 2) return en ? "now" : "刚刚";
  if (minutes < 60) return minutes + "m";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h";
  if (minutes < 43200) return Math.floor(minutes / 1440) + "d";
  return Math.floor(minutes / 43200) + "mo";
}

function highlighted(text: string, terms: string[], excerpt = false) {
  if (!terms.length) return text;
  const lower = text.toLowerCase();
  const match = terms.find(term => lower.includes(term));
  if (!match) return text;
  const at = lower.indexOf(match);
  const start = excerpt ? Math.max(0, at - 5) : 0;
  return <>{start > 0 && "…"}{text.slice(start, at)}<mark>{text.slice(at, at + match.length)}</mark>{text.slice(at + match.length)}</>;
}

export function searchHistoryKey(event: KeyboardEvent<HTMLInputElement>, clear: () => void) {
  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
  if (event.key === "Escape" && event.currentTarget.value) {
    event.preventDefault();
    event.stopPropagation();
    clear();
    return;
  }
  if (!["ArrowUp", "ArrowDown", "Enter"].includes(event.key)) return;
  const list = event.currentTarget.closest("aside")?.querySelectorAll<HTMLButtonElement>(".v2-session-item-btn");
  if (!list?.length) return;
  event.preventDefault();
  if (event.key === "Enter") list[0]?.click();
  else list[event.key === "ArrowDown" ? 0 : list.length - 1]?.focus();
}

function RenameField({ chat, en, finish }: { chat: Chat; en: boolean; finish: (title?: string) => void }) {
  const submitted = useRef(false);
  function done(value?: string) {
    if (submitted.current) return;
    submitted.current = true;
    finish(value?.trim());
  }
  return <input type="text" className="v2-session-rename-input" defaultValue={chat.title}
    aria-label={en ? "Chat title" : "对话标题"} autoFocus onFocus={event => event.currentTarget.select()}
    onBlur={event => done(event.currentTarget.value)}
    onKeyDown={event => {
      event.stopPropagation();
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter" || event.key === "Escape") {
        event.preventDefault();
        done(event.key === "Enter" ? event.currentTarget.value : undefined);
      }
    }}/>;
}

interface SessionHistoryProps {
  sessions: Chat[];
  partitions: KnowledgePartitionInfo[];
  activeId: string | null;
  visible: boolean;
  query: string;
  inputRef: RefObject<HTMLInputElement | null>;
  en: boolean;
  clear: () => void;
  review: { id: string; request?: number } | undefined;
  onOpen: (id: string, review: boolean) => void;
  onRename: (id: string, title: string) => void;
  onArchive: (id: string) => void;
  onExport: (id: string) => void;
  onDelete: (id: string, unsent: boolean) => void;
  onShowArchive: () => void;
  retry: (() => void) | undefined;
}

export const SessionHistory = memo(function SessionHistory({
  sessions, partitions, activeId, visible, query, inputRef, en, clear, review, onOpen,
  onRename, onArchive, onExport, onDelete, onShowArchive, retry,
}: SessionHistoryProps) {
  const [mode, setMode] = useState<SessionGroupMode>(readSessionGroupMode);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [menu, setMenu] = useState<Popup | null>(null);
  const [editing, setEditing] = useState<string>();
  const [removing, setRemoving] = useState<Chat>();
  const scroll = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => groupSessions(sessions, { mode, query, partitions }), [mode, query, sessions, partitions]);
  const terms = useMemo(() => sessionQueryTerms(query), [query]);
  const search = terms.length > 0;
  const count = groups.reduce((sum, group) => sum + group.items.length, 0);
  const modeLabel = (id: SessionGroupMode) => en ? enModes[id] : SESSION_GROUP_MODE_META[id].shortLabel;
  const ModeIcon = modeIcons[mode];
  const selected = menu?.chat;

  useEffect(() => { scroll.current?.scrollTo(0, 0); }, [mode, query]);
  useEffect(() => { if (!visible) setMenu(null); }, [visible]);

  function toggle(anchor: HTMLElement, chat?: Chat) {
    setMenu(prev => prev?.anchor === anchor ? null : { anchor, chat });
  }

  function chooseMode(value: SessionGroupMode) {
    setMode(value);
    setCollapsed(new Set());
    writeSessionGroupMode(value);
  }

  function toggleGroup(key: string) {
    setCollapsed(old => {
      const next = new Set(old);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function historyKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (!(event.target instanceof HTMLButtonElement) || !event.target.matches(".v2-session-item-btn")) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      inputRef.current?.focus();
      return;
    }
    if (event.key === "F2") {
      event.preventDefault();
      if (!event.target.hasAttribute("data-unsent")) setEditing(event.target.dataset.session);
      return;
    }
    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(".v2-session-item-btn")];
    const index = rows.indexOf(event.target);
    const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 :
      index + (event.key === "ArrowUp" ? -1 : 1);
    (rows[next] ?? inputRef.current)?.focus();
  }

  return <>
    <div className="sv-history-bar">
      <button className="v2-session-sort-btn" type="button" aria-haspopup="menu"
        aria-expanded={!!menu && !selected} onClick={event => toggle(event.currentTarget)}
        title={en ? "Group chats by" : "选择对话分组方式"}>
        <ModeIcon width={14} height={14}/>{modeLabel(mode)}<ChevronDownIcon width={12} height={12}/>
      </button>
      {search ? <span className="sv-hit-count" role="status">{count}{en ? count === 1 ? " match" : " matches" : " 条结果"}</span> :
        <button className="v2-icon-btn sv-history-archive" type="button" onClick={onShowArchive}
          title={en ? "Archived chats" : "已归档的对话"} aria-label={en ? "Archived chats" : "已归档的对话"}>
          <ArchiveIcon width={15} height={15}/>
        </button>}
    </div>
    <div className="v2-session-scroll" ref={scroll} onKeyDown={historyKeys}
      aria-label={en ? "Chat history" : "历史对话"} role="region">
      {retry && <div className="v2-empty-sessions" role="alert">
        {en ? "Could not refresh chat history." : "未能刷新对话历史。"}
        <button type="button" onClick={retry}>{en ? "Retry" : "重试"}</button>
      </div>}
      {!retry && !count && <div className="v2-empty-sessions">
        {search ? <>
          {en ? "No chats found. Try a title or a folder name." : "没有匹配的对话，试试标题或知识库名称。"}
          <button type="button" onClick={() => { clear(); inputRef.current?.focus(); }}>
            {en ? "Clear search" : "清空搜索"}
          </button>
        </> : en ? "Your chats will appear here." : "对话会保存在这里。"}
      </div>}
      {groups.map(group => {
        const folded = !search && collapsed.has(group.key);
        const label = en ? enBuckets[group.key] ?? group.label : group.label;
        return <div key={group.key} className="v2-session-group">
          {!search && <button type="button" className="v2-session-group-label" aria-expanded={!folded}
            onClick={() => toggleGroup(group.key)} title={label}>
            <ChevronDownIcon width={12} height={12}/>
            <span>{label}</span>
            <small>{group.items.length}</small>
          </button>}
          {!folded && <div className="v2-session-list">
            {group.items.map(item => {
              const id = item.session_id;
              const active = activeId === id;
              const recheck = review?.id === id;
              const loading = recheck && review.request !== undefined;
              const date = mode === "created" ? item.created_at : item.updated_at;
              const more = en ? "Chat actions" : "对话操作";
              const secondary = search && !terms.every(term => item.title.toLowerCase().includes(term))
                ? terms.some(term => item.preview.toLowerCase().includes(term))
                  ? item.preview : partitions.find(row => row.id === item.partition_id)?.name ?? (en ? "All knowledge" : "全部知识库")
                : "";
              return <div key={id} className={active ? "v2-session-row active" : "v2-session-row"}>
                {editing === id ? <RenameField chat={item} en={en} finish={title => {
                  setEditing(undefined);
                  if (title && title !== item.title) onRename(id, title);
                }}/> : <>
                  <button type="button" className="v2-session-item-btn" data-session={id} data-unsent={item.unsent || undefined}
                    aria-current={active ? "page" : undefined} aria-busy={loading || undefined}
                    aria-disabled={loading || undefined} onClick={() => { if (!loading) onOpen(id, recheck); }}
                    title={item.hasDraft ? item.title + (en ? " · Draft in this window only" : " · 草稿仅在此窗口暂存") : item.title}>
                    <span className="sv-history-copy">
                      <span className="v2-session-title">
                        {item.hasDraft && <span className="sv-history-draft">{en ? "Draft" : "草稿"}</span>}
                        {highlighted(item.title, terms)}
                      </span>
                      {recheck ? <span className="sv-history-excerpt sv-history-recheck">
                        {loading ? en ? "Reloading…" : "正在读取…" : en ? "Reload chat" : "点击重新读取"}
                      </span> : secondary && <span className="sv-history-excerpt">{highlighted(secondary, terms, true)}</span>}
                    </span>
                    <span className="v2-session-time">{relativeTime(date, en)}</span>
                  </button>
                  <button className="sv-history-more" type="button" aria-label={more + " · " + item.title}
                    aria-haspopup="menu" aria-expanded={selected?.session_id === id} title={more}
                    onClick={event => toggle(event.currentTarget, item)}>
                    <MoreIcon width={16} height={16}/>
                  </button>
                </>}
              </div>;
            })}
          </div>}
        </div>;
      })}
    </div>
    {menu && visible && <ActionMenu anchor={menu.anchor} onClose={() => setMenu(null)}
      label={selected?.title ?? (en ? "Group chats by" : "对话分组方式")}
      items={selected?.unsent ? [
        { label: en ? "Discard draft" : "丢弃草稿", icon: <TrashIcon width={16} height={16}/>, select: () => setRemoving(selected), danger: true },
      ] : selected ? [
        { label: en ? "Rename" : "重命名", icon: <EditIcon width={16} height={16}/>, select: () => setEditing(selected.session_id) },
        { label: en ? "Export Markdown" : "导出 Markdown", icon: <DownloadIcon width={16} height={16}/>, select: () => onExport(selected.session_id) },
        { label: en ? "Archive" : "归档", icon: <ArchiveIcon width={16} height={16}/>, select: () => onArchive(selected.session_id) },
        { label: en ? "Delete" : "删除", icon: <TrashIcon width={16} height={16}/>, select: () => setRemoving(selected), danger: true },
      ] : SESSION_GROUP_MODE_ORDER.map(value => {
        const Icon = modeIcons[value];
        return { label: modeLabel(value), icon: <Icon width={16} height={16}/>,
          checked: value === mode, select: () => chooseMode(value) };
      })}/>}
    {removing && <ConfirmAction
      title={removing.unsent ? en ? "Discard draft?" : "丢弃这份草稿？" : en ? "Delete this conversation?" : "删除这段对话？"}
      explanation={removing.unsent ? removing.title : en
        ? "“" + removing.title + "” and any unsent text will be permanently deleted."
        : "「" + removing.title + "」和未发送的内容将一并删除，无法恢复。"}
      cancel={en ? "Cancel" : "取消"} confirm={removing.unsent ? en ? "Discard" : "丢弃" : en ? "Delete" : "删除对话"}
      onCancel={() => setRemoving(undefined)}
      onConfirm={() => { setRemoving(undefined); onDelete(removing.session_id, !!removing.unsent); }}/>}
  </>;
});
