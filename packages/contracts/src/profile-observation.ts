/** 纯只读派生视图。兼容历史画像，不回写用户记录，不参与鉴权。 */
interface ProfileText {
  key: string;
  value: string;
  origin?: string;
  pinned?: boolean;
  evidence?: { excerpt?: string; source_session_id?: string };
}

const STATISTICAL_KEYS = new Set([
  "primary_domains", "knowledge_domains", "recent_focus", "dialogue_focus",
  "tech_stack", "modeling_tooling", "ui_engineering", "knowledge_workflow", "document_formats",
  "collaboration_pattern",
]);

export function isProfileObservation(entry: ProfileText): boolean {
  if (entry.origin !== "inferred" || entry.pinned) return false;
  const source = entry.evidence?.source_session_id;
  return source === "knowledge_synthesis" ||
    (source === "conversation_synthesis" && STATISTICAL_KEYS.has(entry.key)) ||
    /^(?:长期深耕的核心方向|核心关注[：:]|私有知识库涵盖|前端与可视化实现常用)/.test(entry.value) ||
    (entry.key === "communication_style" && /历史会话语言与问答结构统计/.test(entry.evidence?.excerpt ?? ""));
}

/** 只识别已知模板，编辑和 JSON 导出始终使用原文。 */
export function profileDisplayText(entry: ProfileText): string {
  const text = entry.value.replace(/\s+/g, " ").trim();
  if (text === "日常习惯使用简洁直白的中文进行交流。") return "用中文，直接说重点。";
  // 旧版将一次纠偏整段存成了场景习惯。保留讲解顺序，避免把当时的问题带入别的题。
  if (entry.origin === "inferred" && entry.key === "domain_communication_style" &&
      !/(?:不必|不要|不用|避免|别|无需|不)举例/.test(text) &&
      /(?:是什么|什么是).{0,16}(?:用于什么场景|适用场景).{0,12}(?:怎么用|如何使用).{0,12}举例/.test(text)) {
    return "解释方法时，先用一句话说清是什么，再用一个小例子讲适用场景和具体用法。" +
      (/不要这么多证据|少列证据/.test(text) ? "少堆引文。" : "");
  }
  if (!isProfileObservation(entry)) return text;
  if (/^(?:长期深耕的核心方向|核心关注[：:])/.test(text)) {
    const topics = text.replace(/^(?:长期深耕的核心方向为?|核心关注[：:])/, "")
      .split(/跨「|（覆盖|[；;]/)[0]!.replace(/（约\s*\d+%）/g, "").replace(/[，。\s]+$/, "");
    return "资料涉及" + topics + "。";
  }
  if (entry.key === "knowledge_workflow" && text.startsWith("日常资料沉淀以")) {
    const types = text.slice("日常资料沉淀以".length).split("为主")[0]!.replace(/（约\s*\d+%）/g, "").trim();
    return "已收录的资料包括 " + types + "。";
  }
  if (entry.key === "tech_stack" && text.startsWith("代码工程主力语言为")) {
    return text.split("。")[0]!.replace("代码工程主力语言为", "代码资料涉及").replace("常用工具链包括", "项目中出现过") + "。";
  }
  if (entry.key === "dialogue_focus" && text.includes("持续聚焦于")) {
    return "对话中提到过" + text.split("持续聚焦于")[1]!.split("等方向")[0]!.trim() + "。";
  }
  if (text.startsWith("前端与可视化实现常用")) {
    return "前端资料中出现过 " + text.slice("前端与可视化实现常用".length).split("，")[0]!.trim().replace(/。$/, "") + "。";
  }
  return text;
}

/** 单领域预览不附加需要具体主题才能决定是否相关的全局项。 */
export function isTopicSpecificGlobal(entry: ProfileText & { scope: string; category: string }): boolean {
  return entry.scope === "global" && !entry.pinned &&
    (entry.category === "interest" || (entry.category === "workflow" && entry.key.startsWith("example_for_")));
}

interface ManualPreferenceText {
  scope?: string;
  category: string;
  value: string;
  label?: string;
  meta?: { alias_from?: string };
}

function comparable(text?: string) {
  return text?.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase() ?? "";
}

/** Exact matches only. The caller supplies entries for one authorized owner, including drafts and ignored items. */
export function matchingPreference<T extends ManualPreferenceText>(entries: readonly T[], input: ManualPreferenceText) {
  const alias = comparable(input.meta?.alias_from);
  const label = comparable(input.label);
  const value = comparable(input.value).replace(/[。.]$/u, "");
  return entries.find(entry => {
    if (entry.scope !== input.scope) return false;
    if (value && comparable(entry.value).replace(/[。.]$/u, "") === value) return true;
    if (entry.category !== input.category) return false;
    if (alias && comparable(entry.meta?.alias_from) === alias) return true;
    return !!label && comparable(entry.label) === label;
  });
}
