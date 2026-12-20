import { createHash } from "node:crypto";
import type {
  RejectedProfileTombstone,
  UserProfileCategory,
  UserProfileEntry,
  UserProfileEntryMeta,
} from "@savalet/contracts";

/**
 * 用户画像的渐进学习生命周期辅助：
 * - 规范化分词与语义指纹（支持跨键去重与永久忽略墓碑匹配）
 * - 跨会话置信度复利上升（Observation & Session Compounding）
 * - 显式优先与时效显著性评分（Salience Ranking）
 * - 互斥维度冲突识别（Contradiction / Evolution Lineage）
 */

export const MAX_SESSION_IDS_TRACKED = 12;
const MAX_KEY_CHARS = 80;

export interface ExclusiveDimensionSpec {
  group: "conciseness" | "formula_style" | "language" | "tone" | "order";
  poles: readonly string[];
}

export const EXCLUSIVE_DIMENSIONS: readonly ExclusiveDimensionSpec[] = [
  { group: "conciseness", poles: ["concise", "deep_evidence"] },
  { group: "formula_style", poles: ["intuition_before_formula", "rigorous_math"] },
  { group: "language", poles: ["lang_zh", "lang_en", "lang_dual", "avoid_en", "avoid_zh"] },
  { group: "order", poles: ["conclusion_first", "avoid_conclusion_first"] },
  { group: "tone", poles: ["casual_tone", "formal_tone"] },
];

const CJK_STOPWORDS = new Set([
  "的", "了", "在", "是", "和", "与", "或", "及", "等", "为", "以", "对", "中", "上", "下",
  "不", "也", "都", "就", "会", "要", "用", "把", "将", "让", "按", "做", "时", "可", "能",
  "我", "你", "他", "它", "其", "该", "这", "那", "个", "些", "更", "较", "很", "再",
]);

const LATIN_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "use", "using",
  "prefer", "preferred", "default", "style", "mode", "only", "when", "into", "over",
]);

export function normalizeProfileKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, MAX_KEY_CHARS);
}

/**
 * 为未显式填写 key 的手动偏好或术语条目自动生成稳定可读的键名。
 */
export function generateAutoProfileKey(input: {
  category: UserProfileCategory;
  label?: string;
  value: string;
  meta?: UserProfileEntryMeta;
}): string {
  if (input.category === "terminology" && input.meta?.alias_from) {
    const slug = normalizeProfileKey(input.meta.alias_from);
    if (slug.length > 0) return `term_${slug}`.slice(0, MAX_KEY_CHARS);
  }
  if (typeof input.label === "string" && input.label.trim().length > 0) {
    const asciiSlug = input.label
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "");
    if (asciiSlug.length >= 2) {
      return asciiSlug.slice(0, MAX_KEY_CHARS);
    }
    const labelDigest = createHash("sha256").update(input.label.trim()).digest("hex").slice(0, 10);
    return `${input.category}_${labelDigest}`;
  }
  const digest = createHash("sha256").update(input.value.trim()).digest("hex").slice(0, 10);
  return `${input.category}_${digest}`;
}

/**
 * 提取面向中英文混合文本的规范化语义词元（拉丁词 + 中文双字片段），
 * 以便在不同 key 或轻微改写下依然能准确命中永久忽略墓碑。
 */
export function tokenizeNormalizedText(text: string): string[] {
  if (typeof text !== "string" || text.trim().length === 0) return [];
  const lower = text.toLowerCase();
  const tokens = new Set<string>();

  const latinMatches = lower.match(/[a-z0-9][a-z0-9._+-]{1,31}/g) ?? [];
  for (const raw of latinMatches) {
    const clean = raw.replace(/^[._+-]+|[._+-]+$/g, "");
    if (clean.length >= 2 && !LATIN_STOPWORDS.has(clean)) {
      tokens.add(clean);
    }
  }

  const cjkRuns = lower.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of cjkRuns) {
    const filtered = [...run].filter((ch) => !CJK_STOPWORDS.has(ch));
    if (filtered.length === 1) {
      tokens.add(filtered[0]!);
      continue;
    }
    for (let i = 0; i < filtered.length - 1; i += 1) {
      tokens.add(`${filtered[i]}${filtered[i + 1]}`);
    }
  }

  return [...tokens].sort().slice(0, 40);
}

export function computeProfileFingerprint(input: {
  scope: string;
  category: UserProfileCategory;
  key?: string;
  value: string;
  meta?: UserProfileEntryMeta;
}): { fingerprint: string; normalized_tokens: string[] } {
  const tokens = tokenizeNormalizedText(input.value);
  let canonical: string;
  if (input.category === "terminology" && input.meta?.alias_from && input.meta?.alias_to) {
    canonical = `terminology::${input.meta.alias_from.trim().toLowerCase()}=>${input.meta.alias_to.trim().toLowerCase()}`;
  } else if (input.meta?.dimension && input.meta.dimension.trim().length > 0) {
    canonical = `dim::${input.scope}::${input.category}::${input.meta.dimension.trim().toLowerCase()}`;
  } else if (tokens.length > 0) {
    canonical = `tok::${input.category}::${tokens.join("|")}`;
  } else {
    canonical = `raw::${input.scope}::${input.category}::${(input.key ?? "").trim().toLowerCase()}::${input.value.trim().toLowerCase()}`;
  }
  const digest = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
  return {
    fingerprint: `fp_${digest}`,
    normalized_tokens: tokens,
  };
}

