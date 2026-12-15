import { evaluateTransfer } from "./lib/transfer.ts";

const rows = await evaluateTransfer();
console.table(rows.filter(r => !r.exact));
console.table(["chat", "mcp"].map(channel => {
  const group = rows.filter(r => r.channel === channel);
  return { channel, n: group.length, exact: group.filter(r => r.exact).length,
    missed: group.filter(r => r.missed).length, wrong: group.filter(r => r.wrong).length,
    multiple: group.filter(r => r.selected.includes("+")).length,
    neutral: group.filter(r => r.kind === null && r.exact).length,
    tokens: group.reduce((n, r) => n + r.tokens, 0),
    medianMs: group.map(r => r.ms).sort((a, b) => a - b)[Math.floor(group.length / 2)] };
}));
