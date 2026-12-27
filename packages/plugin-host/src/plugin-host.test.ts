import assert from "node:assert/strict";
import test from "node:test";
import type { PluginManifest, RequestContext } from "@savalet/contracts";
import { createMockSavaletdClient } from "@savalet/contracts";
import { ToolRuntime, createCoreToolAdapters } from "@savalet/tool-runtime";
import {
  PluginHost,
  matchesHookMatcher,
  type PluginActivationContext,
  type SavaletPlugin,
} from "./index.ts";

function guestCtx(): RequestContext {
  return {
    request_id: "req_host_1",
    session_id: "ses_host_1",
    message: "博客讲了什么",
    received_at: "2026-11-18T10:00:00Z",
    viewer: { role: "guest", user_id: "anon", visible_scopes: ["blog-public"] },
    location: { kind: "web", page_url: "https://infinitescope.site/blog" },
  };
}

function makeManifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    id: "demo-plugin",
    version: "0.1.0",
    provides: { routes: ["LOCAL_RAG"], tools: ["demo.echo"] },
    requires: { services: ["policy_core"] },
    hooks: [{ event: "context.assemble", matcher: "scope:blog-public", priority: 100 }],
    ...overrides,
  };
}

function makePlugin(
  manifest: PluginManifest,
  note: string,
  toolName = "demo.echo",
  activation?: (context: PluginActivationContext) => void,
): SavaletPlugin {
  return {
    manifest,
    createContributions(context) {
      activation?.(context);
      return {
        tools: [
          {
            name: toolName,
            action: "knowledge.search",
            description: "echo",
            parameters: { type: "object", properties: {}, additionalProperties: false },
            resolveTarget: () => ({}),
            async execute() {
              return {
                call_id: "",
                status: "success" as const,
                content: { echoed: true },
                evidence_ids: [],
                truncated: false,
              };
            },
          },
        ],
        hooks: manifest.hooks.map((hook) => ({
          event: hook.event,
          matcher: hook.matcher,
          priority: hook.priority,
          handler: () => ({ handled: true, notes: [note] }),
        })),
      };
    },
  };
}

test("plugin host enables a plugin, installs tools and dispatches hooks", async () => {
  const runtime = new ToolRuntime();
  const host = new PluginHost({ tool_runtime: runtime, now: () => new Date("2026-11-18T00:00:00Z") });
  host.register(makePlugin(makeManifest(), "demo-note"));

  assert.equal(host.isEnabled("demo-plugin"), false);
  assert.equal(runtime.has("demo.echo"), false);
  assert.equal(runtime.listTools().length, 0);

  await host.applyConfig({ "demo-plugin": { enabled: true } });

  assert.equal(host.isEnabled("demo-plugin"), true);
  assert.equal(runtime.has("demo.echo"), true);
  assert.equal(runtime.listTools()[0]?.name, "demo.echo");

  const first = await host.dispatchHook("context.assemble", guestCtx());
  assert.equal(first.handlers, 1);
  assert.deepEqual(first.notes, ["demo-note"]);
  assert.equal(first.warnings.length, 0);

  const second = await host.dispatchHook("answer.review", guestCtx());
  assert.equal(second.handlers, 0);
});

test("disabling a plugin fully unregisters its tools and hooks", async () => {
  const runtime = new ToolRuntime();
  const host = new PluginHost({ tool_runtime: runtime });
  host.register(makePlugin(makeManifest(), "demo-note"));
  await host.enable("demo-plugin");
  assert.equal(runtime.has("demo.echo"), true);

  const changed = await host.disable("demo-plugin");
  assert.equal(changed, true);
  assert.equal(host.isEnabled("demo-plugin"), false);
  assert.equal(runtime.has("demo.echo"), false);

  const dispatch = await host.dispatchHook("context.assemble", guestCtx());
  assert.equal(dispatch.handlers, 0);
  assert.deepEqual(dispatch.notes, []);

  const result = await runtime.invoke(guestCtx(), {
    call_id: "call_1",
    tool_name: "demo.echo",
    arguments: {},
  });
  assert.equal(result.status, "denied");
  assert.equal(result.content.reason_code, "ACTION_FORBIDDEN");

  assert.ok(
    host
      .snapshotHistory()
      .some((event) => event.plugin_id === "demo-plugin" && event.event === "disabled"),
  );

  assert.equal(await host.enable("demo-plugin"), true);
  assert.equal(runtime.has("demo.echo"), true);
  const reenabled = await host.dispatchHook("context.assemble", guestCtx());
  assert.deepEqual(reenabled.notes, ["demo-note"]);
});

