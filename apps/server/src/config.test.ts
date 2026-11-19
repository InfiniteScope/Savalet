import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  ConfigError,
  findConfigPath,
  loadAppConfig,
  normalizeAppConfig,
  noteScopeForWorkspace,
  ownerVisibleScopes,
  parseConfigYaml,
} from "./config.ts";

const SAMPLE_YAML = `# Savalet 运行时配置模板
server:
  host: 127.0.0.1
  port: 8787
  guest_rate_limit:
    requests_per_minute: 20
    daily_token_budget: 200000

ipc:
  transport: loopback_http
  endpoint: http://127.0.0.1:8788

workspaces:
  - id: ws_blog_public
    name: InfBlog 公开博客
    path: ./eval/datasets/infblog-snapshot
    visibility: blog-public
    default_depth: deep-index
    allow_owner_write: false
  - id: ws_notes
    name: 笔记
    path: D:/Notes
    visibility: ws:notes
    default_depth: deep-index
    allow_owner_write: true

plugins:
  blog-public:
    enabled: true
  local-notes:
    enabled: false
`;

test("YAML subset parser handles nested maps, sequences and scalars", () => {
  const raw = parseConfigYaml(SAMPLE_YAML);
  assert.equal((raw.server as Record<string, unknown>).host, "127.0.0.1");
  assert.equal((raw.server as Record<string, unknown>).port, 8787);
  const rate = (raw.server as Record<string, any>).guest_rate_limit;
  assert.equal(rate.requests_per_minute, 20);
  assert.equal(rate.daily_token_budget, 200000);
  const workspaces = raw.workspaces as Array<Record<string, unknown>>;
  assert.equal(workspaces.length, 2);
  assert.equal(workspaces[0]?.id, "ws_blog_public");
  assert.equal(workspaces[0]?.allow_owner_write, false);
  assert.equal(workspaces[1]?.path, "D:/Notes");
  assert.equal((raw.plugins as Record<string, any>)["local-notes"].enabled, false);
});

test("config normalization enforces workspace ids and derives scopes", () => {
  const config = normalizeAppConfig(parseConfigYaml(SAMPLE_YAML), {});
  assert.equal(config.server.port, 8787);
  assert.equal(config.workspaces.length, 2);
  assert.equal(config.plugins["blog-public"]?.enabled, true);
  assert.equal(config.plugins["local-notes"]?.enabled, false);
  assert.equal(noteScopeForWorkspace(config, "ws_notes"), "ws:notes");
  assert.equal(noteScopeForWorkspace(config, "ws_blog_public"), null);
  const scopes = ownerVisibleScopes(config);
  assert.ok(scopes.includes("ws:notes"));
  assert.ok(scopes.includes("ws:ws_notes"));
  assert.ok(scopes.includes("blog-public"));
  assert.ok(scopes.includes("global"));
});

test("environment overrides server and IPC without touching the file", () => {
  const config = normalizeAppConfig(parseConfigYaml(SAMPLE_YAML), {
    SAVALET_SERVER_PORT: "9999",
    SAVALET_SERVER_HOST: "0.0.0.0",
    SAVALET_IPC_ENDPOINT: "http://127.0.0.1:9998",
    SAVALET_PUBLIC_BASE_URL: "https://blog.example.test",
    SAVALET_OWNER_TOKEN: "token",
  });
  assert.equal(config.server.port, 9999);
  assert.equal(config.server.host, "0.0.0.0");
  assert.equal(config.ipc.endpoint, "http://127.0.0.1:9998");
  assert.equal(config.server.public_site_base_url, "https://blog.example.test");
  assert.equal(config.local_admin.enabled, true);
});

test("invalid workspace configuration fails closed", () => {
  assert.throws(
    () =>
      normalizeAppConfig({
        workspaces: [{ id: "../escape", path: "./notes" }],
      }),
    ConfigError,
  );
  assert.throws(
    () =>
      normalizeAppConfig({
        workspaces: [{ id: "ws_a", path: "./a" }, { id: "ws_a", path: "./b" }],
      }),
    /重复/,
  );
  assert.throws(
    () => normalizeAppConfig({ server: { public_site_base_url: "file:///etc/passwd" } }),
    /http\/https/,
  );
  assert.throws(
    () => normalizeAppConfig({ ipc: { endpoint: "file:///tmp/ipc" } }),
    /http\/https/,
  );
});

test("YAML parser rejects tabs and malformed indentation", () => {
  assert.throws(() => parseConfigYaml("server:\n\tport: 1\n"), /Tab/);
  assert.throws(() => parseConfigYaml("server:\n  host: a\n   port: 1\n"), /缩进/);
  assert.throws(() => parseConfigYaml("- just\n- a list\n"), /根节点/);
});

test("repo example config parses with the expected safe defaults", () => {
  const examplePath = new URL("../../../config/savalet.example.yaml", import.meta.url);
  const raw = parseConfigYaml(readFileSync(examplePath, "utf8"));
  const config = normalizeAppConfig(raw, {});
  assert.equal(config.server.host, "127.0.0.1");
  assert.equal(config.server.port, 8787);
  assert.equal(config.server.guest_rate_limit.requests_per_minute, 20);
  assert.equal(config.ipc.endpoint, "http://127.0.0.1:8788");
  assert.equal(config.workspaces.length, 1);
  assert.equal(config.workspaces[0]?.id, "ws_blog_public");
  assert.equal(config.workspaces[0]?.allow_owner_write, false);
  assert.equal(config.plugins["blog-public"]?.enabled, true);
  assert.equal(config.plugins["local-notes"]?.enabled, true);
  assert.equal(config.llm.fast_model, "deepseek-chat");
});

test("findConfigPath prefers local config and rejects missing explicit paths", () => {
  const repoRoot = new URL("../../..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const found = findConfigPath({ cwd: repoRoot, env: {} });
  assert.ok(found);
  assert.match(found ?? "", /config[\\/]savalet\.example\.yaml$/);
  assert.throws(
    () => findConfigPath({ cwd: repoRoot, env: {}, config_path: "./config/missing.yaml" }),
    /找不到配置文件/,
  );
  const loaded = loadAppConfig({ cwd: repoRoot, env: {} });
  assert.equal(loaded.config.workspaces.length, 1);
  assert.ok(loaded.source_path);
});
