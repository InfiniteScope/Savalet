import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createSavaletServer, normalizeAppConfig } from "../../server/src/index.ts";
import { createMockSavaletdClient } from "../../../packages/contracts/src/index.ts";
import { createUserProfileService } from "../../../packages/profile-user/src/index.ts";

const root = process.cwd();
if (!basename(root).startsWith("savalet-ui-") || root !== homedir() || root !== process.env.SAVALET_HOME) {
  throw new Error("Start via interaction-smoke.py with a temporary home");
}
const profile = join(root, "profile.json");
const fixture = join(root, "atlas-fixture.json");
const atlas = existsSync(fixture) ? JSON.parse(readFileSync(fixture, "utf8")) : null;
const ipc = createMockSavaletdClient(atlas?.ipc);
if (atlas) {
  // The in-memory mock checks scope but otherwise returns the whole fixture.
  // Respect the requested line window for reader navigation and pagination.
  const read = ipc.sliceDocument;
  ipc.sliceDocument = async query => {
    const { evidence } = await read(query);
    const lines = evidence.text.split("\n");
    const start = query.start_line ?? 1;
    const end = Math.min(lines.length, query.end_line ?? lines.length);
    return {
      evidence: { ...evidence, text: lines.slice(start - 1, end).join("\n"),
        locator: { ...evidence.locator, start_line: start, end_line: end } },
      truncated: end < lines.length,
    };
  };
}
const env = { SAVALET_OWNER_TOKEN: randomUUID(), SAVALET_HOME: root, SAVALET_PROFILE_USER_PATH: profile };
const config = normalizeAppConfig({
  ...(atlas?.public ? { deployment: { mode: "server" } } : {}),
  server: { host: "127.0.0.1", port: 0 }, ipc: { endpoint: "http://127.0.0.1:1" },
  web_tools: { enabled: false },
  workspaces: atlas?.workspaces ?? [], storage: { data_dir: join(root, "data"), sqlite_path: join(root, "db.sqlite") },
  local_admin: { enabled: true, allow_loopback_without_token: !atlas?.public },
}, env);
const server = await createSavaletServer({
  cwd: root, config, env, ipc, config_path: null, agent_home_dir: root,
  // Exercise the real grant and usage paths without an external provider.
  llm: {
    async generate() {
      return {
        text: JSON.stringify({ items: [] }),
        usage: { model_calls: 1, model_tier: "fast", input_tokens: 120, output_tokens: 8, cached_tokens: 0, latency_ms: 1 },
      };
    },
  },
  services: { profile_user: createUserProfileService({ storage_path: profile }) },
});
await server.listen(0, "127.0.0.1");
console.log(server.url);
process.stdin.resume();
process.stdin.once("end", async () => { await server.close(); process.exit(0); });
