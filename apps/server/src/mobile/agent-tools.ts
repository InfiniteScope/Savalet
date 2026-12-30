import { randomUUID } from "node:crypto";
import type { RequestContext } from "@savalet/contracts";
import { AuditTrail, POLICY_VERSION } from "@savalet/policy-core";
import { ToolRuntime, type RegisteredTool } from "@savalet/tool-runtime";
import type { Selection, Source } from "./chat-context.ts";
import type { AccessManager } from "./device-access.ts";
import { PeerError } from "./library.ts";

export type AgentAccess = {
  audit?: AuditTrail;
  deviceId: string;
  scope?: ReturnType<AccessManager["scope"]>;
  choice?: Selection;
  signal: AbortSignal;
  allowed(): boolean;
};

type Args = Record<string, unknown>;
type DocumentRef = Required<Selection> & { cursor?: string; exhausted?: boolean; citation?: number };
const clip = (text: string, n: number) => text.slice(0, n).replace(/[\ud800-\udbff]$/, "");
const operations = ["sum", "difference", "product", "divide", "mean", "min", "max", "percent_change"];

function calculate(args: Args) {
  const values = args.values;
  if (!Array.isArray(values) || !values.length || values.length > 64 || !values.every(Number.isFinite)) return;
  const [a, b] = values;
  const sum = () => values.reduce((x, y) => x + y);
  switch (args.operation) {
    case "sum": return sum();
    case "product": return values.reduce((x, y) => x * y);
    case "mean": return sum() / values.length;
    case "min": return Math.min(...values);
    case "max": return Math.max(...values);
    case "difference": if (values.length === 2) return a - b; break;
    case "divide": if (values.length === 2 && b !== 0) return a / b; break;
    case "percent_change": if (values.length === 2 && a !== 0) return (b - a) / Math.abs(a) * 100;
  }
}

function dateDistance(args: Args) {
  const parse = (value: unknown) => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
    const d = new Date(value);
    return Number.isFinite(d.getTime()) && d.toISOString().startsWith(value) ? d.getTime() : NaN;
  };
  return (parse(args.end) - parse(args.start)) / 86_400_000;
}

