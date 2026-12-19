import type { TraceStep } from "./types.ts";

// 兼容已保存的会话。预览可能截断或含有敏感文本，只展示已知阶段和系统错误码。
export function writeFailureLabel(warning: string, trace: TraceStep[] = []): string {
  if (warning !== "TOOL_FAILED:local_notes.write" && warning !== "TOOL_FAILED:local_notes.patch" && warning !== "TOOL_FAILED:research.patch_note") {
    return warning;
  }
  const step = [...trace].reverse().find((s) => s.status === "failed" && warning === "TOOL_FAILED:" + s.tool_name);
  const fallback = "文件写入失败，请查看工具调用详情";
  try {
    const result = JSON.parse(step?.preview ?? "{}");
    if (result?.reason_code === "TARGET_EXISTS") return "同名文件已存在，未覆盖";
    if (result?.reason_code === "WORKSPACE_UNAVAILABLE") return "工作区不可用，请检查目录是否仍然存在";
    const { stage, code } = result?.error_detail ?? {};
    if (typeof code !== "string" || !/^E[A-Z0-9]{1,20}$/.test(code)) return fallback;
    const action = stage === "parent_mkdir" ? "创建目录" : stage === "create_open" ? "新建文件" :
      stage === "append_open" ? "打开待追加文件" : "写入文件";
    const tip = result.error_detail.message === "WINDOWS_LOW_INTEGRITY" ?
      "Savalet 处于 Windows 低完整性环境，请退出后从普通桌面重新启动" :
      code === "EPERM" || code === "EACCES" ? "系统拒绝操作，请检查目录写权限或安全软件" :
      code === "EBUSY" ? "文件或目录正被占用" : code === "ENOSPC" ? "磁盘空间不足" : "请查看工具调用详情";
    return action + "失败（" + code + "）· " + tip;
  } catch {
    return fallback;
  }
}