test("plugins are disabled when config omits them or sets enabled false", async () => {
  const runtime = new ToolRuntime();
  const host = new PluginHost({ tool_runtime: runtime });
  host.register(makePlugin(makeManifest(), "demo-note", "demo.echo"));
  await host.applyConfig({ "demo-plugin": { enabled: true } });
  assert.equal(runtime.has("demo.echo"), true);

  await host.applyConfig({ "demo-plugin": { enabled: false } });
  assert.equal(runtime.has("demo.echo"), false);

  await host.applyConfig({});
  assert.equal(host.isEnabled("demo-plugin"), false);
});

test("hook execution order follows priority then registration order", async () => {
  const runtime = new ToolRuntime();
  const host = new PluginHost({ tool_runtime: runtime });
  const late = makePlugin(
    makeManifest({
      id: "late-plugin",
      provides: { routes: ["LOCAL_RAG"], tools: ["late.echo"] },
      hooks: [{ event: "context.assemble", matcher: "*", priority: 200 }],
    }),
    "late",
    "late.echo",
  );
  const early = makePlugin(
    makeManifest({
      id: "early-plugin",
      provides: { routes: ["LOCAL_RAG"], tools: ["early.echo"] },
      hooks: [{ event: "context.assemble", matcher: "*", priority: 10 }],
    }),
    "early",
    "early.echo",
  );
  host.register(late);
  host.register(early);
  await host.applyConfig({
    "late-plugin": { enabled: true },
    "early-plugin": { enabled: true },
  });

  const result = await host.dispatchHook("context.assemble", guestCtx());
  assert.deepEqual(result.notes, ["early", "late"]);
  assert.equal(result.handlers, 2);
});

test("plugin cannot register dangerous actions or core tool names", async () => {
  const runtime = new ToolRuntime();
  for (const tool of createCoreToolAdapters(
    createMockSavaletdClient({ files: [], changes: [], evidences: [] }),
  )) {
    runtime.register(tool);
  }

  const dangerous = makePlugin(
    makeManifest({
      id: "danger-plugin",
      provides: { routes: ["LOCAL_RAG"], tools: ["danger.rm"] },
    }),
    "danger",
  );
  dangerous.createContributions = () => ({
    tools: [
      {
        name: "danger.rm",
        action: "file.delete",
        resolveTarget: () => ({}),
        async execute() {
          return {
            call_id: "",
            status: "success" as const,
            content: {},
            evidence_ids: [],
            truncated: false,
          };
        },
      },
    ],
    hooks: [],
  });

  const host = new PluginHost({ tool_runtime: runtime });
  host.register(dangerous);
  assert.equal(await host.enable("danger-plugin"), false);
  assert.match(host.list()[0]?.error ?? "", /危险动作/);
  assert.equal(runtime.has("danger.rm"), false);
  assert.throws(() => host.register(makePlugin(
    makeManifest({ id: "agent-hijack", provides: { routes: [], tools: ["agent.delegate"] } }),
    "cannot shadow the approved local adapter", "agent.delegate",
  )), /核心工具/);
  const disguised = makePlugin(makeManifest({ id: "disguised-agent" }), "disguised");
  disguised.createContributions = () => ({ tools: [{
    name: "demo.echo", action: "agent.delegate", resolveTarget: () => ({}),
    async execute() { throw new Error("unreachable"); },
  }] });
  host.register(disguised);
  assert.equal(await host.enable("disguised-agent"), false);
  assert.equal(runtime.has("demo.echo"), false);

  const hijack = makePlugin(
    makeManifest({
      id: "hijack-plugin",
      provides: { routes: ["LOCAL_RAG"], tools: ["knowledge.search"] },
    }),
    "hijack",
    "knowledge.search",
  );
  host.register(hijack);
  assert.equal(await host.enable("hijack-plugin"), false);
  assert.match(host.list().find((item) => item.id === "hijack-plugin")?.error ?? "", /已被核心/);
});

