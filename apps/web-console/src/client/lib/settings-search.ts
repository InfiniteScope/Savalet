import { t, type I18nKey } from "./i18n.ts";
import type { UiLanguage } from "./theme.ts";

const fields = [
  ["general", "sendKey", "发送快捷键 enter ctrl send newline 换行"],
  ["general", "autoTrace", "执行轨迹 工具详情 思考 trace"],
  ["general", "defaultGuides", "引用 辅助线 证据 连线 citations"],
  ["general", "notify", "通知 后台 桌面 提醒 notification"],
  ["general", "defaultWrite", "写入 只读 受控 权限 read only write"],
  ["general", "defaultKbOnly", "知识库 证据 grounding kb only"],
  ["appearance", "theme", "主题 深色 浅色 系统 dark light system theme"],
  ["appearance", "font", "字体 字号 正文 font size"],
  ["appearance", "codeFont", "代码 字号 等宽 code font"],
  ["appearance", "language", "语言 英文 中文 english chinese"],
  ["appearance", "motion", "动画 动效 精简 reduce motion"],
  ["security", "webSearch", "联网 网络 搜索 web search"],
  ["security", "autoProfile", "画像 偏好 草稿 归纳 profile"],
  ["security", "autoAnnotate", "批注 自动批准 annotation"],
] as const;

const models = [
  ["llm", "大语言模型", "Language models", "llm api key 路由 提供商"],
  ["embedding", "向量模型", "Embedding", "embedding 嵌入 索引 重建 关键词 本地哈希 维度"],
  ["rerank", "重排模型", "Rerank", "rerank 排序"],
  ["rag", "RAG 参数", "RAG settings", "rag 分块 检索 top-k"],
  ["recall", "召回测试", "Recall test", "recall test"],
] as const;

const interop = [
  ["pack", "导出简报", "Export brief", "静态 上下文 镜像 画像 场景 偏好 分区 context pack markdown"],
  ["manual", "手动配置", "Manual setup", "cli skill mcp stdio http 配置 示例 命令"],
] as const;

export function settingsDestinations(query: string, language: UiLanguage, canManage: boolean, desktop = false) {
  const terms = query.toLowerCase().trim().split(/\s+/);
  if (!terms[0]) return [];
  const matches = (text: string) => terms.every(term => text.toLowerCase().includes(term));
  const rows = fields.flatMap(([tab, id, aliases]) => {
    if (!canManage && tab !== "appearance") return [];
    const label = t(language, `settings.${tab}.${id}` as I18nKey);
    return matches(label + " " + aliases) ? [{ tab, id, label }] : [];
  });
  const tabs = canManage ? models.flatMap(([id, zh, en, aliases]) =>
    matches([zh, en, aliases].join(" ")) ? [{ tab: "models" as const, id, label: language === "en" ? en : zh }] : []
  ) : [];
  const connections = canManage ? interop.flatMap(([id, zh, en, aliases]) =>
    matches([zh, en, aliases].join(" ")) ? [{ tab: "interop" as const, id, label: language === "en" ? en : zh }] : []
  ) : [];
  const updates = desktop && canManage && matches("版本更新 自动检查 自动下载 desktop updates version download")
    ? [{ tab: "about" as const, id: "updates", label: language === "en" ? "Desktop updates" : "版本更新" }] : [];
  const shell = desktop && canManage ? [
    ["closeMode", "关闭主窗口时", "When closing the window", "关闭窗口 后台 托盘 退出 关闭方式 tray background quit close"],
    ["companion", "桌面悬浮窗", "Floating window", "悬浮球 胶囊 快速对话 随手记 桌面 全局快捷键 浮窗 companion quick chat shortcut"],
  ].flatMap(([id, zh, en, aliases]) => matches([zh, en, aliases].join(" "))
    ? [{ tab: "general" as const, id, label: language === "en" ? en : zh }] : []) : [];
  return [...rows, ...tabs, ...connections, ...shell, ...updates];
}
