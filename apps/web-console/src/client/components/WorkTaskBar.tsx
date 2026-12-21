import { useEffect, useState } from "react";
import { listWorkTasks, rollbackWorkTask, type WorkTask } from "../lib/api.ts";

interface Props {
  session: string;
  partition: string | null;
  busy: boolean;
  streamingWork: boolean;
  permission: string;
  strict: boolean;
  english: boolean;
  resume: (task: WorkTask) => void;
}

export function WorkTaskBar({ session, partition, busy, streamingWork, permission, strict, english, resume }: Props) {
  const [tasks, setTasks] = useState<WorkTask[]>([]);
  const [selected, setSelected] = useState("");
  const [confirm, setConfirm] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const [offline, setOffline] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = async () => {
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
      }
    };
    if (!saving) void update();
    return () => { disposed = true; clearTimeout(timer); };
  }, [session, busy, streamingWork, saving, retry]);

  const task = tasks.find(item => item.id === selected) ?? tasks[0];
  const tr = (zh: string, en: string) => english ? en : zh;
  const failure = offline && <div className="work-task-actions" role="alert">
    {tr("任务进度未能刷新。", "Could not refresh tasks.")}
    <button type="button" className="v2-ghost-pill" onClick={() => setRetry(n => n + 1)}>{tr("重试", "Retry")}</button>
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
  const phase = task.stage === "completed" ? task.plan.length - 1 :
    task.reason === "TESTS_PENDING" || task.verification === "failed" ? task.plan.indexOf("execute") :
    task.stage === "verifying" ? task.plan.indexOf("verify") :
    task.files.length && task.plan.includes("tests") ? task.plan.indexOf("tests") :
    task.read_count || task.files.length ? 1 : 0;
  const blocked = task.partition_id !== partition ? tr("请先切回原知识库范围", "Select the original workspace")
    : strict !== task.strict_grounding ? tr("请恢复原任务的知识库限制", "Restore the original grounding setting")
    : permission === "read_only" ? tr("当前为只读模式", "Read-only mode")
    : task.requires_auto && permission !== "auto_write"
      ? tr("恢复已回滚的文件需要重新选择自动写入", "Select automatic writing to restore the checkpoint") : "";
  const undo = async () => {
    setSaving(true);
    setError(false);
    try {
      const result = await rollbackWorkTask(task);
      setTasks(old => old.map(item => item.id === task.id ? result.task : item));
    }
    catch { setError(true); }
    finally { setConfirm(""); setSaving(false); }
  };
  return (
    <div className="work-tasks">
      {failure}
      <details onToggle={event => { if (!event.currentTarget.open) setConfirm(""); }}>
        <summary>
          <strong>{tr("任务", "Task")} · {status[task.stage]}</strong>
          <span>{task.files.length} {tr("个文件", "files")} · {checks[task.verification]}</span>
        </summary>
        <div className="work-task-detail">
          {tasks.length > 1 ? (
            <div className="work-task-list" aria-label={tr("本次对话的任务", "Session tasks")}>
              {tasks.map(item => (
                <button type="button" key={item.id} aria-pressed={task.id === item.id}
                  disabled={saving} onClick={() => { setSelected(item.id); setConfirm(""); setError(false); }}>
                  {status[item.stage]} · {item.goal}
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
          {task.conflict && <p>{tr("请先核对", "Check")} {task.conflict}</p>}
          {task.can_resume && blocked && <p>{blocked}</p>}
          {task.requires_auto && !blocked && <p>{tr("续做会恢复这批文件，再继续原任务。", "Resuming will first restore the saved edits.")}</p>}
          {error && <p role="alert">{tr("未能完成回滚，请核对文件和权限。", "Rollback incomplete. Check files and permissions.")}</p>}
          {confirm === task.id && <p>{tr("恢复到任务开始前的内容，新建文件将改名保留。", "Restore original contents and keep new files as backups.")}</p>}
          <div className="work-task-actions">
            {task.can_resume && !confirm && (
              <button type="button" disabled={offline || busy || saving || !!blocked} onClick={() => { setError(false); resume(task); }}>
                {task.requires_auto ? tr("恢复并续做", "Restore and resume") : tr("断点续做", "Resume")}
              </button>
            )}
            {task.can_rollback && (confirm === task.id ? <>
              <button type="button" disabled={offline || busy || saving} onClick={() => void undo()}>{tr("确认回滚", "Confirm rollback")}</button>
              <button type="button" disabled={saving} onClick={() => setConfirm("")}>{tr("取消", "Cancel")}</button>
            </> : <button type="button" disabled={offline || busy || saving} onClick={() => setConfirm(task.id)}>{tr("回滚", "Roll back")}</button>)}
          </div>
        </div>
      </details>
    </div>
  );
}
