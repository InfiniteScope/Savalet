import type { CorpusProfile, Evidence, RequestContext, RouteDecision } from "@savalet/contracts";
import { effectiveVisibleScopes, evaluatePolicy, redactText } from "@savalet/policy-core";
import { isDomainScope, buildAgentProfileMarkdown, declinesTaskProfile, formatOwnerPortrait, isCurrentInterest, isLesson, matchesLesson, parseLesson } from "@savalet/profile-user";
import { profileQueryKind } from "@savalet/router";
import type { PromptEnvelope, UsageMeter } from "@savalet/llm-gateway";
import {
  loadOwnerProfileContext,
  profileContext,
  resolveUserProfileScopeFilter,
  resolveWorkspaceScope,
} from "../profile-context.ts";
import { parseModelAnswer, reviewAnswer } from "../review.ts";
import { buildEvidenceSummaries } from "../evidence-summary.ts";
import {
  MARKDOWN_ANSWER_INSTRUCTION,
  MAX_PROMPT_EVIDENCE,
  buildSessionHistoryEnvelopeParts,
  buildSystemRules,
  errorCode,
  evidenceSummary,
  extractiveOutcome,
  formatEvidenceList,
  generateWithTrace,
  isEvidenceLike,
  isRecord,
  safeLabel,
  sanitizeReasoning,
  traceStep,
  uniqueStrings,
  versionFor,
} from "../shared.ts";
import type { CorpusProfileSource, OrchestratorDeps, RouteOutcome } from "../types.ts";

export async function resolveCorpusProfile(
  source: CorpusProfileSource | undefined,
  ctx: RequestContext,
  deps: OrchestratorDeps,
): Promise<CorpusProfile | null> {
  if (source) {
    if (typeof source === "function") {
      return await source(ctx);
    }
    if (isRecord(source) && typeof source.load === "function") {
      return await (source as { load(ctx: RequestContext): Promise<CorpusProfile | null> }).load(
        ctx,
      );
    }
    if (
      isRecord(source) &&
      typeof source.profile_version === "string" &&
      typeof source.summary === "string"
    ) {
      return source as unknown as CorpusProfile;
    }
    return null;
  }

  if (deps.corpusProfileService) {
    const visibleScopes = effectiveVisibleScopes(ctx);
    if (visibleScopes.length === 0) return null;
    let workspaceId =
      typeof ctx.location?.workspace_id === "string" ? ctx.location.workspace_id : "";
    let scope = resolveWorkspaceScope(ctx) ?? visibleScopes[0] ?? "";

    const isPartitionWorkspaceId = workspaceId.startsWith("pt_") || workspaceId === "*";

    // 以编目中工作区文件的真实 visibility 为准（避免 ws_blog_public 被误猜成 ws:blog_public，
    // 以及避免动态注册工作区 ws_<slug>_<hash4> 与 ws:<slug> 名称不完全一致时查出 0 文件）。
    try {
      const listed = await traceStep(
        deps,
        {
          tool_name: "ipc.listCatalog",
          label: "列出知识库清单",
          summary:
            workspaceId.length > 0 && !isPartitionWorkspaceId
              ? `工作区：${workspaceId}`
              : `作用域：${scope}`,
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
            visible_scopes: visibleScopes,
            ...(workspaceId.length > 0 && !isPartitionWorkspaceId
              ? { workspace_id: workspaceId }
              : {}),
            limit: workspaceId.length === 0 || isPartitionWorkspaceId ? 100 : 1,
            offset: 0,
          }),
      );
      const files = Array.isArray(listed.files) ? listed.files : [];
      const firstFile = files[0];
      if (firstFile) {
        if (
          typeof firstFile.visibility === "string" &&
          visibleScopes.includes(firstFile.visibility)
        ) {
          scope = firstFile.visibility;
        }
        if (workspaceId.length === 0) {
          const sameScopeWorkspaces = new Set(
            files
              .filter((file) => file.visibility === scope && typeof file.workspace_id === "string")
              .map((file) => file.workspace_id),
          );
          if (sameScopeWorkspaces.size > 1) {
            workspaceId = `pt_${scope.replace(/[^A-Za-z0-9_-]/g, "_")}`;
          } else if (typeof firstFile.workspace_id === "string") {
            workspaceId = firstFile.workspace_id;
          }
        }
      }
    } catch {
      // 清单不可用时沿用既有 workspaceId 与推断作用域。
    }

    if (workspaceId.length === 0 || scope.length === 0) return null;
    // 若用户未限定单个根目录，或该作用域可能包含同分区多个本机根目录，
    // 只要 workspaceId 是 pt_* 分区标识就按整个分区作用域编译，否则按工作区编译。
    return await traceStep(
      deps,
      {
        tool_name: "corpusProfileService",
        label: "读取目录画像",
        summary: `${workspaceId} · ${scope}`,
        result_summary: (value) => (value ? `画像状态 ${value.state}` : "画像不可用"),
        preview: (value) => (value ? value.summary : ""),
      },
      () => deps.corpusProfileService!.getOrCompile(ctx, workspaceId, scope),
    );
  }
  return null;
}

