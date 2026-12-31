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
  ["appearance", "font", "字体大小 字号 正文 放大 缩小 font text size scale"],
  ["appearance", "codeFont", "代码 字号 等宽 code font"],
  ["appearance", "language", "语言 英文 中文 english chinese"],
  ["appearance", "motion", "动画 动效 精简 reduce motion"],
  ["security", "webSearch", "联网 网络 搜索 web search"],
  ["security", "autoProfile", "画像 偏好 草稿 归纳 profile"],
  ["security", "autoAnnotate", "批注 自动批准 annotation"],
] as const;

const models = [
  ["llm", "大语言模型", "Chat models", "language models llm api key apikey provider connection routing 密钥 模型目录 添加模型 模型连接 接口 服务商 路由 提供商 Ollama DeepSeek Claude Gemini Anthropic OpenAI 后台任务模型 偏好归纳 摘要 LLM 翻译 background models preference review summaries translation"],
  ["embedding", "向量模型", "Embeddings", "embedding vector index keyword search local hashing dimensions 嵌入 索引 重建 关键词 本地哈希 维度"],
  ["rerank", "重排模型", "Reranker", "rerank 排序"],
  ["rag", "RAG 参数", "RAG settings", "rag 分块 检索 top-k 父子块 语义匹配偏好 偏好向量 embedding parent child retrieval chunking parser mineru semantic preferences"],
  ["recall", "召回测试", "Recall test", "recall test"],
] as const;

const interop = [
  ["local", "本机接入", "Local clients", "MCP CLI 本机接入 本机 Agent 一键接入 自动接入 扫描 检测 重扫 重新扫描 自检 诊断 复制接入提示词 本机记录 轻量 智能 严谨 深度 补读 近 7 天 新消息事件 OpenCode Codex DSH Claude Code Kimi Code WorkBuddy Qoder ZCode CodeBuddy Marvis 马维斯 Copilot Kiro agents preferences scan connect doctor check diagnose local history learning light smart strict deep new prompts"],
  ["pack", "导出简报", "Export brief", "静态 上下文 镜像 画像 场景 偏好 分区 context pack markdown"],
  ["manual", "手动配置", "Manual setup", "cli skill mcp stdio http 配置 示例 命令"],
  ["mobile", "手机配对", "Pair a phone", "扫码 二维码 配对密钥 移动端 局域网 手机连接 同步 phone mobile Android QR code key pairing"],
] as const;

const panels = [
  ["appearance", "translation", "离线翻译", "Offline translation", "翻译工具 本地翻译 术语表 英译中 语言包 下载 引擎 Mozilla Firefox Bergamot translate translator language pack glossary"],
  ["instructions", "persona", "对话风格", "Response style", "性格 回答风格 语气 语言 引用密度 persona reply style tone response language citation density"],
  ["instructions", "prompt", "全局自定义指令", "Custom instructions", "提示词 system prompt AGENTS.md Claude.md"],
  ["orchestration", "compaction", "上下文压缩", "Context compaction", "上下文窗口 自动压缩 阈值 Token 长对话 checkpoint context length"],
  ["orchestration", "budget", "任务执行与推理预算", "Task limits and reasoning", "步骤 工具步数 超时 推理强度 温度 token timeout temperature budget steps reasoning effort"],
  ["storage", "archive", "已归档的对话", "Archived chats", "历史对话 聊天记录 归档 找回 恢复 会话 还原 导出 history restore archive"],
  ["storage", "locations", "当前数据位置", "Data locations", "数据目录 路径 数据在哪 本地存储 空间 用量 location directory path disk"],
  ["storage", "notes", "默认笔记目录", "Notes folder", "本地笔记 目录 笔记库 文件夹 写入 保存位置 notes folder"],
  ["storage", "transfer", "数据迁移与备份", "Migration and backup", "搬家 备份 恢复 导入 还原 换机 旧版数据 旧数据 恢复备份 开发版 丢失 数据找不到 迁移 备份恢复 backup migration import restore"],
  ["plugins", "official", "官方插件", "Built-in plugins", "内置插件 插件卸载 装回 official plugins reinstall"],
  ["plugins", "vendor", "我的插件", "My plugins", "导入插件 个人插件 插件包 开发 本地插件 扫描 脚本 隔离检测 工具 连接 DSH 知识库 配对码 vendor DSH Pi scan script import personal plugins /plugin connect dsh-bridge pair"],
  ["plugins", "extensions", "技能与 MCP", "Skills and MCP", "技能 导入技能 连接 MCP 服务 Agent Skills SKILL.md MCP Client"],
  ["plugins", "local-notes", "本地文件写入", "Local file writing", "local-notes 笔记插件 写入插件 本地写入 Office Word Excel PPT"],
  ["plugins", "research-agent", "文档研读", "Document review", "长文 研究助手 research"],
  ["plugins", "harness-dock", "系统终端", "System terminal", "PowerShell Shell CLI 桌面终端 终端"],
  ["plugins", "desktop-verifier", "脚本验证", "Script verification", "测试 验证器 运行检查 verifier"],
  ["plugins", "desktop-companion", "桌面悬浮窗插件", "Floating window plugin", "悬浮球 桌面胶囊 浮窗 companion"],
] as const;

