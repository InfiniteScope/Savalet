// Mozilla Remote Settings, translations-models-v2, en → zh-Hans, base-memory.
// The wire format and the local .pack are the same WASM runtime and four zstd frames in this order.
// Only reviewed, immutable artifacts are accepted. Never load a remote manifest.
export const englishChinesePack = [
  { name: "engine", file: "05082c31-aee8-4249-9e01-c1865afd7520.wasm", size: 4960506, bytes: 4960506,
    sha256: "a3a89d9ad0a4ed8f27bf3e403701b23f5709816f6376438503f2fa5b0182c2dc" },
  { name: "lex", file: "900beaed-2dba-4a88-ad7c-852ec9e73f6a.zst", size: 2499275, bytes: 6506248,
    sha256: "c7e4b2ee202e6cf526d07f9c5a47b759ba32b0b42a5353d3db4ee1ff3bfb5217" },
  { name: "srcvocab", file: "83278466-fec4-4944-a99d-c2372fa9de88.zst", size: 348078, bytes: 806952,
    sha256: "ec495ad8f0c80ba4eae5ac3b9a8e2ccb4a3a7becb1992efcfea5f4653ffdece1" },
  { name: "trgvocab", file: "84236654-1b66-42fc-9ba2-74c37f27e5eb.zst", size: 354994, bytes: 772004,
    sha256: "25c6c984a7556cb6478b9f1748ff68d8fd433c0e7d472bfdbd4d64a2dffa21f1" },
  { name: "model", file: "321191b6-2c42-4bca-84ec-b7b074b67bd6.zst", size: 32923790, bytes: 43849787,
    sha256: "f0c96e546b0af7c1fe84647d450b1eba0b0591c167e1ead135b334e4b54f6e08" },
] as const;
