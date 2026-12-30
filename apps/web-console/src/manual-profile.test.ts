import assert from "node:assert/strict";
import test from "node:test";
import { matchingPreference } from "@savalet/contracts/profile-observation";
import { manualPreference, newManualKey, profileSourceLabel } from "./client/lib/manual-profile.ts";
import type { PreferenceForm } from "./client/lib/manual-profile.ts";
import type { ProfileEntry } from "./client/lib/types.ts";

const form: PreferenceForm = {
  scope: "domain:writing", category: "constraint", label: " ", value: " 保留原文里的例子。 ",
  aliasFrom: "", aliasTo: "", pinned: false,
};
const entry: ProfileEntry = {
  entry_id: "example", key: "writing_rule", scope: form.scope,
  category: form.category, value: "保留原文里的例子", status: "draft",
};

test("manual preferences capture a scoped rule without leaking fields from other categories", () => {
  assert.equal(manualPreference({ ...form, value: " \n" }), null);
  assert.deepEqual(manualPreference({ ...form, aliasFrom: "unused", aliasTo: "unused" }), {
    scope: form.scope, category: form.category, value: form.value.trim(), status: "active", pinned: false,
  });
  const alias = { ...form, category: "terminology", label: "unused", aliasFrom: " SV ", pinned: true } as const;
  assert.equal(manualPreference(alias), null);
  assert.deepEqual(manualPreference({ ...alias, aliasTo: "Savalet " }, true), {
    scope: alias.scope, category: alias.category, label: "SV → Savalet", value: "SV means Savalet",
    status: "active", pinned: true, meta: { alias_from: "SV", alias_to: "Savalet" },
  });
  assert.match(newManualKey(), /^explicit_[\da-f]{16}$/);
  assert.notEqual(newManualKey(), newManualKey());
});

test("same-scope duplicates link to the original item even across categories and review states", () => {
  const input = manualPreference(form)!;
  for (const status of ["active", "draft", "rejected"] as const) {
    const row = { ...entry, status, category: "communication" };
    assert.equal(matchingPreference([row], input), row);
  }
  assert.equal(matchingPreference([entry], { ...input, scope: "ws:other" }), undefined);
  assert.equal(matchingPreference([entry], { ...input, value: "不要保留原文里的例子" }), undefined);
  const existing = { ...entry, label: "API Notes" };
  assert.equal(matchingPreference([existing], { ...input, value: "Another note", label: "ＡＰＩ  notes" }), existing);
  const term = { ...entry, category: "terminology", meta: { alias_from: "SV", alias_to: "Savalet" } };
  const alias = manualPreference({ ...form, category: "terminology", aliasFrom: "sv", aliasTo: "New" })!;
  assert.equal(matchingPreference([term], alias), term);
});

test("external profile sources show known client names, never arbitrary session identifiers or paths", () => {
  const label = (source_session_id: string) => profileSourceLabel({ ...entry, evidence: { source_session_id } }, true);
  assert.equal(label("agent:opencode"), "OpenCode");
  assert.equal(label("agent:codex"), "Codex");
  assert.equal(label("agent:claude"), "Claude Code");
  assert.equal(label("agent:dsh"), "DSH");
  assert.equal(label("agent:dsh-desktop"), "DSH Desktop");
  assert.equal(label("agent:workbuddy"), "WorkBuddy");
  assert.equal(label("agent:mobile:" + "f".repeat(24)), "Paired phone");
  assert.equal(label("agent:mobile:other"), "External agent");
  assert.equal(label("agent:/home/private"), "External agent");
  assert.equal(label("manual_webui"), "");
});