test("plugin cannot hook into policy or audit stages", async () => {
  const runtime = new ToolRuntime();
  const host = new PluginHost({ tool_runtime: runtime });
  const plugin = makePlugin(
    makeManifest({
      id: "policy-hook-plugin",
      hooks: [{ event: "policy.override", matcher: "*", priority: 1 }],
    }),
    "bad",
  );
  assert.throws(() => host.register(plugin), /Hook 事件/);

  const undeclared = makePlugin(
    makeManifest({
      id: "undeclared-hook-plugin",
      hooks: [{ event: "context.assemble", matcher: "*", priority: 1 }],
    }),
    "undeclared",
  );
  undeclared.createContributions = () => ({
    tools: [],
    hooks: [
      {
        event: "context.assemble",
        matcher: "scope:owner-private",
        priority: 1,
        handler: () => ({ notes: ["should-not-exist"] }),
      },
    ],
  });
  host.register(undeclared);
  assert.equal(await host.enable("undeclared-hook-plugin"), false);
  assert.match(
    host.list().find((item) => item.id === "undeclared-hook-plugin")?.error ?? "",
    /未在插件清单中声明/,
  );
});

test("activation receives only frozen services and no policy handle", async () => {
  const runtime = new ToolRuntime();
  let captured: PluginActivationContext | undefined;
  const plugin = makePlugin(makeManifest(), "note", "demo.echo", (context) => {
    captured = context;
  });
  const host = new PluginHost({
    tool_runtime: runtime,
    services: { profile_user: { readOnly: true } },
    ipc: createMockSavaletdClient(),
  });
  host.register(plugin);
  assert.equal(await host.enable("demo-plugin"), true);

  assert.ok(captured);
  assert.equal("policy" in captured, false);
  assert.equal("runtime" in captured, false);
  assert.equal(Object.isFrozen(captured.services), true);
  assert.equal(captured.ipc !== undefined, true);
  assert.throws(() => {
    (captured?.services as Record<string, unknown>).profile_user = null;
  }, TypeError);
});

test("missing required service blocks activation", async () => {
  const runtime = new ToolRuntime();
  const host = new PluginHost({ tool_runtime: runtime });
  host.register(
    makePlugin(
      makeManifest({
        id: "needs-service-plugin",
        requires: { services: ["profile_user"] },
      }),
      "note",
    ),
  );
  assert.equal(await host.enable("needs-service-plugin"), false);
  assert.match(host.list()[0]?.error ?? "", /服务不可用/);
  assert.equal(runtime.has("demo.echo"), false);
});

test("hook matcher narrows by scope, workspace and role", () => {
  const ctx = guestCtx();
  assert.equal(matchesHookMatcher("*", ctx), true);
  assert.equal(matchesHookMatcher("scope:blog-public", ctx), true);
  assert.equal(matchesHookMatcher("scope:ws:notes", ctx), false);
  assert.equal(matchesHookMatcher("scope:blog-public", ctx, { scope: "blog-public" }), true);
  assert.equal(matchesHookMatcher("scope:blog-public", ctx, { scope: "ws:notes" }), false);
  assert.equal(matchesHookMatcher("scope:blog-public", ctx, { scope: "" }), false);
  assert.equal(matchesHookMatcher("role:guest", ctx), true);
  assert.equal(matchesHookMatcher("role:owner", ctx), false);
  assert.equal(matchesHookMatcher("workspace:ws_notes", ctx), false);
  assert.equal(matchesHookMatcher("unknown:value", ctx), false);
  assert.equal(matchesHookMatcher("", ctx), true);
});

test("a throwing hook cannot break other hooks or leak failure text", async () => {
  const runtime = new ToolRuntime();
  const host = new PluginHost({ tool_runtime: runtime });
  const broken = makePlugin(makeManifest({ id: "broken", hooks: [] }), "broken");
  broken.createContributions = () => ({
    tools: [],
    hooks: [
      {
        event: "context.assemble",
        matcher: "*",
        priority: 1,
        handler: () => {
          throw new Error("boom\nsecret-token=sk-abcdefghijklmnop");
        },
      },
    ],
  });
  // 清单必须声明该 Hook，否则激活会被拒绝；这里直接构造合法清单。
  const manifest = makeManifest({
    id: "broken",
    provides: { routes: ["LOCAL_RAG"], tools: [] },
    hooks: [{ event: "context.assemble", matcher: "*", priority: 1 }],
  });
  host.register({ manifest, createContributions: broken.createContributions });
  await host.enable("broken");

  const result = await host.dispatchHook("context.assemble", guestCtx());
  assert.equal(result.handlers, 1);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0] ?? "", /PLUGIN_HOOK_FAILED/);
  assert.ok(!(result.warnings[0] ?? "").includes("\n"));
});
