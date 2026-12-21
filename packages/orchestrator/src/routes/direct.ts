import { catalogExtension, currentTimeQuestion } from "@savalet/router";
import type { ChangeType, Evidence, RequestContext } from "@savalet/contracts";
import { effectiveVisibleScopes, redactText } from "@savalet/policy-core";
import { reviewEvidenceSummaries } from "../review.ts";
import { changeTime, errorCode, isEvidenceLike, safeLabel, traceStep } from "../shared.ts";
import type { OrchestratorDeps, RouteOutcome } from "../types.ts";

type DirectIntent = "recent" | "count" | "tags" | "catalog";

function detectDirectIntent(message: string): DirectIntent {
  if (/(多少|几[篇个份]|数量|总数|统计)/.test(message)) return "count";
  if (/(标签|分类|栏目)/.test(message)) return "tags";
  if (/(最近|近期|最新|更新|变更|变化|新增|修改|删除|移除|改名|重命名|添加|新建)/.test(message)) return "recent";
  return "catalog";
}

interface MonthFilter {
  year: number;
  month: number;
  label: string;
  key: string;
}

function parseMonthFilter(message: string): MonthFilter | null {
  const match =
    /(20\d{2})\s*年\s*(\d{1,2})\s*月/.exec(message) ??
    /(20\d{2})-(\d{1,2})/.exec(message);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    return null;
  }
  return {
    year,
    month,
    label: `${year} 年 ${month} 月`,
    key: `${year}-${String(month).padStart(2, "0")}`,
  };
}

function isoMonthKey(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})/.exec(value);
  return match ? `${match[1]}-${match[2]}` : null;
}

function extractTagQuery(message: string): string | null {
  const quoted = /标签\s*(?:为|是|[:：])?\s*[“"']([^”"']+)[”"']/.exec(message);
  if (quoted?.[1]) return quoted[1].trim();
  const assigned = /标签\s*(?:为|是|[:：])\s*([^\s，。！？、；:：]+)/.exec(message);
  if (assigned?.[1]) return assigned[1].trim();
  return null;
}

