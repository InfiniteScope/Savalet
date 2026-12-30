import { useEffect, useId, useRef, useState } from "react";
import { allFrozen, folderLabel } from "../lib/folder-activity.ts";
import type { KeyboardEvent } from "react";
import type { ChatPermissionMode, KnowledgeGroup, KnowledgePartitionInfo } from "../lib/types.ts";
import type { UiLanguage } from "../lib/theme.ts";
import { t } from "../lib/i18n.ts";
import { workspaceOptions } from "../lib/composer-choices.ts";
import type { NewFolderOptions } from "../lib/composer-choices.ts";
import { CheckIcon, CloseIcon, PlusIcon, SearchIcon } from "./icons.tsx";

function moveFocus(event: KeyboardEvent<HTMLElement>, list: HTMLElement | null, search?: HTMLElement | null) {
  if (!list || event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.metaKey || event.ctrlKey) return;
  const fromSearch = search === event.target;
  if (!fromSearch && !list.contains(event.target as Node)) return;
  const rows = Array.from(list.querySelectorAll<HTMLButtonElement>('[role="option"]:enabled'));
  const index = rows.indexOf(event.target as HTMLButtonElement);
  if (!rows.length || (index < 0 && !fromSearch)) return;
  let next: HTMLElement | undefined;
  if (event.key === "ArrowDown") next = rows[index + 1] ?? search ?? rows[0];
  else if (event.key === "ArrowUp") next = rows[index - 1] ?? (fromSearch ? null : search) ?? rows.at(-1);
  else if (!fromSearch && event.key === "Home") next = rows[0];
  else if (!fromSearch && event.key === "End") next = rows.at(-1);
  if (next) {
    event.preventDefault();
    next.focus();
  }
}

interface WorkspaceProps {
  language: UiLanguage;
  partitions: KnowledgePartitionInfo[];
  groups: KnowledgeGroup[];
  workOnlyIds: ReadonlySet<string> | undefined;
  activeId: string;
  defaultId: string | null;
  onSelect: (id: string) => void;
  onClose: () => void;
  attaching: boolean;
  allowWriteByDefault: boolean;
  pick: ((options: NewFolderOptions) => Promise<boolean>) | undefined;
  attach: ((path: string, options: NewFolderOptions) => Promise<boolean>) | undefined;
}