export async function handleCorpusProfile(
  ctx: RequestContext,
  deps: OrchestratorDeps,
  decision: RouteDecision,
  meter: UsageMeter,
): Promise<RouteOutcome> {
  const scopes = effectiveVisibleScopes(ctx);
  const warnings: string[] = [];
  const profile = await resolveCorpusProfile(deps.corpusProfile, ctx, deps);
  if (!profile) {
    return {
      text: "当前没有可用的目录画像，未调用模型生成回答。",
      evidence_ids: [],
      content_version: "none",
      warnings: ["CORPUS_PROFILE_UNAVAILABLE"],
    };
  }
  if (!scopes.includes(profile.visibility)) {
    return {
      text: "目录画像不属于当前可见范围，已拒绝读取。",
      evidence_ids: [],
      content_version: "none",
      warnings: ["SCOPE_FORBIDDEN"],
    };
  }
  if (profile.state !== "fresh") {
    warnings.push(`CORPUS_PROFILE_${profile.state.toUpperCase()}`);
  }

  const themes = Array.isArray(profile.themes) ? profile.themes : [];
  const styleObservations = Array.isArray(profile.style_observations)
    ? profile.style_observations
    : [];
  const representativeDocIds = uniqueStrings([
    ...(Array.isArray(profile.representative_doc_ids) ? profile.representative_doc_ids : []),
    ...themes.flatMap((theme) =>
      Array.isArray(theme.evidence_doc_ids) ? theme.evidence_doc_ids : [],
    ),
    ...styleObservations.flatMap((observation) =>
      Array.isArray(observation.evidence_doc_ids) ? observation.evidence_doc_ids : [],
    ),
  ]).slice(0, 8);

  const collected = new Map<string, Evidence>();
  for (const docId of representativeDocIds) {
    try {
      const slice = await traceStep(
        deps,
        {
          tool_name: "ipc.sliceDocument",
          label: "精读原文切片",
          summary: `${docId} L1-180`,
          result_summary: (value) => `读取至多 180 行${value.truncated ? "（已截断）" : ""}`,
          preview: (value) => value.evidence?.text ?? "",
        },
        () =>
          deps.ipc.sliceDocument({
            visible_scopes: scopes,
            doc_id: docId,
            start_line: 1,
            end_line: 180,
          }),
      );
      if (
        isEvidenceLike(slice.evidence) &&
        slice.evidence.source_type !== "web" &&
        scopes.includes(slice.evidence.visibility)
      ) {
        collected.set(slice.evidence.evidence_id, slice.evidence);
      }
    } catch {
      warnings.push(`PROFILE_SAMPLE_UNAVAILABLE:${safeLabel(docId)}`);
    }
  }

  const evidences = [...collected.values()].slice(0, MAX_PROMPT_EVIDENCE);
  const summary =
    typeof profile.summary === "string" && profile.summary.length > 0
      ? profile.summary
      : "(画像未提供摘要)";
  if (evidences.length === 0) {
    return {
      text: redactText(`目录画像摘要：${summary}\n\n代表原文抽样不可用，未进行模型归纳。`),
      evidence_ids: [],
      content_version:
        typeof profile.source_snapshot === "string" && profile.source_snapshot.length > 0
          ? profile.source_snapshot
          : "none",
      warnings: uniqueStrings([...warnings, "PROFILE_EVIDENCE_UNVERIFIED"]),
    };
  }
  if (!deps.llm) {
    return {
      ...extractiveOutcome(
        evidences,
        [...warnings, "LLM_GATEWAY_NOT_CONFIGURED"],
        typeof profile.source_snapshot === "string" ? profile.source_snapshot : "none",
        { visible_scopes: scopes, route: "CORPUS_PROFILE" },
      ),
      text: redactText(`目录画像摘要：${summary}\n\n代表原文证据：\n${evidenceSummary(evidences)}`),
    };
  }

  const themeLines = themes.map(
    (theme) =>
      `- ${redactText(theme.name)}（confidence ${theme.confidence}，证据 ${
        Array.isArray(theme.evidence_doc_ids) ? theme.evidence_doc_ids.join(", ") : ""
      }）`,
  );
  const styleLines = styleObservations.map(
    (observation) => `- ${redactText(observation.claim)}`,
  );
  const ownerProfile = await loadOwnerProfileContext(ctx, deps, warnings);
  const { checkpointPrefix, history, attachmentsSuffix } = buildSessionHistoryEnvelopeParts(ctx);
  const envelope: PromptEnvelope = {
    stable_prefix: [
      ...buildSystemRules(ctx.viewer.role, { strict_grounding: ctx.strict_grounding === true }),
      ...ownerProfile.core_prefix,
      "任务：基于目录画像与代表原文回答。把画像当作整体脉络导航，具体论点以代表原文为主并标注 [ev_xxx]，用自然流畅的语言呈现，不必机械分栏罗列。",
      MARKDOWN_ANSWER_INSTRUCTION,
      ...checkpointPrefix,
    ],
    ...(history.length > 0 ? { history } : {}),
    dynamic_suffix: [
      ...attachmentsSuffix,
      ...ownerProfile.domain_suffix,
      `目录画像版本：${redactText(profile.profile_version)}`,
      `画像摘要：${redactText(summary)}`,
      `主题：\n${themeLines.length > 0 ? themeLines.join("\n") : "(无)"}`,
      `风格观察：\n${styleLines.length > 0 ? styleLines.join("\n") : "(无)"}`,
      `代表原文证据：\n${formatEvidenceList(evidences, ctx.message)}`,
      `用户问题：${ctx.message}`,
    ],
  };
  const response = await generateWithTrace(
    deps.llm,
    deps,
    envelope,
    decision.budget,
    meter,
    warnings,
  );
  if (!response) {
    return extractiveOutcome(
      evidences,
      warnings,
      typeof profile.source_snapshot === "string" ? profile.source_snapshot : "none",
      { visible_scopes: scopes, route: "CORPUS_PROFILE" },
    );
  }

  const reasoning = sanitizeReasoning(response.reasoning);
  const parsed = parseModelAnswer(response.text);
  if (parsed.text.trim().length === 0) {
    warnings.push("EMPTY_MODEL_RESPONSE");
    return {
      ...extractiveOutcome(
        evidences,
        warnings,
        typeof profile.source_snapshot === "string" ? profile.source_snapshot : "none",
        { visible_scopes: scopes, route: "CORPUS_PROFILE" },
      ),
      ...(reasoning.length > 0 ? { reasoning } : {}),
    };
  }

  const review = reviewAnswer({
    text: parsed.text,
    route: "CORPUS_PROFILE",
    claimed_evidence_ids: parsed.evidence_ids,
    collected_evidence: evidences,
    visible_scopes: scopes,
  });
  return {
    text: review.text,
    evidence_ids: review.evidence_ids,
    ...(review.evidence_ids.length > 0
      ? {
          evidences: buildEvidenceSummaries(
            evidences,
            review.evidence_ids,
            scopes,
            "CORPUS_PROFILE",
          ),
        }
      : {}),
    ...(reasoning.length > 0 ? { reasoning } : {}),
    content_version:
      typeof profile.source_snapshot === "string" && profile.source_snapshot.length > 0
        ? profile.source_snapshot
        : versionFor(review.evidence_ids, evidences, "none"),
    warnings: uniqueStrings([...warnings, ...review.warnings]),
  };
}

