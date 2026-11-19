/**
 * 评测侧的只读依赖出口。
 *
 * 这里只引用各生产包的公开导出入口，不直接触碰任何包内部私有文件，
 * 以便评测同时验证第一、二波次生产服务的端到端集成质量。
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
  MockLlmGateway,
  type LlmGateway,
  type PromptEnvelope,
} from "../../../packages/llm-gateway/src/index.ts";

export {
  ToolRuntime,
  createCoreToolAdapters,
  type RegisteredTool,
} from "../../../packages/tool-runtime/src/index.ts";

export {
  createCorpusProfileService,
} from "../../../packages/profile-corpus/src/index.ts";

export {
  createUserProfileService,
} from "../../../packages/profile-user/src/index.ts";

export {
  createWebToolsService,
} from "../../../packages/web-tools/src/index.ts";

export {
  PluginHost,
} from "../../../packages/plugin-host/src/index.ts";

export {
  createLocalNotesPlugin,
} from "../../../plugins/local-notes/src/index.ts";
