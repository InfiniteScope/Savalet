import { isIP } from "node:net";

export function isLoopbackHost(host) {
  return host === "localhost" || host === "::1" || host === "[::1]" ||
    (isIP(host) === 4 && host.startsWith("127."));
}

// This line is the daemon's actual bound address, including port fallback.
// Never pass the raw line to a diagnostic or use an unvalidated URL.
export function boundIpcAddress(value) {
  let ipc;
  try { ipc = new URL(value); } catch { /* Report only a fixed error below. */ }
  if (!ipc || ipc.protocol !== "http:" || !isLoopbackHost(ipc.hostname) || !Number(ipc.port) ||
      value !== ipc.origin + "/ipc/v1") {
    throw new Error("savaletd 返回了无效的回环 IPC 地址");
  }
  return ipc.href;
}

// An exit can arrive before the child closes its stdout or just after it
// prints the listening line. Neither case is a successful desktop startup.
export function watchManagedDaemon(child, onDisconnect) {
  let ready = false;
  let stopping = false;
  let exited = false;
  const disconnected = new Promise(resolve => {
    const finish = () => {
      if (exited) return;
      exited = true;
      resolve(null);
      if (ready && !stopping) onDisconnect();
    };
    child.once("exit", finish);
    child.once("close", finish);
  });
  function assertAlive() {
    if (exited || child.exitCode != null || child.signalCode != null || stopping) {
      throw new Error("数据服务在启动期间已退出，请检查诊断日志后重新启动 Savalet。");
    }
  }
  return {
    async verify(health) {
      assertAlive();
      let result;
      try { result = await Promise.race([health(), disconnected]); }
      catch { /* Keep endpoint and credential details private. */ }
      assertAlive();
      if (typeof result?.version !== "string" || !result.version.trim()) {
        throw new Error("数据服务未通过启动自检，请检查本机 IPC 配置及诊断日志后重试。");
      }
    },
    ready() { assertAlive(); ready = true; },
    stop() { stopping = true; },
  };
}