function tokenOverlapRatio(a: readonly string[], b: readonly string[]): {
  intersection: number;
  containment: number;
  jaccard: number;
} {
  if (a.length === 0 || b.length === 0) {
    return { intersection: 0, containment: 0, jaccard: 0 };
  }
  const setB = new Set(b);
  let intersection = 0;
  for (const tok of a) {
    if (setB.has(tok)) intersection += 1;
  }
  const minLen = Math.min(a.length, b.length);
  const union = a.length + b.length - intersection;
  return {
    intersection,
    containment: minLen > 0 ? intersection / minLen : 0,
    jaccard: union > 0 ? intersection / union : 0,
  };
}

function scopesCompatibleForSuppression(tombScope: string, candidateScope: string): boolean {
  if (tombScope === candidateScope) return true;
  if (tombScope === "global" || candidateScope === "global") return true;
  return false;
}

/**
 * 判断一条隐式候选是否命中已永久忽略的墓碑记录：
 * 1) 精确 `(scope, key)` 匹配；
 * 2) 语义指纹 `fingerprint` 精确匹配（跨 key 拦截，例如 `communication_style` vs `response_structure`）；
 * 3) 同分类兼容作用域下高重合度词元匹配（containment >= 0.65 且至少 3 个重叠词元）。
 */
export function matchesRejectedTombstone(
  candidate: {
    scope: string;
    category: UserProfileCategory;
    key: string;
    value: string;
    fingerprint: string;
    normalized_tokens: readonly string[];
    meta?: UserProfileEntryMeta;
  },
  tombstones: readonly RejectedProfileTombstone[],
): RejectedProfileTombstone | null {
  for (const tomb of tombstones) {
    if (tomb.scope === candidate.scope && tomb.key === candidate.key) {
      return tomb;
    }
    if (
      tomb.fingerprint === candidate.fingerprint &&
      scopesCompatibleForSuppression(tomb.scope, candidate.scope)
    ) {
      return tomb;
    }
    if (
      tomb.category === candidate.category &&
      scopesCompatibleForSuppression(tomb.scope, candidate.scope) &&
      tomb.normalized_tokens.length >= 3 &&
      candidate.normalized_tokens.length >= 3
    ) {
      const { intersection, containment, jaccard } = tokenOverlapRatio(
        candidate.normalized_tokens,
        tomb.normalized_tokens,
      );
      if (intersection >= 3 && (containment >= 0.65 || jaccard >= 0.55)) {
        return tomb;
      }
    }
  }
  return null;
}

export function buildTombstoneFromEntry(
  entry: UserProfileEntry,
  rejectedAt: string,
): RejectedProfileTombstone {
  const { fingerprint, normalized_tokens } = computeProfileFingerprint({
    scope: entry.scope,
    category: entry.category,
    key: entry.key,
    value: entry.value,
    meta: entry.meta,
  });
  return {
    fingerprint: entry.fingerprint ?? fingerprint,
    scope: entry.scope,
    category: entry.category,
    key: entry.key,
    normalized_tokens,
    rejected_at: rejectedAt,
    entry_id: entry.entry_id,
    source_value: entry.value.slice(0, 240),
  };
}

/**
 * 置信度跨观察/跨会话复利公式（Hermes 渐进学习模型）：
 * - explicit 固定 1.0；
 * - inferred 随 observation_count 与去重 session_ids 渐进增强，最高封顶 0.96。
 */
export function computeCompoundedConfidence(
  baseConfidence: number,
  observationCount: number,
  uniqueSessions: number,
): number {
  const base = Math.min(0.92, Math.max(0.3, Number.isFinite(baseConfidence) ? baseConfidence : 0.65));
  const obs = Math.max(1, Math.floor(observationCount));
  const sessions = Math.max(1, Math.floor(uniqueSessions));
  const boosted = base + 0.06 * Math.log1p(obs - 1) + 0.08 * Math.min(4, sessions - 1);
  return Math.min(0.96, Number(boosted.toFixed(3)));
}

/**
 * 显著性排序分（用于提示词预算裁剪与导出排序，绝不自动删除条目）：
 * pinned 与 explicit 条目拥有绝对优先级且不随时间衰减。
 */
export function computeEntrySalience(entry: UserProfileEntry, nowMs = Date.now()): number {
  const obs = Math.max(1, entry.observation_count ?? 1);
  const ts = Date.parse(entry.last_seen_at ?? entry.updated_at ?? entry.created_at);
  const daysSince = Number.isFinite(ts) ? Math.max(0, (nowMs - ts) / 86_400_000) : 0;
  const decay =
    entry.pinned || entry.origin === "explicit"
      ? 1
      : 0.5 + 0.5 * Math.exp(-daysSince / 90);
  const pinnedBonus = entry.pinned ? 2.0 : 0;
  const originBonus = entry.origin === "explicit" ? 1.5 : 0.8;
  const conf = Math.min(1, Math.max(0, Number.isFinite(entry.confidence) ? entry.confidence : 0.6));
  return Number((pinnedBonus + originBonus + conf * (1 + 0.15 * Math.log1p(obs)) * decay).toFixed(4));
}

