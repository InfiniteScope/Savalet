import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { insideTestDirectory } from "./local-directory.ts";

test("test storage follows system temp aliases and rejects redirects outside the fixture", (t) => {
  const base = mkdtempSync(join(realpathSync.native(tmpdir()), "savalet-temp-root-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const temporary = join(base, "tmp");
  const physical = join(base, "private", "tmp");
  const other = join(base, "private", "tmp-other");
  mkdirSync(join(physical, "project"), { recursive: true });
  mkdirSync(other);
  symlinkSync(physical, temporary, "junction");
  symlinkSync(other, join(physical, "escaped"), "junction");
  assert.ok(insideTestDirectory(physical, temporary));
  assert.ok(insideTestDirectory(join(physical, "project", "new", "data"), temporary));
  assert.ok(insideTestDirectory(join(temporary, "project", "new"), physical));
  assert.ok(!insideTestDirectory(join(temporary, "escaped", "new"), temporary));
  assert.ok(!insideTestDirectory(other, temporary));
  assert.ok(!insideTestDirectory(physical, join(base, "missing")));
  rmSync(other, { recursive: true });
  assert.ok(!insideTestDirectory(join(temporary, "escaped", "new"), temporary));
});
