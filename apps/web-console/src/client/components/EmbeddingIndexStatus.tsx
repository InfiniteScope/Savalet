import { useEffect, useState } from "react";
import { getEmbeddingStatus } from "../lib/api.ts";
import type { EmbeddingIndexStatus, KnowledgePartitionInfo, PublicEmbeddingConfig } from "../lib/types.ts";
import { RefreshIcon } from "./icons.tsx";
import { SettingHelp } from "./SettingHelp.tsx";

interface Props {
  en: boolean;
  saved: PublicEmbeddingConfig;
  partitions: KnowledgePartitionInfo[];
  onOpenPartition?: ((id: string) => void) | undefined;
}

function groupCounts(counts: EmbeddingIndexStatus["workspaces"], partitions: KnowledgePartitionInfo[]) {
  const byRoot = new Map(partitions.flatMap(p => p.roots.map(root => [root.workspace_id, p] as const)));
  const groups = new Map<string, {
    name: string; partition?: KnowledgePartitionInfo; compatible: number; different: number; unmarked: number;
  }>();
  for (const row of counts) {
    const partition = byRoot.get(row.id);
    const key = partition ? "p:" + partition.id : "w:" + row.id;
    const group = groups.get(key) ?? {
      name: partition?.name ?? row.name, ...(partition ? { partition } : {}),
      compatible: 0, different: 0, unmarked: 0,
    };
    group.compatible += row.compatible;
    group.different += row.different;
    group.unmarked += row.unmarked;
    groups.set(key, group);
  }
  return [...groups.entries()].sort(([, a], [, b]) => (b.different + b.unmarked) - (a.different + a.unmarked));
}

