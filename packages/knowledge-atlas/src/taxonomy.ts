import type {
  AtlasAudience,
  AtlasClassificationState,
  AtlasCompilerMode,
  AtlasEdge,
  AtlasGraph,
  AtlasNode,
  AtlasNodeOverride,
  AtlasPartitionOption,
  AtlasSyncStatus,
  AtlasViewMode,
} from "@savalet/contracts";
import type { AtlasDocFeature } from "./extract.ts";
import { normalizeTag, stableShortHash } from "./extract.ts";
import { applyOverridesToNodes } from "./overrides.ts";

/**
 * 中间语义分类树结构（便于持久化缓存、增量更新与多视图物化）。
 */
export interface AtlasTaxonomyTopic {
  id: string;
  label: string;
  summary: string;
  doc_ids: string[];
  tags: string[];
  classification?: AtlasClassificationState;
}

export interface AtlasTaxonomyDomain {
  id: string;
  label: string;
  summary: string;
  topics: AtlasTaxonomyTopic[];
}

export interface AtlasSemanticSnapshot {
  schema_version: "savalet.atlas_semantic_cache.v1";
  scope_key: string;
  compiler: AtlasCompilerMode;
  degraded: boolean;
  degraded_reason?: string;
  source_snapshot: string;
  compiled_at: string;
  /** 每个 doc_id 上次参与语义归类时的 content_hash，用于真增量 diff。 */
  doc_hashes: Record<string, string>;
  /** 尚未经 LLM 精归类（仅做确定性吸附）的 doc_id 列表。 */
  pending_doc_ids: string[];
  domains: AtlasTaxonomyDomain[];
}

const GENERIC_DIRS = new Set([
  "src", "lib", "docs", "doc", "notes", "note", "posts", "post", "content", "blog",
  "articles", "pages", "public", "assets", "files", "data", "misc", "other", "root",
]);

interface DomainRule {
  slug: string;
  label: string;
  summary: string;
  patterns: RegExp[];
}

const DOMAIN_RULES: readonly DomainRule[] = [
  {
    slug: "ai-agent",
    label: "人工智能与 Agent",
    summary: "大模型、检索增强（RAG）、上下文工程与智能体架构相关内容",
    patterns: [
      /\b(llm|rag|agent|mcp|prompt|embedding|vector|transformer|gpt|claude|deepseek|gemini|openai|anthropic|harness|token|fine-?tun|eval)\b/i,
      /(大模型|人工智能|智能体|向量|检索增强|提示词|评测|多智能体|知识库|画像)/,
    ],
  },
  {
    slug: "algorithm",
    label: "算法与计算机基础",
    summary: "数据结构、图论、动态规划、竞赛题解与基础理论笔记",
    patterns: [
      /\b(algorithm|algo|dp|graph|tree|tarjan|dijkstra|bfs|dfs|sort|leetcode|acm|icpc|complexity|math|matrix)\b/i,
      /(算法|数据结构|动态规划|图论|线段树|最短路|数论|题解|复杂度|概率|线性代数)/,
    ],
  },
  {
    slug: "systems-arch",
    label: "系统架构与后端工程",
    summary: "系统设计、并发存储、Rust/TS 工程实践、网络协议与部署架构",
    patterns: [
      /\b(rust|tokio|sqlite|fts5|ipc|daemon|server|backend|api|http|grpc|docker|nginx|caddy|linux|kernel|network|cache|storage|db|database|arch|architecture|microservice|distributed|compiler)\b/i,
      /(架构|后端|系统设计|并发|守护进程|数据库|存储|索引|部署|服务端|协议|性能|编译)/,
    ],
  },
  {
    slug: "security",
    label: "安全边界与合规",
    summary: "访问控制、沙箱隔离、SSRF/XSS/CSP 防护、鉴权与审计体系",
    patterns: [
      /\b(security|auth|oauth|jwt|cookie|hmac|csp|xss|ssrf|csrf|sandbox|policy|audit|rbac|acl|encrypt|crypto|tls|privacy)\b/i,
      /(安全|权限|鉴权|审计|边界|隔离|脱敏|防逃逸|合规|加密|红线)/,
    ],
  },
  {
    slug: "frontend-design",
    label: "前端交互与视觉设计",
    summary: "界面设计语言、React/WebUI 组件、可视化交互与桌面端封装",
    patterns: [
      /\b(react|vite|tailwind|css|html|svg|canvas|webui|ui|ux|design|layout|theme|tauri|electron|browser|frontend|component|typography)\b/i,
      /(前端|界面|交互|视觉|设计|组件|主题|桌面端|原型|排版|图谱|可视化)/,
    ],
  },
  {
    slug: "research-papers",
    label: "论文研读与学术资料",
    summary: "学术论文阅读、实验记录、调研综述与方法对比",
    patterns: [
      /\b(paper|arxiv|survey|study|experiment|benchmark|dataset|citation|thesis|conference|icml|neurips|acl|cvpr|sigmod|osdi)\b/i,
      /(论文|调研|综述|实验|研究|学术|基准|文献|对比|方法论)/,
    ],
  },
  {
    slug: "writing-notes",
    label: "写作随笔与工作流",
    summary: "博客专栏、复盘思考、项目交接与个人效率方法",
    patterns: [
      /\b(blog|essay|journal|diary|review|handover|roadmap|plan|workflow|productivity|guide|tutorial|readme|changelog)\b/i,
      /(博客|随笔|复盘|思考|写作|交接|规划|指南|教程|工作流|日志|总结)/,
    ],
  },
];

