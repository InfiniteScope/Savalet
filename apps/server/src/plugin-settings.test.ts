import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OFFICIAL_PLUGINS, createPluginSettingsStore } from "./plugin-settings.ts";

test("official plugin settings are isolated in tests unless given an explicit file", (t) => {
  const root = mkdtempSync(join(tmpdir(), "savalet-plugin-settings-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const defaultPath = join(root, "plugin-settings.json");
  writeFileSync(defaultPath, '{"local-notes":{"enabled":false,"updated_at":"old"}}');
  const first = createPluginSettingsStore({ data_dir: root });
  assert.equal(first.get("local-notes"), undefined);
  first.update("local-notes", { enabled: true });

  assert.equal(createPluginSettingsStore({ data_dir: root }).get("local-notes"), undefined);
  const original = createPluginSettingsStore({ data_dir: root, storage_path: defaultPath });
  assert.equal(original.get("local-notes")?.enabled, false);
  assert.deepEqual(OFFICIAL_PLUGINS.map(({ id, defaultEnabled }) => [id, defaultEnabled]), [
    ["blog-public", true], ["local-notes", true], ["research-agent", false], ["harness-dock", false],
  ]);
});

test("official plugin settings atomically replace their file and round-trip independent entries", (t) => {
  const root = mkdtempSync(join(tmpdir(), "savalet-plugin-settings-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const storagePath = join(root, "data", "plugin-settings.json");
  const fixedTime = "2026-12-08T00:00:00.000Z";
  const options = { data_dir: root, storage_path: storagePath, now: () => new Date(fixedTime) };
  const store = createPluginSettingsStore(options);
  assert.throws(() => store.update("__proto__", { enabled: true }), /PLUGIN_NOT_FOUND/);
  assert.equal(existsSync(storagePath), false);

  store.update("blog-public", { enabled: false });
  const settings = { filters: ["paper"] };
  store.update("local-notes", { settings });
  settings.filters.push("external mutation");
  store.update("local-notes", { enabled: true });

  const reopened = createPluginSettingsStore(options);
  assert.deepEqual(reopened.get("blog-public"), { enabled: false, updated_at: fixedTime });
  assert.deepEqual(reopened.get("local-notes"), {
    settings: { filters: ["paper"] }, enabled: true, updated_at: fixedTime,
  });
  assert.deepEqual(readdirSync(join(root, "data")), ["plugin-settings.json"]);
  if (process.platform !== "win32") assert.equal(statSync(storagePath).mode & 0o777, 0o600);

  const contents = JSON.parse(readFileSync(storagePath, "utf8"));
  contents["unofficial-plugin"] = { enabled: true, updated_at: fixedTime };
  writeFileSync(storagePath, JSON.stringify(contents));
  const clean = createPluginSettingsStore(options);
  assert.equal(clean.get("unofficial-plugin"), undefined);
  clean.update("blog-public", { enabled: true });
  assert.equal(JSON.parse(readFileSync(storagePath, "utf8"))["unofficial-plugin"], undefined);
});

test("failed plugin settings write retains prior memory and clears the temporary file", (t) => {
  const root = mkdtempSync(join(tmpdir(), "savalet-plugin-settings-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "plugin-settings.json");
  const store = createPluginSettingsStore({ data_dir: root, storage_path: path });
  store.update("blog-public", { enabled: true });
  rmSync(path);
  // A destination directory makes atomic rename fail after the temporary write.
  mkdirSync(path);
  assert.throws(() => store.update("blog-public", { enabled: false }));
  assert.equal(store.get("blog-public")?.enabled, true);
  assert.deepEqual(readdirSync(root), ["plugin-settings.json"]);
});
