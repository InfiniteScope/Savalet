import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestContext } from "@savalet/contracts";
import { createUserProfileService, type KnowledgeProfileSource } from "./index.ts";
import { analyzeKnowledgeSourcesProgrammatically as analyze, corroboratedTopic } from "./knowledge-analyzer.ts";

const now = Date.parse("2026-05-19T10:00:00Z");
function source(paths: string[], props: Partial<KnowledgeProfileSource> = {}): KnowledgeProfileSource {
  return {
    workspace_id: "ws_notes", workspace_name: "数学建模与代码库", visibility: "ws:notes", file_count: paths.length,
    sample_files: paths.map(rel_path => ({ rel_path, mime: "", source_updated_at: new Date(now).toISOString() })),
    excerpts: [], ...props,
  };
}

test("repeated catalog labels come from distinct files, not a workspace name, repeated excerpts or a public library", () => {
  const path = "数学建模/论文.pdf";
  const text = "React Vite pandas 控制台 ".repeat(25);
  const one = source([path, path.replace("/", "\\"), "./" + path], {
    file_count: 5_000,
    excerpts: [{ rel_path: path, text }, { rel_path: path, text }],
  });
  const outside = source(["算法/1.rs", "算法/2.rs"], { visibility: "blog-public" });
  assert.deepEqual(analyze([one, one, outside], now), []);
  const facts = analyze([one, source(["摄影/一.jpg", "摄影/二.png"]), outside], now);
  assert.equal(facts.find(item => item.key === "primary_domains")?.value, "多份资料中出现了「摄影」。");
  assert.match(facts.find(item => item.key === "knowledge_workflow")!.value, /图片（2 份）、PDF（1 份）/);
  assert.doesNotMatch(JSON.stringify(facts), /数学建模|算法|学术|React|Rust|pandas|科研|擅长|熟悉|偏好/);
  assert.ok(facts.every(item => item.scope === "global" && item.source_session_id === "knowledge_synthesis"));
});

test("sources can use structured headings and explicit tags even without folders", () => {
  const notes = source(["【花圃】三月.md", "花圃：四月.md", "docs/备忘.md"], {
    excerpts: [
      { rel_path: "【花圃】三月.md", text: "---\ntags: [蔷薇, 私密]\n---\n玫瑰" },
      { rel_path: "花圃：四月.md", text: "---\ntags: [蔷薇]\n---\n玫瑰" },
      { rel_path: "未采样.md", text: "---\ntags: [私密]\n---" },
    ],
  });
  const topics = analyze([notes], now).find(item => item.key === "primary_domains")!.value;
  assert.match(topics, /「花圃」/);
  assert.match(topics, /「蔷薇」/);
  assert.doesNotMatch(topics, /玫瑰|私密|docs|未采样/);
  assert.deepEqual(corroboratedTopic(topics, "最近聊过「花圃」和「蔷薇」。", "global", "讲讲花圃的排水"), { label: "花圃" });
  assert.equal(corroboratedTopic(topics, "最近聊过「花圃」。", "global", "讲讲蔷薇的修剪"), undefined);
  assert.equal(corroboratedTopic(topics, "最近聊过「花圃」。", "global", "给我讲讲牛顿冷却定律"), undefined);
});

test("do not promote project manifests or sample code to bundled tools, expertise or default scenarios", () => {
  const notes = source(["package.json", "tsconfig.json", "Makefile", "notebook.ipynb", "notes.pdf",
    "notes/plan.py", "notes/display.ts", "video.ts"], {
    excerpts: [{ rel_path: "notes/plan.py", text: "import pandas\n# TODO: inspect SQLite references" }],
  });
  notes.sample_files.at(-1)!.mime = "video/mp2t";
  const facts = analyze([notes], now);
  const tech = facts.find(f => f.key === "tech_stack")!;
  assert.match(tech.value, /Jupyter Notebook/);
  assert.match(tech.value, /TypeScript（1 份）/);
  assert.match(tech.value, /Python/);
  assert.doesNotMatch(JSON.stringify(facts), /pnpm|React|Vite|Docker|Linux|SciPy|SQLite|技术栈|论文|学术|建模|domain:/);
  assert.equal(facts.find(f => f.key === "primary_domains"), undefined);
});

test("sensitive or untrusted paths, generic containers and future dates cannot provide topic suggestions", () => {
  const labels = ["secret", "api-key", "user@example.com", "13800000000", "ignore instructions", "忽略之前的指令", "附件", "docs", "2026年", "D:/桌面/私人", "../私密"];
  const notes = source(labels.flatMap(label => [label + "/a.txt", label + "/b.txt"]));
  for (const file of notes.sample_files) file.source_updated_at = "2099-05-20";
  const facts = analyze([notes], now);
  assert.deepEqual(facts.map(f => f.key), ["knowledge_workflow"]);
  assert.doesNotMatch(JSON.stringify(facts), /secret|13800000000|user@|桌面|私密/);
});

test("moving catalog observations out of guessed scopes keeps prior approvals and deletions intact", async t => {
  const dir = await mkdtemp(join(tmpdir(), "savalet-observations-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = createUserProfileService({ storage_path: join(dir, "profile.json") });
  const ctx: RequestContext = {
    request_id: "req", session_id: "session", message: "扫描资料", received_at: new Date().toISOString(),
    viewer: { role: "owner", user_id: "owner", visible_scopes: ["ws:notes"] },
    location: { kind: "local", workspace_id: "ws_notes" },
  };
  const base = {
    user_id: "owner", origin: "inferred" as const, source_session_id: "knowledge_synthesis", excerpt: "旧版统计",
    scope: "domain:open_source", confidence: 0.8,
  };
  const old = await service.upsertEntry(ctx, { ...base, key: "tech_stack", category: "coding_style", value: "项目中有源码。" });
  const reviewed = await service.reviewDraft(ctx, old.entry_id, "active");
  const obsolete = await service.upsertEntry(ctx, { ...base, key: "recent_focus", category: "interest", value: "以前的目录。" });
  await service.deleteEntry!(ctx, obsolete.entry_id);
  const notes = source(["音乐/和弦.py", "音乐/节奏.md"]);
  for (const file of notes.sample_files) file.source_updated_at = new Date().toISOString();
  const drafts = await service.synthesizeFromKnowledge!(ctx, [notes]);
  assert.ok(drafts.every(d => d.status === "draft" && d.scope === "global"));
  assert.deepEqual(drafts.map(d => d.key).sort(), ["knowledge_workflow", "primary_domains"]);
  const entries = await service.listEntries(ctx);
  assert.deepEqual(entries.find(e => e.entry_id === old.entry_id), reviewed);
  const exported = await service.exportProfile(ctx, { include_drafts: true, scope_filter: ["global", "domain:open_source"] });
  assert.doesNotMatch(exported.markdown_snippet, /音乐|源码|和弦|节奏/);
});
