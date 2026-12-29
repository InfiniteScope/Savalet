import { randomUUID } from "node:crypto";
import { Agent, request } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { localOllama } from "./ollama-process.ts";

// Approximate llama.cpp download sizes, not memory requirements. Other
// backends can resolve the same tag to different files.
export const OLLAMA_MODELS = [
  { name: "qwen3.5:4b", kind: "chat", download_bytes: 3_300_000_000 },
  { name: "qwen3.5:2b", kind: "chat", download_bytes: 2_700_000_000 },
  { name: "qwen3.5:0.8b", kind: "chat", download_bytes: 1_300_000_000 },
  { name: "qwen3-embedding:0.6b", kind: "embedding", download_bytes: 639_000_000, dimensions: 1024 },
] as const;

type Spec = typeof OLLAMA_MODELS[number];
type ModelStatus = Spec & { installed: boolean; loaded: boolean; size_bytes?: number };
type JobError = "OLLAMA_NOT_FOUND" | "OLLAMA_UNAVAILABLE" | "OLLAMA_START_FAILED"
  | "OLLAMA_MODEL_MISSING" | "OLLAMA_PULL_FAILED" | "OLLAMA_LOAD_FAILED"
  | "OLLAMA_TIMEOUT" | "OLLAMA_NO_SPACE" | "OLLAMA_UPDATE_REQUIRED";

export interface OllamaJob {
  id: string;
  action: "start" | "pull" | "load";
  model?: string;
  state: "running" | "succeeded" | "failed" | "cancelled";
  phase: "starting" | "pulling" | "verifying" | "loading" | "done";
  completed?: number;
  total?: number;
  error?: JobError;
}

export interface OllamaStatus {
  service: "ready" | "stopped" | "not_found" | "unavailable";
  version?: string;
  models: ModelStatus[];
  job?: OllamaJob;
}

export class OllamaRequestError extends Error {
  readonly status: number;
  constructor(code: "OLLAMA_BUSY" | "INVALID_PARAMS" | "OLLAMA_UNAVAILABLE") {
    super(code);
    this.status = code === "OLLAMA_BUSY" ? 409 : code === "INVALID_PARAMS" ? 400 : 503;
  }
}

class JobFailure extends Error {
  readonly code: JobError;
  constructor(code: JobError) {
    super(code);
    this.code = code;
  }
}