export function EmbeddingStatusCard({ en, saved, partitions, onOpenPartition }: Props) {
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState<EmbeddingIndexStatus | null>(null);
  const [error, setError] = useState<"changed" | "unavailable" | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    setLoading(true);
    void getEmbeddingStatus(controller.signal).then(next => {
      if (controller.signal.aborted) return;
      if (next.updated_at !== saved.updated_at) {
        setStatus(null);
        setError("changed");
        return;
      }
      setStatus(next);
    }).catch(() => {
      if (controller.signal.aborted) return;
      setStatus(null);
      setError("unavailable");
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [saved.updated_at, refresh]);

  const tr = (zh: string, english: string) => en ? english : zh;
  const format = (n: number) => n.toLocaleString(en ? "en" : "zh-CN");
  const disabled = saved.protocol === "disabled";
  const label = disabled ? tr("仅关键词检索", "Keyword search only") : saved.protocol === "local_hash" ? tr("本地哈希", "Local hashing") : saved.model_id;
  const groups = groupCounts(status?.workspaces ?? [], partitions);
  const compatible = groups.reduce((n, [, g]) => n + g.compatible, 0);
  const stale = groups.reduce((n, [, g]) => n + g.different + g.unmarked, 0);
  const applied = status?.applied === true;
  return (
    <section className="v2-mc-card mc-index" aria-label={tr("向量索引状态", "Vector index status")}>
      <div className="v2-mc-card-head">
        <div>
          <div className="v2-mc-card-title">{label}{disabled ? "" : tr(` · ${saved.dimensions} 维`, ` · ${saved.dimensions} dimensions`)}{" "}
            <SettingHelp label={tr("向量服务如何帮助发现工具", "How embeddings help find tools")}>
              {tr("查找工具时，只有已启用且无需密钥的本机向量服务会参与排序。它只接收脱敏后的本轮需求和已授权工具的名称、简介，不接收历史对话。服务不可用时，按名称和关键词查找。",
                "Tool discovery uses embeddings only when an enabled service runs on this device without an API key. It ranks authorized tools using the redacted current request and their names and descriptions. No chat history is sent. If unavailable, search uses names and keywords.")}
            </SettingHelp>
          </div>
          <div className="v2-mc-card-desc" aria-live="polite">
            {loading ? tr("核对运行状态…", "Checking the index…") : error === "changed" ? tr("其他窗口已更改模型，请重新打开设置。", "The model changed in another window. Reopen settings.")
              : error === "unavailable" ? tr("无法核对索引。请检查本地数据服务是否已启动并更新。", "Could not check the index. Check that the local data service is running and up to date.")
              : (status?.applied === false
              ? tr("已保存，数据服务仍在使用原配置。请重启 Savalet 后再重建索引。", "Settings saved. The data service still uses the previous settings. Restart Savalet before rebuilding the index.")
              : !applied ? tr("数据服务尚未确认模型，请重启后再核对。", "The data service has yet to confirm the model. Restart Savalet and check again.")
              : disabled ? tr("不生成向量。已有向量暂停使用，关键词检索可用。", "Keyword search is available. Savalet has stopped generating and using vectors.")
              : !groups.length ? tr("还没有已存向量。已有资料可在知识库的分区详情中重建索引。", "No stored vectors yet. Rebuild the index for existing documents in the library partition details.")
              : tr(`已存 ${format(compatible + stale)} 条向量，${format(compatible)} 条与当前模型匹配。`,
                  `${format(compatible)} of ${format(compatible + stale)} stored vectors match the current model.`))}
          </div>
        </div>
        <div className="mc-index-actions">
          <span className={applied && !loading ? "v2-mc-status ok" : "v2-mc-status"}>
            {loading ? tr("核对中", "Checking") : applied ? tr("已应用", "Applied") : status?.applied === false ? tr("待重启", "Restart needed") : tr("未确认", "Unconfirmed")}
          </span>
          <button type="button" className="ghost-btn" title={tr("刷新索引状态", "Refresh index status")} aria-label={tr("刷新索引状态", "Refresh index status")}
            disabled={loading} onClick={() => setRefresh(n => n + 1)}><RefreshIcon width={15} height={15} /></button>
        </div>
      </div>
      {!loading && applied && status?.recent_health && <div role="status"
        className={status.recent_health === "ok" ? "v2-mc-card-desc" : "v2-mc-banner err"}>
        {status.recent_health === "ok" ? tr("最近一次向量请求成功。", "The latest embedding request succeeded.")
          : status.recent_health === "quota" ? tr("向量服务限流或额度不足，请核对用量，稍后重试。", "Rate or quota limit reached. Check your usage and try later.")
          : status.recent_health === "missing_key" ? tr("缺少向量服务密钥，请补充并测试。", "Add an embedding API key and test the connection.")
          : tr("最近一次向量请求失败，请检查服务和模型设置。", "The last embedding request failed. Check the service and model settings.")}
        {" "}{tr("仅显示近 10 分钟内的记录，刷新不会请求模型。", "Shows the past 10 minutes. Refreshing does not call the model.")}
      </div>}
      {applied && !disabled && groups.length > 0 && (
        <details className="mc-index-details">
          <summary>{stale ? tr(`${format(stale)} 条向量已跳过 · 查看受影响分区`, `Skipped vectors (${format(stale)}) · View affected partitions`) : tr("按分区查看", "View by partition")}</summary>
          {stale > 0 && <p className="v2-mc-hint">
            {tr("跳过旧向量后仍可使用关键词检索。要更新向量，请进入分区，检查向量开关后选择“全量重建索引”。远程模型可能产生费用。", "Keyword search still works for documents with older or incompatible vectors. To update them, open the partition, check that vector indexing is enabled and rebuild the entire index. Remote models may incur charges.")}
          </p>}
          <ul>
            {groups.map(([key, group]) => (
              <li key={key}>
                <div>
                  <strong>{group.name}</strong>
                  <div className="v2-mc-hint">
                    {tr("匹配 ", "Matching ")}{format(group.compatible)}
                    {group.different ? tr(` · 不同模型、权重或维度 ${format(group.different)}`, ` · Different model, weights or dimensions ${format(group.different)}`) : ""}
                    {group.unmarked ? tr(` · 未标记 ${format(group.unmarked)}`, ` · Unmarked ${format(group.unmarked)}`) : ""}
                    {group.partition?.effective_embed_enabled === false ? tr(" · 已关闭向量索引", " · Vector indexing off") :
                      group.partition?.rag_overrides?.embed_enabled === undefined &&
                      group.partition?.roots.some(root => root.embed_enabled === false) ? tr(" · 部分目录仅词法", " · Some folders use keyword search only") : ""}
                  </div>
                </div>
                {group.partition && onOpenPartition && (
                  <button className="ghost-btn" type="button" disabled={loading} aria-label={tr(`查看分区 ${group.name}`, `View partition ${group.name}`)}
                    onClick={() => onOpenPartition(group.partition!.id)}>{tr("查看分区", "View partition")}</button>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
