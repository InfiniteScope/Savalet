import type { PluginManifest } from "@savalet/contracts";

export const localNotesManifest: PluginManifest = {
  id: "local-notes",
  version: "0.1.0",
  provides: {
    routes: ["AGENT_LOOP"],
    tools: ["local_notes.write"],
  },
  requires: {
    services: ["ipc_client", "policy_core"],
  },
  hooks: [],
};
