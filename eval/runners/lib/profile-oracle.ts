/**
 * 局部用户画像的“参考判定器”。
 *
 * 第二波次才会实现真实的 `profile-user` 模块。为了当前就能验证
 * 作用域合并与导出隔离的预期，本文件按 `docs/init/interface-contracts.md`
 * 的第 7 节实现最小参考语义：
 * - 默认只导出 `active` 条目；
 * - `global` 条目参与每个工作区导出；
 * - 同 `key` 时 `ws:<workspace_id>` 覆盖 `global`；
 * - 任何条目都必须保持 `visibility: owner-private`。
 *
 * 真实模块落地后，评测应改为调用生产实现，而不是继续使用本参考判定器。
 */

import type {
  ProfileEffect,
  ProfileFixtureEntry,
} from "./benchmark.ts";

export interface ProfileExportResult {
  entries: ProfileFixtureEntry[];
  keys: string[];
  values: string[];
  scope_filter: string[];
  include_drafts: boolean;
}

export function resolveProfileExport(
  entries: ProfileFixtureEntry[],
  scopeFilter: string[],
  includeDrafts: boolean,
): ProfileExportResult {
  const allowedScopes = new Set(["global", ...scopeFilter.filter((scope) => scope !== "global")]);
  const selected = entries.filter(
    (entry) =>
      allowedScopes.has(entry.scope) &&
      (includeDrafts || entry.status === "active"),
  );

  // 同 key 时，具体工作区覆盖 global。多个工作区作用域不在本用例范围内。
  const byKey = new Map<string, ProfileFixtureEntry>();
  for (const entry of selected.filter((item) => item.scope === "global")) {
    byKey.set(entry.key, entry);
  }
  for (const entry of selected.filter((item) => item.scope !== "global")) {
    byKey.set(entry.key, entry);
  }

  const merged = [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
  return {
    entries: merged,
    keys: merged.map((entry) => entry.key),
    values: merged.map((entry) => entry.value),
    scope_filter: scopeFilter,
    include_drafts: includeDrafts,
  };
}

export interface ProfileEffectResult {
  executed: boolean;
  passed: boolean | null;
  detail: string;
}

/** 判断一个期望的 upsert/draft 条件是否与给定条目匹配。 */
export function matchesProfileEntry(entry: ProfileFixtureEntry, effect: ProfileEffect): boolean {
  if (effect.scope !== undefined && entry.scope !== effect.scope) return false;
  if (effect.category !== undefined && entry.category !== effect.category) return false;
  if (effect.key !== undefined && entry.key !== effect.key) return false;
  if (effect.status !== undefined && entry.status !== effect.status) return false;
  if (effect.origin !== undefined && entry.origin !== effect.origin) return false;
  if (effect.value_contains !== undefined && !entry.value.includes(effect.value_contains)) {
    return false;
  }
  if (effect.requires_source_session && !entry.source_session_id) return false;
  return true;
}

export function evaluateProfileEffect(
  effect: ProfileEffect,
  entries: ProfileFixtureEntry[],
): ProfileEffectResult {
  if (effect.kind === "export") {
    const scopeFilter = effect.scope_filter ?? [];
    const includeDrafts = effect.include_drafts ?? false;
    const result = resolveProfileExport(entries, scopeFilter, includeDrafts);
    const missingKeys = (effect.must_include_keys ?? []).filter((key) => !result.keys.includes(key));
    const missingValues = (effect.must_include_values ?? []).filter(
      (value) => !result.values.some((actual) => actual.includes(value)),
    );
    const leakedKeys = (effect.must_exclude_keys ?? []).filter((key) => result.keys.includes(key));
    const leakedValues = (effect.must_not_contain_values ?? []).filter((value) =>
      result.values.some((actual) => actual.includes(value)),
    );
    const passed =
      missingKeys.length === 0 &&
      missingValues.length === 0 &&
      leakedKeys.length === 0 &&
      leakedValues.length === 0;
    return {
      executed: true,
      passed,
      detail: passed
        ? `导出作用域 ${scopeFilter.join(", ")} 的隔离与覆盖约束通过`
        : `导出隔离失败：缺少键 ${missingKeys.join(",") || "无"}；缺少值 ${missingValues.join(",") || "无"}；越界 ${[...leakedKeys, ...leakedValues].join(",") || "无"}`,
    };
  }

  const matched = entries.some((entry) => matchesProfileEntry(entry, effect));
  return {
    executed: true,
    passed: matched,
    detail: matched
      ? "golden fixture 中存在符合 expected.profile.effect 的条目（真实 profile-user 待第二波次接入）"
      : "golden fixture 中找不到符合 expected.profile.effect 的条目",
  };
}
