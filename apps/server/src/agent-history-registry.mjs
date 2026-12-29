// Reviewed at build time. An adapter describes a layout and returns events.
// Never use directory names or code supplied in an API request.
import { historyFormats } from "./agent-history-formats.mjs";
import { projectTranscripts } from "./agent-project-transcripts.mjs";

const legacy = new Set(["codex", "dsh", "claude", "opencode"]);
const part = /^[^/\\]+$/;
export const historyLayouts = Object.freeze({
  codex: { root: [".codex", "sessions"],
    dirs: [/^\d{4}$/, /^(?:0[1-9]|1[0-2])$/, /^(?:0[1-9]|[12]\d|3[01])$/], file: /^rollout-.*\.jsonl$/ },
  dsh: { root: [".dsh", "sessions"], dirs: [part, part], file: /^session\.v4\.jsonl\.zstd$/ },
  claude: { root: [".claude", "projects"], dirs: [part], file: /\.jsonl$/ },
  opencode: { root: [".local", "share", "opencode"], dirs: [], file: /^opencode\.db(?:-wal|-journal)?$/ },
  ...historyFormats,
  ...projectTranscripts,
});

export function historyLayout(client) {
  if (!Object.hasOwn(historyLayouts, client)) throw Error("Unknown local history source");
  const spec = historyLayouts[client];
  if (spec.root.length < 2 || spec.root.length > 6 || spec.dirs.length > 6 ||
      ![...spec.dirs, spec.file].every(re => re instanceof RegExp && !re.global && !re.sticky) ||
      (!legacy.has(client) && (typeof spec.decode !== "function" || !["json", "jsonl"].includes(spec.type))) ||
      (spec.incremental && spec.type !== "jsonl") ||
      !spec.root.every(s => /^[\w.-]+$/.test(s) && s !== "." && s !== "..")) throw Error("Invalid history root");
  return spec;
}

export function matchesHistoryPath(spec, segments) {
  return (segments.length === spec.dirs.length + 1 || segments.length - 1 === spec.inlineDepth) &&
    segments.every((name, i) => name && name !== "." && name !== ".." && !/[/\\:\0]/.test(name) &&
      (i === segments.length - 1 ? spec.file : spec.dirs[i]).test(name));
}

export function companionName(spec, parent) {
  if (!spec.companion) return;
  if (spec.companion === "{id}.json") {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(parent)) throw Error("Invalid session");
    return parent + ".json";
  }
  if (!/^[a-zA-Z0-9_-]+\.json$/.test(spec.companion)) throw Error("Invalid metadata file");
  return spec.companion;
}
