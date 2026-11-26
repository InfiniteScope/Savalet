import type { LlmGateway, PromptEnvelope } from "@savalet/llm-gateway";
import type { AtlasDocFeature } from "./extract.ts";
import { normalizeTag } from "./extract.ts";
import {
  buildDeterministicSemanticDomains,
  slugifyId,
  type AtlasTaxonomyDomain,
  type AtlasTaxonomyTopic,
} from "./taxonomy.ts";

/**
 * 语义图谱编译器（全量归纳 + 真增量归类 + 零成本即刻吸附）。
 *
 * 成本与安全约束：
 * - 只喂每篇文档的紧凑卡片（doc_id / 分区 / 路径 / 标题 / 标签 / 简短摘要），绝不送整篇全文；
 * - 严格校验 LLM 返回的每一个 doc_id 均来自给定真实文件清单，杜绝幻觉节点；
 * - 未被模型归位的尾部文档全部用词袋相似度吸附到最契合的专题，确保 100% 覆盖不漏文档。
 */

const MAX_FULL_PROMPT_DOCS = 120;
const MAX_INCREMENTAL_BATCH = 40;
const FULL_BUDGET = {
  model_tier: "main" as const,
  max_steps: 1,
  max_input_tokens: 28_000,
  max_output_tokens: 4096,
  timeout_ms: 60_000,
};
const INCREMENTAL_BUDGET = {
  model_tier: "fast" as const,
  max_steps: 1,
  max_input_tokens: 18_000,
  max_output_tokens: 2400,
  timeout_ms: 40_000,
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return null;
  const unfenced = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(unfenced.slice(start, end + 1));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function formatDocCard(doc: AtlasDocFeature): string {
  const tagText = doc.tags.length > 0 ? ` #${doc.tags.slice(0, 4).join(" #")}` : "";
  const snippet = doc.summary ? ` | ${doc.summary.slice(0, 110).replace(/\s+/g, " ")}` : "";
  return `- ${doc.doc_id} | [${doc.partition_name}] ${doc.rel_path} | 《${doc.title}》${tagText}${snippet}`;
}

function tokenBagOfDoc(doc: AtlasDocFeature): Set<string> {
  const bag = new Set<string>();
  for (const t of [...doc.tags, ...doc.categories, ...doc.keywords, ...doc.dir_segments]) {
    const clean = t.trim().toLowerCase();
    if (clean.length >= 2) bag.add(clean);
  }
  return bag;
}

function tokenBagOfTopic(
  domain: AtlasTaxonomyDomain,
  topic: AtlasTaxonomyTopic,
  featureById: ReadonlyMap<string, AtlasDocFeature>,
): Set<string> {
  const bag = new Set<string>();
  for (const s of [domain.label, topic.label, ...topic.tags]) {
    const clean = s.trim().toLowerCase();
    if (clean.length >= 2) bag.add(clean);
  }
  for (const id of topic.doc_ids.slice(0, 12)) {
    const f = featureById.get(id);
    if (!f) continue;
    for (const k of [...f.tags, ...f.keywords.slice(0, 4), ...f.dir_segments]) {
      const clean = k.trim().toLowerCase();
      if (clean.length >= 2) bag.add(clean);
    }
  }
  return bag;
}

function overlapScore(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let score = 0;
  for (const item of a) {
    if (b.has(item)) score += 2;
    else {
      for (const target of b) {
        if (target.length >= 2 && item.length >= 2 && (target.includes(item) || item.includes(target))) {
          score += 1;
          break;
        }
      }
    }
  }
  return score;
}

function cloneDomains(domains: readonly AtlasTaxonomyDomain[]): AtlasTaxonomyDomain[] {
  return domains.map((d) => ({
    ...d,
    topics: d.topics.map((t) => ({
      ...t,
      doc_ids: [...t.doc_ids],
      tags: [...t.tags],
    })),
  }));
}

/**
 * 零成本同步增量同步：
 * 1. 从现有分类树中移除已删除文档，清理空专题与空领域；
 * 2. 将新增或修改的文档按词袋/标签/目录重合度就近吸附到现有专题，或暂归入启发式新分支；
 * 3. 返回即刻可用的分类树，不等待 LLM。
 */
export function syncDomainsHeuristically(
  existingDomains: readonly AtlasTaxonomyDomain[],
  features: readonly AtlasDocFeature[],
  deltaDocIds: ReadonlySet<string>,
  markDeltaPending: boolean,
): AtlasTaxonomyDomain[] {
  const featureById = new Map(features.map((f) => [f.doc_id, f]));
  const next = cloneDomains(existingDomains);
  const keptDocIds = new Set<string>();

  for (const domain of next) {
    for (const topic of domain.topics) {
      topic.doc_ids = topic.doc_ids.filter((id) => {
        if (!featureById.has(id)) return false;
        if (keptDocIds.has(id)) return false;
        keptDocIds.add(id);
        return true;
      });
    }
    domain.topics = domain.topics.filter((t) => t.doc_ids.length > 0);
  }
  const activeDomains = next.filter((d) => d.topics.length > 0);

  const missingDocs = features.filter((f) => !keptDocIds.has(f.doc_id));
  if (missingDocs.length === 0) return activeDomains;

  if (activeDomains.length === 0) {
    return buildDeterministicSemanticDomains(features);
  }

  // 为现有所有专题建立词袋，用于快速就近吸附
  const topicIndex: Array<{
    domain: AtlasTaxonomyDomain;
    topic: AtlasTaxonomyTopic;
    bag: Set<string>;
  }> = [];
  for (const d of activeDomains) {
    for (const t of d.topics) {
      topicIndex.push({ domain: d, topic: t, bag: tokenBagOfTopic(d, t, featureById) });
    }
  }

  const unattached: AtlasDocFeature[] = [];
  for (const doc of missingDocs) {
    const docBag = tokenBagOfDoc(doc);
    let best: (typeof topicIndex)[number] | null = null;
    let bestScore = 0;
    for (const candidate of topicIndex) {
      const score = overlapScore(docBag, candidate.bag);
      if (score > bestScore) {
        bestScore = score;
        best = candidate;
      }
    }
    if (best && bestScore >= 2) {
      best.topic.doc_ids.push(doc.doc_id);
      if (markDeltaPending && deltaDocIds.has(doc.doc_id) && best.topic.classification !== "semantic") {
        best.topic.classification = "pending";
      }
    } else {
      unattached.push(doc);
    }
  }

  if (unattached.length > 0) {
    const fallbackDomains = buildDeterministicSemanticDomains(unattached);
    for (const fb of fallbackDomains) {
      const sameDomain = activeDomains.find(
        (d) => d.label.trim().toLowerCase() === fb.label.trim().toLowerCase(),
      );
      for (const topic of fb.topics) {
        topic.classification = markDeltaPending ? "pending" : "heuristic";
      }
      if (sameDomain) {
        for (const topic of fb.topics) {
          const sameTopic = sameDomain.topics.find(
            (t) => t.label.trim().toLowerCase() === topic.label.trim().toLowerCase(),
          );
          if (sameTopic) sameTopic.doc_ids.push(...topic.doc_ids);
          else sameDomain.topics.push(topic);
        }
      } else {
        activeDomains.push(fb);
      }
    }
  }

  return activeDomains;
}

/**
 * 全量 LLM 语义归纳：将知识库文档整理为 L1 领域 -> L2 专题 -> L3 文档 + 交叉标签。
 */
export async function compileSemanticFullWithLlm(
  llm: LlmGateway,
  features: readonly AtlasDocFeature[],
  scopeLabel: string,
): Promise<AtlasTaxonomyDomain[] | null> {
  if (features.length === 0) return [];
  const knownIds = new Set(features.map((f) => f.doc_id));
  const sampled = [...features]
    .sort((a, b) => {
      const tA = a.source_updated_at ? Date.parse(a.source_updated_at) : 0;
      const tB = b.source_updated_at ? Date.parse(b.source_updated_at) : 0;
      return (Number.isNaN(tB) ? 0 : tB) - (Number.isNaN(tA) ? 0 : tA);
    })
    .slice(0, MAX_FULL_PROMPT_DOCS);

  const envelope: PromptEnvelope = {
    stable_prefix: [
      "你是 Savalet（知侍）的知识地图（Knowledge Atlas）主题归纳器。",
      "请严格输出一个合法 JSON 对象，不要包含解释文字或 Markdown 代码围栏。",
      "任务：将给定文档卡片按知识主题（可跨越物理目录与分区）归纳为两层同心圆树：",
      "- domains（一级领域，3~8 个，命名简练准确 2~12 字，并附 1 句 30 字内摘要）；",
      "- topics（每个领域下 1~5 个二级专题，命名 2~14 字，附简短摘要、归属 doc_ids 与 2~5 个简短交叉标签 tags）。",
      "硬性约束：只能引用输入中真实存在的 doc_id，严禁编造 doc_id；尽量让每篇输入文档恰好归入最合适的一个专题。",
      '输出结构：{"domains":[{"label":"...","summary":"...","topics":[{"label":"...","summary":"...","doc_ids":["d_..."],"tags":["tag1","tag2"]}]}]}',
    ],
    dynamic_suffix: [
      `聚合范围：${scopeLabel}`,
      `文档总数：${features.length}（本次展示卡片 ${sampled.length} 篇）`,
      `文档清单：\n${sampled.map(formatDocCard).join("\n")}`,
    ],
  };

  const response = await llm.generate(envelope, {
    ...FULL_BUDGET,
    model_tier: features.length <= 24 ? "fast" : "main",
  });
  const parsed = extractJsonObject(response.text);
  if (!parsed || !Array.isArray(parsed.domains)) return null;

  const assigned = new Set<string>();
  const domains: AtlasTaxonomyDomain[] = [];

  for (const rawDomain of parsed.domains) {
    if (!isRecord(rawDomain) || typeof rawDomain.label !== "string" || !rawDomain.label.trim()) {
      continue;
    }
    const domainLabel = rawDomain.label.trim().slice(0, 32);
    const domainId = slugifyId("domain", domainLabel);
    const domainSummary =
      typeof rawDomain.summary === "string" && rawDomain.summary.trim().length > 0
        ? rawDomain.summary.trim().slice(0, 120)
        : `围绕「${domainLabel}」归纳的知识主题集合`;

    const topics: AtlasTaxonomyTopic[] = [];
    if (Array.isArray(rawDomain.topics)) {
      for (const rawTopic of rawDomain.topics) {
        if (!isRecord(rawTopic) || typeof rawTopic.label !== "string" || !rawTopic.label.trim()) {
          continue;
        }
        const topicLabel = rawTopic.label.trim().slice(0, 36);
        const docIds: string[] = [];
        if (Array.isArray(rawTopic.doc_ids)) {
          for (const id of rawTopic.doc_ids) {
            if (typeof id === "string" && knownIds.has(id) && !assigned.has(id)) {
              assigned.add(id);
              docIds.push(id);
            }
          }
        }
        if (docIds.length === 0) continue;
        const tags = Array.isArray(rawTopic.tags)
          ? [...new Set(rawTopic.tags.filter((t): t is string => typeof t === "string").map(normalizeTag).filter(Boolean))].slice(0, 6)
          : [];
        topics.push({
          id: slugifyId("topic", `${domainId}/${topicLabel}`),
          label: topicLabel,
          summary:
            typeof rawTopic.summary === "string" && rawTopic.summary.trim().length > 0
              ? rawTopic.summary.trim().slice(0, 120)
              : `「${topicLabel}」专题（${docIds.length} 篇）`,
          doc_ids: docIds,
          tags,
          classification: "semantic",
        });
      }
    }

    if (topics.length > 0) {
      domains.push({ id: domainId, label: domainLabel, summary: domainSummary, topics });
    }
  }

  if (domains.length === 0) return null;

  // 若输入文档数超出采样上限或模型漏排少量文档，用词袋相似度将其全部吸附入树，避免遗漏。
  const unplaced = features.filter((f) => !assigned.has(f.doc_id));
  if (unplaced.length > 0) {
    return syncDomainsHeuristically(domains, features, new Set(), false);
  }
  return domains;
}

/**
 * 真增量 LLM 语义更新：只把新增/修改文档交给 fast 档模型归入现有主题或新建子专题，
 * 存量未变动文档 0 重复计算。
 */
export async function compileSemanticIncrementalWithLlm(
  llm: LlmGateway,
  existingDomains: readonly AtlasTaxonomyDomain[],
  features: readonly AtlasDocFeature[],
  deltaDocIds: readonly string[],
  scopeLabel: string,
): Promise<AtlasTaxonomyDomain[] | null> {
  if (deltaDocIds.length === 0) return cloneDomains(existingDomains);
  const featureById = new Map(features.map((f) => [f.doc_id, f]));
  const deltaFeatures = deltaDocIds
    .map((id) => featureById.get(id))
    .filter((f): f is AtlasDocFeature => Boolean(f))
    .slice(0, MAX_INCREMENTAL_BATCH);
  if (deltaFeatures.length === 0) return cloneDomains(existingDomains);

  // 先清除 delta 文档在旧树中的旧占位（处理修改过的文档重归类）与已删文档
  const deltaSet = new Set(deltaFeatures.map((f) => f.doc_id));
  const base = cloneDomains(existingDomains);
  for (const d of base) {
    for (const t of d.topics) {
      t.doc_ids = t.doc_ids.filter((id) => featureById.has(id) && !deltaSet.has(id));
    }
  }

  const taxonomyOverview = base
    .map((d) => {
      const tLines = d.topics.map((t) => `  - topic_id=${t.id} | ${t.label}：${t.summary}`).join("\n");
      return `- domain_id=${d.id} | ${d.label}：${d.summary}\n${tLines}`;
    })
    .join("\n");

  const envelope: PromptEnvelope = {
    stable_prefix: [
      "你是 Savalet（知侍）知识地图的增量主题归类器，只输出一个合法 JSON 对象，不输出解释或 Markdown 围栏。",
      "请把下列新增/变更文档归入现有专题（优先复用已有 topic_id）；仅当内容明显属于全新专题时，在 existing domain_id 下提出 new_topic_label 或新增 new_domain_label。",
      '输出结构：{"assignments":[{"doc_id":"d_...","topic_id":"topic:...","domain_id":"domain:...","new_topic_label":"可选","new_domain_label":"可选","tags":["tag1"]}]}',
    ],
    dynamic_suffix: [
      `范围：${scopeLabel}`,
      `现有主题框架：\n${taxonomyOverview || "(暂无现有主题)"}`,
      `待增量归类文档（${deltaFeatures.length} 篇）：\n${deltaFeatures.map(formatDocCard).join("\n")}`,
    ],
  };

  const response = await llm.generate(envelope, { ...INCREMENTAL_BUDGET });
  const parsed = extractJsonObject(response.text);
  if (!parsed || !Array.isArray(parsed.assignments)) return null;

  const domainById = new Map(base.map((d) => [d.id, d]));
  const topicById = new Map<string, AtlasTaxonomyTopic>();
  for (const d of base) {
    for (const t of d.topics) topicById.set(t.id, t);
  }

  const placed = new Set<string>();
  for (const rawItem of parsed.assignments) {
    if (!isRecord(rawItem) || typeof rawItem.doc_id !== "string") continue;
    const docId = rawItem.doc_id;
    if (!deltaSet.has(docId) || placed.has(docId)) continue;

    const tags = Array.isArray(rawItem.tags)
      ? rawItem.tags.filter((t): t is string => typeof t === "string").map(normalizeTag).filter(Boolean)
      : [];

    const targetTopicId = typeof rawItem.topic_id === "string" ? rawItem.topic_id : "";
    const existingTopic = topicById.get(targetTopicId);
    if (existingTopic) {
      existingTopic.doc_ids.push(docId);
      existingTopic.classification = "semantic";
      existingTopic.tags = [...new Set([...existingTopic.tags, ...tags])].slice(0, 6);
      placed.add(docId);
      continue;
    }

    const newTopicLabel =
      typeof rawItem.new_topic_label === "string" && rawItem.new_topic_label.trim().length > 0
        ? rawItem.new_topic_label.trim().slice(0, 36)
        : "";
    const newDomainLabel =
      typeof rawItem.new_domain_label === "string" && rawItem.new_domain_label.trim().length > 0
        ? rawItem.new_domain_label.trim().slice(0, 32)
        : "";

    let targetDomain =
      typeof rawItem.domain_id === "string" ? domainById.get(rawItem.domain_id) : undefined;
    if (!targetDomain && newDomainLabel) {
      const id = slugifyId("domain", newDomainLabel);
      targetDomain = domainById.get(id) ?? {
        id,
        label: newDomainLabel,
        summary: `围绕「${newDomainLabel}」增量扩展的知识领域`,
        topics: [],
      };
      if (!domainById.has(id)) {
        domainById.set(id, targetDomain);
        base.push(targetDomain);
      }
    }

    if (targetDomain && newTopicLabel) {
      const tid = slugifyId("topic", `${targetDomain.id}/${newTopicLabel}`);
      let topic = topicById.get(tid);
      if (!topic) {
        topic = {
          id: tid,
          label: newTopicLabel,
          summary: `围绕「${newTopicLabel}」增量归纳的专题`,
          doc_ids: [],
          tags: tags.slice(0, 6),
          classification: "semantic",
        };
        targetDomain.topics.push(topic);
        topicById.set(tid, topic);
      }
      topic.doc_ids.push(docId);
      placed.add(docId);
    }
  }

  // 清理空分支，并对任何未在本次批次完成归类的文档做零成本吸附
  for (const d of base) {
    d.topics = d.topics.filter((t) => t.doc_ids.length > 0);
  }
  const cleaned = base.filter((d) => d.topics.length > 0);
  if (placed.size === 0) return null;
  return syncDomainsHeuristically(cleaned, features, new Set(), false);
}