export function slugifyId(prefix: string, raw: string): string {
  const ascii = raw
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  const hash = stableShortHash(raw.trim().toLowerCase(), 8);
  const readable = ascii.replace(/[^\x00-\x7f]/g, "").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 20);
  return readable.length >= 2 ? `${prefix}:${readable}-${hash}` : `${prefix}:${hash}`;
}

function classifyDomainHeuristic(feature: AtlasDocFeature): { slug: string; label: string; summary: string } {
  // 1. Frontmatter category 优先（若足够具体）
  if (feature.categories.length > 0) {
    const cat = feature.categories[0]!;
    if (cat.length >= 2 && cat.length <= 28) {
      return {
        slug: `cat-${stableShortHash(cat.toLowerCase(), 8)}`,
        label: cat,
        summary: `按文档元数据分类归纳的「${cat}」主题脉络`,
      };
    }
  }

  // 2. 语义关键词规则打分
  const haystack = `${feature.title} ${feature.rel_path} ${feature.tags.join(" ")} ${feature.summary}`;
  let bestRule: DomainRule | null = null;
  let bestHits = 0;
  for (const rule of DOMAIN_RULES) {
    let hits = 0;
    for (const pat of rule.patterns) {
      const m = haystack.match(new RegExp(pat.source, `${pat.flags.replace("g", "")}g`));
      if (m) hits += m.length;
    }
    if (hits > bestHits) {
      bestHits = hits;
      bestRule = rule;
    }
  }
  if (bestRule && bestHits > 0) {
    return { slug: bestRule.slug, label: bestRule.label, summary: bestRule.summary };
  }

  // 3. 回退到有意义的目录名或分区名
  const meaningfulDir = feature.dir_segments.find((seg) => !GENERIC_DIRS.has(seg.toLowerCase()));
  if (meaningfulDir) {
    return {
      slug: `dir-${stableShortHash(meaningfulDir.toLowerCase(), 8)}`,
      label: meaningfulDir.slice(0, 28),
      summary: `围绕目录「${meaningfulDir}」整理的相关文档集合`,
    };
  }
  const partLabel = feature.partition_name || "通用资料";
  return {
    slug: `part-${stableShortHash(partLabel.toLowerCase(), 8)}`,
    label: partLabel.slice(0, 28),
    summary: `来自「${partLabel}」分区的核心文档`,
  };
}

