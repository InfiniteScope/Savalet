import type { LogEntry } from "./types.ts";

// Older endpoints return these notices as text. Only translate known messages.
// Paths, file contents and unrecognized diagnostics must remain verbatim.
const messages = new Map<string, string>([
  ["DSH · 桌面配置", "DSH · Desktop"],
  ["DSH · Headless 配置", "DSH · Headless"],
  ["保留现有 MCP 设置，需要变更时请手动合并。", "Existing MCP settings were kept. Merge changes manually."],
  ["无法读取配置，请检查文件权限。", "Could not read the configuration. Check file permissions."],
  ["无法写入配置，请检查文件权限。", "Could not write the configuration. Check file permissions."],
  ["无法生成变更。", "Could not prepare changes."],
  ["请先启动对应的客户端，完成初次配置后重新扫描。", "Start the client, finish initial setup and scan again."],
  ["配置在预览后已改变。请重新预览，再确认写入。", "Settings have changed since the preview. Preview again before confirming."],
  ["已有不同版本的同名技能，请手动核对，已保留原件。", "A different version of this skill already exists. The original was kept for review."],
  ["仅将未改动的 Savalet 技能改名为备份。", "Only rename the unmodified Savalet skill to keep it as a backup."],
  ["savalet-context · 本地知识检索、偏好与批注操作说明", "savalet-context · Instructions for local search, preferences and annotations"],
  ["检测到 opencode.json 和 opencode.jsonc，请先确认使用哪份配置。", "Both opencode.json and opencode.jsonc exist. Check which configuration is in use."],
  ["新建 IDE 配置会遮蔽 CodeBuddy CLI 旧版配置，请先手动迁移。", "Migrate the old CodeBuddy CLI configuration manually before adding IDE settings."],
  ["ZCode 新建服务会使 ~/.agents/mcp.json 中的其他服务失效，请手动合并。", "Merge manually to keep other services in ~/.agents/mcp.json active in ZCode."],
  ["现有配置不是合法 JSON 对象，已保留原件。", "The existing configuration is an invalid JSON object. The original was kept."],
  ["配置键有歧义，请手动合并。", "Ambiguous configuration keys. Merge manually."],
  ["OpenCode 有两种 MCP 配置，请手动核对。", "OpenCode has two MCP configurations. Review them manually."],
  ["无法无损合并配置，请手动处理。", "Merge the configuration manually to avoid losing settings."],
  ["Codex 配置无法解析为 TOML，已保留原件。", "Could not parse the Codex TOML file. The original was kept."],
  ["Codex 配置已被编辑，请手动移除该服务。", "The Codex configuration was edited. Remove this service manually."],
  ["无法单独修改 Codex 服务，请手动处理。", "This Codex service needs a manual edit."],
  ["DSH 的 Savalet 接入项已改动，已保留。", "The Savalet entry in DSH has changed and was kept."],
  ["DSH 补丁格式或命名冲突，已保留原配置。", "DSH patch format or name conflict. Existing settings were kept."],
  ["已有相同的技能目录，保留原配置。", "This skill folder is already configured. Existing settings were kept."],
  ["已保留自定义技能目录，仅处理 MCP。", "The custom skill folder was kept. Only MCP will change."],
  ["已有自定义技能目录，请手动合并技能。", "A custom skill folder exists. Merge skills manually."],
  ["请提供有效的导出目录。", "Enter a valid export folder."],
  ["请选择独立的普通目录，避开系统目录、根目录、用户主目录和目录链接。", "Choose a separate folder outside system folders. Avoid drive roots, home folders and links."],
  ["导出目录与公开知识库重叠，请选择私人目录。", "This folder overlaps a public collection. Choose a private folder."],
  ["导出路径包含链接或不可访问的目录。", "The export path contains a link or inaccessible folder."],
  ["上下文包包含非法或重复的文件路径。", "The context pack contains invalid or duplicate paths."],
  ["无法读取当前画像，请稍后重试。", "Could not read your profile. Try again later."],
  ["所选分区不可用，请重新选择。", "This collection is unavailable. Choose another."],
  ["服务返回的范围和当前选择不一致，请更新服务并刷新预览。", "The service returned a different scope. Update it and refresh the preview."],
  ["无法校验变更，请更新本机服务再试。", "Unable to verify the changes. Update the local service and retry."],

  // Migration, restore and backup results can also come from an earlier session.
  ["目录或标识与现有分区冲突", "Folder or ID conflicts with an existing collection"],
  ["公开或非个人目录", "Public or shared folder"],
  ["目录不存在、含链接或受保护", "Folder missing, linked or protected"],
  ["与受保护目录重叠", "Overlaps a protected folder"],
  ["目录不可用", "Folder unavailable"],
  ["所选数据已恢复。", "Selected data restored."],
  ["所选数据已迁移。", "Selected data migrated."],
  ["迁移未完成，已恢复操作前的数据。", "Migration failed. Previous data was restored."],
  ["无法完成迁移，请检查数据和剩余磁盘空间。", "Could not migrate data. Check the source and available disk space."],
  ["请至少选择一项数据。", "Select at least one item."],
  ["目录中包含链接或异常文件，请选择原始数据目录。", "This folder contains links or unsupported files. Choose the original data folder."],
  ["请选择本机上的绝对路径。", "Enter an absolute path on this device."],
  ["请选择具体数据目录。", "Choose a specific data folder."],
  ["未找到数据目录。", "Data folder not found."],
  ["文件不存在或超过单次备份上限（128 MB）。", "File missing or larger than the 128 MB backup limit."],
  ["知识库目录记录无效。", "Invalid library folder record."],
  ["备份中有不支持的文件名。", "The backup contains an unsupported file name."],
  ["备份范围无效。", "Invalid backup selection."],
  ["文件超出选择范围。", "A file falls outside the selection."],
  ["备份中有重复文件。", "The backup contains duplicate files."],
  ["数据超过 128 MB，请分批选择备份项目。", "The selection exceeds 128 MB. Back up items in smaller groups."],
  ["文档解析服务和密钥仅保存在当前设备上。", "Document parser settings and keys stay on this device."],
  ["批注库有未完成的写入，请先正常打开并退出原版本。", "Annotations have pending writes. Open and quit the previous version first."],
  ["批注库的写入日志不完整，请先正常打开并退出原版本。", "The annotation write log is incomplete. Open and quit the previous version first."],
  ["当前来源不包含所选内容。", "The source does not contain the selected items."],
  ["数据过多，请分批备份。", "Back up fewer items at a time."],
  ["校验失败，文件可能已修改或损坏。", "Verification failed. The file may be modified or damaged."],
  ["不支持此备份版本。", "Unsupported backup version."],
  ["请选择数据来源。", "Choose a data source."],
  ["这是当前数据目录，请选择旧版数据或备份。", "This is the current data folder. Choose previous data or a backup."],
  ["未找到可迁移的数据。请选择旧版的 .savalet/data 或备份文件夹。", "No data to migrate. Choose a previous .savalet/data folder or a backup."],
  ["请选择来源中可用的项目。", "Select items available in this source."],
  ["不支持的操作。", "Unsupported action."],
  ["请先退出常驻核心，再从独立桌面端操作。", "Quit the background service first, then use the standalone desktop app."],
  ["上次恢复尚未完成，请重新启动。", "Restart to finish the previous restore."],
  ["已有待生效的迁移，请先取消或重启。", "A migration is pending. Cancel it or restart first."],
  ["数据或目录已改变，请重新预览。", "Data or folders have changed. Preview again."],
  ["工作区已变化，请重新预览迁移。", "Workspaces have changed. Preview the migration again."],
  ["无法处理该数据，请检查版本、路径、文件权限和剩余空间。", "Check the data version, path, file permissions and available disk space."],
]);

