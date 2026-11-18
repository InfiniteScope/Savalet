/**
 * 评测侧的只读依赖出口。
 *
 * 为了严格遵守“只修改 eval/”的任务边界，本目录不新增 workspace 依赖，
 * 也不改动根 `pnpm-lock.yaml`；这里用相对路径直接引用 packages 的公开入口。
 * 评测只调用其导出函数，不修改任何生产代码。
 */

export {
  decideRouteByRules,
} from "../../../packages/router/src/index.ts";

export {
  evaluatePolicy,
  POLICY_VERSION,
  type PolicyAction,
} from "../../../packages/policy-core/src/index.ts";

export {
  ToolRuntime,
  type RegisteredTool,
} from "../../../packages/tool-runtime/src/index.ts";