/**
 * 识别显式用户画像查询/导出意图。
 *
 * 与 router 的 DIRECT_QUERY 规则保持同一语义：写入型“记住…”或访客诱导导出不在此列。
 */
export function detectUserProfileIntent(message: unknown): boolean {
  return profileQueryKind(message) !== null;
}

function declinesProfileExport(ctx: RequestContext): boolean {
  if (!declinesTaskProfile(ctx.message)) return false;
  // An explicit request limited to the current workspace may reiterate that
  // another repository must not be included. Other refusals still bind.
  const parts = ctx.message.split(/[，,。.!！?？;；\n]/u).map(s => s.trim()).filter(Boolean);
  const requested = resolveWorkspaceScope(ctx) && parts.some(part =>
    !declinesTaskProfile(part) && /(?:导出|列出|查看|显示).{0,20}(?:工作区|仓库|项目).{0,12}(?:画像|偏好)/u.test(part));
  const refusals = parts.filter(declinesTaskProfile);
  if (!requested || !refusals.length) return true;
  return refusals.some(part =>
    !/^(?:请)?(?:不要|别|不必|不用)(?:带上|带出|包含|包括|附上|混入)[^。！？]{1,28}(?:工作区|仓库|项目)的?(?:画像|偏好)$/u.test(part));
}

