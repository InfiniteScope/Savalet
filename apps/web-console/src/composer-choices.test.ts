import assert from "node:assert/strict";
import test from "node:test";
import { autoWriteScope, composerModel, resolveWriteChoice, workspaceOptions } from "./client/lib/composer-choices.ts";
import type { KnowledgePartitionInfo } from "./client/lib/types.ts";
import { allFrozen, folderLabel, activityExplanation, folderScopeKey } from "./client/lib/folder-activity.ts";

test("model selection follows the saved route on reload, later fixed-model changes and smart routing", () => {
  const fixed = { smart_routing_enabled: false, main_model_id: "main-id", fast_model_id: "fast-id", default_model_id: "first" };
  assert.equal(composerModel(), "auto");
  assert.equal(composerModel(fixed), "first");
  assert.equal(composerModel({ ...fixed, default_model_id: "second" }), "second");
  assert.equal(composerModel({ ...fixed, smart_routing_enabled: true }), "auto");
  assert.equal(composerModel({ ...fixed, default_model_id: null }), "main-id");
  assert.equal(composerModel({ ...fixed, default_model_id: null, main_model_id: null }), "fast-id");
});

function partition(id: string, name: string, allow = true): KnowledgePartitionInfo {
  return {
    id, name, scope: "ws:" + id, group_id: "g1", file_count: 5, indexed_count: 4, created_at: "", updated_at: "",
    roots: [{
      workspace_id: "ws_" + id, name: "Paper Notes", path: "C:/private/" + id, allow_owner_write: allow,
      added_at: "", file_count: 5, indexed_count: 4,
    }],
  };
}

test("workspace search uses group, workspace and folder names without matching absolute paths", () => {
  const items = [partition("a", "Agent 工程"), partition("b", "课程记录")];
  const groups = [{ id: "g1", name: "学习", created_at: "", updated_at: "" }];
  const ids = (q: string) => workspaceOptions(items, groups, q, "全部知识库").map(o => o.id);
  assert.deepEqual(ids("  "), ["", "a", "b"]);
  assert.deepEqual(ids("知识"), [""]);
  assert.deepEqual(ids("学习  Ａｇｅｎｔ noTES"), ["a"]);
  assert.deepEqual(ids("paper"), ["a", "b"]);
  assert.deepEqual(ids("private"), []);
});

test("frozen roots stay visible but stop being active targets, manual updates leave search and permissions alone", () => {
  const a = partition("a", "A");
  const b = partition("b", "B");
  const roots = [a.roots[0]!, b.roots[0]!];
  const scope = () => autoWriteScope("chat1", "", [a, b], true);
  const before = scope();
  assert.ok(before);
  const key = folderScopeKey([a, b]);
  Object.assign(roots[0]!, { frozen: false, auto_update: false });
  assert.equal(folderScopeKey([a, b]), key);
  assert.equal(scope(), before);
  assert.equal(folderLabel(a.roots, true), "Manual updates");
  assert.equal(folderLabel(a.roots, false), "手动更新");
  roots[0]!.frozen = true;
  assert.notEqual(folderScopeKey([a, b]), key);
  assert.equal(allFrozen(a.roots), true);
  assert.equal(allFrozen(roots), false);
  assert.equal(allFrozen([]), false);
  assert.equal(scope(), autoWriteScope("chat1", "", [b], true));
  assert.equal(roots[0]!.allow_owner_write, true);
  assert.match(activityExplanation(roots[0]!, true), /manual/);
  assert.match(folderLabel(roots, false), /1 个已冻结/);
  assert.match(activityExplanation({activity_error:"unavailable"}, true), /Refresh/);
  assert.match(activityExplanation({activity_error:"unsupported"}, false), /更新本地/);
});

test("automatic writing requires a currently writable scope and resets on chat, partition or target changes", () => {
  const a = partition("a", "A");
  const b = partition("b", "B", false);
  const c = { ...partition("c", "C"), protected: true };
  const items = [a, b, c];
  const scope = autoWriteScope("chat1", "a", items, true);
  assert.ok(scope);
  assert.equal(scope, autoWriteScope("chat1", "a", [{ ...a, indexed_count: 5 }, b], true));
  assert.equal(autoWriteScope("chat1", "a", items, false), null);
  for (const id of ["b", "c", "gone"]) assert.equal(autoWriteScope("chat1", id, items, true), null);
  const choice = { autoWriteScope: scope };
  assert.equal(resolveWriteChoice(choice, scope, "controlled_write"), "auto_write");
  assert.equal(resolveWriteChoice("read_only", scope, "controlled_write"), "read_only");
  const moved = { ...a, roots: a.roots.map(root => ({ ...root, path: "C:/other" })) };
  for (const changed of [null, autoWriteScope("chat2", "a", items, true),
    autoWriteScope("chat1", "", items, true), autoWriteScope("chat1", "a", [moved], true)]) {
    assert.equal(resolveWriteChoice(choice, changed, "controlled_write"), "controlled_write");
    assert.equal(resolveWriteChoice(choice, changed, "read_only"), "read_only");
  }
  const all = autoWriteScope("chat1", "", [a, partition("d", "D")], true);
  assert.equal(all, autoWriteScope("chat1", "", [partition("d", "D"), a], true));
  assert.notEqual(all, autoWriteScope("chat1", "", [a], true));
});
