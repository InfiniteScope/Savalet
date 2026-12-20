import { useCallback, useEffect, useRef, useState } from "react";
import { fetchProfileDraftCounts, fetchSidebarCounts } from "./api.ts";
import type { AnnotationStats, ProfileEntry } from "./types.ts";

type BadgeStats = Pick<AnnotationStats, "active" | "draft" | "stale">;

export function useSidebarCounts(
  owner: boolean, profileOpen: boolean, entries: ProfileEntry[], refreshProfile: () => Promise<void>,
) {
  const [telemetryCount7d, setTelemetryCount7d] = useState<number | null>(null);
  const [annotationStats, setAnnotationStats] = useState<BadgeStats | null>(null);
  const [draftProfileCount, setDraftProfileCount] = useState(0);
  const countRef = useRef(0);
  countRef.current = entries.filter(entry => entry.status === "draft").length;
  const controller = useRef<AbortController | null>(null);
  const timer = useRef<number | null>(null);
  const showingProfile = useRef(profileOpen);
  showingProfile.current = profileOpen;

  const cancel = useCallback(() => {
    controller.current?.abort();
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  }, []);

  const refreshSidebar = useCallback((afterChat = false) => {
    if (!owner) return;
    cancel();
    const request = new AbortController();
    controller.current = request;
    async function read(attempt: number) {
      try {
        const sidebar = attempt === 0 ? await fetchSidebarCounts(request.signal) : null;
        const counts = sidebar ?? await fetchProfileDraftCounts(request.signal);
        if (request.signal.aborted) return;
        if (sidebar) {
          setTelemetryCount7d(sidebar.calls_7d);
          setAnnotationStats({
            draft: sidebar.pending_annotations, active: sidebar.active_annotations, stale: sidebar.stale_annotations,
          });
        }
        setDraftProfileCount(counts.pending_profile_drafts);
        // Background synthesis is debounced on the server. Only recheck while it is actually pending.
        if (counts.profile_sync_pending && attempt < 3) {
          timer.current = window.setTimeout(() => void read(attempt + 1), 1500 * 2 ** attempt);
        } else if (showingProfile.current && (afterChat || attempt > 0)) {
          void refreshProfile();
        }
      } catch {
        // Keep the last known badges. Opening a panel still loads its own details.
      }
    }
    if (afterChat) timer.current = window.setTimeout(() => void read(0), 350);
    else void read(0);
  }, [cancel, owner, refreshProfile]);

  useEffect(() => {
    if (!owner) {
      setTelemetryCount7d(null);
      setAnnotationStats(null);
      setDraftProfileCount(0);
      return;
    }
    refreshSidebar();
    const onFocus = () => {
      refreshSidebar();
      if (showingProfile.current) void refreshProfile();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      cancel();
      window.removeEventListener("focus", onFocus);
    };
  }, [owner, cancel, refreshSidebar, refreshProfile]);

  useEffect(() => {
    if (!owner || !profileOpen) return;
    void refreshProfile();
    // An MCP client can add a draft while this page is already open. Check
    // only the count and avoid a full reload when it has not changed.
    const request = new AbortController();
    let reading = false;
    const timerId = window.setInterval(async () => {
      if (document.hidden || reading) return;
      reading = true;
      try {
        const result = await fetchProfileDraftCounts(request.signal);
        if (!request.signal.aborted && result.pending_profile_drafts !== countRef.current) await refreshProfile();
      } catch { /* a later check or window focus will retry */ }
      finally { reading = false; }
    }, 8000);
    return () => {
      request.abort();
      window.clearInterval(timerId);
    };
  }, [owner, profileOpen, refreshProfile]);

  useEffect(() => {
    if (owner) setDraftProfileCount(entries.filter(entry => entry.status === "draft").length);
  }, [owner, entries]);

  return { telemetryCount7d, setTelemetryCount7d, annotationStats, setAnnotationStats, draftProfileCount, refreshSidebar };
}
