import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { formatKeyComboParts, resolveShortcutMap } from "./client/lib/shortcuts.ts";

const CLIENT_DIR = join(dirname(fileURLToPath(import.meta.url)), "client");

function readClientFile(relPath: string): string {
  return readFileSync(join(CLIENT_DIR, relPath), "utf8");
}

test("UsageHelp displays resolved toggle_guide_lines shortcut across default, custom, and reset states", () => {
  // Default and reset states resolve to Mod+Shift+G and format cross-platform
  const defaults = resolveShortcutMap();
  assert.equal(defaults.toggle_guide_lines, "Mod+Shift+G");
  assert.deepEqual(formatKeyComboParts(defaults.toggle_guide_lines, false), ["Ctrl", "Shift", "G"]);
  assert.deepEqual(formatKeyComboParts(defaults.toggle_guide_lines, true), ["⌘", "⇧", "G"]);
  assert.equal(resolveShortcutMap({}).toggle_guide_lines, "Mod+Shift+G");

  // Custom override formats cross-platform
  const custom = resolveShortcutMap({ toggle_guide_lines: "Alt+G" });
  assert.equal(custom.toggle_guide_lines, "Alt+G");
  assert.deepEqual(formatKeyComboParts(custom.toggle_guide_lines, false), ["Alt", "G"]);
  assert.deepEqual(formatKeyComboParts(custom.toggle_guide_lines, true), ["⌥", "G"]);

  // SettingsModal keeps UsageHelp lazy-loaded and passes resolved toggle_guide_lines
  const settingsModal = readClientFile("components/SettingsModal.tsx");
  assert.match(settingsModal, /lazy\(\(\)\s*=>[\s\S]*?import\("\.\/UsageHelp\.tsx"\)/);
  assert.match(settingsModal, /resolveShortcutMap\(effectiveHarness\?\.shortcuts\)/);
  assert.match(settingsModal, /guideLinesShortcut=\{resolvedShortcuts\.toggle_guide_lines\}/);

  // UsageHelp accepts required guideLinesShortcut, formats via formatKeyComboParts, and drops hardcoded Mod+Shift+G
  const usageHelp = readClientFile("components/UsageHelp.tsx");
  assert.match(usageHelp, /guideLinesShortcut:\s*string;/);
  assert.match(usageHelp, /formatKeyComboParts\(guideLinesShortcut\)/);
  assert.match(usageHelp, /className="sv-help-kbd"/);
  assert.doesNotMatch(usageHelp, /\$MOD|\{\s*kbd:\s*"G"\s*\}/);
});
