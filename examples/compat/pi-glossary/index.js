import { Type } from "typebox";

const glossary = new Map([
  ["API", "Application Programming Interface"],
  ["SDK", "Software Development Kit"],
]);

export default function (pi) {
  pi.registerTool({
    name: "lookup_term_pi",
    label: "Glossary",
    description: "Look up the expansion of API or SDK in the bundled glossary.",
    parameters: Type.Object({ query: Type.String({ description: "An abbreviation" }) }),
    async execute(_toolCallId, params) {
      const term = params.query.trim().toUpperCase();
      const text = glossary.get(term) ?? "Unknown abbreviation";
      return { content: [{ type: "text", text }], details: { term } };
    },
  });
}