/** 主人显式查询/导出 user_profile：零模型结构化直出。 */
export async function handleUserProfileDirectQuery(
  ctx: RequestContext,
  deps: OrchestratorDeps,
): Promise<RouteOutcome> {
  const access = evaluatePolicy(ctx, "profile.user.read", {});
  deps.audit?.record(ctx, "profile.user.read", {}, access);
  if (!access.allowed || ctx.viewer.role !== "owner") {
    return {
      text: "当前请求无权读取或导出用户画像。",
      evidence_ids: [],
      content_version: "none",
      warnings: ["POLICY_DENIED:ACTION_FORBIDDEN"],
    };
  }
  if (declinesProfileExport(ctx)) {
    return {
      text: "本轮未读取或导出你的画像。",
      evidence_ids: [], content_version: "none", warnings: [],
    };
  }
  if (!deps.userProfile) {
    return {
      text: "未配置用户画像服务，无法导出局部偏好。",
      evidence_ids: [],
      content_version: "none",
      warnings: ["USER_PROFILE_UNAVAILABLE"],
    };
  }

  ctx = profileContext(ctx, deps);
  const kind = profileQueryKind(ctx.message);
  const recap = kind === "experience" || kind === "memory" || kind === "interest" || kind === "basis";
  const workspace = resolveWorkspaceScope(ctx);
  const scopeFilter = recap
    ? ["global", ...(workspace?.startsWith("ws:") ? [workspace] : [])]
    : resolveUserProfileScopeFilter(ctx);
  try {
    const exported = await traceStep(
      deps,
      {
        tool_name: "userProfile",
        label: "读取局部画像",
        summary: `作用域：${scopeFilter.join(" + ")}`,
        result_summary: (value) =>
          `偏好 ${Array.isArray(value.entries) ? value.entries.length : 0} 条`,
        preview: (value) =>
          (Array.isArray(value.entries) ? value.entries : [])
            .slice(0, 3)
            .map((entry) => `[${entry.category}] ${entry.key}`)
            .join("\n"),
      },
      () =>
        deps.userProfile!.exportProfile(ctx, {
          scope_filter: scopeFilter,
          all_domains: true,
          include_drafts: false,
          ...(recap ? { omit_markdown: true } : {}),
        }),
    );
    const entries = (Array.isArray(exported.entries) ? exported.entries : []).filter(
      (entry) =>
        entry.user_id === ctx.viewer.user_id &&
        entry.visibility === "owner-private" &&
        entry.status === "active",
    );
    if (kind === "experience") {
      const hits = entries.filter(e => isLesson(e.key) && (e.scope === workspace ||
        (e.scope === "global" && e.key.startsWith("episode_"))) && matchesLesson(e, ctx.message))
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 3);
      return {
        text: hits.length ? hits.map(e => {
          const reason = e.key.startsWith("decision_") && e.value === parseLesson(e.evidence.excerpt)?.value
            ? e.evidence.excerpt : e.value;
          const safe = redactText(reason).replace(/\s+/g, " ").replace(/[\\`*_{}[\]()<>#!|]/g, "\\$&");
          return "- 记录于 " + e.created_at.slice(0, 10) + " · " + safe;
        }).join("\n") : "当前范围内没有匹配的已确认记录。可以选择对应项目，或在用户画像中查看待审建议。",
        evidence_ids: [], content_version: "user_profile:" + exported.exported_at,
        warnings: hits.length ? [] : ["USER_PROFILE_EMPTY"],
      };
    }
    if (recap) {
      const items = entries.filter(entry =>
        (scopeFilter.includes(entry.scope) || isDomainScope(entry.scope)) && isCurrentInterest(entry, deps.now?.()) &&
        (kind !== "interest" || entry.category === "interest"));
      const subject = kind === "interest" ? "兴趣" : "偏好";
      return {
        text: items.length
          ? redactText(formatOwnerPortrait(items, kind, exported.scenario_labels))
          : `当前范围内还没有已确认的${subject}。你可以在用户画像中查看待确认的草稿。`,
        evidence_ids: [],
        content_version: `user_profile:${exported.exported_at}`,
        warnings: items.length ? [] : ["USER_PROFILE_EMPTY"],
      };
    }
    const scopeLabel = scopeFilter.join(" + ");
    const renderedMarkdown =
      typeof exported.markdown_snippet === "string" && exported.markdown_snippet.trim().length > 0
        ? redactText(exported.markdown_snippet.trim())
        : entries.length > 0
          ? redactText(
              buildAgentProfileMarkdown({
                ...exported,
                entries,
              }),
            )
          : "";
    const text =
      !renderedMarkdown.trim()
        ? `用户偏好（作用域：${scopeLabel}）：\n当前作用域下没有已确认的偏好条目。`
        : renderedMarkdown;
    return {
      text,
      evidence_ids: [],
      content_version: `user_profile:${exported.exported_at}`,
      warnings: entries.length === 0 ? ["USER_PROFILE_EMPTY"] : [],
    };
  } catch (error) {
    return {
      text: "读取用户画像失败，未返回任何私人内容。",
      evidence_ids: [],
      content_version: "none",
      warnings: [`USER_PROFILE_ERROR:${safeLabel(errorCode(error))}`],
    };
  }
}
