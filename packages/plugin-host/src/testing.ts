import { createMockSavaletdClient, type SavaletdClient } from "@savalet/contracts";
import { AuditTrail } from "@savalet/policy-core";
import { ToolRuntime } from "@savalet/tool-runtime";
import { PluginHost, type SavaletPlugin } from "./index.ts";

/** Integration fixture using the production policy, audit and activation path.
 * The default data source is empty and has no disk or network dependency. */
export async function testPlugin(plugin: SavaletPlugin, ipc: SavaletdClient = createMockSavaletdClient()) {
  const audit = new AuditTrail();
  const tools = new ToolRuntime({ audit });
  const host = new PluginHost({ tool_runtime: tools, ipc });
  host.register(plugin);
  if (!await host.enable(plugin.manifest.id)) throw new Error("Cannot activate " + plugin.manifest.id);
  return { host, tools, audit };
}
