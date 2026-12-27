import { fileClauses } from "@savalet/router";

export type RootTarget = { workspace: string; path: string };
const unquote = (text: string) => text.replace(/^["'\x60「“]|["'\x60」”]$/g, "");

// Resolve explicit destinations only within the selected partition. These
// pairs can veto a write or postpone completion, never create an operation.
export function rootTargets(message: string, outputs: ReadonlySet<string>, roots: readonly {id: string; name: string}[]) {
  const targets: RootTarget[] = [];
  if (!outputs.size || roots.length < 2) return targets;
  const location = (text: string) => {
    const value = text.trim().replace(/^(?:当前|本)分区(?:下|内|中)?的?\s*/, "");
    if (/^(?:每个|各个|所有)(?:根工作区|工作区|根目录)$|^(?:each|all|every) (?:workspace|root)s?$/i.test(value) ||
        (roots.length === 2 && /^(?:两个|这两个)(?:根工作区|工作区|根目录)$|^both (?:workspaces|roots)$/i.test(value))) {
      return roots.map(root => root.id);
    }
    const parts = value.replace(/(?:这?两个)?(?:根工作区|工作区|根目录)$/, "")
      .replace(/^(?:both|each of|all)(?: the)?\s+/i, "").split(/\s*(?:和|与|、|以及|\band\b)\s*/i);
    const ids = new Set<string>();
    for (const part of parts) {
      const name = unquote(part.trim().replace(/^(?:根工作区|工作区|根目录|workspaces?\b|roots?\b|workspace_id\b)\s*[:：=]?\s*/i, ""));
      const matches = roots.filter(root => root.id === name || root.name === name);
      if (!name || matches.length !== 1) return [];
      ids.add(matches[0]!.id);
    }
    return [...ids];
  };
  // Each clause must explicitly place one already identified output.
  // Do not distribute lists of different filenames across all the roots.
  for (const clause of fileClauses(message.slice(0, 4000), "local")) {
    const text = clause.text.trim();
    const before = text.match(/^(?:请|帮我|然后|再|并|分别|只|仅){0,4}在\s*(.{1,256}?)\s*(?:中|里|内|下)?(?:分别|各自|都|各)?(?:创建|新建|生成|写入|修改|修订|更新|编辑|交付|导出|保存)\s*(?:一[份个]\s*)?(?:同名的?(?:文件)?\s*)?(\S+)$/)
      ?? text.match(/^(?:please )?in (.{1,256}) (?:create|write|edit|update|modify|save|generate|patch) (\S+)$/i);
    const after = text.match(/^(?:please )?(?:create|write|edit|update|modify|save|generate|patch) (\S+) in (.{1,256})$/i);
    const where = before?.[1] ?? after?.[2];
    const path = unquote(before?.[2] ?? after?.[1] ?? "").replaceAll("\\", "/");
    if (!where || !outputs.has(path)) continue;
    for (const workspace of location(where)) {
      if (!targets.some(t => t.path === path && t.workspace === workspace)) targets.push({workspace, path});
    }
  }
  return targets;
}
