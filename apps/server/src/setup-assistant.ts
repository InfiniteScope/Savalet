import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { arch, platform, totalmem } from "node:os";
import { join } from "node:path";
import type { HarnessSettingsStore } from "./harness-settings.ts";
import type { RagSettingsStore } from "./rag-settings.ts";
import type { ModelRegistryStore } from "./model-registry.ts";
import { OLLAMA_MODELS, type OllamaManager } from "./ollama-manager.ts";
import { isLoopbackUrl } from "./rerank.ts";

interface Device {
  memory_mib: number;
  vram_mib: number | null;
  unified: boolean;
}

export function recommendChat(device: Device) {
  const { memory_mib: ram, vram_mib: gpu, unified } = device;
  if (ram >= 14 * 1024 && (unified || (gpu ?? 0) >= 6000)) return "qwen3.5:4b";
  if (ram >= 11 * 1024 || (ram >= 7500 && (unified || (gpu ?? 0) >= 3900))) return "qwen3.5:2b";
  return "qwen3.5:0.8b";
}

// Run once when the owner opens Setup. Never search the workspace or the user's PATH.
async function deviceInfo(): Promise<Device> {
  const unified = platform() === "darwin" && arch() === "arm64";
  const binary = platform() === "win32" && process.env.SystemRoot
    ? join(process.env.SystemRoot, "System32", "nvidia-smi.exe")
    : platform() === "linux" ? "/usr/bin/nvidia-smi" : null;
  const vram_mib = binary ? await new Promise<number | null>(resolve => {
    execFile(binary, ["--query-gpu=memory.total", "--format=csv,noheader,nounits"],
      { timeout: 1500, maxBuffer: 4096, windowsHide: true, encoding: "utf8" }, (error, output) => {
        const values = error ? [] : output.trim().split(/\r?\n/).map(Number).filter(n => Number.isInteger(n) && n > 0);
        resolve(values.length ? Math.max(...values) : null);
      });
  }) : null;
  return { memory_mib: Math.round(totalmem() / 1048576), vram_mib, unified };
}

export class SetupError extends Error {}

interface SetupDeps {
  registry: ModelRegistryStore;
  rag: RagSettingsStore;
  harness: HarnessSettingsStore;
  ollama: Pick<OllamaManager, "baseUrl" | "getStatus">;
  textOnlyCore?: boolean;
  usage: () => { input_tokens: number; output_tokens: number; requests: number } | undefined;
  now: () => number;
}

