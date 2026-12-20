import { definePlugin, knowledgeReader } from "@savalet/plugin-host/sdk";

/** Import this factory in a server build to register a reviewed plugin. */
export function sourcesPlugin() {
  return definePlugin({
    id: "reading-list",
    version: "0.1.0",
    tools: {
      sources: knowledgeReader({
        description: "按研究主题，从可见知识库中查找去重的阅读清单和原文依据。",
        topK: 6,
        summarize(hits) {
          const titles = new Map(hits.map(hit => [hit.doc_id, hit.title]));
          return { documents: [...titles].map(([doc_id, title]) => ({ doc_id, title })) };
        },
      }),
    },
    context: () => ({ notes: ["用户需要阅读清单时，可用 reading-list.sources 检索可见原文。"] }),
  });
}