// A delegated operation gets one fresh, opaque scope and a private allowlist.
// This context is never used for IPC, the desktop runtime, or workspace lookup.
// Only the paired device's revocable read grant can cross into the data plane.
export function mobileTools(access: AgentAccess) {
  const { scope, choice, signal } = access;
  const session = "mobile-" + access.deviceId;
  const capability = "mobile-" + randomUUID();
  const ctx: RequestContext = {
    request_id: randomUUID(), session_id: session, received_at: new Date().toISOString(),
    message: "", viewer: { role: "owner", user_id: session, visible_scopes: [capability] }, location: { kind: "web" },
  };
  const audit = access.audit ?? new AuditTrail({ max_entries: 100 });
  const runtime = new ToolRuntime({ audit,
    max_content_chars: 16_384, max_items: 64 });
  let failure: PeerError | undefined;
  const check = () => {
    if (failure) throw failure;
    scope?.current();
    if (signal.aborted || !access.allowed()) throw new PeerError(503, "model_unavailable");
  };
  const sources: Source[] = [];
  function register(name: string, action: RegisteredTool["action"], description: string, properties: Args,
    validate: (args: Args) => boolean, run: (args: Args) => Args | Promise<Args>) {
    const required = Object.keys(properties);
    runtime.register({
      name, action, description, parameters: { type: "object", additionalProperties: false, properties, required },
      resolveTarget: () => ({ entry_id: name, scope: capability }),
      validate: args => Object.keys(args).length === required.length &&
        required.every(key => Object.hasOwn(args, key)) && validate(args) ? [] :
        [{ field: "arguments", message: "Supply only the specified fields and valid values." }],
      async execute(_ctx, args) {
        try {
          check();
          const content = await run(args);
          check();
          return { call_id: "", status: "success", content, evidence_ids: [], truncated: false };
        } catch (error) {
          // ToolRuntime sanitizes exceptions. A revoked grant, empty transport
          // or changed revision is terminal, not a model-correctable tool error.
          failure = error instanceof PeerError ? error : new PeerError(503, "unavailable");
          throw failure;
        }
      },
    });
  }
  register("calculate", "request.admit",
    "Compute finite numbers. For difference, divide and percent_change use [first, second], [numerator, denominator] and [old, new] respectively.",
    { operation: { type: "string", enum: operations }, values: { type: "array", items: { type: "number" }, minItems: 1, maxItems: 64 } },
    args => Number.isFinite(calculate(args)), args => ({ operation: args.operation, result: calculate(args) }));
  register("days_between", "request.admit", "Signed calendar days from start to end, using YYYY-MM-DD dates.",
    { start: { type: "string" }, end: { type: "string" } }, args => Number.isFinite(dateDistance(args)),
    args => ({ days: dateDistance(args) }));

  if (scope && choice) {
    const refs = new Map<string, DocumentRef>();
    if (choice.docId && choice.workspaceId && choice.version) {
      refs.set("D1", { workspaceId: choice.workspaceId, docId: choice.docId, version: choice.version });
    }
    function remember(item: Source) {
      const { workspaceId, docId, version } = item;
      if (choice?.workspaceId && choice.workspaceId !== workspaceId ||
          choice?.docId && (choice.docId !== docId || choice.version !== version))
        throw new PeerError(409, "document_changed");
      for (const [ref, known] of refs) {
        if (known.workspaceId === workspaceId && known.docId === docId) {
          if (known.version !== version) throw new PeerError(409, "document_changed");
          return ref;
        }
      }
      const ref = "D" + (refs.size + 1);
      refs.set(ref, { workspaceId, docId, version });
      return ref;
    }
    function cite(ref: string, item: Source, text: string, partial: boolean) {
      if (!text.trim()) return;
      const source = refs.get(ref)!;
      if (!source.citation) {
        const { workspaceId, docId, version, path, title, readable } = item;
        source.citation = sources.push({ workspaceId, docId, version, path, title, readable, partial });
      } else if (!partial) sources[source.citation - 1]!.partial = false;
      return source.citation;
    }

    register("search_notes", "knowledge.search",
      "Search the user's selected source(s). Use concise search terms. Read a returned ref for more detail. Cite evidence by its citation number.",
      { query: { type: "string", minLength: 1, maxLength: 256 } },
      ({ query }) => typeof query === "string" && query.length <= 256 && !!query.trim() &&
        query.isWellFormed() && !/\p{Cc}/u.test(query),
      async ({ query }) => {
        const hits = await scope.query({ op: "search", ...choice, q: query }, signal);
        if (!("items" in hits)) throw new PeerError(503, "unavailable");
        return { matches: hits.items.filter(item => item.readable).map(item => {
          const ref = remember(item);
          const excerpt = clip(item.excerpt ?? "", 720);
          return { ref, title: clip(item.title, 150), citation: cite(ref, item, excerpt, true), excerpt };
        }) };
      });
    if (choice.workspaceId && !choice.docId) {
      let cursor: string | undefined;
      let finished = false;
      register("list_files", "catalog.read",
        "List readable files in the selected folder. Call again if more is true. Titles are not evidence. Read a ref to verify contents.",
        {}, () => !finished, async () => {
          const page = await scope.query({ op: "files", workspaceId: choice.workspaceId, ...(cursor && { cursor }) }, signal);
          if (!("items" in page)) throw new PeerError(503, "unavailable");
          cursor = page.next;
          finished = !cursor;
          return { files: page.items.filter(item => item.readable).map(item => ({
            ref: remember(item), title: clip(item.title, 150),
          })), more: !!cursor };
        });
    }
    register("read_source", "knowledge.slice",
      "Read the next text page of a known ref such as D1. Call again if more is true. Cite by the returned citation number.",
      { ref: { type: "string", pattern: "^D[1-9][0-9]*$" } },
      ({ ref }) => typeof ref === "string" && refs.has(ref) && !refs.get(ref)?.exhausted,
      async args => {
        const ref = args.ref as string;
        const source = refs.get(ref)!;
        const { workspaceId, docId, version, cursor } = source;
        const page = await scope.query({ op: "read", workspaceId, docId, version, ...(cursor && { cursor }) }, signal);
        if (!("item" in page) || !page.item.readable || remember(page.item) !== ref)
          throw new PeerError(409, "document_changed");
        source.cursor = page.next;
        source.exhausted = !source.cursor;
        return { ref, title: clip(page.item.title, 150), more: !!page.next,
          citation: cite(ref, page.item, page.text, !!page.next), text: page.text };
      });
  }
  function unknownTool() {
    // Unregistered tools have no action for ToolRuntime to audit. Record a
    // denied admission, never the provider's free-form name or arguments.
    audit.record(ctx, "request.admit", { entry_id: "unavailable", scope: capability },
      { allowed: false, reason_code: "ACTION_FORBIDDEN", policy_version: POLICY_VERSION });
  }
  return { ctx, runtime, sources, check, unknownTool };
}
