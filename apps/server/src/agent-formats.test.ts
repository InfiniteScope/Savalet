import assert from "node:assert/strict";
import test from "node:test";
import { AgentConfigError } from "./agent-files.ts";
import { editDsh } from "./agent-formats.ts";

const main = "C:\\Tools & Apps\\service\\main.ts";
const command = "C:\\Tools & Apps\\node.exe";
const service = { command, args: [main] };
const feedback = { command, args: [main, "--feedback-client=dsh-desktop"] };
const read = { command, args: [main, "--preferences-only"] };
const previous = "\uFEFF# header\r\n- id: other-client\n  disabled: true\n";
const next = "# a separate plugin\n- id: next-client\r\n";

function formatted() {
  const mcp = editDsh("", { mcp: service }).content
    .replace(JSON.stringify(service.args), "[ " + JSON.stringify(main) + " ]\n");
  const prefs = editDsh("", { preference: "feedback", mcp: feedback }).content
    .replace("args: " + JSON.stringify(feedback.args),
      "args:\n          [\n            " + feedback.args.map(arg => JSON.stringify(arg)).join(",\r\n            ") +
      "\n          ]");
  return { mcp, prefs };
}

test("DSH equivalent managed argv formatting preserves bytes, including adjacent entries", () => {
  const { mcp, prefs } = formatted();
  const input = previous + mcp + prefs + next;
  const current = { preference: "feedback" as const, mcp: feedback, alternate: read };
  assert.equal(editDsh(input, { mcp: service }).content, input);
  assert.equal(editDsh(input, current).content, input);
  const noNewline = (previous + prefs).trimEnd();
  assert.equal(editDsh(noNewline, current).content, noNewline);
  const switched = editDsh(input, { preference: "read", mcp: read, alternate: feedback }).content;
  assert.ok(switched.startsWith(previous + mcp));
  assert.ok(switched.endsWith(next));
  assert.match(switched, /--preferences-only/);
  assert.doesNotMatch(switched, /feedback-client/);
  assert.equal(editDsh(input, { preference: "remove", mcp: read, alternate: feedback }).content, previous + mcp + next);
  const onlyPrefs = editDsh(previous + prefs + next, current).content;
  assert.equal(onlyPrefs, previous + prefs + next);
  assert.doesNotMatch(onlyPrefs, /serverName: savalet/);
});

test("DSH custom arguments, ambiguous ownership and extra fields cannot be replaced or removed", () => {
  const { prefs } = formatted();
  const start = "# Savalet preferences begin";
  const end = "# Savalet preferences end";
  for (const custom of [
    prefs + prefs,
    prefs.replace(start, "  " + start),
    prefs.replace(start, start + " extra"),
    prefs.replace(end, ""),
    prefs.replace(end, end + " extra"),
    prefs + "        env: {}\n",
    prefs.replace(end, "        disabled: true\n" + end),
    prefs.replace(end, "        args: []\n" + end),
    prefs.replace(end, "        # keep my settings\n" + end),
    prefs.replace("dsh-desktop", "dsh-headless"),
    prefs.replace("main.ts", "alternative.ts"),
    prefs.replace("node.exe", "other.exe"),
    prefs.replace("serverName: prefs", "serverName: savalet"),
    prefs.replace("args:", "args: !!js"),
    prefs.replace("          [", "["),
    prefs.replace("          ]", '            ,"extra"\n          ]'),
    prefs.replace("          ]", "          ] # changed"),
    prefs + "- insert:\n    - id: mcp-savalet-preferences\n",
  ]) {
    for (const preference of ["remove", "read"] as const) {
      assert.throws(() => editDsh(previous + custom, { preference, mcp: read, alternate: feedback }), AgentConfigError);
    }
  }
});
