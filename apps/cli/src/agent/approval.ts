import { hash, randomInt } from "node:crypto";
import { code, corrupt, Failure, object } from "./guard.ts";
import type { Data, Display } from "./guard.ts";
import type { Connection } from "./transport.ts";

// A proposal is data, never a command. Only the interactive client owns this
// adapter. Each action has an explicit URL and a closed set of reviewed fields.
interface Action {
  path: string;
  body: Data;
  preview: string;
  verifier?: boolean;
}

function action(item: Data, workspace?: string): Action | undefined {
  const args = object(item.arguments);
  if (typeof args.workspace_id !== "string" || !args.workspace_id ||
      (workspace && args.workspace_id !== workspace)) return;
  const base = ["workspace_id", "scope", "rel_path"];
  const exact = (...fields: string[]) => Object.keys(args).every(key => [...base, ...fields].includes(key));
  if (item.tool_name === "verifier.run_script") {
    if (!exact("runner", "test_filter", "timeout_sec", "reason") ||
        !["node", "node_test", "cargo_test", "python"].includes(code(args.runner)) ||
        typeof item.command_preview !== "string" || !item.command_preview ||
        typeof item.script_preview !== "string") return;
    return {
      path: "/api/admin/verifier/confirm", body: args, verifier: true,
      preview: JSON.stringify(args, null, 2) + "\n" + item.command_preview + "\n" + item.script_preview.replaceAll("\r\n", "\n"),
    };
  }
  if (typeof args.rel_path !== "string" || !args.rel_path) return;
  if (item.tool_name === "local_notes.write") {
    if (!exact("mode", "content") || (args.mode !== undefined && !["create", "append"].includes(code(args.mode))) ||
        typeof args.content !== "string") return;
  } else if (item.tool_name === "local_notes.patch" || item.tool_name === "research.patch_note") {
    if (!exact("mode", "target_text", "replacement_text", "diff_preview", "reason") ||
        (args.mode !== undefined && args.mode !== "patch") || typeof args.target_text !== "string" ||
        typeof args.replacement_text !== "string") return;
  } else return;
  // Display the actual before/after text, never a model's diff description.
  const { diff_preview: _, ...body } = args;
  return { path: "/api/admin/notes/confirm", body, preview: JSON.stringify(body, null, 2) };
}

export function proposal(item: Data, display: Display, workspace?: string, delegateSession?: string) {
  const id = code(item.approval_id);
  const tool = code(item.tool_name);
  const call = item.call_id;
  if (!/^apr_[a-f0-9]{20}$/.test(id) || typeof call !== "string" || !call || !tool) throw corrupt();
  const external = tool === "agent.delegate";
  if (external !== Boolean(delegateSession)) throw corrupt();
  const args = object(item.arguments);
  const request = !external ? action(item, workspace) :
    ["opencode", "pi"].includes(code(args.agent)) && typeof args.task === "string" && args.task.trim() &&
    Object.keys(args).length === 2 && typeof item.provider_model === "string" && item.provider_model &&
    typeof item.timeout_sec === "number"
      ? { path: "", verifier: false, body: args,
        preview: [args.agent + "  ·  " + item.provider_model + "  ·  " + item.timeout_sec + "s", args.task].join("\n\n") }
      : undefined;
  const preview = display.text(request?.preview);
  // Check the original bytes before terminal line-ending normalization. Older
  // workbenches only supplied a bounded excerpt, even for apparently short files.
  const verified = !request?.verifier || (item.script_preview_complete === true &&
    typeof item.script_preview === "string" && item.script_preview.isWellFormed() &&
    hash("sha256", item.script_preview) === item.expected_sha256);
  // If the actual request cannot be reviewed intact, only decline is possible.
  const approve = request && verified && preview && preview === request.preview && preview.length <= 128_000
    ? "approve " + randomInt(1000, 10_000) : undefined;
  return {
    tool, preview, approve, verifier: tool === "verifier.run_script", manifest: request?.verifier && args.runner === "cargo_test", external,
    async resolve(conn: Connection, response: string) {
      const confirm = approve && response === approve && request;
      if (!confirm && response !== "reject") throw new Failure("REVIEW_REQUIRED",
        "请逐项核对并输入本次确认码，或按 Esc 拒绝。", "Review the action and type the current approval code, or press Esc to decline.");
      const payload = { ...(confirm ? confirm.body : {}), approval_id: id };
      const result = external
        ? await conn.settle("/api/admin/agents/" + (confirm ? "confirm" : "cancel"), { ...payload, session_id: delegateSession })
        : await conn.settle(confirm ? confirm.path : "/api/admin/approvals/cancel", payload);
      const receipt = object(result.approval_receipt);
      if (receipt.call_id !== call || receipt.tool_name !== tool ||
          !["success", "failed", "cancelled"].includes(code(receipt.status))) throw corrupt();
      if (confirm && receipt.status === "success" && (result.status !== "success" ||
          (request.verifier && (result.exit_code !== 0 || result.timed_out !== false)))) throw corrupt();
      return {
        status: code(receipt.status), text: display.text(receipt.text),
        checkUnavailable: !!confirm && !external && receipt.status === "failed" && result.error === "WORK_CHECK_UNAVAILABLE",
      };
    },
  };
}