// Match every search term, including mixed Chinese / English and common API spellings.
export function settingsMatch(query: string, ...values: string[]): boolean {
  const text = values.join(" ").toLowerCase();
  return query.trim().toLowerCase().split(/\s+/).every(term => {
    if (/^[a-z]{2}$/.test(term)) return text.split(/[^a-z]+/).includes(term);
    return text.includes(term);
  });
}

export function settingsDestinations(query: string, language: UiLanguage, canManage: boolean, desktop = false, local = desktop) {
  if (!query.trim()) return [];
  const matches = (text: string) => settingsMatch(query, text);
  const rows = fields.flatMap(([tab, id, aliases]) => {
    if (!canManage && tab !== "appearance") return [];
    if (id === "autoAnnotate" && !local) return [];
    const label = t(language, `settings.${tab}.${id}` as I18nKey);
    return matches(label + " " + aliases) ? [{ tab, id, label }] : [];
  });
  const tabs = canManage ? models.flatMap(([id, zh, en, aliases]) =>
    matches([zh, en, aliases].join(" ")) ? [{ tab: "models" as const, id, label: language === "en" ? en : zh }] : []
  ) : [];
  const connections = canManage ? interop.flatMap(([id, zh, en, aliases]) =>
    (local || (id !== "local" && id !== "mobile")) && matches([zh, en, aliases].join(" ")) ? [{ tab: "interop" as const, id, label: language === "en" ? en : zh }] : []
  ) : [];
  const updates = desktop && canManage && matches("版本更新 检查更新 自动检查 自动下载 手动下载 下载安装包 下载链接 官网 GitHub Releases 签名 desktop updates version manual download installer")
    ? [{ tab: "about" as const, id: "updates", label: language === "en" ? "Updates and downloads" : "版本更新与手动下载" }] : [];
  const shell = desktop && canManage ? [
    ["closeMode", "关闭主窗口时", "When closing the window", "关闭窗口 后台 托盘 退出 关闭方式 tray background quit close"],
    ["companion", "桌面悬浮窗", "Floating window", "悬浮球 胶囊 快速对话 随手记 桌面 全局快捷键 浮窗 companion quick chat shortcut"],
  ].flatMap(([id, zh, en, aliases]) => matches([zh, en, aliases].join(" "))
    ? [{ tab: "general" as const, id, label: language === "en" ? en : zh }] : []) : [];
  const sections = canManage ? panels.flatMap(([tab, id, zh, en, aliases]) => {
    if ((id === "transfer" || id === "translation") && !local) return [];
    if (tab === "plugins" && !local && (id === "extensions" || id === "vendor")) return [];
    if (tab === "plugins" && !desktop && (id === "harness-dock" || id.startsWith("desktop-"))) return [];
    return matches([zh, en, aliases].join(" ")) ? [{ tab, id, label: language === "en" ? en : zh }] : [];
  }) : [];
  return [...rows, ...tabs, ...connections, ...shell, ...updates, ...sections];
}
