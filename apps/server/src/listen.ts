import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

// Fetch / WebView 禁用的非特权端口。部分 Windows 主机的动态端口范围从 1024 开始。
const FETCH_BAD_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6697, 10080,
]);

export async function listenHttp(server: Server, port: number, host: string): Promise<AddressInfo> {
  for (let attempt = 0; attempt < 8; attempt++) {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("HTTP 服务未返回有效监听地址");
    if (port !== 0 || !FETCH_BAD_PORTS.has(address.port)) return address;
    // 只关闭这个监听套接字，避免销毁画像、发现等服务。
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
  throw new Error("系统连续分配了浏览器禁用的 HTTP 端口，请检查动态端口范围。");
}