export function createSetupAssistant({ registry, rag, harness, ollama, usage, now, textOnlyCore = false }: SetupDeps) {
  let device: Promise<Device> | undefined;
  let undo: { expires: number; revision: string; rollback: () => void } | undefined;
  const snapshot = () => ({
    registry: registry.getSnapshot(), harness: harness.getSnapshot(), rag: rag.getPublicSnapshot(),
  });
  function revision() {
    const state = snapshot();
    return createHash("sha256").update(JSON.stringify([state.registry, state.harness.orchestration,
      state.rag.retrieval])).digest("hex");
  }
  function check(expected: unknown) {
    if (revision() !== expected) throw new SetupError("SETUP_CHANGED");
    // A second server can modify files without changing this instance's
    // in-memory revision. Check all stores before any probe, commit or undo.
    checkStorage();
  }
  function checkStorage() {
    if ([registry, harness, rag].some(store => store.isStorageCurrent?.() === false)) {
      throw new SetupError("SETUP_STORAGE_CHANGED");
    }
  }
  function primary() {
    const { routing, llm_models } = registry.getSnapshot();
    const id = routing.smart_routing_enabled ? routing.main_model_id : routing.default_model_id;
    return llm_models.find(m => m.id === id && m.verified);
  }
  async function inspect(local = true) {
    // A hosted plan never starts, queries or requires a local inference engine.
    const [hardware, runtime] = local ? await Promise.all([device ??= deviceInfo(), ollama.getStatus()]) :
      [undefined, undefined] as const;
    const used = usage();
    const current = revision();
    if (undo && (now() >= undo.expires || undo.revision !== current)) undo = undefined;
    const main = primary();
    return {
      ...(hardware && { hardware, runtime, recommended: recommendChat(hardware), text_only_core: textOnlyCore }),
      revision: current, can_undo: !!undo,
      remote_ids: registry.getSnapshot().llm_models.filter(m => m.verified && !isLoopbackUrl(m.base_url)).map(m => m.id),
      ...(main && { main_id: main.id }),
      ...(used && { review_usage: { tokens: used.input_tokens + used.output_tokens, requests: used.requests } }),
      ...snapshot(),
    };
  }
  async function apply(input: Record<string, unknown>, authorized: () => boolean) {
    check(input.revision);
    if (input.action === "undo") {
      if (!undo || undo.revision !== input.revision || now() >= undo.expires) throw new SetupError("SETUP_EXPIRED");
      if (!authorized()) throw new SetupError("SETUP_CHANGED");
      undo.rollback();
      undo = undefined;
      return snapshot();
    }
    if (input.action === "apply" && input.mode === "api") {
      if (!authorized()) throw new SetupError("SETUP_CHANGED");
      const before = snapshot();
      const ids = before.registry.llm_models.filter(m => m.verified && !isLoopbackUrl(m.base_url)).map(m => m.id);
      const fast = input.fast_id;
      const main = input.main_id;
      if (typeof fast !== "string" || typeof main !== "string" || !ids.includes(fast) || !ids.includes(main)
        || typeof input.background !== "boolean") throw new SetupError("INVALID_PARAMS");
      const change = registry.applyLocalSetup(undefined, undefined, {
        smart_routing_enabled: true, fast_model_id: fast, main_model_id: main, default_model_id: fast,
        ...(input.background && { preference_model_id: fast, summary_model_id: fast, translation_model_id: fast }),
      });
      return commit(before, change, false);
    }
    const chat = OLLAMA_MODELS.find(m => m.kind === "chat" && m.name === input.chat);
    const vector = OLLAMA_MODELS.find(m => m.kind === "embedding");
    if (input.action !== "apply" || !chat || !vector || vector.kind !== "embedding" ||
        (input.mode !== "local" && input.mode !== "balanced")) throw new SetupError("INVALID_PARAMS");
    if (input.include_embedding !== undefined && typeof input.include_embedding !== "boolean")
      throw new SetupError("INVALID_PARAMS");
    const updateSearch = input.include_embedding !== false;
    if (textOnlyCore && updateSearch) throw new SetupError("CORE_REQUIRES_BRIDGE");
    const main = primary();
    if (input.mode === "balanced" && (!main || main.id !== input.main_id)) throw new SetupError("SETUP_CHANGED");
    const runtime = await ollama.getStatus();
    check(input.revision);
    if (!authorized()) throw new SetupError("SETUP_CHANGED");
    if (runtime.service !== "ready" || !(updateSearch ? [chat, vector] : [chat]).every(item =>
      runtime.models.some(m => m.installed && m.name === item.name))) throw new SetupError("SETUP_NOT_READY");
    const provider = { protocol: "openai" as const, base_url: ollama.baseUrl + "/v1", provider_name: "Ollama" };
    const llm = { ...provider, model_id: chat.name, capabilities: { tools: true, reasoning: true, vision: true } };
    const embedding = { ...provider, model_id: vector.name, dimensions: vector.dimensions };
    // The browser never supplies endpoints, credentials or proof of a successful probe.
    const chatTest = await registry.testLlm(llm, { local_keyless: true });
    if (!chatTest.ok || !chatTest.test_token) throw new SetupError("SETUP_CHAT_FAILED");
    check(input.revision);
    if (!authorized()) throw new SetupError("SETUP_CHANGED");
    const vectorTest = updateSearch ? await registry.testEmbedding(embedding, { local_keyless: true }) : null;
    if (updateSearch && (!vectorTest?.ok || vectorTest.dimensions !== vector.dimensions || !vectorTest.test_token))
      throw new SetupError("SETUP_EMBEDDING_FAILED");
    check(input.revision);
    if (!authorized()) throw new SetupError("SETUP_CHANGED");
    const before = snapshot();
    const mainId = input.mode === "balanced" ? main!.id : "$chat";
    const change = registry.applyLocalSetup({ ...llm, test_token: chatTest.test_token },
      vectorTest?.test_token ? { ...embedding, test_token: vectorTest.test_token } : undefined, {
        smart_routing_enabled: true, fast_model_id: "$chat", default_model_id: "$chat", main_model_id: mainId,
        preference_model_id: "$chat", summary_model_id: "$chat", translation_model_id: "$chat",
      });
    return commit(before, change, updateSearch);
  }
  function commit(before: ReturnType<typeof snapshot>, change: { rollback: () => void }, updateSearch: boolean) {
    // No await between writes. Undo only our fields. Never restore old access grants or overwrite new edits.
    const { max_agent_steps, step_timeout_sec } = before.harness.orchestration;
    const { preference_embedding_enabled, search_mode } = before.rag.retrieval;
    let harnessSaved = false;
    let ragSaved = false;
    function rollback(compensating = false) {
      let failed = false;
      try { change.rollback(); } catch {
        // A user undo that could not even revert the registry should not
        // touch the other stores. A partial save still needs compensation.
        if (!compensating) {
          checkStorage();
          throw new SetupError("SETUP_ROLLBACK_FAILED");
        }
        failed = true;
      }
      for (const revert of [
        () => harnessSaved && harness.update({ orchestration: { max_agent_steps, step_timeout_sec } }),
        () => ragSaved && rag.update({ retrieval: { preference_embedding_enabled, search_mode } }),
      ]) {
        try { revert(); } catch { failed = true; }
      }
      if (failed) throw new SetupError("SETUP_ROLLBACK_FAILED");
    }
    try {
      harness.update({ orchestration: { max_agent_steps: 0, step_timeout_sec: Math.max(120, step_timeout_sec) } });
      harnessSaved = true;
      if (updateSearch) {
        rag.update({ retrieval: { preference_embedding_enabled: true, search_mode: "hybrid" } });
        ragSaved = true;
      }
      undo = { revision: revision(), rollback, expires: now() + 10 * 60_000 };
      return snapshot();
    } catch {
      rollback(true);
      checkStorage();
      throw new SetupError("SETUP_SAVE_FAILED");
    }
  }
  return { inspect, apply };
}
