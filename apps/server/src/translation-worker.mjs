import { parentPort, workerData } from "node:worker_threads";
import { openSync, readSync, closeSync, fstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { zstdDecompressSync } from "node:zlib";
import { polish, protectNames } from "./translation-terms.mjs";
import { loadBergamot } from "./vendor/bergamot-translator.cjs";

// Check each frame again on cold start, before WASM instantiation or decompression.
// Only the pinned bytes read here are used. Nothing is loaded by URL at runtime.
function readPart(fd, part, offset) {
  const bytes = Buffer.allocUnsafe(part.size);
  if (readSync(fd, bytes, 0, bytes.length, offset) !== bytes.length ||
      createHash("sha256").update(bytes).digest("hex") !== part.sha256) throw Error("PACK_INVALID");
  return bytes;
}

async function openPack() {
  const fd = openSync(workerData.path, "r");
  try {
    const [engine, ...parts] = workerData.parts;
    const wasmBinary = readPart(fd, engine, 0);
    const runtime = await new Promise((resolve, reject) => {
      const module = loadBergamot({
        wasmBinary, print() {}, printErr() {},
        onRuntimeInitialized() { resolve(module); },
        onAbort() { reject(Error("OFFLINE_ENGINE_FAILED")); },
      });
    });
    let offset = engine.size;
    const memory = {};
    for (const part of parts) {
      const data = zstdDecompressSync(readPart(fd, part, offset), { maxOutputLength: part.bytes });
      if (data.length !== part.bytes) throw Error("PACK_INVALID");
      offset += part.size;
      const view = new runtime.AlignedMemory(data.length, part.name === "model" ? 256 : 64);
      view.getByteArrayView().set(data);
      memory[part.name] = view;
    }
    if (fstatSync(fd).size !== offset) throw Error("PACK_INVALID");
    const vocab = new runtime.AlignedMemoryList();
    vocab.push_back(memory.srcvocab);
    vocab.push_back(memory.trgvocab);
    const model = new runtime.TranslationModel("en", "zh-Hans", config, memory.model, memory.lex, vocab, null);
    return { runtime, model, service: new runtime.BlockingService({ cacheSize: 0 }) };
  } finally { closeSync(fd); }
}

// One interactive request at a time. A batch must fit twice the longest segment.
const config = `beam-size: 1
normalize: 1.0
word-penalty: 0
max-length-break: 128
mini-batch-words: 256
workspace: 48
max-length-factor: 2.0
skip-cost: true
cpu-threads: 0
quiet: true
quiet-translation: true
gemm-precision: int8shiftAlphaAll
alignment: soft
`;

const { runtime, model, service } = await openPack();
function translate(texts) {
  const input = new runtime.VectorString();
  const options = new runtime.VectorResponseOptions();
  let responses;
  try {
    for (const text of texts) {
      input.push_back(text);
      options.push_back({ alignment: false, html: false, qualityScores: false });
    }
    responses = service.translate(model, input, options);
    const output = texts.map((_, i) => {
      const response = responses.get(i);
      try { return response.getTranslatedText().trim(); }
      finally { response.delete(); }
    });
    if (output.some(text => !text)) throw Error("OFFLINE_ENGINE_FAILED");
    return output;
  } finally {
    responses?.delete();
    options.delete();
    input.delete();
  }
}

parentPort.on("message", ({ texts, terms }) => {
  const names = texts.map(text => protectNames(text, terms));
  const translated = translate(texts.map((text, i) => names[i]?.masked ?? text));
  const result = translated.map((text, i) => {
    const entry = names[i];
    const source = texts[i];
    const polished = polish(source, text);
    if (!entry) return polished;
    return entry.restore(polished) ?? entry.recover(translate);
  });
  parentPort.postMessage(result);
});