export async function handleDirectQuery(
  ctx: RequestContext,
  deps: OrchestratorDeps,
): Promise<RouteOutcome> {
  const scopes = effectiveVisibleScopes(ctx);
  const workspaceId = ctx.location?.workspace_id;
  if (currentTimeQuestion.test(ctx.message)) {
    const instant = new Date(ctx.received_at);
    const when = Number.isFinite(instant.getTime()) ? instant : new Date(deps.now?.() ?? Date.now());
    return { text: when.toLocaleString("zh-CN", { dateStyle:"full", timeStyle:"medium" }),
      evidence_ids: [], content_version:"none", warnings: [] };
  }
  const intent = detectDirectIntent(ctx.message);
  const warnings: string[] = [];

  const monthFilter = parseMonthFilter(ctx.message);
  if (!monthFilter && /20\d{2}\s*(?:年\s*\d{1,2}\s*月|-\d{1,2})/.test(ctx.message)) {
    return { text: "请检查日期，月份应在 1 到 12 之间。", evidence_ids: [], content_version: "direct-query-v1", warnings };
  }
  const extension = ctx.message.match(catalogExtension)?.[1]?.toLowerCase();
  const kind: ChangeType | undefined = /新增|新建|添加/.test(ctx.message) ? "added"
    : /删除|移除/.test(ctx.message) ? "deleted"
    : /重命名|改名/.test(ctx.message) ? "renamed"
    : /修改/.test(ctx.message) ? "modified" : undefined;
  const countChanges = intent === "count" && (monthFilter || kind || /更新|变更/.test(ctx.message));
  if (intent === "recent" || countChanges) {
    const result = await traceStep(
      deps,
      {
        tool_name: "ipc.recentChanges",
        label: "查询近期变更",
        summary: workspaceId ? `工作区：${workspaceId}` : "全部可见范围",
        result_summary: (value) =>
          `共 ${Array.isArray(value.changes) ? value.changes.length : 0} 条变更`,
        preview: (value) =>
          (Array.isArray(value.changes) ? value.changes : [])
            .slice(0, 3)
            .map((change) => `${change.change_type} ${change.rel_path}`)
            .join("\n"),
      },
      () =>
        deps.ipc.recentChanges({
          visible_scopes: scopes,
          ...(workspaceId ? { workspace_id: workspaceId } : {}),
          ...(monthFilter ? {
            since: monthFilter.key + "-01T00:00:00Z",
            until: new Date(Date.UTC(monthFilter.year, monthFilter.month, 1)).toISOString().replace(".000Z", "Z"),
          } : {}),
          ...(kind ? { change_type: kind } : {}),
          ...(extension ? { extension } : {}),
          include_total: true,
          limit: 20,
        }),
    );
    const rawChanges = Array.isArray(result.changes) ? result.changes : [];
    const scopedChanges = rawChanges.filter(
      (change) =>
        scopes.includes(change.visibility) &&
        (!workspaceId || change.workspace_id === workspaceId) &&
        (!extension || change.rel_path.toLowerCase().endsWith("." + extension)) &&
        (!kind || change.change_type === kind) &&
        (!monthFilter ||
          isoMonthKey(change.source_time ?? change.detected_at) === monthFilter.key),
    );
    const changes = scopedChanges.sort((a, b) => changeTime(b) - changeTime(a)).slice(0, 20);

    const complete = scopedChanges.length === rawChanges.length && result.total !== undefined;
    const total = complete ? result.total! : changes.length;
    if (countChanges) {
      const fileCount = complete ? result.file_count : undefined;
      const action = kind === "added" ? "新增" : kind === "deleted" ? "删除" : kind === "renamed" ? "重命名" : kind === "modified" ? "修改" : "变更";
      return {
        text: fileCount === undefined ? "当前服务未返回完整变更统计，无法确认文件总数。"
          : (monthFilter?.label ?? "当前可见范围内") + action + "了 " + fileCount + " 个" +
            (extension ? " " + extension.toUpperCase() + " " : "") + "文件。",
        evidence_ids: [], content_version: "direct-query-v1", warnings,
      };
    }
    const usesDetectedAt = changes.some(
      (change) => typeof change.source_time !== "string" || change.source_time.length === 0,
    );
    if (usesDetectedAt) warnings.push("SOURCE_TIME_FALLBACK_USED");

    const lines =
      changes.length > 0
        ? changes.map((change) => {
            const stamp =
              typeof change.source_time === "string" && change.source_time.length > 0
                ? `来源时间 ${change.source_time}`
                : `发现时间 ${change.detected_at}（缺少来源日期，使用 detected_at）`;
            return `- [${change.change_type}] ${change.rel_path} — ${stamp}`;
          })
        : [
            monthFilter
              ? `${monthFilter.label}没有可显示的变更记录。`
              : "当前可见范围内暂无最近变更记录。",
          ];
    const countLabel = complete ? "共 " + total + " 条" : "本页 " + changes.length + " 条";
    const title = (monthFilter?.label ?? "最近") + "变更（按来源时间排序，" + countLabel +
      (total > changes.length ? "，显示前 " + changes.length + " 条" : "") + "）：";
    const pending =
      typeof result.pending_count === "number" && result.pending_count > 0
        ? [`另有 ${result.pending_count} 项变更待处理。`]
        : [];
    return {
      text: redactText([title, ...lines, ...pending].join("\n")),
      evidence_ids: [],
      content_version: "direct-query-v1",
      warnings,
    };
  }

  const result = await traceStep(
    deps,
    {
      tool_name: "ipc.listCatalog",
      label: "列出知识库清单",
      summary: workspaceId ? `工作区：${workspaceId}` : "全部可见范围",
      result_summary: (value) =>
        `共 ${typeof value.total === "number" ? value.total : 0} 个文件`,
      preview: (value) =>
        (Array.isArray(value.files) ? value.files : [])
          .slice(0, 3)
          .map((file) => file.rel_path)
          .join("\n"),
    },
    () =>
      deps.ipc.listCatalog({
        visible_scopes: scopes,
        ...(workspaceId ? { workspace_id: workspaceId } : {}),
        ...(extension ? { filters: { extension } } : {}),
        limit: 50,
        offset: 0,
      }),
  );
  const rawFiles = Array.isArray(result.files) ? result.files : [];
  const files = rawFiles
    .filter(
      (file) =>
        scopes.includes(file.visibility) &&
        (!extension || file.rel_path.toLowerCase().endsWith("." + extension)) &&
        (!workspaceId || file.workspace_id === workspaceId),
    )
    .sort((a, b) => {
      const timeA = a.source_updated_at ? Date.parse(a.source_updated_at) : 0;
      const timeB = b.source_updated_at ? Date.parse(b.source_updated_at) : 0;
      return (Number.isNaN(timeB) ? 0 : timeB) - (Number.isNaN(timeA) ? 0 : timeA);
    });
  const total =
    files.length === rawFiles.length && typeof result.total === "number"
      ? result.total
      : files.length;

  if (intent === "count") {
    const preview = files
      .slice(0, 5)
      .map((file) => `- ${file.rel_path}`)
      .join("\n");
    return {
      text: redactText(
        `当前可见范围内共有 ${total} 个${extension ? " " + extension.toUpperCase() + " " : ""}文件。${preview.length > 0 ? `\n前 ${Math.min(files.length, 5)} 个：\n${preview}` : ""}`,
      ),
      evidence_ids: [],
      content_version: "direct-query-v1",
      warnings,
    };
  }

  if (intent === "tags") {
    const tag = extractTagQuery(ctx.message);
    if (tag) {
      try {
        const search = await traceStep(
          deps,
          {
            tool_name: "ipc.searchIndex",
            label: "检索知识库",
            summary: `标签：${tag}`,
            result_summary: (value) =>
              `命中 ${Array.isArray(value.hits) ? value.hits.length : 0} 条`,
            preview: (value) =>
              (Array.isArray(value.hits) ? value.hits : [])
                .slice(0, 3)
                .map((evidence) => `[${evidence.evidence_id}] ${evidence.title ?? ""}`)
                .join("\n"),
          },
          () =>
            deps.ipc.searchIndex({
              visible_scopes: scopes,
              ...(workspaceId ? { workspace_id: workspaceId } : {}),
              query: tag,
              mode: "lexical",
              top_k: 20,
            }),
        );
        const matched = (Array.isArray(search.hits) ? search.hits : []).filter(
          (evidence): evidence is Evidence =>
            isEvidenceLike(evidence) &&
            evidence.source_type !== "web" &&
            scopes.includes(evidence.visibility),
        );
        const uniqueDocs = new Map<string, Evidence>();
        for (const evidence of matched) {
          if (!uniqueDocs.has(evidence.doc_id)) uniqueDocs.set(evidence.doc_id, evidence);
        }
        const documents = [...uniqueDocs.values()];
        if (documents.length > 0) {
          warnings.push("TAG_FILTER_USES_LEXICAL_SEARCH");
          const lines = documents.map((evidence) => {
            const relPath =
              typeof evidence.locator?.path === "string" && evidence.locator.path.length > 0
                ? evidence.locator.path
                : evidence.doc_id;
            const title =
              typeof evidence.title === "string" && evidence.title.length > 0
                ? evidence.title
                : "(无标题)";
            return `- [${evidence.doc_id}] ${relPath}（${title}）`;
          });
          const summaries = reviewEvidenceSummaries({
            route: "DIRECT_QUERY",
            claimed_evidence_ids: documents.map((evidence) => evidence.evidence_id),
            collected_evidence: documents,
            visible_scopes: scopes,
          });
          return {
            text: redactText(
              `与「${tag}」相关的资料（按关键词检索，共 ${documents.length} 份）：\n${lines.join("\n")}`,
            ),
            evidence_ids: [],
            ...(summaries.length > 0 ? { evidences: summaries } : {}),
            content_version: "direct-query-v1",
            warnings,
          };
        }
      } catch (error) {
        warnings.push(`TAG_SEARCH_FAILED:${safeLabel(errorCode(error))}`);
      }
    }

    warnings.push("TAG_INDEX_NOT_AVAILABLE");
    const preview = files
      .slice(0, 20)
      .map((file) => `- ${file.rel_path}`)
      .join("\n");
    return {
      text: redactText(
        `未找到可用的标签筛选结果，先返回当前可见范围内的文件清单（共 ${total} 个）：${preview.length > 0 ? `\n${preview}` : ""}`,
      ),
      evidence_ids: [],
      content_version: "direct-query-v1",
      warnings,
    };
  }

  const preview = files
    .slice(0, 20)
    .map(
      (file) =>
        `- ${file.rel_path}（${file.mime}，${file.size_bytes} 字节，状态 ${file.index_state}）`,
    )
    .join("\n");
  return {
    text: redactText(
      `当前可见范围内的文件（共 ${total} 个，显示 ${Math.min(files.length, 20)} 个）：${
        preview.length > 0 ? `\n${preview}` : "\n没有文件记录。"
      }`,
    ),
    evidence_ids: [],
    content_version: "direct-query-v1",
    warnings,
  };
}
