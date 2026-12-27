import { useEffect, useState } from "react";
import { listWorkTasks, rollbackWorkTask } from "../lib/api.ts";
import type { WorkTask } from "../lib/types.ts";
import { workCheckUnavailable, workCompleted } from "../lib/work-status.ts";
import type { WorkCheckFailure } from "../lib/work-status.ts";

interface Props {
  session: string;
  partition: string | null;
  workspace?: string;
  latest?: string;
  checkFailure?: WorkCheckFailure;
  busy: boolean;
  streamingWork: boolean;
  permission: string;
  strict: boolean;
  english: boolean;
  resume: (task: WorkTask) => void;
}

export function WorkTaskBar({ session, partition, workspace, latest, checkFailure, busy, streamingWork, permission, strict, english, resume }: Props) {
  const [tasks, setTasks] = useState<WorkTask[]>([]);
  const [selected, setSelected] = useState("");
  const [confirm, setConfirm] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<WorkCheckFailure["operation"] | "rollback" | "failed">();
  const [offline, setOffline] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (checkFailure || latest) {
      setSelected(checkFailure?.id ?? latest ?? "");
      setConfirm("");
      setError(checkFailure?.operation);
    }
  }, [latest, checkFailure]);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = async () => {
      setRefreshing(true);
      try {
        const { tasks } = await listWorkTasks(session);
        if (disposed) return;
        setOffline(false);
        setTasks(tasks);
        setConfirm(id => tasks.some(item => item.id === id && item.can_rollback) ? id : "");
        if (streamingWork || tasks.some(item => ["running", "verifying", "rolling_back"].includes(item.stage))) {
          timer = setTimeout(update, 2200);
        }
      } catch {
        if (!disposed) {
          setOffline(true);
          setConfirm("");
        }
      } finally {
        if (!disposed) setRefreshing(false);
      }
    };
    if (!saving) void update();
    return () => { disposed = true; clearTimeout(timer); };
  }, [session, latest, checkFailure, busy, streamingWork, saving, retry]);

  const task = tasks.find(item => item.id === selected) ?? tasks[0];
  const tr = (zh: string, en: string) => english ? en : zh;
  const failure = offline && <div className="work-task-actions" role="alert">
    {tr("任务进度未能刷新。", "Could not refresh tasks.")}
    <button type="button" className="v2-ghost-pill" disabled={refreshing} onClick={() => setRetry(n => n + 1)}>{tr("重试", "Retry")}</button>
  </div>;
  if (!task) return failure ? <div className="work-tasks">{failure}</div> : null;
  const status = {
    running: tr("进行中", "Running"), paused: tr("已暂停", "Paused"), completed: tr("已完成", "Done"),
    approval: tr("待确认", "Approval needed"), verifying: tr("核对中", "Verifying"),
    rolling_back: tr("回滚中", "Rolling back"), rolled_back: tr("已回滚", "Rolled back"),
    conflict: tr("文件或权限已变更", "File or permission changed"),
  };
  const checks = {
    none: tr("尚未核验", "Not verified"),
    bytes: task.needs_verification ? tr("已回读，待运行测试", "Files checked, tests pending") : tr("文件已回读", "Files checked"),
    passed: tr("脚本通过", "Script passed"), failed: tr("脚本未通过", "Script failed"),
  };
  const steps = {
    inspect: tr("定位", "Inspect"), implement: tr("修改", "Edit"), write: tr("写入", "Write"),
    tests: tr("补测试", "Add tests"), execute: tr("运行", "Run"),
    verify: tr("回读", "Verify"), deliver: tr("交付", "Deliver"),
  };
  const phase = workCompleted(task) ? task.plan.length - 1 :
    task.reason === "TESTS_PENDING" || task.verification === "failed" ? task.plan.indexOf("execute") :
    task.stage === "verifying" ? task.plan.indexOf("verify") :
    task.files.length && task.plan.includes("tests") ? task.plan.indexOf("tests") :
    task.read_count || task.files.length ? 1 : 0;
  const folderHint = task.requires_auto || task.attachment_ids.length
    ? tr("请核对原目录和分区设置。终端无法恢复附件或自动写入。", "Check the original folder and partition. The terminal cannot restore attachments or automatic writes.")
    : tr("原任务仅限单个目录。请在 Savalet TUI 用 /workspace 选回原目录，再用 /session 和 /resume 续做。",
      "This task is limited to one folder. In Savalet TUI, select it with /workspace, then use /session and /resume.");
  const blocked = task.partition_id !== partition ? tr("请先切回原知识库范围", "Select the original workspace")
    : task.workspace_id && task.workspace_id !== workspace ? folderHint
    : strict !== task.strict_grounding ? tr("请恢复原任务的知识库限制", "Restore the original grounding setting")
    : permission === "read_only" ? tr("当前为只读模式", "Read-only mode")
    : task.requires_auto && permission !== "auto_write"
      ? tr("恢复已回滚的文件需要重新选择自动写入", "Select automatic writing to restore the checkpoint") : "";
  const stageLabel = (item: WorkTask) => item.stage === "completed" && !workCompleted(item)
    ? tr("待核对", "Review needed") : status[item.stage];
  const disabled = offline || busy || saving || refreshing;
  const undo = async () => {
    if (disabled || confirm !== task.id) return;
    setSelected(task.id);
    setSaving(true);
    setError(undefined);
    try {
      const result = await rollbackWorkTask(task);
      setTasks(old => old.map(item => item.id === task.id ? result.task : item));
    }
    catch (e) { setError(workCheckUnavailable(e) ? "rollback" : "failed"); }
    finally { setConfirm(""); setSaving(false); }
  };
  const checkMessage = error === "rollback"
    ? tr("本地数据服务暂时不可用，未开始回滚。恢复后请重新核对并确认回滚。",
      "Local data service unavailable. Rollback did not start. Review and confirm it again after recovery.")
    : error === "approval"
    ? tr("提案已失效。服务恢复后请从「任务」续做并重新确认。",
      "The proposal expired. Resume from Task after recovery for a new review.")
    : error === "resume"
    ? tr("本地数据服务暂时不可用，未开始续做。恢复后请核对进度，再从「任务」重试。",
      "Local data service unavailable. Work did not resume. Check progress and retry from Task after recovery.")
    : "";
  return (
    <div className="work-tasks">
      {failure}
      {checkMessage && selected === task.id && <div role="alert" className="work-task-notice">{checkMessage}</div>}
      <details onToggle={event => { if (!event.currentTarget.open) setConfirm(""); }}
        onKeyDown={event => {
          if (event.key === "Escape" && confirm && !saving) {
            event.stopPropagation();
            setConfirm("");
            event.currentTarget.querySelector("summary")?.focus();
          }
        }}>
        <summary>
          <strong>{tr("任务", "Task")} · {offline ? tr("进度未更新", "Last known progress") : stageLabel(task)}</strong>
          <span>{task.files.length} {tr("个文件", task.files.length === 1 ? "file" : "files")} · {checks[task.verification]}</span>
        </summary>
        <div className="work-task-detail">
          <div className="work-task-overview">
            {tasks.length > 1 ? (
              <div className="work-task-list" aria-label={tr("本次对话的任务", "Session tasks")}>
                {tasks.map(item => (
                  <button type="button" key={item.id} aria-pressed={task.id === item.id}
                    disabled={saving} onClick={() => { setSelected(item.id); setConfirm(""); setError(undefined); }}>
                    {stageLabel(item)} · {item.goal}
                  </button>
                ))}
              </div>
            ) : <p>{task.goal}</p>}
            <ol>
              {task.plan.map((step, i) => (
                <li key={step} aria-current={phase === i ? "step" : undefined}>
                  {i + 1} {steps[step]} {i === 0 && task.read_count > 0 ? "(" + task.read_count + ")" : ""}
                </li>
              ))}
            </ol>
            {!!task.inspected.length && <p className="work-task-files">{tr("已读", "Read")} · {task.inspected.join(" · ")}</p>}
            {!!task.files.length && <p className="work-task-files">{tr("改动", "Changes")} · {task.files.join(" · ")}</p>}
          </div>
          {task.conflict && <p>{tr("请先核对", "Check")} {task.conflict}</p>}
          {task.can_resume && !checkMessage && task.reason === "CONTINUE" && <p>
            {tr("已保留确认过的修改。请断点续做，核对剩余要求。", "Approved changes are saved. Resume to check the remaining requirements.")}
          </p>}
          {task.can_resume && task.reason === "CANCELLED" && <p>
            {tr("已取消本次提案。续做时需要重新确认。", "Proposal cancelled. Resuming requires a new approval.")}
          </p>}
          {task.can_resume && task.stage === "approval" && !disabled && <p>
            {tr("尚无执行回执，请先核对原提案。续做会使原提案失效。", "No receipt yet. Check the original proposal before resuming. Resuming invalidates it.")}
          </p>}
          {task.can_resume && blocked && <p>{blocked}</p>}
          {task.requires_auto && !blocked && <p>{tr("续做会恢复这批文件，再继续原任务。", "Resuming will first restore the saved edits.")}</p>}
          {error === "failed" && <p role="alert">{tr("未能完成回滚，请核对文件和权限。", "Rollback incomplete. Check files and permissions.")}</p>}
          {confirm === task.id && <p>{tr("恢复到任务开始前的内容，新建文件将改名保留。", "Restore original contents and keep new files as backups.")}</p>}
          <div className="work-task-actions">
            {task.can_resume && !confirm && (
              <button type="button" disabled={disabled || !!blocked} onClick={() => { setError(undefined); resume(task); }}>
                {task.requires_auto ? tr("恢复并续做", "Restore and resume") : tr("断点续做", "Resume")}
              </button>
            )}
            {task.can_rollback && (confirm === task.id ? <>
              <button type="button" disabled={disabled} onClick={() => void undo()}>{tr("确认回滚", "Confirm rollback")}</button>
              <button type="button" disabled={saving} onClick={() => setConfirm("")}>{tr("取消", "Cancel")}</button>
            </> : <button type="button" disabled={disabled} onClick={() => { setError(undefined); setConfirm(task.id); }}>{tr("回滚", "Roll back")}</button>)}
          </div>
        </div>
      </details>
    </div>
  );
}
