// Track reachability independently of pairing. No timers or discovery in the background.
export function phoneLink({ peer, check, changed, deliver, pending }) {
  let token, status, transport, flight, latest = 0, timer, delay, receipt;
  let outstanding = false;
  try { outstanding = localStorage.getItem("pendingRemoval") === "1"; } catch { /* Optional UI hint only. */ }
  function target() {
    const current = peer();
    if (token !== current?.token) {
      token = current?.token;
      latest++;
      status = undefined;
      transport = undefined;
      clearTimeout(timer);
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
    clearTimeout(timer);
    if (document.hidden || !navigator.onLine || !target()?.canRetire || peer().confirmRequired) return;
    // Resolve stale connections on resume. Once connected ordinary traffic
    // supersedes the idle health check.
    timer = setTimeout(probe, status === "up" ? 120000 : delay);
    delay = status === "up" ? 4000 : Math.min(90000, delay * 2);
  }
  function begin(p) {
    if (!p || target()?.token !== p.token) return () => {};
    const seq = ++latest;
    return (up, route) => {
      if (target()?.token !== p.token || seq !== latest) return;
      status = up ? "up" : "down";
      transport = route || p.transport;
      changed();
      schedule();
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
    if (document.hidden || !navigator.onLine) { clearTimeout(timer); clearTimeout(next); return; }
    void probe();
    void flush(scan);
  }
  return { begin, resume, label, mark, flush, route: () => transport, pending: () => outstanding };
}
