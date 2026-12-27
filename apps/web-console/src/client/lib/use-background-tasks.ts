import { useEffect, useRef, useState } from "react";
import { ApiError, fetchBackgroundTasks, TASK_WAKE, type UpdateState } from "./api.ts";
import { active, desktopUpdateTask, justFinished, pollDelay, type BackgroundSnapshot, type Task } from "./background-tasks.ts";

type Source = "main" | "companion" | "web";
type Status = { snapshot?: BackgroundSnapshot; error?: "denied" | "unsupported" | "offline"; refreshing?: boolean; finished?: boolean };

// The native updater is already polled by the workbench. Mirror only an
// allowlisted phase and quantities, never the host response or task list.
function publish(channel: BroadcastChannel | undefined, task?: Task) {
  channel?.postMessage({ type: "update", phase: task?.kind, received: task?.progress?.done, total: task?.progress?.total });
}

function useDesktopActivity(source: Source, update?: UpdateState) {
  const [other, setOther] = useState<Task>();
  const current = useRef<Task | undefined>(undefined);
  current.current = desktopUpdateTask(update);
  const port = useRef<BroadcastChannel | undefined>(undefined);

  useEffect(() => {
    if (source === "web" || typeof BroadcastChannel === "undefined") return;
    let channel: BroadcastChannel;
    // Some privacy-restricted webviews expose the API but deny its use.
    // The independent same-origin task request still works in each window.
    try { channel = new BroadcastChannel("savalet:background-tasks"); }
    catch { return; }
    port.current = channel;
    let expiry: number | undefined;
    channel.onmessage = ({ data }) => {
      if (data?.type === "wake") window.dispatchEvent(new Event("savalet:check-peer-tasks"));
      if (source === "main" && data?.type === "sync") publish(channel, current.current);
      if (source !== "companion" || data?.type !== "update") return;
      const task = desktopUpdateTask(data);
      setOther(task);
      window.clearTimeout(expiry);
      // A crashed webview cannot leave an indefinite download behind.
      if (task) expiry = window.setTimeout(() => setOther(undefined), 30_000);
    };
    if (source === "companion") channel.postMessage({ type: "sync" });
    const wake = () => channel.postMessage({ type: "wake" });
    window.addEventListener(TASK_WAKE, wake);
    return () => {
      window.removeEventListener(TASK_WAKE, wake);
      if (source === "main") publish(channel);
      channel.close();
      port.current = undefined;
      window.clearTimeout(expiry);
      setOther(undefined);
    };
  }, [source]);

  useEffect(() => {
    if (source === "main") publish(port.current, current.current);
  }, [update, source]);
  return source === "companion" ? other : current.current;
}

export function useBackgroundTasks(enabled: boolean, open: boolean, source: Source, update?: UpdateState) {
  const [status, setStatus] = useState<Status>({});
  const updateTask = useDesktopActivity(enabled && status.error !== "denied" ? source : "web", update);
  const opened = useRef(open);
  opened.current = open;
  const refresh = useRef<() => void>(() => {});

  useEffect(() => {
    if (!enabled) {
      setStatus({});
      return;
    }
    let timer: number | undefined;
    let finishTimer: number | undefined;
    let previousSnapshot: BackgroundSnapshot | undefined;
    function clearFinish() {
      window.clearTimeout(finishTimer);
      finishTimer = undefined;
      previousSnapshot = undefined;
    }
    let scheduled = Infinity;
    let current: AbortController | undefined;
    let last = 0;
    let failures = 0;
    let running = false;
    let paused = false;
    let wakeRequested = false;
    const schedule = (delay: number) => {
      const due = performance.now() + delay;
      if (document.hidden || paused || due >= scheduled) return;
      window.clearTimeout(timer);
      scheduled = due;
      timer = window.setTimeout(() => void read(), delay);
    };

    async function read(manual = false) {
      if (document.hidden) return;
      if (manual) {
        paused = false;
        setStatus(previous => ({ ...previous, refreshing: true }));
      }
      if (current) return;
      window.clearTimeout(timer);
      scheduled = Infinity;
      wakeRequested = false;
      const controller = new AbortController();
      current = controller;
      last = performance.now();
      const timeout = window.setTimeout(() => controller.abort(), 8_000);
      try {
        const snapshot = await fetchBackgroundTasks(controller.signal);
        if (current !== controller) return;
        failures = 0;
        paused = false;
        running = snapshot.tasks.some(active);
        if (running || snapshot.unavailable.length || snapshot.tasks.some(t => t.state !== "completed" || t.issue)) {
          clearFinish();
        } else if (justFinished(previousSnapshot, snapshot)) {
          finishTimer = window.setTimeout(() => {
            finishTimer = undefined;
            setStatus(previous => previous.finished ? { ...previous, finished: false } : previous);
          }, 4_000);
        }
        previousSnapshot = snapshot;
        setStatus({ snapshot, finished: finishTimer !== undefined });
      } catch (err) {
        if (current !== controller) return;
        failures++;
        clearFinish();
        const http = err instanceof ApiError ? err.status : 0;
        paused = http === 401 || http === 403 || http === 404;
        // Never show an old owner's snapshot after the session expires.
        if (paused) setStatus({ error: http === 404 ? "unsupported" : "denied" });
        else setStatus(previous => ({ snapshot: previous.snapshot, error: "offline" }));
      } finally {
        window.clearTimeout(timeout);
        if (current === controller) {
          current = undefined;
          schedule(pollDelay(running, opened.current, failures));
          if (wakeRequested) wake();
        }
      }
    }

    function stop() {
      window.clearTimeout(timer);
      clearFinish();
      scheduled = Infinity;
      current?.abort();
      current = undefined;
    }
    function visible() {
      if (document.hidden) {
        stop();
        setStatus(previous => previous.refreshing || previous.finished
          ? { ...previous, refreshing: false, finished: false } : previous);
      } else if (!current) schedule(0);
    }
    function wake() {
      // A new job may start just after an idle read was sent. Keep the first
      // wakeup in a burst, without overlapping reads or starving the poll.
      if (current) wakeRequested = true;
      else if (!running && !failures) schedule(Math.max(350, last + 2_000 - performance.now()));
    }
    refresh.current = () => void read(true);
    schedule(0);
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("online", visible);
    window.addEventListener(TASK_WAKE, wake);
    window.addEventListener("savalet:check-peer-tasks", wake);
    return () => {
      stop();
      refresh.current = () => {};
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("online", visible);
      window.removeEventListener(TASK_WAKE, wake);
      window.removeEventListener("savalet:check-peer-tasks", wake);
    };
  }, [enabled]);

  useEffect(() => {
    if (open && enabled) refresh.current();
  }, [open, enabled]);

  return {
    ...status,
    // A missing task endpoint cannot make a native download stale. Its
    // own updater (or the companion's mirror) controls its lifetime.
    updateTask: enabled && status.error !== "denied" ? updateTask : undefined,
    retry: () => refresh.current(),
  };
}
