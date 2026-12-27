import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { downloadEnglishChinesePart, englishChinesePack, WebToolsError, type WebToolsConfig, type WebToolsOptions } from "@savalet/web-tools";
import { findFirefoxParts, matchesPart, readFirefoxPart, type FirefoxCache, type Part } from "./firefox-translation.ts";
import type { Activity, BackgroundTasks } from "./background-tasks.ts";
import { maxOfflineCharacters, maxGlossaryCharacters, parseGlossary, type TranslationGlossary, type TranslationPackStatus } from "@savalet/contracts/discovery";

type Options = { profileRoots?: string[]; web?: WebToolsOptions; retryDelayMs?: number; background?: BackgroundTasks };

class PackError extends Error {
  readonly reason: NonNullable<TranslationPackStatus["failure"]>;
  constructor(reason: NonNullable<TranslationPackStatus["failure"]>) {
    super(reason);
    this.reason = reason;
  }
}

async function openPartial(path: string) {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (!existing) return open(path, "wx+", 0o600);
  if (!existing.isFile() || existing.nlink !== 1) throw new PackError("storage");
  const file = await open(path, "r+");
  try {
    const stat = await file.stat();
    if (stat.ino !== existing.ino || stat.dev !== existing.dev || stat.nlink !== 1) throw new PackError("storage");
    if (stat.size > total) await file.truncate(0);
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

const total = englishChinesePack.reduce((sum, part) => sum + part.size, 0);

export function isTranslationInput(texts: unknown): texts is string[] {
  return Array.isArray(texts) && texts.length > 0 && texts.length <= 2 &&
    texts.every(s => typeof s === "string" && s.trim() && !s.includes("\0")) &&
    texts.join("").length <= maxOfflineCharacters;
}

/** A single, disposable CPU worker. No model, text cache, or periodic work on startup. */
export class OfflineTranslation {
  private readonly path: string;
  private readonly glossaryPath: string;
  private readonly config: WebToolsConfig;
  private download?: AbortController;
  private activity?: Activity;
  private downloading?: Promise<void>;
  private received = 0;
  private readonly partial: string;
  private readonly options: Options;
  private failure?: TranslationPackStatus["failure"];
  private phase?: TranslationPackStatus["phase"];
  private cache: FirefoxCache = new Map();
  private scan?: Promise<void>;
  private checkedAt = 0;
  private readonly closed = new AbortController();
  private damaged = false;
  private worker?: Worker;
  private idle?: NodeJS.Timeout;
  private active = false;

  constructor(dataDir: string, config: WebToolsConfig, options: Options = {}) {
    this.config = config;
    this.options = options;
    this.path = join(dataDir, "mozilla-en-zh-hans-v3.pack");
    this.glossaryPath = join(dataDir, "translation-glossary.txt");
    this.partial = this.path + ".part";
  }

  // Tiny, bounded, local-only file. Keep it independent of the removable pack.
  glossary(): TranslationGlossary {
    const stat = lstatSync(this.glossaryPath, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > maxGlossaryCharacters * 4)) {
      throw new PackError("storage");
    }
    const text = stat ? readFileSync(this.glossaryPath, "utf8") : "";
    return { text, revision: createHash("sha256").update(text).digest("hex") };
  }

  saveGlossary({ text, revision }: TranslationGlossary) {
    if (!parseGlossary(text)) throw Error("INVALID_ARGUMENTS");
    if (this.glossary().revision !== revision) return null;
    mkdirSync(dirname(this.glossaryPath), { recursive: true });
    const tmp = this.glossaryPath + "." + randomUUID();
    writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
    try { renameSync(tmp, this.glossaryPath); }
    catch (err) { unlinkSync(tmp); throw err; }
    return this.glossary();
  }

  status(): TranslationPackStatus {
    const file = lstatSync(this.path, { throwIfNoEntry: false });
    const partial = lstatSync(this.partial, { throwIfNoEntry: false });
    const saved = partial?.isFile() && partial.size <= total ? partial.size : 0;
    const state = this.download ? "downloading" : this.failure ? "failed"
      : file?.isFile() && file.size === total && !this.damaged ? "ready"
      : saved ? "paused" : file || partial ? "invalid" : "absent";
    const received = this.download ? this.received : state === "ready" ? total : saved;
    let start = 0, reusable = 0;
    for (const part of englishChinesePack) {
      if (this.cache.has(part.name)) reusable += Math.max(0, start + part.size - Math.max(received, start));
      start += part.size;
    }
    return { state, received, reusable, total, can_download: this.config.enabled,
      ...(this.phase && { phase: this.phase }), ...(this.failure && { failure: this.failure }) };
  }

  async check() {
    if (this.status().state === "ready" || Date.now() - this.checkedAt < 30_000) return;
    this.scan ??= findFirefoxParts(this.closed.signal, this.options.profileRoots).then(cache => {
      this.cache = cache;
      this.checkedAt = Date.now();
    }).finally(() => { this.scan = undefined; });
    await this.scan;
  }

  isBusy() { return this.active || !!this.download; }

  install(allowNetwork = this.config.enabled) {
    const status = this.status();
    if (this.isBusy() || status.state === "ready") return;
    const controller = this.download = new AbortController();
    this.received = status.received;
    this.activity = this.options.background?.start("translation");
    this.activity?.progress(this.received, total, "bytes");
    this.failure = undefined;
    this.phase = "checking";
    this.downloading = this.save(controller.signal, allowNetwork && this.config.enabled).catch(error => {
      if (!controller.signal.aborted) this.failure = error instanceof PackError ? error.reason : "storage";
    }).finally(() => {
      this.activity?.finish(controller.signal.aborted ? "discard" : this.failure ? "failed" : "completed");
      this.activity = undefined;
      this.download = undefined;
      this.phase = undefined;
    });
  }

  private async save(signal: AbortSignal, allowNetwork: boolean) {
    await this.check();
    signal.throwIfAborted();
    await mkdir(dirname(this.path), { recursive: true });
    const file = await openPartial(this.partial);
    try {
      this.received = (await file.stat()).size;
      let start = 0;
      for (const part of englishChinesePack) {
        signal.throwIfAborted();
        const end = start + part.size;
        if (this.received >= end) {
          if (await matchesPart(file, part, start, signal)) { start = end; continue; }
          await file.truncate(start);
          this.received = start;
        }
        const candidate = this.cache.get(part.name);
        if (candidate) {
          this.phase = "importing";
          const data = await readFirefoxPart(candidate, part, signal);
          if (data) {
            await this.append(file, data.subarray(this.received - start), signal);
            if (!await matchesPart(file, part, start, signal)) {
              // Incomplete old data had a bad prefix. Replace it with verified local bytes.
              await file.truncate(start);
              this.received = start;
              await this.append(file, data, signal);
            }
          } else {
            this.cache.delete(part.name);
            this.checkedAt = 0;
          }
        }
        if (this.received < end) {
          if (!allowNetwork) throw new PackError("offline");
          await this.fetchPart(file, start, part, signal);
        }
        start = end;
      }
      this.phase = "verifying";
      await file.sync();
    } finally {
      await file.close();
      if (!this.received) await unlink(this.partial).catch(() => {});
    }
    signal.throwIfAborted();
    await rename(this.partial, this.path);
    this.damaged = false;
  }

  private async append(file: FileHandle, chunk: Uint8Array, signal: AbortSignal) {
    for (let offset = 0; offset < chunk.length;) {
      signal.throwIfAborted();
      const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset, this.received)
        .catch(() => { throw new PackError("storage"); });
      if (!bytesWritten) throw new PackError("storage");
      this.received += bytesWritten;
      this.activity?.progress(this.received, total, "bytes");
      offset += bytesWritten;
    }
  }

  private async fetchPart(file: FileHandle, start: number, part: Part, signal: AbortSignal) {
    for (let attempt = 0; ; attempt++) {
      if (attempt) {
        this.phase = "retrying";
        await sleep((this.options.retryDelayMs ?? 900) * 2 ** (attempt - 1), undefined, { signal });
      }
      this.phase = "downloading";
      try {
        for await (const chunk of downloadEnglishChinesePart(this.config, part.name, this.received - start, signal, this.options.web)) {
          await this.append(file, chunk, signal);
        }
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof PackError) throw error;
        if (this.received < start + part.size) {
          if (attempt >= 2 || (error instanceof WebToolsError &&
              (error.code === "PRIVATE_NETWORK_BLOCKED" || error.status === 404))) throw new PackError("network");
          continue;
        }
      }
      this.phase = "verifying";
      if (await matchesPart(file, part, start, signal)) return;
      await file.truncate(start);
      this.received = start;
      if (attempt >= 2) throw new PackError("integrity");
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
    const partial = lstatSync(this.partial, { throwIfNoEntry: false });
    if (partial && !partial.isFile()) return false;
    if (file) unlinkSync(this.path);
    if (partial) unlinkSync(this.partial);
    this.damaged = false;
    this.failure = undefined;
    this.checkedAt = 0;
    this.cache.clear();
    return true;
  }

  private stop() {
    clearTimeout(this.idle);
    void this.worker?.terminate();
    this.worker = undefined;
  }

  async close() {
    this.stop();
    this.closed.abort();
    await this.cancel();
  }

  async translate(texts: string[], signal: AbortSignal): Promise<string[]> {
    if (!isTranslationInput(texts)) throw Error("INVALID_ARGUMENTS");
    if (this.isBusy()) throw Error("TRANSLATION_BUSY");
    if (this.status().state !== "ready") throw Error("PACK_REQUIRED");
    signal.throwIfAborted();
    this.active = true;
    const activity = this.options.background?.start("translation");
    clearTimeout(this.idle);
    try {
      const terms = parseGlossary(this.glossary().text);
      if (!terms) throw new PackError("storage");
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
        worker.postMessage({ texts, terms });
      });
      this.idle = setTimeout(() => this.stop(), 12_000).unref();
      activity?.finish();
      return output;
    } catch (error) {
      activity?.finish(signal.aborted ? "discard" : "failed");
      this.stop();
      if (error instanceof Error && error.message === "PACK_INVALID") this.damaged = true;
      throw error;
    } finally { this.active = false; }
  }
}
