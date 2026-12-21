// The manual picker uses the same anonymous release index as the public site.
// It only describes availability. Native updates keep their own signed channel.
const INDEX_URL = "https://savalet.infinitescope.site/releases.json";
const MAX_BYTES = 128 * 1024;

type Platform = "win-x64" | "mac-x64" | "mac-arm64" | "linux-x64" | "linux-arm64";
type Builds = Partial<Record<Platform, { version: string; preview: boolean }>>;

function availableBuilds(index: unknown): Builds {
  if (!index || typeof index !== "object" || !("public" in index) || index.public !== true ||
      !("releases" in index) || !Array.isArray(index.releases)) {
    throw new Error("Invalid public release index");
  }
  const builds: Builds = {};
  for (const release of index.releases) {
    const v = release?.version;
    if (typeof v !== "string" || v.length > 64 || !/^\d+\.\d+\.\d+$/.test(v) ||
        typeof release.preview !== "boolean" || !Array.isArray(release.files)) continue;
    const names: Record<Platform, string> = {
      "win-x64": `Savalet_${v}_x64-setup.exe`,
      "mac-x64": `Savalet-${v}-macOS-x64.dmg`,
      "mac-arm64": `Savalet-${v}-macOS-arm64.dmg`,
      "linux-x64": `Savalet-${v}-Linux-x64.deb`,
      "linux-arm64": `Savalet-${v}-Linux-arm64.deb`,
    };
    // The index is ordered by release. A partial release must not hide older builds.
    for (const platform of Object.keys(names) as Platform[]) {
      if (!builds[platform] && release.files.includes(names[platform])) {
        builds[platform] = { version: v, preview: release.preview };
      }
    }
  }
  return builds;
}

export async function fetchDesktopDownloads(fetchImpl: typeof fetch = globalThis.fetch) {
  const response = await fetchImpl(INDEX_URL, {
    method: "GET", headers: { Accept: "application/json" }, credentials: "omit",
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000),
  });
  if (response.status !== 200 || !response.body || Number(response.headers.get("content-length")) > MAX_BYTES) {
    await response.body?.cancel();
    throw new Error("Release index unavailable");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let remaining = MAX_BYTES;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      remaining -= value.byteLength;
      if (remaining < 0) throw new Error("Release index too large");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
  return { builds: availableBuilds(JSON.parse(text + decoder.decode())) };
}
