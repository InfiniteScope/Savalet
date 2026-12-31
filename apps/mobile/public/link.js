// Track reachability independently of pairing. No timers or discovery in the background.
export function phoneLink({ peer, check, changed, deliver, pending }) {
  let token, status, transport, flight, latest = 0, timer, delay, receipt;
  function unschedule() {
    clearTimeout(timer);
    timer = undefined;
  }
  let outstanding = false;
  try { outstanding = localStorage.getItem("pendingRemoval") === "1"; } catch { /* Optional UI hint only. */ }
  function target() {
    const current = peer();
    if (token !== current?.token) {
      token = current?.token;
      latest++;
      status = undefined;
      transport = undefined;
      unschedule();
      delay = 4000;
    }
    return current;
  }
  function label() {
    const current = target();
    if (!current || current.confirmRequired) return;
    if (!navigator.onLine || status === "down") return "pcOffline";
    if (status === "up") return transport === "relay" ? "pcRelay" : "pcDirect";
    return current.canRetire ? "pcCheck" : "connected";
  }
  function schedule() {
    // A health check also reports through begin(). Let its finally block
    // schedule once, and never postpone a retry for other failed requests.
    if (flight) return;
    const p = target();
    if (document.hidden || !navigator.onLine || !p?.canRetire || p.confirmRequired) return unschedule();
    const online = status === "up";
    if (online) delay = 4000;
    // Resolve stale connections on resume. Once connected ordinary traffic
    // supersedes the idle health check.
    timer = setTimeout(() => {
      timer = undefined;
      if (!online) delay = Math.min(90000, delay * 2);
      void probe();
    }, online ? 120000 : delay);
  }
  function begin(p) {
    if (!p || target()?.token !== p.token) return () => {};
    const seq = ++latest;
    return (up, route) => {
      if (target()?.token !== p.token || seq !== latest) return;
      const retryPending = !up && status === "down" && timer !== undefined;
      if (!retryPending) unschedule();
      status = up ? "up" : "down";
      transport = route || p.transport;
      changed();
      if (!retryPending) schedule();
    };
  }
  async function probe() {
    const p = target();
    if (!p?.canRetire || p.confirmRequired || flight || document.hidden || !navigator.onLine) return;
    flight = true;
    try { await check(p); }
    catch { /* The request reports transport failure independently of authorization. */ }
    finally { flight = false; schedule(); }
  }
  function mark(value) {
    outstanding = value;
    try {
      if (value) localStorage.setItem("pendingRemoval", "1");
      else localStorage.removeItem("pendingRemoval");
    } catch { /* The actual tickets stay in the Android vault. */ }
    pending(value);
  }
  let next;
  async function flush(scan = false) {
    if ((!scan && !outstanding) || document.hidden || !navigator.onLine || receipt) return;
    clearTimeout(next);
    receipt = true;
    try {
      const data = await deliver();
      if (Number.isInteger(data?.pending)) mark(data.pending > 0);
    } catch { /* Keep the pending indicator until the vault reports an empty queue. */ }
    finally {
      receipt = false;
      if (outstanding && !document.hidden) next = setTimeout(flush, 60000);
    }
  }
  function resume(scan = false) {
    changed();
    unschedule();
    delay = 4000;
    if (document.hidden || !navigator.onLine) { clearTimeout(next); return; }
    void probe();
    void flush(scan);
  }
  return { begin, resume, label, mark, flush, route: () => transport, pending: () => outstanding };
}
