import { ApiError, manageOllama, saveSetup, type LocalModels, type SetupPreview } from "./api.ts";

// Don't replace a chosen search mode or a user's existing vector space just
// because they want to run a chat model locally.
export function suggestLocalIndex(preview: SetupPreview) {
  const { embedding } = preview.registry;
  const { search_mode, preference_embedding_enabled } = preview.rag.retrieval;
  return !preview.text_only_core && search_mode === "hybrid" && preference_embedding_enabled !== false &&
    embedding.source === "env_default" && (embedding.protocol === "local_hash" || embedding.protocol === "disabled");
}

export function setupPlan(preview: SetupPreview, selected: string, useVectors = true) {
  const models = preview.runtime?.models ?? [];
  const chat = models.find(m => m.kind === "chat" && m.name === selected)
    ?? models.find(m => m.name === preview.recommended && m.kind === "chat");
  const vector = models.find(m => m.kind === "embedding");
  if (!chat || !vector) throw new Error("INVALID_PARAMS");
  const includeEmbedding = useVectors && !preview.text_only_core;
  const downloads = includeEmbedding ? [chat, vector] : [chat];
  const bytes = downloads.reduce((sum, item) => sum + (item.installed ? 0 : item.download_bytes), 0);
  return { chat, vector, bytes, downloads, includeEmbedding };
}

export function usageWarning(usage: SetupPreview["review_usage"]) {
  return usage && (usage.tokens >= 100_000 || (usage.requests >= 5 && usage.tokens / usage.requests >= 8_000));
}

export function setupError(error: unknown, en: boolean) {
  const code = error instanceof ApiError ? error.code : error instanceof Error ? error.message : "";
  const messages: Record<string, [string, string]> = {
    SETUP_STORAGE_CHANGED: ["配置文件已在其他位置更改，请重启当前 Savalet 再确认。", "Settings changed outside this instance. Restart Savalet and review them again."],
    SETUP_CHANGED: ["配置已变化，请刷新核对后再应用。", "Settings changed. Refresh and review the plan."],
    CORE_REQUIRES_BRIDGE: ["独立核心只能保留关键词或本地哈希，请用完整模式配置向量。", "Start the full app for embeddings. The standalone core supports keywords and local hashing."],
    SETUP_EXPIRED: ["撤销已失效，请刷新后手动调整。", "Undo expired. Refresh to review current settings."],
    SETUP_NOT_READY: ["缺少本地模型，请重新检查。", "A model is missing. Check again."],
    SETUP_CHAT_FAILED: ["对话测试失败，请检查可用内存，或换较小的模型。", "Chat test failed. Check available memory or try a smaller model."],
    SETUP_EMBEDDING_FAILED: ["向量测试失败，请检查向量模型。", "Embedding test failed. Check the embedding model."],
    SETUP_SAVE_FAILED: ["写入失败，已恢复原设置。请检查磁盘权限。", "Save failed. Previous settings restored. Check disk permissions."],
    SETUP_ROLLBACK_FAILED: ["恢复不完整，请重新检查模型和编排设置。", "Restore incomplete. Check models and orchestration."],
    OLLAMA_BUSY: ["有其他操作正在进行，请稍后重新检查。", "Another action is running. Check again shortly."],
    OLLAMA_START_FAILED: ["未能启动，请手动打开 Ollama 后重试。", "Start Ollama manually and retry."],
    OLLAMA_PULL_FAILED: ["下载中断，请检查网络后重试。", "Download interrupted. Check your connection and retry."],
    OLLAMA_LOAD_FAILED: ["加载失败，请检查可用内存或选择较小的模型。", "Load failed. Check memory or try a smaller model."],
    OLLAMA_NO_SPACE: ["磁盘空间不足。", "Insufficient disk space."],
    OLLAMA_UPDATE_REQUIRED: ["请升级 Ollama 后重试。", "Update Ollama and retry."],
    OLLAMA_TIMEOUT: ["本地服务超时，请检查后重试。", "Local service timed out. Check it and retry."],
    LOCAL_ONLY: ["请在本机桌面端打开。", "Open Setup on this computer."],
    AUTH_REQUIRED: ["登录已失效，请重新打开设置。", "Session expired. Reopen Settings."],
  };
  return messages[code]?.[en ? 1 : 0] ?? (en ? "Unable to confirm. Check again before retrying." : "暂时无法确认结果，请重新检查后再试。");
}

// Follow only the job started by this click. A competing tab cannot silently approve the next step.
export async function runLocalJob(signal: AbortSignal, action: NonNullable<Parameters<typeof manageOllama>[1]>,
  update: (value: LocalModels) => void, existing?: LocalModels) {
  let next = existing ?? await manageOllama(signal, action);
  const id = next.job?.id;
  if (!id) throw new Error("OLLAMA_UNAVAILABLE");
  update(next);
  while (next.job?.state === "running") {
    await new Promise(resolve => setTimeout(resolve, 950));
    signal.throwIfAborted();
    next = await manageOllama(signal);
    if (next.job?.id !== id) throw new Error("OLLAMA_BUSY");
    update(next);
  }
  if (next.job?.state !== "succeeded") throw new Error(next.job?.error ?? next.job?.state);
  return next;
}

export async function runSetup(signal: AbortSignal, preview: SetupPreview, selected: string,
  balanced: boolean, useVectors: boolean, update: (value: LocalModels) => void, testing: () => void) {
  let runtime = preview.runtime;
  if (!runtime) throw new Error("SETUP_NOT_READY");
  if (runtime.service === "stopped") runtime = await runLocalJob(signal, { action: "start" }, update);
  if (runtime.service !== "ready") throw new Error("OLLAMA_START_FAILED");
  const { chat, downloads, includeEmbedding } = setupPlan(preview, selected, useVectors);
  for (const item of downloads) {
    if (!runtime.models.some(m => m.name === item.name && m.installed)) {
      runtime = await runLocalJob(signal, { action: "pull", model: item.name }, update);
    }
    if (!runtime.models.some(m => m.name === item.name && m.loaded)) {
      runtime = await runLocalJob(signal, { action: "load", model: item.name }, update);
    }
  }
  signal.throwIfAborted();
  testing();
  return saveSetup(signal, {
    action: "apply", revision: preview.revision, chat: chat.name, include_embedding: includeEmbedding,
    mode: balanced ? "balanced" : "local", ...(balanced && preview.main_id && { main_id: preview.main_id }),
  });
}
