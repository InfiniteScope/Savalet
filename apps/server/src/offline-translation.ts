import { lstatSync, unlinkSync } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { downloadEnglishChinesePack, englishChinesePack, type WebToolsConfig } from "@savalet/web-tools";
import { maxOfflineCharacters, type TranslationPackStatus } from "@savalet/contracts/discovery";

const total = englishChinesePack.reduce((sum, part) => sum + part.size, 0);

export function isTranslationInput(texts: unknown): texts is string[] {
  return Array.isArray(texts) && texts.length > 0 && texts.length <= 2 &&
    texts.every(s => typeof s === "string" && s.trim() && !s.includes("\0")) &&
    texts.join("").length <= maxOfflineCharacters;
}

/** A single, disposable CPU worker. No model, text cache, or periodic work on startup. */
export class OfflineTranslation {
  private readonly path: string;
  private readonly config: WebToolsConfig;
  private download?: AbortController;
  private downloading?: Promise<void>;
  private received = 0;
  private failed = false;
  private damaged = false;
  private worker?: Worker;
  private idle?: NodeJS.Timeout;
  private active = false;

  constructor(dataDir: string, config: WebToolsConfig) {
    this.config = config;
    this.path = join(dataDir, "mozilla-en-zh-hans-v3.pack");
  }

  status(): TranslationPackStatus {
    const file = lstatSync(this.path, { throwIfNoEntry: false });
    const state = this.download ? "downloading" : this.failed ? "failed"
      : !file ? "absent" : file.isFile() && file.size === total && !this.damaged ? "ready" : "invalid";
    return { state, received: this.download ? this.received : state === "ready" ? total : 0,
      total, can_download: this.config.enabled };
  }

  isBusy() { return this.active || !!this.download; }

  install() {
    if (this.isBusy() || !this.config.enabled || this.status().state === "ready") return;
    const controller = this.download = new AbortController();
    this.received = 0;
    this.failed = false;
    this.downloading = this.save(controller.signal).catch(() => {
      this.failed = !controller.signal.aborted;
    }).finally(() => { this.download = undefined; });
  }

  private async save(cancel: AbortSignal) {
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(300_000)]);
    const temp = this.path + "." + randomUUID() + ".part";
    await mkdir(dirname(this.path), { recursive: true });
    const file = await open(temp, "wx", 0o600);
    try {
      try {
        for await (const chunk of downloadEnglishChinesePack(this.config, signal)) {
          signal.throwIfAborted();
          await file.writeFile(chunk);
          this.received += chunk.length;
        }
      } finally { await file.close(); }
      signal.throwIfAborted();
      await rename(temp, this.path);
      this.damaged = false;
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  }

  async cancel() {
    this.download?.abort();
    await this.downloading;
  }

  remove() {
    if (this.isBusy()) return false;
    this.stop();
    const file = lstatSync(this.path, { throwIfNoEntry: false });
    if (file && !file.isFile()) return false;
    if (file) unlinkSync(this.path);
    this.damaged = this.failed = false;
    return true;
  }

  private stop() {
    clearTimeout(this.idle);
    void this.worker?.terminate();
    this.worker = undefined;
  }

  async close() {
    this.stop();
    await this.cancel();
  }

  async translate(texts: string[], signal: AbortSignal): Promise<string[]> {
    if (!isTranslationInput(texts)) throw Error("INVALID_ARGUMENTS");
    if (this.isBusy()) throw Error("TRANSLATION_BUSY");
    if (this.status().state !== "ready") throw Error("PACK_REQUIRED");
    signal.throwIfAborted();
    this.active = true;
    clearTimeout(this.idle);
    try {
      const worker = this.worker ??= new Worker(new URL("./translation-worker.mjs", import.meta.url), {
        workerData: { path: this.path, parts: englishChinesePack }, env: {}, execArgv: [],
      });
      const output = await new Promise<string[]>((resolve, reject) => {
        const timer = setTimeout(fail, 20_000);
        function clear() {
          clearTimeout(timer);
          signal.removeEventListener("abort", fail);
          worker.off("message", done).off("error", fail).off("exit", fail);
        }
        function done(results: string[]) { clear(); resolve(results); }
        function fail(error?: unknown) {
          clear();
          reject(Error(error instanceof Error && error.message === "PACK_INVALID" ? "PACK_INVALID" : "OFFLINE_ENGINE_FAILED"));
        }
        worker.once("message", done).once("error", fail).once("exit", fail);
        signal.addEventListener("abort", fail, { once: true });
        worker.postMessage(texts);
      });
      this.idle = setTimeout(() => this.stop(), 12_000).unref();
      return output;
    } catch (error) {
      this.stop();
      if (error instanceof Error && error.message === "PACK_INVALID") this.damaged = true;
      throw error;
    } finally { this.active = false; }
  }
}