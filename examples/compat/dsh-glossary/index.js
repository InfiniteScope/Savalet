import { defineTool } from "@deepseek-ai/dsh-tools";

export const name = "dsh-glossary";
export const inject = ["tools"];

const glossary = new Map([
  ["API", "Application Programming Interface"],
  ["SDK", "Software Development Kit"],
]);

export function apply(ctx) {
  ctx.tools.register(defineTool({
    name: "lookup_term",
    description: "Look up the expansion of API or SDK in the bundled glossary.",
    parameters: {
      query: { type: "string", required: true, description: "An abbreviation" },
    },
    output: {
      schema: { type: "string" },
      render: (_args, value) => [{ type: "text", text: value }],
    },
    async execute({ query }) {
      return glossary.get(query.trim().toUpperCase()) ?? "Unknown abbreviation";
    },
  }));
}
