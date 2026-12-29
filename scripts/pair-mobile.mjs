// The portable companion and the checkout share the same peer, with no
// workspace access or persistent desktop library enabled by this launcher.
import { networkInterfaces } from "node:os";
import { createInterface } from "node:readline/promises";
import { checkHost } from "../apps/mobile-peer/secure.ts";

const choices = [...new Set(Object.values(networkInterfaces()).flatMap(rows =>
  (rows ?? []).flatMap(({ address, internal }) => {
    if (internal) return [];
    try { return [checkHost(address)]; } catch { return []; }
  })))];
if (!choices.length) {
  console.error("没有找到可用的私网地址。请连接可信 Wi-Fi 后重试。Connect to a trusted private network and retry.");
  process.exitCode = 1;
} else {
  console.log("请选手机可访问的可信私网地址。仅用于非敏感测试。Choose a trusted private network. Test notes only.");
  for (const [i, addr] of choices.entries()) console.log("  " + (i + 1) + "   " + addr);
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const reply = await prompt.question("输入序号，回车取消 / Number, or Enter to cancel > ");
  prompt.close();
  const host = choices.find((_, i) => String(i + 1) === reply.trim());
  if (host) {
    process.argv.splice(2, Infinity, "--secure", "--memory", "--host", host, "--port", "0");
    await import("../apps/mobile-peer/server.ts");
  } else {
    console.log("已取消 Cancelled");
    process.stdin.unref?.();
  }
}
