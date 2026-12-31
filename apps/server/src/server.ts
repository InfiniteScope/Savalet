import { createCoreClient } from "@savalet/contracts";
import { createCoreSessions, type WorkbenchSessions } from "./core-sessions.ts";
import { createSessionQueue } from "./session-queue.ts";
import { createMobileProfile } from "./mobile/profile.ts";
import { createMobilePairing, MobileError } from "./mobile/pairing.ts";
import { relayConfig } from "./mobile/relay-config.ts";
import { createMobileKnowledge } from "./mobile/knowledge.ts";
import { listenHttp } from "@savalet/contracts/listen";
import { spawn } from "node:child_process";
import { checkMcp, type McpCheck } from "./mcp-doctor.ts";
import { OfflineTranslation, isTranslationInput } from "./offline-translation.ts";
import { parseGlossary } from "@savalet/contracts/discovery";
import { Discovery, interestWeights } from "./discovery.ts";
import { readTracking } from "./discovery-tracking.ts";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createAgentLearning } from "./agent-learning.ts";
import { BackgroundTasks } from "./background-tasks.ts";
import { OllamaManager, OllamaRequestError } from "./ollama-manager.ts";
import { profileQueue } from "./profile-scheduler.ts";
import { homedir, platform, release, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { transferRequest } from "./data-transfer.ts";
import { activityBlock, activityFields, activityForFolders, historyStart, needsSourceScope, workspaceActivity } from "./workspace-activity.ts";
import { TransferError } from "./transfer-snapshot.ts";
import {
  isPreviewSensitiveFile, pathsOverlap, realPathOrSelf, resolveNotesDirectory,
  insideTestDirectory, resolveWorkspaceDirectory, workspacePathKey,
} from "./local-directory.ts";
import {
  IpcClientError,
  USER_PROFILE_CATEGORIES,
  type Answer,
  type AtlasViewMode,
  type AuthMethod,
  type AuthSessionState,
  type Evidence,
  type FileRecord,
  type IndexState,
  type InteractionMode,
  type PolicyDecision,
  type PolicyReasonCode,
  type RequestContext,
  type SavaletdClient,
  type ToolCall,
  type ToolResult,
  type UserProfileCategory,
  type UserProfileEntry,
  type UserProfileEntryMeta,
  type WorkspaceRegisterResult,
} from "@savalet/contracts";
import {
  createKnowledgeAtlasService,
  partitionsToAtlasContexts,
  type KnowledgeAtlasService,
} from "@savalet/knowledge-atlas";
import {
  POLICY_VERSION,
  SlidingWindowRateLimiter,
  effectiveVisibleScopes,
  evaluatePolicy,
  redactText,
  type AuditTrail,
} from "@savalet/policy-core";
import {
  LlmGatewayError,
  createMultiProviderGateway,
  createSingleTargetGateway,
  type LlmGateway,
} from "@savalet/llm-gateway";
import {
  exactScalarPatch,
  matchesFileLimit,
  handleRequest,
  isExplicitRememberMessage,
  planWork,
  literalTargets,
  rootTargets,
  namedFileTask,
  invalidateSessionProfileCache,
  type OrchestratorDeps,
} from "@savalet/orchestrator";
import {
  type ConversationProfileSource,
  type KnowledgeProfileSource,
  formatPromptProfileSnapshot,
  excludedFeedback,
  isTemporaryPreference,
  parsePersonalStatement,
  projectStatement,
  normalizeProfileScopeInput,
  UserProfileError,
} from "@savalet/profile-user";
import { representativeFiles } from "@savalet/profile-corpus";
import {
  executeApprovedNoteWrite,
  LOCAL_NOTES_PLUGIN_ID,
  LOCAL_NOTES_TOOL_NAME, LOCAL_PATCH_TOOL,
  parseLocalNoteWriteMode,
} from "@savalet/plugin-local-notes";
import {
  DESKTOP_VERIFIER_PLUGIN_ID, VERIFIER_RUN_TOOL, executeApprovedVerification, type VerifierRunParams,
} from "@savalet/plugin-desktop-verifier";
import {
  executeApprovedNotePatch, executeApprovedMobileRevision,
  RESEARCH_AGENT_PLUGIN_ID,
  RESEARCH_PATCH_TOOL,
  type NotePatchArgs,
  type ResearchAgentServices,
} from "@savalet/plugin-research-agent";
import { localSemanticEndpoint, profileEmbeddingEndpoint, validWeightsRevision } from "@savalet/contracts/embedding";
import { ToolDiscovery, ToolVectorCache } from "@savalet/tool-runtime";
import {
  createContextBriefHttpHandler,
  createMcpHttpHandler,
  type McpHttpAuthContext,
} from "@savalet/app-mcp-server";
import { getWebConsoleAsset } from "@savalet/app-web-console";
import {
  DEFAULT_NOTES_WORKSPACE_ID,
  configuredLlm,
  noteScopeForWorkspace,
  ownerVisibleScopes,
  readOwnerToken,
  workspaceRoot,
  type SavaletAppConfig,
  type WorkspaceConfig,
} from "./config.ts";
import {
  OWNER_USER_ID,
  PUBLIC_GUEST_SCOPE,
  PUBLIC_GUEST_SCOPES,
  activeScopeFor,
  buildGuestContext,
  buildOwnerContext,
  clientIp,
  hashClientKey,
  isDirectLoopback,
  normalizeSessionId,
  readMessage,
  type ChatInputLike,
} from "./context.ts";
import {
  buildSessionCookie,
  clearSessionCookie,
  sessionSigningKey,
  isHttpsRequest,
  isSameOriginStateChange,
  isSameOriginRequest,
  issueSessionCookie,
  readSessionToken,
  verifySessionCookie,
  type OwnerSessionPayload,
} from "./auth.ts";
import { createSessionRevocations } from "./session-revocations.ts";
import {
  ApprovalCapturingRuntime,
  AutoWriteToolRuntime,
  ReadOnlyToolRuntime,
  createDefaultAppServices,
  createAnnotationLookup,
  createPluginRuntime,
  applyOfficialPluginSettings,
  createLlmGateway,
  createModelOverrideGateway,
  createOrchestratorDeps,
  registerWebToolsOnRuntime,
  isPublicWorkspace,
  isWorkspaceOwnerWritable,
  resolveVerifierWorkspace,
  type AppServices,
  type ChatModelOverride,
  type ChatPermissionMode,
  type PluginRuntime,
} from "./runtime.ts";
import {
  attachTerminalStreams, createDesktopBridgeClient, COMPANION_PLUGIN_ID, HARNESS_DOCK_PLUGIN_ID,
  isPtyPreset, isSameOriginDesktopRequest, parseDesktopShellRequest,
  type DesktopBridgeClient,
} from "./desktop-bridge.ts";
import { fetchDesktopDownloads } from "./desktop-downloads.ts";
import {
  createPluginSettingsStore,
  findOfficialPlugin,
  listAdminPlugins,
} from "./plugin-settings.ts";
import { ExtensionStore } from "./extensions/store.ts";
import { ExtensionError } from "./extensions/mcp.ts";
import { pluginCommand, skillCommand, withExtensions } from "./extensions/tools.ts";
import { KnowledgeOrgError, createKnowledgeOrgStore } from "./knowledge-org.ts";
import { createChatFeedbackStore, isChatFeedbackReason, type ChatFeedbackItem } from "./feedback-store.ts";
import {
  ContextPackError,
  compileContextPack,
  writeContextPackToDir,
} from "./context-pack.ts";
import {
  createSavaletLogger,
  type LogLevel,
  type LogSource,
  type SavaletLogger,
} from "./logger.ts";
import {
  COMPACT_THRESHOLD_PRESETS,
  SessionStoreError,
  assertValidSessionId,
  createSessionStore,
  type CompactionCheckpoint,
  type SessionContextStats,
} from "./sessions.ts";
import { createWorkJournal, WorkCheckUnavailable, type WorkRun, type OfficeCorrections } from "./work-journal.ts";
import { WorkConflict } from "./work-files.ts";
import { createApprovalRegistry } from "./approvals.ts";
import { createAgentBridge } from "./agent-bridge.ts";
import { FileFollowUpRuntime, fileBinding, fileFollowUp, isFileContinuation, type FileFollowUp } from "./file-follow-up.ts";
import {
  createAgentTelemetryStore,
  type AgentTelemetryRange,
} from "./telemetry.ts";
import {
  createAttachmentStore,
  formatAttachmentsForPrompt,
  projectPdfAttachments,
  textOnlyAttachments,
  type StoredAttachmentWithText,
} from "./attachments.ts";
import { inspectPdfPage } from "./pdf-reader.ts";
import {
  ModelRegistryError,
  backgroundSlots,
  type BackgroundSlot,
  createModelRegistryStore,
  embeddingRuntime,
  type EmbeddingProtocol,
  type ModelRegistryStore,
} from "./model-registry.ts";
import { createSetupAssistant, SetupError } from "./setup-assistant.ts";
import { SettingsFileChanged } from "./local-state.ts";
import { createBackgroundUsage } from "./background-usage.ts";
import {
  createRagSettingsStore,
  normalizePartitionRagOverrides,
  validParserAddresses,
  type RagSettingsStore,
} from "./rag-settings.ts";
import {
  createHarnessSettingsStore,
  parseHarnessSettingsPatch,
  type HarnessSettingsSection,
  type HarnessSettingsStore,
} from "./harness-settings.ts";
import {
  ANNOTATION_KINDS,
  annotationDrift,
  createAnnotationStore,
  loadDocContentHashMapFromSqlite,
  type AnnotationStore,
} from "@savalet/annotations";
import { formatOutlineMarkdown } from "@savalet/contracts";
import {
  AgentPreviewChanged,
  applyLocalAgentInstall,
  detectLocalAgents,
  scanLocalClients,
  portableAgentSkill,
  previewLocalAgentInstall,
  SUPPORTED_LOCAL_AGENT_IDS,
  type AgentInstallRequest,
  type LocalAgentId,
} from "./agent-installer.ts";
import { createOutlineService } from "./outline-service.ts";
import { collectStorageOverview, pruneOldLogFiles } from "./storage-stats.ts";
import { isLoopbackUrl, rerankEvidences } from "./rerank.ts";

/**
 * 统一 HTTP + SSE 网关。
 *
 * 入口安全规则：
 * - `/api/chat` 与 `/api/chat/stream` 在未通过主人 Token 校验时，永远按
 *   `guest` + `["blog-public"]` 构造身份，请求体里的 viewer/role/scopes 全部忽略；
 * - 主人管理接口同时要求本地回环地址与 `SAVALET_OWNER_TOKEN`；
 * - 公开访客按 IP 走滑动窗口限流，并统计每日 Token 预算。
 */

export const APP_SERVER_NAME = "@savalet/app-server";
export const APP_SERVER_VERSION = "0.3.0";

const CHAT_BODY_LIMIT = 64 * 1024;
const ADMIN_BODY_LIMIT = 512 * 1024;
const SSE_CHUNK_CHARS = 72;
const FOLDER_PICK_TIMEOUT_MS = 120_000;
const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const PROFILE_CATEGORIES: ReadonlySet<string> = new Set<string>(USER_PROFILE_CATEGORIES);
const PROFILE_ENTRY_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

function parseProfileMetaField(
  raw: unknown,
): { ok: true; value: UserProfileEntryMeta | null | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) return { ok: true, value: null };
  if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false };
  const record = raw as Record<string, unknown>;
  const out: UserProfileEntryMeta = {};
  if (record.alias_from !== undefined) {
    if (typeof record.alias_from !== "string") return { ok: false };
    const clean = record.alias_from.trim();
    if (clean.length > 0) out.alias_from = clean.slice(0, 40);
  }
  if (record.alias_to !== undefined) {
    if (typeof record.alias_to !== "string") return { ok: false };
    const clean = record.alias_to.trim();
    if (clean.length > 0) out.alias_to = clean.slice(0, 120);
  }
  if (record.dimension !== undefined) {
    if (typeof record.dimension !== "string") return { ok: false };
    const clean = record.dimension.trim();
    if (clean.length > 0) out.dimension = clean.slice(0, 64);
  }
  return { ok: true, value: Object.keys(out).length > 0 ? out : undefined };
}
const INDEX_STATES: ReadonlySet<string> = new Set([
  "pending",
  "indexed",
  "skipped",
  "failed",
  "deleted",
]);

function workspaceScopeAliases(workspace: WorkspaceConfig): string[] {
  const scopes = new Set<string>([workspace.visibility, `ws:${workspace.id}`]);
  if (workspace.id.startsWith("ws_")) scopes.add(`ws:${workspace.id.slice(3)}`);
  return [...scopes];
}

function workspaceSlug(value: string): string {
  const slug = value
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase()
    .slice(0, 28);
  return slug.length > 0 ? slug : "workspace";
}

function isAbsolutePathLike(value: string): boolean {
  return (
    value.startsWith("/") ||
    value.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.startsWith("file:") ||
    value.startsWith("~")
  );
}

function hasPersistedSessionFiles(sessionsDir: string | undefined): boolean {
  if (!sessionsDir || !existsSync(sessionsDir)) return false;
  try {
    return readdirSync(sessionsDir).some(
      (entry) => entry.endsWith(".json") && entry !== "settings.json" && entry !== "index.json",
    );
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 管理视图只返回相对路径；绝对路径与 file:// 一律剔除。 */
function sanitizeEvidenceForAdmin(evidence: Evidence): Evidence {
  const locator = evidence.locator ?? {};
  const path = typeof locator.path === "string" ? locator.path : null;
  const url = typeof locator.url === "string" ? locator.url : null;
  return {
    ...evidence,
    title: redactText(typeof evidence.title === "string" ? evidence.title : ""),
    text: redactText(typeof evidence.text === "string" ? evidence.text : ""),
    source_id: redactText(typeof evidence.source_id === "string" ? evidence.source_id : ""),
    ...(typeof evidence.heading === "string" ? { heading: redactText(evidence.heading) } : {}),
    ...(typeof evidence.context_before === "string"
      ? { context_before: redactText(evidence.context_before) }
      : {}),
    ...(typeof evidence.context_after === "string"
      ? { context_after: redactText(evidence.context_after) }
      : {}),
    locator: {
      ...(typeof locator.workspace_id === "string" ? { workspace_id: locator.workspace_id } : {}),
      ...(path && !isAbsolutePathLike(path) ? { path } : {}),
      ...(typeof locator.start_line === "number" ? { start_line: locator.start_line } : {}),
      ...(typeof locator.end_line === "number" ? { end_line: locator.end_line } : {}),
      ...(url && !isAbsolutePathLike(url) ? { url } : {}),
    },
  };
}

function serializeWorkspaceYaml(workspace: WorkspaceConfig): string {
  const lines = [
    `  - id: ${JSON.stringify(workspace.id)}`,
    `    name: ${JSON.stringify(workspace.name)}`,
    `    path: ${JSON.stringify(workspace.path)}`,
    `    visibility: ${JSON.stringify(workspace.visibility)}`,
    `    default_depth: ${JSON.stringify(workspace.default_depth)}`,
    `    allow_owner_write: ${workspace.allow_owner_write ? "true" : "false"}`,
  ];
  if (typeof workspace.embed_enabled === "boolean") {
    lines.push(`    embed_enabled: ${workspace.embed_enabled ? "true" : "false"}`);
  }
  if (typeof workspace.embed_default === "boolean") {
    lines.push(`    embed_default: ${workspace.embed_default ? "true" : "false"}`);
  }
  return lines.join("\n");
}

function deduplicateWorkspaces(workspaces: readonly WorkspaceConfig[]): WorkspaceConfig[] {
  const map = new Map<string, WorkspaceConfig>();
  for (const ws of workspaces) {
    map.set(ws.id, ws);
  }
  return [...map.values()];
}

type PersistWorkspacesOutcome = "persisted" | "skipped" | "failed";

/**
 * 原子回写 `workspaces` 段（写临时文件 + rename 替换），保留本地配置文件其余内容；绝不触碰 example 文件。
 * 区分「跳过 example 文件」与「真实落盘 I/O 失败」，以便权限撤销在写盘失败时可靠回滚。
 */
export function persistLocalWorkspacesDetailed(
  filePath: string,
  workspaces: readonly WorkspaceConfig[],
): PersistWorkspacesOutcome {
  if (basename(filePath).toLowerCase().includes("example")) return "skipped";
  const unique = deduplicateWorkspaces(workspaces);
  const body = unique.map(serializeWorkspaceYaml).join("\n");
  const block = unique.length > 0 ? `workspaces:\n${body}\n` : "workspaces: []\n";
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    let nextContent: string;
    if (!existsSync(filePath)) {
      nextContent = block;
    } else {
      const original = readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
      const lines = original.split("\n");
      const start = lines.findIndex((line) => /^workspaces\s*:/.test(line));
      if (start < 0) {
        const suffix = original.endsWith("\n") || original.length === 0 ? "" : "\n";
        nextContent = `${original}${suffix}\n${block}`;
      } else {
        let end = lines.length;
        for (let index = start + 1; index < lines.length; index += 1) {
          const line = lines[index] ?? "";
          if (line.trim().length === 0 || line.trimStart().startsWith("#")) continue;
          if (!/^\s/.test(line)) {
            end = index;
            break;
          }
        }
        const replacement = block.replace(/\n$/, "").split("\n");
        const next = [...lines.slice(0, start), ...replacement, ...lines.slice(end)];
        nextContent = `${next.join("\n").replace(/\n+$/, "")}\n`;
      }
    }
    writeFileSync(tmpPath, nextContent, "utf8");
    renameSync(tmpPath, filePath);
    return "persisted";
  } catch {
    try {
      if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    return "failed";
  }
}

function persistLocalWorkspaces(filePath: string, workspaces: readonly WorkspaceConfig[]): boolean {
  return persistLocalWorkspacesDetailed(filePath, workspaces) === "persisted";
}

function runProcess(
  command: string,
  args: readonly string[],
  timeoutMs: number,
  extraEnv?: Record<string, string | undefined>,
): Promise<{ code: number | null; stdout: string; stderr: string; missing: boolean; timedOut: boolean }> {
  return new Promise((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    const childEnv: NodeJS.ProcessEnv = { ...process.env, ...(extraEnv ?? {}) };
    delete childEnv.SAVALET_DESKTOP_BRIDGE_TOKEN;
    delete childEnv.SAVALET_DESKTOP_BRIDGE_URL;
    delete childEnv.SAVALET_DESKTOP_HOST;
    const child = spawn(command, [...args], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnv,
    });
    const finish = (code: number | null, missing = false): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr, missing, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // 忽略终止失败。
      }
      finish(null);
    }, Math.max(1, timeoutMs));
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      finish(null, error.code === "ENOENT");
    });
    child.on("close", (code) => finish(code));
  });
}

async function pickFolderNatively(
  env: Record<string, string | undefined> = process.env,
  savaletLogger?: SavaletLogger,
): Promise<FolderPickResult> {
  const currentPlatform = platform();
  if (currentPlatform === "win32") {
    // 通过临时 UTF-8 文件传回路径，彻底规避 Windows PowerShell 5.1 的 GBK 控制台编码与重定向句柄异常；
    // 同时移除 .NET Framework 4.8 不存在的 UseDescriptionForTitle 属性，避免静默报错。
    const outFile = join(tmpdir(), `savalet-folder-pick-${randomUUID()}.txt`);
    const script = [
      "$ErrorActionPreference = 'Stop';",
      "Add-Type -AssemblyName System.Windows.Forms;",
      "$owner = New-Object System.Windows.Forms.Form;",
      "$owner.TopMost = $true;",
      "$owner.StartPosition = 'CenterScreen';",
      "$owner.ShowInTaskbar = $false;",
      "$owner.Opacity = 0;",
      "$owner.Width = 1; $owner.Height = 1;",
      "$owner.Show(); $owner.Activate();",
      "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog;",
      "$dialog.Description = '选择要让 Savalet 阅读的本机目录';",
      "$dialog.ShowNewFolderButton = $false;",
      "try {",
      "  if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {",
      "    [System.IO.File]::WriteAllText($env:SAVALET_PICK_OUT, $dialog.SelectedPath, [System.Text.Encoding]::UTF8);",
      "  }",
      "} finally { $owner.Close(); $owner.Dispose(); }",
    ].join(" ");
    try {
      const result = await runProcess(
        "powershell",
        ["-NoProfile", "-STA", "-Command", script],
        FOLDER_PICK_TIMEOUT_MS,
        { SAVALET_PICK_OUT: outFile },
      );
      if (result.missing) {
        savaletLogger?.warn("server", "folder_pick_unavailable", "未找到 powershell，无法打开系统目录选择框");
        return {
          cancelled: false,
          unavailable: true,
          message: "当前环境无法启动 Windows 文件夹选择框",
        };
      }
      if (result.timedOut) {
        savaletLogger?.warn("server", "folder_pick_timeout", "系统文件夹选择框等待超时");
        return { cancelled: false, unavailable: true, message: "文件夹选择超时" };
      }
      let selected = "";
      if (existsSync(outFile)) {
        selected = readFileSync(outFile, "utf8").replace(/^\uFEFF/, "").trim();
      } else if (result.stdout.trim().length > 0) {
        selected = result.stdout.trim();
      }
      if (selected.length > 0) {
        savaletLogger?.info("server", "folder_picked", "已通过系统对话框选择本机目录", {
          selected_name: basename(selected),
        });
        return { cancelled: false, path: selected };
      }
      if ((result.code !== null && result.code !== 0) || result.stderr.trim().length > 0) {
        savaletLogger?.error("server", "folder_pick_failed", "Windows 文件夹选择框执行异常", {
          exit_code: result.code,
          stderr: result.stderr.trim().slice(0, 400),
        });
        return {
          cancelled: false,
          unavailable: true,
          message: "系统文件夹选择框启动异常，请查看「日志」或改用手动粘贴路径",
        };
      }
      savaletLogger?.info("server", "folder_pick_cancelled", "用户取消了系统文件夹选择框");
      return { cancelled: true };
    } finally {
      try {
        rmSync(outFile, { force: true });
      } catch {
        // 忽略临时文件清理失败。
      }
    }
  }

  if (currentPlatform === "darwin") {
    const result = await runProcess(
      "osascript",
      [
        "-e",
        'POSIX path of (choose folder with prompt "选择要加入 Savalet 的本地目录")',
      ],
      FOLDER_PICK_TIMEOUT_MS,
    );
    if (result.missing) {
      return { cancelled: false, unavailable: true, message: "当前环境无法启动文件夹选择框" };
    }
    if (result.timedOut) {
      return { cancelled: false, unavailable: true, message: "文件夹选择超时" };
    }
    const selected = result.stdout.trim();
    if (selected.length > 0) return { cancelled: false, path: selected };
    return { cancelled: true };
  }

  // Linux/其他类 Unix：优先 zenity，其次 kdialog。
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
    return {
      cancelled: false,
      unavailable: true,
      message: "当前无图形界面环境，无法打开文件夹选择框",
    };
  }
  const zenity = await runProcess(
    "zenity",
    ["--file-selection", "--directory", "--title=选择要加入 Savalet 的本地目录"],
    FOLDER_PICK_TIMEOUT_MS,
  );
  if (!zenity.missing) {
    if (zenity.timedOut) {
      return { cancelled: false, unavailable: true, message: "文件夹选择超时" };
    }
    const selected = zenity.stdout.trim();
    if (selected.length > 0) return { cancelled: false, path: selected };
    if (/cannot open display|unable to open display|no display/i.test(zenity.stderr)) {
      return {
        cancelled: false,
        unavailable: true,
        message: "当前无图形界面环境，无法打开文件夹选择框",
      };
    }
    return { cancelled: true };
  }
  const kdialog = await runProcess(
    "kdialog",
    ["--getexistingdirectory", homedir(), "--title", "选择要加入 Savalet 的本地目录"],
    FOLDER_PICK_TIMEOUT_MS,
  );
  if (kdialog.missing) {
    return {
      cancelled: false,
      unavailable: true,
      message: "未找到 zenity 或 kdialog，无法打开文件夹选择框",
    };
  }
  if (kdialog.timedOut) {
    return { cancelled: false, unavailable: true, message: "文件夹选择超时" };
  }
  const selected = kdialog.stdout.trim();
  if (selected.length > 0) return { cancelled: false, path: selected };
  if (/cannot open display|unable to open display|no display/i.test(kdialog.stderr)) {
    return {
      cancelled: false,
      unavailable: true,
      message: "当前无图形界面环境，无法打开文件夹选择框",
    };
  }
  return { cancelled: true };
}

function localConfigPathFor(
  sourcePath: string | null | undefined,
  cwd: string,
  dataDir?: string,
): string {
  if (typeof sourcePath === "string" && sourcePath.length > 0) {
    const name = basename(sourcePath).toLowerCase();
    if (!name.includes("example") && /^savalet\.local\.ya?ml$/.test(name)) {
      return resolve(cwd, sourcePath);
    }
  }
  const resolvedCwd = resolve(cwd);
  const sysTmp = resolve(tmpdir());
  // 安全护栏：在自动化测试上下文中，严禁在未显式指定 config_path/临时 cwd 时静默覆写仓库根目录的真实 config/savalet.local.yaml。
  if (process.env.NODE_TEST_CONTEXT && !insideTestDirectory(resolvedCwd, sysTmp)) {
    const resolvedData = dataDir ? resolve(resolvedCwd, dataDir) : "";
    if (resolvedData && insideTestDirectory(resolvedData, sysTmp)) {
      return join(resolvedData, "savalet.local.yaml");
    }
    return join(sysTmp, `savalet-test-isolated-${process.pid}.local.yaml`);
  }
  return resolve(resolvedCwd, "config", "savalet.local.yaml");
}

const DEFAULT_NOTES_PATH = "./.savalet/workspaces/local-notes";
const QUICK_ATTACH_PATH = "/api/admin/workspaces/quick-attach";
const DEFAULT_NOTES_NAME = "本地笔记库";
const DEFAULT_NOTES_VISIBILITY = "ws:local_notes";
const DEFAULT_NOTES_REQUIRED_MESSAGE =
  "默认笔记产出目录需保持可写状态，如需更换位置请前往「设置 → 存储与数据」。";


function hasProxyHeaders(req: IncomingMessage): boolean {
  return Object.keys(req.headers).some((header) =>
    header === "forwarded" || header === "x-real-ip" || header.startsWith("x-forwarded-"));
}

// A bearer token authenticates the owner, not the device. Local extension
// management and dispatch also require a direct request to the loopback host.
function isLocalExtensionRequest(req: IncomingMessage): boolean {
  return isDirectLoopback(req) && !hasProxyHeaders(req) && isSameOriginRequest(req) &&
    /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(req.headers.host ?? "") &&
    !["via", "cf-connecting-ip", "true-client-ip", "x-original-host"].some(name => Object.hasOwn(req.headers, name));
}


const PREVIEW_IGNORED_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  ".savalet",
  ".ssh",
  ".gnupg",
  ".aws",
  "node_modules",
  "target",
  "dist",
  "build",
  ".next",
  ".nuxt",
  "__pycache__",
  ".venv",
  "venv",
]);


const LARGE_FILE_THRESHOLD_BYTES = 2 * 1024 * 1024;
const DENSE_DATA_LARGE_THRESHOLD_BYTES = 512 * 1024;
const DENSE_DATA_EXTENSIONS = new Set([".xlsx", ".xls", ".csv", ".tsv", ".json", ".jsonl", ".txt", ".log", ".sql"]);
const SKIP_BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".svg",
  ".mp4", ".mov", ".avi", ".mkv", ".mp3", ".wav", ".flac",
  ".zip", ".rar", ".7z", ".tar", ".gz", ".exe", ".dll", ".so", ".dylib", ".bin", ".woff", ".woff2", ".ttf",
]);

interface LargeFilePreviewItem {
  rel_path: string;
  size_bytes: number;
  ext: string;
  estimated_embed_tokens: number;
}

function estimateEmbedTokensForFile(ext: string, sizeBytes: number): number {
  if (SKIP_BINARY_EXTENSIONS.has(ext)) return 0;
  // 表格/纯文本文本密度极高，PDF/DOCX 有压缩或图片开销，按保守经验系数估算。
  if (ext === ".xlsx" || ext === ".xls") {
    // 结合 doc-parser 的 120k 字符抽样上限估算，仍能清楚提示原始体积与向量成本。
    return Math.min(80_000, Math.max(500, Math.round(sizeBytes / 45)));
  }
  if (ext === ".csv" || ext === ".tsv" || ext === ".json" || ext === ".jsonl" || ext === ".txt" || ext === ".md" || ext === ".log") {
    return Math.min(200_000, Math.max(100, Math.round(sizeBytes / 3)));
  }
  if (ext === ".pdf" || ext === ".docx" || ext === ".pptx" || ext === ".epub") {
    return Math.min(120_000, Math.max(400, Math.round(sizeBytes / 25)));
  }
  return Math.min(100_000, Math.max(80, Math.round(sizeBytes / 4)));
}

/**
 * 确认前只读预览目录结构与大文件风险：不写入数据库、不触发索引或画像编译。
 * 有界扫描最多 2000 个可读文件，统计总体积、大文档清单与预计 Embedding Token 消耗。
 */
async function inspectWorkspaceDirectory(dirPath: string): Promise<{
  estimated_files: number;
  count_capped: boolean;
  total_bytes: number;
  estimated_embed_tokens: number;
  large_files: LargeFilePreviewItem[];
  large_files_count: number;
  large_file_threshold_mb: number;
  requires_large_file_confirm: boolean;
  top_entries: string[];
}> {
  const MAX_FILES = 2000;
  const MAX_DEPTH = 6;
  let estimatedFiles = 0;
  let countCapped = false;
  let totalBytes = 0;
  let estimatedEmbedTokens = 0;
  const allLargeFiles: LargeFilePreviewItem[] = [];
  const topEntries: string[] = [];

  const queue: Array<{ dir: string; relPrefix: string; depth: number }> = [
    { dir: dirPath, relPrefix: "", depth: 0 },
  ];
  while (queue.length > 0 && !countCapped) {
    const current = queue.shift()!;
    let entries;
    try {
      entries = await readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (PREVIEW_IGNORED_DIRS.has(entry.name.toLowerCase())) continue;
        if (current.depth === 0 && topEntries.length < 10) {
          topEntries.push(`${entry.name}/`);
        }
        if (current.depth + 1 < MAX_DEPTH) {
          const nextPrefix = current.relPrefix ? `${current.relPrefix}/${entry.name}` : entry.name;
          queue.push({ dir: join(current.dir, entry.name), relPrefix: nextPrefix, depth: current.depth + 1 });
        }
      } else if (entry.isFile()) {
        if (isPreviewSensitiveFile(entry.name)) continue;
        if (entry.name.startsWith("~$") || entry.name.startsWith("._")) continue;
        if (current.depth === 0 && topEntries.length < 10) {
          topEntries.push(entry.name);
        }
        estimatedFiles += 1;
        const absFile = join(current.dir, entry.name);
        let sizeBytes = 0;
        try {
          const info = await lstat(absFile);
          if (!info.isFile()) continue;
          sizeBytes = info.size;
        } catch {
          sizeBytes = 0;
        }
        totalBytes += sizeBytes;
        const dotIdx = entry.name.lastIndexOf(".");
        const ext = dotIdx >= 0 ? entry.name.slice(dotIdx).toLowerCase() : "";
        const estTokens = estimateEmbedTokensForFile(ext, sizeBytes);
        estimatedEmbedTokens += estTokens;

        const isIndexableLarge =
          !SKIP_BINARY_EXTENSIONS.has(ext) &&
          (sizeBytes >= LARGE_FILE_THRESHOLD_BYTES ||
            (DENSE_DATA_EXTENSIONS.has(ext) && sizeBytes >= DENSE_DATA_LARGE_THRESHOLD_BYTES));
        if (isIndexableLarge) {
          const relPath = current.relPrefix ? `${current.relPrefix}/${entry.name}` : entry.name;
          allLargeFiles.push({
            rel_path: relPath,
            size_bytes: sizeBytes,
            ext: ext || "(无扩展名)",
            estimated_embed_tokens: estTokens,
          });
        }

        if (estimatedFiles >= MAX_FILES) {
          countCapped = true;
          break;
        }
      }
    }
  }
  allLargeFiles.sort((a, b) => b.size_bytes - a.size_bytes);
  const largeFilesCount = allLargeFiles.length;
  const requiresConfirm = largeFilesCount > 0 || estimatedEmbedTokens >= 80_000;

  return {
    estimated_files: estimatedFiles,
    count_capped: countCapped,
    total_bytes: totalBytes,
    estimated_embed_tokens: estimatedEmbedTokens,
    large_files: allLargeFiles.slice(0, 15),
    large_files_count: largeFilesCount,
    large_file_threshold_mb: Math.round(LARGE_FILE_THRESHOLD_BYTES / (1024 * 1024)),
    requires_large_file_confirm: requiresConfirm,
    top_entries: topEntries,
  };
}

type ImportEmbeddingPolicy = "skip_large" | "lexical_only" | "embed_all" | "on_demand";

async function resolveImportEmbeddingDepth(
  body: Record<string, unknown>,
  dirPath: string,
): Promise<
  | { ok: true; depth: WorkspaceConfig["default_depth"]; policy: ImportEmbeddingPolicy }
  | { ok: false; status: number; code: string; detail: Record<string, unknown> }> {
  const policy = body.embedding_policy === undefined ? "skip_large"
    : typeof body.embedding_policy === "string" ? body.embedding_policy.trim() : null;
  if (policy !== "lexical_only" && policy !== "embed_all" && policy !== "skip_large" && policy !== "on_demand") {
    return { ok: false, status: 400, code: "INVALID_ARGUMENTS", detail: { field: "embedding_policy" } };
  }

  if (policy === "on_demand") {
    return { ok: true, depth: "catalog-only", policy };
  }
  if (policy === "lexical_only") {
    return { ok: true, depth: "metadata", policy };
  }
  if (policy === "embed_all") {
    const confirmed = body.confirm_large_file_embedding === true;
    const preview = await inspectWorkspaceDirectory(dirPath);
    if (preview.requires_large_file_confirm && !confirmed) {
      return {
        ok: false,
        status: 400,
        code: "LARGE_FILE_CONFIRMATION_REQUIRED",
        detail: {
          message: `目录包含 ${preview.large_files_count} 个超大文档（预计约 ${preview.estimated_embed_tokens} Embedding Tokens），开启全量向量化前必须显式确认`,
          large_files_count: preview.large_files_count,
          estimated_embed_tokens: preview.estimated_embed_tokens,
        },
      };
    }
    return { ok: true, depth: "code-aware", policy };
  }
  // skip_large（默认保护模式）：小/常规文档正常混合向量检索，超大文档在数据面自动仅建 FTS5 词法索引。
  return { ok: true, depth: "deep-index", policy };
}

export type AppRequestHandler = (
  ctx: RequestContext,
  deps: OrchestratorDeps,
) => Promise<Answer>;

export interface FolderPickResult {
  cancelled: boolean;
  path?: string;
  unavailable?: boolean;
  message?: string;
}

export interface SavaletServerOptions {
  config: SavaletAppConfig;
  ipc: SavaletdClient;
  env?: Record<string, string | undefined>;
  cwd?: string;
  llm?: LlmGateway;
  runtime?: PluginRuntime;
  desktop_bridge?: DesktopBridgeClient;
  desktop_downloads_fetch_impl?: typeof fetch;
  services?: AppServices;
  audit?: AuditTrail;
  /** 便于集成测试注入只做协议解析的 handler；默认使用完整 orchestrator。 */
  handler?: AppRequestHandler;
  /** 实际加载的配置文件；只有本地模式且指向 local yaml 时才允许回写。 */
  config_path?: string | null;
  /** 知识库分区/分组持久化文件路径；默认写入 data_dir/knowledge-org.json。 */
  knowledge_org_path?: string;
  /** 知识图谱缓存与人工微调持久化目录；单测必须注入临时目录隔离。 */
  atlas_dir?: string;
  /** 主人会话持久化目录；未传入时仅在内存中保存（便于测试隔离）。 */
  sessions_dir?: string;
  /** Override for the owner chat feedback store, normally in the data directory. */
  chat_feedback_path?: string;
  /** Override for the owner plugin settings file in the data directory. */
  plugin_settings_path?: string;
  /** 外部 Agent 调用监测 JSONL 路径；未传入时仅在内存中保存（便于测试隔离）。 */
  telemetry_path?: string;
  /** 本地模型注册表持久化文件路径（保存多协议提供商与本地密钥）；未传入时仅在内存中保存。 */
  models_path?: string;
  /** 可选注入共享模型注册表实例（供本机一体化启动器与 Embedding 桥共享实时配置）。 */
  model_registry?: ModelRegistryStore;
  /** Tests inject a loopback fixture. Never resolve this from a browser or model provider. */
  ollama_manager?: OllamaManager;
  embedding_health?: import("./embed-bridge.ts").EmbedBridgeServer["recentHealth"];
  /** 本地 RAG 检索/分块/文档解析设置持久化路径；未传入时仅保存在内存中（测试隔离）。 */
  rag_settings_path?: string;
  /** 可选注入共享 RAG 设置实例（供本机一体化启动器与文档解析桥实时共享）。 */
  rag_settings?: RagSettingsStore;
  /** 本地 Agent Harness 个性化运行设置持久化路径；未传入时仅保存在内存中（测试隔离）。 */
  harness_settings_path?: string;
  /** 可选注入共享 Harness 设置实例。 */
  harness_settings?: HarnessSettingsStore;
  /** 独立知识批注层 SQLite 路径（`<data_dir>/annotations.sqlite`）；未传入时使用 `:memory:` 测试隔离。 */
  annotations_db_path?: string;
  /** 可选注入共享批注存储实例。 */
  annotations_store?: AnnotationStore;
  /** 分层文档大纲快模型摘要缓存路径（`<data_dir>/outline-summaries.json`）；未传入时仅内存缓存。 */
  outline_cache_path?: string;
  /** 可选注入本机 Agent 一键接入向导的目标家目录（单测必须注入临时目录隔离）。 */
  agent_home_dir?: string;
  history_host?: (clients: readonly string[]) => void;
  /** 便于测试注入模型探测/调用的 fetch 实现。 */
  model_fetch_impl?: typeof fetch;
  /** 便于测试注入文件夹选择器；默认调用系统原生对话框。 */
  folder_picker?: () => Promise<FolderPickResult>;
  /** 结构化日志实例（支持内存查询与按天 JSONL 落盘）。 */
  savalet_logger?: SavaletLogger;
  now?: () => number;
  logger?: (event: Readonly<Record<string, unknown>>) => void;
}

export interface SavaletServer {
  canSleep(): boolean;
  historyChanged(client: string): void;
  server: Server;
  config: SavaletAppConfig;
  runtime: PluginRuntime;
  rate_limiter: SlidingWindowRateLimiter;
  savalet_logger: SavaletLogger;
  listen(port?: number, host?: string): Promise<AddressInfo>;
  close(): Promise<void>;
  readonly url: string | null;
}

interface GuestBudgetState {
  day: string;
  used: number;
}

function logEvent(
  logger: SavaletServerOptions["logger"],
  event: Record<string, unknown>,
): void {
  if (!logger) return;
  try {
    logger(Object.freeze({ ...event }));
  } catch {
    // 日志失败不得影响请求处理。
  }
}

// ---------- HTTP 基础工具 ----------

function securityHeaders(headers: Record<string, string> = {}): Record<string, string> {
  return {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    ...headers,
  };
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const body = JSON.stringify(payload);
  res.writeHead(
    status,
    securityHeaders({
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(Buffer.byteLength(body, "utf8")),
      "Cache-Control": "no-store",
      ...extraHeaders,
    }),
  );
  res.end(body);
}

function sendFailure(
  res: ServerResponse,
  status: number,
  error: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): void {
  sendJson(res, status, { error, ...extra }, headers);
}

function sendMethodNotAllowed(res: ServerResponse, allow: string): void {
  sendFailure(res, 405, "METHOD_NOT_ALLOWED", { allow }, { Allow: allow });
}

function workCheckFailure(error: unknown, approval = false) {
  if (error instanceof WorkCheckUnavailable) {
    return { status: 503, body: { error: "WORK_CHECK_UNAVAILABLE", cause_code: error.code } };
  }
  return { status: 409, body: { error: approval ? "APPROVAL_MISMATCH" : "WORK_TASK_CONFLICT" } };
}

interface JsonBodyResult {
  ok: boolean;
  status: number;
  value?: Record<string, unknown>;
  error?: string;
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<JsonBodyResult> {
  const contentType = String(req.headers["content-type"] ?? "");
  if (!contentType.toLowerCase().includes("application/json")) {
    return { ok: false, status: 415, error: "UNSUPPORTED_MEDIA_TYPE" };
  }
  const chunks: Buffer[] = [];
  let total = 0;
  let tooLarge = false;
  try {
    for await (const chunk of req) {
      if (tooLarge) continue;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        continue;
      }
      chunks.push(buffer);
    }
  } catch {
    return { ok: false, status: 400, error: "INVALID_BODY" };
  }
  if (tooLarge) return { ok: false, status: 413, error: "PAYLOAD_TOO_LARGE" };
  if (total === 0) return { ok: false, status: 400, error: "EMPTY_BODY" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return { ok: false, status: 400, error: "INVALID_JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: "INVALID_JSON" };
  }
  return { ok: true, status: 200, value: parsed as Record<string, unknown> };
}

function parseBearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(\S+)$/.exec(header.trim());
  return match?.[1] ?? null;
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufferA = Buffer.from(a, "utf8");
  const bufferB = Buffer.from(b, "utf8");
  if (bufferA.length !== bufferB.length) {
    // 仍执行一次比较，避免长度差异之外再放大时序信号。
    timingSafeEqual(bufferA, bufferA);
    return false;
  }
  return timingSafeEqual(bufferA, bufferB);
}

// ---------- 画像与审计辅助 ----------

function policyReason(value: string): PolicyReasonCode {
  switch (value) {
    case "ALLOWED":
    case "AUTH_REQUIRED":
    case "SCOPE_FORBIDDEN":
    case "ACTION_FORBIDDEN":
    case "PATH_FORBIDDEN":
    case "PATH_NOT_FOUND":
    case "RATE_LIMITED":
    case "APPROVAL_REQUIRED":
    case "POLICY_ERROR":
      return value;
    case "CONFIRMATION_REQUIRED":
      return "AUTH_REQUIRED";
    case "TARGET_EXISTS":
    case "WORKSPACE_UNAVAILABLE":
    case "WRITE_FAILED":
    case "INVALID_ARGUMENTS":
    default:
      return "POLICY_ERROR";
  }
}

function decisionOf(allowed: boolean, reason: PolicyReasonCode): PolicyDecision {
  return { allowed, reason_code: reason, policy_version: POLICY_VERSION };
}

/**
 * 创建可测试的 HTTP 服务实例。调用方必须显式传入配置与 IPC 客户端。
 */
export async function createSavaletServer(
  options: SavaletServerOptions,
): Promise<SavaletServer> {
  const config = options.config;
  const env = options.env ?? process.env;
  const deployment = config.deployment;
  const desktopBridge = options.desktop_bridge ?? createDesktopBridgeClient(env);
  const isDesktopHost = deployment.mode === "local" && desktopBridge !== null;
  const launchId = env.SAVALET_DESKTOP_INSTANCE_ID;
  const desktopInstanceId =
    isDesktopHost && launchId && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(launchId)
      ? launchId
      : undefined;
  const now = options.now ?? Date.now;
  const clock = () => new Date(now());
  const cwd = options.cwd ?? process.cwd();
  const resolvedDataDir = resolve(cwd, config.storage.data_dir);
  let mcpCheck: Promise<McpCheck> | undefined;
  const pluginSettings = createPluginSettingsStore({
    data_dir: resolvedDataDir,
    ...(options.plugin_settings_path ? { storage_path: options.plugin_settings_path } : {}),
    now: clock,
  });
  const ownedAnnotationStore = !options.annotations_store;
  const annotationStore: AnnotationStore =
    options.annotations_store ??
    createAnnotationStore({
      db_path: options.annotations_db_path ?? ":memory:",
      now: clock,
    });
  const researchServices = {
    resolve_workspace(workspaceId) {
      const workspace = config.workspaces.find((item) => item.id === workspaceId);
      const scope = noteScopeForWorkspace(config, workspaceId);
      if (!workspace || !scope || !isWorkspaceOwnerWritable(workspace)) return undefined;
      return { root: workspaceRoot(workspace, cwd), scope, visibility: workspace.visibility };
    },
    annotations_store(input) {
      return annotationStore.propose(input, { origin: "agent_draft", auto_approve: false });
    },
  } satisfies ResearchAgentServices;
  const runtime =
    options.runtime ??
    (await createPluginRuntime(config, options.ipc, {
      cwd,
      retrieval: () => ragSettings.resolveRetrieval(),
      desktop_host: isDesktopHost,
      ...(options.audit ? { audit: options.audit } : {}),
      now: clock,
      plugin_settings: pluginSettings,
      services: researchServices,
    }));
  if (options.runtime) await applyOfficialPluginSettings(runtime.plugin_host, config, pluginSettings, isDesktopHost);
  const activeAudit = options.audit ?? runtime.audit;
  const modelRegistry =
    options.model_registry ??
    createModelRegistryStore({
      config,
      env,
      now,
      ...(options.models_path ? { file_path: options.models_path } : {}),
      ...(options.model_fetch_impl ? { fetch_impl: options.model_fetch_impl } : {}),
    });
  // 当未由单测显式注入 mock llm 时，使用动态 MultiProviderGateway 实时接入本地模型注册表
  // （支持 OpenAI / Anthropic / Gemini 跨协议双档路由与即时热切换）。
  const dynamicLlm = createMultiProviderGateway({
    resolveTarget: (tier) => modelRegistry.resolveLlmTarget(tier),
  });
  const llm =
    options.llm ??
    (modelRegistry.getRoutingSummary().configured ? dynamicLlm : createLlmGateway(config, env));
  const backgroundUsage = createBackgroundUsage(now);
  function backgroundGateway(slot: BackgroundSlot): LlmGateway | undefined {
    const selected = modelRegistry.resolveBackgroundTarget(slot);
    // A missing or retargeted explicit binding must not fall back to a different service.
    if (selected === null) return undefined;
    const service = selected ? createSingleTargetGateway(selected) :
      options.llm ?? (modelRegistry.getRoutingSummary().configured ? dynamicLlm : llm);
    return service && backgroundUsage.wrap(service, tier => {
      const target = selected ?? modelRegistry.resolveLlmTarget(tier);
      return !!target && localHistoryModel(new URL(target.baseUrl), target.model);
    });
  }
  function backgroundDelegate(slot: BackgroundSlot): LlmGateway {
    return {
      generate(envelope, budget, settings) {
        const gateway = backgroundGateway(slot);
        if (!gateway) throw new LlmGatewayError("CONFIG_ERROR", "尚未配置可用模型");
        // The user profile, corpus and atlas services all return structured objects.
        return gateway.generate(envelope, budget, { local_qwen_output: "json_object", ...settings });
      },
    };
  }
  const compressionGateway = () => {
    const gateway = backgroundGateway("summary_model_id");
    return gateway ? { llm: gateway } : {};
  };
  const isNodeTest = Boolean(process.env.NODE_TEST_CONTEXT);
  const sysTmp = resolve(tmpdir());
  const feedbackStore = createChatFeedbackStore({
    data_dir: resolvedDataDir, storage_path: options.chat_feedback_path, now: clock,
  });
  const isIsolatedTestDataDir = isNodeTest && !insideTestDirectory(resolvedDataDir, sysTmp);
  const background = new BackgroundTasks(options.ipc, now);
  const ollamaManager = deployment.mode === "local"
    ? options.ollama_manager ?? (isNodeTest ? undefined : new OllamaManager()) : undefined;
  const toolVectors = new ToolVectorCache();
  const extensions = deployment.mode === "local" && !isIsolatedTestDataDir
    ? new ExtensionStore(resolvedDataDir, { home: options.agent_home_dir, env }) : undefined;
  const offline = deployment.mode === "local" && !isIsolatedTestDataDir
    ? new OfflineTranslation(resolvedDataDir, config.web_tools, { background }) : undefined;
  let discovery: Discovery | undefined;
  if (deployment.mode === "local") {
    try {
      discovery = new Discovery(config.web_tools, isIsolatedTestDataDir ? undefined : join(resolvedDataDir, "discovery.json"),
        undefined, undefined, background);
    } catch {
      console.warn("[discovery] Cannot load discovery.json, keeping original data");
    }
  }
  const localConfigPath = localConfigPathFor(options.config_path, cwd, config.storage.data_dir);
  const explicitKnowledgeOrgPath =
    options.knowledge_org_path ??
    (typeof env.SAVALET_KNOWLEDGE_ORG_PATH === "string" &&
    env.SAVALET_KNOWLEDGE_ORG_PATH.length > 0
      ? resolve(cwd, env.SAVALET_KNOWLEDGE_ORG_PATH)
      : undefined);
  // 安全护栏：在自动化测试上下文中，未显式指定 knowledge_org_path 且 data_dir 不在系统临时目录时，
  // 强制退回纯内存模式，严禁读取或覆盖仓库根目录的真实 `.savalet/data/knowledge-org.json`！
  const knowledgeOrgPath =
    explicitKnowledgeOrgPath ??
    (isIsolatedTestDataDir ? "" : join(resolvedDataDir, "knowledge-org.json"));
  const knowledgeOrg = createKnowledgeOrgStore({
    ...(knowledgeOrgPath ? { file_path: knowledgeOrgPath, persist: true } : { persist: false }),
    now: clock,
  });
  knowledgeOrg.syncWithWorkspaces(config.workspaces);
  const ragSettings =
    options.rag_settings ??
    createRagSettingsStore({
      config,
      env,
      now,
      ...(options.rag_settings_path ? { file_path: options.rag_settings_path } : {}),
    });

  // Only call a partition lexical-only when every targeted directory has opted out.
  function retrievalOverrides(
    partition: ReturnType<typeof knowledgeOrg.findPartition>,
    workspaceId?: string,
  ) {
    const overrides = partition?.rag_overrides;
    if (overrides?.embed_enabled !== undefined) return overrides;
    const roots = workspaceId ? [workspaceId] : partition?.roots.map(r => r.workspace_id) ?? [];
    if (!roots.length) return overrides;
    const ids = new Set(roots);
    const enabled = config.workspaces.some(ws => ids.has(ws.id) && ws.embed_enabled !== false);
    return enabled ? overrides : { ...overrides, embed_enabled: false };
  }

  let savingEmbedding = false;
  async function syncIndexConfigure(): Promise<boolean> {
    if (typeof options.ipc.configureIndex !== "function") return false;
    try {
      knowledgeOrg.syncWithWorkspaces(config.workspaces);
      const { partitions } = knowledgeOrg.list();
      const params = ragSettings.buildIndexConfigureParams(config.workspaces, partitions);
      const result = await options.ipc.configureIndex(params);
      return result.ok && result.applied_workspaces === (params.workspace_overrides?.length ?? 0);
    } catch {
      return false;
    }
  }
  await syncIndexConfigure();

  const createRerankExecutor = () => {
    const target = modelRegistry.getActiveRerankTarget();
    if (!target || !target.enabled) return undefined;
    return async (input: {
      query: string;
      hits: readonly Evidence[];
      top_k: number;
      enabled: boolean;
    }) =>
      rerankEvidences({
        target,
        query: input.query,
        hits: input.hits,
        top_k: input.top_k,
        enabled: input.enabled,
        ...(options.model_fetch_impl ? { fetch_impl: options.model_fetch_impl } : {}),
      });
  };
  const savaletLogger =
    options.savalet_logger ??
    createSavaletLogger({
      persist: false,
      now: clock,
    });
  const sessionOptions = {
    ...(options.sessions_dir ? { sessions_dir: options.sessions_dir, persist: true } : { persist: false }),
    compaction: config.context_compaction,
    now: clock,
    logger: savaletLogger,
  };
  const sessionStore: WorkbenchSessions = env.SAVALET_CORE_ATTACHED === "1"
    ? await createCoreSessions(sessionOptions, createCoreClient(config.ipc.endpoint, env.SAVALET_IPC_TOKEN ?? ""))
    : createSessionStore(sessionOptions);
  const sessionTurns = createSessionQueue();
  const deletingSessions = new Set<string>();
  function clearMissingDefaultPartition(): void {
    const { default_partition_id } = sessionStore.getSettings();
    if (default_partition_id && !knowledgeOrg.findPartition(default_partition_id)) {
      sessionStore.updateSettings({ default_partition_id: null });
    }
  }
  clearMissingDefaultPartition();
  const hasPersistedHarnessFile =
    Boolean(options.harness_settings_path) && existsSync(options.harness_settings_path!);
  const harnessSettings =
    options.harness_settings ??
    createHarnessSettingsStore({
      ...(options.harness_settings_path ? { file_path: options.harness_settings_path } : {}),
      ...(!hasPersistedHarnessFile
        ? {
            assume_getting_started_seen:
              hasPersistedSessionFiles(options.sessions_dir) ||
              (Boolean(options.models_path) && existsSync(options.models_path!)),
          }
        : {}),
      now: clock,
    });
  sessionStore.updateSettings({
    min_tail_turns: harnessSettings.getSnapshot().orchestration.compaction_tail_turns,
  });
  const telemetryStore = createAgentTelemetryStore({
    ...(options.telemetry_path ? { file_path: options.telemetry_path } : {}),
    now,
  });
  const attachmentStore = createAttachmentStore({
    parser_config: config.document_parser,
    env,
    now,
  });
  const resolvedSqlitePath = resolve(cwd, config.storage.sqlite_path);
  const resolvedOutlineCachePath =
    options.outline_cache_path ??
    (isNodeTest ? undefined : join(resolvedDataDir, "outline-summaries.json"));
  const outlineService = createOutlineService({
    ipc: options.ipc,
    sqlite_path: resolvedSqlitePath,
    ...(resolvedOutlineCachePath ? { cache_path: resolvedOutlineCachePath } : {}),
    get_llm: () => backgroundGateway("summary_model_id"),
    get_model_label: () => modelRegistry.resolveBackgroundTarget("summary_model_id")?.model ??
      modelRegistry.resolveLlmTarget("fast")?.model ?? config.llm.fast_model,
    now: clock,
  });
  const folderPicker =
    options.folder_picker ?? (() => pickFolderNatively(env, savaletLogger));

  const DOMAIN_SCOPE_RE = /^domain:[a-z0-9_-]{2,40}$/;
  let learningEpoch = 0;
  let folderEpoch = 0;
  function originalScope(id: string) {
    const workspace = config.workspaces.find(ws => ws.id === id);
    if (!workspace || deployment.mode !== "local" || workspace.visibility.startsWith("blog-public") ||
        !ownerVisibleScopes(config).includes(workspace.visibility)) return;
    return { workspace_id: id, visible_scopes: [workspace.visibility] };
  }

  async function verifyAttachmentSource(item: Pick<StoredAttachmentWithText, "workspace_source">) {
    const source = item.workspace_source;
    if (!source) return true;
    const scope = originalScope(source.workspace_id);
    const epoch = folderEpoch;
    if (!scope || !options.ipc.readOriginal) return false;
    try {
      const result = await options.ipc.readOriginal({
        ...scope, doc_id: source.doc_id, verify_hash: source.content_hash,
      });
      return epoch === folderEpoch && result.file.content_hash === source.content_hash &&
        result.file.doc_id === source.doc_id && result.file.workspace_id === scope.workspace_id &&
        originalScope(source.workspace_id)?.visible_scopes.includes(result.file.visibility) === true;
    } catch { return false; }
  }
  let pendingExtractions = 0;
  let profileSyncInFlight: Promise<{
    created: UserProfileEntry[];
    entries: UserProfileEntry[];
    scanned_workspaces: number;
    scanned_files: number;
    scanned_sessions: number;
    mode: "programmatic" | "hybrid";
  }> | null = null;
  let lastAutoProfileSyncAt = 0;
  let serverClosed = false;
  const mobile = createMobilePairing(() => {
    // Resolve exactly one recipient per send. Never delegate to automatic
    // failover, desktop sessions or the tool-enabled owner request pipeline.
    const selected = modelRegistry.resolveLlmTarget("main");
    const fallback = !selected && !modelRegistry.getRoutingSummary().configured ? configuredLlm(config, env) : null;
    const target = selected ?? (fallback && {
      protocol: "openai" as const, model: fallback.mainModel, baseUrl: fallback.baseUrl, apiKey: fallback.apiKey,
    });
    if (!target) return;
    try {
      const url = new URL(target.baseUrl);
      const label = target.model + " · " + url.host;
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        label.length > 512 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(label)) return;
      return {
        id: createHash("sha256").update(JSON.stringify(target)).digest("hex"),
        label, audit: activeAudit, get gateway() { return createSingleTargetGateway(target); },
      };
    } catch { return; }
  }, deployment.mode === "local" ? relayConfig(
    // Installed shells discard inherited SAVALET_* overrides. Keep the
    // relay credential outside exports, workspace settings and the UI.
    env.SAVALET_PACKAGED_ROOT && env.SAVALET_HOME
      ? join(env.SAVALET_HOME, "config", "mobile-relay.json")
      : env.SAVALET_MOBILE_RELAY_CONFIG,
  ) : undefined, createMobileKnowledge(options.ipc, () => {
    if (deployment.mode !== "local") return [];
    // Same scope gate as originalScope, computed once per request for all folders.
    const visible = new Set(ownerVisibleScopes(config));
    return config.workspaces.filter(ws => !ws.visibility.startsWith("blog-public") && visible.has(ws.visibility));
  }, () => folderEpoch,
    () => config.document_parser), {
    ...(deployment.mode === "local" && config.local_admin.enabled && !isIsolatedTestDataDir &&
      { dataDir: resolvedDataDir }),
    ...(discovery && { digest: () => discovery!.mobileDigest() }),
    profile: createMobileProfile(() => services.profile_user),
    async write({ workspace, path, text, update, valid }) {
      // This callback is reachable only from the local owner approval endpoint.
      const id = workspace.id;
      const scope = noteScopeForWorkspace(config, id);
      const original = originalScope(id);
      const epoch = folderEpoch;
      const enabled = () => valid() && folderEpoch === epoch && !!originalScope(id) &&
        !!workspace.allow_owner_write && runtime.plugin_host.isEnabled(LOCAL_NOTES_PLUGIN_ID);
      if (!enabled() || !scope || !original) return "failed";
      const ctx = ownerContext({ workspace_id: id }, "");
      const args = { workspace_id: id, scope, rel_path: path, confirmed_by: ctx.viewer.user_id };
      if (update) {
        const source = await options.ipc.readOriginal?.({ ...original, doc_id: update.docId });
        if (!source?.bytes_base64 || source.file.workspace_id !== id || source.file.doc_id !== update.docId ||
            source.file.rel_path !== path || source.file.content_hash !== update.version || !enabled()) return "conflict";
        const bytes = Buffer.from(source.bytes_base64, "base64");
        if (bytes.length > 32768) return "failed";
        const patch = await executeApprovedMobileRevision(ctx, options.ipc, {
          ...args, target_text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
          replacement_text: text, expected_sha256: createHash("sha256").update(bytes).digest("hex"),
        }, {
          deployment_mode: deployment.mode, resolve_workspace: researchServices.resolve_workspace,
          still_enabled: enabled, now: clock,
        });
        activeAudit.record(ctx, "note.write", { scope, rel_path: path },
          decisionOf(patch.audit.allowed, policyReason(patch.reason_code)));
        if (patch.status === "success") return "saved";
        return ["TARGET_NOT_FOUND", "TARGET_AMBIGUOUS", "TARGET_CHANGED"].includes(patch.reason_code) ? "conflict" : "failed";
      }
      const result = await executeApprovedNoteWrite(ctx, options.ipc, {
        ...args, content: text, mode: "create", confirmed_at: clock().toISOString(),
      }, {
        workspace_root: workspaceRoot(workspace, options.cwd), workspace_visibility: workspace.visibility,
        forbidden_workspace_ids: config.workspaces.filter(w => w.visibility.startsWith("blog-public")).map(w => w.id),
        still_enabled: enabled, now: clock,
        audit: entry => activeAudit.record(ctx, "note.write", { scope, rel_path: entry.rel_path },
          decisionOf(entry.allowed, policyReason(entry.reason_code))),
      });
      return result.status === "success" ? "saved" : "failed";
    },
  });
  const profileJobs = new Set<Promise<unknown>>();

  function trackProfileJob(job: Promise<unknown>): void {
    profileJobs.add(job);
    const finish = () => { profileJobs.delete(job); };
    void job.then(finish, finish);
  }

  function scheduleCorpusProfile(ctx: RequestContext, id: string, scope: string): boolean {
    if (serverClosed || !services.corpus_profile) return false;
    trackProfileJob(services.corpus_profile.getOrCompile(ctx, id, scope));
    return true;
  }

  async function drainProfileJobs(): Promise<void> {
    if (!profileJobs.size) return;
    // Give local cache writes time to finish without holding shutdown open on a remote model.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>(resolve => { timer = setTimeout(resolve, 1500); });
    try {
      await Promise.race([Promise.allSettled(profileJobs), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function recentProfileConversations(status?: Awaited<ReturnType<typeof folderActivity>>): Promise<ConversationProfileSource[]> {
    const conversations: ConversationProfileSource[] = [];
    try {
      const blocked = blockedFolders(status ?? await folderActivity());
      for (const session of await sessionStore.recentSessions(30)) {
        if (session.messages.length === 0) continue;
        if (blocked.size && (session.cached_sources
          ? [...session.cached_sources].some(id => !id || blocked.has(id))
          : historyStart(session.messages, blocked))) continue;
        conversations.push({
          session_id: session.session_id,
          title: session.messages.some(msg => msg.exclude_from_profile) ? "" : session.title,
          partition_id: session.partition_id,
          updated_at: session.updated_at,
          turns: session.messages.slice(-24).filter(msg => !msg.exclude_from_profile &&
            !(msg.role === "user" && msg.text.length > 1200 && excludedFeedback(msg.text))).map((msg) => ({
            role: msg.role,
            text: msg.text.slice(0, 1200),
            created_at: msg.created_at,
            ...(msg.evidence_refs && msg.evidence_refs.length > 0
              ? { evidence_refs: msg.evidence_refs }
              : {}),
            ...(msg.route ? { route: msg.route } : {}),
          })),
        });
      }
    } catch {
      // 会话读取失败不阻断知识库归纳。
    }

    return conversations;
  }

  async function runProfileSynthesis(
    synthMode: "programmatic" | "hybrid" = "programmatic",
    trigger: "manual" | "auto" = "manual",
    conversationsOnly = false,
  ): Promise<{
    created: UserProfileEntry[];
    entries: UserProfileEntry[];
    scanned_workspaces: number;
    scanned_files: number;
    scanned_sessions: number;
    mode: "programmatic" | "hybrid";
  }> {
    const service = services.profile_user;
    const ctx = ownerContext({}, "");
    if (!service || typeof service.synthesizeFromKnowledge !== "function") {
      return {
        created: [],
        entries: trigger === "manual" && service ? await service.listEntries(ctx) : [],
        scanned_workspaces: 0,
        scanned_files: 0,
        scanned_sessions: 0,
        mode: synthMode,
      };
    }
    if (!conversationsOnly && trigger === "auto" && profileSyncInFlight) {
      return profileSyncInFlight;
    }

    const epoch = learningEpoch;
    const catalogEpoch = folderEpoch;
    const work = background.run("profile", async () => {
      const activity = await folderActivity();
      const privateWorkspaces = conversationsOnly ? [] : config.workspaces.filter(
        (ws) =>
          !activityBlock(activity, ws.id) &&
          !ws.visibility.startsWith("blog-public") &&
          ctx.viewer.visible_scopes.includes(ws.visibility),
      );

      const sources: KnowledgeProfileSource[] = [];

      let totalScannedFiles = 0;

      for (const ws of privateWorkspaces.slice(0, 12)) {
        if (catalogEpoch !== folderEpoch) break;
        try {
          const scopes = workspaceScopeAliases(ws).filter(scope =>
            !scope.startsWith("blog-public") && ctx.viewer.visible_scopes.includes(scope));
          const usable: FileRecord[] = [];
          let reportedTotal = 0;
          const pageLimit = 200;
          const pages = 5;
          for (let page = 0; page < pages; page++) {
            // Cover the catalog, including the tail, within the same 1,000-row budget.
            const offset = reportedTotal > pages * pageLimit
              ? Math.round(page * (reportedTotal - pageLimit) / (pages - 1))
              : page * pageLimit;
            const catalogRes = await options.ipc.listCatalog({
              visible_scopes: scopes,
              workspace_id: ws.id,
              limit: pageLimit,
              offset,
            });
            const pageFiles = Array.isArray(catalogRes.files) ? catalogRes.files : [];
            if (offset === 0) reportedTotal = catalogRes.total || pageFiles.length;
            // Catalog-only media are marked skipped without an error. They
            // contribute file metadata but are never opened for excerpts.
            usable.push(...pageFiles.filter(f => f.workspace_id === ws.id && scopes.includes(f.visibility) &&
              (f.index_state === "indexed" || f.index_state === "pending" || (f.index_state === "skipped" && !f.error_message)) &&
              !f.rel_path.split(/[\\/]/).some(isPreviewSensitiveFile)));
            if (pageFiles.length < pageLimit || offset + pageFiles.length >= reportedTotal) break;
          }

          if (usable.length === 0) continue;
          totalScannedFiles += usable.length;

          // Only the explicit tags in a note's front matter are used. File
          // types and folder labels need no document reads.
          const pickedForExcerpt = representativeFiles(usable.filter(f =>
            f.index_state === "indexed" &&
            (/markdown/i.test(f.mime) || /\.(?:md|mdx|markdown|txt|qmd|rmd|mdown|org|rst)$/i.test(f.rel_path))), 6);

          const excerpts: Array<{ rel_path: string; text: string }> = [];
          for (const sample of pickedForExcerpt) {
            try {
              const slice = await options.ipc.sliceDocument({
                visible_scopes: [sample.visibility],
                workspace_id: ws.id,
                doc_id: sample.doc_id,
                start_line: 1,
                end_line: 40,
              });
              const e = slice?.evidence;
              if (e?.doc_id === sample.doc_id && e.visibility === sample.visibility &&
                  e.locator?.workspace_id === ws.id && e.content_version === sample.content_hash &&
                  e.source_type !== "web" && typeof e.text === "string" && e.text.trim()) {
                excerpts.push({ rel_path: sample.rel_path, text: e.text.slice(0, 700) });
              }
            } catch {
              // 单文档切片失败不阻断其余目录归纳。
            }
          }

          sources.push({
            workspace_id: ws.id,
            workspace_name: ws.name,
            visibility: ws.visibility,
            file_count: Math.max(reportedTotal, usable.length),
            sample_files: usable.map((f) => ({
              rel_path: f.rel_path,
              mime: f.mime,
              size_bytes: f.size_bytes,
              ...(f.source_updated_at ? { source_updated_at: f.source_updated_at } : {}),
            })),
            excerpts,
          });
        } catch {
          // 单个工作区编目读取失败时继续处理其余工作区。
        }
      }

      const conversations = await recentProfileConversations(activity);

      const hasSources = sources.length > 0 || conversations.length > 0;
      if (catalogEpoch !== folderEpoch ||
          (!hasSources && conversationsOnly) || (trigger === "auto" && (epoch !== learningEpoch || !isAutoProfileSyncEnabled()))) {
        if (!hasSources) lastAutoProfileSyncAt = Date.now();
        return {
          created: [],
          entries: trigger === "manual" ? await service.listEntries(ctx) : [],
          scanned_workspaces: 0,
          scanned_files: 0,
          scanned_sessions: 0,
          mode: synthMode,
        };
      }

      if (trigger === "manual") {
        activeAudit.record(
          ctx,
          "profile.user.write",
          {
            action: "synthesize_knowledge",
            mode: synthMode,
            workspaces: sources.length,
            files: totalScannedFiles,
            sessions: conversations.length,
          },
          decisionOf(true, "ALLOWED"),
        );
      }

      const created = await service.synthesizeFromKnowledge!(ctx, sources, {
        conversations,
        conversations_only: conversationsOnly,
        mode: synthMode,
        canLearn: () => catalogEpoch === folderEpoch &&
          (trigger !== "auto" || (epoch === learningEpoch && isAutoProfileSyncEnabled())),
      });
      lastAutoProfileSyncAt = Date.now();
      // Only the explicit profile refresh returns entries to the owner.
      // Background queues consume no snapshot, even after creating drafts.
      const entries = trigger === "manual" ? await service.listEntries(ctx) : [];
      if (trigger === "manual" || created.length > 0) {
        emitLog(
          "info",
          trigger === "auto" ? "profile_auto_synced" : "profile_synthesized_from_knowledge",
          `已通过${synthMode === "hybrid" ? "程序化+AI 润色" : "纯程序化（0 模型调用）"}扫描 ${sources.length} 个私有工作区（${totalScannedFiles} 份文档）与 ${conversations.length} 段历史对话，${trigger === "auto" ? "自动整理" : "归纳"} ${created.length} 条画像草稿`,
          {
            trigger,
            workspaces: sources.length,
            files: totalScannedFiles,
            sessions: conversations.length,
            created: created.length,
            mode: synthMode,
          },
        );
      }
      return {
        created,
        entries,
        scanned_workspaces: sources.length,
        scanned_files: totalScannedFiles,
        scanned_sessions: conversations.length,
        mode: synthMode,
      };
    });

    if (!conversationsOnly) profileSyncInFlight = work;
    trackProfileJob(work);
    try {
      return await work;
    } finally {
      if (profileSyncInFlight === work) profileSyncInFlight = null;
    }
  }

  function isAutoProfileSyncEnabled(): boolean {
    return !serverClosed && harnessSettings.getSnapshot().safety.auto_extract_profile_drafts;
  }

  const canSync = () => isAutoProfileSyncEnabled() && typeof services.profile_user?.synthesizeFromKnowledge === "function";
  const chatQueue = profileQueue(canSync, () => runProfileSynthesis("programmatic", "auto", true));
  const catalogQueue = profileQueue(canSync, async () => {
    if (profileSyncInFlight) await profileSyncInFlight.catch(() => undefined);
    if (canSync()) await runProfileSynthesis("programmatic", "auto");
  });
  function scheduleAutoProfileSync(delayMs = 1200): void {
    catalogQueue.schedule(delayMs);
  }
  function stopProfileLearning(): void {
    learningEpoch++;
    services.profile_user?.clearScenarioCache?.();
    chatQueue.cancel();
    catalogQueue.cancel();
  }

  function emitLog(
    level: LogLevel,
    event: string,
    message: string,
    meta?: Record<string, unknown>,
    source: LogSource = "server",
  ): void {
    savaletLogger.record({ level, source, event, message, meta });
    logEvent(options.logger, { event, level, source, message, ...(meta ?? {}) });
  }

  function describeIpcError(error: unknown, fallback: string): { code: string; message: string } {
    if (error instanceof IpcClientError) {
      return {
        code: error.code,
        message: redactText(error.message || fallback),
      };
    }
    if (error instanceof Error && error.message.trim().length > 0) {
      return {
        code: "IPC_ERROR",
        message: redactText(error.message),
      };
    }
    return { code: "IPC_ERROR", message: fallback };
  }
  const summaryLlm = backgroundDelegate("summary_model_id");
  const services: AppServices = {
    ...(await createDefaultAppServices(config, options.ipc, summaryLlm, cwd, env, backgroundDelegate("preference_model_id"))),
    ...(options.services ?? {}),
  };
  // A loopback service can also offer explicitly cloud-backed model tags.
  // Never switch the approved review model or reuse its credentials for embeddings.
  function localHistoryModel(url: URL, model: string) {
    return isLoopbackUrl(url.href) && !url.search && !url.hash &&
      !/(?:^|[-:./_])cloud(?:$|[-:./_])/i.test(model.trim());
  }
  function behaviorEmbedding() {
    if (!ragSettings.resolveRetrieval().preference_embedding_enabled) return null;
    const endpoint = profileEmbeddingEndpoint(modelRegistry.getActiveEmbeddingTarget());
    return endpoint && localHistoryModel(new URL(endpoint.url), endpoint.model) ? endpoint : null;
  }
  const agentLearning = deployment.mode === "local" && config.local_admin.enabled && !isIsolatedTestDataDir &&
    (!isNodeTest || options.agent_home_dir) && services.profile_user
    ? createAgentLearning({
        hostWatch: options.history_host,
        locationEnv: options.agent_home_dir ? (options.env ?? {}) : process.env,
        model() {
          const preference = modelRegistry.resolveBackgroundTarget("preference_model_id");
          if (preference === null) return;
          if (!preference && options.llm && options.agent_home_dir) return {
            id: createHash("sha256").update("test-model").digest("hex"),
            label: "test-model", host: "test.local", gateway: options.llm,
          };
          // Follow the same choice as the composer. Forcing the "fast" override
          // bypasses the user's default even when smart routing is disabled.
          const target = preference ?? modelRegistry.resolveLlmTarget("fast");
          const routing = modelRegistry.getRoutingSummary();
          const fallback = !target && !routing.configured ? configuredLlm(config, env) : null;
          const route = preference ? "preference" : !target ? "config" : routing.smart_routing_enabled ? "simple" : "default";
          const base = target?.baseUrl ?? fallback?.baseUrl;
          const label = target?.model ?? fallback?.fastModel;
          if (!base || !label) return;
          const url = new URL(base);
          if (url.username || url.password || !["http:", "https:"].includes(url.protocol)) return;
          const epoch = modelRegistry.preferenceEpoch();
          const id = createHash("sha256").update(JSON.stringify([
            target?.protocol ?? "openai", base, label, ...(epoch ? [epoch] : []),
          ])).digest("hex");
          const gateway = target ? createSingleTargetGateway(target) : createLlmGateway(config, env);
          if (gateway) return { id, label, host: url.host, gateway: backgroundUsage.wrap(gateway, () => localHistoryModel(url, label)), route,
            ...(localHistoryModel(url, label) && { behaviorEmbedding }) };
        },
        dataDir: resolvedDataDir, home: options.agent_home_dir ?? homedir(), now,
        enabled: isAutoProfileSyncEnabled, context: () => ownerContext({}, ""),
        service: services.profile_user, audit: activeAudit, track: trackProfileJob, background,
      })
    : undefined;
  const setupAssistant = ollamaManager && createSetupAssistant({
    registry: modelRegistry, rag: ragSettings, harness: harnessSettings, ollama: ollamaManager,
    textOnlyCore: env.SAVALET_CORE_ATTACHED === "1",
    usage: () => agentLearning?.status().usage, now,
  });
  registerWebToolsOnRuntime(runtime.tools, services.web_tools);
  const defaultAtlasDir = join(resolvedDataDir, "knowledge-atlas");
  const atlasDir =
    options.atlas_dir ??
    (isIsolatedTestDataDir
      ? join(sysTmp, `savalet-test-atlas-${randomUUID()}`)
      : defaultAtlasDir);
  const knowledgeAtlas: KnowledgeAtlasService = createKnowledgeAtlasService({
    ipc: options.ipc,
    llm: summaryLlm,
    isLlmConfigured: () => Boolean(backgroundGateway("summary_model_id")),
    getPartitions: () => {
      knowledgeOrg.syncWithWorkspaces(config.workspaces);
      return partitionsToAtlasContexts(knowledgeOrg.list().partitions);
    },
    data_dir: atlasDir,
    now,
    onLog: (level, event, message, meta) => emitLog(level, event, message, meta),
  });
  const baseDeps = createOrchestratorDeps(options.ipc, runtime, services, llm);
  const handler = options.handler ?? handleRequest;
  const ownerToken = readOwnerToken(config, env);
  let pendingWorkspaceMutation = Promise.resolve();

  function serializeWorkspaceMutation<T>(mutate: () => Promise<T>): Promise<T> {
    const update = pendingWorkspaceMutation.then(mutate);
    pendingWorkspaceMutation = update.then(() => undefined, () => undefined);
    return update;
  }

  function approvalRoot(id: string) {
    const workspace = config.workspaces.find(item => item.id === id);
    return workspace ? realPathOrSelf(workspaceRoot(workspace, options.cwd)) : undefined;
  }
  const work = createWorkJournal({
    data: resolvedDataDir,
    ipc: options.ipc,
    enabled: id => runtime.plugin_host.isEnabled(id),
    workspace(id) {
      const ws = config.workspaces.find(item => item.id === id);
      const scope = noteScopeForWorkspace(config, id);
      if (ws && scope && isWorkspaceOwnerWritable(ws)) return { root: workspaceRoot(ws, cwd), scope, visibility:ws.visibility };
    },
    partition(id) {
      const partition = knowledgeOrg.findPartition(id);
      if (!partition) return;
      return { scope: partition.scope, roots: partition.roots.map(({ workspace_id, added_at }) => {
        const workspace = config.workspaces.find(ws => ws.id === workspace_id);
        if (!workspace || workspace.visibility !== partition.scope) throw new WorkConflict();
        return { id: workspace_id, root: workspaceRoot(workspace, cwd), added: added_at,
          writeScope: noteScopeForWorkspace(config, workspace_id) };
      }) };
    },
    audit(ctx, f, ok, failure) {
      activeAudit.record(ctx, "note.write", { scope: f.scope, rel_path: f.path },
        decisionOf(ok, ok ? "ALLOWED" : failure ?? "PATH_FORBIDDEN"));
    },
  });
  const approvalRegistry = createApprovalRegistry({
    onCancel: work.cancel,
    now, sessions: sessionStore, workspaceRoot: approvalRoot,
    onHistoryError: () => emitLog("warn", "approval_history_failed", "操作已有结果，本次回执未能保存到对话。"),
  });
  const agentBridge = createAgentBridge({
    now, sessions: sessionStore, env, audit: activeAudit, ownerToken: ownerToken ?? undefined,
    roots: () => config.workspaces.map(ws => realPathOrSelf(workspaceRoot(ws, cwd))),
    onHistoryError: () => emitLog("warn", "agent_history_failed", "本次外部委派的回执未能保存到对话。"),
  });
  function terminalIdentity(req: IncomingMessage) {
    const tui = req.headers["x-savalet-tui"];
    if (deployment.mode !== "local" || !config.local_admin.enabled || !isLocalExtensionRequest(req) ||
        typeof tui !== "string" || !/^[a-f0-9]{64}$/.test(tui) ||
        ["origin", "referer", "sec-fetch-site", "sec-fetch-dest"].some(k => Object.hasOwn(req.headers, k)) ||
        !authenticateOwner(req).authenticated) return;
    // The random per-TUI value binds an already authenticated action. It
    // never grants access, including when the caller is a public preview.
    return agentBridge.identity(tui, parseBearerToken(req) ?? readSessionToken(req));
  }
  function extractWriteErrorDetail(value: unknown): Record<string, unknown> | undefined {
    if (!value || typeof value !== "object" || !("error_detail" in value)) return undefined;
    const raw = (value as { error_detail?: unknown }).error_detail;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const detail = raw as Record<string, unknown>;
    if (isDesktopHost && env.SAVALET_DESKTOP_LOW_INTEGRITY === "1" &&
        (detail.code === "EPERM" || detail.code === "EACCES")) {
      return { ...detail, message: "WINDOWS_LOW_INTEGRITY" };
    }
    return detail;
  }

  async function autoApproveNote(
    ctx: RequestContext,
    call: ToolCall,
    opts?: { signal?: AbortSignal; allowedWorkspaceIds?: ReadonlySet<string>; task?: WorkRun;
      correctGenerated?:(path:string,bytes:Buffer)=>void },
  ): Promise<ToolResult> {
    const result = (status: ToolResult["status"], content: ToolResult["content"]): ToolResult => ({
      call_id: call.call_id, status, content, evidence_ids: [], truncated: false,
    });
    const denied = (reason_code: string) => result("denied", { auto_approved: false, reason_code });
    if (opts?.signal?.aborted) {
      return result("cancelled", { auto_approved: false, reason_code: "ABORTED" });
    }
    const isPatch = call.tool_name === RESEARCH_PATCH_TOOL || call.tool_name === LOCAL_PATCH_TOOL;
    const pluginId = call.tool_name === RESEARCH_PATCH_TOOL ? RESEARCH_AGENT_PLUGIN_ID : LOCAL_NOTES_PLUGIN_ID;
    const pluginEnabled = () => runtime.plugin_host.isEnabled(pluginId);
    if (ctx.viewer.role !== "owner" || deployment.mode !== "local" || !pluginEnabled()) {
      return denied("ACTION_FORBIDDEN");
    }

    const args = call.arguments;
    const workspaceId = typeof args.workspace_id === "string" ? args.workspace_id : "";
    if (opts?.allowedWorkspaceIds && !opts.allowedWorkspaceIds.has(workspaceId)) {
      return denied("SCOPE_FORBIDDEN");
    }
    const workspace = config.workspaces.find(({ id }) => id === workspaceId);
    const scope = noteScopeForWorkspace(config, workspaceId);
    if (!workspace || !isWorkspaceOwnerWritable(workspace) || !scope ||
        !effectiveVisibleScopes(ctx).includes(scope) ||
        (args.scope !== undefined && args.scope !== "" && args.scope !== scope)) {
      return denied("SCOPE_FORBIDDEN");
    }
    const paused = activityBlock(await workspaceActivity(options.ipc, workspaceId), workspaceId);
    if (paused) return denied(paused);

    const { rel_path } = args;
    if (typeof rel_path !== "string") return denied("INVALID_ARGUMENTS");
    if (opts?.signal?.aborted) {
      return result("cancelled", { auto_approved: false, reason_code: "ABORTED" });
    }
    const root = workspaceRoot(workspace, cwd);
    const confirmed_by = ctx.viewer.user_id;
    const auditWrite = (entry: { allowed: boolean; reason_code: string; rel_path: string }) => {
      activeAudit.record(ctx, "note.write", { scope, rel_path: entry.rel_path },
        decisionOf(entry.allowed, policyReason(entry.reason_code)));
    };
    const parsedMode = parseLocalNoteWriteMode(args.mode);
    const mode = parsedMode ?? "create";
    const limits = planWork(ctx.message).limits;
    if (limits && (limits.manual || !matchesFileLimit(limits,ctx.location?.workspace_id,call.tool_name,args))) {
      return denied("ACTION_FORBIDDEN");
    }
    const checkpoint = opts?.task && work.barrier(opts.task, ctx, workspaceId, pluginId,
      isPatch ? {target_text:args.target_text,replacement_text:args.replacement_text} : undefined);
    const scalar = isPatch && limits?.scalar;
    const before_write = scalar ? (path:string, before:Buffer | null, after:Buffer) => {
      // Re-check the actual file bytes under the approved writer immediately
      // before the rename. A previous model-visible read cannot authorize a diff.
      if (!before || !exactScalarPatch(scalar,before.toString("utf8"),after.toString("utf8"))) {
        throw new Error("PROTECTED_CONTENT_CHANGED");
      }
      checkpoint?.(path,before,after);
    } : checkpoint;
    let writeResult;
    if (isPatch) {
      const { target_text, replacement_text, reason } = args;
      if (typeof target_text !== "string" || typeof replacement_text !== "string" ||
          (reason !== undefined && typeof reason !== "string")) {
        return denied("INVALID_ARGUMENTS");
      }
      writeResult = await executeApprovedNotePatch(ctx, options.ipc, {
        workspace_id: workspaceId, scope, rel_path, target_text, replacement_text, reason, confirmed_by,
      }, {
        deployment_mode: deployment.mode,
        resolve_workspace: (id) => id === workspaceId ? { root, scope, visibility: workspace.visibility } : undefined,
        still_enabled: () => pluginEnabled() && !opts?.signal?.aborted,
        before_write,
        now: clock,
      });
      auditWrite(writeResult.audit);
    } else {
      if (typeof args.content !== "string" || parsedMode === null) {
        return denied("INVALID_ARGUMENTS");
      }
      writeResult = await executeApprovedNoteWrite(ctx, options.ipc, {
        workspace_id: workspaceId, scope, rel_path, content: args.content, mode: parsedMode, confirmed_by,
        confirmed_at: clock().toISOString(),
      }, {
        workspace_root: root,
        still_enabled: () => pluginEnabled() && !opts?.signal?.aborted,
        workspace_visibility: workspace.visibility,
        forbidden_workspace_ids: config.workspaces.filter(({ visibility }) => isPublicWorkspace(visibility)).map(({ id }) => id),
        audit: auditWrite,
        correct_generated: opts?.correctGenerated,
        before_write,
        now: clock,
      });
    }
    if (opts?.task) work.settle(opts.task, ctx, writeResult.status === "success");
    if (writeResult.status !== "success") {
      const errorDetail = extractWriteErrorDetail(writeResult);
      if (writeResult.status === "failed") {
        emitLog("error", isPatch ? "auto_patch_failed" : "auto_write_failed",
          `受控自动写入失败（${writeResult.reason_code}）`, {
            request_id: ctx.request_id,
            workspace_id: workspaceId,
            rel_path: writeResult.rel_path || rel_path,
            mode: isPatch ? "patch" : mode,
            status: writeResult.status,
            reason_code: writeResult.reason_code,
            ...(errorDetail ? { error_detail: errorDetail } : {}),
          });
      }
      return result(writeResult.status, {
        auto_approved: false,
        reason_code: writeResult.reason_code,
        ...(writeResult.reason_code === "INVALID_ARGUMENTS" && /\.(docx|xlsx|pptx)$/i.test(rel_path)
          ? { hint:"检查 Office 结构、列名、公式、长度和数值类型，修正后再创建。" } : {}),
        ...(errorDetail ? { error_detail: errorDetail } : {}),
      });
    }

    const backupPath = "backup_path" in writeResult ? writeResult.backup_path : undefined;
    const content = {
      auto_approved: true,
      workspace_id: workspaceId,
      scope,
      rel_path: writeResult.rel_path,
      bytes_written: writeResult.bytes_written,
      ...(!isPatch && mode==="create" && /\.(docx|xlsx|pptx)$/i.test(writeResult.rel_path)
        ? { package_verified:true } : {}),
      ...(backupPath ? { backup_path: backupPath } : {}),
      mode: isPatch ? "patch" : opts?.correctGenerated ? "correct_generated" : mode,
    };
    emitLog("info", isPatch ? "note_auto_patched" : "note_auto_written",
      isPatch ? "已自动修订笔记" : "已自动写入笔记", {
        ...content, permission_mode: "auto_write", confirmed_by,
      });
    return result("success", content);
  }

  const { key: sessionSecret, persistent } = sessionSigningKey(ownerToken, env.SAVALET_SESSION_SECRET);
  const revokedSessions = createSessionRevocations(
    persistent && !isIsolatedTestDataDir ? resolvedDataDir : undefined, now,
  );
  class SessionStateUnavailable extends Error {}
  function sessionActive(payload: OwnerSessionPayload) {
    const state = revokedSessions.status(payload);
    if (state === "unavailable") throw new SessionStateUnavailable();
    return state === "active";
  }
  const localAutoSessions = new Map<string, number>();
  let nextBootstrapSweep = 0;
  const rateLimiter = new SlidingWindowRateLimiter({
    window_ms: 60_000,
    max_requests: config.server.guest_rate_limit.requests_per_minute,
  });
  const budget: GuestBudgetState = {
    day: new Date(now()).toISOString().slice(0, 10),
    used: 0,
  };
  let serverUrl: string | null = null;

  interface OwnerAuth {
    authenticated: boolean;
    method: AuthMethod;
  }

  function matchOwnerToken(candidate: string | null): boolean {
    if (!candidate || !ownerToken) return false;
    return constantTimeEqual(candidate, ownerToken);
  }

  /**
   * 主人鉴权：Bearer Token 或 HMAC 会话 Cookie。
   * 身份只在服务端判定，客户端传入的 role / viewer 一律不参与。
   */
  function authenticateOwner(req: IncomingMessage, allowLocalAuto = true): OwnerAuth {
    const bearer = parseBearerToken(req);
    if (bearer) {
      // 本地模式必须同时满足直连回环与常量时间 Token 匹配；
      // 服务器模式允许远端受控 API/MCP 调用，但仍要求管理接口已启用。
      if (deployment.mode === "local") {
        if (
          config.local_admin.enabled &&
          isDirectLoopback(req) &&
          matchOwnerToken(bearer)
        ) {
          return { authenticated: true, method: "bearer_token" };
        }
        return { authenticated: false, method: "none" };
      }
      if (config.local_admin.enabled && matchOwnerToken(bearer)) {
        return { authenticated: true, method: "bearer_token" };
      }
      return { authenticated: false, method: "none" };
    }

    const hasCrossOriginHeader =
      typeof req.headers.origin === "string" &&
      req.headers.origin.trim().length > 0 &&
      !isSameOriginStateChange(req);
    const rawHost = typeof req.headers.host === "string" ? req.headers.host.trim() : "";
    const hostHostname = rawHost
      ? (() => {
          try {
            return new URL(`http://${rawHost}`).hostname.toLowerCase();
          } catch {
            return "";
          }
        })()
      : "";
    const hasLoopbackHost =
      rawHost.length === 0 ||
      hostHostname === "127.0.0.1" ||
      hostHostname === "localhost" ||
      hostHostname === "::1" ||
      hostHostname === "[::1]";
    if (
      deployment.mode === "local" &&
      config.local_admin.enabled &&
      allowLocalAuto && config.local_admin.allow_loopback_without_token &&
      isDirectLoopback(req) &&
      hasLoopbackHost &&
      !hasCrossOriginHeader
    ) {
      return { authenticated: true, method: "local_auto" };
    }

    const sessionToken = readSessionToken(req);
    if (sessionToken) {
      const payload = verifySessionCookie(sessionToken, sessionSecret, deployment.mode, now());
      if (payload && sessionActive(payload)) {
        if (deployment.mode === "local") {
          if (!isDirectLoopback(req)) return { authenticated: false, method: "none" };
        } else if (
          req.method !== "GET" &&
          req.method !== "HEAD" &&
          !isSameOriginStateChange(req)
        ) {
          // Cookie 鉴权下的跨站写操作（POST/PATCH/DELETE）一律拒绝，防止 CSRF。
          return { authenticated: false, method: "none" };
        }
        return {
          authenticated: true,
          method: localAutoSessions.has(payload.sid) ? "local_auto" : "session_cookie",
        };
      }
    }
    return { authenticated: false, method: "none" };
  }

  function cookieSecure(req: IncomingMessage): boolean {
    if (deployment.cookie_secure === "always") return true;
    if (deployment.cookie_secure === "never") return false;
    return isHttpsRequest(req);
  }

  function sessionState(auth: OwnerAuth): AuthSessionState {
    return {
      deployment_mode: deployment.mode,
      authenticated: auth.authenticated,
      role: auth.authenticated ? "owner" : "guest",
      auth_method: auth.method,
      can_login_with_token: Boolean(ownerToken) && config.local_admin.enabled,
      can_logout:
        auth.authenticated &&
        (auth.method === "local_auto" || auth.method === "session_cookie"),
    };
  }

  function hasForwardedHeaders(req: IncomingMessage): boolean {
    return Boolean(
      req.headers["x-forwarded-for"] ||
        req.headers["x-real-ip"] ||
        req.headers.forwarded,
    );
  }

  function currentGuestBudget(): { allowed: boolean; used: number } {
    const today = new Date(now()).toISOString().slice(0, 10);
    if (budget.day !== today) {
      budget.day = today;
      budget.used = 0;
    }
    const limit = config.server.guest_rate_limit.daily_token_budget;
    return { allowed: limit === 0 || budget.used < limit, used: budget.used };
  }

  function addGuestTokens(tokens: number): void {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    budget.used += Math.floor(tokens);
  }

  function ownerContext(input: ChatInputLike, message: string): RequestContext {
    return buildOwnerContext(input, message, config, clock());
  }

  async function handleHealth(res: ServerResponse, includeDesktopInstanceId: boolean): Promise<void> {
    let ipcStatus: {
      ok: boolean;
      version?: string;
      workspaces_ready?: number;
      index_queue_depth?: number;
    } = { ok: false };
    try {
      const health = await options.ipc.health();
      ipcStatus = {
        ok: true,
        ...(typeof health?.version === "string" ? { version: health.version } : {}),
        ...(typeof health?.workspaces_ready === "number"
          ? { workspaces_ready: health.workspaces_ready }
          : {}),
        ...(typeof health?.index_queue_depth === "number"
          ? { index_queue_depth: health.index_queue_depth }
          : {}),
      };
    } catch {
      ipcStatus = { ok: false };
    }
    const routingSummary = modelRegistry.getRoutingSummary();
    const activeEmbed = modelRegistry.getActiveEmbeddingTarget();
    const binding = embeddingRuntime(activeEmbed);
    const embedProvider = binding.mode === "bridge"
      ? (binding.local ? (new URL(activeEmbed.base_url).port === "11434" ? "ollama_local" : "local_bridge")
        : activeEmbed.protocol === "gemini" ? "gemini" : "remote_openai_compat")
      : activeEmbed.protocol;
    sendJson(res, 200, {
      status: ipcStatus.ok ? "ok" : "degraded",
      service: APP_SERVER_NAME,
      version: APP_SERVER_VERSION,
      time: clock().toISOString(),
      deployment_mode: deployment.mode,
      desktop_host: isDesktopHost,
      ...(isDesktopHost && platform() === "win32" && runtime.plugin_host.isEnabled(HARNESS_DOCK_PLUGIN_ID)
        ? { conpty_build: Number(release().split(".")[2]) } : {}),
      ...(includeDesktopInstanceId && desktopInstanceId ? { desktop_instance_id: desktopInstanceId } : {}),
      ipc: ipcStatus,
      llm: {
        configured: Boolean(options.llm) || routingSummary.configured,
        fast_model: routingSummary.fast_model,
        main_model: routingSummary.main_model,
        smart_routing_enabled: routingSummary.smart_routing_enabled,
      },
      embedding: {
        provider: embedProvider,
        protocol: activeEmbed.protocol,
        model: activeEmbed.model_id,
        dimensions: activeEmbed.dimensions,
      },
      workspaces_count: config.workspaces.length,
      plugins: runtime.plugin_host.list().map((plugin) => ({
        id: plugin.id,
        enabled: plugin.enabled,
      })),
    });
  }

  async function handleChat(
    req: IncomingMessage,
    res: ServerResponse,
    stream: boolean,
    publicOnly = false,
  ): Promise<void> {
    const auth = authenticateOwner(req);
    // Public previews may narrow an authenticated request, never grant a role.
    const owner = auth.authenticated && !publicOnly;
    const ip = clientIp(req);
    if (!owner) {
      if (!publicAccessEnabled()) return sendFailure(res, 403, "ACTION_FORBIDDEN");
      const limit = rateLimiter.check(ip, now());
      if (!limit.allowed) {
        sendFailure(
          res,
          429,
          "RATE_LIMITED",
          { retry_after_ms: limit.retry_after_ms },
          { "Retry-After": String(Math.ceil(limit.retry_after_ms / 1000)) },
        );
        logEvent(options.logger, {
          event: "guest_rate_limited",
          ip_hash: hashClientKey(ip),
          retry_after_ms: limit.retry_after_ms,
        });
        return;
      }
      const guestBudget = currentGuestBudget();
      if (!guestBudget.allowed) {
        sendFailure(res, 429, "RATE_LIMITED", { reason: "DAILY_TOKEN_BUDGET_EXHAUSTED" });
        return;
      }
    }

    const body = await readJsonBody(req, owner ? 384 * 1024 : CHAT_BODY_LIMIT);
    if (!body.ok || !body.value) {
      sendFailure(res, body.status, body.error ?? "INVALID_BODY");
      return;
    }
    if (!owner) return handleChatBody(req, res, stream, { value: body.value });
    // Reserve the same ID used by the owner context, including when the
    // client omitted it. Never share a fallback queue across new chats.
    const id = normalizeSessionId(body.value.session_id, "owner");
    if (deletingSessions.has(id)) return sendFailure(res, 409, "WORK_TASK_BUSY");
    const slot = sessionTurns.reserve(id);
    try {
      await handleChatBody(req, res, stream, { value: { ...body.value, session_id: id } },
        { bearer: auth.method === "bearer_token", previous: slot.previous });
    } finally {
      slot.release();
    }
  }

  async function handleChatBody(
    req: IncomingMessage, res: ServerResponse, stream: boolean,
    body: { value: Record<string, unknown> },
    ownerTurn?: { bearer: boolean; previous: Promise<void> | undefined },
  ): Promise<void> {
    const owner = ownerTurn !== undefined;
    const originalMessage = readMessage(body.value.message, owner ? 64_000 : 4000);
    if (!originalMessage) {
      sendFailure(res, 400, "INVALID_MESSAGE");
      return;
    }

    const requestedMode = body.value.interaction_mode;
    if (requestedMode !== undefined && requestedMode !== "chat" && requestedMode !== "work") {
      sendFailure(res, 400, "INVALID_ARGUMENTS", { field: "interaction_mode" });
      return;
    }
    const interactionMode: InteractionMode = owner ? requestedMode ?? "chat" : "chat";

    // G3: 受控模型白名单覆盖（仅主人可切换 auto / fast / main 或本地已验证模型 ID，访客一律忽略）
    let modelOverride: ChatModelOverride = "auto";
    let pinnedModelId: string | null = null;
    if (body.value.model_override !== undefined && body.value.model_override !== null) {
      if (typeof body.value.model_override !== "string") {
        sendFailure(res, 400, "INVALID_ARGUMENTS", { field: "model_override" });
        return;
      }
      const rawModel = body.value.model_override.trim();
      if (owner && rawModel.length > 0 && rawModel !== "auto") {
        if (rawModel === "fast" || rawModel === config.llm.fast_model) {
          modelOverride = "fast";
          if (modelRegistry.resolvePinnedLlmTarget(rawModel)) {
            pinnedModelId = rawModel;
          }
        } else if (rawModel === "main" || rawModel === config.llm.main_model) {
          modelOverride = "main";
          if (modelRegistry.resolvePinnedLlmTarget(rawModel)) {
            pinnedModelId = rawModel;
          }
        } else if (modelRegistry.resolvePinnedLlmTarget(rawModel)) {
          pinnedModelId = rawModel;
        } else {
          sendFailure(res, 400, "INVALID_MODEL_OVERRIDE", {
            allowed: [
              "auto",
              "fast",
              "main",
              ...modelRegistry.getVerifiedLlmModels().map((m) => m.id),
            ],
          });
          return;
        }
      }
    }

    // 自动写入仅接受本机直连主人的单轮显式选择。
    const activeHarness = harnessSettings.getSnapshot();
    let permissionMode: ChatPermissionMode = owner
      ? activeHarness.safety.default_permission_mode
      : "read_only";
    if (owner && body.value.permission_mode !== undefined && body.value.permission_mode !== null) {
      if (
        body.value.permission_mode !== "controlled_write" &&
        body.value.permission_mode !== "auto_write" &&
        body.value.permission_mode !== "read_only"
      ) {
        sendFailure(res, 400, "INVALID_ARGUMENTS", { field: "permission_mode" });
        return;
      }
      permissionMode = body.value.permission_mode;
      if (permissionMode === "auto_write") {
        const sameOriginOrBearer = ownerTurn.bearer || isSameOriginStateChange(req);
        if (deployment.mode !== "local" || !isDirectLoopback(req) || hasProxyHeaders(req) || !sameOriginOrBearer) {
          permissionMode = "controlled_write";
        }
      }
    }

    // 检索严谨度：默认跟随 Harness 安全设置（主人与公开访客默认自然对话，仅在开启「仅限知识库内回答」时启用硬门禁）。
    // 主人可按轮次自由切换；公开访客仅允许单向收紧至 true，不得放宽站点默认开启的严格门禁。
    let strictGrounding = activeHarness.safety.default_strict_grounding;
    if (body.value.strict_grounding !== undefined && body.value.strict_grounding !== null) {
      if (typeof body.value.strict_grounding !== "boolean") {
        sendFailure(res, 400, "INVALID_ARGUMENTS", { field: "strict_grounding" });
        return;
      }
      if (owner) {
        strictGrounding = body.value.strict_grounding;
      } else if (body.value.strict_grounding === true) {
        strictGrounding = true;
      }
    }

    // Reject a bad /skill before opening or compacting a session. Only the
    // task belongs to intent detection, never the resource prefix.
    const allowedStore = owner && interactionMode === "work" && !strictGrounding &&
      permissionMode !== "auto_write" && body.value.agent_bridge === undefined && isLocalExtensionRequest(req)
      ? extensions : undefined;
    const requestedPlugin = pluginCommand(originalMessage, allowedStore);
    if (requestedPlugin.error) return sendFailure(res, 400, requestedPlugin.error);
    const command = requestedPlugin.command;
    if (command) {
      if (body.value.work_task_id !== undefined || Array.isArray(body.value.attachment_ids) && body.value.attachment_ids.length) {
        return sendFailure(res, 400, "PLUGIN_COMMAND_INVALID");
      }
      permissionMode = "read_only";
    }
    const requestedSkill = skillCommand(originalMessage, allowedStore);
    if (requestedSkill.error) return sendFailure(res, 400, requestedSkill.error);
    // A memory command has its own direct-write route. Stripping the skill
    // prefix must never turn a resource read into a profile mutation.
    if (requestedSkill.task && isExplicitRememberMessage(requestedSkill.task)) {
      return sendFailure(res, 400, "INVALID_ARGUMENTS", { detail: "请分开发送 /skill 和「记住」指令。本次未读取资源或保存偏好。" });
    }
    const message = requestedSkill.task ?? originalMessage;
    // 文字只允许收紧本轮权限。即使模型忽略要求或沿用上一轮工具，也不得执行或提出写入。
    const intent = planWork(message);
    const readOnlyForScope = owner && interactionMode==="work" && permissionMode!=="read_only" && intent.clarifyScope;
    if (owner && (intent.restriction === "read_only" || (intent.limits && !intent.change))) permissionMode = "read_only";
    if (permissionMode === "auto_write" && intent.limits?.manual) permissionMode = "controlled_write";

    // 身份只能由服务端构造；客户端 JSON 中的 viewer/role/visible_scopes 一律忽略。
    const ctx = owner
      ? ownerContext(body.value as ChatInputLike, message)
      : buildGuestContext(body.value as ChatInputLike, message, clientIp(req), clock());
    ctx.strict_grounding = strictGrounding;
    ctx.interaction_mode = interactionMode;
    const resumeRevision = body.value.work_task_revision;
    if (resumeRevision !== undefined && (typeof body.value.work_task_id !== "string" || !body.value.work_task_id ||
        typeof resumeRevision !== "string" || !/^[a-f0-9]{64}$/.test(resumeRevision))) {
      return sendFailure(res, 400, "INVALID_ARGUMENTS", { field: "work_task_revision" });
    }
    let delegation: Awaited<ReturnType<typeof agentBridge.prepare>>;
    if (body.value.agent_bridge !== undefined) {
      const terminal = owner && stream && terminalIdentity(req);
      if (!terminal || body.value.agent_bridge !== true || interactionMode !== "work" ||
          body.value.permission_mode !== "read_only" || strictGrounding || activeHarness.safety.default_strict_grounding ||
          body.value.attachment_ids !== undefined || body.value.work_task_id !== undefined ||
          body.value.model_override !== undefined) return sendFailure(res, 403, "ACTION_FORBIDDEN");
      delegation = await agentBridge.prepare(terminal);
      if (!delegation) return sendFailure(res, 503, "AGENT_NOT_CONFIGURED");
    }

    let activePartitionScope: string | null = null;
    let activePartitionOverrides: ReturnType<typeof normalizePartitionRagOverrides> = undefined;
    const requestedPartitionId =
      owner && typeof body.value.partition_id === "string" && body.value.partition_id.trim().length > 0
        ? body.value.partition_id.trim()
        : null;
    let selectedPartition: ReturnType<typeof knowledgeOrg.findPartition>;
    let allowedAutoWriteWorkspaces: ReadonlySet<string> | undefined;
    if (owner) {
      knowledgeOrg.syncWithWorkspaces(config.workspaces);
      const matchedPartition = requestedPartitionId
        ? knowledgeOrg.findPartition(requestedPartitionId)
        : undefined;
      if (requestedPartitionId && (!matchedPartition || !ctx.viewer.visible_scopes.includes(matchedPartition.scope))) {
        sendFailure(res, 404, "PARTITION_NOT_FOUND", {
          message: "所选工作区已移除或不可见，请重新选择工作区后再发送。",
        });
        return;
      }
      if (matchedPartition && ctx.viewer.visible_scopes.includes(matchedPartition.scope)) {
        const selected = ctx.location.workspace_id;
        if (typeof body.value.workspace_id === "string" && body.value.workspace_id.trim() &&
            (!selected || !matchedPartition.roots.some(root => root.workspace_id === selected))) {
          return sendFailure(res, 404, "WORKSPACE_NOT_FOUND", { message: "所选目录不在当前分区，请重新选择。" });
        }
        // 仅在主人已有可见范围内收窄到目标分区（可保留 global 用于用户画像读取），绝不扩大权限。
        const narrowed = [matchedPartition.scope];
        allowedAutoWriteWorkspaces = new Set(selected ? [selected] : matchedPartition.roots.map((root) => root.workspace_id));
        for (const root of matchedPartition.roots) {
          if (selected && root.workspace_id !== selected) continue;
          const writeScope = noteScopeForWorkspace(config, root.workspace_id);
          if (writeScope && ctx.viewer.visible_scopes.includes(writeScope) && !narrowed.includes(writeScope)) {
            narrowed.push(writeScope);
          }
        }
        if (ctx.viewer.visible_scopes.includes("global")) narrowed.push("global");
        ctx.viewer.visible_scopes = narrowed;
        activePartitionScope = matchedPartition.scope;
        activePartitionOverrides = retrievalOverrides(matchedPartition, selected);
        selectedPartition = matchedPartition;
        if (matchedPartition.roots.length === 1 && matchedPartition.roots[0]) {
          ctx.location.workspace_id = matchedPartition.roots[0].workspace_id;
        } else if (!selected) {
          // 多目录分区不锁定单个 workspace_id，让 RAG、编目与目录画像自然覆盖整个分区。
          delete ctx.location.workspace_id;
        }
      } else if (ctx.location.workspace_id) {
        selectedPartition = knowledgeOrg.findPartitionByWorkspace(ctx.location.workspace_id);
        activePartitionOverrides = retrievalOverrides(selectedPartition, ctx.location.workspace_id);
        allowedAutoWriteWorkspaces = new Set([ctx.location.workspace_id]);
      } else if (typeof body.value.workspace_id === "string" && body.value.workspace_id.trim() &&
                 (interactionMode === "work" || permissionMode === "auto_write" || namedFileTask(message))) {
        sendFailure(res, 404, "WORKSPACE_NOT_FOUND", { message: "所选目录已不可用，请重新选择后再执行文件任务。" });
        return;
      } else {
        // 未显式指定分区或工作区时，遵循分区级「排除默认全局检索」设置。
        const { partitions } = knowledgeOrg.list();
        const excludedScopes = new Set(
          partitions
            .filter((pt) => pt.rag_overrides?.include_in_default_search === false)
            .map((pt) => pt.scope),
        );
        if (excludedScopes.size > 0) {
          ctx.viewer.visible_scopes = ctx.viewer.visible_scopes.filter((scope) => !excludedScopes.has(scope));
        }
      }
    } else {
      const publicPartition = knowledgeOrg.findPartitionByScope(PUBLIC_GUEST_SCOPE);
      activePartitionOverrides = retrievalOverrides(publicPartition);
    }
    // Never silently broaden an explicit scope. A multi-root library stays
    // usable when only some of the mounted folders are paused.
    const turnFolderEpoch = folderEpoch;
    const folderStatus = owner && config.workspaces.length ? await folderActivity() : undefined;
    const blocked = blockedFolders(folderStatus);
    if (folderStatus) {
      const explicit = ctx.location.workspace_id;
      const targets = explicit ? [explicit] : selectedPartition?.roots.map(root => root.workspace_id);
      if (targets?.length && targets.every(id => activityBlock(folderStatus, id))) {
        if (targets.every(id => activityBlock(folderStatus, id) === "WORKSPACE_FROZEN")) {
          return sendFailure(res, 409, "WORKSPACE_FROZEN");
        }
        return sendFailure(res, 503, "WORKSPACE_ACTIVITY_UNAVAILABLE");
      }
      if (blocked.size) {
        ctx.viewer.visible_scopes = activeScopes(ctx.viewer.visible_scopes, blocked);
        const allowed = allowedAutoWriteWorkspaces;
        allowedAutoWriteWorkspaces = new Set(config.workspaces.filter(ws => !blocked.has(ws.id) &&
          (!allowed || allowed.has(ws.id))).map(ws => ws.id));
      }
    }
    const effectiveRagConfig = ragSettings.resolveRetrieval(activePartitionOverrides);
    const activeRerankExecutor = effectiveRagConfig.rerank_enabled
      ? createRerankExecutor()
      : undefined;

    let imageGateway: LlmGateway | undefined;
    let resolvedAttachments: StoredAttachmentWithText[] = [];
    if (owner && Array.isArray(body.value.attachment_ids) && body.value.attachment_ids.length > 0) {
      const ids = body.value.attachment_ids.filter(
        (id): id is string => typeof id === "string" && id.trim().length > 0,
      );
      resolvedAttachments = attachmentStore.getMany(ids);
      if (resolvedAttachments.length !== new Set(ids).size || ids.length !== body.value.attachment_ids.length) {
        sendFailure(res, 400, "ATTACHMENT_UNAVAILABLE", { detail: "附件已过期或超过 5 个，请重新上传。" });
        return;
      }
    }
    const resolveImageTarget = () => resolvedAttachments.length && modelRegistry.getRoutingSummary().configured
      ? pinnedModelId ? modelRegistry.resolvePinnedLlmTarget(pinnedModelId)
        : modelRegistry.resolveLlmTarget(interactionMode === "work" ? "main" : "fast", modelOverride)
      : null;
    const imageTarget = resolveImageTarget();
    type PdfDenial = { status: number; code: string };
    let verifyPdfDispatch: (() => Promise<PdfDenial | undefined>) | undefined;
    if (body.value.pdf_selections !== undefined || resolvedAttachments.some(item => item.pdf_bytes)) {
      if (!owner) return sendFailure(res, 403, "ACTION_FORBIDDEN");
      if (!authenticateOwner(req, false).authenticated) return sendFailure(res, 403, "PDF_SESSION_REQUIRED");
      const sourceAllowed = async (item: StoredAttachmentWithText) => {
        if (!item.workspace_source) return true;
        const id = item.workspace_source.workspace_id;
        if (turnFolderEpoch !== folderEpoch || blocked.has(id) || (ctx.location.workspace_id && id !== ctx.location.workspace_id) ||
            !originalScope(id)?.visible_scopes.some(scope => ctx.viewer.visible_scopes.includes(scope))) return false;
        if (selectedPartition) {
          const current = knowledgeOrg.findPartition(selectedPartition.id);
          if (current?.scope !== selectedPartition.scope || !current.roots.some(root => root.workspace_id === id)) return false;
        } else if (!ctx.location.workspace_id &&
            knowledgeOrg.findPartitionByWorkspace(id)?.rag_overrides?.include_in_default_search === false) return false;
        return await verifyAttachmentSource(item) && folderEpoch === turnFolderEpoch;
      };
      for (const item of resolvedAttachments) {
        if (item.workspace_source && (!isLocalExtensionRequest(req) || !await sourceAllowed(item))) {
          return sendFailure(res, 409, "ORIGINAL_CHANGED");
        }
      }
      try {
        resolvedAttachments = await projectPdfAttachments(resolvedAttachments, config.document_parser,
          message, body.value.pdf_selections, imageTarget);
      } catch (error) {
        if (error instanceof RangeError && error.message === "PDF_TARGET_CHANGED") {
          return sendFailure(res, 409, "PDF_TARGET_CHANGED", { detail: "接收模型已更改或不支持图片，请重新选择 PDF 页。" });
        }
        if (error instanceof RangeError && error.message === "PDF_NEEDS_PAGE") {
          return sendFailure(res, 422, "PDF_NEEDS_PAGE", { detail: "没有可用文字，请打开附件并选择本机识别或将此页附图。" });
        }
        return sendFailure(res, 422, "PDF_PAGE_UNAVAILABLE", { detail: "无法读取所选 PDF 页，请打开原件重新选择。" });
      }
      const attachmentIds = resolvedAttachments.map(item => item.attachment_id);
      const hasPdfImage = resolvedAttachments.some(item => item.pdf_pages && item.image);
      verifyPdfDispatch = async () => {
        if (serverClosed || !authenticateOwner(req, false).authenticated) return { status: 403, code: "PDF_SESSION_REQUIRED" };
        for (const item of resolvedAttachments) {
          if (item.workspace_source && (!isLocalExtensionRequest(req) || !await sourceAllowed(item))) {
            return { status: 409, code: "ORIGINAL_CHANGED" };
          }
        }
        // The IPC checks can take time. Recheck the session, cache and recipient
        // afterwards, including on the second and subsequent steps of a Work turn.
        if (serverClosed || !authenticateOwner(req, false).authenticated) return { status: 403, code: "PDF_SESSION_REQUIRED" };
        if (attachmentStore.getMany(attachmentIds).length !== attachmentIds.length) {
          return { status: 400, code: "ATTACHMENT_UNAVAILABLE" };
        }
        if (hasPdfImage) {
          const current = resolveImageTarget();
          if (!current?.capabilities?.vision || !imageTarget || current.model !== imageTarget.model ||
              current.protocol !== imageTarget.protocol || current.baseUrl !== imageTarget.baseUrl ||
              current.apiKey !== imageTarget.apiKey) return { status: 409, code: "PDF_TARGET_CHANGED" };
        }
      };
      const denial = await verifyPdfDispatch();
      if (denial) return sendFailure(res, denial.status, denial.code);
    }
    let images = resolvedAttachments.flatMap(item => item.image ? [item.image] : []);
    if (images.length && !options.llm && (imageTarget || modelRegistry.getRoutingSummary().configured)) {
      // Freeze the user's selection for the turn. Do not silently switch providers
      // or send an image to a secondary classifier/summary/profile model.
      const target = imageTarget;
      if (!target?.capabilities?.vision) {
        const projected = target && await textOnlyAttachments(resolvedAttachments, config.document_parser);
        if (!target || !projected) {
          sendFailure(res, 400, "VISION_MODEL_REQUIRED", { detail: "未能在本机提取图片文字。请改用支持图片的模型或移除图片。" });
          return;
        }
        resolvedAttachments = projected;
        images = [];
      }
      imageGateway = createSingleTargetGateway(target);
    }

    // 主人多轮会话投影与检查点自动压缩（访客绝不读写主人持久化会话）。
    let autoCompaction: { checkpoint: CompactionCheckpoint; stats: SessionContextStats } | undefined;
    let projectedSessionCreatedAt: string | undefined;
    let contextStart = 0;
    if (owner && !delegation && !command) {
      try {
        const currentSession = await sessionStore.ensureSession(ctx.session_id, {
          ...(requestedPartitionId ? { partition_id: requestedPartitionId } : {}),
        });
        projectedSessionCreatedAt = currentSession.created_at;
        contextStart = historyStart(currentSession.messages, blocked);
        let projection = await sessionStore.projectContext(ctx.session_id, message, contextStart);
        if (!contextStart && projection.stats.needs_compaction && turnFolderEpoch === folderEpoch) {
          const compacted = await background.run("compression", () => sessionStore.compactSession(ctx.session_id, {
            mode: "auto",
            ...compressionGateway(),
          }));
          if (compacted.compacted && compacted.checkpoint) {
            // Validation may still return a non-stream response. Writing here
            // would commit implicit HTTP headers before startSse.
            autoCompaction = { checkpoint: compacted.checkpoint, stats: compacted.stats };
            projection = await sessionStore.projectContext(ctx.session_id, message);
          }
        }
        ctx.session_window = { ...projection.session_window };
      } catch (err) {
        emitLog(
          "warn",
          "session_project_failed",
          `加载或压缩会话上下文失败：${err instanceof Error ? err.message : String(err)}`,
          { session_id: ctx.session_id },
        );
      }
    }

    // G2: 解析本轮主人主动上传的临时附件（访客忽略；放进独立 attachments_context 由编排器放入 user/dynamic 数据段，严禁混入 system 角色）
    if (resolvedAttachments.length) {
      const attBlock = formatAttachmentsForPrompt(resolvedAttachments);
      if (attBlock.length > 0) {
        ctx.session_window = {
          ...(ctx.session_window ?? { recent_turns: 0 }),
          recent_turns: ctx.session_window?.recent_turns ?? 0,
          attachments_context: attBlock,
        };
      }
    }

    // 插件 Hook 只贡献提示文字，不改变身份、作用域或权限判定。
    if (!delegation && !command) try {
      const hookResult = await runtime.plugin_host.dispatchHook(
        "context.assemble",
        ctx,
        {
          scope:
            activePartitionScope ??
            activeScopeFor(config, ctx.viewer.role, ctx.location.workspace_id),
        },
      );
      if (hookResult.notes.length > 0) {
        const existing = ctx.session_window?.summary;
        ctx.session_window = {
          ...(ctx.session_window ?? { recent_turns: 0 }),
          recent_turns: ctx.session_window?.recent_turns ?? 0,
          summary: [...(existing ? [existing] : []), ...hookResult.notes].join("\n"),
        };
      }
    } catch {
      // Hook 失败不影响主流程，也不能让请求因此获得额外权限。
    }

    const turnAbort = new AbortController();
    let followUp: FileFollowUp | undefined;
    const resumeId = body.value.work_task_id;
    if (resumeId === undefined && owner && ctx.session_window) {
      const messages = (await sessionStore.ensureSession(ctx.session_id)).messages.slice(contextStart);
      if (messages.at(-1)?.file_receipt) {
        const active = config.workspaces.find(item => item.id === ctx.location?.workspace_id);
        const root = active && approvalRoot(active.id);
        if (active && root && ctx.viewer.visible_scopes.includes(active.visibility)) {
          followUp = fileFollowUp(ctx, messages, fileBinding(ctx.viewer.user_id, active.id, root));
        }
        if (followUp?.kind === "continue") {
          if (permissionMode === "read_only" || deployment.mode !== "local" ||
              !noteScopeForWorkspace(config, followUp.workspace_id) || !runtime.tools.has(LOCAL_NOTES_TOOL_NAME)) {
            followUp = undefined;
          } else {
            permissionMode = "controlled_write";
          }
        }
        if (followUp?.kind === "read_back" || (!followUp && isFileContinuation(message))) permissionMode = "read_only";
      }
    }
    let emittedDelta = false;
    let capturedRouteReason: string | undefined;
    let task: WorkRun | undefined;
    let officeCorrections:OfficeCorrections;
    let independentReading = "";
    const delivery = literalTargets(message, intent);
    const trackWork = owner && deployment.mode === "local" && isDirectLoopback(req) && !hasProxyHeaders(req) &&
      !isIsolatedTestDataDir && permissionMode !== "read_only" && interactionMode === "work";
    if (resumeId !== undefined && (!trackWork || typeof resumeId !== "string" || !resumeId)) {
      return sendFailure(res, 403, "WORK_TASK_FORBIDDEN");
    }
    // Intent hints can miss a request. A write still needs a journal before
    // the first mutation, even when we didn't pre-plan the turn as an edit.
    const startWork = () => work.begin(requestedSkill.name ? { ...ctx, message: originalMessage } : ctx, {
      engineering: intent.engineering, required: intent.requiresRun, addTests: intent.addTests,
      // Expected outputs can block a premature completion even if the user
      // permits additional files, or named them in separate instructions.
      ...(delivery.outputs.size && (delivery.outputs.size > 1 || delivery.minimum > 1 || delivery.creations.size)
        ? { expected: [...delivery.outputs] } : {}),
      minimumFiles: delivery.minimum, reviewAfterApproval:delivery.reviewAfterApproval,
      ...(selectedPartition && !ctx.location?.workspace_id && allowedAutoWriteWorkspaces
        ? { rootTargets: rootTargets(message, delivery.outputs,
            config.workspaces.filter(ws => allowedAutoWriteWorkspaces!.has(ws.id))) } : {}),
      partition: selectedPartition?.id ?? null, attachments: resolvedAttachments.map(item => item.attachment_id),
      allowed: allowedAutoWriteWorkspaces,
    }, permissionMode === "auto_write", resumeId, resumeRevision);
    const turnTools = permissionMode === "auto_write"
      ? new AutoWriteToolRuntime(runtime.tools, (toolCtx, call, correctGenerated) =>
          serializeWorkspaceMutation(async () => {
            if (trackWork && !task) task = await startWork();
            return autoApproveNote(toolCtx, call, {
              task,
              correctGenerated,
              signal: turnAbort.signal,
              ...(allowedAutoWriteWorkspaces ? { allowedWorkspaceIds: allowedAutoWriteWorkspaces } : {}),
            });
          }),()=>officeCorrections)
      : runtime.tools;
    const capturing = new ApprovalCapturingRuntime(delegation?.tools ?? turnTools, (workspaceId) => noteScopeForWorkspace(config, workspaceId));
    const permittedTools =
      permissionMode === "read_only" ? new ReadOnlyToolRuntime(capturing) : capturing;
    const effectiveTools = delegation ? capturing : followUp ? new FileFollowUpRuntime(permittedTools, followUp)
      : extensions && owner && interactionMode === "work" && permissionMode !== "auto_write" &&
        isLocalExtensionRequest(req)
        ? withExtensions(permittedTools, extensions, ctx, activeAudit, message, turnAbort.signal, command)
        : permittedTools;
    if (command && (!allowedStore?.active(command.grant) || !effectiveTools.has("plugin.run"))) {
      return sendFailure(res, 400, "PLUGIN_UNAVAILABLE");
    }
    if (requestedSkill.stillAllowed && !requestedSkill.stillAllowed(effectiveTools)) {
      return sendFailure(res, 400, "SKILL_UNAVAILABLE");
    }
    const modelForTools = allowedStore && !delegation && !followUp && !command && !requestedSkill.name
      ? modelRegistry.getActiveEmbeddingTarget() : undefined;
    const endpointForTools = modelForTools && !modelForTools.api_key && localSemanticEndpoint(modelForTools);
    const toolDiscovery = endpointForTools && modelForTools ? new ToolDiscovery({
      owner: ctx.viewer.user_id, signal: turnAbort.signal, cache: toolVectors, endpoint: endpointForTools,
      startIndex: () => background.start("tool_catalog"),
      isCurrent: () => {
        if (serverClosed) return false;
        const current = modelRegistry.getActiveEmbeddingTarget();
        return !current.api_key && current.protocol === modelForTools.protocol && current.base_url === modelForTools.base_url &&
          current.model_id === modelForTools.model_id && current.dimensions === modelForTools.dimensions &&
          current.weights_revision === modelForTools.weights_revision;
      },
    }) : undefined;
    const activeBaseLlm =
      options.llm ?? (modelRegistry.getRoutingSummary().configured ? dynamicLlm : baseDeps.llm);
    let effectiveLlm: LlmGateway | undefined = activeBaseLlm;
    let allowWorkEscalation = true;
    if (owner && pinnedModelId && !options.llm) {
      const pinnedTarget = modelRegistry.resolvePinnedLlmTarget(pinnedModelId);
      if (pinnedTarget) {
        effectiveLlm = createSingleTargetGateway(pinnedTarget);
      }
      const pinnedModel = modelRegistry
        .getVerifiedLlmModels()
        .find((item) => item.id === pinnedModelId || item.model_id === pinnedModelId);
      if (pinnedModel && pinnedModel.capabilities.tools === false) {
        allowWorkEscalation = false;
      }
    } else if (activeBaseLlm && modelOverride !== "auto") {
      effectiveLlm = createModelOverrideGateway(activeBaseLlm, modelOverride);
      if (!options.llm && modelRegistry.getRoutingSummary().configured) {
        const routing = modelRegistry.getSnapshot().routing;
        const targetId = modelOverride === "fast" ? routing.fast_model_id : routing.main_model_id;
        const targetModel = modelRegistry.getVerifiedLlmModels().find((item) => item.id === targetId);
        if (targetModel && targetModel.capabilities.tools === false) {
          allowWorkEscalation = false;
        }
      }
    } else if (!options.llm && modelRegistry.getRoutingSummary().configured) {
      const routing = modelRegistry.getSnapshot().routing;
      const defaultId = routing.smart_routing_enabled ? routing.fast_model_id : routing.default_model_id;
      const defaultModel = modelRegistry.getVerifiedLlmModels().find((item) => item.id === defaultId);
      if (defaultModel && defaultModel.capabilities.tools === false) {
        allowWorkEscalation = false;
      }
    }
    if (imageGateway) effectiveLlm = imageGateway;
    let pdfDenial: PdfDenial | undefined;
    if (effectiveLlm && verifyPdfDispatch) {
      const recipient = effectiveLlm;
      const verify = verifyPdfDispatch;
      effectiveLlm = {
        async generate(...args) {
          // Do not let orchestration retries or fallback replies revive a denied turn.
          if (!pdfDenial) {
            const denial = await verify().catch(() => ({ status: 409, code: "ORIGINAL_CHANGED" }));
            if (denial) pdfDenial ??= denial;
          }
          if (pdfDenial) turnAbort.abort();
          if (turnAbort.signal.aborted) throw new LlmGatewayError("ABORTED", pdfDenial?.code ?? "ABORTED");
          return recipient.generate(...args);
        },
      };
    }
    const exchangeEpoch = learningEpoch;
    const learnFromExchange = owner && permissionMode !== "read_only" &&
      (!requestedPartitionId || !!selectedPartition) && activeHarness.safety.auto_extract_profile_drafts &&
      resolvedAttachments.length === 0;
    // 纵深防御：公开访客请求绝不挂载 userProfile；主人处于 read_only 模式时保留只读 exportProfile/listEntries，仅屏蔽写入方法。
    const effectiveUserProfile = !owner
      ? undefined
      : permissionMode === "read_only" && baseDeps.userProfile
        ? {
            exportProfile: baseDeps.userProfile.exportProfile.bind(baseDeps.userProfile),
            ...(typeof baseDeps.userProfile.listEntries === "function"
              ? { listEntries: baseDeps.userProfile.listEntries.bind(baseDeps.userProfile) }
              : {}),
          }
        : baseDeps.userProfile && services.profile_user
          ? {
              ...baseDeps.userProfile,
              extractImplicitDrafts: (context: RequestContext, text: string) =>
                services.profile_user!.extractImplicitDrafts(context, text, recentProfileConversations, {
                  defer: work => {
                    pendingExtractions++;
                    const done = () => { pendingExtractions--; };
                    trackProfileJob(work.then(done, done));
                  },
                  canLearn: () => learnFromExchange && exchangeEpoch === learningEpoch &&
                    turnFolderEpoch === folderEpoch && isAutoProfileSyncEnabled(),
                  partition_id: selectedPartition?.id ?? null,
                }),
            }
          : baseDeps.userProfile;
    const capturedProfileHints: Array<{
      entry_id: string;
      category: string;
      label?: string;
      value: string;
    }> = [];
    const seenHintIds = new Set<string>();
    const deps: OrchestratorDeps = {
      ...baseDeps,
      controlledFileReview: permissionMode === "controlled_write",
      fileReadOnly: permissionMode === "read_only",
      readOnlyForScope,
      ...(followUp ? { fileFollowUp: followUp } : {}),
      async agentLoopNotes(loopCtx) {
        const notes = [...(await baseDeps.agentLoopNotes?.(loopCtx) ?? [])];
        if (loopCtx.viewer.role !== "owner") return notes;
        if (intent.limits?.manual && !intent.limits.proposedFormat && permissionMode === "controlled_write") {
          notes.push("本轮有局部保护要求。内容明确时请使用精确修订工具提交最小差异，系统会显示差异并逐项请求主人确认。仅描述拟议操作不会发起审批。仍有歧义时先询问。");
        }
        if (followUp?.kind === "continue") {
          const scope = noteScopeForWorkspace(config, followUp.workspace_id);
          return [...notes, `上一份文件已确认创建，不要重复提交。根据原用户要求，本轮只提出下一份文件的创建申请，仍须主人确认。workspace_id=${followUp.workspace_id}，scope=${scope}，rel_path=${followUp.paths[0]}。如果缺原始要求，请先说明，勿猜测内容。`];
        }
        if (followUp?.kind === "read_back") {
          return [...notes, `根据本轮读取的实际内容核对上次文件操作。上轮回执只说明当时结果。工作区 ${followUp.workspace_id}，核对文件 ${followUp.paths.join("、")}。`];
        }
        const canVerify = isDesktopHost && permissionMode !== "read_only" &&
          runtime.plugin_host.isEnabled(DESKTOP_VERIFIER_PLUGIN_ID);
        if (canVerify && !intent.avoidRun) {
          notes.push("可用 verifier.run_script 提出白名单脚本验证，每次执行均须主人明确确认，即使启用了 auto_write。");
        }
        const scopeIds = new Set(loopCtx.viewer.visible_scopes);
        const readable = config.workspaces.filter((ws) => scopeIds.has(ws.visibility) &&
          (!folderStatus || !activityBlock(folderStatus, ws.id)) &&
          (!loopCtx.location?.workspace_id || loopCtx.location.workspace_id === ws.id) &&
          (!selectedPartition || selectedPartition.roots.some((root) => root.workspace_id === ws.id)));
        const readGuidance = [
          readable.length ? `可读 workspace_id：${readable.map((ws) => ws.id).slice(0, 16).join("、")}。` : "",
          "目录只展示样本，浏览用 workspace.list_files。已知路径用 workspace.read_file，读结尾用 tail_lines。查名称用 catalog.query 的 name_contains。仅编目（catalog-only）目录可按路径读，workspace.search_files 的正文搜索只覆盖小型纯文本。",
        ].join("");
        const forbidden = "禁止删除文件、写入只读或公开工作区、写入 .env、密钥或二进制文件，以及执行任意 Shell 命令或代码。";
        const localNotesEnabled = runtime.plugin_host.isEnabled(LOCAL_NOTES_PLUGIN_ID);
        const researchEnabled = runtime.plugin_host.isEnabled(RESEARCH_AGENT_PLUGIN_ID);
        const canWriteNotes = deployment.mode === "local" && permissionMode !== "read_only" &&
          (localNotesEnabled || researchEnabled);
        if (!canWriteNotes) {
          const workspace = selectedPartition ? `「${selectedPartition.name}」` : "可见工作区";
          const limits = readOnlyForScope ? "修改范围不明，本轮只能核对资料，不能写入或提交审批。不要推断工作区权限。" :
            canVerify ? "本轮工具无法直接修改文件。" : `本轮对${workspace}仅能进行只读操作。`;
          return [...notes, readGuidance, limits + forbidden];
        }
        const writableWorkspaces = readable.filter((ws) => {
          if (!isWorkspaceOwnerWritable(ws)) return false;
          const writeScope = noteScopeForWorkspace(config, ws.id);
          return writeScope !== null && scopeIds.has(writeScope);
        });
        const writableIds = new Set(writableWorkspaces.map(({ id }) => id));
        const writableTargets = writableWorkspaces.map(
          ({ id }) => `${id} (scope: ${noteScopeForWorkspace(config, id)})`,
        );
        const defaultTarget = writableWorkspaces.some(({ id }) => id === DEFAULT_NOTES_WORKSPACE_ID)
          ? `仅未指定位置的个人笔记可默认写在 ${DEFAULT_NOTES_WORKSPACE_ID}。项目交付必须使用选中的工作区，禁止改写成笔记。`
          : "";
        const writeGuidance = permissionMode === "auto_write"
          ? "本轮已启用 auto_write（自动写入·免确认），符合条件的写入会自动执行并记录审计日志。"
          : "受控写入模式下，每次写入均需人工明确确认。";
        if (task && loopCtx.location?.workspace_id && writableIds.has(loopCtx.location.workspace_id)) {
          const id = loopCtx.location.workspace_id;
          return [...notes, "本轮可写 workspace_id=" + id + "，scope=" + noteScopeForWorkspace(config, id) +
            "。已知路径用 workspace.read_file，找文件名用 workspace.search_files 的 path_pattern。只用提供的工具。" + writeGuidance + forbidden];
        }
        const guidance = [
          readGuidance,
          `${defaultTarget}当前可写工作区（workspace_id 和 scope）：${writableTargets.join("、") || "无"}。` +
            "支持笔记、纯文本源码和数据文件（例如 .md、.txt、.py、.ts、.js、.rs、.json、.yaml、.csv）。" +
            (localNotesEnabled ? "使用 local_notes.write 创建或追加文件。" : "") +
            (researchEnabled || localNotesEnabled ? "仅限纯文本内容用 " +
              (researchEnabled ? RESEARCH_PATCH_TOOL : LOCAL_PATCH_TOOL) + " 精确修订并保留 .savalet-bak 备份。" : "") +
            writeGuidance + forbidden,
        ];
        if (selectedPartition) {
          const { name } = selectedPartition;
          const roots = readable.map(({ id: workspace_id, visibility }) => {
            const writeScope = noteScopeForWorkspace(config, workspace_id);
            const writable = writableIds.has(workspace_id);
            return {
              writable,
              label: `${workspace_id} (scope: ${writeScope ?? visibility}，${writable ? "可写" : "只读"})`,
            };
          });
          guidance.push(
            `当前对话工作区为「${name}」（${roots.some(({ writable }) => writable) ? "可写" : "只读"}）。根工作区：${roots.map(({ label }) => label).join("、") || "无"}。`,
          );
        }
        return [...notes, ...guidance];
      },
      ...(effectiveLlm ? { llm: effectiveLlm } : {}),
      ...(images.length ? { images } : {}),
      allowWorkEscalation,
      userProfile: effectiveUserProfile,
      ...(owner && activePartitionScope?.startsWith("ws:") ? { selectedProfileScope: activePartitionScope } : {}),
      ...(owner
        ? {
            onProfileHints: (drafts: UserProfileEntry[]) => {
              for (const draft of drafts) {
                if (capturedProfileHints.length >= 3) break;
                if (!draft || draft.status !== "draft" || seenHintIds.has(draft.entry_id)) continue;
                seenHintIds.add(draft.entry_id);
                capturedProfileHints.push({
                  entry_id: draft.entry_id,
                  category: draft.category,
                  ...(draft.label ? { label: draft.label } : {}),
                  value: draft.value,
                });
              }
            },
          }
        : {}),
      annotations: createAnnotationLookup(annotationStore, resolvedSqlitePath),
      ...(owner && !activeHarness.safety.allow_web_search
        ? { webTools: undefined, webSearch: undefined }
        : {}),
      ...(owner
        ? {
            harnessConfig: {
              ...activeHarness.instructions,
              ...activeHarness.orchestration,
              auto_extract_profile_drafts: learnFromExchange,
            },
          }
        : {}),
      ragConfig: effectiveRagConfig,
      ...(owner && deployment.mode === "local" && !resolvedAttachments.length && !requestedPartitionId && {
        preferenceReview: (client: string) => agentLearning?.preferenceReview(client),
      }),
      profile_embedding: owner && effectiveRagConfig.preference_embedding_enabled
        ? profileEmbeddingEndpoint(modelRegistry.getActiveEmbeddingTarget()) : null,
      ...(activeRerankExecutor ? { rerank: activeRerankExecutor } : {}),
      tools: effectiveTools,
      ...(toolDiscovery && { toolDiscovery }),
      ...(requestedSkill.name && { requestedSkill: requestedSkill.name }),
      ...(command && { requestedPlugin: true }),
      signal: turnAbort.signal,
      ...(stream
        ? {
            onTrace: (event) => {
              if (event.type === "route") {
                capturedRouteReason = event.reason;
                writeSseEvent(res, "route", {
                  route: event.route,
                  reason: event.reason,
                  model_tier: event.model_tier,
                });
              } else if (event.type === "thinking_delta") {
                writeSseEvent(res, "thinking_delta", { text: redactText(event.text) });
              } else if (event.type === "thinking_done") {
                writeSseEvent(res, "thinking_done", {
                  text: redactText(event.text),
                  duration_ms: event.duration_ms,
                });
              } else if (event.type === "tool_start") {
                if (event.tool_name === "mode.switch_to_work") {
                  emittedDelta = false;
                }
                writeSseEvent(res, "tool_start", {
                  call_id: event.call_id,
                  tool_name: event.tool_name,
                  label: redactText(event.label ?? "").slice(0, 64),
                  summary: redactText(event.summary ?? "").slice(0, 160),
                });
              } else if (event.type === "tool_end") {
                writeSseEvent(res, "tool_end", {
                  call_id: event.call_id,
                  tool_name: event.tool_name,
                  label: redactText(event.label ?? "").slice(0, 64),
                  status: event.status,
                  duration_ms: event.duration_ms,
                  result_summary: redactText(event.result_summary ?? "").slice(0, 160),
                  ...(event.preview
                    ? { preview: redactText(event.preview).slice(0, 240) }
                    : {}),
                });
              } else if (event.type === "text_delta") {
                emittedDelta = true;
                writeSseEvent(res, "delta", { text: redactText(event.text) });
              }
            },
          }
        : {}),
    };

    // Delegation is a single text-only turn. Build a minimal dependency set
    // instead of leaking normal Work context or tools into this model call.
    const turnDeps: OrchestratorDeps = delegation ? {
      ipc: options.ipc, audit: activeAudit, llm: effectiveLlm, tools: capturing,
      signal: turnAbort.signal, onTrace: deps.onTrace, agentDelegation: true,
      harnessConfig: { ...activeHarness.orchestration, auto_extract_profile_drafts: false },
      agentLoopNotes: async () => [
        "主人仅在本轮允许提出一次外部咨询。需要独立分析时调用 agent.delegate，指定用户要求且已配置的 Agent，否则选择合适的一个。不得替换用户点名的不可用 Agent。只发送本轮必要的纯文本，不包含隐私。缺少资料、无需外部帮助或不宜转发时，直接说明，不能声称已经外发。",
      ],
    } : deps;
    if (delegation) ctx.location = { kind: "local" };
    let answer: Answer;
    let sseKeepaliveTimer: ReturnType<typeof setInterval> | undefined;
    const stopSseKeepalive = (): void => {
      if (sseKeepaliveTimer) {
        clearInterval(sseKeepaliveTimer);
        sseKeepaliveTimer = undefined;
      }
    };
    const onResponseClosed = (): void => {
      stopSseKeepalive();
      if (!res.writableEnded) {
        turnAbort.abort();
      }
    };
    if (owner && turnFolderEpoch !== folderEpoch) return sendFailure(res, 503, "WORKSPACE_ACTIVITY_UNAVAILABLE");
    if (trackWork && (intent.change || resumeId)) {
      try {
        task = await serializeWorkspaceMutation(startWork);
        const run = task;
        if (permissionMode==="auto_write" && !resumeId && !delegation && !followUp && !intent.limits?.manual) {
          officeCorrections=work.officeCorrections(run,ctx,delivery.creations);
        }
        deps.workCheckpoint = {
          done: run.files.map(f => f.path), seen: [...run.seen], onRead: path => work.note(run, path),
          ...(run.partitionBinding && !run.workspace ? { roots: {
            done: run.files.map(({workspace,path}) => ({workspace,path})), expected: run.rootTargets ?? [],
          } } : {}),
          ...(officeCorrections ? {officeCorrections:officeCorrections.menu} : {}),
          ...(delivery.compareEdits && !ctx.strict_grounding && ctx.location?.workspace_id && !resolvedAttachments.length ? {
            recordRead: (call,result) => work.recordRead(run,ctx,call,result),
            compare: () => work.compare(run,ctx),
          } : {}),
          onReadAnswer: text => { independentReading = text; },
          testEdit: !!run.testEdit,
          repeatedPatch: (workspace,path,target,replacement) => work.repeatedPatch(run,workspace,path,target,replacement),
          verified: (workspace, path) => run.files.some(f =>
            f.workspace === workspace && f.path === path && f.pending === undefined),
        };
      } catch (error) {
        const failed = workCheckFailure(error);
        return sendJson(res, failed.status, failed.body);
      }
    }
    // SSE 必须在校验通过后立即建流，避免模型耗时期间浏览器只能干等。
    if (stream) {
      startSse(res);
      writeSseEvent(res, "start", {
        request_id: ctx.request_id,
        session_id: ctx.session_id,
        role: ctx.viewer.role,
      });
      if (autoCompaction) writeSseEvent(res, "compacted", autoCompaction);
    }

    res.once("close", onResponseClosed);
    if (res.destroyed) turnAbort.abort();
    const startSseKeepalive = () => {
      if (!stream) return;
      sseKeepaliveTimer = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          stopSseKeepalive();
          return;
        }
        res.write(": keepalive\n\n");
      }, 15_000);
      sseKeepaliveTimer.unref?.();
    };
    startSseKeepalive();
    const activity = owner && deployment.mode === "local"
      ? background.start(interactionMode === "work" ? "work" : "chat") : undefined;
    // Do not report completion before readback/rollback, or if the client
    // still needs to authorize a proposed change.
    if (activity) res.once("close", () => activity.finish(res.writableFinished ? "failed" : "discard"));
    try {
      answer = await handler(ctx, turnDeps);
      if (pdfDenial) throw new LlmGatewayError("ABORTED", pdfDenial.code);
    } catch (error) {
      activity?.finish(turnAbort.signal.aborted ? "discard" : "failed");
      stopSseKeepalive();
      if (task) await serializeWorkspaceMutation(() => work.finish(task!, ctx, permissionMode === "auto_write", "INTERNAL_ERROR"));
      const reasonCode = pdfDenial?.code ?? (error instanceof LlmGatewayError ? error.code : "INTERNAL_ERROR");
      logEvent(options.logger, {
        event: "chat_failed",
        request_id: ctx.request_id,
        role: ctx.viewer.role,
        reason_code: reasonCode,
      });
      if (stream) {
        if (!res.headersSent) startSse(res);
        writeSseEvent(res, "error", { reason_code: reasonCode });
        res.end();
      } else {
        sendFailure(res, pdfDenial?.status ?? (reasonCode === "TIMEOUT" ? 504 : 500), reasonCode);
      }
      return;
    } finally {
      stopSseKeepalive();
      res.off("close", onResponseClosed);
    }

    const rawApprovals = capturing.takePendingApprovals();
    // A captured tool request may precede a failure in the orchestrator.
    // Never register such proposals or keep a broken turn awaiting approval.
    const orchestrationFailed = answer.warnings.includes("ORCHESTRATOR_ERROR");
    if (orchestrationFailed) rawApprovals.length = 0;
    const disconnected = () => turnAbort.signal.aborted || res.writableEnded || res.destroyed;
    if (delegation && !rawApprovals.length) {
      answer = { ...answer, text: "本轮未向外部 Agent 发送任务。\n\n" + answer.text };
    }
    if (trackWork && !task && rawApprovals.some(item =>
        [LOCAL_NOTES_TOOL_NAME, RESEARCH_PATCH_TOOL, LOCAL_PATCH_TOOL].includes(item.tool_name))) {
      task = await serializeWorkspaceMutation(startWork);
    }
    const failure = orchestrationFailed ? "ORCHESTRATOR_ERROR" : answer.warnings.find(code =>
      /^(?:LLM_ERROR|WORK_INTERRUPTED|BUDGET_EXHAUSTED|WRITE_READBACK_MISMATCH|TOOL_FAILED_REPEATED|TOOL_DENIED_REPEATED|EMPTY_MODEL_RESPONSE|ABORTED|NO_WRITE_RECEIPT|TOOL_ARGS_INVALID:unstructured|WORK_WRITE_FAILED|WORK_INCOMPLETE|LLM_GATEWAY_NOT_CONFIGURED)/.test(code));
    if (task) {
      const state = await serializeWorkspaceMutation(() =>
        work.finish(task!, ctx, permissionMode === "auto_write", disconnected() ? "ABORTED" : failure, rawApprovals.length > 0,
          answer.warnings.includes("WORK_REVIEW_PENDING")));
      if (state.stage !== "approval") rawApprovals.length = 0;
      if (state.stage === "rolled_back" || state.stage === "conflict") {
        const cause = failure?.startsWith("LLM_ERROR") && answer.text.includes("HTTP 402") ? "模型计费请求失败（HTTP 402），请检查余额或切换模型。" :
          failure === "BUDGET_EXHAUSTED" ? "本轮已达到执行上限。" :
          failure?.startsWith("LLM_ERROR") ? "模型调用中断。" :
          failure === "WORK_WRITE_FAILED" ? "部分文件未能写入。" :
          answer.warnings.includes("WORK_COMPARISON_UNAVAILABLE") ? "缺少可核对的原始数值，不能从现值推断。请主人核对变更前的数据。" :
          state.reason === "WORK_INCOMPLETE" ? "指定的文件尚未全部交付。" :
          failure === "WRITE_READBACK_MISMATCH" ? "文件回读与预期不符。" : "任务中断。";
        const detail = state.stage === "rolled_back"
          ? "已回滚本次任务的 " + state.files.length + " 个文件。进度已保留，可从断点继续。"
          : "文件或权限有变化，已停止操作。请先核对工作区" + (state.conflict ? "中的 " + state.conflict : "") + "。";
        const reading = state.stage === "rolled_back" && independentReading && answer.text.includes(independentReading) &&
          !state.files.some(file => independentReading.includes(file)) ? "\n\n" + independentReading : "";
        answer = { ...answer, text: cause + detail + reading, warnings: [...answer.warnings, "WORK_" + state.stage.toUpperCase()] };
      } else if (state.stage === "paused" && state.files.length && state.reason === "CONTINUE" && task.addTests) {
        answer = { ...answer, text: "文件已回读，尚未观察到要求的测试修改。任务已暂停，可从断点继续。",
          warnings: [...answer.warnings, "WORK_TEST_EDIT_PENDING"] };
      } else if (state.files.length && state.verification !== "passed" && !rawApprovals.length) {
        const unsupported = /(?:测试|用例|构建|编译|脚本).{0,12}(?:均通过|已通过|全部通过|全部成功|运行成功|执行成功|全绿)|\b(?:tests?|build|checks?) (?:all )?(?:pass(?:ed)?|succeeded|successful)\b/i.test(answer.text);
        if (state.reason === "TESTS_PENDING" || unsupported) {
          const summary = unsupported ? "已写入 " + state.files.join("、") + "。" : answer.text;
          answer = {
            ...answer,
            text: summary + "\n\n文件已回读，尚无通过测试的执行回执。",
            warnings: [...answer.warnings, "TESTS_PENDING"],
          };
        }
      }
    }

    if (!owner) {
      addGuestTokens(answer.usage.input_tokens + answer.usage.output_tokens);
    }
    let sessionContext:
      | {
          session_id: string;
          title: string;
          assistant_message_id: string;
          stats: SessionContextStats;
          compacted_checkpoint?: CompactionCheckpoint;
        }
      | undefined;
    // Responses can stream concurrently. Publish whole pairs in the order
    // accepted, after file verification and outside the workspace mutex.
    if (ownerTurn?.previous && !disconnected()) {
      startSseKeepalive();
      const previous = ownerTurn.previous;
      await new Promise<void>(resolve => {
        const ready = () => { res.off("close", ready); resolve(); };
        res.once("close", ready);
        void previous.then(ready);
      });
      stopSseKeepalive();
    }
    if (owner && !disconnected()) {
      try {
        const recordedMessage =
          resolvedAttachments.length > 0
            ? `[已附加文件：${resolvedAttachments.map((a) => a.file_name).join("、")}]\n${originalMessage}`
            : originalMessage;
        // A grant covers this Work turn, not future automatic context or profile learning.
        const externalLookup = answer.trace?.some(step => step.tool_name === "dsh.search");
        const recorded = await sessionStore.recordExchange(ctx.session_id, {
          expected_created_at: projectedSessionCreatedAt,
          context_start: contextStart,
          ...(needsSourceScope(answer) ? { source_folders: config.workspaces
            .filter(ws => !blocked.has(ws.id) && workspaceScopeAliases(ws).some(scope => ctx.viewer.visible_scopes.includes(scope)))
            .map(ws => ws.id) } : {}),
          user_message: recordedMessage,
          exclude_from_profile: !learnFromExchange || !!externalLookup,
          ...((command || externalLookup) && { exclude_from_context: true }),
          user_created_at: ctx.received_at,
          answer,
          partition_id: selectedPartition?.id ?? null,
          ...(capturedRouteReason ? { route_reason: capturedRouteReason } : {}),
        });
        sessionContext = {
          session_id: recorded.session.session_id,
          title: recorded.session.title,
          assistant_message_id: recorded.assistant_message_id,
          stats: recorded.stats,
          ...(autoCompaction ? { compacted_checkpoint: autoCompaction.checkpoint } : {}),
        };
        // 独立批次从第一条消息计时，不等待扫描或后续对话。
        if (learnFromExchange && exchangeEpoch === learningEpoch) chatQueue.schedule(180);
      } catch (err) {
        emitLog(
          "warn",
          "session_save_failed",
          `保存会话消息失败：${err instanceof Error ? err.message : String(err)}`,
          { session_id: ctx.session_id },
        );
      }
    }

    // The client can also disconnect while verifying files or saving the
    // exchange. Never register a proposal that we can no longer send.
    if (disconnected()) {
      if (task && rawApprovals.length) work.cancel(ctx.viewer.user_id, ctx.session_id, task, "ABORTED");
      if (sessionContext) {
        for (const item of rawApprovals) {
          try {
            await sessionStore.settleApproval(ctx.session_id, sessionContext.assistant_message_id, item.call_id,
              item.tool_name, "cancelled", "已中断", "连接中断，本次提案未送达，未执行。");
          } catch {
            emitLog("warn", "approval_history_failed", "连接中断，本次提案未送达，回执未能保存到对话。");
          }
        }
      }
      return;
    }
    const approvals = delegation ? delegation.register(ctx, sessionContext?.assistant_message_id, rawApprovals) : owner
      ? approvalRegistry.register(ctx.viewer.user_id, ctx.session_id, sessionContext?.assistant_message_id, rawApprovals,
          task ? { id: task.id, attempt: task.attempt } : undefined)
      : [];
    if (delegation && rawApprovals.length && !approvals.length) {
      writeSseEvent(res, "error", { reason_code: "AGENT_APPROVAL_UNAVAILABLE" });
      res.end();
      return;
    }
    const incomplete = failure || answer.warnings.some(code =>
      ["WORK_ROLLED_BACK", "WORK_CONFLICT", "WORK_TEST_EDIT_PENDING", "TESTS_PENDING"].includes(code));
    activity?.finish(incomplete ? "failed" : approvals.length ? "discard" : "completed");
    const pdfSources = resolvedAttachments.filter(item => item.pdf_pages).map(item => ({
      attachment_id: item.attachment_id, file_name: item.file_name, ...item.pdf_location,
    }));
    const modeFields = {
      ...(pdfSources.length ? { pdf_sources: pdfSources } : {}),
      ...(task ? { work_task: work.view(task) } : {}),
      interaction_mode: answer.interaction_mode ?? interactionMode,
      ...(answer.escalated_to_work
        ? { escalated_to_work: true, escalation_reason: answer.escalation_reason }
        : {}),
    };
    if (!stream) {
      sendJson(res, 200, {
        request_id: ctx.request_id,
        session_id: ctx.session_id,
        role: ctx.viewer.role,
        ...modeFields,
        answer,
        approvals,
        ...(sessionContext ? { session_context: sessionContext } : {}),
        ...(owner && capturedProfileHints.length > 0 ? { profile_hints: capturedProfileHints } : {}),
      });
      return;
    }

    // 零模型直出或非流式 Mock 没有 text_delta 时，按原逻辑补发正文分片。
    if (!emittedDelta) {
      for (const chunk of splitChunks(answer.text, SSE_CHUNK_CHARS)) {
        if (res.writableEnded || res.destroyed) return;
        writeSseEvent(res, "delta", { text: chunk });
      }
    }
    for (const approval of approvals) {
      writeSseEvent(res, "approval", approval);
    }
    writeSseEvent(res, "done", {
      ...modeFields,
      answer,
      approvals,
      ...(sessionContext ? { session_context: sessionContext } : {}),
      ...(owner && capturedProfileHints.length > 0 ? { profile_hints: capturedProfileHints } : {}),
    });
    res.end();
  }

  function requireOwner(
    req: IncomingMessage,
    res: ServerResponse,
  ): boolean {
    if (config.local_admin.enabled && authenticateOwner(req).authenticated) return true;
    sendFailure(res, 403, "AUTH_REQUIRED");
    logEvent(options.logger, {
      event: "admin_denied",
      ip_hash: hashClientKey(clientIp(req)),
      path: new URL(req.url ?? "/", "http://localhost").pathname,
    });
    return false;
  }

  function requireLocalMachineAdmin(req: IncomingMessage, res: ServerResponse): boolean {
    if (deployment.mode === "local" && isDirectLoopback(req)) return true;
    sendFailure(res, 403, "ACTION_FORBIDDEN");
    return false;
  }

  // Called only after requireOwner. An ordinary model edit never supplies an
  // arbitrary space tag. Rotating a space also requires a direct local request.
  function embeddingRevisionRequest(req: IncomingMessage, body: Record<string, unknown>, saving: boolean) {
    if ((body.mark_weights_changed === undefined || body.mark_weights_changed === false) &&
        body.weights_revision === undefined && body.expected_weights_revision === undefined) return {};
    if (deployment.mode !== "local" || !isLocalExtensionRequest(req)) {
      throw new ModelRegistryError(403, "ACTION_FORBIDDEN", "请在本机设置中标记模型权重变更");
    }
    const expected = body.expected_weights_revision;
    if (body.mark_weights_changed !== true || (expected !== null && !validWeightsRevision(expected)) ||
        (saving ? !validWeightsRevision(body.weights_revision) || typeof body.test_token !== "string"
          : body.weights_revision !== undefined)) {
      throw new ModelRegistryError(409, "EMBEDDING_TEST_STALE", "请刷新设置并重新测试向量模型");
    }
    return { mark_weights_changed: true, expected_weights_revision: expected,
      ...(saving && validWeightsRevision(body.weights_revision) ? { weights_revision: body.weights_revision } : {}) };
  }

  function requireDesktopAdmin(req: IncomingMessage, res: ServerResponse, pluginId?: string): boolean {
    if (!requireLocalMachineAdmin(req, res)) return false;
    if (hasProxyHeaders(req) ||
        (authenticateOwner(req).method !== "bearer_token" && !isSameOriginDesktopRequest(req))) {
      sendFailure(res, 403, "ACTION_FORBIDDEN");
      return false;
    }
    if (!isDesktopHost) {
      sendFailure(res, 403, "DESKTOP_ONLY");
      return false;
    }
    if (pluginId && !runtime.plugin_host.isEnabled(pluginId)) {
      sendFailure(res, 403, "PLUGIN_DISABLED");
      return false;
    }
    return true;
  }

  function requireDesktopShell(req: IncomingMessage, res: ServerResponse, plugin?: string): boolean {
    if (!requireDesktopAdmin(req, res, plugin)) return false;
    if (!req.headers.origin || !isSameOriginDesktopRequest(req)) {
      sendFailure(res, 403, "ACTION_FORBIDDEN");
      return false;
    }
    return true;
  }

  async function handleDesktopShell(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!requireDesktopShell(req, res) || !desktopBridge) return;
    if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
    const body = await readJsonBody(req, 1024);
    if (!body.ok || !body.value) return sendFailure(res, body.status, body.error ?? "INVALID_BODY");
    const command = parseDesktopShellRequest(body.value);
    if (!command) return sendFailure(res, 400, "INVALID_ARGUMENTS");
    const dispatch = async () => {
      const enabled = runtime.plugin_host.isEnabled(COMPANION_PLUGIN_ID);
      if (!enabled && command.action !== "connect" && command.action !== "status" &&
          command.action !== "decide" && !(command.action === "preferences" && !command.hotkey)) {
        return sendFailure(res, 403, "PLUGIN_DISABLED");
      }
      try {
        const response = await desktopBridge.request("POST", "/desktop/shell",
          command.action === "connect" ? { ...command, enabled } : command);
        sendJson(res, response.status, response.body ?? {});
      } catch {
        sendFailure(res, 502, "DESKTOP_BRIDGE_UNAVAILABLE");
      }
    };
    // The main window may reconnect while the user uninstalls the companion.
    if (command.action === "connect") await serializeWorkspaceMutation(dispatch);
    else await dispatch();
  }

  async function handleDesktopWindow(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    if (!requireDesktopAdmin(req, res) || !desktopBridge) return;
    if ((req.headers.origin || req.headers.referer || req.headers["sec-fetch-site"]) &&
        !isSameOriginDesktopRequest(req)) {
      return sendFailure(res, 403, "ACTION_FORBIDDEN");
    }
    const action = /^\/api\/admin\/desktop\/window\/(state|minimize|toggle-maximize|close|attention|test-attention|companion-attention)$/.exec(path)?.[1];
    if (!action) return sendFailure(res, 404, "NOT_FOUND");
    const method = action === "state" ? "GET" : "POST";
    if (req.method !== method) return sendMethodNotAllowed(res, method);
    try {
      const response = await desktopBridge.request(method, `/desktop/window/${action}`);
      sendJson(res, response.status, response.body ?? {});
    } catch {
      sendFailure(res, 502, "DESKTOP_BRIDGE_UNAVAILABLE");
    }
  }

  // A native selection grants navigation to this folder for the lifetime of this desktop only.
  const terminalRoots = new Set<string>();
  function terminalDirectory(directory: unknown) {
    const target = resolveWorkspaceDirectory(directory, cwd, "quick-attach", false);
    if (!target.ok) return target;
    const targetReal = realPathOrSelf(target.path);
    const overlapsPublic = config.workspaces.some((workspace) => {
      if (!isPublicWorkspace(workspace.visibility) && workspace.id !== "blog-public") return false;
      const pubRoot = workspaceRoot(workspace, cwd);
      const pubReal = realPathOrSelf(pubRoot);
      return (
        pathsOverlap(target.path, pubRoot) ||
        pathsOverlap(target.path, pubReal) ||
        pathsOverlap(targetReal, pubRoot) ||
        pathsOverlap(targetReal, pubReal)
      );
    });
    return overlapsPublic ? { ok: false, error: "SCOPE_FORBIDDEN" } as const : target;
  }

  async function browseTerminal(req: IncomingMessage, res: ServerResponse) {
    if (!requireDesktopAdmin(req, res, HARNESS_DOCK_PLUGIN_ID) || !desktopBridge) return;
    if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
    const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
    if (!body.ok || !body.value) return sendFailure(res, 400, "INVALID_BODY");
    const { workspace_id, root, pick, parts = [] } = body.value;
    if ([workspace_id, root, pick].filter(v => v !== undefined).length !== 1 ||
        !Array.isArray(parts) || parts.length > 80 || parts.some(p => typeof p !== "string" ||
        !p || p.startsWith(".") || p !== p.trim() || /[\\/:\x00-\x1f]/.test(p))) {
      return sendFailure(res, 400, "INVALID_ARGUMENTS");
    }
    let base: string | undefined;
    if (pick === true) {
      const selection = await desktopBridge.pickFolder().catch(() => null);
      if (!selection || selection.unavailable) return sendFailure(res, 502, "DESKTOP_BRIDGE_UNAVAILABLE");
      if (!selection.path || selection.cancelled) return sendJson(res, 200, { cancelled: true });
      base = selection.path;
    } else if (typeof workspace_id === "string") {
      base = resolveVerifierWorkspace(config, cwd, workspace_id)?.root;
    } else if (typeof root === "string" && terminalRoots.has(root)) base = root;
    if (!base) return sendFailure(res, 403, "SCOPE_FORBIDDEN");
    const parent = terminalDirectory(base);
    if (!parent.ok) return sendFailure(res, 403, parent.error);
    const target = terminalDirectory(join(parent.path, ...parts));
    if (!target.ok || workspacePathKey(target.path) !== workspacePathKey(join(parent.path, ...parts))) {
      return sendFailure(res, 403, "PATH_FORBIDDEN");
    }
    try {
      const entries = await readdir(target.path, { withFileTypes: true });
      if (!runtime.plugin_host.isEnabled(HARNESS_DOCK_PLUGIN_ID)) return sendFailure(res, 403, "PLUGIN_DISABLED");
      if (pick === true) {
        terminalRoots.add(parent.path);
        if (terminalRoots.size > 24) terminalRoots.delete(terminalRoots.values().next().value!);
      }
      const folders = entries.filter(e => e.isDirectory() && !e.isSymbolicLink() && !e.name.startsWith(".")
        && !isPreviewSensitiveFile(e.name) && e.name.toLowerCase() !== "node_modules")
        .map(e => e.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      sendJson(res, 200, { root: parent.path, cwd: target.path, name: basename(parent.path), folders });
    } catch { sendFailure(res, 403, "PATH_FORBIDDEN"); }
  }

  async function handleDesktopPty(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (!requireDesktopAdmin(req, res, HARNESS_DOCK_PLUGIN_ID) || !desktopBridge) return;
    const route = /^\/api\/admin\/desktop\/pty\/sessions(?:\/([A-Za-z0-9_-]{1,128})(?:\/(output|input|resize))?)?$/
      .exec(url.pathname);
    if (!route) return sendFailure(res, 404, "NOT_FOUND");
    const [, id, operation] = route;
    const allow = !id ? "GET, POST" : !operation ? "DELETE" : operation === "output" ? "GET" : "POST";
    const method = req.method;
    if ((method !== "GET" && method !== "POST" && method !== "DELETE") || !allow.split(", ").includes(method)) {
      return sendMethodNotAllowed(res, allow);
    }
    let path = url.pathname.slice("/api/admin".length);
    let payload: Record<string, unknown> | undefined;
    if (method === "POST") {
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) return sendFailure(res, body.status, body.error ?? "INVALID_BODY");
      if (!runtime.plugin_host.isEnabled(HARNESS_DOCK_PLUGIN_ID)) return sendFailure(res, 403, "PLUGIN_DISABLED");
      if (!id) {
        const { workspace_id, cwd: requestedCwd, preset } = body.value;
        if (!isPtyPreset(preset) || ((workspace_id === undefined) === (requestedCwd === undefined))) {
          return sendFailure(res, 400, "INVALID_ARGUMENTS");
        }
        let directory = requestedCwd;
        if (workspace_id !== undefined) {
          if (typeof workspace_id !== "string") return sendFailure(res, 400, "INVALID_ARGUMENTS");
          const workspace = resolveVerifierWorkspace(config, cwd, workspace_id);
          if (!workspace) return sendFailure(res, 403, "SCOPE_FORBIDDEN");
          directory = workspace.root;
        }
        const target = terminalDirectory(directory);
        if (!target.ok) return sendFailure(res, target.error === "INVALID_ARGUMENTS" ? 400 : 403, target.error);
        const { title, cols, rows } = body.value;
        payload = {
          cwd: target.path,
          preset,
          ...(typeof title === "string" && title.trim().length > 0 ? { title: title.trim().slice(0, 48) } : {}),
          ...(typeof cols === "number" && Number.isInteger(cols) && cols >= 20 && cols <= 512 ? { cols } : {}),
          ...(typeof rows === "number" && Number.isInteger(rows) && rows >= 5 && rows <= 200 ? { rows } : {}),
        };
      } else if (operation === "input") {
        const { data } = body.value;
        if (typeof data !== "string" || data.length > 8192) return sendFailure(res, 400, "INVALID_ARGUMENTS");
        payload = { data };
      } else {
        const { cols, rows } = body.value;
        const valid = (value: unknown) =>
          typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
        if (!valid(cols) || !valid(rows)) return sendFailure(res, 400, "INVALID_ARGUMENTS");
        payload = { cols, rows };
      }
    } else if (operation === "output" && url.searchParams.has("cursor")) {
      const cursor = url.searchParams.get("cursor")!;
      if (!/^\d{1,16}$/.test(cursor) || !Number.isSafeInteger(Number(cursor)) ||
          url.searchParams.getAll("cursor").length !== 1) {
        return sendFailure(res, 400, "INVALID_ARGUMENTS");
      }
      path += "?cursor=" + cursor;
    }
    try {
      const response = await desktopBridge.request(method, path, payload);
      if (response.body === undefined || response.status === 204) {
        res.writeHead(response.status, securityHeaders({ "Cache-Control": "no-store" }));
        res.end();
      } else {
        sendJson(res, response.status, response.body);
      }
    } catch {
      sendFailure(res, 502, "DESKTOP_BRIDGE_UNAVAILABLE");
    }
  }

  function workspaceSummary(workspace: WorkspaceConfig) {
    return {
      id: workspace.id,
      name: workspace.name,
      visibility: workspace.visibility,
      default_depth: workspace.default_depth,
      allow_owner_write: workspace.allow_owner_write,
      is_default_notes: workspace.id === DEFAULT_NOTES_WORKSPACE_ID,
    };
  }

  function workspaceListPayload() {
    return config.workspaces.map(workspaceSummary);
  }

  function folderActivity() {
    return activityForFolders(options.ipc, config.workspaces.map(ws => ws.id));
  }

  // Check the target again when the owner accepts a proposal. Returning a
  // cached receipt still takes precedence. A paused proposal can be retried
  // or cancelled normally until its existing expiry; it never runs on thaw.
  async function checkProposalFolder(res: ServerResponse, entry?: { workspace: string; running?: boolean }, direct?: unknown) {
    const id = entry?.workspace ?? direct;
    if (typeof id !== "string" || !id) return true;
    const reason = activityBlock(await workspaceActivity(options.ipc, id), id);
    if (!reason) return true;
    if (entry) entry.running = false;
    sendFailure(res, reason === "WORKSPACE_FROZEN" ? 409 : 503, reason);
    return false;
  }

  function blockedFolders(status?: Awaited<ReturnType<typeof folderActivity>>) {
    return new Set(config.workspaces.filter(ws => status && activityBlock(status, ws.id)).map(ws => ws.id));
  }

  function activeScopes(scopes: readonly string[], blocked: ReadonlySet<string>) {
    const excluded = new Set(config.workspaces.filter(ws => blocked.has(ws.id)).flatMap(workspaceScopeAliases));
    for (const ws of config.workspaces) {
      if (!blocked.has(ws.id)) for (const alias of workspaceScopeAliases(ws)) excluded.delete(alias);
    }
    return scopes.filter(scope => !excluded.has(scope));
  }

  async function scanFolders(ids: string[], mode: "full" | "incremental") {
    const status = await activityForFolders(options.ipc, ids);
    if (ids.some(id => activityBlock(status, id) === "WORKSPACE_ACTIVITY_UNAVAILABLE")) {
      throw new IpcClientError("WORKSPACE_ACTIVITY_UNAVAILABLE", "Cannot check folder activity");
    }
    const results = [];
    const skipped: string[] = [];
    for (const id of ids) {
      if (activityBlock(status, id)) { skipped.push(id); continue; }
      try {
        const result = await options.ipc.scanWorkspace({ workspace_id: id, mode });
        results.push({ workspace_id: id, ...result });
      } catch (error) {
        if (!(error instanceof IpcClientError) || error.code !== "WORKSPACE_FROZEN") throw error;
        skipped.push(id);
      }
    }
    if (skipped.length && !results.length) throw new IpcClientError("WORKSPACE_FROZEN", "Folder frozen");
    return { results, ...(skipped.length ? { skipped_frozen: skipped } : {}) };
  }

  function scanFailure(res: ServerResponse, error: unknown) {
    if (error instanceof IpcClientError) {
      if (error.code === "WORKSPACE_FROZEN") return sendFailure(res, 409, error.code);
      if (error.code === "WORKSPACE_ACTIVITY_UNAVAILABLE") return sendFailure(res, 503, error.code);
    }
    sendFailure(res, 502, "SCAN_FAILED");
  }

  function defaultNotesPayload() {
    const workspace = config.workspaces.find(({ id }) => id === DEFAULT_NOTES_WORKSPACE_ID);
    const path = workspace?.path ?? DEFAULT_NOTES_PATH;
    const resolvedPath = resolve(cwd, path);
    let exists = false;
    try {
      exists = statSync(resolvedPath, { throwIfNoEntry: false })?.isDirectory() ?? false;
    } catch {
      // An inaccessible path is unavailable to the server.
    }
    return {
      workspace_id: DEFAULT_NOTES_WORKSPACE_ID,
      name: workspace?.name ?? DEFAULT_NOTES_NAME,
      path,
      resolved_path: resolvedPath,
      default_path: DEFAULT_NOTES_PATH,
      is_custom: workspacePathKey(resolvedPath) !== workspacePathKey(resolve(cwd, DEFAULT_NOTES_PATH)),
      exists,
      editable: deployment.mode === "local",
    };
  }

  function replaceMcpScopes(next: readonly string[]): void {
    // MCP / context-brief handler 在初始化时持有该数组引用，必须原地更新。
    config.mcp.allowed_scopes.splice(
      0,
      config.mcp.allowed_scopes.length,
      ...new Set(next),
    );
  }

  function addMcpScopesForWorkspace(workspace: WorkspaceConfig): void {
    replaceMcpScopes([...config.mcp.allowed_scopes, ...workspaceScopeAliases(workspace)]);
  }

  async function updateWorkspaceRegistration(
    next: WorkspaceConfig,
    previous: WorkspaceConfig | undefined,
    removeStaleIndex: boolean,
  ): Promise<{ ok: true; scan: WorkspaceRegisterResult } |
    { ok: false; ipc_code: string; message: string; rollback_failed?: boolean }> {
    const registerWorkspace = options.ipc.registerWorkspace?.bind(options.ipc);
    const unregisterWorkspace = options.ipc.unregisterWorkspace?.bind(options.ipc);
    if (!registerWorkspace || (removeStaleIndex && !unregisterWorkspace)) {
      return { ok: false, ipc_code: "WORKSPACE_REGISTER_UNAVAILABLE", message: "当前数据服务无法更新工作区。" };
    }
    const register = (workspace: WorkspaceConfig) => registerWorkspace({
      workspace_id: workspace.id,
      root_path: workspaceRoot(workspace, cwd),
      visibility: workspace.visibility,
      default_depth: workspace.default_depth,
      allow_owner_write: workspace.allow_owner_write,
    });
    const purge = () => {
      if (!unregisterWorkspace) throw new Error("数据服务未提供 workspace.unregister");
      return unregisterWorkspace({ workspace_id: next.id });
    };
    let purged = false;
    try {
      if (removeStaleIndex && unregisterWorkspace) {
        await purge();
        purged = true;
      }
      return { ok: true, scan: await register(next) };
    } catch (error) {
      const detail = describeIpcError(error, "数据面更新工作区失败");
      emitLog("error", "workspace_update_failed", detail.message, {
        workspace_id: next.id, ipc_code: detail.code,
      });
      // Registration can change daemon state before it scans the directory and reports failure.
      try {
        try {
          if (purged || !previous) await purge();
        } finally {
          if (previous) await register(previous);
        }
      } catch (rollbackError) {
        const rollback = describeIpcError(rollbackError, "数据面恢复工作区失败");
        emitLog("error", "workspace_update_rollback_failed", rollback.message, {
          workspace_id: next.id, ipc_code: rollback.code,
        });
        return {
          ok: false, ipc_code: detail.code, rollback_failed: true,
          message: `${detail.message}。未能恢复后台挂载，请重启本地服务后核对目录。`,
        };
      }
      return { ok: false, ipc_code: detail.code, message: detail.message };
    }
  }

  async function registerImport(res: ServerResponse, workspace: WorkspaceConfig) {
    const result = await updateWorkspaceRegistration(workspace, undefined, false);
    if (result.ok) return result.scan;
    const { ok: _, ...detail } = result;
    const unavailable = result.ipc_code === "WORKSPACE_REGISTER_UNAVAILABLE";
    sendFailure(res, unavailable ? 501 : 502, unavailable ? result.ipc_code : "WORKSPACE_REGISTER_FAILED", detail);
    return null;
  }

  // All callers allocate and publish inside serializeWorkspaceMutation. A fresh
  // workspace must not inherit another workspace's scope, including its aliases.
  function newDirectoryIdentity(name: string, pathKey: string) {
    const scopes = new Set(ownerVisibleScopes(config));
    for (const part of knowledgeOrg.list().partitions) scopes.add(part.scope);
    const slug = workspaceSlug(name);
    const hash4 = createHash("sha256").update(pathKey).digest("hex").slice(0, 4);
    const baseId = `ws_${slug}_${hash4}`;
    let id = baseId;
    for (let suffix = 2; scopes.has("ws:" + id) || scopes.has("ws:" + id.slice(3)); suffix++) {
      id = baseId + "_" + suffix;
    }
    const baseScope = "ws:" + slug;
    let visibility = baseScope;
    for (let suffix = 1; scopes.has(visibility); suffix++) {
      visibility = baseScope + "-" + hash4 + (suffix === 1 ? "" : "-" + suffix);
    }
    return { id, visibility, scopes };
  }

  async function registerDirectoryImport(res: ServerResponse, workspace: WorkspaceConfig) {
    if (mountedAt(workspace.path)) return sendFailure(res, 409, "WORKSPACE_EXISTS");
    const scan = await registerImport(res, workspace);
    if (!scan) return;
    const next = [...config.workspaces, workspace];
    const outcome = persistLocalWorkspacesDetailed(localConfigPath, next);
    if (outcome === "failed" && workspace.default_depth === "catalog-only") {
      // Roll back only the new registration before publishing its scope.
      const removed = await options.ipc.unregisterWorkspace?.({ workspace_id: workspace.id }).catch(() => null);
      return sendFailure(res, 500, "CONFIG_PERSIST_FAILED", {
        rollback_failed: !removed,
        message: removed ? "目录配置未保存，已撤回登记。请检查本机配置文件写入权限后重试。"
          : "目录配置未保存，后台登记状态待核对。请重启本地服务后重试。",
      });
    }
    config.workspaces = next;
    addMcpScopesForWorkspace(workspace);
    return { scan, persisted: outcome === "persisted" };
  }

  function mountedAt(path: string) {
    const key = workspacePathKey(path);
    return config.workspaces.find(ws => workspacePathKey(realPathOrSelf(workspaceRoot(ws, cwd))) === key);
  }

  function resolveImport(res: ServerResponse, path: unknown) {
    const result = resolveWorkspaceDirectory(path, cwd);
    if (!result.ok) {
      sendFailure(res, result.error === "PATH_FORBIDDEN" ? 403 : 400, result.error);
      return;
    }
    if (mountedAt(result.path)) {
      sendFailure(res, 409, "WORKSPACE_EXISTS");
      return;
    }
    for (const ws of config.workspaces) {
      if (!isPublicWorkspace(ws.visibility)) continue;
      const root = workspaceRoot(ws, cwd);
      if (pathsOverlap(result.path, root) || pathsOverlap(result.path, realPathOrSelf(root))) {
        sendFailure(res, 403, "PATH_FORBIDDEN", { message: "此目录与公开博客重叠，请选择独立的私人目录。" });
        return;
      }
    }
    return result;
  }

  const unpersistedWorkspaceIds = new Set<string>();

  async function quickAttachWorkspace(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!requireLocalMachineAdmin(req, res)) return;
    if (hasProxyHeaders(req) ||
        (authenticateOwner(req).method === "session_cookie" && !isSameOriginStateChange(req))) {
      return sendFailure(res, 403, "ACTION_FORBIDDEN");
    }

    const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
    if (!body.ok || !body.value) return sendFailure(res, body.status, body.error ?? "INVALID_BODY");
    const createIfMissing = body.value.create_if_missing === true;
    const target = resolveWorkspaceDirectory(body.value.path, cwd, "quick-attach", createIfMissing);
    if (!target.ok) return sendFailure(res, target.error === "PATH_FORBIDDEN" ? 403 : 400, target.error);

    const targetKey = workspacePathKey(target.path);
    const mounted = config.workspaces.map((workspace) => {
      const root = workspaceRoot(workspace, cwd);
      return { workspace, root, realRoot: realPathOrSelf(root) };
    });
    const existing = mounted.find(({ realRoot }) => workspacePathKey(realRoot) === targetKey)?.workspace;
    const needsCreation = createIfMissing && !existsSync(target.path);
    if ((!existing || needsCreation) && mounted.some(({ workspace, root, realRoot }) =>
      isPublicWorkspace(workspace.visibility) &&
      (pathsOverlap(target.path, root) || pathsOverlap(target.path, realRoot)))) {
      return sendFailure(res, 403, "PATH_FORBIDDEN");
    }
    if (!existing && (!options.ipc.registerWorkspace || !options.ipc.unregisterWorkspace)) {
      return sendFailure(res, 502, "WORKSPACE_REGISTER_FAILED");
    }

    if (needsCreation) {
      try {
        mkdirSync(target.path, { recursive: true });
      } catch {
        return sendFailure(res, 400, "INVALID_ARGUMENTS");
      }
      const checked = resolveNotesDirectory(target.path, { forbidHomeAncestors: true });
      if (!checked.ok) return sendFailure(res, checked.error === "PATH_FORBIDDEN" ? 403 : 400, checked.error);
    }

    if (existing) {
      let persisted = !unpersistedWorkspaceIds.has(existing.id);
      if (!persisted) {
        persisted = persistLocalWorkspaces(localConfigPath, config.workspaces);
        if (persisted) unpersistedWorkspaceIds.clear();
      }
      sendJson(res, 200, {
        already_existed: true,
        workspace: workspaceSummary(existing),
        partition: knowledgeOrg.findPartitionByWorkspace(existing.id),
        workspaces: workspaceListPayload(),
        persisted,
      });
      return;
    }

    // Re-validate the canonical directory immediately before daemon registration to shrink TOCTOU window.
    const preRegisterCheck = resolveNotesDirectory(target.path, { forbidHomeAncestors: true });
    if (!preRegisterCheck.ok) {
      return sendFailure(res, preRegisterCheck.error === "PATH_FORBIDDEN" ? 403 : 400, preRegisterCheck.error);
    }
    const canonicalTarget = realPathOrSelf(preRegisterCheck.path);
    if (workspacePathKey(canonicalTarget) !== targetKey || mounted.some(({ workspace, root, realRoot }) =>
      isPublicWorkspace(workspace.visibility) &&
      (pathsOverlap(canonicalTarget, root) || pathsOverlap(canonicalTarget, realRoot)))) {
      return sendFailure(res, 403, "PATH_FORBIDDEN");
    }

    const name = typeof body.value.name === "string" && body.value.name.trim()
      ? body.value.name.trim().slice(0, 80)
      : basename(canonicalTarget);
    const { id, visibility } = newDirectoryIdentity(name, targetKey);
    const workspace: WorkspaceConfig = {
      id,
      name,
      path: canonicalTarget,
      visibility,
      default_depth: body.value.index_into_kb === true ? "deep-index" : "catalog-only",
      allow_owner_write: body.value.allow_owner_write === undefined || body.value.allow_owner_write === true,
    };
    const scan = await registerImport(res, workspace);
    if (!scan) return;

    config.workspaces.push(workspace);
    addMcpScopesForWorkspace(workspace);
    const persisted = persistLocalWorkspaces(localConfigPath, config.workspaces);
    if (persisted) {
      unpersistedWorkspaceIds.clear();
    } else {
      unpersistedWorkspaceIds.add(workspace.id);
    }
    knowledgeOrg.syncWithWorkspaces(config.workspaces);
    const partition = knowledgeOrg.findPartitionByWorkspace(workspace.id);
    const ctx = ownerContext({ workspace_id: workspace.id }, "");
    activeAudit.record(ctx, "workspace.quick_attach",
      { scope: workspace.visibility }, decisionOf(true, "ALLOWED"));
    sendJson(res, 200, {
      already_existed: false,
      workspace: { ...workspaceSummary(workspace), path: workspace.path },
      partition,
      scan,
      workspaces: workspaceListPayload(),
      persisted,
    });
  }

  async function updateWorkspaceWritePolicy(
    req: IncomingMessage, res: ServerResponse, workspaceId: string,
  ): Promise<void> {
    const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
    if (!body.ok || !body.value) {
      sendFailure(res, body.status, body.status === 400 ? "INVALID_ARGUMENTS" : body.error ?? "INVALID_BODY");
      return;
    }
    const nextAllowWrite = body.value.allow_owner_write;
    if (typeof nextAllowWrite !== "boolean") return sendFailure(res, 400, "INVALID_ARGUMENTS");
    const workspace = config.workspaces.find(({ id }) => id === workspaceId);
    if (!workspace) return sendFailure(res, 404, "WORKSPACE_NOT_FOUND");
    if (nextAllowWrite && isPublicWorkspace(workspace.visibility)) {
      return sendFailure(res, 403, "SCOPE_FORBIDDEN");
    }
    if (!nextAllowWrite && workspace.id === DEFAULT_NOTES_WORKSPACE_ID) {
      return sendFailure(res, 409, "DEFAULT_NOTES_MUST_BE_WRITABLE", {
        message: DEFAULT_NOTES_REQUIRED_MESSAGE,
      });
    }
    const update = await updateWorkspaceRegistration({ ...workspace, allow_owner_write: nextAllowWrite }, workspace, false);
    if (!update.ok) return sendFailure(res, 502, "WORKSPACE_UPDATE_FAILED", { message: update.message });
    const previousAllowWrite = workspace.allow_owner_write;
    workspace.allow_owner_write = nextAllowWrite;
    const persistOutcome = persistLocalWorkspacesDetailed(localConfigPath, config.workspaces);
    if (persistOutcome === "failed") {
      workspace.allow_owner_write = previousAllowWrite;
      await updateWorkspaceRegistration(workspace, { ...workspace, allow_owner_write: nextAllowWrite }, false).catch(() => {});
      emitLog("error", "workspace_write_policy_persist_failed", "工作区写入权限持久化失败，已回滚", {
        workspace_id: workspaceId,
        attempted_allow_owner_write: nextAllowWrite,
      });
      return sendFailure(res, 500, "CONFIG_PERSIST_FAILED");
    }
    const persisted = persistOutcome === "persisted";
    knowledgeOrg.syncWithWorkspaces(config.workspaces);
    const ctx = ownerContext({ workspace_id: workspaceId }, "");
    const meta = { workspace_id: workspaceId, allow_owner_write: nextAllowWrite };
    activeAudit.record(ctx, "workspace.update_write_policy",
      { scope: workspace.visibility }, decisionOf(true, "ALLOWED"));
    emitLog("info", "workspace_write_policy_updated", "工作区写入权限已更新", { ...meta, persisted });
    sendJson(res, 200, {
      workspace: { ...workspaceSummary(workspace), path: workspace.path },
      workspaces: workspaceListPayload(),
      persisted,
    });
  }

  async function updateDefaultNotes(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
    if (!body.ok || !body.value) {
      return sendFailure(res, body.status, body.error ?? "INVALID_BODY");
    }
    const reset = body.value.reset === true;
    if (body.value.create_only === true) {
      if (!requireDesktopShell(req, res, COMPANION_PLUGIN_ID)) return;
      if (!runtime.plugin_host.isEnabled(LOCAL_NOTES_PLUGIN_ID)) return sendFailure(res, 403, "NOTES_DISABLED");
      if (!reset || body.value.path !== undefined) return sendFailure(res, 400, "INVALID_ARGUMENTS");
      if (config.workspaces.some(({ id }) => id === DEFAULT_NOTES_WORKSPACE_ID)) {
        return sendFailure(res, 409, "WORKSPACE_EXISTS");
      }
    }
    const target = resolveWorkspaceDirectory(reset ? DEFAULT_NOTES_PATH : body.value.path, cwd, "notes-output");
    if (!target.ok) return sendFailure(res, target.error === "PATH_FORBIDDEN" ? 403 : 400, target.error);

    const existing = config.workspaces.find(({ id }) => id === DEFAULT_NOTES_WORKSPACE_ID);
    if (existing && isPublicWorkspace(existing.visibility)) return sendFailure(res, 403, "SCOPE_FORBIDDEN");
    const targetKey = workspacePathKey(target.path);
    const targetReal = realPathOrSelf(target.path);
    for (const other of config.workspaces) {
      if (other.id === DEFAULT_NOTES_WORKSPACE_ID) continue;
      const otherRoot = workspaceRoot(other, cwd);
      const otherReal = realPathOrSelf(otherRoot);
      const overlaps =
        pathsOverlap(target.path, otherRoot) ||
        pathsOverlap(target.path, otherReal) ||
        pathsOverlap(targetReal, otherRoot) ||
        pathsOverlap(targetReal, otherReal);
      if (overlaps) {
        return sendFailure(res, isPublicWorkspace(other.visibility) ? 403 : 409,
          isPublicWorkspace(other.visibility) ? "PATH_FORBIDDEN" : "WORKSPACE_EXISTS");
      }
    }
    try {
      mkdirSync(target.path, { recursive: true });
    } catch {
      return sendFailure(res, 400, "INVALID_ARGUMENTS");
    }
    const checked = resolveNotesDirectory(target.path);
    if (!checked.ok) return sendFailure(res, checked.error === "PATH_FORBIDDEN" ? 403 : 400, checked.error);

    const workspace: WorkspaceConfig = {
      id: DEFAULT_NOTES_WORKSPACE_ID,
      name: DEFAULT_NOTES_NAME,
      visibility: DEFAULT_NOTES_VISIBILITY,
      default_depth: "deep-index",
      ...existing,
      path: reset ? DEFAULT_NOTES_PATH : target.path,
      allow_owner_write: true,
    };
    const moved = existing !== undefined && workspacePathKey(workspaceRoot(existing, cwd)) !== targetKey;
    const update = await updateWorkspaceRegistration(workspace, existing, moved);
    if (!update.ok) return sendFailure(res, 502, "WORKSPACE_UPDATE_FAILED", { message: update.message });

    config.workspaces = deduplicateWorkspaces([...config.workspaces, workspace]);
    mobile.registrationsChanged();
    addMcpScopesForWorkspace(workspace);
    const persisted = persistLocalWorkspaces(localConfigPath, config.workspaces);
    knowledgeOrg.syncWithWorkspaces(config.workspaces);
    const ctx = ownerContext({ workspace_id: workspace.id }, "");
    const meta = { workspace_id: workspace.id, reset };
    activeAudit.record(ctx, "workspace.update_default_notes",
      { scope: workspace.visibility }, decisionOf(true, "ALLOWED"));
    emitLog("info", "workspace_default_notes_updated", "默认笔记产出目录已更新", { ...meta, persisted });
    sendJson(res, 200, { ...defaultNotesPayload(), persisted, workspaces: workspaceListPayload() });
  }

  async function removeWorkspaceById(
    req: IncomingMessage,
    res: ServerResponse,
    workspaceId: string,
  ): Promise<void> {
    if (!requireLocalMachineAdmin(req, res)) return;
    const workspace = config.workspaces.find((item) => item.id === workspaceId);
    if (!workspace) {
      sendFailure(res, 404, "WORKSPACE_NOT_FOUND");
      return;
    }
    if (typeof options.ipc.unregisterWorkspace !== "function") {
      sendFailure(res, 501, "WORKSPACE_UNREGISTER_UNAVAILABLE");
      return;
    }
    let removed;
    try {
      removed = await options.ipc.unregisterWorkspace({ workspace_id: workspaceId });
    } catch {
      sendFailure(res, 502, "WORKSPACE_UNREGISTER_FAILED");
      return;
    }
    const removedAliases = new Set(workspaceScopeAliases(workspace));
    config.workspaces = config.workspaces.filter((item) => item.id !== workspaceId);
    mobile.registrationsChanged();
    const remainingAliases = new Set(config.workspaces.flatMap(workspaceScopeAliases));
    replaceMcpScopes([
      ...config.mcp.allowed_scopes.filter(
        (scope) => !removedAliases.has(scope) || remainingAliases.has(scope),
      ),
      ...remainingAliases,
    ]);
    const persisted = persistLocalWorkspaces(localConfigPath, config.workspaces);
    knowledgeOrg.syncWithWorkspaces(config.workspaces);
    clearMissingDefaultPartition();
    const ctx = ownerContext({}, "");
    activeAudit.record(
      ctx,
      "workspace.unregister",
      { workspace_id: workspaceId },
      decisionOf(true, "ALLOWED"),
    );
    logEvent(options.logger, {
      event: "workspace_unregistered",
      workspace_id: workspaceId,
      persisted,
    });
    sendJson(res, 200, {
      workspace_id: workspaceId,
      removed,
      workspaces: workspaceListPayload(),
      persisted,
    });
  }

  async function handleAuth(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    const path = url.pathname;

    if (path === "/api/auth/session") {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      sendJson(res, 200, sessionState(authenticateOwner(req)));
      return;
    }

    if (path === "/api/auth/local-bootstrap") {
      if (deployment.mode !== "local") {
        sendFailure(res, 404, "NOT_FOUND");
        return;
      }
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      // 本机自动签发只允许真正的直连回环，任何反代头都视为不可信。
      if (hasForwardedHeaders(req) || !isDirectLoopback(req)) {
        sendFailure(res, 403, "AUTH_REQUIRED");
        return;
      }
      const issued = issueSessionCookie({
        secret: sessionSecret,
        mode: deployment.mode,
        ttl_hours: deployment.session_ttl_hours,
        now_ms: now(),
      });
      if (!sessionActive(issued.payload)) throw new SessionStateUnavailable();
      const seconds = Math.floor(now() / 1000);
      if (seconds >= nextBootstrapSweep) {
        for (const [sid, exp] of localAutoSessions) if (exp <= seconds) localAutoSessions.delete(sid);
        nextBootstrapSweep = seconds + 3600;
      }
      localAutoSessions.set(issued.sid, issued.payload.exp);
      logEvent(options.logger, { event: "local_session_bootstrapped" });
      sendJson(res, 200, sessionState({ authenticated: true, method: "local_auto" }), {
        "Set-Cookie": buildSessionCookie(issued.token, {
          secure: cookieSecure(req),
          max_age_seconds: issued.max_age_seconds,
        }),
      });
      return;
    }

    if (path === "/api/auth/login") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      const body = await readJsonBody(req, CHAT_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      const candidate =
        typeof body.value.token === "string" ? body.value.token.trim() : "";
      if (
        !config.local_admin.enabled ||
        candidate.length === 0 ||
        !matchOwnerToken(candidate)
      ) {
        logEvent(options.logger, {
          event: "owner_login_denied",
          ip_hash: hashClientKey(clientIp(req)),
        });
        sendFailure(res, 401, "AUTH_REQUIRED");
        return;
      }
      const issued = issueSessionCookie({
        secret: sessionSecret,
        mode: deployment.mode,
        ttl_hours: deployment.session_ttl_hours,
        now_ms: now(),
      });
      if (!sessionActive(issued.payload)) throw new SessionStateUnavailable();
      logEvent(options.logger, { event: "owner_login_succeeded" });
      sendJson(res, 200, sessionState({ authenticated: true, method: "session_cookie" }), {
        "Set-Cookie": buildSessionCookie(issued.token, {
          secure: cookieSecure(req),
          max_age_seconds: issued.max_age_seconds,
        }),
      });
      return;
    }

    if (path === "/api/auth/logout") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      const sessionToken = readSessionToken(req);
      // 服务器模式下，跨站表单不得触发登出；同源校验失败直接拒绝。
      if (
        deployment.mode === "server" &&
        sessionToken &&
        !isSameOriginStateChange(req)
      ) {
        sendFailure(res, 403, "AUTH_REQUIRED");
        return;
      }
      if (sessionToken) {
        const payload = verifySessionCookie(
          sessionToken,
          sessionSecret,
          deployment.mode,
          now(),
        );
        if (payload) {
          // Keep the cookie retryable if durable revocation failed.
          if (!revokedSessions.revoke(payload)) throw new SessionStateUnavailable();
          mobile.pause();
          localAutoSessions.delete(payload.sid);
        }
      }
      sendJson(res, 200, sessionState({ authenticated: false, method: "none" }), {
        "Set-Cookie": clearSessionCookie(cookieSecure(req)),
      });
      return;
    }

    sendFailure(res, 404, "NOT_FOUND");
  }

  async function handleChatFeedback(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    const endpoint = "/api/admin/chat/feedback";
    if (url.pathname !== endpoint) {
      if (req.method !== "DELETE") return sendMethodNotAllowed(res, "DELETE");
      const id = url.pathname.slice(endpoint.length + 1);
      if (!feedbackStore.remove(id, "missed_retrieval")) return sendFailure(res, 404, "NOT_FOUND");
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === "GET") {
      const reason = url.searchParams.get("reason");
      if (reason !== null && !isChatFeedbackReason(reason)) return sendFailure(res, 400, "INVALID_ARGUMENTS");
      sendJson(res, 200, {
        items: feedbackStore.list(reason ?? undefined),
        stats: feedbackStore.stats(),
      });
      return;
    }
    if (req.method !== "POST") return sendMethodNotAllowed(res, "GET, POST");

    const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
    if (!body.ok || !body.value) return sendFailure(res, body.status, body.error ?? "INVALID_BODY");
    const input = body.value;
    const { reason, anchor_start_line: start, anchor_end_line: end } = input;
    const rawNote = typeof input.note === "string" ? input.note : "";
    const note = redactText(rawNote.trim());
    const sessionId = typeof input.session_id === "string" ? input.session_id.trim().replace(/^owner:/i, "") : "";
    const messageId = typeof input.message_id === "string" ? input.message_id.trim() : "";
    const docId = typeof input.doc_id === "string" ? input.doc_id.trim() : "";
    const isLine = (line: unknown): line is number =>
      typeof line === "number" && Number.isSafeInteger(line) && line >= 1;
    if (
      !isChatFeedbackReason(reason) || !note || rawNote.length > 1000 ||
      !/^[A-Za-z0-9_-]{1,80}$/.test(sessionId) || !/^[A-Za-z0-9_-]{1,128}$/.test(messageId) ||
      (input.doc_id !== undefined && (!docId || docId.length > 256)) ||
      (start !== undefined && !isLine(start)) ||
      (end !== undefined && (!isLine(start) || !isLine(end) || end < start)) ||
      (!docId && start !== undefined)
    ) return sendFailure(res, 400, "INVALID_ARGUMENTS");

    const feedbackSession = (await sessionStore.getSession(sessionId))?.session;
    const messages = feedbackSession?.messages ?? [];
    const turnIndex = messages.findIndex((message) => message.id === messageId && message.role === "assistant");
    const recordedReply = messages[turnIndex];
    const previous = messages[turnIndex - 1];
    const query = previous?.role === "user"
      ? previous.text.replace(/^\[已附加文件：[^\n]*\]\n/, "")
      : readMessage(input.query);
    if (!query) return sendFailure(res, 400, "INVALID_ARGUMENTS");
    const evidenceIds = recordedReply?.evidence_ids ?? (Array.isArray(input.evidence_ids) ? input.evidence_ids : []);
    const scopes = ownerVisibleScopes(config);
    let doc: Evidence | undefined;
    if (docId) {
      try {
        const result = await options.ipc.sliceDocument({
          visible_scopes: scopes, doc_id: docId, start_line: 1, end_line: 1,
        });
        const evidence = result.evidence;
        if (evidence?.doc_id === docId && evidence.source_type !== "web" && scopes.includes(evidence.visibility)) {
          doc = evidence;
        }
      } catch {
        // A missing or inaccessible document yields the same response.
      }
      if (!doc) return sendFailure(res, 404, "DOCUMENT_NOT_FOUND");
    }

    const relPath = doc?.locator?.path;
    const itemInput: Omit<ChatFeedbackItem, "feedback_id" | "created_at"> = {
      session_id: sessionId,
      message_id: messageId,
      reason,
      note,
      query: redactText(query).slice(0, 4000),
      ...(doc ? { doc_id: doc.doc_id } : {}),
      ...(relPath ? { rel_path: redactText(relPath) } : {}),
      evidence_ids: [...new Set(evidenceIds.filter((id): id is string =>
        typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id)))].slice(0, 50),
      routed_to: reason === "style_or_term" ? "profile" : reason === "missed_retrieval" ? "recall_miss" : "annotation",
    };

    let message = "已记录指正";
    if (itemInput.routed_to === "annotation" && doc) {
      const annotation = annotationStore.propose({
        doc_id: doc.doc_id,
        scope: doc.visibility,
        workspace_id: doc.locator?.workspace_id || "unknown",
        rel_path: relPath || doc.doc_id,
        source_content_hash: doc.content_version ?? "",
        kind: "correction",
        title: reason === "outdated_source" ? "资料已过时" : "理解或引用勘误",
        body: note,
        source_agent: "chat-feedback",
        visibility: "owner-private",
        ...(isLine(start) ? { anchor_start_line: start, anchor_end_line: isLine(end) ? end : start } : {}),
      }, { origin: "owner" });
      itemInput.routed_id = annotation.annotation_id;
      message = "已沉淀为勘误批注";
    } else if (itemInput.routed_to === "profile") {
      const service = services.profile_user;
      if (!service) return sendFailure(res, 503, "PROFILE_SERVICE_UNAVAILABLE");
      const ctx = ownerContext({ session_id: sessionId }, note);
      const partitionId = feedbackSession?.partition_id;
      const scope = partitionId ? knowledgeOrg.findPartition(partitionId)?.scope : undefined;
      const scoped = scope?.startsWith("ws:") && ctx.viewer.visible_scopes.includes(scope) ? scope : undefined;
      if (isTemporaryPreference(note)) {
        message = "已记录本轮指正，不加入长期画像";
      } else if (!scoped && (partitionId || projectStatement(note))) {
        message = "已记录项目指正，未加入全局画像";
      } else {
        const personal = parsePersonalStatement(note);
        const draft = await service.upsertEntry(ctx, {
          user_id: ctx.viewer.user_id,
          scope: scoped ?? personal?.scope ?? "global",
          category: personal?.category ?? "communication",
          key: personal?.key,
          label: personal?.label,
          meta: personal?.meta,
          value: personal?.value ?? note,
          origin: "inferred",
          source_session_id: sessionId,
          excerpt: note,
        });
        if (draft.status === "draft") {
          itemInput.routed_id = draft.entry_id;
          message = "已生成用户画像建议";
        } else if (draft.status === "rejected") {
          message = "已记录指正，保留该偏好的忽略设置";
        } else {
          message = "已记录指正，该偏好已生效";
        }
      }
    } else if (itemInput.routed_to === "recall_miss") {
      message = "已记入召回错题本";
    }

    let item: ChatFeedbackItem;
    try {
      item = feedbackStore.add(itemInput);
    } catch (error) {
      if (itemInput.routed_to === "annotation" && itemInput.routed_id) annotationStore.remove(itemInput.routed_id);
      throw error;
    }
    emitLog("info", "chat_feedback_saved", "主人提交对话指正", {
      feedback_id: item.feedback_id, routed_to: item.routed_to,
    });
    sendJson(res, 201, { item, message });
  }

  function canExportContextPack(req: IncomingMessage) {
    return isDirectLoopback(req) && !hasProxyHeaders(req) &&
      (authenticateOwner(req).method !== "session_cookie" || isSameOriginStateChange(req));
  }

  async function compileOwnerPack(input: Record<string, unknown>) {
    const { profile_only, partition_id, domain, include_drafts } = input;
    if ((profile_only !== undefined && typeof profile_only !== "boolean") ||
        (include_drafts !== undefined && typeof include_drafts !== "boolean") ||
        (partition_id !== undefined && (typeof partition_id !== "string" || !partition_id.trim())) ||
        (domain !== undefined && typeof domain !== "string")) {
      throw new ContextPackError("INVALID_ARGUMENTS", "请重新选择画像场景和知识范围。");
    }
    const previous = folderEpoch;
    const org = knowledgeOrg.list();
    const status = profile_only ? undefined : await folderActivity();
    const blocked = blockedFolders(status);
    const partitions = org.partitions.flatMap(partition => {
      const roots = partition.roots.filter(root => !blocked.has(root.workspace_id));
      if (roots.length === partition.roots.length) return [partition];
      if (status && partition.roots.some(root => activityBlock(status, root.workspace_id) === "WORKSPACE_ACTIVITY_UNAVAILABLE") &&
          (!partition_id || partition_id === partition.id)) {
        throw new ContextPackError("WORKSPACE_ACTIVITY_UNAVAILABLE", "目录状态暂时不可用，请稍后重试。", 503);
      }
      if (!roots.length && partition_id === partition.id) {
        throw new ContextPackError("WORKSPACE_FROZEN", "所选分区已冻结，请先解冻目录。", 409);
      }
      return roots.length ? [{ ...partition, roots }] : [];
    });
    const pack = await compileContextPack({
      ipc: options.ipc, allowed_scopes: activeScopes(ownerVisibleScopes(config), blocked),
      groups: org.groups, partitions,
      profile_user: services.profile_user, profile_corpus: services.corpus_profile,
      user_id: OWNER_USER_ID, source_mode: "daemon", now: clock,
      domain, include_drafts, profile_only, partition_id,
    });
    if (!profile_only && previous !== folderEpoch) {
      throw new ContextPackError("CONTEXT_PACK_CHANGED", "目录状态已变化，请重新预览。", 409);
    }
    return pack;
  }

  async function handleAdmin(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    if (!requireOwner(req, res)) return;
    if (url.pathname === "/api/admin/mobile-pairing") {
      res.setHeader("Cache-Control", "no-store");
      const auth = authenticateOwner(req, false);
      if (!auth.authenticated) return sendFailure(res, 403, "AUTH_REQUIRED");
      if (deployment.mode !== "local" || !isLocalExtensionRequest(req) ||
          (auth.method !== "bearer_token" && !isSameOriginDesktopRequest(req))) {
        return sendFailure(res, 403, "MOBILE_DISABLED");
      }
      if (req.method === "GET") return sendJson(res, 200, mobile.status(url.searchParams.get("notes") === "1"));
      if (req.method !== "POST") return sendMethodNotAllowed(res, "GET, POST");
      if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) return sendFailure(res, 415, "INVALID_BODY");
      const body = await readJsonBody(req, 64 * 1024);
      if (!body.ok || !body.value) return sendFailure(res, body.status, body.error ?? "INVALID_BODY");
      try {
        return sendJson(res, 200, await mobile.apply(body.value,
          () => !serverClosed && !res.destroyed && authenticateOwner(req, false).authenticated));
      } catch (error) {
        return error instanceof MobileError ? sendFailure(res, 409, error.message) : sendFailure(res, 503, "MOBILE_START_FAILED");
      }
    }
    if (url.pathname === "/api/admin/setup") {
      if (!authenticateOwner(req, false).authenticated) return sendFailure(res, 403, "AUTH_REQUIRED");
      if (!setupAssistant || !isLocalExtensionRequest(req)) return sendFailure(res, 403, "LOCAL_ONLY");
      if (req.method === "GET") {
        res.setHeader("Cache-Control", "no-store");
        return sendJson(res, 200, { ...await setupAssistant.inspect(url.searchParams.get("mode") !== "api"),
          background_usage: backgroundUsage.snapshot() });
      }
      if (req.method !== "POST") return sendMethodNotAllowed(res, "GET, POST");
      if (!req.headers.origin && !req.headers.referer && req.headers["sec-fetch-site"] !== "same-origin")
        return sendFailure(res, 403, "ACTION_FORBIDDEN");
      if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) return sendFailure(res, 415, "INVALID_BODY");
      const body = await readJsonBody(req, 2048);
      if (!body.ok || !body.value) return sendFailure(res, body.status, body.error ?? "INVALID_BODY");
      if (savingEmbedding) return sendFailure(res, 409, "EMBEDDING_SAVE_BUSY");
      savingEmbedding = true;
      try {
        const previous = embeddingRuntime(modelRegistry.getActiveEmbeddingTarget());
        const saved = await setupAssistant.apply(body.value,
          () => !res.destroyed && authenticateOwner(req, false).authenticated);
        agentLearning?.settingsChanged();
        const embedding = embeddingRuntime(modelRegistry.getActiveEmbeddingTarget());
        if (isDeepStrictEqual(previous, embedding) &&
            (body.value.mode === "api" || body.value.action === "undo" || body.value.include_embedding === false))
          return sendJson(res, 200, { ...saved, applied: true, embedding_unchanged: true });
        let applied = false;
        try {
          const result = await options.ipc.configureIndex?.({ embedding });
          applied = result?.ok === true && isDeepStrictEqual(result.embedding, embedding);
        } catch { /* Keep persisted settings and distinguish a missing daemon acknowledgment. */ }
        return sendJson(res, 200, { ...saved, applied });
      } catch (error) {
        if (error instanceof SetupError) return sendFailure(res, error.message === "INVALID_PARAMS" ? 400 : 409, error.message);
        if (error instanceof ModelRegistryError) return sendFailure(res, 409, error.code);
        return sendFailure(res, 503, "SETUP_UNAVAILABLE");
      } finally {
        savingEmbedding = false;
      }
    }
    if (url.pathname === "/api/admin/ollama") {
      // Managing a daemon or a multi-GB pull requires a verified owner
      // token or session, even when tokenless loopback access is enabled.
      if (!authenticateOwner(req, false).authenticated) return sendFailure(res, 403, "AUTH_REQUIRED");
      if (!ollamaManager || !isLocalExtensionRequest(req)) return sendFailure(res, 403, "LOCAL_ONLY");
      if (url.search) return sendFailure(res, 400, "INVALID_PARAMS");
      try {
        if (req.method === "GET") return sendJson(res, 200, await ollamaManager.getStatus());
        if (req.method !== "POST") return sendMethodNotAllowed(res, "GET, POST");
        if (!req.headers.origin && !req.headers.referer && req.headers["sec-fetch-site"] !== "same-origin") {
          return sendFailure(res, 403, "ACTION_FORBIDDEN");
        }
        if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) {
          return sendFailure(res, 415, "INVALID_BODY");
        }
        const body = await readJsonBody(req, 1024);
        if (!body.ok || !body.value) return sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        if (!authenticateOwner(req, false).authenticated) return sendFailure(res, 403, "AUTH_REQUIRED");
        const result = await ollamaManager.request(body.value);
        return sendJson(res, result.job?.state === "running" ? 202 : 200, result);
      } catch (error) {
        if (error instanceof OllamaRequestError) return sendFailure(res, error.status, error.message);
        return sendFailure(res, 503, "OLLAMA_UNAVAILABLE");
      }
    }
    const method = req.method;
    let path = url.pathname;
    if (method === "POST" && /^\/api\/admin\/knowledge-partitions(?:\/[^/]+\/roots)?$/.test(path)) {
      path = path.replace("/knowledge-partitions", "/partitions");
    }
    // A confirmed write must use the same workspace state for authorization and filesystem access.
    const workspaceMutation = deployment.mode === "local" && (
      (method === "PUT" && path === "/api/admin/workspaces/default-notes") ||
      (method === "PATCH" && /^\/api\/admin\/workspaces\/[^/]+\/activity$/.test(path)) ||
      ((method === "PATCH" || method === "DELETE") &&
        /^\/api\/admin\/(?:workspaces|partitions)\/[^/]+$/.test(path)) ||
      (method === "DELETE" && /^\/api\/admin\/partitions\/[^/]+\/roots\/[^/]+$/.test(path)) ||
      (method === "POST" && (
        ["/api/admin/workspaces", QUICK_ATTACH_PATH, "/api/admin/workspaces/remove", "/api/admin/partitions",
          "/api/admin/notes/confirm", "/api/admin/catalog/exclusion", "/api/admin/work-tasks/rollback"].includes(path) || /^\/api\/admin\/partitions\/[^/]+\/roots$/.test(path)
      ))
    );
    if (!workspaceMutation) return handleAdminRequest(req, res, url, path);
    await serializeWorkspaceMutation(() => handleAdminRequest(req, res, url, path));
  }

  async function handleAdminRequest(
    req: IncomingMessage, res: ServerResponse, url: URL, path: string,
  ): Promise<void> {
    if (path === "/api/admin/background-tasks") {
      if (deployment.mode !== "local" || !isLocalExtensionRequest(req)) return sendFailure(res, 403, "LOCAL_ONLY");
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      return sendJson(res, 200, await background.snapshot());
    }
    if (path === "/api/admin/agent-learning") {
      if (!agentLearning || !isLocalExtensionRequest(req)) return sendFailure(res, 403, "LOCAL_ONLY");
      if (req.method === "GET") return sendJson(res, 200, agentLearning.status());
      if (req.method !== "POST") return sendMethodNotAllowed(res, "GET, POST");
      const body = await readJsonBody(req, 1024);
      if (!body.ok || !body.value) return sendFailure(res, body.status, body.error ?? "INVALID_BODY");
      const { action, client, enabled, recent, mode, model_id, since, review_version } = body.value;
      const priorMode = mode === "hybrid" || mode === "deep";
      const reviewFields = typeof model_id !== "string" ? 0
        : review_version === 2 && (mode === "light" || priorMode) ? 3
        : review_version === undefined && priorMode ? 2 : 0;
      if (!(action === "scan" && Object.keys(body.value).length === 1) &&
          !(action === "deep_read_codex" && Object.keys(body.value).length === 1 + reviewFields) &&
          !(action === "backfill" && Object.keys(body.value).length === 2 + reviewFields) &&
          !(action === "set_recent_default" && Object.keys(body.value).length === 2) &&
          !(action === "set_mode" && typeof client === "string" &&
            ((mode === "local" && Object.keys(body.value).length === 3) ||
             (reviewFields && Number.isSafeInteger(since) && Object.keys(body.value).length === 3 + reviewFields))) &&
          !(action === "configure" && Object.keys(body.value).length ===
            (enabled === true && typeof body.value.location_id === "string" ? 5 : 4))) return sendFailure(res, 400, "INVALID_ARGUMENTS");
      const ctx = ownerContext({}, "");
      const target = { scope: "global", action: "local_learning_" + action };
      const decision = evaluatePolicy(ctx, "profile.user.write", target);
      activeAudit.record(ctx, "profile.user.write", target, decision);
      if (!decision.allowed) return sendFailure(res, 403, "ACTION_FORBIDDEN");
      if (action === "scan" || action === "deep_read_codex") {
        if (!isAutoProfileSyncEnabled()) return sendFailure(res, 403, "ACTION_FORBIDDEN");
        if (!rateLimiter.check("agent-learning:scan", now()).allowed) return sendFailure(res, 429, "RATE_LIMITED");
        if (action === "deep_read_codex") {
          if (agentLearning.pending) return sendFailure(res, 409, "ACTION_BUSY");
          if (!agentLearning.deepReadCodex(mode, model_id, review_version)) return sendFailure(res, 403, "ACTION_FORBIDDEN");
        } else if (agentLearning.usesModel) {
          if (agentLearning.pending) return sendFailure(res, 409, "ACTION_BUSY");
          void agentLearning.scan(true);
        } else await agentLearning.scan(true);
      } else if (action === "set_mode") {
        if (!isAutoProfileSyncEnabled()) return sendFailure(res, 403, "ACTION_FORBIDDEN");
        if (!agentLearning.setMode(client, mode, model_id, since, review_version)) return sendFailure(res, 409, "ACTION_FORBIDDEN");
      } else if (action === "backfill") {
        if (!isAutoProfileSyncEnabled()) return sendFailure(res, 403, "ACTION_FORBIDDEN");
        if (!agentLearning.backfill(client, mode, model_id, review_version)) return sendFailure(res, 400, "INVALID_ARGUMENTS");
      } else if (action === "set_recent_default") {
        if (typeof recent !== "boolean") return sendFailure(res, 400, "INVALID_ARGUMENTS");
        if (!agentLearning.setRecentDefault(recent)) return sendFailure(res, 403, "ACTION_FORBIDDEN");
      } else if (!agentLearning.configure(client, enabled, recent, body.value.location_id)) {
        return sendFailure(res, 400, "INVALID_ARGUMENTS");
      }
      return sendJson(res, 200, agentLearning.status());
    }
    if (path === "/api/admin/extensions") {
      if (!extensions || !isLocalExtensionRequest(req)) return sendFailure(res, 403, "LOCAL_ONLY");
      if (req.method !== "GET" && req.method !== "POST") return sendMethodNotAllowed(res, "GET, POST");
      let input: Record<string, unknown> = {};
      if (req.method === "POST") {
        const body = await readJsonBody(req, 512 * 1024);
        if (!body.ok || !body.value) return sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        input = body.value;
      }
      const ctx = ownerContext({}, "");
      const action = input.action === "discover" ? "mcp.discover" : input.action === "test_dsh" ? "dsh.search" :
        input.action === "test_runtime" ? "plugin.run" : "extension.manage";
      const target = { owner_only: true, ...(typeof input.action === "string" ? { action: input.action } : {}),
        ...(typeof input.id === "string" && /^[\da-f-]{36}$/.test(input.id) ? { entry_id: input.id } : {}) };
      const decision = evaluatePolicy(ctx, action, target);
      activeAudit.record(ctx, action, target, decision);
      if (!decision.allowed) return sendFailure(res, 403, "ACTION_FORBIDDEN");
      if ((action === "mcp.discover" || action === "plugin.run" || action === "dsh.search" ||
          input.action === "preview_dsh" || input.action === "scan_plugins" ||
          input.action === "preview_runtime" || input.action === "preview_candidate") &&
          !rateLimiter.check("extension:" + String(input.action), now()).allowed) {
        return sendFailure(res, 429, "RATE_LIMITED");
      }
      const controller = new AbortController();
      const stop = () => controller.abort();
      res.once("close", stop);
      try {
        return sendJson(res, 200, await extensions.manage(input, controller.signal));
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ExtensionError) return sendFailure(res, 400, error.message);
        return sendFailure(res, 500, "EXTENSION_STORE_FAILED");
      } finally { res.off("close", stop); }
    }
    if (path === "/api/admin/translation") {
      if (!offline || hasForwardedHeaders(req) || !isDirectLoopback(req)) return sendFailure(res, 403, "LOCAL_ONLY");
      if (req.method === "GET") return sendJson(res, 200, offline.status());
      if (req.method !== "POST") return sendMethodNotAllowed(res, "GET, POST");
      if (!isSameOriginStateChange(req)) return sendFailure(res, 403, "ACTION_FORBIDDEN");
      const body = await readJsonBody(req, 16_384);
      if (!body.ok || !body.value) return sendFailure(res, body.status, body.error ?? "INVALID_BODY");
      const { action, texts } = body.value;
      if (action === "glossary" || action === "save_glossary") {
        try {
          if (action === "glossary") return sendJson(res, 200, offline.glossary());
          const { text, revision } = body.value;
          if (typeof text !== "string" || typeof revision !== "string" || !parseGlossary(text)) {
            return sendFailure(res, 400, "INVALID_ARGUMENTS");
          }
          const result = offline.saveGlossary({ text, revision });
          if (!result) return sendFailure(res, 409, "GLOSSARY_CHANGED");
          return sendJson(res, 200, result);
        } catch {
          return sendFailure(res, 503, "GLOSSARY_UNAVAILABLE");
        }
      }
      if (action === "translate") {
        if (!isTranslationInput(texts)) return sendFailure(res, 400, "INVALID_ARGUMENTS");
        if (!rateLimiter.check("offline:translate", now()).allowed) return sendFailure(res, 429, "RATE_LIMITED");
        const abort = new AbortController();
        const cancel = () => abort.abort();
        res.once("close", cancel);
        try {
          return sendJson(res, 200, { texts: await offline.translate(texts, abort.signal) });
        } catch (error) {
          if (abort.signal.aborted) return;
          if (error instanceof Error && ["TRANSLATION_BUSY", "PACK_REQUIRED", "PACK_INVALID"].includes(error.message)) {
            return sendFailure(res, 409, error.message);
          }
          return sendFailure(res, 503, "OFFLINE_ENGINE_FAILED");
        } finally { res.off("close", cancel); }
      }
      if (action === "check" || action === "import" || action === "install") {
        await offline.check();
        const status = offline.status();
        if (action === "check" || status.state === "ready" || status.state === "downloading") return sendJson(res, 200, status);
        // A local import stays offline even if Firefox evicts files after the preview.
        const needsDownload = action === "install" && status.received + status.reusable < status.total;
        if (needsDownload) {
          const ctx = ownerContext({}, "");
          const decision = evaluatePolicy(ctx, "web.fetch", {});
          activeAudit.record(ctx, "web.fetch", {}, decision);
          if (!decision.allowed || !config.web_tools.enabled) return sendFailure(res, 403, "ACTION_FORBIDDEN");
        }
        if (!rateLimiter.check("offline:install", now()).allowed) return sendFailure(res, 429, "RATE_LIMITED");
        offline.install(needsDownload);
      } else if (action === "cancel") await offline.cancel();
      else if (action === "remove") {
        if (!offline.remove()) return sendFailure(res, 409, "TRANSLATION_BUSY");
      } else return sendFailure(res, 400, "INVALID_ARGUMENTS");
      return sendJson(res, 200, offline.status());
    }
    if (path === "/api/admin/discovery") {
      if (deployment.mode !== "local" || !isLocalExtensionRequest(req)) {
        return sendFailure(res, 403, "LOCAL_ONLY");
      }
      if (!discovery) return sendFailure(res, 503, "DISCOVERY_STORE_UNAVAILABLE");
      const trackingOptions = () => {
        const visible = ownerVisibleScopes(config);
        return config.workspaces.filter(ws => ws.default_depth !== "catalog-only" &&
          !ws.visibility.startsWith("blog-public") && visible.includes(ws.visibility));
      };
      if (req.method === "GET" && url.searchParams.get("view") === "summary") {
        return sendJson(res, 200, discovery.summary());
      }
      if (req.method === "POST") {
        if (!isSameOriginStateChange(req)) return sendFailure(res, 403, "ACTION_FORBIDDEN");
        const body = await readJsonBody(req, 8192);
        if (!body.ok || !body.value) return sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        if (body.value.action === "translate" || body.value.action === "summarize" || body.value.action === "abstract") {
          const translating = body.value.action === "translate";
          if (typeof body.value.id !== "string") return sendFailure(res, 400, "INVALID_ARGUMENTS");
          if (!translating) {
            const ctx = ownerContext({}, "");
            const decision = evaluatePolicy(ctx, "web.fetch", {});
            activeAudit.record(ctx, "web.fetch", {}, decision);
            if (!decision.allowed || !config.web_tools.enabled) return sendFailure(res, 403, "ACTION_FORBIDDEN");
          }
          if (body.value.action === "abstract") {
            if (!rateLimiter.check("discovery:abstract", now()).allowed) return sendFailure(res, 429, "RATE_LIMITED");
            try {
              const summary = await discovery.abstract(body.value.id);
              if (!summary) return sendFailure(res, 404, "ARTICLE_NOT_FOUND");
              return sendJson(res, 200, { summary });
            } catch (error) {
              if (error instanceof Error && error.message === "ABSTRACT_BUSY") return sendFailure(res, 409, "ABSTRACT_BUSY");
              return sendFailure(res, 502, "ABSTRACT_UNAVAILABLE");
            }
          }
          const gateway = backgroundGateway(translating ? "translation_model_id" : "summary_model_id");
          if (!gateway) return sendFailure(res, 503, "LLM_GATEWAY_NOT_CONFIGURED");
          if (!rateLimiter.check(translating ? "discovery:translate" : "discovery:summary", now()).allowed) return sendFailure(res, 429, "RATE_LIMITED");
          const abort = new AbortController();
          const cancel = () => abort.abort();
          res.once("close", cancel);
          const activity = background.start(translating ? "translation" : "discovery");
          try {
            const result = translating
              ? await discovery.translate(body.value.id, gateway, abort.signal)
              : await discovery.summarize(body.value.id, gateway, body.value.en === true, abort.signal);
            activity.finish(result ? "completed" : "discard");
            if (!result) return sendFailure(res, 404, "ARTICLE_NOT_FOUND");
            return sendJson(res, 200, result);
          } catch (error) {
            const busy = translating ? "TRANSLATION_BUSY" : "SUMMARY_BUSY";
            activity.finish(abort.signal.aborted || (error instanceof Error && error.message === busy) ? "discard" : "failed");
            if (abort.signal.aborted) return;
            if (error instanceof Error && error.message === busy) return sendFailure(res, 409, busy);
            return sendFailure(res, 502, translating ? "TRANSLATION_FAILED" : "ARTICLE_SUMMARY_FAILED");
          } finally { res.off("close", cancel); }
        }
        const selected = body.value.tracking_workspace;
        if (body.value.action === "settings" && selected != null && !trackingOptions().some(ws => ws.id === selected)) {
          return sendFailure(res, 403, "SCOPE_FORBIDDEN");
        }
        if (body.value.action === "refresh") await discovery.refresh();
        else if (!discovery.update(body.value)) return sendFailure(res, 400, "INVALID_ARGUMENTS");
        if (body.value.action === "translation_mode" && url.searchParams.get("view") === "translation_mode") {
          return sendJson(res, 200, { translation_mode: discovery.translationMode });
        }
        if (body.value.action === "mark" && url.searchParams.get("view") === "mark") {
          return sendJson(res, 200, { id: body.value.id, mark: body.value.mark });
        }
      } else if (req.method !== "GET") return sendMethodNotAllowed(res, "GET, POST");
      // A settings write has already committed. Optional personalization
      // must not turn its receipt into a failed save or reuse stale interests.
      let interests: Map<string, number> | undefined;
      if (discovery.shouldUseInterests() && services.profile_user) {
        try {
          const entries = await services.profile_user.listEntries(ownerContext({}, ""), { scope: "global", status: "active" });
          interests = interestWeights(entries);
        } catch { /* A fresh local read can retry without changing the settings. */ }
      }
      const tracked = discovery.trackingWorkspace;
      const target = tracked && trackingOptions().find(ws => ws.id === tracked);
      const epoch = folderEpoch;
      const trail = target ? await readTracking(options.ipc, target.id,
        workspaceScopeAliases(target).filter(scope => ownerVisibleScopes(config).includes(scope)),
        () => activeAudit.record(ownerContext({ workspace_id: target.id }, ""), "catalog.read",
          { workspace_id: target.id }, decisionOf(true, "ALLOWED")),
        () => epoch === folderEpoch && discovery?.trackingWorkspace === tracked && trackingOptions().includes(target)
          && authenticateOwner(req).authenticated) : undefined;
      if (!authenticateOwner(req).authenticated) return sendFailure(res, 403, "AUTH_REQUIRED");
      const digest = discovery.view(interests, trail);
      if (digest.show_suggestions && !interests) digest.interests_unavailable = true;
      digest.tracking_options = trackingOptions().map(({ id, name }) => ({ id, name }));
      return sendJson(res, 200, digest);
    }
    if (path === "/api/admin/desktop/shell") return handleDesktopShell(req, res);
    if (path === "/api/admin/desktop/downloads" || path.startsWith("/api/admin/desktop/update/")) {
      if (!requireDesktopAdmin(req, res) || !desktopBridge) return;
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      if (!isSameOriginDesktopRequest(req) || req.headers.origin === undefined) {
        return sendFailure(res, 403, "ACTION_FORBIDDEN");
      }
      if (path === "/api/admin/desktop/downloads") {
        if (url.search || req.headers["transfer-encoding"] || Number(req.headers["content-length"] ?? 0) !== 0) {
          return sendFailure(res, 400, "INVALID_ARGUMENTS");
        }
        try {
          return sendJson(res, 200, await fetchDesktopDownloads(options.desktop_downloads_fetch_impl));
        } catch {
          return sendFailure(res, 502, "DOWNLOADS_UNAVAILABLE");
        }
      }
      const action = /^\/api\/admin\/desktop\/update\/(status|auto|check|download|save|install|mode-manual|mode-check|mode-download)$/.exec(path)?.[1];
      if (!action) return sendFailure(res, 404, "NOT_FOUND");
      if (action === "install" && (inFlightRoutes > 1 || approvalRegistry.hasPending() || agentBridge.hasPending() ||
          profileSyncInFlight || profileJobs.size || discovery?.isBusy() || offline?.isBusy())) {
        return sendFailure(res, 409, "UPDATE_BUSY", { message: "请等待当前任务结束后再安装" });
      }
      try {
        const response = await desktopBridge.request("POST", `/desktop/update/${action}`);
        return sendJson(res, response.status, response.body ?? {});
      } catch {
        return sendFailure(res, 502, "DESKTOP_BRIDGE_UNAVAILABLE");
      }
    }
    if (path.startsWith("/api/admin/desktop/window/")) {
      return handleDesktopWindow(req, res, path);
    }

    if (path === "/api/admin/desktop/pty/directories") return browseTerminal(req, res);
    if (path === "/api/admin/desktop/pty/sessions" || path.startsWith("/api/admin/desktop/pty/sessions/")) {
      return handleDesktopPty(req, res, url);
    }

    if (path === "/api/admin/work-tasks" || path === "/api/admin/work-tasks/rollback") {
      if (!requireLocalMachineAdmin(req, res)) return;
      if (hasProxyHeaders(req) || isIsolatedTestDataDir) return sendFailure(res, 403, "LOCAL_ONLY");
      if (path === "/api/admin/work-tasks") {
        if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
        const session = url.searchParams.get("session_id");
        if (!session || session.length > 256) return sendFailure(res, 400, "INVALID_ARGUMENTS");
        return sendJson(res, 200, { tasks: work.list(ownerContext({ session_id: session }, "")) });
      }
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      if (authenticateOwner(req).method !== "bearer_token" && !isSameOriginDesktopRequest(req)) {
        return sendFailure(res, 403, "ACTION_FORBIDDEN");
      }
      const body = await readJsonBody(req, 1024);
      if (!body.ok || !body.value) return sendFailure(res, body.status, body.error ?? "INVALID_BODY");
      const { session_id, id } = body.value;
      if (typeof session_id !== "string" || typeof id !== "string") return sendFailure(res, 400, "INVALID_ARGUMENTS");
      try {
        return sendJson(res, 200, { task: await work.rollback(ownerContext({ session_id }, ""), id) });
      } catch (error) {
        const failed = workCheckFailure(error);
        return sendJson(res, failed.status, failed.body);
      }
    }

    if (path === "/api/admin/agents/confirm" || path === "/api/admin/agents/cancel") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      const body = await readJsonBody(req, 32 * 1024);
      if (!body.ok || !body.value || typeof body.value.session_id !== "string" ||
          typeof body.value.approval_id !== "string") return sendFailure(res, 400, "INVALID_ARGUMENTS");
      const terminal = terminalIdentity(req);
      if (!terminal) return sendFailure(res, 403, "ACTION_FORBIDDEN");
      const ctx = ownerContext({ session_id: body.value.session_id }, "");
      ctx.interaction_mode = "work";
      ctx.strict_grounding = harnessSettings.getSnapshot().safety.default_strict_grounding;
      const controller = new AbortController();
      const abort = () => controller.abort();
      res.once("close", abort);
      if (res.destroyed) controller.abort();
      try {
        const reply = await agentBridge.resolve(ctx, terminal, body.value, path.endsWith("/confirm"),
          controller.signal, options.llm ?? (modelRegistry.getRoutingSummary().configured ? dynamicLlm : baseDeps.llm),
          () => !harnessSettings.getSnapshot().safety.default_strict_grounding &&
            terminalIdentity(req)?.binding === terminal.binding);
        if (!res.destroyed) sendJson(res, reply.status, reply.body);
      } finally {
        res.off("close", abort);
      }
      return;
    }
    if (path === "/api/admin/approvals/cancel") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      if (!requireLocalMachineAdmin(req, res)) return;
      const body = await readJsonBody(req, 1024);
      if (!body.ok || !body.value) return sendFailure(res, body.status, body.error ?? "INVALID_BODY");
      const reply = await approvalRegistry.cancel(ownerContext({}, "").viewer.user_id, body.value.approval_id);
      return sendJson(res, reply.status, reply.body);
    }

    if (path === "/api/admin/verifier/confirm") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      if (!requireDesktopAdmin(req, res, DESKTOP_VERIFIER_PLUGIN_ID)) return;
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) return sendFailure(res, body.status, body.error ?? "INVALID_BODY");
      if (!runtime.plugin_host.isEnabled(DESKTOP_VERIFIER_PLUGIN_ID)) return sendFailure(res, 403, "PLUGIN_DISABLED");
      const ctx = ownerContext({}, "");
      const { entry: boundApproval, reply } = await approvalRegistry.begin(ctx.viewer.user_id, VERIFIER_RUN_TOOL, body.value);
      if (reply) return sendJson(res, reply.status, reply.body);
      if (!await checkProposalFolder(res, boundApproval, body.value.workspace_id)) return;
      const taskContext = { ...ctx, session_id: boundApproval?.session ?? ctx.session_id };
      let proposed: WorkRun | undefined;
      if (boundApproval?.work) {
        try {
          proposed = await work.confirm(taskContext, boundApproval.work, boundApproval.workspace);
        } catch (error) {
          const failed = workCheckFailure(error, true);
          const stale = await approvalRegistry.finish(boundApproval, failed.status, failed.body);
          return sendJson(res, stale.status, stale.body);
        }
      }
      const { approval_id: _id, ...params } = body.value;
      const result = await background.run("verification", () => executeApprovedVerification(ctx, options.ipc, {
        ...(params as unknown as VerifierRunParams),
        ...(boundApproval?.expected_sha256 ? { expected_sha256: boundApproval.expected_sha256 } : {}),
        confirmed_by: ctx.viewer.user_id,
      }, {
        deployment_mode: deployment.mode,
        desktop_host: isDesktopHost,
        resolve_workspace: (id) => resolveVerifierWorkspace(config, cwd, id),
        still_enabled: () => runtime.plugin_host.isEnabled(DESKTOP_VERIFIER_PLUGIN_ID),
        audit: activeAudit,
      }), value => value.status === "success");
      emitLog(result.status === "success" ? "info" : "warn", "verification_confirmed", "受控脚本验证确认结果", {
        ...result.audit, status: result.status, reason_code: result.reason_code,
        exit_code: result.exit_code, timed_out: result.timed_out, duration_ms: result.duration_ms,
      });
      const responseStatus =
        result.status === "denied"
          ? (result.reason_code === "INVALID_ARGUMENTS" ? 400 : 403)
          : result.reason_code === "TARGET_CHANGED"
            ? 409
            : 200;
      const responseBody =
        responseStatus === 200
          ? (result as unknown as Record<string, unknown>)
          : ({ error: result.reason_code, ...result } as unknown as Record<string, unknown>);
      if (proposed) await work.confirmed(proposed, taskContext,
        result.status === "success" && result.exit_code === 0 && !result.timed_out, true);
      const finished = await approvalRegistry.finish(boundApproval, responseStatus, responseBody);
      return sendJson(res, finished.status, finished.body);
    }

    if (path === "/api/admin/chat/feedback" || path.startsWith("/api/admin/chat/feedback/")) {
      return handleChatFeedback(req, res, url);
    }

    if (path === QUICK_ATTACH_PATH) {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      return quickAttachWorkspace(req, res);
    }

    if (path === "/api/admin/workspaces") {
      if (req.method === "GET") {
        const includePaths = url.searchParams.get("include_paths") === "1";
        if (includePaths) {
          if (!requireLocalMachineAdmin(req, res)) return;
          if (hasProxyHeaders(req)) return sendFailure(res, 403, "ACTION_FORBIDDEN");
        }
        const activity = await folderActivity();
        sendJson(res, 200, {
          workspaces: config.workspaces.map(ws => ({
            ...workspaceSummary(ws), ...activityFields(activity, ws.id),
            ...(includePaths && isWorkspaceOwnerWritable(ws) ? { root_path: workspaceRoot(ws, cwd) } : {}),
          })),
        });
        return;
      }
      if (req.method !== "POST") return sendMethodNotAllowed(res, "GET, POST");
      if (!requireLocalMachineAdmin(req, res)) return;
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      const resolved = resolveImport(res, body.value.path);
      if (!resolved) return;
      const name =
        typeof body.value.name === "string" && body.value.name.trim().length > 0
          ? body.value.name.trim().slice(0, 80)
          : basename(resolved.path);
      const { id: workspaceId, visibility, scopes } = newDirectoryIdentity(name, resolved.path);
      const explicitVisibility =
        typeof body.value.visibility === "string" && body.value.visibility.trim().length > 0
          ? body.value.visibility.trim()
          : null;
      const requestedVisibility = explicitVisibility ?? visibility;
      if (requestedVisibility.startsWith("blog-public")) {
        sendFailure(res, 403, "SCOPE_FORBIDDEN");
        return;
      }
      if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(requestedVisibility)) {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      if (explicitVisibility && scopes.has(explicitVisibility)) {
        return sendFailure(res, 409, "SCOPE_CONFLICT");
      }
      const allowOwnerWrite = body.value.allow_owner_write === true;
      const depthPlan = await resolveImportEmbeddingDepth(body.value, resolved.path);
      if (!depthPlan.ok) {
        sendFailure(res, depthPlan.status, depthPlan.code, depthPlan.detail);
        return;
      }
      const workspace: WorkspaceConfig = {
        id: workspaceId,
        name,
        path: resolved.path,
        visibility: requestedVisibility,
        default_depth: depthPlan.depth,
        allow_owner_write: allowOwnerWrite,
      };
      const imported = await registerDirectoryImport(res, workspace);
      if (!imported) return;
      const { scan, persisted } = imported;
      knowledgeOrg.syncWithWorkspaces(config.workspaces);
      const ctx = ownerContext({ workspace_id: workspace.id }, "");
      activeAudit.record(
        ctx,
        "workspace.register",
        { workspace_id: workspace.id },
        decisionOf(true, "ALLOWED"),
      );
      logEvent(options.logger, {
        event: "workspace_registered",
        workspace_id: workspace.id,
        persisted,
      });
      const profileCompiling = workspace.default_depth !== "catalog-only" &&
        scheduleCorpusProfile(ctx, workspace.id, workspace.visibility);
      sendJson(res, 200, {
        workspace: {
          id: workspace.id,
          name: workspace.name,
          path: workspace.path,
          visibility: workspace.visibility,
          default_depth: workspace.default_depth,
          allow_owner_write: workspace.allow_owner_write,
        },
        scan,
        profile_compiling: profileCompiling,
      });
      return;
    }

    if (path === "/api/admin/workspaces/default-notes") {
      if (req.method === "GET") return sendJson(res, 200, defaultNotesPayload());
      if (req.method !== "PUT") return sendMethodNotAllowed(res, "GET, PUT");
      if (!requireLocalMachineAdmin(req, res)) return;
      return updateDefaultNotes(req, res);
    }

    if (path === "/api/admin/workspaces/inspect") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      if (!requireLocalMachineAdmin(req, res)) return;
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      const resolved = resolveWorkspaceDirectory(body.value.path, cwd);
      if (!resolved.ok) return sendFailure(res, resolved.error === "PATH_FORBIDDEN" ? 403 : 400, resolved.error);
      const alreadyRegistered = !!mountedAt(resolved.path);
      const preview = await inspectWorkspaceDirectory(resolved.path);
      const activeEmbed = modelRegistry.getActiveEmbeddingTarget();
      const binding = embeddingRuntime(activeEmbed);
      const embeddingMode = binding.mode === "bridge" ? (binding.local ? "local_bridge" : "remote")
        : activeEmbed.protocol;
      sendJson(res, 200, {
        path: resolved.path,
        suggested_name: basename(resolved.path) || resolved.path,
        already_registered: alreadyRegistered,
        supports_on_demand: true,
        estimated_files: preview.estimated_files,
        count_capped: preview.count_capped,
        total_bytes: preview.total_bytes,
        estimated_embed_tokens: preview.estimated_embed_tokens,
        large_files: preview.large_files,
        large_files_count: preview.large_files_count,
        large_file_threshold_mb: preview.large_file_threshold_mb,
        requires_large_file_confirm: preview.requires_large_file_confirm,
        embedding_mode: embeddingMode,
        embedding_model: activeEmbed.model_id,
        top_entries: preview.top_entries,
        will_actions: [
          "扫描目录内非敏感文本/代码并写入 RAG 知识库索引",
          "默认对超大文档仅做本地 FTS5 词法索引，避免误耗 Embedding API 额度",
          "分析目录结构并编译目录画像（corpus_profile）",
        ],
      });
      return;
    }

    if (path === "/api/admin/workspaces/pick-folder") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      if (!requireLocalMachineAdmin(req, res)) return;
      if (isDesktopHost && !requireDesktopAdmin(req, res)) return;
      try {
        const native = isDesktopHost && desktopBridge ? await desktopBridge.pickFolder().catch(() => null) : null;
        const picked = native && !native.unavailable ? native : await folderPicker();
        sendJson(res, 200, {
          cancelled: picked.cancelled === true,
          ...(typeof picked.path === "string" && picked.path.length > 0 ? { path: picked.path } : {}),
          ...(picked.unavailable ? { unavailable: true } : {}),
          ...(typeof picked.message === "string" && picked.message.length > 0
            ? { message: picked.message }
            : {}),
        });
      } catch {
        sendJson(res, 200, {
          cancelled: false,
          unavailable: true,
          message: "无法打开系统文件夹选择框",
        });
      }
      return;
    }

    if (path === "/api/admin/workspaces/remove") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      if (!requireLocalMachineAdmin(req, res)) return;
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      const workspaceId =
        typeof body.value.workspace_id === "string" ? body.value.workspace_id.trim() : "";
      if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      await removeWorkspaceById(req, res, workspaceId);
      return;
    }

    const activityRoute = /^\/api\/admin\/workspaces\/([^/]+)\/activity$/.exec(path);
    if (activityRoute) {
      if (req.method !== "PATCH") return sendMethodNotAllowed(res, "PATCH");
      if (deployment.mode !== "local" || !isLocalExtensionRequest(req)) return sendFailure(res, 403, "LOCAL_ONLY");
      let id: string;
      try { id = decodeURIComponent(activityRoute[1]!); } catch { return sendFailure(res, 400, "INVALID_ARGUMENTS"); }
      if (!WORKSPACE_ID_PATTERN.test(id)) return sendFailure(res, 400, "INVALID_ARGUMENTS");
      const body = await readJsonBody(req, 512);
      if (!body.ok || !body.value) return sendFailure(res, body.status, body.error ?? "INVALID_BODY");
      const keys = Object.keys(body.value);
      const field = keys[0];
      if (keys.length !== 1 || (field !== "auto_update" && field !== "frozen")) return sendFailure(res, 400, "INVALID_ARGUMENTS");
      const value = body.value[field];
      if (typeof value !== "boolean") return sendFailure(res, 400, "INVALID_ARGUMENTS");
      if (!config.workspaces.some(ws => ws.id === id)) return sendFailure(res, 404, "WORKSPACE_NOT_FOUND");
      const before = await workspaceActivity(options.ipc, id);
      if (!options.ipc.setWorkspaceActivity || before === "unsupported") return sendFailure(res, 501, "WORKSPACE_ACTIVITY_UNSUPPORTED");
      const previous = before instanceof Map && before.get(id);
      if (!previous) return sendFailure(res, 503, "WORKSPACE_ACTIVITY_UNAVAILABLE");
      if (field === "auto_update" && previous.frozen) return sendFailure(res, 409, "WORKSPACE_FROZEN");
      if (previous[field] === value) return sendJson(res, 200, { workspace_id: id, ...activityFields(before, id) });
      try {
        const row = await options.ipc.setWorkspaceActivity({ workspace_id: id, [field]: value });
        if (row.workspace_id !== id || row[field] !== value ||
            typeof row.auto_update !== "boolean" || typeof row.frozen !== "boolean") {
          return sendFailure(res, 503, "WORKSPACE_ACTIVITY_UNAVAILABLE");
        }
        activeAudit.record(ownerContext({ workspace_id: id }, ""), "workspace.set_activity",
          { workspace_id: id, [field]: value }, decisionOf(true, "ALLOWED"));
        sendJson(res, 200, { workspace_id: id, frozen: row.frozen, auto_update: row.auto_update });
      } catch (error) {
        if (error instanceof IpcClientError) {
          if (error.code === "METHOD_NOT_FOUND") return sendFailure(res, 501, "WORKSPACE_ACTIVITY_UNSUPPORTED");
          if (error.code === "WORKSPACE_NOT_FOUND") return sendFailure(res, 404, "WORKSPACE_NOT_FOUND");
        }
        sendFailure(res, 503, "WORKSPACE_ACTIVITY_UNAVAILABLE");
      } finally {
        // The daemon may have committed a change even when its reply was lost.
        if (field === "frozen") folderEpoch++;
      }
      return;
    }

    const workspaceRoute = /^\/api\/admin\/workspaces\/([^/]+)$/.exec(path);
    if (workspaceRoute) {
      if (req.method !== "PATCH" && req.method !== "DELETE") return sendMethodNotAllowed(res, "PATCH, DELETE");
      if (!requireLocalMachineAdmin(req, res)) return;
      let workspaceId = workspaceRoute[1] ?? "";
      try {
        workspaceId = decodeURIComponent(workspaceId);
      } catch {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      if (req.method === "PATCH") return updateWorkspaceWritePolicy(req, res, workspaceId);
      return removeWorkspaceById(req, res, workspaceId);
    }

    async function collectWorkspaceFileStats(): Promise<
      Map<string, { file_count: number; indexed_count: number }>
    > {
      const counts = new Map<string, { file_count: number; indexed_count: number }>();
      if (options.ipc.catalogSummary) {
        try {
          const scopes = new Map(config.workspaces.map(ws => [ws.id, workspaceScopeAliases(ws)]));
          const result = await options.ipc.catalogSummary({ visible_scopes: ownerVisibleScopes(config) });
          for (const row of result.workspaces) {
            if (!scopes.get(row.workspace_id)?.includes(row.visibility)) continue;
            const current = counts.get(row.workspace_id) ?? { file_count: 0, indexed_count: 0 };
            current.file_count += row.file_count;
            current.indexed_count += row.indexed_count;
            counts.set(row.workspace_id, current);
          }
          return counts;
        } catch {
          counts.clear(); // Older daemons only support catalog.list.
        }
      }
      // 按每个工作区独立查询精确总数（limit=1 取 SQLite COUNT(*)），
      // 避免超大代码仓占满全局翻页上限导致排在后面的分区显示为 0/0，并显著降低 IPC 传输开销。
      await Promise.all(
        config.workspaces.map(async (ws) => {
          try {
            const scopes = workspaceScopeAliases(ws);
            const [allListing, indexedListing] = await Promise.all([
              options.ipc.listCatalog({
                visible_scopes: scopes,
                workspace_id: ws.id,
                limit: 1,
                offset: 0,
              }),
              options.ipc.listCatalog({
                visible_scopes: scopes,
                workspace_id: ws.id,
                filters: { index_state: "indexed" },
                limit: 1,
                offset: 0,
              }),
            ]);
            const fileCount =
              typeof allListing.total === "number" && Number.isFinite(allListing.total)
                ? allListing.total
                : Array.isArray(allListing.files)
                  ? allListing.files.length
                  : 0;
            const indexedCount =
              typeof indexedListing.total === "number" && Number.isFinite(indexedListing.total)
                ? indexedListing.total
                : Array.isArray(indexedListing.files)
                  ? indexedListing.files.filter((file) => file.index_state === "indexed").length
                  : 0;
            counts.set(ws.id, { file_count: fileCount, indexed_count: indexedCount });
          } catch {
            // 单个工作区暂不可达时不影响其余分区统计。
          }
        }),
      );
      return counts;
    }

    async function knowledgeOrgPayload(reqObj: IncomingMessage): Promise<Record<string, unknown>> {
      knowledgeOrg.syncWithWorkspaces(config.workspaces);
      const { groups, partitions } = knowledgeOrg.list();
      const [stats, activity] = await Promise.all([collectWorkspaceFileStats(), folderActivity()]);
      const wsById = new Map(config.workspaces.map((ws) => [ws.id, ws]));
      const local = deployment.mode === "local" && isDirectLoopback(reqObj) && !hasProxyHeaders(reqObj);
      const enrichedPartitions = partitions.map((partition) => {
        let totalFiles = 0;
        let totalIndexed = 0;
        const roots = partition.roots.map((root) => {
          const stat = stats.get(root.workspace_id) ?? { file_count: 0, indexed_count: 0 };
          const wsCfg = wsById.get(root.workspace_id);
          totalFiles += stat.file_count;
          totalIndexed += stat.indexed_count;
          return {
            ...root,
            ...activityFields(activity, root.workspace_id),
            default_depth: wsCfg?.default_depth,
            ...(local && wsCfg ? { resolved_path: workspaceRoot(wsCfg, cwd) } : {}),
            ...(typeof wsCfg?.embed_enabled === "boolean"
              ? { embed_enabled: wsCfg.embed_enabled }
              : {}),
            ...(typeof wsCfg?.embed_default === "boolean" ? { embed_default: wsCfg.embed_default } : {}),
            file_count: stat.file_count,
            indexed_count: stat.indexed_count,
          };
        });
        const effectiveEmbedEnabled =
          typeof partition.rag_overrides?.embed_enabled === "boolean"
            ? partition.rag_overrides.embed_enabled
            : roots.some((r) => r.embed_enabled !== false);
        return {
          ...partition,
          effective_embed_enabled: effectiveEmbedEnabled,
          file_count: totalFiles,
          indexed_count: totalIndexed,
          roots,
        };
      });
      return {
        deployment_mode: deployment.mode,
        can_manage_local: local,
        groups,
        partitions: enrichedPartitions,
      };
    }

    function sendKnowledgeOrgError(resObj: ServerResponse, error: unknown): void {
      if (error instanceof KnowledgeOrgError) {
        sendFailure(resObj, error.status, error.code, { message: error.message });
        return;
      }
      sendFailure(resObj, 500, "INTERNAL_ERROR");
    }

    if (path === "/api/admin/logs") {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      const levelRaw = (url.searchParams.get("level") ?? "").trim();
      const sourceRaw = (url.searchParams.get("source") ?? "").trim();
      const q = (url.searchParams.get("q") ?? "").trim().slice(0, 200);
      const limitRaw = Number(url.searchParams.get("limit") ?? "120");
      const level =
        levelRaw === "debug" || levelRaw === "info" || levelRaw === "warn" || levelRaw === "error"
          ? levelRaw
          : undefined;
      const source =
        sourceRaw === "server" ||
        sourceRaw === "savaletd" ||
        sourceRaw === "embed-bridge" ||
        sourceRaw === "launcher" ||
        sourceRaw === "webui"
          ? sourceRaw
          : undefined;
      const result = savaletLogger.query({
        ...(level ? { level } : {}),
        ...(source ? { source } : {}),
        ...(q ? { q } : {}),
        limit: Number.isFinite(limitRaw) ? limitRaw : 120,
      });
      sendJson(res, 200, result);
      return;
    }

    if (path === "/api/admin/logs/client") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      const body = await readJsonBody(req, 16 * 1024);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      const levelRaw = typeof body.value.level === "string" ? body.value.level : "warn";
      const level: LogLevel =
        levelRaw === "debug" || levelRaw === "info" || levelRaw === "warn" || levelRaw === "error"
          ? levelRaw
          : "warn";
      const event =
        typeof body.value.event === "string" && body.value.event.trim().length > 0
          ? body.value.event.trim().slice(0, 80)
          : "webui_event";
      const message =
        typeof body.value.message === "string" && body.value.message.trim().length > 0
          ? body.value.message.trim().slice(0, 800)
          : event;
      const meta =
        body.value.meta && typeof body.value.meta === "object" && !Array.isArray(body.value.meta)
          ? (body.value.meta as Record<string, unknown>)
          : undefined;
      const entry = savaletLogger.record({
        level,
        source: "webui",
        event,
        message,
        meta,
      });
      sendJson(res, 200, { entry });
      return;
    }

    if (path === "/api/admin/knowledge" || path === "/api/admin/knowledge-org") {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      sendJson(res, 200, await knowledgeOrgPayload(req));
      return;
    }

    if (path === "/api/admin/groups") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      if (!requireLocalMachineAdmin(req, res)) return;
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      try {
        const group = knowledgeOrg.createGroup({
          name: typeof body.value.name === "string" ? body.value.name : "",
          ...(typeof body.value.description === "string"
            ? { description: body.value.description }
            : {}),
        });
        sendJson(res, 200, { group });
      } catch (error) {
        sendKnowledgeOrgError(res, error);
      }
      return;
    }

    const groupRoute = /^\/api\/admin\/groups\/([^/]+)$/.exec(path);
    if (groupRoute) {
      if (req.method !== "PATCH" && req.method !== "DELETE") {
        return sendMethodNotAllowed(res, "PATCH, DELETE");
      }
      if (!requireLocalMachineAdmin(req, res)) return;
      let groupId = groupRoute[1] ?? "";
      try {
        groupId = decodeURIComponent(groupId);
      } catch {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      if (!WORKSPACE_ID_PATTERN.test(groupId)) {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      if (req.method === "DELETE") {
        try {
          const result = knowledgeOrg.deleteGroup(groupId);
          sendJson(res, 200, result);
        } catch (error) {
          sendKnowledgeOrgError(res, error);
        }
        return;
      }
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      try {
        const group = knowledgeOrg.updateGroup(groupId, {
          ...(typeof body.value.name === "string" ? { name: body.value.name } : {}),
          ...(body.value.description === null || typeof body.value.description === "string"
            ? { description: body.value.description as string | null }
            : {}),
        });
        sendJson(res, 200, { group });
      } catch (error) {
        sendKnowledgeOrgError(res, error);
      }
      return;
    }

    if (path === "/api/admin/partitions") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      if (!requireLocalMachineAdmin(req, res)) return;
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      const resolved = resolveImport(res, body.value.path);
      if (!resolved) return;
      knowledgeOrg.syncWithWorkspaces(config.workspaces);
      const groupId =
        typeof body.value.group_id === "string" && body.value.group_id.trim().length > 0
          ? body.value.group_id.trim()
          : null;
      if (groupId && !knowledgeOrg.findGroup(groupId)) {
        sendFailure(res, 404, "GROUP_NOT_FOUND");
        return;
      }

      const partitionName =
        typeof body.value.name === "string" && body.value.name.trim().length > 0
          ? body.value.name.trim().slice(0, 80)
          : basename(resolved.path);
      const { id: workspaceId, visibility: scope } = newDirectoryIdentity(partitionName, resolved.path);
      const allowOwnerWrite = body.value.allow_owner_write === true;
      const depthPlan = await resolveImportEmbeddingDepth(body.value, resolved.path);
      if (!depthPlan.ok) {
        sendFailure(res, depthPlan.status, depthPlan.code, depthPlan.detail);
        return;
      }
      const workspace: WorkspaceConfig = {
        id: workspaceId,
        name: partitionName,
        path: resolved.path,
        visibility: scope,
        default_depth: depthPlan.depth,
        allow_owner_write: allowOwnerWrite,
      };
      const imported = await registerDirectoryImport(res, workspace);
      if (!imported) return;
      const { scan, persisted } = imported;
      const partition = knowledgeOrg.createPartition({
        name: partitionName,
        ...(typeof body.value.description === "string"
          ? { description: body.value.description }
          : {}),
        scope,
        group_id: groupId,
        root: {
          workspace_id: workspace.id,
          name: basename(resolved.path) || partitionName,
          path: workspace.path,
          allow_owner_write: workspace.allow_owner_write,
          added_at: clock().toISOString(),
        },
      });
      const ctx = ownerContext({ workspace_id: workspace.id }, "");
      activeAudit.record(
        ctx,
        "workspace.register",
        { workspace_id: workspace.id, partition_id: partition.id },
        decisionOf(true, "ALLOWED"),
      );
      const profileCompiling = workspace.default_depth !== "catalog-only" &&
        scheduleCorpusProfile(ctx, partition.id, partition.scope);
      sendJson(res, 200, {
        partition,
        scan,
        profile_compiling: profileCompiling,
        persisted,
      });
      return;
    }

    const partitionRootsCreate = /^\/api\/admin\/partitions\/([^/]+)\/roots$/.exec(path);
    if (partitionRootsCreate) {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      if (!requireLocalMachineAdmin(req, res)) return;
      let partitionId = partitionRootsCreate[1] ?? "";
      try {
        partitionId = decodeURIComponent(partitionId);
      } catch {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      if (!WORKSPACE_ID_PATTERN.test(partitionId)) {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      knowledgeOrg.syncWithWorkspaces(config.workspaces);
      const targetPartition = knowledgeOrg.findPartition(partitionId);
      if (!targetPartition) {
        sendFailure(res, 404, "PARTITION_NOT_FOUND");
        return;
      }
      if (targetPartition.protected || targetPartition.scope.startsWith("blog-public")) {
        sendFailure(res, 403, "PARTITION_PROTECTED", {
          message: "公开博客分区受保护，避免私有目录意外对访客可见；请新建独立分区后再挂载多目录。",
        });
        return;
      }
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      const resolved = resolveImport(res, body.value.path);
      if (!resolved) return;
      const rootName =
        typeof body.value.name === "string" && body.value.name.trim().length > 0
          ? body.value.name.trim().slice(0, 80)
          : basename(resolved.path);
      const { id: workspaceId } = newDirectoryIdentity(rootName, resolved.path);
      const allowOwnerWrite = body.value.allow_owner_write === true;
      const depthPlan = await resolveImportEmbeddingDepth(body.value, resolved.path);
      if (!depthPlan.ok) {
        sendFailure(res, depthPlan.status, depthPlan.code, depthPlan.detail);
        return;
      }
      // 与分区已有目录共享完全相同的 visibility（partition.scope），
      // 从而让增量扫描、RAG 检索与统一 corpus_profile 自然聚合该分区下全部目录。
      const override = targetPartition.rag_overrides?.embed_enabled;
      const rootIds = new Set(targetPartition.roots.map(r => r.workspace_id));
      const existingRoots = config.workspaces.filter(w => rootIds.has(w.id));
      const inheritOff = existingRoots.length > 0 && existingRoots.every(w => w.embed_enabled === false);
      const workspace: WorkspaceConfig = {
        id: workspaceId,
        name: rootName,
        path: resolved.path,
        visibility: targetPartition.scope,
        default_depth: depthPlan.depth,
        allow_owner_write: allowOwnerWrite,
        ...(typeof override === "boolean" ? { embed_enabled: override, embed_default: true } :
          inheritOff ? { embed_enabled: false } : {}),
      };
      // workspace.register starts the first scan before returning. A later sync would already
      // have sent the first batch from a lexical-only partition to the configured provider.
      if (workspace.embed_enabled === false && workspace.default_depth !== "catalog-only") {
        const configured = await options.ipc.configureIndex?.({
          workspace_overrides: [{ workspace_id: workspace.id, embed_enabled: false }],
        }).catch(() => null);
        if (!configured?.ok || configured.applied_workspaces !== 1) {
          return sendFailure(res, 503, "INDEX_POLICY_UNCONFIRMED", {
            detail: "数据服务未确认仅词法设置，已取消添加目录。请检查服务后重试。",
          });
        }
      }
      const imported = await registerDirectoryImport(res, workspace);
      if (!imported) return;
      const { scan, persisted } = imported;
      const rootRecord = {
        workspace_id: workspace.id,
        name: rootName,
        path: workspace.path,
        allow_owner_write: workspace.allow_owner_write,
        added_at: clock().toISOString(),
      };
      const updatedPartition = knowledgeOrg.addRoot(partitionId, rootRecord);
      const ctx = ownerContext({ workspace_id: workspace.id }, "");
      activeAudit.record(
        ctx,
        "workspace.register",
        { workspace_id: workspace.id, partition_id: partitionId },
        decisionOf(true, "ALLOWED"),
      );
      const profileCompiling = workspace.default_depth !== "catalog-only" &&
        scheduleCorpusProfile(ctx, updatedPartition.id, updatedPartition.scope);
      if (workspace.default_depth !== "catalog-only") {
        knowledgeAtlas.scheduleAutoSync(ownerVisibleScopes(config), partitionId);
        scheduleAutoProfileSync(1500);
      }
      sendJson(res, 200, {
        partition: updatedPartition,
        root: rootRecord,
        scan,
        profile_compiling: profileCompiling,
        persisted,
      });
      return;
    }

    const partitionRootDelete = /^\/api\/admin\/partitions\/([^/]+)\/roots\/([^/]+)$/.exec(path);
    if (partitionRootDelete) {
      if (req.method !== "DELETE") return sendMethodNotAllowed(res, "DELETE");
      if (!requireLocalMachineAdmin(req, res)) return;
      let partitionId = partitionRootDelete[1] ?? "";
      let workspaceId = partitionRootDelete[2] ?? "";
      try {
        partitionId = decodeURIComponent(partitionId);
        workspaceId = decodeURIComponent(workspaceId);
      } catch {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      if (!WORKSPACE_ID_PATTERN.test(partitionId) || !WORKSPACE_ID_PATTERN.test(workspaceId)) {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      knowledgeOrg.syncWithWorkspaces(config.workspaces);
      const targetPartition = knowledgeOrg.findPartition(partitionId);
      if (!targetPartition) {
        sendFailure(res, 404, "PARTITION_NOT_FOUND");
        return;
      }
      if (!targetPartition.roots.some((root) => root.workspace_id === workspaceId)) {
        sendFailure(res, 404, "WORKSPACE_NOT_FOUND");
        return;
      }
      if (targetPartition.roots.length <= 1) {
        sendFailure(res, 409, "LAST_ROOT_FORBIDDEN", {
          message: "最后一个目录不可单独移除，请直接删除整个分区。",
        });
        return;
      }
      if (typeof options.ipc.unregisterWorkspace !== "function") {
        sendFailure(res, 501, "WORKSPACE_UNREGISTER_UNAVAILABLE");
        return;
      }
      try {
        await options.ipc.unregisterWorkspace({ workspace_id: workspaceId });
      } catch {
        sendFailure(res, 502, "WORKSPACE_UNREGISTER_FAILED");
        return;
      }
      const removedWs = config.workspaces.find((item) => item.id === workspaceId);
      config.workspaces = config.workspaces.filter((item) => item.id !== workspaceId);
      mobile.registrationsChanged();
      if (removedWs) {
        const removedAliases = new Set(workspaceScopeAliases(removedWs));
        const remainingAliases = new Set(config.workspaces.flatMap(workspaceScopeAliases));
        replaceMcpScopes([
          ...config.mcp.allowed_scopes.filter(
            (scope) => !removedAliases.has(scope) || remainingAliases.has(scope),
          ),
          ...remainingAliases,
        ]);
      }
      const persisted = persistLocalWorkspaces(localConfigPath, config.workspaces);
      const updatedPartition = knowledgeOrg.removeRoot(partitionId, workspaceId);
      const ctx = ownerContext({}, "");
      activeAudit.record(
        ctx,
        "workspace.unregister",
        { workspace_id: workspaceId, partition_id: partitionId },
        decisionOf(true, "ALLOWED"),
      );
      scheduleCorpusProfile(ctx, updatedPartition.id, updatedPartition.scope);
      knowledgeAtlas.scheduleAutoSync(ownerVisibleScopes(config), partitionId);
      sendJson(res, 200, {
        partition: updatedPartition,
        removed_workspace_id: workspaceId,
        persisted,
      });
      return;
    }

    const partitionScanRoute = /^\/api\/admin\/partitions\/([^/]+)\/scan$/.exec(path);
    if (partitionScanRoute) {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      let partitionId = partitionScanRoute[1] ?? "";
      try {
        partitionId = decodeURIComponent(partitionId);
      } catch {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      if (!WORKSPACE_ID_PATTERN.test(partitionId)) {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      knowledgeOrg.syncWithWorkspaces(config.workspaces);
      const targetPartition = knowledgeOrg.findPartition(partitionId);
      if (!targetPartition) {
        sendFailure(res, 404, "PARTITION_NOT_FOUND");
        return;
      }
      const body = await readJsonBody(req, CHAT_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      const mode = body.value.mode === "full" ? "full" : "incremental";
      const ctx = ownerContext({}, "");
      activeAudit.record(
        ctx,
        "workspace.scan",
        { partition_id: partitionId, mode },
        decisionOf(true, "ALLOWED"),
      );
      try {
        const scan = await scanFolders(targetPartition.roots.map(root => root.workspace_id), mode);
        const profileCompiling = scheduleCorpusProfile(ctx, targetPartition.id, targetPartition.scope);
        knowledgeAtlas.scheduleAutoSync(ownerVisibleScopes(config), partitionId);
        scheduleAutoProfileSync(1500);
        sendJson(res, 200, {
          partition_id: partitionId,
          ...scan,
          profile_compiling: profileCompiling,
        });
      } catch (error) {
        scanFailure(res, error);
      }
      return;
    }

    const partitionRoute = /^\/api\/admin\/partitions\/([^/]+)$/.exec(path);
    if (partitionRoute) {
      if (req.method !== "PATCH" && req.method !== "DELETE") {
        return sendMethodNotAllowed(res, "PATCH, DELETE");
      }
      if (!requireLocalMachineAdmin(req, res)) return;
      let partitionId = partitionRoute[1] ?? "";
      try {
        partitionId = decodeURIComponent(partitionId);
      } catch {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      if (!WORKSPACE_ID_PATTERN.test(partitionId)) {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      knowledgeOrg.syncWithWorkspaces(config.workspaces);
      if (req.method === "PATCH") {
        const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
        if (!body.ok || !body.value) {
          sendFailure(res, body.status, body.error ?? "INVALID_BODY");
          return;
        }
        try {
          const hasRagOverridesField = Object.prototype.hasOwnProperty.call(
            body.value,
            "rag_overrides",
          );
          const ragOverridesInput = hasRagOverridesField
            ? body.value.rag_overrides === null
              ? null
              : (normalizePartitionRagOverrides(body.value.rag_overrides) ?? null)
            : undefined;
          const partition = knowledgeOrg.updatePartition(partitionId, {
            ...(typeof body.value.name === "string" ? { name: body.value.name } : {}),
            ...(body.value.description === null || typeof body.value.description === "string"
              ? { description: body.value.description as string | null }
              : {}),
            ...(body.value.group_id === null || typeof body.value.group_id === "string"
              ? { group_id: body.value.group_id as string | null }
              : {}),
            ...(ragOverridesInput !== undefined ? { rag_overrides: ragOverridesInput } : {}),
          });
          let indexSynced: boolean | undefined;
          if (hasRagOverridesField) {
            const nextEmbed = partition.rag_overrides?.embed_enabled;
            const rootIds = new Set(partition.roots.map((r) => r.workspace_id));
            const nextWorkspaces = config.workspaces.map(ws => {
              if (!rootIds.has(ws.id)) return ws;
              if (typeof nextEmbed === "boolean") {
                if (ws.embed_default !== undefined && ws.embed_enabled === nextEmbed) return ws;
                return { ...ws, embed_enabled: nextEmbed, embed_default: ws.embed_default ?? ws.embed_enabled ?? true };
              } else if (ws.embed_default !== undefined) {
                const { embed_default, ...original } = ws;
                return { ...original, embed_enabled: embed_default };
              }
              return ws;
            });
            const changed = nextWorkspaces.some((w, i) => w !== config.workspaces[i]);
            const persisted = !changed || persistLocalWorkspaces(localConfigPath, nextWorkspaces);
            if (changed && persisted) config.workspaces = nextWorkspaces;
            indexSynced = await syncIndexConfigure();
            if (!persisted) return sendFailure(res, 500, "INDEX_POLICY_NOT_PERSISTED", {
              detail: "分区设置已更新，但未能写入启动配置。请检查本机配置文件的写入权限并重试。",
            });
          }
          sendJson(res, 200, { partition, index_synced: indexSynced });
        } catch (error) {
          sendKnowledgeOrgError(res, error);
        }
        return;
      }
      const targetPartition = knowledgeOrg.findPartition(partitionId);
      if (!targetPartition) {
        sendFailure(res, 404, "PARTITION_NOT_FOUND");
        return;
      }
      if (targetPartition.protected || targetPartition.scope.startsWith("blog-public")) {
        sendFailure(res, 403, "PARTITION_PROTECTED");
        return;
      }
      if (typeof options.ipc.unregisterWorkspace !== "function") {
        sendFailure(res, 501, "WORKSPACE_UNREGISTER_UNAVAILABLE");
        return;
      }
      const removedIds: string[] = [];
      try {
        for (const root of targetPartition.roots) {
          await options.ipc.unregisterWorkspace({ workspace_id: root.workspace_id });
          removedIds.push(root.workspace_id);
        }
      } catch {
        sendFailure(res, 502, "WORKSPACE_UNREGISTER_FAILED");
        return;
      }
      const removedSet = new Set(removedIds);
      const removedWorkspaces = config.workspaces.filter((item) => removedSet.has(item.id));
      const removedAliases = new Set(removedWorkspaces.flatMap(workspaceScopeAliases));
      config.workspaces = config.workspaces.filter((item) => !removedSet.has(item.id));
      mobile.registrationsChanged();
      const remainingAliases = new Set(config.workspaces.flatMap(workspaceScopeAliases));
      replaceMcpScopes([
        ...config.mcp.allowed_scopes.filter(
          (scope) => !removedAliases.has(scope) || remainingAliases.has(scope),
        ),
        ...remainingAliases,
      ]);
      const persisted = persistLocalWorkspaces(localConfigPath, config.workspaces);
      const deleted = knowledgeOrg.deletePartition(partitionId);
      clearMissingDefaultPartition();
      const ctx = ownerContext({}, "");
      activeAudit.record(
        ctx,
        "workspace.unregister",
        { partition_id: partitionId, workspaces: removedIds.length },
        decisionOf(true, "ALLOWED"),
      );
      sendJson(res, 200, {
        deleted,
        unregistered_workspace_ids: removedIds,
        persisted,
      });
      return;
    }

    if (path === "/api/admin/catalog/exclusion") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      if (!requireLocalMachineAdmin(req, res)) return;
      if (hasProxyHeaders(req) ||
          (authenticateOwner(req).method !== "bearer_token" && !isSameOriginDesktopRequest(req))) {
        return sendFailure(res, 403, "ACTION_FORBIDDEN");
      }
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) return sendFailure(res, 400, "INVALID_ARGUMENTS");
      const { workspace_id, file_id, doc_id, rel_path, excluded } = body.value;
      if (typeof workspace_id !== "string" || typeof file_id !== "string" ||
          typeof doc_id !== "string" || typeof rel_path !== "string" || typeof excluded !== "boolean" ||
          !workspace_id || !file_id || !doc_id || !rel_path) {
        return sendFailure(res, 400, "INVALID_ARGUMENTS");
      }
      const ws = config.workspaces.find(w => w.id === workspace_id);
      if (!ws || isPublicWorkspace(ws.visibility) || !ownerVisibleScopes(config).includes(ws.visibility)) {
        return sendFailure(res, 403, "SCOPE_FORBIDDEN");
      }
      if (!options.ipc.setCatalogExcluded) return sendFailure(res, 503, "CATALOG_UPDATE_UNAVAILABLE");
      try {
        const result = await options.ipc.setCatalogExcluded({
          visible_scopes: [ws.visibility], workspace_id, file_id, doc_id, rel_path, excluded,
        });
        activeAudit.record(ownerContext({ workspace_id }, ""), excluded ? "catalog.exclude" : "catalog.restore",
          { scope: ws.visibility, rel_path }, decisionOf(true, "ALLOWED"));
        sendJson(res, 200, result);
      } catch (error) {
        if (error instanceof IpcClientError && error.code === "DOCUMENT_UNAVAILABLE") {
          return sendFailure(res, 409, "DOCUMENT_UNAVAILABLE");
        }
        sendFailure(res, 502, "CATALOG_UPDATE_FAILED");
      }
      return;
    }

    if (path === "/api/admin/catalog") {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      const workspaceId = (url.searchParams.get("workspace_id") ?? "").trim();
      const partitionId = (url.searchParams.get("partition_id") ?? "").trim();
      if (
        workspaceId.length > 0 &&
        !config.workspaces.some((workspace) => workspace.id === workspaceId)
      ) {
        sendFailure(res, 403, "SCOPE_FORBIDDEN");
        return;
      }
      let scopedVisibleScopes = ownerVisibleScopes(config);
      if (partitionId.length > 0) {
        knowledgeOrg.syncWithWorkspaces(config.workspaces);
        const partition = knowledgeOrg.findPartition(partitionId);
        if (!partition) {
          sendFailure(res, 404, "PARTITION_NOT_FOUND");
          return;
        }
        if (!scopedVisibleScopes.includes(partition.scope)) {
          sendFailure(res, 403, "SCOPE_FORBIDDEN");
          return;
        }
        scopedVisibleScopes = [partition.scope];
      }
      const indexState = url.searchParams.get("index_state");
      if (indexState === "deleted" && (deployment.mode !== "local" || !isDirectLoopback(req) || hasProxyHeaders(req))) {
        return sendFailure(res, 403, "ACTION_FORBIDDEN");
      }
      if (indexState !== null && !INDEX_STATES.has(indexState)) {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      const limitRaw = Number(url.searchParams.get("limit") ?? "100");
      const offsetRaw = Number(url.searchParams.get("offset") ?? "0");
      const limit = Number.isFinite(limitRaw)
        ? Math.min(500, Math.max(1, Math.floor(limitRaw)))
        : 100;
      const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;
      const query = (url.searchParams.get("q") ?? "").trim().slice(0, 200);
      const ctx = ownerContext(workspaceId ? { workspace_id: workspaceId } : {}, "");
      activeAudit.record(
        ctx,
        "catalog.read",
        { workspace_id: workspaceId || partitionId || "all" },
        decisionOf(true, "ALLOWED"),
      );
      try {
        const listing = await options.ipc.listCatalog({
          visible_scopes: scopedVisibleScopes,
          ...(workspaceId ? { workspace_id: workspaceId } : {}),
          filters: {
            ...(indexState ? { index_state: indexState as IndexState } : {}),
            ...(query ? { name_contains: query } : {}),
          },
          limit, offset,
        });
        sendJson(res, 200, {
          files: listing.files,
          total: listing.total ?? listing.files.length,
          workspaces: workspaceListPayload(),
        });
      } catch {
        sendFailure(res, 502, "CATALOG_READ_FAILED");
      }
      return;
    }

    if (path === "/api/admin/document") {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      const docId = (url.searchParams.get("doc_id") ?? "").trim();
      if (docId.length === 0 || docId.length > 256) {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      const startRaw = Number(url.searchParams.get("start_line") ?? "1");
      const endRaw = Number(url.searchParams.get("end_line") ?? "120");
      const startLine = Number.isFinite(startRaw) ? Math.max(1, Math.floor(startRaw)) : 1;
      const endLine = Number.isFinite(endRaw) ? Math.max(startLine, Math.floor(endRaw)) : 120;
      const ctx = ownerContext({}, "");
      activeAudit.record(
        ctx,
        "document.read",
        { doc_id: docId },
        decisionOf(true, "ALLOWED"),
      );
      try {
        const slice = await options.ipc.sliceDocument({
          visible_scopes: ownerVisibleScopes(config),
          doc_id: docId,
          start_line: startLine,
          end_line: endLine,
        });
        sendJson(res, 200, {
          evidence: sanitizeEvidenceForAdmin(slice.evidence),
          truncated: slice.truncated === true,
          ...(typeof slice.next_cursor === "string" ? { next_cursor: slice.next_cursor } : {}),
        });
      } catch {
        sendFailure(res, 404, "DOCUMENT_UNAVAILABLE");
      }
      return;
    }

    if (path === "/api/admin/atlas") {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      const rawMode = (url.searchParams.get("mode") ?? "semantic").trim();
      const mode: AtlasViewMode =
        rawMode === "structure" || rawMode === "hybrid" ? rawMode : "semantic";
      const partitionIdParam = (url.searchParams.get("partition_id") ?? "").trim();
      const partitionId = partitionIdParam.length > 0 ? partitionIdParam : null;
      const triggerAutoSync = url.searchParams.get("auto_sync") !== "0";
      try {
        const atlas = await knowledgeAtlas.getOwnerAtlas({
          visible_scopes: ownerVisibleScopes(config),
          mode,
          partition_id: partitionId,
          trigger_auto_sync: triggerAutoSync,
        });
        sendJson(res, 200, { atlas });
      } catch (error) {
        emitLog(
          "error",
          "atlas_read_failed",
          error instanceof Error ? error.message : "读取知识图谱失败",
        );
        sendFailure(res, 502, "ATLAS_UNAVAILABLE");
      }
      return;
    }

    if (path === "/api/admin/atlas/refresh") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      const body = await readJsonBody(req, CHAT_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      const strategy = body.value.strategy === "full" ? "full" : "incremental";
      const rawMode = typeof body.value.mode === "string" ? body.value.mode.trim() : "semantic";
      const mode: AtlasViewMode =
        rawMode === "structure" || rawMode === "hybrid" ? rawMode : "semantic";
      const partitionId =
        typeof body.value.partition_id === "string" && body.value.partition_id.trim().length > 0
          ? body.value.partition_id.trim()
          : null;
      const syncPublic = body.value.sync_public !== false;
      const ctx = ownerContext({}, "");
      activeAudit.record(
        ctx,
        "atlas.refresh",
        { strategy, partition_id: partitionId ?? "all", mode },
        decisionOf(true, "ALLOWED"),
      );
      try {
        const atlas = await knowledgeAtlas.refreshOwnerAtlas({
          visible_scopes: ownerVisibleScopes(config),
          partition_id: partitionId,
          strategy,
          mode,
          sync_public: syncPublic,
        });
        sendJson(res, 200, { atlas });
      } catch (error) {
        emitLog(
          "error",
          "atlas_refresh_failed",
          error instanceof Error ? error.message : "更新知识图谱失败",
        );
        sendFailure(res, 502, "ATLAS_REFRESH_FAILED");
      }
      return;
    }

    const atlasNodeMatch = /^\/api\/admin\/atlas\/nodes\/([^/]+)$/.exec(path);
    if (atlasNodeMatch) {
      if (req.method !== "PATCH") return sendMethodNotAllowed(res, "PATCH");
      let nodeId = atlasNodeMatch[1] ?? "";
      try {
        nodeId = decodeURIComponent(nodeId);
      } catch {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      if (nodeId.length === 0 || nodeId.length > 180) {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      const body = await readJsonBody(req, CHAT_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      const customLabel =
        body.value.custom_label === null
          ? null
          : typeof body.value.custom_label === "string"
            ? body.value.custom_label.trim().slice(0, 64)
            : undefined;
      const pinned = typeof body.value.pinned === "boolean" ? body.value.pinned : undefined;
      if (customLabel === undefined && pinned === undefined) {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      const rawMode = typeof body.value.mode === "string" ? body.value.mode.trim() : "semantic";
      const mode: AtlasViewMode =
        rawMode === "structure" || rawMode === "hybrid" ? rawMode : "semantic";
      const partitionId =
        typeof body.value.partition_id === "string" && body.value.partition_id.trim().length > 0
          ? body.value.partition_id.trim()
          : null;
      const ctx = ownerContext({}, "");
      activeAudit.record(
        ctx,
        "atlas.patch_node",
        { node_id: nodeId, pinned, renamed: customLabel !== undefined },
        decisionOf(true, "ALLOWED"),
      );
      try {
        const result = await knowledgeAtlas.patchOwnerNode({
          visible_scopes: ownerVisibleScopes(config),
          node_id: nodeId,
          patch: {
            ...(customLabel !== undefined ? { custom_label: customLabel } : {}),
            ...(pinned !== undefined ? { pinned } : {}),
          },
          partition_id: partitionId,
          mode,
        });
        sendJson(res, 200, {
          atlas: result.graph,
          override: result.override,
          synced_to_public: result.synced_to_public,
        });
      } catch (error) {
        if (error instanceof Error && error.message === "ATLAS_NODE_NOT_FOUND") {
          sendFailure(res, 404, "ATLAS_NODE_NOT_FOUND");
          return;
        }
        sendFailure(res, 500, "ATLAS_PATCH_FAILED");
      }
      return;
    }

    if (path === "/api/admin/plugins") {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      sendJson(res, 200, {
        deployment_mode: deployment.mode,
        plugins: listAdminPlugins(runtime.plugin_host, pluginSettings, deployment.mode, isDesktopHost),
        events: runtime.plugin_host.snapshotHistory().filter((event) => findOfficialPlugin(event.plugin_id)),
      });
      return;
    }

    const pluginRoute = /^\/api\/admin\/plugins\/([^/]+)$/.exec(path);
    if (pluginRoute) {
      if (req.method !== "PATCH") return sendMethodNotAllowed(res, "PATCH");
      const id = pluginRoute[1] ?? "";
      const official = findOfficialPlugin(id);
      if (!official) return sendFailure(res, 404, "PLUGIN_NOT_FOUND");

      const host = runtime.plugin_host;
      if (official.availability === "desktop_only") {
        if (deployment.mode !== "local") return sendFailure(res, 403, "LOCAL_ONLY");
        if (!requireDesktopAdmin(req, res)) return;
      }
      if (official.planned || (!host.has(id) && !host.canReinstall(id))) {
        return sendFailure(res, 400, "PLUGIN_NOT_AVAILABLE");
      }

      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        return sendFailure(res, body.status, body.error ?? "INVALID_BODY");
      }
      const { enabled, settings, installed } = body.value;
      if ((enabled === undefined && settings === undefined && installed === undefined) ||
          (installed !== undefined && (typeof installed !== "boolean" || settings !== undefined || enabled !== undefined)) ||
          (enabled !== undefined && typeof enabled !== "boolean") ||
          (settings !== undefined && (settings === null || typeof settings !== "object" || Array.isArray(settings)))) {
        return sendFailure(res, 400, "INVALID_ARGUMENTS");
      }
      if ((enabled === true || installed !== undefined) && official.availability === "local_only" && deployment.mode === "server") {
        return sendFailure(res, 403, "LOCAL_ONLY");
      }

      // Keep plugin availability stable through an automatic note write.
      await serializeWorkspaceMutation(async () => {
        if (installed === true ? !host.canReinstall(id) : !host.has(id)) {
          return sendFailure(res, 409, "PLUGIN_NOT_AVAILABLE");
        }
        const wasEnabled = host.isEnabled(id);
        if (installed === true) await host.reinstall(id);
        if (installed === false) await host.uninstall(id);
        if (enabled === true && !(await host.enable(id))) {
          return sendFailure(res, 500, "PLUGIN_ENABLE_FAILED");
        }
        if (enabled === false) await host.disable(id);
        const syncCompanion = id === COMPANION_PLUGIN_ID && wasEnabled !== host.isEnabled(id);
        let nativeReady = !syncCompanion;
        try {
          if (syncCompanion) {
            const result = await desktopBridge?.request("POST", "/desktop/shell", {
              action: "plugin", enabled: host.isEnabled(id),
            });
            if (result?.status !== 200) throw new Error("COMPANION_UNAVAILABLE");
            nativeReady = true;
          }
          pluginSettings.update(id, {
            ...(typeof installed === "boolean" ? { installed, enabled: false, settings: {} } : {}),
            ...(typeof enabled === "boolean" ? { enabled } : {}),
            ...(settings !== undefined ? { settings: settings as Record<string, unknown> } : {}),
          });
        } catch {
          if (installed === true) await host.uninstall(id);
          if (installed === false) await host.reinstall(id);
          if (wasEnabled && !host.isEnabled(id)) await host.enable(id);
          if (!wasEnabled && host.isEnabled(id)) await host.disable(id);
          if (syncCompanion && desktopBridge) {
            await desktopBridge.request("POST", "/desktop/shell", {
              action: "plugin", enabled: wasEnabled,
            }).catch(() => {});
            if (!nativeReady) return sendFailure(res, 502, "COMPANION_UNAVAILABLE");
          }
          emitLog("error", "plugin_settings_write_failed", "插件设置保存失败", { plugin_id: id });
          return sendFailure(res, 500, "PLUGIN_SETTINGS_WRITE_FAILED");
        }
        if (id === HARNESS_DOCK_PLUGIN_ID && (enabled === false || installed === false) && desktopBridge) {
          closeTerminalStreams?.();
          terminalRoots.clear();
          // 停用终端坞时自动清理残留 PTY 会话，避免孤立子进程持续运行。
          try {
            const listed = await desktopBridge.request("GET", "/desktop/pty/sessions");
            const activeSessions =
              listed.status === 200 &&
              listed.body &&
              typeof listed.body === "object" &&
              Array.isArray((listed.body as { sessions?: unknown[] }).sessions)
                ? (listed.body as { sessions: { session_id?: unknown }[] }).sessions
                : [];
            for (const item of activeSessions) {
              if (typeof item.session_id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(item.session_id)) {
                await desktopBridge.request("DELETE", `/desktop/pty/sessions/${item.session_id}`).catch(() => {});
              }
            }
          } catch {
            // 桥接不可用时忽略清理失败。
          }
        }
        const plugins = listAdminPlugins(host, pluginSettings, deployment.mode, isDesktopHost);
        const plugin = plugins.find((entry) => entry.id === id)!;
        emitLog("info", "plugin_settings_updated", "官方插件设置已更新", {
          plugin_id: id, enabled: plugin.enabled, settings_changed: settings !== undefined,
        });
        sendJson(res, 200, { plugin, plugins });
      });
      return;
    }

    if (path === "/api/admin/scan") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      const body = await readJsonBody(req, CHAT_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      const requestedWorkspaceId =
        typeof body.value.workspace_id === "string" && body.value.workspace_id.trim().length > 0
          ? body.value.workspace_id.trim()
          : null;
      const mode = body.value.mode === "full" ? "full" : "incremental";
      if (
        requestedWorkspaceId &&
        !config.workspaces.some((workspace) => workspace.id === requestedWorkspaceId)
      ) {
        sendFailure(res, 403, "SCOPE_FORBIDDEN");
        return;
      }
      const targets = requestedWorkspaceId
        ? [requestedWorkspaceId]
        : config.workspaces.map((workspace) => workspace.id);
      const ctx = ownerContext(
        requestedWorkspaceId ? { workspace_id: requestedWorkspaceId } : {},
        "",
      );
      activeAudit.record(
        ctx,
        "workspace.scan",
        { workspace_id: requestedWorkspaceId ?? "all", mode },
        decisionOf(true, "ALLOWED"),
      );
      try {
        const scan = await scanFolders(targets, mode);
        knowledgeAtlas.scheduleAutoSync(ownerVisibleScopes(config), null);
        scheduleAutoProfileSync(1500);
        sendJson(res, 200, scan);
      } catch (error) {
        scanFailure(res, error);
      }
      return;
    }

    if (path === "/api/admin/profile/scenarios") {
      if (req.method !== "GET" && req.method !== "POST") return sendMethodNotAllowed(res, "GET, POST");
      const service = services.profile_user;
      if (!service?.listScenarios || !service.manageScenario) return sendFailure(res, 503, "PROFILE_SERVICE_UNAVAILABLE");
      const ctx = ownerContext({}, "");
      const action = req.method === "GET" ? "profile.user.read" : "profile.user.write";
      const target = { scope: "global", action: "profile_scenarios" };
      const decision = evaluatePolicy(ctx, action, target);
      activeAudit.record(ctx, action, target, decision);
      if (!decision.allowed) return sendFailure(res, 403, decision.reason_code);
      try {
        if (req.method === "GET") return sendJson(res, 200, { scenarios: await service.listScenarios(ctx) });
        const body = await readJsonBody(req, 8192);
        if (!body.ok || !body.value) return sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        const { action, scope, label, keywords } = body.value;
        if ((action !== "create" && action !== "update" && action !== "delete" && action !== "accept" && action !== "dismiss") ||
          (action !== "create" && (typeof scope !== "string" || !DOMAIN_SCOPE_RE.test(scope))) ||
          ((action === "create" || action === "update" || label !== undefined) && typeof label !== "string") ||
          (keywords !== undefined && (!Array.isArray(keywords) || !keywords.every(k => typeof k === "string")))) {
          return sendFailure(res, 400, "INVALID_ARGUMENTS");
        }
        const scenarios = await service.manageScenario(ctx, body.value as unknown as import("@savalet/profile-user").ScenarioChange);
        invalidateSessionProfileCache(OWNER_USER_ID);
        return sendJson(res, 200, { scenarios });
      } catch (error) {
        if (error instanceof UserProfileError && error.code === "VALIDATION_ERROR") {
          return sendFailure(res, 400, error.code, { message: error.message });
        }
        return sendFailure(res, 500, "PROFILE_SCENARIO_FAILED");
      }
    }

    if (path === "/api/admin/profile") {
      const service = services.profile_user;
      if (!service) {
        sendFailure(res, 503, "PROFILE_SERVICE_UNAVAILABLE");
        return;
      }

      if (req.method === "POST") {
        const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
        if (!body.ok || !body.value) {
          sendFailure(res, body.status, body.error ?? "INVALID_BODY");
          return;
        }
        const rawScope =
          typeof body.value.scope === "string" && body.value.scope.trim().length > 0
            ? body.value.scope.trim()
            : "global";
        const normalizedScope = normalizeProfileScopeInput(rawScope);
        const category =
          typeof body.value.category === "string" ? body.value.category.trim() : "";
        const rawKey = typeof body.value.key === "string" ? body.value.key.trim() : "";
        const rawLabel = typeof body.value.label === "string" ? body.value.label.trim() : "";
        const metaParsed = parseProfileMetaField(body.value.meta);
        if (!metaParsed.ok) {
          sendFailure(res, 400, "INVALID_ARGUMENTS");
          return;
        }
        const meta = metaParsed.value ?? undefined;
        let value = typeof body.value.value === "string" ? body.value.value.trim() : "";
        if (
          value.length === 0 &&
          category === "terminology" &&
          meta?.alias_from &&
          meta?.alias_to
        ) {
          value = `${meta.alias_from} 指代 ${meta.alias_to}`;
        }
        const label =
          rawLabel.length > 0
            ? rawLabel
            : category === "terminology" && meta?.alias_from && meta?.alias_to
              ? `${meta.alias_from} → ${meta.alias_to}`
              : undefined;
        if (
          body.value.status !== undefined &&
          body.value.status !== "draft" &&
          body.value.status !== "active"
        ) {
          sendFailure(res, 400, "INVALID_ARGUMENTS");
          return;
        }
        if (body.value.pinned !== undefined && typeof body.value.pinned !== "boolean") {
          sendFailure(res, 400, "INVALID_ARGUMENTS");
          return;
        }
        const requestedStatus = body.value.status === "draft" ? "draft" : "active";
        const allowedScopes = ownerVisibleScopes(config);
        const isAllowedOwnerProfileScope =
          normalizedScope !== null &&
          (normalizedScope === "global" ||
            DOMAIN_SCOPE_RE.test(normalizedScope) ||
            (allowedScopes.includes(normalizedScope) &&
              normalizedScope !== "blog-public" &&
              !normalizedScope.startsWith("blog-public:")));
        if (!normalizedScope || !isAllowedOwnerProfileScope) {
          sendFailure(res, 403, "SCOPE_FORBIDDEN");
          return;
        }
        if (!PROFILE_CATEGORIES.has(category) || value.length === 0) {
          sendFailure(res, 400, "INVALID_ARGUMENTS");
          return;
        }
        const ctx = ownerContext({}, "");
        activeAudit.record(
          ctx,
          "profile.user.write",
          { scope: normalizedScope, category },
          decisionOf(true, "ALLOWED"),
        );
        try {
          const entry = await service.upsertEntry(ctx, {
            user_id: ctx.viewer.user_id,
            scope: normalizedScope,
            category: category as UserProfileCategory,
            ...(rawKey.length > 0 ? { key: rawKey } : {}),
            ...(label ? { label } : {}),
            value,
            origin: requestedStatus === "draft" ? "inferred" : "explicit",
            ...(typeof body.value.pinned === "boolean" ? { pinned: body.value.pinned } : {}),
            ...(meta ? { meta } : {}),
            source_session_id: "manual_webui",
            excerpt: value,
          });
          invalidateSessionProfileCache(OWNER_USER_ID);
          sendJson(res, 200, { entry });
        } catch (error) {
          if (error instanceof UserProfileError && error.code === "INVALID_STATE") {
            return sendFailure(res, 409, error.code, { message: error.message });
          }
          sendFailure(res, 400, "PROFILE_WRITE_FAILED");
        }
        return;
      }

      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET, POST");
      const status = url.searchParams.get("status");
      const rawScopeParam = url.searchParams.get("scope");
      const scope = rawScopeParam ? (normalizeProfileScopeInput(rawScopeParam) ?? rawScopeParam) : null;
      if (
        status !== null &&
        status !== "draft" &&
        status !== "active" &&
        status !== "rejected"
      ) {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      const ctx = ownerContext({}, "");
      activeAudit.record(
        ctx,
        "profile.user.read",
        scope ? { scope } : {},
        decisionOf(true, "ALLOWED"),
      );
      try {
        const entries = await service.listEntries(ctx, {
          ...(status ? { status } : {}),
          ...(scope ? { scope } : {}),
        });
        const allEntries =
          status || scope ? await service.listEntries(ctx) : entries;
        let activeCount = 0;
        let draftCount = 0;
        let rejectedCount = 0;
        for (const item of allEntries) {
          if (item.status === "active") activeCount += 1;
          else if (item.status === "draft") draftCount += 1;
          else if (item.status === "rejected") rejectedCount += 1;
        }
        const budgetSnap = formatPromptProfileSnapshot(allEntries, { max_chars: 1600 });
        sendJson(res, 200, {
          entries,
          active_count: activeCount,
          draft_count: draftCount,
          rejected_count: rejectedCount,
          prompt_budget: {
            used_chars: budgetSnap.used_chars,
            budget_chars: budgetSnap.budget_chars,
            injected_count: budgetSnap.injected_count,
          },
          auto_synced_at: lastAutoProfileSyncAt > 0 ? new Date(lastAutoProfileSyncAt).toISOString() : null,
        });
        if (lastAutoProfileSyncAt === 0 && !profileSyncInFlight && !status && !scope) {
          scheduleAutoProfileSync(0);
        }
      } catch {
        sendFailure(res, 400, "PROFILE_READ_FAILED");
      }
      return;
    }

    const review = /^\/api\/admin\/profile\/(confirm|reject)$/.exec(path);
    if (review) {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      const service = services.profile_user;
      if (!service) {
        sendFailure(res, 503, "PROFILE_SERVICE_UNAVAILABLE");
        return;
      }
      const body = await readJsonBody(req, CHAT_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      const entryId = body.value.entry_id;
      if (typeof entryId !== "string" || !PROFILE_ENTRY_ID_RE.test(entryId)) {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      const ctx = ownerContext({}, "");
      activeAudit.record(
        ctx,
        "profile.user.write",
        {},
        decisionOf(true, "ALLOWED"),
      );
      try {
        const entry = await service.reviewDraft(
          ctx,
          entryId,
          review[1] === "confirm" ? "active" : "rejected",
        );
        invalidateSessionProfileCache(OWNER_USER_ID);
        sendJson(res, 200, { entry });
      } catch {
        sendFailure(res, 400, "PROFILE_REVIEW_FAILED");
      }
      return;
    }

    if (path === "/api/admin/profile/restore") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      const service = services.profile_user;
      if (!service || typeof service.restoreEntry !== "function") {
        sendFailure(res, 503, "PROFILE_SERVICE_UNAVAILABLE");
        return;
      }
      const body = await readJsonBody(req, CHAT_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      const entryId = body.value.entry_id;
      if (typeof entryId !== "string" || !PROFILE_ENTRY_ID_RE.test(entryId)) {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      const rawTarget = body.value.target_status;
      if (rawTarget !== undefined && rawTarget !== "active" && rawTarget !== "draft") {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      const targetStatus: "active" | "draft" = rawTarget === "active" ? "active" : "draft";
      const ctx = ownerContext({}, "");
      activeAudit.record(
        ctx,
        "profile.user.write",
        { entry_id: entryId, action: "restore", target_status: targetStatus },
        decisionOf(true, "ALLOWED"),
      );
      try {
        const entry = await service.restoreEntry(ctx, entryId, targetStatus);
        invalidateSessionProfileCache(OWNER_USER_ID);
        sendJson(res, 200, { entry });
      } catch (error) {
        if (error instanceof UserProfileError && error.code === "ENTRY_NOT_FOUND") {
          sendFailure(res, 404, "ENTRY_NOT_FOUND");
          return;
        }
        sendFailure(res, 400, "PROFILE_RESTORE_FAILED");
      }
      return;
    }

    if (path === "/api/admin/profile/review-batch") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      const service = services.profile_user;
      if (!service) {
        sendFailure(res, 503, "PROFILE_SERVICE_UNAVAILABLE");
        return;
      }
      const body = await readJsonBody(req, CHAT_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      const action = body.value.action;
      const rawIds = body.value.entry_ids;
      if (
        (action !== "confirm" && action !== "reject") ||
        !Array.isArray(rawIds) ||
        rawIds.length === 0 ||
        rawIds.length > 100
      ) {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      const entryIds = rawIds.filter(
        (id): id is string => typeof id === "string" && PROFILE_ENTRY_ID_RE.test(id),
      );
      if (entryIds.length === 0) {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      const ctx = ownerContext({}, "");
      const decision = action === "confirm" ? "active" : "rejected";
      activeAudit.record(
        ctx,
        "profile.user.write",
        { action: `batch_${action}`, count: entryIds.length },
        decisionOf(true, "ALLOWED"),
      );
      try {
        let updated: UserProfileEntry[] = [];
        if (typeof service.reviewDraftsBatch === "function") {
          updated = await service.reviewDraftsBatch(ctx, entryIds, decision);
        } else {
          for (const id of entryIds) {
            try {
              updated.push(await service.reviewDraft(ctx, id, decision));
            } catch {
              // 跳过已非草稿或不可见的单项。
            }
          }
        }
        invalidateSessionProfileCache(OWNER_USER_ID);
        const entries = await service.listEntries(ctx);
        sendJson(res, 200, { updated, entries });
      } catch {
        sendFailure(res, 400, "PROFILE_REVIEW_FAILED");
      }
      return;
    }

    if (path === "/api/admin/profile/export") {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      const service = services.profile_user;
      if (!service) {
        sendFailure(res, 503, "PROFILE_SERVICE_UNAVAILABLE");
        return;
      }
      const allowed = ownerVisibleScopes(config);
      const requested = (url.searchParams.get("scope") ?? "")
        .split(",")
        .map((scope) => scope.trim())
        .filter((scope) => scope.length > 0)
        .map((scope) => normalizeProfileScopeInput(scope) ?? scope);
      const scopeFilter = requested.length > 0 ? requested : allowed;
      if (
        scopeFilter.some(
          (scope) => scope !== "global" && !DOMAIN_SCOPE_RE.test(scope) && !allowed.includes(scope),
        )
      ) {
        sendFailure(res, 403, "SCOPE_FORBIDDEN");
        return;
      }
      // 遵循 interface-contracts.md 第 7 节：未传 include_drafts 时默认仅导出 active 条目。
      const includeDrafts = url.searchParams.get("include_drafts") === "true";
      const ctx = ownerContext({}, "");
      activeAudit.record(
        ctx,
        "profile.user.read",
        {},
        decisionOf(true, "ALLOWED"),
      );
      try {
        const exported = await service.exportProfile(ctx, {
          scope_filter: scopeFilter,
          all_domains: requested.length === 0,
          include_drafts: includeDrafts,
        });
        sendJson(res, 200, exported);
      } catch {
        sendFailure(res, 400, "PROFILE_EXPORT_FAILED");
      }
      return;
    }

    if (path === "/api/admin/profile/synthesize") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      const service = services.profile_user;
      if (!service || typeof service.synthesizeFromKnowledge !== "function") {
        sendFailure(res, 503, "PROFILE_SERVICE_UNAVAILABLE");
        return;
      }

      // 兼容无 body 的旧调用（默认纯程序化 0 LLM 调用）以及显式传 mode 的新调用。
      let synthMode: "programmatic" | "hybrid" = "programmatic";
      const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
      const contentLength = Number.parseInt(String(req.headers["content-length"] ?? "0"), 10);
      if (contentType.includes("application/json") && (Number.isNaN(contentLength) || contentLength > 0)) {
        const body = await readJsonBody(req, CHAT_BODY_LIMIT);
        if (body.ok && body.value && body.value.mode === "hybrid") {
          synthMode = "hybrid";
        }
      }

      try {
        const result = await runProfileSynthesis(synthMode, "manual");
        sendJson(res, 200, result);
      } catch (err) {
        emitLog(
          "warn",
          "profile_synthesize_failed",
          `从知识库与对话归纳画像失败：${err instanceof Error ? err.message : String(err)}`,
        );
        sendFailure(res, 500, "PROFILE_SYNTHESIZE_FAILED");
      }
      return;
    }

    const profileEntryMatch = /^\/api\/admin\/profile\/([^/]+)$/.exec(path);
    if (profileEntryMatch && profileEntryMatch[1] && (req.method === "PATCH" || req.method === "DELETE")) {
      const service = services.profile_user;
      let entryId: string;
      try {
        entryId = decodeURIComponent(profileEntryMatch[1]);
      } catch {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      if (!PROFILE_ENTRY_ID_RE.test(entryId)) {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }

      if (req.method === "PATCH") {
        if (!service || typeof service.updateEntry !== "function") {
          sendFailure(res, 503, "PROFILE_SERVICE_UNAVAILABLE");
          return;
        }
        const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
        if (!body.ok || !body.value) {
          sendFailure(res, body.status, body.error ?? "INVALID_BODY");
          return;
        }
        const allowedScopes = ownerVisibleScopes(config);
        const patch: {
          scope?: string;
          category?: UserProfileCategory;
          label?: string | null;
          value?: string;
          pinned?: boolean;
          meta?: UserProfileEntryMeta | null;
          promote_to_explicit?: boolean;
        } = {};
        if (body.value.scope !== undefined) {
          if (typeof body.value.scope !== "string") {
            sendFailure(res, 400, "INVALID_ARGUMENTS");
            return;
          }
          const normalized = normalizeProfileScopeInput(body.value.scope);
          const allowed =
            normalized !== null &&
            (normalized === "global" ||
              DOMAIN_SCOPE_RE.test(normalized) ||
              (allowedScopes.includes(normalized) &&
                normalized !== "blog-public" &&
                !normalized.startsWith("blog-public:")));
          if (!normalized || !allowed) {
            sendFailure(res, 403, "SCOPE_FORBIDDEN");
            return;
          }
          patch.scope = normalized;
        }
        if (body.value.category !== undefined) {
          if (typeof body.value.category !== "string" || !PROFILE_CATEGORIES.has(body.value.category)) {
            sendFailure(res, 400, "INVALID_ARGUMENTS");
            return;
          }
          patch.category = body.value.category as UserProfileCategory;
        }
        if (body.value.label !== undefined) {
          if (body.value.label !== null && typeof body.value.label !== "string") {
            sendFailure(res, 400, "INVALID_ARGUMENTS");
            return;
          }
          patch.label = body.value.label;
        }
        if (body.value.value !== undefined) {
          if (typeof body.value.value !== "string" || body.value.value.trim().length === 0) {
            sendFailure(res, 400, "INVALID_ARGUMENTS");
            return;
          }
          patch.value = body.value.value.trim();
        }
        if (body.value.pinned !== undefined) {
          if (typeof body.value.pinned !== "boolean") {
            sendFailure(res, 400, "INVALID_ARGUMENTS");
            return;
          }
          patch.pinned = body.value.pinned;
        }
        if (body.value.meta !== undefined) {
          const parsedMeta = parseProfileMetaField(body.value.meta);
          if (!parsedMeta.ok) {
            sendFailure(res, 400, "INVALID_ARGUMENTS");
            return;
          }
          patch.meta = parsedMeta.value ?? null;
        }
        if (body.value.promote_to_explicit !== undefined) {
          if (typeof body.value.promote_to_explicit !== "boolean") {
            sendFailure(res, 400, "INVALID_ARGUMENTS");
            return;
          }
          patch.promote_to_explicit = body.value.promote_to_explicit;
        }
        const ctx = ownerContext({}, "");
        activeAudit.record(
          ctx,
          "profile.user.write",
          { entry_id: entryId, action: "update", ...(patch.scope ? { scope: patch.scope } : {}) },
          decisionOf(true, "ALLOWED"),
        );
        try {
          const entry = await service.updateEntry(ctx, entryId, patch);
          invalidateSessionProfileCache(OWNER_USER_ID);
          sendJson(res, 200, { entry });
        } catch (error) {
          if (error instanceof UserProfileError && error.code === "ENTRY_NOT_FOUND") {
            sendFailure(res, 404, "ENTRY_NOT_FOUND");
            return;
          }
          if (error instanceof UserProfileError && error.code === "SCOPE_FORBIDDEN") {
            sendFailure(res, 403, "SCOPE_FORBIDDEN");
            return;
          }
          sendFailure(res, 400, "PROFILE_UPDATE_FAILED");
        }
        return;
      }

      if (!service || typeof service.deleteEntry !== "function") {
        sendFailure(res, 503, "PROFILE_SERVICE_UNAVAILABLE");
        return;
      }
      const purgeParam = url.searchParams.get("purge_tombstone");
      const suppressParam = url.searchParams.get("suppress");
      const deleteOpts: { suppress?: boolean; purge_tombstone?: boolean } = {};
      if (purgeParam === "1" || purgeParam === "true") {
        deleteOpts.purge_tombstone = true;
      }
      if (suppressParam === "0" || suppressParam === "false") {
        deleteOpts.suppress = false;
      } else if (suppressParam === "1" || suppressParam === "true") {
        deleteOpts.suppress = true;
      }
      const ctx = ownerContext({}, "");
      activeAudit.record(ctx, "profile.user.write", { entry_id: entryId, action: "delete" }, decisionOf(true, "ALLOWED"));
      try {
        learningEpoch++;
        const deleted = await service.deleteEntry(ctx, entryId, deleteOpts);
        if (!deleted) {
          sendFailure(res, 404, "ENTRY_NOT_FOUND");
          return;
        }
        invalidateSessionProfileCache(OWNER_USER_ID);
        sendJson(res, 200, { deleted: true, entry_id: entryId });
      } catch {
        sendFailure(res, 400, "PROFILE_DELETE_FAILED");
      }
      return;
    }

    if (path === "/api/admin/notes/confirm") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      const localNotesEnabled = runtime.plugin_host.isEnabled("local-notes");
      let patchPlugin = RESEARCH_AGENT_PLUGIN_ID;
      const patchEnabled = () => deployment.mode === "local" && runtime.plugin_host.isEnabled(patchPlugin);
      if (!localNotesEnabled && !patchEnabled()) return sendFailure(res, 403, "ACTION_FORBIDDEN");

      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      const capture = body.value.source === "companion";
      const isPatch = body.value.mode === "patch" || typeof body.value.target_text === "string";
      if (capture) {
        if (!requireDesktopShell(req, res, COMPANION_PLUGIN_ID)) return;
        if (isPatch || body.value.mode !== "create" || body.value.approval_id !== undefined ||
            typeof body.value.rel_path !== "string" || !/^[^\\/\x00-\x1f<>:"|?*]{1,120}\.md$/iu.test(body.value.rel_path)) {
          return sendFailure(res, 400, "INVALID_ARGUMENTS");
        }
      }
      if (isPatch && approvalRegistry.isLocalPatch(body.value.approval_id)) patchPlugin = LOCAL_NOTES_PLUGIN_ID;
      if (isPatch ? !patchEnabled() : !runtime.plugin_host.isEnabled("local-notes")) {
        return sendFailure(res, 403, "ACTION_FORBIDDEN");
      }
      const workspaceId =
        typeof body.value.workspace_id === "string" ? body.value.workspace_id : "";
      const workspace = config.workspaces.find((item) => item.id === workspaceId);
      const scope = noteScopeForWorkspace(config, workspaceId);
      if (!workspace || !scope || !isWorkspaceOwnerWritable(workspace)) {
        sendFailure(res, 403, "ACTION_FORBIDDEN");
        return;
      }
      const requestedScope = body.value.scope;
      const scopeRequired = isPatch || (requestedScope !== undefined && requestedScope !== "");
      if (scopeRequired && requestedScope !== scope) {
        return sendFailure(res, 403, "SCOPE_FORBIDDEN");
      }
      const ctx = ownerContext({ workspace_id: workspaceId }, "");
      const writeMode = isPatch ? "create" : parseLocalNoteWriteMode(body.value.mode);
      if (writeMode === null) return sendFailure(res, 400, "INVALID_ARGUMENTS");
      let patchArgs: NotePatchArgs | undefined;
      if (isPatch) {
        const { rel_path, target_text, replacement_text, reason } = body.value;
        if (typeof rel_path !== "string" || typeof target_text !== "string" ||
            typeof replacement_text !== "string" || (reason !== undefined && typeof reason !== "string")) {
          return sendFailure(res, 400, "INVALID_ARGUMENTS");
        }
        patchArgs = { workspace_id: workspaceId, scope, rel_path, target_text, replacement_text, reason };
      }
      const tool = isPatch ? (patchPlugin === LOCAL_NOTES_PLUGIN_ID ? LOCAL_PATCH_TOOL : RESEARCH_PATCH_TOOL) : LOCAL_NOTES_TOOL_NAME;
      const { entry: boundApproval, reply } = await approvalRegistry.begin(ctx.viewer.user_id, tool, body.value);
      if (reply) return sendJson(res, reply.status, reply.body);
      if (!await checkProposalFolder(res, boundApproval, isPatch ? workspaceId : undefined)) return;
      const taskContext = { ...ctx, session_id: boundApproval?.session ?? ctx.session_id };
      let proposed: WorkRun | undefined;
      if (boundApproval?.work) {
        try {
          proposed = await work.confirm(taskContext, boundApproval.work);
        } catch (error) {
          const failed = workCheckFailure(error, true);
          const stale = await approvalRegistry.finish(boundApproval, failed.status, failed.body);
          return sendJson(res, stale.status, stale.body);
        }
      }
      const finishConfirm = async (status: number, payload: Record<string, unknown>): Promise<void> => {
        if (proposed) await work.confirmed(proposed, taskContext, status === 200);
        const finished = await approvalRegistry.finish(boundApproval, status, payload);
        sendJson(res, finished.status, finished.body);
      };
      if (patchArgs) {
        const patch = await executeApprovedNotePatch(ctx, options.ipc, {
          ...patchArgs,
          ...(boundApproval?.expected_sha256 ? { expected_sha256: boundApproval.expected_sha256 } : {}),
          confirmed_by: ctx.viewer.user_id,
        }, {
          deployment_mode: deployment.mode,
          resolve_workspace: researchServices.resolve_workspace,
          still_enabled: patchEnabled,
          before_write: proposed && work.barrier(proposed, taskContext, workspaceId, patchPlugin, patchArgs),
          now: clock,
        });
        activeAudit.record(ctx, "note.write", { scope, rel_path: patch.rel_path },
          decisionOf(patch.audit.allowed, policyReason(patch.reason_code)));
        const patchErrDetail = extractWriteErrorDetail(patch);
        emitLog(patch.audit.allowed ? "info" : "warn", "note_patch_confirmed", "受控笔记修订确认结果", {
          ...patch.audit, status: patch.status, backup_path: patch.backup_path,
          ...(patchErrDetail ? { error_detail: patchErrDetail } : {}),
        });
        if (patch.status === "success") {
          await finishConfirm(200, patch as unknown as Record<string, unknown>);
          return;
        }
        const conflict = ["TARGET_NOT_FOUND", "TARGET_AMBIGUOUS", "TARGET_CHANGED"].includes(patch.reason_code);
        await finishConfirm(patch.status === "denied" ? 403 : conflict ? 409 : 500, {
          error: patch.reason_code,
          ...(patch as unknown as Record<string, unknown>),
        });
        return;
      }

      const result = await executeApprovedNoteWrite(
        ctx,
        options.ipc,
        {
          workspace_id: workspaceId,
          scope,
          rel_path: typeof body.value.rel_path === "string" ? body.value.rel_path : "",
          content: typeof body.value.content === "string" ? body.value.content : "",
          mode: writeMode,
          confirmed_by: ctx.viewer.user_id,
          confirmed_at: clock().toISOString(),
        },
        {
          workspace_root: workspaceRoot(workspace, options.cwd),
          still_enabled: () => runtime.plugin_host.isEnabled(LOCAL_NOTES_PLUGIN_ID) &&
            (!capture || runtime.plugin_host.isEnabled(COMPANION_PLUGIN_ID)),
          before_write: proposed && work.barrier(proposed, taskContext, workspaceId, LOCAL_NOTES_PLUGIN_ID),
          workspace_visibility: workspace.visibility,
          forbidden_workspace_ids: config.workspaces
            .filter(
              (item) =>
                item.visibility === "blog-public" ||
                item.visibility.startsWith("blog-public:"),
            )
            .map((item) => item.id),
          now: clock,
          audit: (entry) => {
            activeAudit.record(
              ctx,
              "note.write",
              { scope, rel_path: entry.rel_path },
              decisionOf(entry.allowed, policyReason(entry.reason_code)),
            );
          },
        },
      );

      if (result.status === "success") {
        await finishConfirm(200, {
          status: result.status,
          rel_path: result.rel_path,
          bytes_written: result.bytes_written,
        });
        return;
      }
      const errorDetail = extractWriteErrorDetail(result);
      emitLog("error", "note_write_confirm_failed", `受控写入确认失败（${result.reason_code}）`, {
        request_id: ctx.request_id,
        workspace_id: workspaceId,
        rel_path: result.rel_path || (typeof body.value.rel_path === "string" ? body.value.rel_path : ""),
        mode: writeMode,
        status: result.status,
        reason_code: result.reason_code,
        ...(errorDetail ? { error_detail: errorDetail } : {}),
      });
      if (result.reason_code === "TARGET_EXISTS") {
        await finishConfirm(409, {
          error: "TARGET_EXISTS",
          reason_code: result.reason_code,
          request_id: ctx.request_id,
          ...(errorDetail ? { error_detail: errorDetail } : {}),
        });
        return;
      }
      if (result.status === "denied") {
        await finishConfirm(403, {
          error: result.reason_code,
          reason_code: result.reason_code,
          request_id: ctx.request_id,
          ...(errorDetail ? { error_detail: errorDetail } : {}),
        });
        return;
      }
      await finishConfirm(500, {
        error: result.reason_code,
        reason_code: result.reason_code,
        request_id: ctx.request_id,
        ...(errorDetail ? { error_detail: errorDetail } : {}),
      });
      return;
    }

    if (path === "/api/admin/sessions") {
      if (req.method === "GET") {
        const onlyArchived =
          url.searchParams.get("archived") === "1" || url.searchParams.get("archived") === "true";
        const includeArchived =
          url.searchParams.get("include_archived") === "1" ||
          url.searchParams.get("include_archived") === "true";
        sendJson(res, 200, {
          sessions: sessionStore.listSessions({
            only_archived: onlyArchived,
            include_archived: includeArchived,
          }),
          settings: sessionStore.getSettings(),
          presets: COMPACT_THRESHOLD_PRESETS,
        });
        return;
      }
      if (req.method === "POST") {
        const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
        if (!body.ok) {
          sendFailure(res, body.status, body.error ?? "INVALID_BODY");
          return;
        }
        try {
          const payload = body.value ?? {};
          const created = await sessionStore.createSession({
            ...(typeof payload.session_id === "string" && payload.session_id.trim().length > 0
              ? { session_id: payload.session_id.trim() }
              : {}),
            ...(typeof payload.title === "string" ? { title: payload.title } : {}),
            ...(payload.partition_id === null || typeof payload.partition_id === "string"
              ? { partition_id: payload.partition_id }
              : {}),
            ...(payload.auto_compact_tokens === null || typeof payload.auto_compact_tokens === "number"
              ? { auto_compact_tokens: payload.auto_compact_tokens }
              : {}),
          });
          sendJson(res, 201, {
            session: created.session,
            stats: created.stats,
            settings: sessionStore.getSettings(),
          });
        } catch (err) {
          if (err instanceof SessionStoreError) {
            sendFailure(res, err.status, err.code, { detail: err.message });
          } else {
            sendFailure(res, 500, "SESSION_CREATE_FAILED");
          }
        }
        return;
      }
      return sendMethodNotAllowed(res, "GET, POST");
    }

    if (path === "/api/admin/sessions/settings") {
      if (req.method === "GET") {
        sendJson(res, 200, {
          settings: sessionStore.getSettings(),
          presets: COMPACT_THRESHOLD_PRESETS,
        });
        return;
      }
      if (req.method === "PATCH") {
        const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
        if (!body.ok || !body.value) {
          sendFailure(res, body.status, body.error ?? "INVALID_BODY");
          return;
        }
        const rawTokens = body.value.auto_compact_tokens;
        const rawPartitionId = body.value.default_partition_id;
        if (rawTokens === undefined && rawPartitionId === undefined) {
          sendFailure(res, 400, "INVALID_ARGUMENTS");
          return;
        }
        let tokens: number | undefined;
        if (rawTokens !== undefined) {
          if (typeof rawTokens !== "number" && typeof rawTokens !== "string") {
            return sendFailure(res, 400, "INVALID_THRESHOLD");
          }
          tokens = typeof rawTokens === "number" ? rawTokens : Number.parseInt(rawTokens.trim(), 10);
          if (!Number.isFinite(tokens)) return sendFailure(res, 400, "INVALID_THRESHOLD");
        }
        if (rawPartitionId !== undefined && rawPartitionId !== null && typeof rawPartitionId !== "string") {
          return sendFailure(res, 400, "INVALID_ARGUMENTS");
        }
        const partitionId = rawPartitionId === "" ? null : rawPartitionId;
        if (partitionId && !knowledgeOrg.findPartition(partitionId)) {
          return sendFailure(res, 404, "PARTITION_NOT_FOUND");
        }
        const nextSettings = sessionStore.updateSettings({
          ...(tokens !== undefined ? { auto_compact_tokens: tokens } : {}),
          ...(partitionId !== undefined ? { default_partition_id: partitionId } : {}),
        });
        sendJson(res, 200, {
          settings: nextSettings,
          presets: COMPACT_THRESHOLD_PRESETS,
        });
        return;
      }
      return sendMethodNotAllowed(res, "GET, PATCH");
    }

    const sessionCompactMatch = /^\/api\/admin\/sessions\/([^/]+)\/compact$/.exec(path);
    if (sessionCompactMatch) {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      const sessionId = decodeURIComponent(sessionCompactMatch[1] ?? "");
      try {
        const activity = await folderActivity();
        const paused = blockedFolders(activity);
        if (paused.size && historyStart((await sessionStore.getSession(sessionId))?.session.messages ?? [], paused)) {
          if ([...paused].some(id => activityBlock(activity, id) === "WORKSPACE_ACTIVITY_UNAVAILABLE")) {
            return sendFailure(res, 503, "WORKSPACE_ACTIVITY_UNAVAILABLE");
          }
          return sendFailure(res, 409, "WORKSPACE_FROZEN");
        }
        const result = await background.run("compression", () => sessionStore.compactSession(sessionId, {
          mode: "manual",
          ...compressionGateway(),
          force: true,
        }));
        sendJson(res, 200, {
          compacted: result.compacted,
          ...(result.reason ? { reason: result.reason } : {}),
          ...(result.checkpoint ? { checkpoint: result.checkpoint } : {}),
          stats: result.stats,
          session: result.session,
        });
      } catch (err) {
        if (err instanceof SessionStoreError) {
          sendFailure(res, err.status, err.code, { detail: err.message });
        } else {
          sendFailure(res, 500, "SESSION_COMPACT_FAILED");
        }
      }
      return;
    }

    const sessionExportMatch = /^\/api\/admin\/sessions\/([^/]+)\/export$/.exec(path);
    if (sessionExportMatch) {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      const sessionId = decodeURIComponent(sessionExportMatch[1] ?? "");
      try {
        const exported = await sessionStore.exportMarkdown(sessionId);
        sendJson(res, 200, exported);
      } catch (err) {
        if (err instanceof SessionStoreError) {
          sendFailure(res, err.status, err.code, { detail: err.message });
        } else {
          sendFailure(res, 500, "SESSION_EXPORT_FAILED");
        }
      }
      return;
    }

    const sessionItemMatch = /^\/api\/admin\/sessions\/([^/]+)$/.exec(path);
    if (sessionItemMatch) {
      const sessionId = decodeURIComponent(sessionItemMatch[1] ?? "");
      if (req.method === "GET") {
        try {
          const found = await sessionStore.getSession(sessionId);
          if (!found) {
            sendFailure(res, 404, "SESSION_NOT_FOUND");
            return;
          }
          sendJson(res, 200, {
            session: found.session,
            stats: found.stats,
            settings: sessionStore.getSettings(),
          });
        } catch (err) {
          if (err instanceof SessionStoreError) {
            sendFailure(res, err.status, err.code, { detail: err.message });
          } else {
            sendFailure(res, 500, "SESSION_READ_FAILED");
          }
        }
        return;
      }
      if (req.method === "PATCH") {
        const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
        if (!body.ok || !body.value) {
          sendFailure(res, body.status, body.error ?? "INVALID_BODY");
          return;
        }
        const rawPartitionId = body.value.partition_id;
        const partitionId = rawPartitionId === "" ? null : rawPartitionId;
        if (typeof partitionId === "string" && !knowledgeOrg.findPartition(partitionId)) {
          return sendFailure(res, 404, "PARTITION_NOT_FOUND");
        }
        try {
          const updated = await sessionStore.updateSession(sessionId, {
            ...(typeof body.value.title === "string" ? { title: body.value.title } : {}),
            ...(partitionId === null || typeof partitionId === "string"
              ? { partition_id: partitionId }
              : {}),
            ...(typeof body.value.archived === "boolean" ? { archived: body.value.archived } : {}),
            ...(body.value.auto_compact_tokens === null ||
            typeof body.value.auto_compact_tokens === "number"
              ? { auto_compact_tokens: body.value.auto_compact_tokens }
              : {}),
          });
          sendJson(res, 200, {
            session: updated.session,
            stats: updated.stats,
          });
        } catch (err) {
          if (err instanceof SessionStoreError) {
            sendFailure(res, err.status, err.code, { detail: err.message });
          } else {
            sendFailure(res, 500, "SESSION_UPDATE_FAILED");
          }
        }
        return;
      }
      if (req.method === "DELETE") {
        let deleting: string | undefined;
        try {
          const owner = ownerContext({ session_id: assertValidSessionId(sessionId) }, "");
          if (deletingSessions.has(owner.session_id) || sessionTurns.busy(owner.session_id) ||
              (!isIsolatedTestDataDir && work.busy(owner))) return sendFailure(res, 409, "WORK_TASK_BUSY");
          deleting = owner.session_id;
          deletingSessions.add(deleting);
          const deleted = await sessionStore.deleteSession(sessionId);
          if (!deleted) {
            sendFailure(res, 404, "SESSION_NOT_FOUND");
            return;
          }
          learningEpoch++;
          if (!isIsolatedTestDataDir) work.forget(owner);
          sendJson(res, 200, { deleted: true, session_id: sessionId });
        } catch (err) {
          if (err instanceof SessionStoreError) {
            sendFailure(res, err.status, err.code, { detail: err.message });
          } else {
            sendFailure(res, 500, "SESSION_DELETE_FAILED");
          }
        } finally {
          if (deleting) deletingSessions.delete(deleting);
        }
        return;
      }
      return sendMethodNotAllowed(res, "GET, PATCH, DELETE");
    }

    if (path === "/api/admin/mission-control" || path === "/api/admin/mission-control/counts") {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      const ctx = ownerContext({}, "");
      const visibleScopes = ctx.viewer.visible_scopes;
      const countsOnly = path.endsWith("/counts");
      const learningBusy = () => pendingExtractions > 0 || chatQueue.pending || catalogQueue.pending ||
        !!profileSyncInFlight || !!agentLearning?.pending;
      const syncPending = learningBusy();
      if (services.profile_user) activeAudit.record(ctx, "profile.user.read", { status: "draft" }, decisionOf(true, "ALLOWED"));
      const draftRequest = services.profile_user?.listEntries(ctx, { status: "draft" }) ?? Promise.resolve([]);
      if (countsOnly && url.searchParams.get("profile_only") === "1") {
        const drafts = await draftRequest;
        return sendJson(res, 200, {
          pending_profile_drafts: drafts.length,
          profile_sync_pending: syncPending || learningBusy(),
        });
      }
      const annotations = annotationStore.reviewQueue(visibleScopes, !countsOnly);
      const [hashes, drafts, partitions] = await Promise.all([
        resolveLiveHashMap([...new Set(annotations.active_anchors.map((item) => item.doc_id))]),
        draftRequest,
        countsOnly ? [] : Promise.all(knowledgeOrg.list().partitions
          .filter(({ scope }) => visibleScopes.includes(scope))
          .map(async ({ id, name, scope }) => {
            const listing = await options.ipc.listCatalog({ visible_scopes: [scope], limit: 1, offset: 0 })
              .catch(() => null);
            return { id, name, scope, doc_count: listing?.total ?? listing?.files.length ?? 0 };
          })),
      ]);
      const counts = {
        pending_annotations: annotations.pending_count,
        stale_annotations: annotations.active_anchors.reduce((count, anchor) =>
          count + (annotationDrift(anchor, hashes) === "stale" ? anchor.count : 0), 0),
        pending_profile_drafts: drafts.length,
      };
      if (countsOnly) return sendJson(res, 200, {
        ...counts,
        active_annotations: annotations.active_count,
        calls_7d: telemetryStore.count("7d"),
        profile_sync_pending: syncPending || learningBusy(),
      });
      const preview = (value: string, limit: number) =>
        redactText(value).replace(/\s+/g, " ").trim().slice(0, limit);

      sendJson(res, 200, {
        agents: telemetryStore.recentAgents(),
        inflow: {
          ...counts,
          missed_retrievals: feedbackStore.stats().missed_retrieval,
          annotation_previews: annotations.pending.map((item) => ({
            id: item.annotation_id,
            title: preview(item.title, 96),
            source_agent: preview(item.source_agent ?? "", 40),
            updated_at: item.updated_at,
          })),
          profile_draft_previews: [...drafts]
            .sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 5).map((item) => ({
              id: item.entry_id,
              key: preview(item.key, 64),
              value: preview(item.value, 120),
              updated_at: item.updated_at,
            })),
        },
        partitions,
        cli_hint: {
          brief_cmd: "bin/savalet.cmd brief",
          outline_cmd: "bin/savalet.cmd outline",
          annotate_cmd: "bin/savalet.cmd annotate",
        },
      });
      return;
    }

    // G1: 外部 Agent 调用监测聚合接口（仅主人可见）
    if (path === "/api/admin/telemetry/agents") {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      const rawRange = url.searchParams.get("range");
      const range: AgentTelemetryRange = rawRange === "30d" ? "30d" : "7d";
      sendJson(res, 200, telemetryStore.query(range));
      return;
    }

    // G2: 受控临时附件上传与管理（复用 D020 富文档解析器，仅主人可用）
    if (path === "/api/admin/attachments" || path === "/api/admin/desktop/capture") {
      const capture = path === "/api/admin/desktop/capture";
      if (capture) {
        if (!requireDesktopShell(req, res, COMPANION_PLUGIN_ID)) return;
        if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
        if (!runtime.plugin_host.isEnabled(LOCAL_NOTES_PLUGIN_ID)) return sendFailure(res, 403, "NOTES_DISABLED");
      }
      if (req.method === "GET") {
        sendJson(res, 200, { attachments: attachmentStore.list() });
        return;
      }
      if (req.method !== "POST") return sendMethodNotAllowed(res, "GET, POST");
      const ATTACHMENT_JSON_LIMIT = 24 * 1024 * 1024;
      const body = await readJsonBody(req, ATTACHMENT_JSON_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      const fileName =
        typeof body.value.file_name === "string" ? body.value.file_name.trim() : "";
      const contentBase64 =
        typeof body.value.content_base64 === "string" ? body.value.content_base64.trim() : "";
      const mime = typeof body.value.mime === "string" ? body.value.mime.trim() : undefined;
      if (!fileName || !contentBase64) {
        sendFailure(res, 400, "INVALID_ARGUMENTS", {
          detail: "缺少 file_name 或 content_base64",
        });
        return;
      }
      let bytes: Buffer;
      try {
        bytes = Buffer.from(contentBase64, "base64");
      } catch {
        sendFailure(res, 400, "INVALID_BASE64");
        return;
      }
      if (capture && (/[\\/\u0000-\u001f]/.test(fileName) ||
          !/\.(?:md|markdown|txt|pdf|docx?|pptx?|xlsx|epub|ipynb|html?|csv|tsv|log|rst|org|tex|png|jpe?g)$/i.test(fileName))) {
        return sendFailure(res, 415, "CAPTURE_UNSUPPORTED");
      }
      // A drop has no model context. Even when a cloud PDF parser is configured,
      // use an isolated, local parser and release the extracted copy after preview.
      const store = capture ? createAttachmentStore({
        parser_config: { ...config.document_parser, provider: "builtin" },
        local_text_only: true, max_text_chars: 256 * 1024, max_items: 1, now,
      }) : attachmentStore;
      const uploaded = await store.upload({
        file_name: fileName,
        ...(mime ? { mime } : {}),
        bytes,
      });
      if (!uploaded.ok) {
        sendFailure(res, uploaded.status, uploaded.code, { detail: uploaded.detail });
        return;
      }
      if (capture) {
        const [preview] = store.getMany([uploaded.attachment.attachment_id]);
        store.clear();
        if (!preview?.text || preview.image) return sendFailure(res, 415, "CAPTURE_UNSUPPORTED");
        if (preview.warnings.includes("ATTACHMENT_TRUNCATED") || Buffer.byteLength(preview.text) > 256 * 1024) {
          return sendFailure(res, 413, "CAPTURE_TEXT_TOO_LARGE");
        }
        sendJson(res, 200, { file_name: preview.file_name, text: preview.text, warnings: preview.warnings });
        return;
      }
      emitLog("info", "attachment_uploaded", `已解析临时附件 ${uploaded.attachment.file_name}`, {
        attachment_id: uploaded.attachment.attachment_id,
        parser_used: uploaded.attachment.parser_used,
        char_count: uploaded.attachment.char_count,
      });
      sendJson(res, 201, { attachment: uploaded.attachment });
      return;
    }

    const pdfMatch = /^\/api\/admin\/attachments\/(att_[a-f0-9]+)\/pdf$/.exec(path);
    if (pdfMatch?.[1]) {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      const [attachment] = attachmentStore.getMany([pdfMatch[1]]);
      if (!attachment?.pdf_bytes) return sendFailure(res, 404, "ATTACHMENT_UNAVAILABLE");
      if (attachment.workspace_source && (!isLocalExtensionRequest(req) || !authenticateOwner(req, false).authenticated)) {
        return sendFailure(res, 403, "LOCAL_ONLY");
      }
      if (attachment.workspace_source && !await verifyAttachmentSource(attachment)) return sendFailure(res, 409, "ORIGINAL_CHANGED");
      const query = url.searchParams;
      const page = query.get("page"), figure = query.get("figure");
      try {
        const view = await inspectPdfPage(attachment.pdf_bytes, config.document_parser, {
          ...(page !== null ? { page: Number(page) } : {}),
          ...(figure !== null ? { figure } : {}),
        }, { ocr: query.get("ocr") === "1" });
        if (attachment.workspace_source && !await verifyAttachmentSource(attachment)) return sendFailure(res, 409, "ORIGINAL_CHANGED");
        if (!requireOwner(req, res)) return;
        if (attachment.workspace_source && !authenticateOwner(req, false).authenticated) return sendFailure(res, 403, "LOCAL_ONLY");
        if (attachmentStore.getMany([pdfMatch[1]])[0] !== attachment) return sendFailure(res, 404, "ATTACHMENT_UNAVAILABLE");
        return sendJson(res, 200, view);
      } catch (error) {
        return sendFailure(res, 422, error instanceof RangeError ? "PDF_LOCATION_NOT_FOUND" : "PDF_PAGE_UNAVAILABLE");
      }
    }

    const attachmentMatch = /^\/api\/admin\/attachments\/([^/]+)$/.exec(path);
    if (attachmentMatch && attachmentMatch[1]) {
      if (req.method !== "DELETE") return sendMethodNotAllowed(res, "DELETE");
      let attId: string;
      try {
        attId = decodeURIComponent(attachmentMatch[1]);
      } catch {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      const removed = attachmentStore.remove(attId);
      if (!removed) {
        sendFailure(res, 404, "ATTACHMENT_NOT_FOUND");
        return;
      }
      sendJson(res, 200, { deleted: true, attachment_id: attId });
      return;
    }

    // 多协议模型配置、连通性验证与智能路由管理（仅主人可用，密钥永不明文返回）
    if (path === "/api/admin/models") {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      sendJson(res, 200, modelRegistry.getSnapshot());
      return;
    }

    if (path === "/api/admin/models/llm/test") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      try {
        const result = await modelRegistry.testLlm({
          ...(typeof body.value.provider_id === "string" ? { provider_id: body.value.provider_id } : {}),
          protocol: body.value.protocol as "openai" | "anthropic" | "gemini",
          base_url: String(body.value.base_url ?? ""),
          ...(typeof body.value.api_key === "string" ? { api_key: body.value.api_key } : {}),
          model_id: String(body.value.model_id ?? ""),
        });
        emitLog(
          result.ok ? "info" : "warn",
          "model_llm_tested",
          result.ok
            ? `LLM 连通性测试通过：${result.model} (${result.protocol}, ${result.latency_ms}ms)`
            : `LLM 连通性测试失败：${result.model} (${result.error_message ?? result.error_code ?? "failed"})`,
          { protocol: result.protocol, model: result.model, ok: result.ok, latency_ms: result.latency_ms },
        );
        sendJson(res, 200, result);
      } catch (err) {
        if (err instanceof ModelRegistryError) {
          sendFailure(res, err.status, err.code, { detail: err.message });
        } else {
          sendFailure(res, 500, "MODEL_TEST_ERROR");
        }
      }
      return;
    }

    if (path === "/api/admin/models/discover" || path === "/api/admin/models/llm/discover") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      try {
        const result = await modelRegistry.discoverModels({
          kind: (body.value.kind ?? "llm") as "llm" | "embedding" | "rerank",
          ...(typeof body.value.provider_id === "string" ? { provider_id: body.value.provider_id } : {}),
          protocol: body.value.protocol as "openai" | "anthropic" | "gemini",
          base_url: String(body.value.base_url ?? ""),
          ...(typeof body.value.api_key === "string" ? { api_key: body.value.api_key } : {}),
        });
        sendJson(res, 200, result);
      } catch (err) {
        if (err instanceof ModelRegistryError) {
          sendFailure(res, err.status, err.code, { detail: err.message });
        } else {
          sendFailure(res, 500, "MODEL_DISCOVER_ERROR");
        }
      }
      return;
    }

    if (path === "/api/admin/models/llm") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      try {
        const caps =
          typeof body.value.capabilities === "object" && body.value.capabilities !== null
            ? (body.value.capabilities as Record<string, unknown>)
            : undefined;
        const saved = await modelRegistry.saveLlmModel({
          ...(typeof body.value.id === "string" ? { id: body.value.id } : {}),
          ...(typeof body.value.provider_id === "string" ? { provider_id: body.value.provider_id } : {}),
          provider_name: String(body.value.provider_name ?? ""),
          protocol: body.value.protocol as "openai" | "anthropic" | "gemini",
          base_url: String(body.value.base_url ?? ""),
          ...(typeof body.value.api_key === "string" ? { api_key: body.value.api_key } : {}),
          model_id: String(body.value.model_id ?? ""),
          ...(typeof body.value.display_name === "string" ? { display_name: body.value.display_name } : {}),
          ...(caps
            ? {
                capabilities: {
                  ...(typeof caps.reasoning === "boolean" ? { reasoning: caps.reasoning } : {}),
                  ...(typeof caps.vision === "boolean" ? { vision: caps.vision } : {}),
                  ...(typeof caps.tools === "boolean" ? { tools: caps.tools } : {}),
                },
              }
            : {}),
          ...(typeof body.value.favorite === "boolean" ? { favorite: body.value.favorite } : {}),
          ...(typeof body.value.test_token === "string" ? { test_token: body.value.test_token } : {}),
        });
        agentLearning?.settingsChanged();
        emitLog("info", "model_llm_saved", `已验证并保存模型 ${saved.display_name} (${saved.protocol})`, {
          id: saved.id,
          provider: saved.provider_name,
          protocol: saved.protocol,
          model_id: saved.model_id,
        });
        sendJson(res, 201, { model: saved, registry: modelRegistry.getSnapshot() });
      } catch (err) {
        if (err instanceof ModelRegistryError) {
          sendFailure(res, err.status, err.code, { detail: err.message });
        } else {
          sendFailure(res, 500, "MODEL_SAVE_ERROR");
        }
      }
      return;
    }

    const llmModelMatch = /^\/api\/admin\/models\/llm\/([^/]+)$/.exec(path);
    if (llmModelMatch && llmModelMatch[1]) {
      let modelIdParam: string;
      try {
        modelIdParam = decodeURIComponent(llmModelMatch[1]);
      } catch {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      if (req.method === "PATCH") {
        const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
        if (!body.ok || !body.value) {
          sendFailure(res, body.status, body.error ?? "INVALID_BODY");
          return;
        }
        try {
          const caps =
            typeof body.value.capabilities === "object" && body.value.capabilities !== null
              ? (body.value.capabilities as Record<string, unknown>)
              : undefined;
          const updated = modelRegistry.patchLlmModel(modelIdParam, {
            ...(typeof body.value.display_name === "string"
              ? { display_name: body.value.display_name }
              : {}),
            ...(typeof body.value.favorite === "boolean" ? { favorite: body.value.favorite } : {}),
            ...(caps
              ? {
                  capabilities: {
                    ...(typeof caps.reasoning === "boolean" ? { reasoning: caps.reasoning } : {}),
                    ...(typeof caps.vision === "boolean" ? { vision: caps.vision } : {}),
                    ...(typeof caps.tools === "boolean" ? { tools: caps.tools } : {}),
                  },
                }
              : {}),
          });
          sendJson(res, 200, { model: updated, registry: modelRegistry.getSnapshot() });
        } catch (err) {
          if (err instanceof ModelRegistryError) {
            sendFailure(res, err.status, err.code, { detail: err.message });
          } else {
            sendFailure(res, 500, "MODEL_UPDATE_ERROR");
          }
        }
        return;
      }
      if (req.method === "DELETE") {
        const deleted = modelRegistry.deleteLlmModel(modelIdParam);
        if (!deleted) {
          sendFailure(res, 404, "MODEL_NOT_FOUND");
          return;
        }
        agentLearning?.settingsChanged();
        emitLog("info", "model_llm_deleted", `已移除模型 ${modelIdParam}`, { id: modelIdParam });
        sendJson(res, 200, { deleted: true, id: modelIdParam, registry: modelRegistry.getSnapshot() });
        return;
      }
      return sendMethodNotAllowed(res, "PATCH, DELETE");
    }

    if (path === "/api/admin/models/routing") {
      if (req.method !== "PATCH") return sendMethodNotAllowed(res, "PATCH");
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      try {
        const extra: Partial<Record<BackgroundSlot, string | null>> = {};
        for (const slot of backgroundSlots) {
          if (!Object.hasOwn(body.value, slot)) continue;
          if (deployment.mode !== "local" || !isLocalExtensionRequest(req)) return sendFailure(res, 403, "LOCAL_ONLY");
          const value = body.value[slot];
          if (value !== null && (typeof value !== "string" || !value.trim())) return sendFailure(res, 400, "INVALID_ARGUMENTS");
          extra[slot] = value;
        }
        if (Object.keys(extra).length && body.value.expected_background_revision !== undefined &&
            body.value.expected_background_revision !== modelRegistry.getSnapshot().background_revision) {
          return sendFailure(res, 409, "BACKGROUND_MODEL_CHANGED");
        }
        const routing = modelRegistry.updateRouting({
          ...extra,
          ...(typeof body.value.smart_routing_enabled === "boolean"
            ? { smart_routing_enabled: body.value.smart_routing_enabled }
            : {}),
          ...(body.value.fast_model_id === null || typeof body.value.fast_model_id === "string"
            ? { fast_model_id: body.value.fast_model_id }
            : {}),
          ...(body.value.main_model_id === null || typeof body.value.main_model_id === "string"
            ? { main_model_id: body.value.main_model_id }
            : {}),
          ...(body.value.default_model_id === null || typeof body.value.default_model_id === "string"
            ? { default_model_id: body.value.default_model_id }
            : {}),
        });
        agentLearning?.settingsChanged();
        sendJson(res, 200, { routing, registry: modelRegistry.getSnapshot() });
      } catch (err) {
        if (err instanceof ModelRegistryError) {
          sendFailure(res, err.status, err.code, { detail: err.message });
        } else {
          sendFailure(res, 500, "ROUTING_UPDATE_ERROR");
        }
      }
      return;
    }

    if (path === "/api/admin/models/embedding/status") {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      if (!options.ipc.embeddingStatus) return sendFailure(res, 503, "EMBEDDING_STATUS_UNAVAILABLE");
      try {
        const visible_scopes = ownerVisibleScopes(config);
        const status = await options.ipc.embeddingStatus({ visible_scopes });
        const saved = modelRegistry.getSnapshot().embedding;
        const expected = embeddingRuntime(saved);
        const workspaces = status.workspaces.flatMap(item => {
          const workspace = config.workspaces.find(w => w.id === item.workspace_id && w.visibility === item.visibility);
          if (!workspace || !visible_scopes.includes(workspace.visibility)) return [];
          return [{
            id: workspace.id, name: workspace.name, compatible: item.compatible,
            different: item.different, unmarked: item.unmarked,
          }];
        });
        const recent = expected.mode === "bridge" ? options.embedding_health?.() : undefined;
        res.setHeader("Cache-Control", "no-store");
        sendJson(res, 200, {
          updated_at: saved.updated_at, mode: expected.mode, ...(recent && { recent_health: recent }),
          applied: status.runtime ? isDeepStrictEqual(status.runtime, expected) : null,
          workspaces,
        });
      } catch {
        sendFailure(res, 503, "EMBEDDING_STATUS_UNAVAILABLE", { detail: "无法读取向量索引状态，请检查本地数据服务版本和连接" });
      }
      return;
    }

    if (path === "/api/admin/models/embedding/test") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      try {
        const result = await modelRegistry.testEmbedding({
          ...embeddingRevisionRequest(req, body.value, false),
          protocol: body.value.protocol as EmbeddingProtocol,
          ...(typeof body.value.base_url === "string" ? { base_url: body.value.base_url } : {}),
          ...(typeof body.value.api_key === "string" ? { api_key: body.value.api_key } : {}),
          ...(typeof body.value.model_id === "string" ? { model_id: body.value.model_id } : {}),
          ...(typeof body.value.dimensions === "number" ? { dimensions: body.value.dimensions } : {}),
        });
        emitLog(
          result.ok ? "info" : "warn",
          "model_embedding_tested",
          result.ok
            ? `Embedding 测试通过：${result.model_id} (${result.dimensions} 维, ${result.latency_ms}ms)`
            : `Embedding 测试失败：${result.model_id} (${result.error_message ?? result.error_code ?? "failed"})`,
          { protocol: result.protocol, model_id: result.model_id, dimensions: result.dimensions, ok: result.ok },
        );
        sendJson(res, 200, result);
      } catch (err) {
        if (err instanceof ModelRegistryError) {
          sendFailure(res, err.status, err.code, { detail: err.message });
        } else {
          sendFailure(res, 500, "EMBEDDING_TEST_ERROR");
        }
      }
      return;
    }

    if (path === "/api/admin/models/embedding") {
      if (req.method !== "PUT") return sendMethodNotAllowed(res, "PUT");
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      if (savingEmbedding) return sendFailure(res, 409, "EMBEDDING_SAVE_BUSY", { detail: "正在保存向量模型，请稍后再试" });
      if (env.SAVALET_CORE_ATTACHED === "1" && !["disabled", "local_hash"].includes(String(body.value.protocol))) {
        return sendFailure(res, 409, "CORE_REQUIRES_BRIDGE", { detail: "远端向量请使用完整模式启动 Savalet" });
      }
      savingEmbedding = true;
      try {
        const previous = embeddingRuntime(modelRegistry.getActiveEmbeddingTarget());
        const saved = await modelRegistry.saveEmbedding({
          ...embeddingRevisionRequest(req, body.value, true),
          protocol: body.value.protocol as EmbeddingProtocol,
          ...(typeof body.value.provider_name === "string"
            ? { provider_name: body.value.provider_name }
            : {}),
          ...(typeof body.value.base_url === "string" ? { base_url: body.value.base_url } : {}),
          ...(typeof body.value.api_key === "string" ? { api_key: body.value.api_key } : {}),
          ...(typeof body.value.model_id === "string" ? { model_id: body.value.model_id } : {}),
          ...(typeof body.value.dimensions === "number" ? { dimensions: body.value.dimensions } : {}),
          ...(typeof body.value.test_token === "string" ? { test_token: body.value.test_token } : {}),
        });
        agentLearning?.settingsChanged();
        const embedding = embeddingRuntime(saved);
        // Older or separately launched daemons may not support rebinding. Only
        // report a live switch after an exact acknowledgement from the data plane.
        let applied = false;
        try {
          const result = await options.ipc.configureIndex?.({ embedding });
          applied = result?.ok === true && isDeepStrictEqual(result.embedding, embedding);
        } catch { /* The model is saved. Its next startup will negotiate the binding. */ }
        const changed = !isDeepStrictEqual(previous, embedding);
        emitLog(
          applied ? "info" : "warn",
          "model_embedding_saved",
          `向量模型 ${saved.model_id}（${saved.dimensions} 维）已保存，${applied ? "已应用" : "数据服务尚未确认，需重启核对"}`,
          { protocol: saved.protocol, model_id: saved.model_id, dimensions: saved.dimensions },
        );
        sendJson(res, 200, { embedding: saved, registry: modelRegistry.getSnapshot(), applied, changed });
      } catch (err) {
        if (err instanceof ModelRegistryError) {
          sendFailure(res, err.status, err.code, { detail: err.message });
        } else {
          sendFailure(res, 500, "EMBEDDING_SAVE_ERROR");
        }
      } finally {
        savingEmbedding = false;
      }
      return;
    }

    if (path === "/api/admin/models/rerank/test") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      try {
        const result = await modelRegistry.testRerank({
          base_url: typeof body.value.base_url === "string" ? body.value.base_url : "",
          ...(typeof body.value.api_key === "string" ? { api_key: body.value.api_key } : {}),
          model_id: typeof body.value.model_id === "string" ? body.value.model_id : "",
        });
        emitLog(
          result.ok ? "info" : "warn",
          "model_rerank_tested",
          result.ok
            ? `重排模型测试通过：${result.model_id} (${result.latency_ms}ms)`
            : `重排模型测试失败：${result.model_id} (${result.error_message ?? result.error_code ?? "failed"})`,
          { model_id: result.model_id, ok: result.ok, latency_ms: result.latency_ms },
        );
        sendJson(res, 200, result);
      } catch (err) {
        if (err instanceof ModelRegistryError) {
          sendFailure(res, err.status, err.code, { detail: err.message });
        } else {
          sendFailure(res, 500, "RERANK_TEST_ERROR");
        }
      }
      return;
    }

    if (path === "/api/admin/models/rerank") {
      if (req.method === "DELETE") {
        const cleared = modelRegistry.clearRerank();
        emitLog("info", "model_rerank_cleared", "已清空重排模型配置", {});
        sendJson(res, 200, { rerank: cleared, registry: modelRegistry.getSnapshot() });
        return;
      }
      if (req.method !== "PUT") return sendMethodNotAllowed(res, "PUT, DELETE");
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      try {
        const saved = await modelRegistry.saveRerank({
          ...(typeof body.value.enabled === "boolean" ? { enabled: body.value.enabled } : {}),
          ...(typeof body.value.provider_name === "string"
            ? { provider_name: body.value.provider_name }
            : {}),
          ...(typeof body.value.base_url === "string" ? { base_url: body.value.base_url } : {}),
          ...(typeof body.value.api_key === "string" ? { api_key: body.value.api_key } : {}),
          ...(typeof body.value.model_id === "string" ? { model_id: body.value.model_id } : {}),
          ...(typeof body.value.test_token === "string" ? { test_token: body.value.test_token } : {}),
        });
        emitLog(
          "info",
          "model_rerank_saved",
          `已更新重排模型配置：${saved.model_id || "(未配置)"} (${saved.enabled ? "已启用" : "已暂停"})`,
          { model_id: saved.model_id, enabled: saved.enabled },
        );
        sendJson(res, 200, { rerank: saved, registry: modelRegistry.getSnapshot() });
      } catch (err) {
        if (err instanceof ModelRegistryError) {
          sendFailure(res, err.status, err.code, { detail: err.message });
        } else {
          sendFailure(res, 500, "RERANK_SAVE_ERROR");
        }
      }
      return;
    }

    if (path === "/api/admin/harness-settings/reset" ||
        (path === "/api/admin/harness-settings" && req.method === "DELETE")) {
      const scopedReset = path.endsWith("/reset");
      if (scopedReset && req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      let section: HarnessSettingsSection = "all";
      if (scopedReset && (Number(req.headers["content-length"]) > 0 || req.headers["transfer-encoding"])) {
        const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
        if (!body.ok || !body.value) return sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        const requested = body.value.section;
        if (requested !== undefined) {
          if (
            requested !== "instructions" &&
            requested !== "orchestration" &&
            requested !== "safety" &&
            requested !== "shortcuts" &&
            requested !== "all"
          ) {
            return sendFailure(res, 400, "INVALID_ARGUMENTS", { field: "section" });
          }
          section = requested;
        }
      }
      if (harnessSettings.isStorageCurrent?.() === false) throw new SettingsFileChanged();
      if (section === "safety" || section === "all") agentLearning?.revokeAll();
      const settings = harnessSettings.reset(section);
      if (!isAutoProfileSyncEnabled()) stopProfileLearning();
      if (section === "all" || section === "orchestration") {
        sessionStore.updateSettings({ min_tail_turns: settings.orchestration.compaction_tail_turns });
      }
      emitLog("info", "harness_settings_reset", "已恢复 Agent Harness 个性化设置为默认值", { section });
      sendJson(res, 200, { settings, reset: true });
      return;
    }

    if (path === "/api/admin/harness-settings") {
      if (req.method === "GET") {
        sendJson(res, 200, harnessSettings.getSnapshot());
        return;
      }
      if (req.method !== "PUT") return sendMethodNotAllowed(res, "GET, PUT, DELETE");
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      const parsedPatch = parseHarnessSettingsPatch(body.value);
      if (!parsedPatch.ok) {
        sendFailure(res, 400, "INVALID_ARGUMENTS", {
          field: parsedPatch.field,
          message: parsedPatch.message,
        });
        return;
      }
      if (harnessSettings.isStorageCurrent?.() === false) throw new SettingsFileChanged();
      if (parsedPatch.patch.safety?.auto_extract_profile_drafts === false) agentLearning?.revokeAll();
      const settings = harnessSettings.update(parsedPatch.patch);
      if (!isAutoProfileSyncEnabled()) stopProfileLearning();
      if (parsedPatch.patch.orchestration) {
        sessionStore.updateSettings({
          min_tail_turns: settings.orchestration.compaction_tail_turns,
        });
      }
      emitLog("info", "harness_settings_updated", "已更新 Agent Harness 个性化运行设置", {
        tone: settings.instructions.tone,
        max_agent_steps: settings.orchestration.max_agent_steps,
        temperature: settings.orchestration.temperature,
        allow_web_search: settings.safety.allow_web_search,
        getting_started_seen: settings.onboarding.getting_started_seen,
      });
      sendJson(res, 200, { settings });
      return;
    }

    const buildStorageSnapshot = () => {
      const allSessions = sessionStore.listSessions({ include_archived: true });
      const activeCount = allSessions.filter((s) => s.archived !== true).length;
      const archivedCount = allSessions.length - activeCount;
      const messagesTotal = allSessions.reduce((sum, s) => sum + s.message_count, 0);
      const activeAttachments = attachmentStore.list();
      const attachmentBytes = activeAttachments.reduce((sum, a) => sum + a.size_bytes, 0);
      return collectStorageOverview({
        data_dir: resolve(cwd, config.storage.data_dir),
        sqlite_path: resolve(cwd, config.storage.sqlite_path),
        ...(options.sessions_dir ? { sessions_dir: options.sessions_dir } : {}),
        atlas_dir: atlasDir,
        log_dir: savaletLogger.log_dir,
        config_path: localConfigPath,
        sessions_summary: {
          total: allSessions.length,
          active: activeCount,
          archived: archivedCount,
          messages_total: messagesTotal,
        },
        attachments_summary: {
          active_count: activeAttachments.length,
          memory_bytes: attachmentBytes,
        },
        now: clock,
      });
    };

    if (path === "/api/admin/storage") {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      sendJson(res, 200, buildStorageSnapshot());
      return;
    }

    if (path === "/api/admin/storage/transfer") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      if (!requireLocalMachineAdmin(req, res)) return;
      if (hasProxyHeaders(req) || (authenticateOwner(req).method !== "bearer_token" && !isSameOriginStateChange(req))) {
        return sendFailure(res, 403, "ACTION_FORBIDDEN");
      }
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) return sendFailure(res, 400, "INVALID_BODY");
      const input = body.value;
      await serializeWorkspaceMutation(async () => {
        try {
          const result = transferRequest({
            cwd, dataDir: resolvedDataDir, workspaces: config.workspaces, attached: env.SAVALET_CORE_ATTACHED === "1",
            ...(options.agent_home_dir ? { locationsDir: options.agent_home_dir } : {}),
          }, input);
          sendJson(res, 200, result);
        } catch (error) {
          sendFailure(res, 400, "TRANSFER_FAILED", {
            detail: error instanceof TransferError ? error.message : "无法处理该数据，请检查版本、路径、文件权限和剩余空间。",
          });
        }
      });
      return;
    }

    if (path === "/api/admin/storage/maintenance") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      const action = typeof body.value.action === "string" ? body.value.action.trim() : "";
      if (action === "clear_attachments") {
        const beforeBytes = attachmentStore
          .list()
          .reduce((sum, item) => sum + item.size_bytes, 0);
        const removed = attachmentStore.clear();
        emitLog("info", "storage_clear_attachments", `已清理 ${removed} 个内存临时附件`, {
          removed,
          freed_bytes: beforeBytes,
        });
        sendJson(res, 200, {
          action,
          removed,
          freed_bytes: beforeBytes,
          storage: buildStorageSnapshot(),
        });
        return;
      }
      if (action === "prune_old_logs") {
        const result = pruneOldLogFiles(savaletLogger.log_dir, savaletLogger.currentLogFile());
        emitLog("info", "storage_prune_logs", `已清理 ${result.removed_files} 个历史日志文件`, {
          removed_files: result.removed_files,
          freed_bytes: result.freed_bytes,
        });
        sendJson(res, 200, {
          action,
          removed: result.removed_files,
          freed_bytes: result.freed_bytes,
          storage: buildStorageSnapshot(),
        });
        return;
      }
      sendFailure(res, 400, "INVALID_MAINTENANCE_ACTION", {
        allowed: ["clear_attachments", "prune_old_logs"],
      });
      return;
    }

    if (path === "/api/admin/context-pack/preview") {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      try {
        const flag = (key: string) => {
          const value = url.searchParams.get(key);
          if (value !== null && value !== "0" && value !== "1") {
            throw new ContextPackError("INVALID_ARGUMENTS", "请重新选择导出范围。");
          }
          return value === "1";
        };
        const pack = await compileOwnerPack({
          domain: url.searchParams.get("domain") ?? undefined,
          include_drafts: flag("include_drafts"), profile_only: flag("profile_only"),
          partition_id: url.searchParams.get("partition_id") ?? undefined,
        });
        sendJson(res, 200, {
          schema_version: pack.schema_version,
          can_export: canExportContextPack(req),
          preview_hash: pack.preview_hash,
          generated_at: pack.generated_at,
          domain_filter: pack.domain_filter,
          profile_only: pack.profile_only,
          partition_id: pack.partition_id,
          include_drafts: pack.include_drafts,
          stats: pack.stats,
          files: pack.files.map((f) => ({ rel_path: f.rel_path, bytes: f.bytes })),
          combined_markdown: pack.combined_markdown,
        });
      } catch (error) {
        if (error instanceof ContextPackError) {
          sendFailure(res, error.status, error.code, { message: error.message });
          return;
        }
        sendFailure(res, 500, "CONTEXT_PACK_FAILED", {
          message: error instanceof Error ? error.message : "生成静态上下文镜像失败",
        });
      }
      return;
    }

    if (path === "/api/admin/context-pack/export") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      if (!canExportContextPack(req)) {
        return sendFailure(res, 403, "ACTION_FORBIDDEN", { message: "仅本机直连可写入导出目录。可改为下载简报。" });
      }
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      const targetDir =
        typeof body.value.target_dir === "string" ? body.value.target_dir.trim() : "";
      try {
        const pack = await compileOwnerPack(body.value);
        if (body.value.preview_hash !== undefined && body.value.preview_hash !== pack.preview_hash) {
          throw new ContextPackError("CONTEXT_PACK_CHANGED", "预览后内容发生了变化。请刷新预览，核对后再导出。", 409);
        }
        const written = writeContextPackToDir(pack, targetDir, { workspaces: config.workspaces, cwd });
        emitLog("info", "context_pack_exported", `已导出静态上下文镜像（${written.written_files.length} 个文件）`, {
          files_count: written.written_files.length,
          total_bytes: written.total_bytes,
          partitions_count: pack.stats.partitions_count,
        });
        sendJson(res, 200, {
          ...written,
          stats: pack.stats,
          generated_at: pack.generated_at,
        });
      } catch (error) {
        if (error instanceof ContextPackError) {
          sendFailure(res, error.status, error.code, { message: error.message });
          return;
        }
        sendFailure(res, 500, "CONTEXT_PACK_EXPORT_FAILED", {
          message: error instanceof Error ? error.message : "导出静态上下文镜像失败",
        });
      }
      return;
    }

    // ---------- 分层文档导航（L0/L1 章节大纲树 / D023） ----------
    const outlineSummarizeMatch = /^\/api\/admin\/documents\/([^/]+)\/outline\/summarize$/.exec(path);
    if (outlineSummarizeMatch) {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      const docId = decodeURIComponent(outlineSummarizeMatch[1] ?? "").trim();
      if (!docId || docId.length > 128) {
        sendFailure(res, 400, "INVALID_ARGUMENTS", { field: "doc_id" });
        return;
      }
      try {
        const outline = await outlineService.getOutline(
          { visible_scopes: ownerVisibleScopes(config), doc_id: docId, max_depth: 6 },
          { use_llm: true, force_refresh: true },
        );
        emitLog("info", "outline_summarized", `已为文档 ${outline.rel_path} 生成分层章节摘要`, {
          doc_id: docId,
          summary_source: outline.summary_source,
          node_count: outline.nodes.length,
        });
        sendJson(res, 200, {
          outline,
          markdown: formatOutlineMarkdown(outline),
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : "生成文档大纲摘要失败";
        sendFailure(res, /SCOPE_FORBIDDEN|无权访问/i.test(msg) ? 403 : 404, "OUTLINE_UNAVAILABLE", {
          message: msg,
        });
      }
      return;
    }

    const outlineMatch = /^\/api\/admin\/documents\/([^/]+)\/outline$/.exec(path);
    if (outlineMatch) {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      const docId = decodeURIComponent(outlineMatch[1] ?? "").trim();
      if (!docId || docId.length > 128) {
        sendFailure(res, 400, "INVALID_ARGUMENTS", { field: "doc_id" });
        return;
      }
      const maxDepthParam = Number(url.searchParams.get("max_depth") ?? "4");
      const maxDepth = Number.isFinite(maxDepthParam) ? Math.max(1, Math.min(6, Math.floor(maxDepthParam))) : 4;
      const useLlmParam = url.searchParams.get("use_llm");
      const useLlm =
        useLlmParam === "1" || useLlmParam === "true"
          ? true
          : useLlmParam === "0" || useLlmParam === "false"
            ? false
            : ragSettings.getPublicSnapshot().retrieval.outline_llm_summary_enabled;
      try {
        const scopes = ownerVisibleScopes(config);
        const outline = await outlineService.getOutline(
          { visible_scopes: scopes, doc_id: docId, max_depth: maxDepth },
          { use_llm: useLlm },
        );
        const rawAnns = annotationStore.list({
          viewer_role: "owner",
          visible_scopes: scopes,
          doc_id: docId,
          status: "all",
          limit: 50,
        });
        const hashMap = new Map<string, string>();
        if (outline.content_hash) hashMap.set(docId, outline.content_hash);
        const annotations = annotationStore.enrichWithDrift(rawAnns, hashMap);
        sendJson(res, 200, {
          outline,
          markdown: formatOutlineMarkdown(outline, { max_depth: maxDepth }),
          annotations,
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : "读取文档章节大纲失败";
        sendFailure(res, /SCOPE_FORBIDDEN|无权访问/i.test(msg) ? 403 : 404, "OUTLINE_UNAVAILABLE", {
          message: msg,
        });
      }
      return;
    }

    // ---------- 跨 Agent 独立知识批注层与漂移检测（D024） ----------
    async function resolveLiveHashMap(docIds: readonly string[]): Promise<Map<string, string>> {
      const hashMap = new Map<string, string>();
      // Keep each SQLite lookup below its bound-parameter limit.
      for (let i = 0; i < docIds.length; i += 1000) {
        for (const [id, hash] of loadDocContentHashMapFromSqlite(resolvedSqlitePath, docIds.slice(i, i + 1000))) {
          hashMap.set(id, hash);
        }
      }
      const missing = docIds.filter((id) => !hashMap.has(id));
      if (missing.length > 0) {
        try {
          const scopes = ownerVisibleScopes(config);
          const listed = await options.ipc.listCatalog({
            visible_scopes: scopes,
            limit: 500,
            offset: 0,
          });
          for (const file of Array.isArray(listed.files) ? listed.files : []) {
            if (file.index_state !== "deleted" && file.doc_id && file.content_hash) {
              hashMap.set(file.doc_id, file.content_hash);
            }
          }
        } catch {
          // 忽略 IPC 异常，保留已有哈希映射
        }
      }
      return hashMap;
    }

    if (path === "/api/admin/workspace-pdf") {
      if (req.method !== "GET" && req.method !== "POST") return sendMethodNotAllowed(res, "GET, POST");
      if (!isLocalExtensionRequest(req) || !authenticateOwner(req, false).authenticated) {
        return sendFailure(res, 403, "LOCAL_ONLY");
      }
      res.setHeader("Cache-Control", "no-store");
      if (!options.ipc.readOriginal) return sendFailure(res, 503, "ORIGINAL_UNAVAILABLE");
      const attach = req.method === "POST";
      let input: Record<string, unknown> = Object.fromEntries(url.searchParams);
      if (attach) {
        if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) return sendFailure(res, 415, "INVALID_BODY");
        const body = await readJsonBody(req, 4096);
        if (!body.ok || !body.value || typeof body.value.content_hash !== "string") return sendFailure(res, 400, "INVALID_BODY");
        input = body.value;
      }
      const { workspace_id, doc_id, path: rel } = input;
      const scope = typeof workspace_id === "string" && originalScope(workspace_id);
      if (!scope) return sendFailure(res, 404, "ORIGINAL_UNAVAILABLE");
      const target = typeof doc_id === "string" && doc_id && rel === undefined ? { doc_id } :
        typeof rel === "string" && /\.pdf$/i.test(rel) && doc_id === undefined ? { path: rel } : undefined;
      if (!target) return sendFailure(res, 400, "INVALID_ARGUMENTS");
      const epoch = folderEpoch;
      const ctx = ownerContext({ workspace_id: scope.workspace_id }, "");
      const access = { owner_only: true, workspace_id: scope.workspace_id, scope: scope.visible_scopes[0]! };
      const decision = evaluatePolicy(ctx, "catalog.read", access);
      activeAudit.record(ctx, "catalog.read", access, decision);
      if (!decision.allowed) return sendFailure(res, 403, "ACTION_FORBIDDEN");
      const valid = () => !res.destroyed && epoch === folderEpoch && authenticateOwner(req, false).authenticated;
      const reply = await options.ipc.readOriginal({ ...scope, ...target }).catch(error =>
        error instanceof IpcClientError && error.code === "METHOD_NOT_FOUND" ? "unsupported" as const : null);
      if (reply === "unsupported") return sendFailure(res, 503, "ORIGINAL_UNAVAILABLE");
      if (!valid() || !reply?.bytes_base64 || reply.file.mime !== "application/pdf" ||
          reply.file.workspace_id !== scope.workspace_id || !scope.visible_scopes.includes(reply.file.visibility)) {
        return sendFailure(res, 404, "ORIGINAL_UNAVAILABLE");
      }
      const { content_hash, rel_path } = reply.file;
      const workspace_source = { workspace_id: scope.workspace_id, doc_id: reply.file.doc_id, content_hash };
      const bytes = Buffer.from(reply.bytes_base64, "base64");
      if (attach) {
        if (content_hash !== input.content_hash) return sendFailure(res, 409, "ORIGINAL_CHANGED");
        const uploaded = await attachmentStore.upload({ file_name: basename(rel_path), bytes, mime: "application/pdf", workspace_source });
        if (!uploaded.ok) return sendFailure(res, uploaded.status, uploaded.code, { detail: uploaded.detail });
        if (!await verifyAttachmentSource({ workspace_source }) || !valid()) {
          attachmentStore.remove(uploaded.attachment.attachment_id);
          return sendFailure(res, 409, "ORIGINAL_CHANGED");
        }
        return sendJson(res, 201, { attachment: uploaded.attachment });
      }
      try {
        const view = await inspectPdfPage(bytes, config.document_parser, {
          page: input.page === undefined ? undefined : Number(input.page),
          line: input.line === undefined ? undefined : Number(input.line),
          figure: typeof input.figure === "string" ? input.figure : undefined,
        }, { ocr: input.ocr === "1" });
        if (!await verifyAttachmentSource({ workspace_source }) || !valid()) return sendFailure(res, 409, "ORIGINAL_CHANGED");
        return sendJson(res, 200, { ...view, content_hash });
      } catch (error) {
        return error instanceof RangeError ? sendFailure(res, 422, "PDF_LOCATION_NOT_FOUND") :
          sendFailure(res, 404, "ORIGINAL_UNAVAILABLE");
      }
    }

    if (path === "/api/admin/annotations") {
      if (req.method === "GET") {
        const statusParam = (url.searchParams.get("status") ?? "all").trim();
        const docIdParam = (url.searchParams.get("doc_id") ?? "").trim();
        const kindParam = (url.searchParams.get("kind") ?? "").trim();
        const driftParam = (url.searchParams.get("drift") ?? "").trim();
        const scopes = ownerVisibleScopes(config);
        const limit = Number(url.searchParams.get("limit") ?? 300);
        const offset = Number(url.searchParams.get("offset") ?? 0);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 300 || !Number.isSafeInteger(offset) || offset < 0) {
          return sendFailure(res, 400, "INVALID_ARGUMENTS");
        }
        const rows = annotationStore.reviewIndex(scopes);
        const status = ["draft", "active", "rejected", "archived"].includes(statusParam) ? statusParam : "";
        const kind = (ANNOTATION_KINDS as readonly string[]).includes(kindParam) ? kindParam : "";
        const drift = ["stale", "orphaned", "fresh"].includes(driftParam) ? driftParam : "";
        const filtered = rows.filter(row =>
          (!docIdParam || row.doc_id === docIdParam) && (!status || status === row.status) && (!kind || kind === row.kind));
        const docIds = new Set(rows.filter(row => row.status === "active").map(row => row.doc_id));
        for (const row of drift ? filtered : filtered.slice(offset, offset + limit)) docIds.add(row.doc_id);
        const hashMap = await resolveLiveHashMap([...docIds]);
        const matches = drift ? filtered.filter(row => annotationDrift(row, hashMap) === drift) : filtered;
        const raw = annotationStore.list({
          viewer_role: "owner", visible_scopes: scopes, limit,
          annotation_ids: matches.slice(offset, offset + limit).map(row => row.annotation_id),
        });
        sendJson(res, 200, {
          annotations: annotationStore.enrichWithDrift(raw, hashMap),
          stats: annotationStore.stats(hashMap, rows),
          total: matches.length, limit, offset,
        });
        return;
      }
      if (req.method === "POST") {
        const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
        if (!body.ok || !body.value) {
          sendFailure(res, body.status, body.error ?? "INVALID_BODY");
          return;
        }
        const docId = typeof body.value.doc_id === "string" ? body.value.doc_id.trim() : "";
        const title = typeof body.value.title === "string" ? body.value.title.trim() : "";
        const contentBody = typeof body.value.body === "string" ? body.value.body.trim() : "";
        if (!docId || !title || !contentBody) {
          sendFailure(res, 400, "INVALID_ARGUMENTS", { message: "doc_id、title 与 body 为必填项" });
          return;
        }
        const scopes = ownerVisibleScopes(config);
        let docScope = typeof body.value.scope === "string" ? body.value.scope.trim() : "";
        let workspaceId = typeof body.value.workspace_id === "string" ? body.value.workspace_id.trim() : "";
        let relPath = typeof body.value.rel_path === "string" ? body.value.rel_path.trim() : "";
        let contentHash = "";
        try {
          const sliced = await options.ipc.sliceDocument({
            visible_scopes: scopes,
            doc_id: docId,
            start_line: 1,
            end_line: 1,
          });
          docScope = sliced.evidence.visibility;
          workspaceId = sliced.evidence.locator?.workspace_id ?? workspaceId ?? "unknown";
          relPath = sliced.evidence.locator?.path ?? relPath ?? docId;
          contentHash = sliced.evidence.content_version ?? "";
        } catch {
          if (!docScope || !scopes.includes(docScope)) {
            sendFailure(res, 404, "DOCUMENT_NOT_FOUND", { message: `找不到目标文档：${docId}` });
            return;
          }
        }
        const rawKind = typeof body.value.kind === "string" ? body.value.kind.trim() : "insight";
        const kind = (ANNOTATION_KINDS as readonly string[]).includes(rawKind)
          ? (rawKind as (typeof ANNOTATION_KINDS)[number])
          : "insight";
        const tags = Array.isArray(body.value.tags)
          ? body.value.tags.filter((t): t is string => typeof t === "string")
          : undefined;
        const visibility =
          body.value.visibility === "blog-public" && docScope === "blog-public"
            ? "blog-public"
            : "owner-private";
        const entry = annotationStore.propose(
          {
            doc_id: docId,
            workspace_id: workspaceId || "unknown",
            rel_path: relPath || docId,
            scope: docScope,
            source_content_hash: contentHash,
            kind,
            title,
            body: contentBody,
            ...(tags ? { tags } : {}),
            ...(typeof body.value.anchor_start_line === "number"
              ? { anchor_start_line: body.value.anchor_start_line }
              : {}),
            ...(typeof body.value.anchor_end_line === "number"
              ? { anchor_end_line: body.value.anchor_end_line }
              : {}),
            ...(typeof body.value.anchor_heading === "string"
              ? { anchor_heading: body.value.anchor_heading }
              : {}),
            source_agent: "webui",
            visibility,
          },
          { origin: "owner" },
        );
        emitLog("info", "annotation_created", `主人新增知识批注：${entry.title}`, {
          annotation_id: entry.annotation_id,
          doc_id: entry.doc_id,
        });
        sendJson(res, 201, { annotation: entry });
        return;
      }
      return sendMethodNotAllowed(res, "GET, POST");
    }

    const annActionMatch =
      /^\/api\/admin\/annotations\/([^/]+)\/(approve|reject|archive|reverify)$/.exec(path);
    if (annActionMatch) {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      const annId = decodeURIComponent(annActionMatch[1] ?? "").trim();
      const action = annActionMatch[2] as "approve" | "reject" | "archive" | "reverify";
      const existing = annotationStore.getById(annId);
      if (!existing || !ownerVisibleScopes(config).includes(existing.scope)) {
        sendFailure(res, 404, "ANNOTATION_NOT_FOUND");
        return;
      }
      if (action === "approve") {
        const body = await readJsonBody(req, ADMIN_BODY_LIMIT).catch(() => ({ ok: false as const, value: null }));
        const patch = body.ok && body.value ? body.value : undefined;
        const updated = annotationStore.approve(annId, {
          ...(typeof patch?.title === "string" ? { title: patch.title } : {}),
          ...(typeof patch?.body === "string" ? { body: patch.body } : {}),
          ...(typeof patch?.kind === "string" && (ANNOTATION_KINDS as readonly string[]).includes(patch.kind)
            ? { kind: patch.kind as (typeof ANNOTATION_KINDS)[number] }
            : {}),
          ...(patch?.visibility === "blog-public" || patch?.visibility === "owner-private"
            ? { visibility: patch.visibility }
            : {}),
        });
        emitLog("info", "annotation_approved", `已批准知识批注：${updated?.title ?? annId}`, { annotation_id: annId });
        sendJson(res, 200, { annotation: updated });
        return;
      }
      if (action === "reject") {
        const updated = annotationStore.reject(annId);
        sendJson(res, 200, { annotation: updated });
        return;
      }
      if (action === "archive") {
        const updated = annotationStore.archive(annId);
        sendJson(res, 200, { annotation: updated });
        return;
      }
      // reverify: 同步当前源文档最新 content_hash
      const hashMap = await resolveLiveHashMap([existing.doc_id]);
      const liveHash = hashMap.get(existing.doc_id);
      if (!liveHash) return sendFailure(res, 404, "DOCUMENT_UNAVAILABLE");
      const expected = req.headers["if-match"];
      if (expected !== undefined && expected !== JSON.stringify(liveHash)) {
        return sendFailure(res, 412, "PRECONDITION_FAILED", { message: "原文已再次更新，请重新查看原文。" });
      }
      const updated = annotationStore.reverify(annId, liveHash);
      emitLog("info", "annotation_reverified", `已核实批注仍适用于最新版本：${existing.title}`, {
        annotation_id: annId,
        doc_id: existing.doc_id,
      });
      sendJson(res, 200, {
        annotation: updated ? annotationStore.enrichWithDrift([updated], hashMap)[0] : null,
      });
      return;
    }

    const annItemMatch = /^\/api\/admin\/annotations\/([^/]+)$/.exec(path);
    if (annItemMatch) {
      const annId = decodeURIComponent(annItemMatch[1] ?? "").trim();
      const existing = annotationStore.getById(annId);
      if (!existing || !ownerVisibleScopes(config).includes(existing.scope)) {
        return sendFailure(res, 404, "ANNOTATION_NOT_FOUND");
      }
      if (req.method === "PATCH") {
        const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
        if (!body.ok || !body.value) {
          sendFailure(res, body.status, body.error ?? "INVALID_BODY");
          return;
        }
        const updated = annotationStore.update(annId, {
          ...(typeof body.value.title === "string" ? { title: body.value.title } : {}),
          ...(typeof body.value.body === "string" ? { body: body.value.body } : {}),
          ...(typeof body.value.kind === "string" && (ANNOTATION_KINDS as readonly string[]).includes(body.value.kind)
            ? { kind: body.value.kind as (typeof ANNOTATION_KINDS)[number] }
            : {}),
          ...(Array.isArray(body.value.tags)
            ? { tags: body.value.tags.filter((t): t is string => typeof t === "string") }
            : {}),
          ...(body.value.visibility === "blog-public" || body.value.visibility === "owner-private"
            ? { visibility: body.value.visibility }
            : {}),
        });
        if (!updated) {
          sendFailure(res, 404, "ANNOTATION_NOT_FOUND");
          return;
        }
        sendJson(res, 200, { annotation: updated });
        return;
      }
      if (req.method === "DELETE") {
        const removed = annotationStore.remove(annId);
        if (!removed) {
          sendFailure(res, 404, "ANNOTATION_NOT_FOUND");
          return;
        }
        sendJson(res, 200, { deleted: true, annotation_id: annId });
        return;
      }
      return sendMethodNotAllowed(res, "PATCH, DELETE");
    }

    // ---------- 一键扫描并无损接入本机 Agent 向导（D025 · 仅本地版可用） ----------
    if (
      path === "/api/admin/agents/detect" ||
      path === "/api/admin/agents/doctor" ||
      path === "/api/admin/agents/skill" ||
      path === "/api/admin/agents/preview" ||
      path === "/api/admin/agents/apply"
    ) {
      if (deployment.mode !== "local" || !isDirectLoopback(req) || hasProxyHeaders(req)) {
        sendFailure(res, 403, "LOCAL_ONLY", {
          message: "接入向导仅限本机直连。请打开桌面端或使用手动配置。",
        });
        return;
      }
      const installerOpts = {
        repo_root: env.SAVALET_PACKAGED_ROOT ?? cwd,
        ...(options.agent_home_dir ? { home_dir: options.agent_home_dir } : {}),
        now: clock,
      };
      if (path === "/api/admin/agents/detect") {
        if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
        const command = url.searchParams.get("command")?.trim();
        if (command && !/^[a-z0-9][a-z0-9._+-]{0,63}$/i.test(command)) return sendFailure(res, 400, "INVALID_ARGUMENTS");
        sendJson(res, 200, scanLocalClients(installerOpts, command));
        return;
      }
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      if (authenticateOwner(req).method === "session_cookie" && !isSameOriginStateChange(req)) {
        return sendFailure(res, 403, "ACTION_FORBIDDEN");
      }
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      if (path === "/api/admin/agents/doctor") {
        if (Array.isArray(body.value) || Object.keys(body.value).length) return sendFailure(res, 400, "INVALID_ARGUMENTS");
        if (!rateLimiter.check("agents:doctor", now()).allowed) return sendFailure(res, 429, "RATE_LIMITED");
        // Test the standalone local agent binding. The workbench has a separate,
        // ephemeral IPC token which must never be inherited by an external client.
        const configFile = options.config_path || env.SAVALET_CONFIG;
        mcpCheck ??= checkMcp({
          TEMP: process.env.TEMP,
          TMP: process.env.TMP, TMPDIR: process.env.TMPDIR, SystemRoot: process.env.SystemRoot,
          SAVALET_HOME: resolve(cwd),
          SAVALET_CONFIG: configFile ? resolve(cwd, configFile) : undefined,
          SAVALET_SQLITE_PATH: resolve(cwd, config.storage.sqlite_path),
          SAVALET_MCP_ALLOWED_SCOPES: env.SAVALET_MCP_ALLOWED_SCOPES,
          SAVALET_MCP_USER_ID: env.SAVALET_MCP_USER_ID,
        }).finally(() => { mcpCheck = undefined; });
        return sendJson(res, 200, await mcpCheck);
      }
      if (path === "/api/admin/agents/skill") {
        const archive = await portableAgentSkill(installerOpts);
        res.writeHead(200, securityHeaders({
          "Cache-Control": "no-store",
          "Content-Type": "application/zip",
          "Content-Disposition": 'attachment; filename="savalet-context.zip"',
          "Content-Length": String(archive.length),
        }));
        res.end(archive);
        return;
      }
      const rawAgents = Array.isArray(body.value.agents) ? body.value.agents : [];
      const agents = rawAgents.filter(
        (id): id is LocalAgentId =>
          typeof id === "string" && (SUPPORTED_LOCAL_AGENT_IDS as readonly string[]).includes(id),
      );
      const { preferences, install_skill, install_mcp, disconnect, preview_hash } = body.value;
      if (agents.length === 0 || agents.length !== rawAgents.length ||
          (preferences !== undefined && preferences !== "read" && preferences !== "feedback" && preferences !== "remove") ||
          (disconnect !== undefined && (typeof disconnect !== "boolean" || preferences !== undefined)) ||
          (path === "/api/admin/agents/apply" && !preview_hash) ||
          (install_skill !== undefined && typeof install_skill !== "boolean") ||
          (install_mcp !== undefined && typeof install_mcp !== "boolean") ||
          (preview_hash !== undefined && (typeof preview_hash !== "string" || !/^[0-9a-f]{64}$/.test(preview_hash)))) {
        sendFailure(res, 400, "INVALID_ARGUMENTS", { message: "请检查所选客户端和接入方式。" });
        return;
      }
      const installSkill = !preferences && install_skill !== false;
      const installMcp = !!preferences || install_mcp !== false;
      if (!installSkill && !installMcp) {
        sendFailure(res, 400, "INVALID_ARGUMENTS", { message: "请至少勾选 CLI+Skill 或 MCP stdio 中的一项" });
        return;
      }
      const request: AgentInstallRequest = {
        agents, install_skill: installSkill, install_mcp: installMcp,
        ...(disconnect ? { disconnect: true } : {}),
        ...(preferences ? { preferences } : {}),
        ...(preview_hash ? { preview_hash } : {}),
      };
      if (path === "/api/admin/agents/preview") {
        sendJson(res, 200, previewLocalAgentInstall(installerOpts, request));
        return;
      }
      let result;
      try {
        result = applyLocalAgentInstall(installerOpts, request);
      } catch (error) {
        if (error instanceof AgentPreviewChanged) return sendFailure(res, 409, "AGENT_CONFIG_CHANGED", { message: error.message });
        throw error;
      }
      emitLog("info", "local_agents_installed", `已完成一键接入本机 Agent（成功 ${result.summary.succeeded} 项，备份 ${result.summary.backups_created} 份）`, {
        agents,
        install_skill: installSkill,
        install_mcp: installMcp,
        disconnect,
        preferences,
        ...result.summary,
      });
      sendJson(res, 200, {
        ...result,
        agents: detectLocalAgents(installerOpts),
      });
      return;
    }

    if (path === "/api/admin/rag-settings") {
      if (req.method === "GET") {
        sendJson(res, 200, ragSettings.getPublicSnapshot());
        return;
      }
      if (req.method === "DELETE") {
        const settings = ragSettings.reset();
        agentLearning?.settingsChanged();
        const indexSynced = await syncIndexConfigure();
        emitLog("info", "rag_settings_reset", "已重置全局 RAG 检索与分块设置为默认值", {
          index_synced: indexSynced,
        });
        sendJson(res, 200, { settings, index_synced: indexSynced });
        return;
      }
      if (req.method !== "PUT") return sendMethodNotAllowed(res, "GET, PUT, DELETE");
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      if (env.SAVALET_CORE_ATTACHED === "1" && isRecord(body.value.document_parser) &&
          body.value.document_parser.provider !== undefined && body.value.document_parser.provider !== "disabled") {
        return sendFailure(res, 409, "CORE_REQUIRES_BRIDGE", { detail: "富文档解析请使用完整模式启动 Savalet" });
      }
      if (isRecord(body.value.document_parser) && !validParserAddresses(body.value.document_parser)) {
        return sendFailure(res, 400, "INVALID_ARGUMENTS", { detail: "请填写有效的 MinerU 服务地址，地址中不能包含用户凭据。" });
      }
      const settings = ragSettings.update({
        ...(isRecord(body.value.retrieval)
          ? { retrieval: body.value.retrieval as Record<string, unknown> }
          : {}),
        ...(isRecord(body.value.chunking)
          ? { chunking: body.value.chunking as Record<string, unknown> }
          : {}),
        ...(isRecord(body.value.document_parser)
          ? { document_parser: body.value.document_parser as Record<string, unknown> }
          : {}),
      });
      agentLearning?.settingsChanged();
      const indexSynced = await syncIndexConfigure();
      emitLog("info", "rag_settings_updated", "已更新全局 RAG 检索与分块设置", {
        top_k: settings.retrieval.top_k,
        adjacent_chunks: settings.retrieval.adjacent_chunks,
        search_mode: settings.retrieval.search_mode,
        chunk_size_chars: settings.chunking.chunk_size_chars,
        chunk_overlap_chars: settings.chunking.chunk_overlap_chars,
        smart_chunk: settings.chunking.smart_chunk,
        doc_parser: settings.document_parser.provider,
        index_synced: indexSynced,
      });
      sendJson(res, 200, { settings, index_synced: indexSynced });
      return;
    }

    if (path === "/api/admin/rag/recall-test") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      const rawQuery = typeof body.value.query === "string" ? body.value.query.trim() : "";
      if (rawQuery.length === 0) {
        sendFailure(res, 400, "INVALID_ARGUMENTS", { detail: "测试查询不能为空" });
        return;
      }
      if (rawQuery.length > 1000) {
        sendFailure(res, 400, "INVALID_ARGUMENTS", { detail: "测试查询不能超过 1000 字符" });
        return;
      }

      const started = now();
      knowledgeOrg.syncWithWorkspaces(config.workspaces);
      const ownerScopes = ownerVisibleScopes(config);
      let visibleScopes = [...ownerScopes];
      let targetWorkspaceId: string | undefined;
      let targetPartitionOverrides: ReturnType<typeof normalizePartitionRagOverrides> = undefined;
      let scopeLabel = "全部默认检索范围";

      const partitionId =
        typeof body.value.partition_id === "string" && body.value.partition_id.trim().length > 0
          ? body.value.partition_id.trim()
          : null;
      const workspaceId =
        typeof body.value.workspace_id === "string" && body.value.workspace_id.trim().length > 0
          ? body.value.workspace_id.trim()
          : null;

      if (partitionId) {
        const pt = knowledgeOrg.findPartition(partitionId);
        if (!pt || !ownerScopes.includes(pt.scope)) {
          sendFailure(res, 404, "PARTITION_NOT_FOUND", { detail: "目标知识库分区不存在" });
          return;
        }
        visibleScopes = [pt.scope];
        targetPartitionOverrides = retrievalOverrides(pt, workspaceId ?? undefined);
        scopeLabel = `分区 · ${pt.name}`;
        if (workspaceId) {
          const root = pt.roots.find((r) => r.workspace_id === workspaceId);
          if (!root) return sendFailure(res, 404, "WORKSPACE_NOT_FOUND", { detail: "该目录不属于所选分区" });
          targetWorkspaceId = workspaceId;
          scopeLabel = `${pt.name} / ${root.name}`;
        }
      } else if (workspaceId) {
        const ws = config.workspaces.find((w) => w.id === workspaceId);
        if (!ws || !ownerScopes.includes(ws.visibility)) {
          sendFailure(res, 404, "WORKSPACE_NOT_FOUND", { detail: "目标工作区目录不存在" });
          return;
        }
        visibleScopes = [ws.visibility];
        targetWorkspaceId = ws.id;
        const pt = knowledgeOrg.findPartitionByWorkspace(ws.id);
        targetPartitionOverrides = retrievalOverrides(pt, ws.id);
        scopeLabel = `目录 · ${ws.name}`;
      } else {
        const { partitions } = knowledgeOrg.list();
        const excludedScopes = new Set(
          partitions
            .filter((pt) => pt.rag_overrides?.include_in_default_search === false)
            .map((pt) => pt.scope),
        );
        if (excludedScopes.size > 0) {
          visibleScopes = visibleScopes.filter((s) => !excludedScopes.has(s));
        }
      }

      const activity = await folderActivity();
      const selectedIds = targetWorkspaceId ? [targetWorkspaceId] :
        partitionId ? knowledgeOrg.findPartition(partitionId)?.roots.map(root => root.workspace_id) : undefined;
      if (selectedIds?.length && selectedIds.every(id => activityBlock(activity, id))) {
        if (selectedIds.every(id => activityBlock(activity, id) === "WORKSPACE_FROZEN")) return sendFailure(res, 409, "WORKSPACE_FROZEN");
        return sendFailure(res, 503, "WORKSPACE_ACTIVITY_UNAVAILABLE");
      }
      const rawOverrides = isRecord(body.value.overrides) ? body.value.overrides : undefined;
      const effectiveParams = ragSettings.resolveRetrieval(
        targetPartitionOverrides,
        rawOverrides as Record<string, unknown> | undefined,
      );
      const rerankTarget = modelRegistry.getActiveRerankTarget();
      const willRerank = Boolean(rerankTarget && rerankTarget.enabled && effectiveParams.rerank_enabled);
      const fetchTopK = willRerank
        ? Math.min(50, Math.max(effectiveParams.top_k * 3, 18))
        : effectiveParams.top_k;

      try {
        const searchRes = await options.ipc.searchIndex({
          visible_scopes: visibleScopes,
          ...(targetWorkspaceId ? { workspace_id: targetWorkspaceId } : {}),
          query: rawQuery,
          mode: effectiveParams.search_mode,
          top_k: fetchTopK,
          adjacent_chunks: effectiveParams.adjacent_chunks,
          parent_child_enabled: effectiveParams.parent_child_enabled,
          rrf_vector_weight: effectiveParams.rrf_vector_weight,
          vector_min_score: effectiveParams.vector_min_score,
          max_chunks_per_doc: effectiveParams.max_chunks_per_doc,
          include_diagnostics: true,
        });
        const scopedHits = (Array.isArray(searchRes.hits) ? searchRes.hits : []).filter(
          (ev) => ev && visibleScopes.includes(ev.visibility) && ev.source_type !== "web",
        );

        const rerankOut = await rerankEvidences({
          target: rerankTarget,
          query: rawQuery,
          hits: scopedHits,
          top_k: effectiveParams.top_k,
          enabled: effectiveParams.rerank_enabled,
          ...(options.model_fetch_impl ? { fetch_impl: options.model_fetch_impl } : {}),
        });

        const wsNameMap = new Map(config.workspaces.map((ws) => [ws.id, ws.name]));
        const sanitizedHits = rerankOut.hits.map((ev) => {
          const clean = sanitizeEvidenceForAdmin(ev);
          const wsId = clean.locator.workspace_id ?? "";
          const pt = wsId ? knowledgeOrg.findPartitionByWorkspace(wsId) : undefined;
          return {
            ...clean,
            ...(pt ? { partition_name: pt.name, partition_id: pt.id } : {}),
            ...(wsId && wsNameMap.has(wsId) ? { workspace_name: wsNameMap.get(wsId) } : {}),
          };
        });

        sendJson(res, 200, {
          query: rawQuery,
          scope_label: scopeLabel,
          effective_params: effectiveParams,
          hits: sanitizedHits,
          diagnostics: searchRes.diagnostics ?? {
            effective_mode: effectiveParams.search_mode,
            lexical_hits: sanitizedHits.length,
            vector_hits: 0,
            vector_available: false,
            elapsed_ms: Math.max(0, now() - started),
          },
          rerank: rerankOut.status,
          elapsed_ms: Math.max(0, now() - started),
        });
      } catch (err) {
        sendFailure(res, 502, "RECALL_TEST_FAILED", {
          detail: err instanceof Error ? err.message : "召回测试检索失败",
        });
      }
      return;
    }

    sendFailure(res, 404, "NOT_FOUND");
  }

  function publicAccessEnabled(): boolean {
    return !isDesktopHost && runtime.plugin_host.isEnabled("blog-public");
  }

  function currentMcpBaseScopes(): string[] {
    return config.mcp.allowed_scopes.length > 0
      ? [...config.mcp.allowed_scopes]
      : [...PUBLIC_GUEST_SCOPES];
  }

  function authenticateInterop(req: IncomingMessage): McpHttpAuthContext | null {
    const auth = authenticateOwner(req, false);
    const hasExplicitOwnerToken = Boolean(ownerToken) && env.SAVALET_LOCAL_EPHEMERAL_TOKEN !== "1";
    // Explicit credentials win. Never promote a request because it came from
    // a local proxy or from a browser using a non-loopback Host.
    const automatic = deployment.mode === "local" && config.local_admin.enabled &&
      !hasExplicitOwnerToken && req.headers.authorization === undefined && isDirectLoopback(req) &&
      !hasForwardedHeaders(req) && !req.headers["x-forwarded-host"] && !req.headers["x-forwarded-proto"] &&
      /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(req.headers.host ?? "") &&
      isSameOriginStateChange(req);
    if (req.headers.authorization !== undefined && auth.method !== "bearer_token") return null;
    if (auth.method === "session_cookie" && !isSameOriginStateChange(req)) return null;
    if (automatic || (auth.authenticated && config.local_admin.enabled)) {
      return {
        role: "owner",
        user_id: OWNER_USER_ID,
        allowed_scopes: currentMcpBaseScopes(),
      };
    }
    if (!publicAccessEnabled()) return null;
    return {
      role: "guest",
      user_id: `guest_${hashClientKey(clientIp(req))}`,
      allowed_scopes: [...PUBLIC_GUEST_SCOPES],
    };
  }

  const mcpHttpHandler = createMcpHttpHandler({
    get profile_embedding() { return profileEmbeddingEndpoint(modelRegistry.getActiveEmbeddingTarget()); },
    preferenceReview: (client: string) => deployment.mode === "local" ? agentLearning?.preferenceReview(client) : undefined,
    get retrieval() { return ragSettings.resolveRetrieval(); },
    ipc: options.ipc,
    ...(services.profile_user ? { profile_user: services.profile_user } : {}),
    annotations: annotationStore,
    sqlite_path: resolvedSqlitePath,
    outline_resolver: (params, signal) =>
      outlineService.getOutline(params, {
        signal,
        use_llm: ragSettings.getPublicSnapshot().retrieval.outline_llm_summary_enabled,
      }),
    auto_approve_annotations: () =>
      deployment.mode === "local" &&
      harnessSettings.getSnapshot().safety.auto_approve_local_agent_annotations === true,
    allowed_scopes: currentMcpBaseScopes,
    audit: activeAudit,
    now,
    authenticate: authenticateInterop,
    on_telemetry: (record) => {
      telemetryStore.record(record);
    },
  });

  const contextBriefHttpHandler = createContextBriefHttpHandler({
    get profile_embedding() { return profileEmbeddingEndpoint(modelRegistry.getActiveEmbeddingTarget()); },
    preferenceReview: (client: string) => deployment.mode === "local" ? agentLearning?.preferenceReview(client) : undefined,
    get retrieval() { return ragSettings.resolveRetrieval(); },
    ipc: options.ipc,
    ...(services.profile_user ? { profile_user: services.profile_user } : {}),
    annotations: annotationStore,
    sqlite_path: resolvedSqlitePath,
    allowed_scopes: currentMcpBaseScopes,
    audit: activeAudit,
    now,
    authenticate: authenticateInterop,
    on_telemetry: (record) => {
      telemetryStore.record(record);
    },
  });

  function checkGuestInteropRateLimit(req: IncomingMessage, res: ServerResponse): boolean {
    if (authenticateInterop(req)?.role === "owner") return true;
    const ip = clientIp(req);
    const limit = rateLimiter.check(ip, now());
    if (limit.allowed) return true;
    sendFailure(
      res,
      429,
      "RATE_LIMITED",
      { retry_after_ms: limit.retry_after_ms },
      { "Retry-After": String(Math.ceil(limit.retry_after_ms / 1000)) },
    );
    return false;
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const startedAt = now();
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    if (path.startsWith("/api/") && path !== "/api/admin/logs") {
      res.once("finish", () => {
        const status = res.statusCode;
        const durationMs = Math.max(0, now() - startedAt);
        if (status >= 500) {
          emitLog("error", "http_error", `${method} ${path} -> ${status}`, {
            method,
            path,
            status,
            duration_ms: durationMs,
          });
        } else if (status >= 400) {
          emitLog("warn", "http_client_error", `${method} ${path} -> ${status}`, {
            method,
            path,
            status,
            duration_ms: durationMs,
          });
        } else if (method !== "GET" && method !== "HEAD") {
          emitLog("info", "http_mutation", `${method} ${path} -> ${status}`, {
            method,
            path,
            status,
            duration_ms: durationMs,
          });
        }
      });
    }
    if (!path.startsWith("/")) {
      sendFailure(res, 404, "NOT_FOUND");
      return;
    }

    if (path === "/health" || path === "/api/health") {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      await handleHealth(res, path === "/health");
      return;
    }

    if (path === "/mcp" || path === "/mcp/") {
      if (!checkGuestInteropRateLimit(req, res)) return;
      await mcpHttpHandler(req, res);
      return;
    }

    if (path === "/api/context/brief" || path === "/api/context/brief/") {
      if (!checkGuestInteropRateLimit(req, res)) return;
      await contextBriefHttpHandler(req, res);
      return;
    }

    if (path === "/api/chat") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      await handleChat(req, res, false);
      return;
    }

    if (path === "/api/chat/stream" || path === "/api/public/chat/stream") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      await handleChat(req, res, true, path === "/api/public/chat/stream");
      return;
    }

    if ((path === "/api/atlas" || path === "/api/atlas/document" || path === "/atlas" || path === "/atlas/") &&
        !publicAccessEnabled()) return sendFailure(res, 404, "NOT_FOUND");

    if (path === "/api/atlas") {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      if (!rateLimiter.check(hashClientKey(clientIp(req)), now()).allowed) {
        sendFailure(res, 429, "RATE_LIMITED");
        return;
      }
      const rawMode = (url.searchParams.get("mode") ?? "semantic").trim();
      const mode: AtlasViewMode = rawMode === "structure" ? "structure" : "semantic";
      try {
        const atlas = await knowledgeAtlas.getPublicAtlas({ mode });
        sendJson(res, 200, { atlas });
      } catch {
        sendFailure(res, 502, "ATLAS_UNAVAILABLE");
      }
      return;
    }

    if (path === "/api/atlas/document") {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      if (!rateLimiter.check(hashClientKey(clientIp(req)), now()).allowed) {
        sendFailure(res, 429, "RATE_LIMITED");
        return;
      }
      const docId = (url.searchParams.get("doc_id") ?? "").trim();
      if (docId.length === 0 || docId.length > 256) {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      const startRaw = Number(url.searchParams.get("start_line") ?? "1");
      const endRaw = Number(url.searchParams.get("end_line") ?? "140");
      const startLine = Number.isFinite(startRaw) ? Math.max(1, Math.floor(startRaw)) : 1;
      const endLine = Number.isFinite(endRaw)
        ? Math.min(startLine + 240, Math.max(startLine, Math.floor(endRaw)))
        : startLine + 139;
      try {
        const slice = await options.ipc.sliceDocument({
          visible_scopes: [...PUBLIC_GUEST_SCOPES],
          doc_id: docId,
          start_line: startLine,
          end_line: endLine,
        });
        if (!slice.evidence || slice.evidence.visibility !== "blog-public") {
          sendFailure(res, 404, "DOCUMENT_UNAVAILABLE");
          return;
        }
        sendJson(res, 200, {
          evidence: sanitizeEvidenceForAdmin(slice.evidence),
          truncated: slice.truncated === true,
          ...(typeof slice.next_cursor === "string" ? { next_cursor: slice.next_cursor } : {}),
        });
      } catch {
        sendFailure(res, 404, "DOCUMENT_UNAVAILABLE");
      }
      return;
    }

    if (path.startsWith("/api/auth/")) {
      await handleAuth(req, res, url);
      return;
    }

    if (path.startsWith("/api/admin/")) {
      await handleAdmin(req, res, url);
      return;
    }

    if (path.startsWith("/api/")) {
      sendFailure(res, 404, "NOT_FOUND");
      return;
    }

    if (config.web_console.enabled) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        return sendMethodNotAllowed(res, "GET, HEAD");
      }
      const assetPath = path === "/atlas" || path === "/atlas/" ? "/" : path;
      const asset = getWebConsoleAsset(assetPath);
      if (!asset) {
        sendFailure(res, 404, "NOT_FOUND");
        return;
      }
      const body = Buffer.from(asset.body, "utf8");
      // Tauri uses this local scheme for native title bar gestures in the Mac webview.
      const windowIpc = isDesktopHost && platform() === "darwin" && path === "/" ? " ipc://localhost" : "";
      res.writeHead(
        200,
        securityHeaders({
          "Content-Type": asset.content_type,
          "Content-Length": String(body.length),
          "Cache-Control":
            assetPath === "/" || assetPath === "/index.html" || assetPath === "/app.js"
              ? "no-store"
              : "public, max-age=300",
          "Content-Security-Policy":
            `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'${windowIpc}; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
        }),
      );
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }

    sendFailure(res, 404, "NOT_FOUND");
  }

  let inFlightRoutes = 0;
  const server = createServer((req, res) => {
    inFlightRoutes++;
    route(req, res).catch((error) => {
      if (error instanceof SettingsFileChanged ||
          (error instanceof ModelRegistryError && error.code === "SETUP_STORAGE_CHANGED")) {
        if (!res.headersSent) sendFailure(res, 409, "SETUP_STORAGE_CHANGED", { detail: "配置文件已变化，请重启后重新检查。" });
        else if (!res.writableEnded) res.end();
        return;
      }
      if (error instanceof SessionStateUnavailable) {
        emitLog("error", "session_state_unavailable", "无法核对或保存会话状态");
        if (!res.headersSent) sendFailure(res, 500, "INTERNAL_ERROR", { detail: "无法核对或保存会话状态，请检查本机数据目录后重试。" });
        else if (!res.writableEnded) res.end();
        return;
      }
      emitLog(
        "error",
        "unhandled_route_error",
        error instanceof Error ? error.message : "未捕获的路由异常",
        { path: req.url ?? "/" },
      );
      if (!res.headersSent) {
        sendFailure(res, 500, "INTERNAL_ERROR");
      } else if (!res.writableEnded) {
        res.end();
      }
    }).finally(() => { inFlightRoutes--; });
  });
  server.requestTimeout = 180_000;
  server.headersTimeout = 20_000;
  const closeTerminalStreams = isDesktopHost && desktopBridge
    ? attachTerminalStreams(server, desktopBridge, req => {
        try {
          return !serverClosed && isDirectLoopback(req) && !hasProxyHeaders(req) && config.local_admin.enabled &&
            authenticateOwner(req).authenticated && runtime.plugin_host.isEnabled(HARNESS_DOCK_PLUGIN_ID);
        } catch { return false; }
      })
    : undefined;

  let closing: Promise<void> | undefined;
  const instance: SavaletServer = {
    historyChanged: id => agentLearning?.notify(id),
    canSleep: () => !mobile.running() && inFlightRoutes === 0 && !toolVectors.pending && !approvalRegistry.hasPending() && !agentBridge.hasPending() && !agentLearning?.blocksSleep &&
      !profileSyncInFlight && profileJobs.size === 0 && !discovery?.isBusy() && !offline?.isBusy(),
    server,
    config,
    runtime,
    rate_limiter: rateLimiter,
    savalet_logger: savaletLogger,
    get url() {
      return serverUrl;
    },
    async listen(port = config.server.port, host = config.server.host): Promise<AddressInfo> {
      const address = await listenHttp(server, port, host);
      serverUrl = `http://${address.address.includes(":") ? `[${address.address}]` : address.address}:${address.port}`;
      emitLog("info", "server_listening", `HTTP 服务已监听 ${serverUrl}`, {
        url: serverUrl,
        deployment_mode: deployment.mode,
        local_admin: config.local_admin.enabled,
        workspaces_count: config.workspaces.length,
        plugins: runtime.plugin_host.list().map((plugin) => ({
          id: plugin.id,
          enabled: plugin.enabled,
        })),
      });
      scheduleAutoProfileSync();
      if (!agentLearning) options.history_host?.([]);
      agentLearning?.start();
      discovery?.start();
      void mobile.resume();
      return address;
    },
    close(): Promise<void> {
      if (closing) return closing;
      serverClosed = true;
      mobile.stop();
      attachmentStore.clear();
      const stoppedCatalog = toolVectors.close();
      const stoppedAgents = agentBridge.close();
      closeTerminalStreams?.();
      discovery?.close();
      const closedTranslation = offline?.close();
      stopProfileLearning();
      agentLearning?.close();
      knowledgeAtlas.dispose();
      ollamaManager?.close();
      if (ownedAnnotationStore) {
        try {
          annotationStore.close();
        } catch {
          // ignore
        }
      }
      closing = new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
        server.closeAllConnections?.();
      }).then(async () => {
        serverUrl = null;
        sessionStore.flushIndex();
        await closedTranslation;
        await stoppedAgents;
        await stoppedCatalog;
        await drainProfileJobs();
      });
      return closing;
    },
  };
  return instance;
}

function writeSseEvent(res: ServerResponse, event: string, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
}

function startSse(res: ServerResponse): void {
  if (res.headersSent) return;
  res.setTimeout?.(0);
  res.writeHead(
    200,
    securityHeaders({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    }),
  );
  res.write("retry: 3000\n\n");
}

function splitChunks(text: string, size: number): string[] {
  if (typeof text !== "string" || text.length === 0) return [];
  const characters = Array.from(text);
  const chunks: string[] = [];
  for (let index = 0; index < characters.length; index += size) {
    chunks.push(characters.slice(index, index + size).join(""));
  }
  return chunks;
}
