import type { AdminPluginView, DeploymentMode } from "./types.ts";
import type { UiLanguage } from "./theme.ts";

const guides: Record<string, {
  title: string;
  description: string;
  boundary: string;
  example?: Record<UiLanguage, string>;
}> = {
  "blog-public": {
    title: "Public Q&A",
    description: "Find sources for visitor answers in the public articles you have connected.",
    boundary: "Read-only. It cannot publish posts or expose private notes.",
    example: {
      zh: "从公开资料里找两篇主题相近的文章，各用一句话概括，并附上原文链接。",
      en: "Find two public posts on a similar topic. Summarize each in one sentence and cite the source.",
    },
  },
  "local-notes": {
    title: "Local file writing",
    description: "Save a conversation as a note, create a text file or append code.",
    boundary: "Writable folders only. Each write needs approval by default. Local owners can enable automatic writes. Files cannot be deleted.",
    example: {
      zh: "把这次讨论的结论和待办整理到一份新的 Markdown 笔记里，存到当前可写目录。",
      en: "Save the decisions and next steps from this conversation as a new Markdown note in the current writable folder.",
    },
  },
  "research-agent": {
    title: "Document review",
    description: "Read by section, flag claims to check and draft annotations or revisions.",
    boundary: "Annotations are drafts. Only local writable files can be revised. Changes need approval by default. Automatic revisions also keep backups.",
    example: {
      zh: "从当前知识库选一篇长文，按章节梳理核心观点，标出证据不足的地方，附上原文位置。",
      en: "Pick a long document in this collection. Outline its claims by section, flag gaps in evidence and cite the relevant passages.",
    },
  },
  "desktop-companion": {
    title: "Floating window",
    description: "Ask a quick question, jot down a note or drop a document without switching apps.",
    boundary: "Files are parsed locally. Only confirmed notes are saved. The original and your clipboard are left alone.",
  },
  "harness-dock": {
    title: "System terminal",
    description: "Open a terminal in a workspace and switch between CLI agent sessions.",
    boundary: "Only you control the terminal. Hiding it keeps sessions running. Turning it off ends all sessions.",
  },
  "desktop-verifier": {
    title: "Script verification",
    description: "Review a proposed Python, Node or project test command in Work before it runs.",
    boundary: "Only supported commands can run, for up to 30 seconds. Each run needs your approval, even with automatic writes.",
    example: {
      zh: "检查当前项目有哪些可运行的测试，选一项最相关的，将命令给我确认后再执行。",
      en: "Find the available tests for this project. Propose the most relevant one and wait for my approval before running it.",
    },
  },
};

export function pluginGuide(plugin: AdminPluginView, mode: DeploymentMode, language: UiLanguage) {
  const en = language === "en";
  const guide = guides[plugin.id];
  const translated = en ? guide : undefined;
  const serverReview = plugin.id === "research-agent" && mode === "server";
  let unavailable = "";
  if (plugin.planned) unavailable = en ? "Coming soon" : "尚未开放";
  else if (plugin.reinstallable) unavailable = en ? "Not installed" : "未安装";
  else if (plugin.availability === "desktop_only" && !plugin.toggleable) unavailable = en ? "Desktop only" : "仅桌面版";
  else if (plugin.availability === "local_only" && mode === "server") unavailable = en ? "Local only" : "仅本机";
  else if (!plugin.installed) unavailable = en ? "Not installed" : "未安装";
  else if (!plugin.toggleable) unavailable = en ? "Unavailable" : "当前不可用";
  return {
    unavailable,
    title: translated?.title ?? plugin.title,
    description: serverReview
      ? en ? "Read long documents by section and draft annotations." : "按章节阅读长文，标记待核对的观点，起草批注。"
      : translated?.description ?? plugin.description,
    boundary: serverReview
      ? en ? "Annotations are drafts. Server mode cannot edit files." : "批注先存为草稿。服务器模式下不能修改文件。"
      : translated?.boundary ?? plugin.security_boundary,
    example: guide?.example?.[language],
  };
}