function checkError(row: Record<string, unknown>) {
  if (!Object.hasOwn(row, "error")) return;
  const error = typeof row.error === "string" ? row.error : "";
  if (/no space left|disk full|not enough space|insufficient disk space/i.test(error)) {
    throw new JobFailure("OLLAMA_NO_SPACE");
  }
  if (/newer version|update ollama|upgrade ollama|ollama version .* required/i.test(error)) {
    throw new JobFailure("OLLAMA_UPDATE_REQUIRED");
  }
  // Never return untrusted daemon text, local paths, digests or registry URLs.
  throw new Error("Ollama rejected request");
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parse(text: string) {
  const value: unknown = JSON.parse(text);
  if (!object(value)) throw new Error("invalid response");
  checkError(value);
  return value;
}

function positiveBytes(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

function empty(service: OllamaStatus["service"]): OllamaStatus {
  return { service, models: OLLAMA_MODELS.map(spec => ({ ...spec, installed: false, loaded: false })) };
}

function models(response: Record<string, unknown>) {
  if (!Array.isArray(response.models)) throw new Error("invalid model list");
  const result = new Map<string, number>();
  for (const row of response.models) {
    if (!object(row)) throw new Error("invalid model");
    const id = row.name ?? row.model;
    if (typeof id !== "string" || !id) throw new Error("invalid name");
    const name = id.toLowerCase().replace(/^(?:registry\.ollama\.ai\/)?library\//, "");
    if (!OLLAMA_MODELS.some(spec => name === spec.name)) continue;
    // Never replace or preload a cloud alias shadowing an allowed local tag.
    if (row.remote_model || row.remote_host || result.has(name)) throw new Error("conflicting model");
    result.set(name, positiveBytes(row.size) ? row.size : 0);
  }
  return result;
}

function progress(job: OllamaJob) {
  // Ollama reports per-layer cumulative counts. Repeated notifications
  // (including resumed layers) are not additional downloaded bytes.
  const layers = new Map<string, { total: number; completed: number }>();
  let success = false;
  return {
    receive(line: string) {
      const row = parse(line);
      if (typeof row.status !== "string" || success) throw new Error("invalid progress");
      if (row.status === "success") success = true;
      if (success || /verifying|writing manifest|removing unused/i.test(row.status)) job.phase = "verifying";
      if (typeof row.digest !== "string" || row.digest.length > 128 || !positiveBytes(row.total) || !row.total) return;
      const prior = layers.get(row.digest);
      if (!prior && layers.size >= 1024) throw new Error("too many layers");
      const total = Math.max(prior?.total ?? 0, row.total);
      const completed = Math.min(total, Math.max(prior?.completed ?? 0, positiveBytes(row.completed) ? row.completed : 0));
      job.total = (job.total ?? 0) + (total - (prior?.total ?? 0));
      job.completed = (job.completed ?? 0) + (completed - (prior?.completed ?? 0));
      if (!positiveBytes(job.total)) throw new Error("invalid size");
      layers.set(row.digest, { total, completed });
    },
    complete() {
      if (!success) throw new Error("incomplete stream");
    },
  };
}

type NativePath = "/api/version" | "/api/tags" | "/api/ps" | "/api/pull" | "/api/generate" | "/api/embed";
type LocalProgram = () => Promise<(() => Promise<void>) | undefined>;
interface Options {
  /** Test-only transport seam. No URL, executable or port is read from HTTP, config or the environment. */
  testPort?: number;
  testProgram?: LocalProgram;
  testTimeoutMs?: number;
}

export class OllamaManager {
  readonly baseUrl: string;
  readonly #port: number;
  readonly #program: LocalProgram;
  readonly #agent = new Agent({ keepAlive: false, maxSockets: 8 });
  readonly #closed = new AbortController();
  readonly #testTimeoutMs?: number;
  #job?: OllamaJob;
  #active?: AbortController;
  #probe?: Promise<OllamaStatus>;

  constructor(options: Options = {}) {
    const test = options.testPort !== undefined;
    this.#port = options.testPort ?? 11434;
    if (!Number.isInteger(this.#port) || this.#port <= 0 || this.#port > 65535) throw new RangeError("invalid port");
    this.baseUrl = "http://127.0.0.1:" + this.#port;
    this.#program = test ? options.testProgram ?? (async () => undefined) : localOllama;
    this.#testTimeoutMs = test ? options.testTimeoutMs : undefined;
  }

  // This private agent has no proxy configuration. No redirects, cookies,
  // browser headers, arbitrary hosts, body forwarding or API keys.
  async #api(path: NativePath, signal: AbortSignal, body?: object, onLine?: (line: string) => void) {
    const data = body && Buffer.from(JSON.stringify(body));
    const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      const req = request({
        agent: this.#agent, hostname: "127.0.0.1", port: this.#port, path, signal,
        method: data ? "POST" : "GET", maxHeaderSize: 16_384,
        headers: data ? { "Content-Type": "application/json", "Content-Length": data.length } : {},
      }, resolve);
      req.on("error", reject);
      if (onLine) req.setTimeout(this.#testTimeoutMs ?? 120_000, () => req.destroy(new JobFailure("OLLAMA_TIMEOUT")));
      req.end(data);
    });
    const ok = response.statusCode === 200;
    const stream = ok && onLine;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let text = "";
    // Enforce bounded memory even for a malformed peer listening on this port.
    const max = path === "/api/tags" || path === "/api/ps" ? 8 * 1024 * 1024 : 64 * 1024;
    for await (const chunk of response) {
      text += decoder.decode(chunk, { stream: true });
      if (stream) {
        let end;
        while ((end = text.indexOf("\n")) >= 0) {
          if (end > max) throw new Error("line too large");
          const line = text.slice(0, end).trim();
          text = text.slice(end + 1);
          if (line) stream(line);
        }
      }
      if (text.length > max) throw new Error("response too large");
    }
    text = (text + decoder.decode()).trim();
    if (stream) {
      if (text) stream(text);
      return {};
    }
    const result = parse(text);
    if (!ok) throw new Error("unexpected response");
    return result;
  }

  async #inspect(parent: AbortSignal): Promise<OllamaStatus> {
    const signal = AbortSignal.any([parent, AbortSignal.timeout(this.#testTimeoutMs ?? 2_500)]);
    try {
      const { version } = await this.#api("/api/version", signal);
      if (typeof version !== "string" || !/^v?\d+\.\d+\.\d+(?:[-+.][\w.-]{1,48})?$/.test(version)) {
        return empty("unavailable");
      }
      const [installed, loaded] = await Promise.all([
        this.#api("/api/tags", signal).then(models),
        this.#api("/api/ps", signal).then(models),
      ]);
      return { service: "ready", version, models: OLLAMA_MODELS.map(spec => {
        const bytes = installed.get(spec.name);
        return { ...spec, installed: bytes !== undefined, loaded: loaded.has(spec.name),
          ...(bytes && { size_bytes: bytes }) };
      }) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ECONNREFUSED" && !signal.aborted) {
        return empty(await this.#program() ? "stopped" : "not_found");
      }
      return empty("unavailable");
    }
  }

  async getStatus(): Promise<OllamaStatus> {
    if (this.#closed.signal.aborted) throw new OllamaRequestError("OLLAMA_UNAVAILABLE");
    const active = this.#active;
    this.#probe ??= this.#inspect(this.#closed.signal).finally(() => { this.#probe = undefined; });
    const snapshot = await this.#probe;
    // A completed action must not be paired with a pre-action model list.
    if (active !== this.#active) return this.getStatus();
    return { ...snapshot, ...(this.#job && { job: { ...this.#job } }) };
  }

  close() {
    this.#closed.abort();
    this.#active?.abort();
    this.#agent.destroy();
  }

  async request(body: unknown): Promise<OllamaStatus> {
    if (this.#closed.signal.aborted) throw new OllamaRequestError("OLLAMA_UNAVAILABLE");
    if (!object(body)) throw new OllamaRequestError("INVALID_PARAMS");
    const { action, model, job_id } = body;
    const count = Object.keys(body).length;
    if (action === "cancel" && count === 2 && typeof job_id === "string") {
      if (!this.#job || this.#job.id !== job_id || this.#job.action === "start") {
        throw new OllamaRequestError("INVALID_PARAMS");
      }
      if (this.#active) {
        this.#job.state = "cancelled";
        this.#active.abort();
        this.#active = undefined;
      }
      return this.getStatus();
    }
    const spec = OLLAMA_MODELS.find(row => row.name === model);
    if (action !== "pull" && action !== "load" && action !== "start" ||
        (action === "start" ? count !== 1 : count !== 2 || !spec)) {
      throw new OllamaRequestError("INVALID_PARAMS");
    }
    if (this.#active) throw new OllamaRequestError("OLLAMA_BUSY");
    const job: OllamaJob = {
      id: randomUUID(), action, ...(spec && {model: spec.name}), state: "running",
      phase: action === "start" ? "starting" : action === "pull" ? "pulling" : "loading",
    };
    const controller = new AbortController();
    this.#job = job;
    this.#active = controller;
    const timeout = AbortSignal.timeout(this.#testTimeoutMs ??
      (action === "start" ? 20_000 : action === "load" ? 180_000 : 6 * 3600_000));
    const signal = AbortSignal.any([controller.signal, timeout]);
    const initial = await this.#inspect(signal);
    if (this.#active !== controller || controller.signal.aborted) return this.getStatus();
    void this.#perform(initial, job, signal).then(() => {
      if (!signal.aborted) {
        job.state = "succeeded";
        job.phase = "done";
        if (job.total) job.completed = job.total;
      }
    }).catch(error => {
      if (!controller.signal.aborted) {
        job.state = "failed";
        job.error = timeout.aborted ? "OLLAMA_TIMEOUT"
          : error instanceof JobFailure ? error.code
          : action === "start" ? "OLLAMA_START_FAILED"
          : action === "pull" ? "OLLAMA_PULL_FAILED" : "OLLAMA_LOAD_FAILED";
      }
    }).finally(() => {
      if (this.#active === controller) this.#active = undefined;
    });
    return { ...initial, job: { ...job } };
  }

  async #perform(initial: OllamaStatus, job: OllamaJob, signal: AbortSignal) {
    signal.throwIfAborted();
    if (initial.service === "not_found") throw new JobFailure("OLLAMA_NOT_FOUND");
    if (job.action === "start") {
      if (initial.service === "ready") return;
      if (initial.service !== "stopped") throw new JobFailure("OLLAMA_UNAVAILABLE");
      const start = await this.#program();
      if (!start) throw new JobFailure("OLLAMA_NOT_FOUND");
      signal.throwIfAborted();
      await start();
      do {
        await delay(this.#testTimeoutMs ? 10 : 400, undefined, { signal });
        if ((await this.#inspect(signal)).service === "ready") return;
      } while (!signal.aborted);
      signal.throwIfAborted();
    }
    if (initial.service !== "ready") throw new JobFailure("OLLAMA_UNAVAILABLE");
    const model = job.model;
    const candidate = initial.models.find(spec => spec.name === model);
    if (!candidate || !model) throw new JobFailure("OLLAMA_MODEL_MISSING");
    if (job.action === "pull") {
      if (candidate.installed || candidate.loaded) return;
      const parser = progress(job);
      await this.#api("/api/pull", signal, { model, stream: true }, parser.receive);
      parser.complete();
    } else {
      if (!candidate.installed) throw new JobFailure("OLLAMA_MODEL_MISSING");
      // Never change the expiration of an already resident model. For cold
      // starts send an empty input and let Ollama release it after inactivity.
      if (candidate.loaded) return;
      const params = { model, keep_alive: "5m" };
      if (candidate.kind === "embedding") {
        await this.#api("/api/embed", signal, { ...params, input: [] });
      } else {
        await this.#api("/api/generate", signal, { ...params, prompt: "", stream: false });
      }
    }
    // Successful EOF alone proves neither installation nor memory residency.
    const final = await this.#inspect(signal);
    if (final.service !== "ready") throw new JobFailure("OLLAMA_UNAVAILABLE");
    const confirmed = final.models.find(entry => entry.name === model);
    if (!confirmed?.installed || (job.action === "load" && !confirmed.loaded)) {
      throw new JobFailure(job.action === "pull" ? "OLLAMA_PULL_FAILED" : "OLLAMA_LOAD_FAILED");
    }
  }
}
