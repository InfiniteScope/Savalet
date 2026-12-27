import { parseDocument } from "yaml";
import { ExtensionError, object } from "./mcp.ts";

export interface TextResource {
  name: string;
  description: string;
  body: string;
  references: Record<string, string>;
}

export const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const referenceKey = /^references\/[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,95}\.(md|txt)$/iu;
const invalid = (): never => { throw new ExtensionError("INVALID_EXTENSION"); };

export function markdown(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || Buffer.byteLength(value) > 128 * 1024) return invalid();
  return value.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

function decode(content: unknown, optional: boolean) {
  const text = markdown(content);
  if (optional && !/^---[ \t]*\n/.test(text)) return { head: {} as Record<string, unknown>, body: text.trim() };
  const parts = /^---[ \t]*\n([\s\S]{1,8192}?)\n---[ \t]*\n([\s\S]+)$/.exec(text);
  if (!parts || !parts[2]?.trim()) throw new ExtensionError("INVALID_SKILL");
  try {
    const doc = parseDocument(parts[1]!, { schema: "failsafe", uniqueKeys: true });
    if (doc.errors.length || doc.warnings.length) throw new Error("invalid metadata");
    const head: unknown = doc.toJS({ maxAliasCount: 0 });
    if (!object(head)) throw new Error("invalid metadata");
    return { head, body: parts[2].trim() };
  } catch {
    throw new ExtensionError("INVALID_SKILL");
  }
}

export function resource(content: unknown, files: unknown = {}, promptName?: string): TextResource {
  const { head, body } = decode(content, promptName !== undefined);
  // Read-only access by the model is the only way Savalet uses these resources.
  // A manual-only declaration cannot be translated into automatic visibility.
  if (Object.hasOwn(head, "disable-model-invocation") && head["disable-model-invocation"] !== "false") {
    throw new ExtensionError("MANUAL_ONLY");
  }
  const name = promptName ?? head.name;
  const description = head.description ?? promptName;
  if (typeof name !== "string" || !slug.test(name) || name.length > 64 ||
      typeof description !== "string" || !description.trim() || description.length > 1024) {
    throw new ExtensionError("INVALID_SKILL");
  }
  const references: Record<string, string> = {};
  if (!object(files) || Object.keys(files).length > 12) return invalid();
  for (const [path, source] of Object.entries(files)) {
    // Names are keys in an in-memory snapshot, never paths on the host.
    if (!referenceKey.test(path)) return invalid();
    references[path] = markdown(source);
  }
  return { name, description: description.replace(/\s+/g, " ").trim(), body, references };
}

export function validText(item: Record<string, unknown>): boolean {
  return typeof item.description === "string" && !!item.description.trim() && item.description.length <= 1024 &&
    markdown(item.body) === item.body && object(item.references) && Object.keys(item.references).length <= 12 &&
    Object.entries(item.references).every(([key, value]) => referenceKey.test(key) && markdown(value) === value);
}