export function settingsMessage(message: string, en: boolean): string {
  if (!en) return message;
  if (message.endsWith(" 请另选空目录导出。")) return "Unable to safely update the destination. Choose a different empty folder.";
  if (message.startsWith("数据格式有误，无法读取 ")) return message.replace("数据格式有误，无法读取 ", "Invalid data format in ");
  return messages.get(message) ?? message
    .replace(/^无法识别 (.+)，请检查数据版本。$/, "Unrecognized file $1. Check the data version.")
    .replace(/^移除 (\[mcp_servers\.(?:savalet|prefs)\])$/, "Remove $1")
    .replace(/^仅移除 Savalet 管理的 (skill|MCP|preferences) 配置$/gm, "Only remove $1 settings managed by Savalet")
    .replace(/^同名 (savalet|prefs) 服务配置不同，已保留，请手动合并。$/, "The $1 service has different settings. Merge it manually.")
    .replace(/^Codex 中已有自定义 (savalet|prefs) 服务，请手动合并。$/, "Codex already has a custom $1 service. Merge it manually.")
    .replace(/^([A-Za-z_]+) 应为对象，已保留原配置。$/, "Expected an object for $1. The original configuration was kept.");
}

// Translate fixed server event text for display only. The copy action keeps
// the exact diagnostic record, including model IDs, paths and error details.
const logTemplates = new Map<string, [RegExp, string]>([
  ["server_listening", [/^HTTP 服务已监听 (.+)$/, "HTTP server listening at $1"]],
  ["harness_settings_updated", [/^已更新 Agent Harness 个性化运行设置$/, "Updated personalization settings"]],
  ["harness_settings_reset", [/^已恢复 Agent Harness 个性化设置为默认值$/, "Restored default personalization settings"]],
  ["rag_settings_updated", [/^已更新全局 RAG 检索与分块设置$/, "Updated global retrieval and chunking settings"]],
  ["rag_settings_reset", [/^已重置全局 RAG 检索与分块设置为默认值$/, "Restored default retrieval and chunking settings"]],
  ["model_llm_saved", [/^已验证并保存模型 (.+)$/, "Verified and saved model $1"]],
  ["model_llm_deleted", [/^已移除模型 (.+)$/, "Removed model $1"]],
  ["model_rerank_cleared", [/^已清空重排模型配置$/, "Cleared reranker settings"]],
  ["workspace_default_notes_updated", [/^默认笔记产出目录已更新$/, "Updated the default notes folder"]],
  ["workspace_write_policy_updated", [/^工作区写入权限已更新$/, "Updated workspace write permissions"]],
  ["workspace_write_policy_persist_failed", [/^工作区写入权限持久化失败，已回滚$/, "Could not save workspace write permissions. Restored the previous settings."]],
  ["plugin_settings_updated", [/^官方插件设置已更新$/, "Updated built-in plugin settings"]],
  ["plugin_settings_write_failed", [/^插件设置保存失败$/, "Could not save plugin settings"]],
  ["storage_clear_attachments", [/^已清理 (\d+) 个内存临时附件$/, "Temporary attachments cleared · $1"]],
  ["storage_prune_logs", [/^已清理 (\d+) 个历史日志文件$/, "Old log files cleared · $1"]],
  ["context_pack_exported", [/^已导出静态上下文镜像（(\d+) 个文件）$/, "Exported context pack · $1 files"]],
  ["local_agents_installed", [/^已完成一键接入本机 Agent（成功 (\d+) 项，备份 (\d+) 份）$/, "Local client setup · $1 changes, $2 backups"]],
]);

