import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ConfigError,
  findConfigPath,
  loadAppConfig,
  loadDotEnvFiles,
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

test("deployment mode defaults to local and can be overridden by config or env", () => {
  const defaults = normalizeAppConfig({}, {});
  assert.equal(defaults.server.public_site_base_url, "");
  const withBlog = normalizeAppConfig({ server: { public_site_base_url: "https://example.org/notes/" } }, {});
  assert.equal(withBlog.server.public_site_base_url, "https://example.org/notes");
  assert.equal(defaults.deployment.mode, "local");
  assert.equal(defaults.deployment.session_ttl_hours, 168);
  assert.equal(defaults.deployment.cookie_secure, "auto");

  const fromConfig = normalizeAppConfig(
    { deployment: { mode: "server", session_ttl_hours: 24, cookie_secure: "always" } },
    {},
  );
  assert.equal(fromConfig.deployment.mode, "server");
  assert.equal(fromConfig.deployment.session_ttl_hours, 24);
  assert.equal(fromConfig.deployment.cookie_secure, "always");

  const fromEnv = normalizeAppConfig(
    { deployment: { mode: "local" } },
    { SAVALET_DEPLOYMENT_MODE: "server" },
  );
  assert.equal(fromEnv.deployment.mode, "server");

  const invalid = normalizeAppConfig(
    { deployment: { mode: "cloud", session_ttl_hours: 999_999, cookie_secure: "sometimes" } },
    {},
  );
  assert.equal(invalid.deployment.mode, "local");
  assert.equal(invalid.deployment.session_ttl_hours, 8760);
  assert.equal(invalid.deployment.cookie_secure, "auto");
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
  assert.deepEqual(config.workspaces, []);
  assert.equal(config.plugins["blog-public"], undefined);
  assert.equal(config.embedding.provider, "hashing");
  assert.equal(config.plugins["local-notes"]?.enabled, true);
  assert.equal(config.llm.base_url, "");
  assert.equal(config.llm.fast_model, "");
  assert.equal(config.llm.main_model, "");
  assert.equal(config.embedding.base_url, "");
  assert.equal(config.embedding.model, "");
});

test("findConfigPath prefers local config and rejects missing explicit paths", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "savalet-config-"));
  try {
    mkdirSync(join(tempRoot, "config"), { recursive: true });
    const exampleCopy = join(tempRoot, "config", "savalet.example.yaml");
    writeFileSync(exampleCopy, SAMPLE_YAML, "utf8");
    const fallbackFound = findConfigPath({ cwd: tempRoot, env: {} });
    assert.equal(fallbackFound, exampleCopy);

    const localCopy = join(tempRoot, "config", "savalet.local.yaml");
    writeFileSync(localCopy, SAMPLE_YAML, "utf8");
    const localFound = findConfigPath({ cwd: tempRoot, env: {} });
    assert.equal(localFound, localCopy);

    assert.throws(
      () => findConfigPath({ cwd: tempRoot, env: {}, config_path: "./config/missing.yaml" }),
      /找不到配置文件/,
    );
    const loaded = loadAppConfig({ cwd: tempRoot, env: {} });
    assert.equal(loaded.config.workspaces.length, 2);
    assert.equal(loaded.source_path, localCopy);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("embedding config normalization and loadDotEnvFiles isolate secrets cleanly", () => {
  const config = normalizeAppConfig(
    {
      embedding: {
        provider: "remote_openai_compat",
        model: "embedding-3",
        base_url: "https://open.bigmodel.cn/api/paas/v4/embeddings",
        dimensions: 1024,
        bridge_endpoint: "http://127.0.0.1:8789/embeddings",
      },
    },
    {},
  );
  assert.equal(config.embedding.provider, "remote_openai_compat");
  assert.equal(config.embedding.model, "embedding-3");
  assert.equal(config.embedding.dimensions, 1024);
  assert.equal(config.embedding.bridge_endpoint, "http://127.0.0.1:8789/embeddings");

  assert.throws(
    () =>
      normalizeAppConfig({
        embedding: { bridge_endpoint: "http://192.168.1.20:8789/embeddings" },
      }),
    /回环/,
  );

  const tempRoot = mkdtempSync(join(tmpdir(), "savalet-env-"));
  try {
    writeFileSync(join(tempRoot, ".env"), "SAVALET_A=from_env\nSAVALET_KEEP=from_file\n", "utf8");
    writeFileSync(join(tempRoot, ".env.local"), 'SAVALET_A="from_local"\nSAVALET_B=local_only\n', "utf8");
    const env: Record<string, string | undefined> = { SAVALET_KEEP: "already_set" };
    loadDotEnvFiles(tempRoot, env);
    assert.equal(env.SAVALET_A, "from_local");
    assert.equal(env.SAVALET_B, "local_only");
    assert.equal(env.SAVALET_KEEP, "already_set");
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("local_admin defaults to enabled in local mode, fail-closed in server mode without token, and honors explicit override", () => {
  const localDefault = normalizeAppConfig({ deployment: { mode: "local" } }, {});
  assert.equal(localDefault.local_admin.enabled, true);

  const localExplicitOff = normalizeAppConfig(
    { deployment: { mode: "local" }, local_admin: { enabled: false } },
    {},
  );
  assert.equal(localExplicitOff.local_admin.enabled, false);

  const serverNoToken = normalizeAppConfig({ deployment: { mode: "server" } }, {});
  assert.equal(serverNoToken.local_admin.enabled, false);

  const serverWithToken = normalizeAppConfig(
    { deployment: { mode: "server" } },
    { SAVALET_OWNER_TOKEN: "secret-server-token" },
  );
  assert.equal(serverWithToken.local_admin.enabled, true);
});
