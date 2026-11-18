import type { RequestContext, ToolCall, ToolResult } from "@savalet/contracts";
import { evaluatePolicy, type PolicyAction, type PolicyTarget } from "@savalet/policy-core";

export interface RegisteredTool {
  name: string;
  action: PolicyAction;
  resolveTarget(args: Record<string, unknown>): PolicyTarget;
  execute(ctx: RequestContext, args: Record<string, unknown>): Promise<ToolResult>;
}

/**
 * 统一工具执行运行时：所有工具调用执行前强制经由 `policy-core` 校验，不允许绕过。
 */
export class ToolRuntime {
  private readonly tools = new Map<string, RegisteredTool>();

  register(tool: RegisteredTool): void {
    this.tools.set(tool.name, tool);
  }

  unregister(toolName: string): void {
    this.tools.delete(toolName);
  }

  async invoke(ctx: RequestContext, call: ToolCall): Promise<ToolResult> {
    const tool = this.tools.get(call.tool_name);
    if (!tool) {
      return {
        call_id: call.call_id,
        status: "denied",
        content: { reason_code: "ACTION_FORBIDDEN", message: `Unknown tool: ${call.tool_name}` },
        evidence_ids: [],
        truncated: false,
      };
    }

    const decision = evaluatePolicy(ctx, tool.action, tool.resolveTarget(call.arguments));
    if (!decision.allowed) {
      return {
        call_id: call.call_id,
        status: decision.reason_code === "APPROVAL_REQUIRED" ? "pending_approval" : "denied",
        content: {
          reason_code: decision.reason_code,
          approval_prompt: decision.approval_prompt,
        },
        evidence_ids: [],
        truncated: false,
      };
    }

    return tool.execute(ctx, call.arguments);
  }
}