export function logMessage({ source, event, message }: Pick<LogEntry, "source" | "event" | "message">, en: boolean): string {
  if (!en || source !== "server") return message;
  const template = logTemplates.get(event);
  if (template) return message.replace(...template);
  switch (event) {
    case "model_llm_tested":
      return message.replace(/^LLM 连通性测试通过：/, "Connection test passed · ").replace(/^LLM 连通性测试失败：/, "Connection test failed · ");
    case "model_embedding_tested":
      return message.replace(/^Embedding 测试通过：(.+) \((\d+) 维, (\d+)ms\)$/, "Embedding test passed · $1 ($2 dimensions, $3ms)")
        .replace(/^Embedding 测试失败：/, "Embedding test failed · ");
    case "model_embedding_saved":
      return message.replace(/^向量模型 (.+)（(\d+) 维）已保存，已应用$/, "Saved and applied embedding model $1 ($2 dimensions)")
        .replace(/^向量模型 (.+)（(\d+) 维）已保存，数据服务尚未确认，需重启核对$/, "Saved embedding model $1 ($2 dimensions). Restart to verify with the data service.");
    case "model_rerank_tested":
      return message.replace(/^重排模型测试通过：/, "Reranker test passed · ").replace(/^重排模型测试失败：/, "Reranker test failed · ");
    case "model_rerank_saved":
      return message.replace(/^已更新重排模型配置：(.+) \(已启用\)$/, "Reranker enabled · $1")
        .replace(/^已更新重排模型配置：(.+) \(已暂停\)$/, "Reranker paused · $1");
    default:
      return message;
  }
}
