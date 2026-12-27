import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../../scripts/plugin.mjs", import.meta.url));

function fixture(t: TestContext, standalone = false) {
  const root = mkdtempSync(join(tmpdir(), "plugin-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = standalone ? join(root, "scripts", "plugin.mjs") : cli;
  if (standalone) {
    mkdirSync(join(root, "scripts"));
    copyFileSync(cli, script);
  }
  function run(status: number, ...args: string[]) {
    const p = spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8", timeout: 10_000 });
    assert.ifError(p.error);
    assert.equal(p.status, status, args[0] + " " + p.stderr + p.stdout);
    return p.stdout + p.stderr;
  }
  return { root, run };
}

test("init requires a new local directory and check never executes plugin files", t => {
  const { root, run } = fixture(t);
  run(0, "--help");
  run(2, "init");
  run(2, "check", ".", "--id", "example");
  run(1, "check", "missing");
  run(1, "init", "broken", "--id", "../name");
  assert.equal(existsSync(join(root, "broken")), false);
  mkdirSync(join(root, "taken"));
  run(1, "init", "taken");
  run(0, "init", "example");
  const sentinel = join(root, "unsafe");
  writeFileSync(join(root, "example", "index.js"),
    "process.getBuiltinModule('node:fs').writeFileSync(" + JSON.stringify(sentinel) + ", 'executed')");
  run(1, "check", "example");
  assert.equal(existsSync(sentinel), false);
});

test("directory links and their children cannot be read or initialized", t => {
  const { root, run } = fixture(t);
  run(0, "init", "template");
  symlinkSync(join(root, "template"), join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
  run(1, "check", "alias");
  run(1, "init", join("alias", "hidden"));
  assert.equal(existsSync(join(root, "template", "hidden")), false);
});

test("fresh template is accepted by the Savalet importer, including references", async t => {
  const { parseVendor } = await import("../../../apps/server/src/extensions/vendor.ts");
  const { root, run } = fixture(t);
  const dir = join(root, "阅读 笔记");
  run(0, "init", dir, "--id", "reading-notes");
  const result = run(0, "check", dir);
  assert.match(result, /检查通过/);
  assert.doesNotMatch(result, /基础检查模式/);
  const files = Object.fromEntries(["savalet.plugin.json", "skills/notes/SKILL.md", "skills/notes/references/outline.md"]
    .map(name => [name, readFileSync(join(dir, name), "utf8")]));
  const parsed = parseVendor(files, "阅读 笔记");
  assert.equal(parsed.package_id, "reading-notes");
  assert.equal(parsed.resources.length, 1);
  assert.equal(parsed.resources[0]?.kind, "skill");
  assert.match(parsed.resources[0]!.references["references/outline.md"]!, /待核对/);
  const notes = join(dir, "skills", "notes", "references", "outline.md");
  writeFileSync(notes, "# 个人格式");
  run(1, "init", dir, "--id", "changed");
  assert.equal(readFileSync(notes, "utf8"), "# 个人格式");
  assert.match(run(0, "check", dir), /检查通过/);
});

test("check rejects malformed metadata, oversized files, non-UTF8 and linked content", t => {
  const { root, run } = fixture(t);
  run(0, "init", "demo");
  const dir = join(root, "demo");
  const manifest = join(dir, "savalet.plugin.json");
  const contents = readFileSync(manifest, "utf8");
  for (const data of ["{}", "{broken", contents.replace("skills/notes", "../notes"),
    contents.replace('"schema": 1', '"schema": 2')]) {
    writeFileSync(manifest, data);
    run(1, "check", dir);
  }
  writeFileSync(manifest, contents);
  const notes = join(dir, "skills", "notes", "references", "outline.md");
  writeFileSync(notes, Buffer.from([0xff, 0xff]));
  run(1, "check", dir);
  writeFileSync(notes, "x".repeat(128 * 1024 + 1));
  run(1, "check", dir);
  for (const name of ["outline", "other", "third"]) {
    writeFileSync(join(dir, "skills", "notes", "references", name + ".md"), "x".repeat(110 * 1024));
  }
  run(1, "check", dir);
  writeFileSync(notes, "ordinary");
  linkSync(notes, join(root, "hardlink.md"));
  run(1, "check", dir);
});

test("without installed dependencies the CLI checks template files and labels its limited mode", t => {
  const { root, run } = fixture(t, true);
  assert.match(run(0, "init", "demo"), /基础检查模式/);
  assert.match(run(0, "check", "demo"), /基础检查模式/);
  const dir = join(root, "demo");
  const manifest = join(dir, "savalet.plugin.json");
  const content = JSON.parse(readFileSync(manifest, "utf8"));
  mkdirSync(join(dir, "prompts"));
  writeFileSync(join(dir, "prompts", "review.md"), "请核对出处。");
  run(1, "check", "demo");
  writeFileSync(manifest, JSON.stringify({ ...content, prompts: ["prompts/review.md"] }));
  run(0, "check", "demo");
  writeFileSync(join(dir, "skills", "notes", "SKILL.md"), "---\nname: notes\n---\n");
  run(1, "check", "demo");
});

test("both check modes accept the documented plugin and a single-file skill", t => {
  const example = fileURLToPath(new URL("../../../examples/vendor/meeting-notes", import.meta.url));
  const full = fixture(t);
  const basic = fixture(t, true);
  assert.match(basic.run(0, "check", example), /基础检查模式/);
  assert.doesNotMatch(full.run(0, "check", example), /基础检查模式/);
  const dir = join(basic.root, "single");
  mkdirSync(join(dir, "skills"), { recursive: true });
  mkdirSync(join(dir, "prompts"));
  writeFileSync(join(dir, "savalet.plugin.json"), JSON.stringify({
    schema: 1, id: "notes", version: "1.0.0", name: "Notes", description: "Study guide",
    skills: ["skills/simple.md"], prompts: ["prompts/check.md"],
  }));
  writeFileSync(join(dir, "skills", "simple.md"), "---\nname: simple\ndescription: Study\n---\nOutline the article.");
  const prompt = join(dir, "prompts", "check.md");
  writeFileSync(prompt, "---\r\ndescription: Review the notes\r\n---\r\nVerify each source.");
  for (const cli of [basic, full]) cli.run(0, "check", dir);
  writeFileSync(prompt, "---\ndescription: Review\ndisable-model-invocation: true\n---\nManual only.");
  for (const cli of [basic, full]) cli.run(1, "check", dir);
  writeFileSync(prompt, "---\ndescription: Review\n---\n ");
  for (const cli of [basic, full]) cli.run(1, "check", dir);
});
