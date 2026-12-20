import type { Evidence, ToolCall, ToolResult } from "@savalet/contracts";
import { redactText } from "@savalet/policy-core";
import { isRecord } from "../shared.ts";

// A catalog page proves existence, never content. Keep a small, per-turn list
// of searches where no candidate has yielded a passage so far. The model
// decides relevance, including when the user only asked for names or counts.
export class ReadCoverage {
  private candidates = new Map<string, Map<string, string>>();
  private reads = new Set<string>();

  note(call: ToolCall, result: ToolResult) {
    if (result.status !== "success") return;
    if (call.tool_name === "local_notes.write" || call.tool_name.endsWith(".patch") ||
        call.tool_name === "research.patch_note") {
      this.candidates.clear();
      this.reads.clear();
    }
    if (call.tool_name === "workspace.read_file") {
      this.reads.add(JSON.stringify([result.content.workspace_id, result.content.rel_path]));
    }
    if (call.tool_name !== "catalog.query" || !Array.isArray(result.content.files)) return;
    const filter = call.arguments.name_contains || call.arguments.path_prefix;
    if (typeof filter !== "string" || !filter.trim()) return;
    const key = JSON.stringify([call.arguments.workspace_id, filter.toLowerCase()]);
    const group = this.candidates.get(key) ?? new Map<string, string>();
    for (const row of result.content.files) {
      if (!isRecord(row) || typeof row.doc_id !== "string" || typeof row.rel_path !== "string" ||
          !(row.text_available === true || row.index_state === "indexed")) continue;
      group.set(row.doc_id, JSON.stringify([row.workspace_id, row.rel_path]));
    }
    if (group.size) this.candidates.set(key, group);
  }

  pending(collected: ReadonlyMap<string, Evidence>): string[] {
    if (!this.candidates.size) return [];
    const seen = new Set(Array.from(collected.values(), evidence => evidence.doc_id));
    const result: string[] = [];
    for (const [key, group] of this.candidates) {
      if (Array.from(group).some(([id, path]) => seen.has(id) || this.reads.has(path))) continue;
      const filter: unknown = JSON.parse(key)[1];
      result.push(redactText(JSON.stringify([filter, ...Array.from(group.keys()).slice(0, 3)])));
    }
    return result.slice(-6);
  }
}