function classifyTopicHeuristic(feature: AtlasDocFeature, domainLabel: string): string {
  // 优先使用第二个分类或高信号标签
  if (feature.categories.length > 1 && feature.categories[1]) {
    return feature.categories[1].slice(0, 28);
  }
  if (feature.tags.length > 0 && feature.tags[0]) {
    return feature.tags[0].slice(0, 28);
  }
  // 其次使用非泛用子目录
  const subDir = [...feature.dir_segments]
    .reverse()
    .find(
      (seg) =>
        !GENERIC_DIRS.has(seg.toLowerCase()) &&
        seg.toLowerCase() !== domainLabel.toLowerCase(),
    );
  if (subDir) return subDir.slice(0, 28);

  // 其次按文档形态/文件类型归类
  const ext = feature.rel_path.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "pdf") return "PDF 论文与报告";
  if (ext === "docx" || ext === "pptx" || ext === "xlsx") return "办公文档与表格";
  if (ext === "ts" || ext === "tsx" || ext === "js" || ext === "rs" || ext === "py") {
    return "核心源码与实现";
  }
  if (feature.keywords.length > 0 && feature.keywords[0]) {
    return feature.keywords[0].slice(0, 24);
  }
  return "综合文档";
}

function topTagsForDocs(docs: readonly AtlasDocFeature[], limit = 6): string[] {
  const counts = new Map<string, number>();
  for (const doc of docs) {
    for (const tag of doc.tags) {
      counts.set(tag, (counts.get(tag) ?? 0) + 3);
    }
    for (const kw of doc.keywords.slice(0, 5)) {
      const norm = normalizeTag(kw);
      if (norm) counts.set(norm, (counts.get(norm) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([t]) => t);
}

/**
 * 确定性语义启发式聚类（0 LLM 成本，用于无模型/降级/秒开兜底）。
 */
export function buildDeterministicSemanticDomains(
  features: readonly AtlasDocFeature[],
): AtlasTaxonomyDomain[] {
  if (features.length === 0) return [];

  const domainMap = new Map<
    string,
    { slug: string; label: string; summary: string; docs: AtlasDocFeature[] }
  >();

  for (const feat of features) {
    const bucket = classifyDomainHeuristic(feat);
    const mergeKey = bucket.label.trim().toLowerCase();
    const entry = domainMap.get(mergeKey) ?? {
      slug: bucket.slug,
      label: bucket.label,
      summary: bucket.summary,
      docs: [],
    };
    entry.docs.push(feat);
    domainMap.set(mergeKey, entry);
  }

  // 若产生超过 10 个碎片领域，将最小尾部并入「其他与综合资料」保持同心圆优雅清爽。
  const sortedDomains = [...domainMap.values()].sort(
    (a, b) => b.docs.length - a.docs.length || a.label.localeCompare(b.label),
  );
  const kept = sortedDomains.slice(0, 9);
  if (sortedDomains.length > 9) {
    const restDocs = sortedDomains.slice(9).flatMap((d) => d.docs);
    kept.push({
      slug: "general-misc",
      label: "其他与综合资料",
      summary: "跨目录的零散笔记与补充参考文件",
      docs: restDocs,
    });
  }

  return kept.map((domain) => {
    const slug = domain.slug;
    const topicBuckets = new Map<string, AtlasDocFeature[]>();
    for (const doc of domain.docs) {
      const topicLabel = classifyTopicHeuristic(doc, domain.label);
      const list = topicBuckets.get(topicLabel) ?? [];
      list.push(doc);
      topicBuckets.set(topicLabel, list);
    }

    // 每个 L1 领域收敛到最多 6 个 L2 专题，避免过碎
    const sortedTopics = [...topicBuckets.entries()].sort(
      (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
    );
    const keptTopics = sortedTopics.slice(0, 6);
    if (sortedTopics.length > 6) {
      const tailDocs = sortedTopics.slice(6).flatMap(([, list]) => list);
      const existingGeneral = keptTopics.find(([name]) => name === "其他专题");
      if (existingGeneral) existingGeneral[1].push(...tailDocs);
      else keptTopics.push(["其他专题", tailDocs]);
    }

    const domainId = `domain:${slug}`;
    const topics: AtlasTaxonomyTopic[] = keptTopics.map(([topicLabel, docs]) => ({
      id: slugifyId("topic", `${domainId}/${topicLabel}`),
      label: topicLabel,
      summary: `包含 ${docs.length} 篇与「${topicLabel}」相关的文档`,
      doc_ids: docs.map((d) => d.doc_id),
      tags: topTagsForDocs(docs, 4),
      classification: "heuristic",
    }));

    return {
      id: domainId,
      label: domain.label,
      summary: domain.summary,
      topics,
    };
  });
}

/**
 * 物理分区与目录结构视图（0 LLM 成本）：
 * 圆心 -> L1 分区 -> L2 一级子目录/文档类型 -> L3 文档 -> L4 标签
 */
export function buildStructureDomains(
  features: readonly AtlasDocFeature[],
  singlePartition: boolean,
): AtlasTaxonomyDomain[] {
  if (features.length === 0) return [];

  if (singlePartition) {
    // 单分区聚合时，L1 升格为该分区内的一级子目录（或工作区根目录），L2 为二级目录/文件类型
    const topBuckets = new Map<string, AtlasDocFeature[]>();
    for (const f of features) {
      const topDir = f.dir_segments[0] ?? "根目录";
      const list = topBuckets.get(topDir) ?? [];
      list.push(f);
      topBuckets.set(topDir, list);
    }
    return [...topBuckets.entries()]
      .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
      .slice(0, 12)
      .map(([dirName, docs]) => {
        const subBuckets = new Map<string, AtlasDocFeature[]>();
        for (const doc of docs) {
          const sub = doc.dir_segments[1] ?? (doc.mime.includes("markdown") ? "Markdown 文档" : doc.mime.split("/").pop() ?? "文件");
          const list = subBuckets.get(sub) ?? [];
          list.push(doc);
          subBuckets.set(sub, list);
        }
        const domainId = slugifyId("domain", `struct-dir:${dirName}`);
        return {
          id: domainId,
          label: dirName,
          summary: `目录「${dirName}」下共 ${docs.length} 篇文档`,
          topics: [...subBuckets.entries()]
            .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
            .slice(0, 8)
            .map(([subName, subDocs]) => ({
              id: slugifyId("topic", `${domainId}/${subName}`),
              label: subName,
              summary: `${dirName}/${subName}（${subDocs.length} 篇）`,
              doc_ids: subDocs.map((d) => d.doc_id),
              tags: topTagsForDocs(subDocs, 4),
              classification: "heuristic" as const,
            })),
        };
      });
  }

  const byPartition = new Map<string, { name: string; docs: AtlasDocFeature[] }>();
  for (const f of features) {
    const entry = byPartition.get(f.partition_id) ?? { name: f.partition_name, docs: [] };
    entry.docs.push(f);
    byPartition.set(f.partition_id, entry);
  }

  return [...byPartition.entries()]
    .sort((a, b) => b[1].docs.length - a[1].docs.length || a[1].name.localeCompare(b[1].name))
    .map(([partId, part]) => {
      const dirBuckets = new Map<string, AtlasDocFeature[]>();
      for (const doc of part.docs) {
        const topDir = doc.dir_segments[0] ?? "根目录";
        const list = dirBuckets.get(topDir) ?? [];
        list.push(doc);
        dirBuckets.set(topDir, list);
      }
      const sortedDirs = [...dirBuckets.entries()].sort(
        (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
      );
      const keptDirs = sortedDirs.slice(0, 8);
      if (sortedDirs.length > 8) {
        keptDirs.push(["其他子目录", sortedDirs.slice(8).flatMap(([, list]) => list)]);
      }
      const domainId = `domain:part-${partId}`;
      return {
        id: domainId,
        label: part.name,
        summary: `知识库分区「${part.name}」，共 ${part.docs.length} 篇已收录文档`,
        topics: keptDirs.map(([dirName, docs]) => ({
          id: slugifyId("topic", `${domainId}/${dirName}`),
          label: dirName,
          summary: `分区「${part.name}」下的「${dirName}」（${docs.length} 篇）`,
          doc_ids: docs.map((d) => d.doc_id),
          tags: topTagsForDocs(docs, 4),
          classification: "heuristic" as const,
        })),
      };
    });
}

/**
 * 混合视图（分区 + 语义）：
 * L1 保留各知识库分区，L2 直接承接语义分类树中的对应专题，兼顾“分区心智”与“主题洞察”。
 */
export function buildHybridDomains(
  features: readonly AtlasDocFeature[],
  semanticDomains: readonly AtlasTaxonomyDomain[],
): AtlasTaxonomyDomain[] {
  if (features.length === 0) return [];
  const docToTopic = new Map<string, { label: string; summary: string; tags: string[]; state: AtlasClassificationState }>();
  for (const domain of semanticDomains) {
    for (const topic of domain.topics) {
      for (const docId of topic.doc_ids) {
        if (!docToTopic.has(docId)) {
          docToTopic.set(docId, {
            label: topic.label,
            summary: topic.summary,
            tags: topic.tags,
            state: topic.classification ?? "semantic",
          });
        }
      }
    }
  }

  const byPartition = new Map<string, { name: string; docs: AtlasDocFeature[] }>();
  for (const f of features) {
    const entry = byPartition.get(f.partition_id) ?? { name: f.partition_name, docs: [] };
    entry.docs.push(f);
    byPartition.set(f.partition_id, entry);
  }

  return [...byPartition.entries()]
    .sort((a, b) => b[1].docs.length - a[1].docs.length || a[1].name.localeCompare(b[1].name))
    .map(([partId, part]) => {
      const topicGroups = new Map<
        string,
        { summary: string; docs: AtlasDocFeature[]; tags: Set<string>; state: AtlasClassificationState }
      >();
      for (const doc of part.docs) {
        const assigned = docToTopic.get(doc.doc_id);
        const topicLabel = assigned?.label ?? classifyTopicHeuristic(doc, part.name);
        const existing = topicGroups.get(topicLabel) ?? {
          summary: assigned?.summary ?? `分区「${part.name}」内的「${topicLabel}」主题`,
          docs: [],
          tags: new Set<string>(),
          state: assigned?.state ?? "heuristic",
        };
        existing.docs.push(doc);
        for (const t of assigned?.tags ?? []) existing.tags.add(t);
        topicGroups.set(topicLabel, existing);
      }

      const sortedTopics = [...topicGroups.entries()].sort(
        (a, b) => b[1].docs.length - a[1].docs.length || a[0].localeCompare(b[0]),
      );
      const kept = sortedTopics.slice(0, 7);
      if (sortedTopics.length > 7) {
        const restDocs = sortedTopics.slice(7).flatMap(([, g]) => g.docs);
        kept.push([
          "其他专题",
          {
            summary: `分区「${part.name}」内的其余主题文档`,
            docs: restDocs,
            tags: new Set(topTagsForDocs(restDocs, 4)),
            state: "heuristic",
          },
        ]);
      }

      const domainId = `domain:hybrid-${partId}`;
      return {
        id: domainId,
        label: part.name,
        summary: `分区「${part.name}」语义脉络（${kept.length} 个核心专题，${part.docs.length} 篇文档）`,
        topics: kept.map(([label, g]) => ({
          id: slugifyId("topic", `${domainId}/${label}`),
          label,
          summary: g.summary,
          doc_ids: g.docs.map((d) => d.doc_id),
          tags: g.tags.size > 0 ? [...g.tags].slice(0, 4) : topTagsForDocs(g.docs, 4),
          classification: g.state,
        })),
      };
    });
}

export interface MaterializeAtlasParams {
  audience: AtlasAudience;
  readonly: boolean;
  mode: AtlasViewMode;
  partitionId: string | null;
  partitionName: string;
  partitions: AtlasPartitionOption[];
  domains: readonly AtlasTaxonomyDomain[];
  features: readonly AtlasDocFeature[];
  recentlyActiveDocIds: ReadonlySet<string>;
  overrides: ReadonlyMap<string, AtlasNodeOverride>;
  sync: AtlasSyncStatus;
  nowIso: string;
}

/**
 * 将分类树物化为标准 `AtlasGraph`（节点 + 层级边 + 外环交叉标签边 + 人工重命名/钉选 + 统计）。
 */
export function materializeAtlasGraph(params: MaterializeAtlasParams): AtlasGraph {
  const featureById = new Map(params.features.map((f) => [f.doc_id, f]));
  const centerId = params.partitionId ? `center:${params.partitionId}` : "center:root";
  const nodes: AtlasNode[] = [];
  const edges: AtlasEdge[] = [];
  const nodeMemberDocs = new Map<string, Set<string>>();
  const placedDocIds = new Set<string>();

  const centerNode: AtlasNode = {
    id: centerId,
    kind: "center",
    ring: 0,
    label: params.partitionName,
    summary:
      params.audience === "public"
        ? `公开博客知识地图，收录 ${params.features.length} 篇公开文章`
        : params.partitionId
          ? `分区「${params.partitionName}」知识地图，收录 ${params.features.length} 篇文档`
          : `跨 ${params.partitions.length} 个知识库分区的全局知识地图，共 ${params.features.length} 篇文档`,
    parent_id: null,
    doc_count: params.features.length,
    weight: Math.max(1, params.features.length),
    pinned: false,
    recently_active: params.recentlyActiveDocIds.size > 0,
  };
  nodes.push(centerNode);

  // 收集文档级与专题级标签候选，生成外环 L4 交叉标签
  const tagToDocNodeIds = new Map<string, Set<string>>();
  const tagToTopicIds = new Map<string, Set<string>>();

  for (const domain of params.domains) {
    const domainDocSet = new Set<string>();
    const validTopics: Array<{ topic: AtlasTaxonomyTopic; docs: AtlasDocFeature[] }> = [];

    for (const topic of domain.topics) {
      const topicDocs: AtlasDocFeature[] = [];
      for (const docId of topic.doc_ids) {
        if (placedDocIds.has(docId)) continue;
        const feat = featureById.get(docId);
        if (!feat) continue;
        placedDocIds.add(docId);
        domainDocSet.add(docId);
        topicDocs.push(feat);
      }
      if (topicDocs.length > 0) {
        validTopics.push({ topic, docs: topicDocs });
      }
    }

    if (validTopics.length === 0) continue;

    const domainActive = [...domainDocSet].some((id) => params.recentlyActiveDocIds.has(id));
    nodeMemberDocs.set(domain.id, domainDocSet);

    nodes.push({
      id: domain.id,
      kind: "domain",
      ring: 1,
      label: domain.label,
      summary: domain.summary,
      parent_id: centerId,
      doc_count: domainDocSet.size,
      weight: domainDocSet.size,
      pinned: false,
      recently_active: domainActive,
    });
    edges.push({
      id: `e:${centerId}->${domain.id}`,
      source: centerId,
      target: domain.id,
      kind: "hierarchy",
      weight: domainDocSet.size,
    });

    for (const { topic, docs } of validTopics) {
      const topicDocSet = new Set(docs.map((d) => d.doc_id));
      nodeMemberDocs.set(topic.id, topicDocSet);
      const topicActive = docs.some((d) => params.recentlyActiveDocIds.has(d.doc_id));
      const topicTags = [...new Set(topic.tags.map(normalizeTag).filter(Boolean))].slice(0, 6);

      nodes.push({
        id: topic.id,
        kind: "topic",
        ring: 2,
        label: topic.label,
        summary: topic.summary,
        parent_id: domain.id,
        doc_count: docs.length,
        weight: docs.length,
        pinned: false,
        recently_active: topicActive,
        tags: topicTags,
        classification_state: topic.classification ?? "semantic",
      });
      edges.push({
        id: `e:${domain.id}->${topic.id}`,
        source: domain.id,
        target: topic.id,
        kind: "hierarchy",
        weight: docs.length,
      });

      for (const doc of docs) {
        const docNodeId = `doc:${doc.doc_id}`;
        const docTags = [...new Set([...doc.tags, ...topicTags.slice(0, 2)])]
          .map(normalizeTag)
          .filter(Boolean)
          .slice(0, 6);

        nodes.push({
          id: docNodeId,
          kind: "document",
          ring: 3,
          label: doc.title,
          summary: doc.summary,
          parent_id: topic.id,
          doc_count: 1,
          weight: 1,
          pinned: false,
          recently_active: params.recentlyActiveDocIds.has(doc.doc_id),
          doc_id: doc.doc_id,
          workspace_id: doc.workspace_id,
          partition_id: doc.partition_id,
          partition_name: doc.partition_name,
          rel_path: doc.rel_path,
          mime: doc.mime,
          size_bytes: doc.size_bytes,
          source_updated_at: doc.source_updated_at,
          tags: docTags,
          classification_state: topic.classification ?? "semantic",
        });
        edges.push({
          id: `e:${topic.id}->${docNodeId}`,
          source: topic.id,
          target: docNodeId,
          kind: "hierarchy",
          weight: 1,
        });

        for (const tag of docTags) {
          const dSet = tagToDocNodeIds.get(tag) ?? new Set<string>();
          dSet.add(docNodeId);
          tagToDocNodeIds.set(tag, dSet);
          const tSet = tagToTopicIds.get(tag) ?? new Set<string>();
          tSet.add(topic.id);
          tagToTopicIds.set(tag, tSet);
        }
      }
    }
  }

  // 构建最外环（L4）交叉概念标签：优先跨多个专题或高频出现的标签，上限 20 个保持疏朗
  const rankedTags = [...tagToDocNodeIds.entries()]
    .map(([tag, docNodeIds]) => {
      const topicCount = tagToTopicIds.get(tag)?.size ?? 0;
      const crossScore = topicCount >= 2 ? topicCount * 4 + docNodeIds.size : docNodeIds.size;
      return { tag, docNodeIds, topicCount, crossScore };
    })
    .filter((item) => item.docNodeIds.size >= (params.features.length >= 6 ? 2 : 1))
    .sort((a, b) => b.crossScore - a.crossScore || a.tag.localeCompare(b.tag))
    .slice(0, 20);

  for (const item of rankedTags) {
    const tagId = `tag:${item.tag}`;
    nodes.push({
      id: tagId,
      kind: "tag",
      ring: 4,
      label: `#${item.tag}`,
      summary:
        item.topicCount >= 2
          ? `横跨 ${item.topicCount} 个专题、关联 ${item.docNodeIds.size} 篇文档的交叉标签`
          : `关联 ${item.docNodeIds.size} 篇文档的主题标签`,
      parent_id: null,
      doc_count: item.docNodeIds.size,
      weight: item.docNodeIds.size,
      pinned: false,
    });
    for (const docNodeId of [...item.docNodeIds].slice(0, 12)) {
      edges.push({
        id: `e:tag:${item.tag}->${docNodeId}`,
        source: docNodeId,
        target: tagId,
        kind: "tag",
        weight: 1,
      });
    }
  }

  // 应用人工重命名与钉选（支持全量重归纳后的 Jaccard 无损迁回）
  const decorated = applyOverridesToNodes(nodes, params.overrides, nodeMemberDocs);

  let domainCount = 0;
  let topicCount = 0;
  let docCount = 0;
  let tagCount = 0;
  let pinnedCount = 0;
  let activeDocCount = 0;
  for (const n of decorated) {
    if (n.kind === "domain") domainCount += 1;
    else if (n.kind === "topic") topicCount += 1;
    else if (n.kind === "document") {
      docCount += 1;
      if (n.recently_active) activeDocCount += 1;
    } else if (n.kind === "tag") tagCount += 1;
    if (n.pinned) pinnedCount += 1;
  }

  return {
    schema_version: "savalet.knowledge_atlas.v1",
    audience: params.audience,
    readonly: params.readonly,
    mode: params.mode,
    partition_id: params.partitionId,
    partition_name: params.partitionName,
    center_id: centerId,
    generated_at: params.nowIso,
    sync: params.sync,
    stats: {
      total_docs: params.features.length,
      visible_docs: docCount,
      domains: domainCount,
      topics: topicCount,
      tags: tagCount,
      pinned: pinnedCount,
      recently_active_docs: activeDocCount,
    },
    partitions: params.partitions,
    nodes: decorated,
    edges,
  };
}