export function WorkspaceMenu({
  language, partitions, groups, workOnlyIds, activeId, defaultId, onSelect, onClose, attaching, pick, attach, allowWriteByDefault,
}: WorkspaceProps) {
  const en = language === "en";
  const listId = useId();
  const [query, setQuery] = useState("");
  const [path, setPath] = useState("");
  const [manual, setManual] = useState(false);
  const [indexIntoKb, setIndexIntoKb] = useState(false);
  const [allowWrite, setAllowWrite] = useState(allowWriteByDefault);
  const [error, setError] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const pathToggle = useRef<HTMLButtonElement>(null);
  const options = workspaceOptions(partitions, groups, query, t(language, "nav.allKb"));
  const available = options.filter(o => !allFrozen(o.partition?.roots ?? []));
  const firstTab = available.some(o => o.id === activeId) ? activeId : available[0]?.id;
  const label = en ? "Conversation workspace" : "本对话工作区";
  const searchLabel = en ? "Find a workspace, group or folder" : "搜索工作区、分组或目录";

  useEffect(() => {
    const selected = list.current?.querySelector<HTMLButtonElement>('[tabindex="0"]');
    const target = window.matchMedia("(pointer: coarse)").matches ? selected : search.current ?? selected;
    target?.focus({ preventScroll: true });
    selected?.scrollIntoView({ block: "nearest" });
  }, []);
  useEffect(() => {
    if (list.current && query) list.current.scrollTop = 0;
  }, [query]);

  async function add(run: () => Promise<boolean>) {
    if (attaching) return;
    setError("");
    try {
      if (await run() && list.current) onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : en ? "Could not add this folder." : "添加目录失败");
    }
  }

  return (
    <div className="v2-pop-menu v2-aside-pop-menu v2-ws-pop-menu" role="dialog" aria-label={label}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape" && (manual || query)) {
          event.preventDefault();
          event.stopPropagation();
          if (manual) {
            setManual(false);
            setError("");
            pathToggle.current?.focus();
          } else {
            setQuery("");
            search.current?.focus();
          }
          return;
        }
        if (event.target === search.current && event.key === "Enter" && query.trim()) {
          event.preventDefault();
          const first = list.current?.querySelector<HTMLButtonElement>('[role="option"]:enabled');
          if (options.length === 1) first?.click();
          else first?.focus();
          return;
        }
        moveFocus(event, list.current, search.current);
      }}>
      <div className="v2-ws-pop-head">
        <strong>{label}</strong>
        <span>{en ? "Also used for new chats" : "新对话沿用此选择"}</span>
      </div>
      {(partitions.length >= 5 || query) && (
        <div className="v2-ws-search">
          <SearchIcon width={15} height={15}/>
          <input type="search" ref={search} value={query} placeholder={searchLabel} aria-label={searchLabel}
            onChange={event => setQuery(event.target.value)} aria-controls={listId}/>
          {query && <button type="button" aria-label={en ? "Clear search" : "清空搜索"}
            onClick={() => { setQuery(""); search.current?.focus(); }}><CloseIcon width={14} height={14}/></button>}
        </div>
      )}
      <div id={listId} className="v2-ws-pop-list" ref={list} role="listbox" aria-label={label}>
        {options.map(({ id, name, group, partition }) => {
          const roots = partition?.roots ?? [];
          const writable = !partition?.protected && roots.some(root => root.allow_owner_write && !root.frozen);
          const frozen = allFrozen(roots);
          const workOnly = roots.length > 0 && roots.every(root =>
            root.default_depth === "catalog-only" || (!root.default_depth && workOnlyIds?.has(root.workspace_id)));
          const details = !partition ? (en ? "Search across collections" : "跨分组检索")
            : workOnly ? (en ? "Read on demand · No text index" : "按需读取 · 未建正文索引")
            : roots.some(root => root.is_default_notes) ? (en ? "Notes folder" : "默认笔记目录")
            : en ? `${partition.indexed_count}/${partition.file_count} indexed` : `已索引 ${partition.indexed_count}/${partition.file_count}`;
          const access = writable ? (en ? "Writable" : "可写") : (en ? "Read only" : "只读");
          return (
            <button key={id} type="button" role="option" tabIndex={id === firstTab ? 0 : -1}
              className={id === activeId ? "v2-pop-item selected" : "v2-pop-item"} aria-selected={id === activeId}
              disabled={attaching || frozen} onClick={() => { onSelect(id); onClose(); }}>
              <span className="v2-pop-item-info">
                <span className="v2-pop-item-title">
                  <span className="v2-ws-opt-name" title={name}>{name}</span>
                  {id === (defaultId ?? "") && <span className="v2-ws-default">{en ? "Default" : "默认"}</span>}
                </span>
                <span className="v2-pop-item-desc">{[group, folderLabel(roots, en), !frozen && details].filter(Boolean).join(" · ")}</span>
              </span>
              {partition && !frozen && <span className="v2-ws-access">{access}</span>}
              <span className="v2-pop-check"><CheckIcon width={15} height={15}/></span>
            </button>
          );
        })}
      </div>
      {!options.length && <span role="status" className="v2-ws-empty">{en ? "No matching workspaces" : "没有匹配的工作区"}</span>}
      {(pick || attach) && (
        <div className="v2-ws-pop-footer">
          <div className="v2-ws-options" role="group" aria-label={en ? "New folders" : "新目录设置"}>
            <label className="v2-ws-write-opt">
              <input type="checkbox" checked={allowWrite} disabled={attaching} onChange={event => setAllowWrite(event.target.checked)}/>
              {en ? "Allow writes" : "新目录允许写入"}
            </label>
            <label className="v2-ws-write-opt">
              <input type="checkbox" checked={indexIntoKb} disabled={attaching} onChange={event => setIndexIntoKb(event.target.checked)}/>
              {en ? "Add to Knowledge" : "同时加入知识库"}
            </label>
          </div>
          <div className="v2-ws-pop-actions">
            {pick && <button type="button" className="v2-ws-pick-btn" disabled={attaching}
              onClick={() => void add(() => pick({ allowWrite, indexIntoKb }))}>
              <PlusIcon width={14} height={14}/>
              {attaching ? en ? "Adding…" : "添加中…" : en ? "Choose folder…" : "选择本机文件夹…"}
            </button>}
            {attach && <button type="button" ref={pathToggle} className="v2-ws-path-toggle" aria-expanded={manual}
              disabled={attaching} onClick={() => { setManual(!manual); setError(""); }}>
              {en ? "Enter path" : "输入路径"}
            </button>}
          </div>
          {manual && attach && (
            <form className="v2-ws-manual-row" onSubmit={event => {
              event.preventDefault();
              if (path.trim()) void add(() => attach(path.trim(), { allowWrite, indexIntoKb }));
            }}>
              <input type="text" autoFocus className="v2-ws-manual-input" value={path} disabled={attaching}
                placeholder={en ? "Local folder path" : "本机文件夹路径"} aria-label={en ? "Folder path" : "本机文件夹路径"}
                onChange={event => { setPath(event.target.value); setError(""); }}
                onKeyDown={event => {
                  if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
                }}/>
              <button type="submit" className="v2-ws-manual-submit" disabled={attaching || !path.trim()}>
                {en ? "Add" : "添加"}
              </button>
            </form>
          )}
          <span className="v2-ws-hint">{manual
            ? en ? "Missing folders will be created." : "输入的路径不存在时，会创建目录。"
            : en ? "Existing folders keep their previous settings." : "已添加的目录保留原有设置。"}</span>
          {error && <div className="v2-ws-pop-err" role="alert">{error}</div>}
        </div>
      )}
    </div>
  );
}

