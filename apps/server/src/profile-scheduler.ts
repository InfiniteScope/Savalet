/**
 * Coalesce bursts from the first event, not the last. While one pass is
 * running, keep one trailing pass. Chat and catalog use independent queues.
 */
export function profileQueue(enabled: () => boolean, sync: () => Promise<unknown>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let dirty = false;
  function schedule(delay: number): void {
    if (!enabled() || timer) return;
    if (running) {
      dirty = true;
      return;
    }
    timer = setTimeout(async () => {
      timer = undefined;
      if (!enabled()) return;
      running = true;
      try {
        await sync();
      } catch {
        // Background learning is best effort. A subsequent event may retry.
      } finally {
        running = false;
        if (dirty) {
          dirty = false;
          schedule(delay);
        }
      }
    }, delay);
    timer.unref?.();
  }
  return {
    schedule,
    get pending() { return !!timer || running; },
    cancel() {
      clearTimeout(timer);
      timer = undefined;
      dirty = false;
    },
  };
}
