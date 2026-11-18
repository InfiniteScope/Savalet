import type { PluginManifest } from "@savalet/contracts";

export const blogPublicManifest: PluginManifest = {
  id: "blog-public",
  version: "0.1.0",
  provides: {
    routes: ["DIRECT_QUERY", "LOCAL_RAG", "CORPUS_PROFILE"],
    tools: ["blog.search", "blog.read", "blog.recent"],
  },
  requires: {
    services: ["ipc_client", "policy_core"],
  },
  hooks: [
    {
      event: "context.assemble",
      matcher: "scope:blog-public",
      priority: 100,
    },
  ],
};
