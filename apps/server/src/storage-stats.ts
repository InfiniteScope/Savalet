import { existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { basename, join, resolve } from "node:path";

/**
 * Savalet 自有运行数据目录（`<data_dir>`）磁盘占用统计与安全维护。
 *
 * 安全红线：
 * - 只读统计与安全清理严格限定在 Savalet 自有的 `<data_dir>`（索引库、会话、图谱缓存、日志、配置）与内存临时附件；
 * - 绝不扫描、修改或删除用户挂载的任何本地工作区原文件。
 */

export type StorageCategoryId =
  | "index_db"
  | "sessions"
  | "atlas"
  | "logs"
  | "profiles"
  | "config_telemetry";

export interface StorageCategoryStat {
  id: StorageCategoryId;
  label: string;
  description: string;
  bytes: number;
  file_count: number;
  record_hint: string;
}

export interface StorageOverviewSnapshot {
  computed_at: string;
  total_bytes: number;
  data_dir: string;
  sqlite_path: string;
  config_path: string | null;
  categories: StorageCategoryStat[];
  sessions: {
    total: number;
    active: number;
    archived: number;
    messages_total: number;
  };
  attachments: {
    active_count: number;
    memory_bytes: number;
  };
}

function safeFileBytes(path: string): number {
  try {
    if (!existsSync(path)) return 0;
    const st = statSync(path);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

function sumDirectory(dir: string): { bytes: number; file_count: number } {
  if (!dir || !existsSync(dir)) return { bytes: 0, file_count: 0 };
  let bytes = 0;
  let fileCount = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        const sub = sumDirectory(full);
        bytes += sub.bytes;
        fileCount += sub.file_count;
      } else if (entry.isFile()) {
        bytes += safeFileBytes(full);
        fileCount += 1;
      }
    }
  } catch {
    // ignore
  }
  return { bytes, file_count: fileCount };
}

export function collectStorageOverview(input: {
  data_dir: string;
  sqlite_path: string;
  sessions_dir?: string;
  atlas_dir?: string;
  log_dir?: string | null;
  config_path?: string | null;
  sessions_summary: {
    total: number;
    active: number;
    archived: number;
    messages_total: number;
  };
  attachments_summary: {
    active_count: number;
    memory_bytes: number;
  };
  now?: () => Date;
}): StorageOverviewSnapshot {
  const clock = input.now ?? (() => new Date());
  const dataDir = resolve(input.data_dir);
  const sqlitePath = resolve(input.sqlite_path);

  // 1) SQLite 主库 + WAL + SHM
  const sqliteCandidates = [sqlitePath, `${sqlitePath}-wal`, `${sqlitePath}-shm`];
  let dbBytes = 0;
  let dbFiles = 0;
  for (const candidate of sqliteCandidates) {
    const size = safeFileBytes(candidate);
    if (size > 0) {
      dbBytes += size;
      dbFiles += 1;
    }
  }

  // 2) 会话目录
  const sessionsDir = input.sessions_dir ? resolve(input.sessions_dir) : join(dataDir, "sessions");
  const sessionsStat = sumDirectory(sessionsDir);

  // 3) 知识图谱缓存目录
  const atlasDir = input.atlas_dir ? resolve(input.atlas_dir) : join(dataDir, "knowledge-atlas");
  const atlasStat = sumDirectory(atlasDir);

  // 4) 运行日志目录
  const logDir = input.log_dir ? resolve(input.log_dir) : join(dataDir, "logs");
  const logsStat = sumDirectory(logDir);

  // 5) 双画像文件（user-profile.json & *.profile.json）与其余配置/调用监测 JSON/JSONL
  let profileBytes = 0;
  let profileFiles = 0;
  let configBytes = 0;
  let configFiles = 0;
  if (existsSync(dataDir)) {
    try {
      for (const entry of readdirSync(dataDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const full = resolve(dataDir, entry.name);
        if (sqliteCandidates.includes(full)) continue;
        const size = safeFileBytes(full);
        if (entry.name === "user-profile.json" || entry.name.endsWith(".profile.json")) {
          profileBytes += size;
          profileFiles += 1;
        } else {
          configBytes += size;
          configFiles += 1;
        }
      }
    } catch {
      // ignore
    }
  }

  const categories: StorageCategoryStat[] = [
    {
      id: "index_db",
      label: "SQLite 索引与向量库",
      description: "全文 FTS5 分块、本地稠密向量与双时态目录清单（含 WAL）",
      bytes: dbBytes,
      file_count: dbFiles,
      record_hint: `${dbFiles} 个库文件`,
    },
    {
      id: "sessions",
      label: "历史对话与检查点",
      description: "主人持久化对话全文、压缩检查点与已归档会话",
      bytes: sessionsStat.bytes,
      file_count: sessionsStat.file_count,
      record_hint: `${input.sessions_summary.total} 段对话 · ${input.sessions_summary.messages_total} 条消息`,
    },
    {
      id: "atlas",
      label: "知识图谱缓存",
      description: "多视角径向图谱结构、自定义节点标签与公开分享快照",
      bytes: atlasStat.bytes,
      file_count: atlasStat.file_count,
      record_hint: `${atlasStat.file_count} 个缓存文件`,
    },
    {
      id: "logs",
      label: "运行与诊断日志",
      description: "按天脱敏记录的 JSONL 服务端/守护进程/检索诊断日志",
      bytes: logsStat.bytes,
      file_count: logsStat.file_count,
      record_hint: `${logsStat.file_count} 个日志文件`,
    },
    {
      id: "profiles",
      label: "用户画像与目录画像",
      description: "分域用户偏好条目与各工作区增量编译的目录画像",
      bytes: profileBytes,
      file_count: profileFiles,
      record_hint: `${profileFiles} 份画像文件`,
    },
    {
      id: "config_telemetry",
      label: "模型/RAG 配置与调用监测",
      description: "本地模型注册表、RAG/Harness 个性化设置、分区组织与外部 Agent 遥测",
      bytes: configBytes,
      file_count: configFiles,
      record_hint: `${configFiles} 个数据文件`,
    },
  ];

  const totalBytes = categories.reduce((sum, item) => sum + item.bytes, 0);

  return {
    computed_at: clock().toISOString(),
    total_bytes: totalBytes,
    data_dir: dataDir,
    sqlite_path: sqlitePath,
    config_path: input.config_path ? resolve(input.config_path) : null,
    categories,
    sessions: input.sessions_summary,
    attachments: input.attachments_summary,
  };
}

/** 仅清理 `<log_dir>` 下非当日的历史 `savalet-*.jsonl` 日志文件，绝不触碰活跃日志或其它路径。 */
export function pruneOldLogFiles(
  logDir: string | null | undefined,
  activeLogFile: string | null | undefined,
): { removed_files: number; freed_bytes: number } {
  if (!logDir || !existsSync(logDir)) return { removed_files: 0, freed_bytes: 0 };
  const resolvedDir = resolve(logDir);
  const activeName = activeLogFile ? basename(activeLogFile) : "";
  let removed = 0;
  let freed = 0;
  try {
    for (const entry of readdirSync(resolvedDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (!/^savalet-\d{4}-\d{2}-\d{2}(?:\.\d+)?\.jsonl$/.test(entry.name)) continue;
      if (entry.name === activeName) continue;
      const full = join(resolvedDir, entry.name);
      const size = safeFileBytes(full);
      try {
        unlinkSync(full);
        removed += 1;
        freed += size;
      } catch {
        // ignore locked files
      }
    }
  } catch {
    // ignore
  }
  return { removed_files: removed, freed_bytes: freed };
}
