import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { UpdateState } from "../lib/api.ts";
import { active, displayState, progressLabel, ringFraction, stateLabel, taskLabel, taskTitle, taskTitles, type Task } from "../lib/background-tasks.ts";
import { useBackgroundTasks } from "../lib/use-background-tasks.ts";
import { CheckIcon, CloseIcon, RefreshIcon } from "./icons.tsx";
import "./BackgroundTasks.css";

type Status = ReturnType<typeof useBackgroundTasks>;
type Placement = "main" | "pill" | "mini";

function Ring({ fraction, running, count, alert, quiet = false, finished }: {
  fraction?: number; running: boolean; count?: number; alert?: boolean; quiet?: boolean; finished?: boolean;
}) {
  const unknown = running && fraction === undefined;
  const style = !running ? "idle" : unknown && !quiet ? "moving" : "active";
  return <svg className={"sv-task-ring is-" + style} width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
    <circle className="sv-task-track" cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" strokeWidth="1.75"/>
    {running && fraction !== 0 && !(quiet && unknown) && <circle className="sv-task-arc" cx="12" cy="12" r="9.5"
      stroke="currentColor" strokeWidth="2" pathLength="100" fill="none" strokeLinecap="round" transform="rotate(-90 12 12)"
      strokeDasharray={(unknown ? 24 : fraction! * 100) + " 100"}/>}
    {running && fraction === 0 && <circle cx="12" cy="2.5" r="1.5" fill="currentColor"/>}
    {quiet && unknown && <path stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" d="M7 12h.1m4.9 0h.1m4.9 0h.1"/>}
    {finished ? <path className="sv-task-done" stroke="currentColor" strokeWidth="2" strokeLinecap="round"
      strokeLinejoin="round" fill="none" d="M7.5 12.5l3 3 6-7"/> :
      alert ? <path className="sv-task-alert" stroke="currentColor" strokeWidth="2" strokeLinecap="round" d="M12 8v4.5m0 3v.1"/>
      : count !== undefined && (count > 1 || (count === 1 && fraction === 0)) &&
        <text x="12" y="15.3" fill="currentColor" textAnchor="middle">{count > 99 ? "+" : count}</text>}
  </svg>;
}

function timeLabel(value: string | undefined, en: boolean) {
  return value && new Date(value).toLocaleTimeString(en ? "en-GB" : "zh-CN", { hour12: false });
}

function TaskList({ tasks, en, stale, titles }: {
  tasks: Task[]; en: boolean; stale?: boolean; titles?: ReadonlyMap<Task, string>;
}) {
  return <ul className="sv-task-list">{tasks.map(task => {
    const time = task.finished_at ?? task.started_at;
    const stamp = task.finished_at ? en ? "Finished" : "结束时间" : en ? "Started" : "开始时间";
    const state = displayState(task);
    const problem = state === "failed" ? "is-failed" :
      state === "partial" || state === "incomplete" || task.issue ? "is-partial" : "";
    return <li key={task.id}>
      <div className={"sv-task-icon " + problem} aria-hidden="true">
        {problem ? "!" : state === "completed" ? <CheckIcon width={16} height={16}/> :
          <Ring running={!stale && task.state === "running"} fraction={ringFraction([task])} quiet/>}
      </div>
      <div className="sv-task-body">
        <div className="sv-task-title">
          <strong>{titles?.get(task) ?? taskTitle(task, en)}</strong>
          <span className={problem}>{stateLabel(task, en)}</span>
        </div>
        {(task.progress || time) && <div className="sv-task-amount">
          {task.progress && <span>{progressLabel(task.progress, en)}</span>}
          {time && <time dateTime={time} title={stamp}>{timeLabel(time, en)}</time>}
        </div>}
        {task.current_progress && <div>{en ? "Current batch · " : "当前批次 · "}{progressLabel(task.current_progress, en)}</div>}
        {task.issue === "incomplete_vectors" && <div className="sv-task-issue">
          {en ? "Some embeddings are missing. Keyword search is available." : "部分向量未生成，仍可使用关键词检索。"}
        </div>}
        {task.issue === "failed_files" && <div className="sv-task-issue">
          {en ? "Some files could not be indexed. Counts include failed files." : "有文件未能索引，处理数包含失败的文件。"}
        </div>}
      </div>
    </li>;
  })}</ul>;
}

function problemText({ error, snapshot }: Status, en: boolean) {
  if (error === "denied") return en ? "Only the local owner can view these tasks." : "仅本机主人可以查看任务。";
  if (error === "unsupported") return en ? "Update the local service to see background tasks." : "请更新本地服务后再查看后台任务。";
  if (error) return snapshot ? en ? "Refresh failed. Showing the last snapshot." : "刷新失败，以下为上次读取的状态。"
    : en ? "Could not load background tasks." : "暂时无法读取后台任务。";
  if (snapshot?.unavailable.length) {
    const sources = snapshot.unavailable.filter(kind => kind !== "indexing" || !snapshot.unavailable.includes("embedding"));
    return (en ? "Unavailable · " : "暂时无法读取 · ") + sources.map(kind => taskLabel(kind, en)).join(en ? ", " : "、");
  }
}

export function TaskControl({ status, en, placement, open, onOpen, onDismiss, shellOffline }: {
  status: Status; en: boolean; placement: Placement; open: boolean; onOpen: () => void; onDismiss: () => void;
  shellOffline?: boolean;
}) {
  const id = useId();
  const anchor = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const refresh = useRef<HTMLButtonElement>(null);
  // Polling can remove Retry while someone tabs through the dialog. Restore
  // its keyboard position before removal, only if focus is still there.
  const retryRef = useCallback((node: HTMLButtonElement | null) => {
    if (!node) return;
    return () => {
      if (document.activeElement === node) refresh.current?.focus({ preventScroll: true });
    };
  }, []);
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  const title = en ? "Background tasks" : "后台任务";
  const { snapshot, updateTask, error, retry, refreshing } = status;
  const warning = problemText(status, en);
  const stale = !!error;
  const tasks = snapshot?.tasks ?? [];
  const pending = stale ? [] : tasks.filter(active);
  if (updateTask) pending.push(updateTask);
  const recent = tasks.filter(row => !active(row));
  const count = pending.length;
  const failure = recent.some(task => displayState(task) !== "completed");
  const finished = status.finished && !shellOffline && !warning && !failure && !count;
  const single = count === 1 ? pending[0] : undefined;
  const activity = single ? [
    taskTitle(single, en), (single.state === "queued" || !single.progress) && stateLabel(single, en),
    single.progress && progressLabel(single.progress, en),
  ].filter(Boolean).join(" · ") : en ? count + " in progress" : count + " 项进行中";
  const partial = en ? "Partial status" : "状态不完整";
  const stamp = stale ? en ? "Stale snapshot" : "服务状态已过期"
    : warning ? partial : en ? "Last checked" : "上次读取";
  const tip = title + " · " + (shellOffline ? en ? "Connection interrupted · Retry" : "桌面服务连接中断 · 重试"
    : count ? activity + (warning ? " · " + partial : "")
    : stale ? en ? "Status unavailable" : "状态不可用"
    : warning ? partial
    : !snapshot ? en ? "Checking…" : "正在读取…"
    : failure ? en ? "Recent task incomplete" : "最近有任务未完成"
    : finished ? en ? "Completed" : "已完成"
    : en ? "Idle" : "空闲");
  const alert = !!warning || shellOffline || (!count && failure);
  const visible = open && placement !== "pill";
  const titles = visible ? taskTitles(tasks, en) : undefined;
  const previous = visible && stale ? tasks.filter(active) : [];

  useLayoutEffect(() => {
    if (!visible) return;
    const outside = (event: Event) => {
      if (!(event.target instanceof Node) || panel.current?.contains(event.target) || anchor.current?.contains(event.target)) return;
      dismiss.current();
    };
    const blur = () => dismiss.current();
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    window.addEventListener("blur", blur);
    close.current?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      window.removeEventListener("blur", blur);
    };
  }, [visible]);

  function back() {
    onDismiss();
    // Companion editors restore their own focus when returning from the panel.
    // An explicit close belongs to the trigger even if an editor just resumed.
    requestAnimationFrame(() => { if (!panel.current) anchor.current?.focus({ preventScroll: true }); });
  }

  const closeLabel = en ? "Close tasks" : "关闭任务列表";
  const refreshLabel = en ? "Refresh status" : "刷新状态";
  return <>
    <button type="button" ref={anchor} title={tip} aria-label={tip} aria-expanded={visible}
      aria-haspopup="dialog" aria-controls={visible ? id : undefined}
      className={"sv-task-toggle is-" + placement + (placement === "main" ? " v2-icon-btn" : "") + (visible ? " active" : "")}
      aria-busy={open && !visible} onClick={visible ? back : open ? undefined : onOpen}>
      <Ring running={!!count || !!finished} fraction={finished ? 1 : ringFraction(pending)}
        count={count} alert={alert} finished={finished}/>
    </button>
    {visible && createPortal(<div className={"sv-task-popover is-" + placement} role="dialog" aria-label={title} tabIndex={-1}
      ref={panel} id={id} onKeyDown={event => {
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          back();
        }
      }}>
      <header>
        <h2>{title}</h2>
        {!!count && <span className="sv-task-total">{count}</span>}
        <button type="button" className="sv-task-refresh" ref={refresh} title={refreshLabel} aria-label={refreshLabel}
          aria-disabled={!!refreshing} onClick={refreshing ? undefined : retry}><RefreshIcon width={15} height={15}/></button>
        <button type="button" ref={close} title={closeLabel} aria-label={closeLabel}
          onClick={back}><CloseIcon width={15} height={15}/></button>
      </header>
      <div className="sv-task-scroll" tabIndex={0} aria-label={title} role="region">
        {stale && !!pending.length && <TaskList tasks={pending} en={en}/>}
        {warning && <div className="sv-task-notice">
          <span role="status">{warning}</span>
          <button type="button" ref={retryRef} aria-disabled={!!refreshing} onClick={refreshing ? undefined : () => {
            // This notice disappears on success. Keep keyboard focus in the dialog.
            refresh.current?.focus({ preventScroll: true });
            retry();
          }}>{en ? "Retry" : "重试"}</button>
        </div>}
        {!stale && !!pending.length && <TaskList tasks={pending} en={en} titles={titles}/>}
        {!!previous.length && <TaskList tasks={previous} en={en} titles={titles} stale/>}
        {!count && !warning && <p className="sv-task-idle" role="status">
          {!snapshot ? en ? "Checking…" : "正在读取…" : en ? "No tasks running" : "暂无进行中的任务"}
        </p>}
        {recent.length > 0 && <>
          <h3>{en ? "Recent" : "最近结束"}</h3>
          <TaskList tasks={recent} en={en} titles={titles} stale={stale}/>
        </>}
      </div>
      {!!snapshot && <footer className={warning ? "has-warning" : undefined}>
        {refreshing && !warning ? en ? "Refreshing…" : "正在刷新…" : stamp + " " + timeLabel(snapshot.observed_at, en)}
      </footer>}
    </div>, document.body)}
  </>;
}

export function TopbarTasks({ en, desktop, update }: { en: boolean; desktop: boolean; update?: UpdateState }) {
  const [open, setOpen] = useState(false);
  const status = useBackgroundTasks(true, open, desktop ? "main" : "web", update);
  return <TaskControl en={en} placement="main" open={open} status={status}
    onOpen={() => setOpen(true)} onDismiss={() => setOpen(false)}/>;
}
