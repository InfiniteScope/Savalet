// Only format the single, complete hunk produced by research.patch_note.
// Leave unfamiliar diffs intact so the review never silently drops a change.
export function parsePatchPreview(diff: string) {
  const lines = diff.split("\n");
  if (!lines[0]?.startsWith("--- a/") || !lines[1]?.startsWith("+++ b/")) return;
  const match = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(lines[2] ?? "");
  if (!match) return;
  const rows: { added: boolean; line: number; text: string; noNewline?: boolean }[] = [];
  let removed = 0, added = 0;
  if (lines.at(-1) === "") lines.pop();
  for (const raw of lines.slice(3)) {
    const last = rows.at(-1);
    if (raw === "\\ No newline at end of file" && last && !last.noNewline) {
      last.noNewline = true;
    } else if (raw.startsWith("-") && added === 0) {
      rows.push({ added: false, line: Number(match[1]) + removed++, text: raw.slice(1) });
    } else if (raw.startsWith("+")) {
      rows.push({ added: true, line: Number(match[3]) + added++, text: raw.slice(1) });
    } else return;
  }
  if (!rows.length || removed !== Number(match[2]) || added !== Number(match[4])) return;
  return { removed, added, rows };
}