export function detectExclusiveDimension(input: {
  category: UserProfileCategory;
  key?: string;
  value: string;
  meta?: UserProfileEntryMeta;
}): { group: ExclusiveDimensionSpec["group"]; pole: string } | null {
  const dim = input.meta?.dimension?.trim().toLowerCase();
  if (dim) {
    for (const spec of EXCLUSIVE_DIMENSIONS) {
      if (spec.poles.includes(dim)) {
        return { group: spec.group, pole: dim };
      }
    }
  }
  const text = `${input.key ?? ""} ${input.value}`;
  if (input.category === "communication") {
    if (/中英(?:文)?双语|中英对照/.test(text)) return { group: "language", pole: "lang_dual" };
    if (/(?:不要|别|避免|不用)(?:再)?(?:使?用)?英文/.test(text)) return { group: "language", pole: "avoid_en" };
    if (/(?:不要|别|避免|不用)(?:再)?(?:使?用)?中文/.test(text)) return { group: "language", pole: "avoid_zh" };
    if (/(?:不要|别|避免|不用)(?:再)?先(?:说|给出?|讲)结论/.test(text)) return { group: "order", pole: "avoid_conclusion_first" };
    if (/先(?:说|给出?|讲)结论|结论先行/.test(text)) return { group: "order", pole: "conclusion_first" };
    if (/(用英文|英文回复|英文输出|english|lang_en)/i.test(text) && !/(中文为主|默认中文|简体中文)/.test(text)) {
      return { group: "language", pole: "lang_en" };
    }
    if (/(默认(?:使用)?中文|中文为主|用中文|简体中文|lang_zh)/i.test(text) && !/(用英文|reply in english)/i.test(text)) {
      return { group: "language", pole: "lang_zh" };
    }
    if (/(别(?:上来就)?列公式|不要(?:上来就)?列公式|少写公式|先讲(?:核心)?直觉|思路为主|intuition_before_formula)/.test(text)) {
      return { group: "formula_style", pole: "intuition_before_formula" };
    }
    if (/(严格(?:数学)?推导|完整公式推导|偏爱数学公式|数学证明|rigorous_math)/.test(text)) {
      return { group: "formula_style", pole: "rigorous_math" };
    }
    if (/(简洁直白|高信息密度|少废话|不要太长|精简|concise)/.test(text) && !/(详细推导|展开讲|深入)/.test(text)) {
      return { group: "conciseness", pole: "concise" };
    }
    if (/(详细推导|深入剖析|详尽展开|底层原理|deep_evidence)/.test(text) && !/(简短|不要太长|极简)/.test(text)) {
      return { group: "conciseness", pole: "deep_evidence" };
    }
    if (/(轻松|像朋友|口语|自然轻松|casual_tone)/.test(text) && !/(正式|学术严谨|书面)/.test(text)) {
      return { group: "tone", pole: "casual_tone" };
    }
    if (/(正式严谨|书面语|学术正式|formal_tone)/.test(text) && !/(像朋友|轻松)/.test(text)) {
      return { group: "tone", pole: "formal_tone" };
    }
  }
  return null;
}

export function mergeSessionIds(
  existing: readonly string[] | undefined,
  incomingSessionId: string | undefined,
): string[] {
  const list = Array.isArray(existing) ? existing.filter((s) => typeof s === "string" && s.length > 0) : [];
  const clean = typeof incomingSessionId === "string" ? incomingSessionId.trim() : "";
  if (
    clean.length > 0 &&
    clean !== "knowledge_synthesis" &&
    clean !== "conversation_synthesis" &&
    clean !== "dialogue_extraction" &&
    clean !== "manual_webui"
  ) {
    const without = list.filter((s) => s !== clean);
    without.push(clean);
    return without.slice(-MAX_SESSION_IDS_TRACKED);
  }
  return list.slice(-MAX_SESSION_IDS_TRACKED);
}

/** 从术语条目的 meta / label / value 解析 `{ from, to }` 映射对。 */
export function extractAliasPair(entry: UserProfileEntry): { from: string; to: string } | null {
  if (entry.meta?.alias_from && entry.meta?.alias_to) {
    const from = entry.meta.alias_from.trim();
    const to = entry.meta.alias_to.trim();
    if (from.length > 0 && to.length > 0) return { from, to };
  }
  const sources = [entry.label ?? "", entry.value ?? ""];
  for (const src of sources) {
    const arrow = /^\s*([A-Za-z0-9_\u4e00-\u9fff-]{1,32})\s*(?:->|→|=>|=|＝|指代|指的是|代表|简称)\s*([^\n，。；;]{2,80})/.exec(src);
    if (arrow?.[1] && arrow?.[2]) {
      return { from: arrow[1].trim(), to: arrow[2].trim() };
    }
  }
  return null;
}