export function PermissionMenu({ language, canAutoWrite, mode, all, onSelect }: {
  language: UiLanguage;
  canAutoWrite: boolean;
  mode: ChatPermissionMode;
  all: boolean;
  onSelect: (mode: ChatPermissionMode) => void;
}) {
  const en = language === "en";
  const list = useRef<HTMLDivElement>(null);
  const rows: [ChatPermissionMode, string, string][] = [
    ["read_only", en ? "Read only" : "严格只读",
      en ? "No file changes, verification runs or preference learning." : "不改文件、不执行验证，也不从本轮学习偏好。"],
    ["controlled_write", en ? "Ask before writing" : "逐次确认",
      en ? "Review each proposed change before saving." : "写入前先看改动，确认后再保存。"],
  ];
  if (canAutoWrite) {
    const target = all ? (en ? "all writable folders" : "全部已授权的可写目录")
      : (en ? "writable folders here" : "当前工作区的可写目录");
    rows.push(["auto_write", en ? "Automatic writes" : "自动写入", en
      ? `Skip file prompts in ${target} until you change chat or workspace. Verification still needs approval.`
      : `${target}免确认。切换对话或工作区后重置，执行验证仍需确认。`]);
  }
  useEffect(() => {
    list.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus({ preventScroll: true });
  }, []);
  return (
    <div className="v2-pop-menu v2-aside-pop-menu v2-perm-pop-menu" role="listbox" ref={list}
      aria-label={en ? "Write permissions" : "写入权限"} onKeyDown={event => moveFocus(event, list.current)}>
      {rows.map(([id, title, description]) => (
        <button key={id} type="button" role="option" aria-selected={mode === id} tabIndex={mode === id ? 0 : -1}
          className={mode === id ? "v2-pop-item selected" : "v2-pop-item"} onClick={() => onSelect(id)}>
          <span className="v2-pop-item-info">
            <span className="v2-pop-item-title">{title}</span>
            <span className="v2-pop-item-desc">{description}</span>
          </span>
          <span className="v2-pop-check"><CheckIcon width={15} height={15}/></span>
        </button>
      ))}
    </div>
  );
}
