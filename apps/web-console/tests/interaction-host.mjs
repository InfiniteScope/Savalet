import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createSavaletServer, normalizeAppConfig } from "../../server/src/index.ts";
import { createMockSavaletdClient, IpcClientError } from "../../../packages/contracts/src/index.ts";
import { MockLlmGateway } from "../../../packages/llm-gateway/src/index.ts";
import { createUserProfileService } from "../../../packages/profile-user/src/index.ts";

const root = process.cwd();
if (!basename(root).startsWith("savalet-ui-") || root !== homedir() || root !== process.env.SAVALET_HOME) {
  throw new Error("Start via interaction-smoke.py with a temporary home");
}
const profile = join(root, "profile.json");
const fixture = join(root, "atlas-fixture.json");
const atlas = existsSync(fixture) ? JSON.parse(readFileSync(fixture, "utf8")) : null;
const work = existsSync(join(root, "work-fixture"));
const verifier = work && existsSync(join(root, "work-fixture", "verify.mjs"));
const ipc = createMockSavaletdClient(atlas?.ipc);
if (work) {
  const check = ipc.checkPath.bind(ipc);
  ipc.checkPath = async params => {
    if (params.op === "write_note" && params.rel_path === "alpha.md" && existsSync(join(root, "check-offline"))) {
      throw new IpcClientError("IPC_NETWORK_ERROR", "private fixture message");
    }
    return check(params);
  };
}
if (atlas) {
  if (atlas.pdf_fixture) {
    const file = atlas.ipc.files[0];
    ipc.readOriginal = async params => {
      if (params.workspace_id !== file.workspace_id || !params.visible_scopes.includes(file.visibility) ||
          (params.doc_id !== file.doc_id && params.path !== file.rel_path) ||
          existsSync(join(root, "revoke-pdf"))) throw new Error("Unavailable");
      return { file, ...(params.verify_hash ? {} : { bytes_base64: atlas.pdf_fixture }) };
    };
  }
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
if (atlas?.pdf_fixture && atlas.vision) env.PDF_FIXTURE_KEY = "synthetic";
const config = normalizeAppConfig({
  ...(atlas?.pdf_fixture && atlas.vision ? { llm: { api_key_env: "PDF_FIXTURE_KEY",
    base_url: "http://127.0.0.1:1/v1", fast_model: "synthetic-vision", main_model: "synthetic-vision" } } : {}),
  ...(atlas?.public ? { deployment: { mode: "server" } } : {}),
  server: { host: "127.0.0.1", port: 0 }, ipc: { endpoint: "http://127.0.0.1:1" },
  web_tools: { enabled: false },
  ...(work ? { plugins: { "local-notes": { enabled: true },
    ...(verifier ? { "desktop-verifier": { enabled: true } } : {}) } } : {}),
  workspaces: work ? [
    { id: "ws_review", name: "Review", visibility: "ws:review", path: "./work-fixture", allow_owner_write: true },
    { id: "ws_other", name: "Other", visibility: "ws:other", path: "./other", allow_owner_write: false },
  ] : atlas?.workspaces ?? [],
  storage: { data_dir: join(root, "data"), sqlite_path: join(root, "db.sqlite") },
  // PDF tests require the real HttpOnly session, including re-checks after rendering.
  local_admin: { enabled: true, allow_loopback_without_token: !atlas?.public && !atlas?.pdf_fixture },
}, env);
const server = await createSavaletServer({
  cwd: root, config, env, ipc, config_path: null, agent_home_dir: root,
  ...(verifier ? { desktop_bridge: { async request() { return { status: 200, body: {} }; } } } : {}),
  ...(work ? { sessions_dir: join(root, "sessions"), harness_settings_path: join(root, "harness-settings.json") } : {}),
  // Exercise the real grant and usage paths without an external provider.
  llm: work ? new MockLlmGateway({
    async handler() {
      const held = join(root, "hold-reply");
      for (let n = 0; n < 400 && existsSync(held); n++) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (process.env.SAVALET_UI_SLOW_REPLY === "1") {
        await new Promise(resolve => setTimeout(resolve, 3600));
        return { text: "Local synthetic response" };
      }
      if (verifier) return { tool_calls: [{
        call_id: "review-script", tool_name: "verifier.run_script",
        arguments: { workspace_id: "ws_review", ...(existsSync(join(root, "work-fixture", "Cargo.toml"))
          ? { runner: "cargo_test" } : { runner: "node", rel_path: "verify.mjs" }) },
      }] };
      const path = ["alpha.md", "beta.md"].find(name => !existsSync(join(root, "work-fixture", name)));
      return path ? { tool_calls: [{
        call_id: "create-" + path, tool_name: "local_notes.write",
        arguments: { workspace_id: "ws_review", rel_path: path, mode: "create", content: "ready" },
      }] } : { text: "Both files contain ready." };
    },
  }) : {
    async generate(_prompt, _budget, options) {
      const sawPage = atlas?.pdf_fixture && options?.images?.[0]?.data?.startsWith("iVBOR");
      return {
        text: sawPage ? "Synthetic page received" : JSON.stringify({ items: [], p: [] }),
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
