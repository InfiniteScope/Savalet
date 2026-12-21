import assert from "node:assert/strict";
import { test } from "node:test";
import type { UpdateState } from "./client/lib/api.ts";
import {
  bridgeRetryDelay, canRetryDownload, installerLink, manualDownload, nextAutoCheck,
  RELEASES_URL, resolveUpdate, resumeAutoChecks, updateMessage,
} from "./client/lib/desktop-updates.ts";

const base: UpdateState = { phase: "current", version: "0.2.1", mode: "check", received: 0, total: null };

test("the desktop installer points to an exact file on the main release, including after a failed download", () => {
  for (const phase of ["available", "download_failed", "ready"] as const) {
    const link = installerLink({ ...base, phase, next: "0.2.2" }, "Win32");
    assert.equal(link?.url, "https://github.com/InfiniteScope/Savalet/releases/download/v0.2.2/Savalet_0.2.2_x64-setup.exe");
    assert.equal(link?.checksums, RELEASES_URL + "/download/v0.2.2/SHA256SUMS");
    assert.equal(link?.current, false);
  }
  assert.equal(installerLink(base, "Win32")?.current, true);
  const builds = { "win-x64": { version: "0.2.10", preview: true } };
  const manual = installerLink(base, "Win32", builds);
  assert.match(updateMessage(base, false, manual), /0\.2\.10.*手动下载/);
  assert.match(updateMessage(base, true, manual), /0\.2\.10.*manual download/);
  const failed = { ...base, phase: "check_failed" as const };
  assert.equal(installerLink(failed, "Win32", builds)?.version, "0.2.10");
  assert.equal(installerLink({ ...base, next: "0.2.11" }, "Win32")?.version, base.version);
  assert.equal(installerLink({ ...base, phase: "available", next: "0.2.11" }, "Win32", builds)?.version, "0.2.11");
  assert.equal(installerLink({ ...base, phase: "available", next: "0.2.2" }, "Win32", builds)?.version, "0.2.10");
  assert.equal(installerLink(undefined, "Win32", builds)?.version, "0.2.10");
  for (const invalid of ["v2", "1.2.3/file", "2.1.2?url=x", "https://example.org", "1.1.1\n"]) {
    assert.equal(installerLink({ ...base, version: invalid, next: invalid }, "Win32"), undefined);
  }
});

test("native architecture selects matching macOS and Linux assets regardless of browser UA", () => {
  for (const [platform, arch, filename] of [
    ["macos", "aarch64", "Savalet-0.2.1-macOS-arm64.dmg"], ["macos", "x86_64", "Savalet-0.2.1-macOS-x64.dmg"],
    ["linux", "aarch64", "Savalet-0.2.1-Linux-arm64.deb"], ["linux", "x86_64", "Savalet-0.2.1-Linux-x64.deb"],
  ]) {
    assert.equal(installerLink({ ...base, platform, arch }, "Win32")?.url, RELEASES_URL + "/download/v0.2.1/" + filename);
  }
  assert.equal(installerLink(base, "MacIntel"), undefined);
  assert.equal(installerLink({ ...base, platform: "linux", arch: "mips" }, "Win32"), undefined);
});

test("a cold bridge gets a bounded backoff, without duplicating regular checks", () => {
  assert.deepEqual([0, 1, 2, 3, 4].map(n => bridgeRetryDelay(undefined, n)), [2000, 8000, 30000, 120000, null]);
  assert.equal(bridgeRetryDelay({ mode: "manual", phase: "idle" }, 0), null);
  assert.equal(bridgeRetryDelay({ mode: "download", phase: "idle" }, 0), 2000);
  for (const phase of ["current", "checking", "check_failed", "downloading", "disabled"] as const) {
    assert.equal(bridgeRetryDelay({ mode: "check", phase }, 0), null);
  }
});

test("leaving manual mode initiates a check only on an idle host", () => {
  for (const mode of ["check", "download"] as const) {
    assert.ok(resumeAutoChecks("manual", { mode, phase: "idle" }));
    assert.ok(!resumeAutoChecks(undefined, { mode, phase: "idle" }));
    assert.ok(!resumeAutoChecks(mode, { mode, phase: "idle" }));
    assert.ok(!resumeAutoChecks("manual", { mode, phase: "available" }));
  }
  assert.ok(!resumeAutoChecks("manual", { mode: "manual", phase: "idle" }));
});

test("failed checks get three short retries before the daily schedule, never in manual mode", () => {
  const day = 86_400_000;
  for (const mode of ["check", "download"] as const) {
    assert.equal(nextAutoCheck({ phase: "current", mode }, 0), day);
    assert.deepEqual([0, 1, 2, 3, 4].map(count => nextAutoCheck({ phase: "check_failed", mode }, count)),
      [900_000, 900_000, 900_000, day, day]);
    for (const phase of ["download_failed", "checking", "disabled", "ready"] as const) {
      assert.equal(nextAutoCheck({ phase, mode }, 0), null);
    }
  }
  for (const phase of ["idle", "current", "check_failed"] as const) {
    assert.equal(nextAutoCheck({ phase, mode: "manual" }, 0), null);
  }
});

test("download retries require a known candidate and a non-signature failure", () => {
  const failed: UpdateState = { ...base, phase: "download_failed", next: "0.2.2" };
  for (const issue of ["network", "download", "install"] as const) {
    assert.equal(canRetryDownload({ ...failed, issue }), true);
    assert.equal(canRetryDownload({ ...failed, issue, next: null }), false);
    assert.equal(canRetryDownload({ ...failed, issue, phase: "check_failed" }), false);
  }
  for (const issue of ["manifest", "signature", undefined, null] as const) {
    assert.equal(canRetryDownload({ ...failed, issue }), false);
  }
});

test("only a confirmed signature issue describes an invalid installer signature", () => {
  for (const en of [false, true]) {
    for (const phase of ["check_failed", "download_failed"] as const) {
      const messages = new Set<string>();
      for (const issue of [null, "network", "manifest", "download", "install", "signature"] as const) {
        const message = updateMessage({ ...base, phase, issue }, en);
        assert.equal(/签名|signature/i.test(message), issue === "signature");
        messages.add(message);
      }
      assert.equal(messages.size, 6);
      assert.doesNotMatch(updateMessage({ ...base, phase }, en), /签名|signature/i);
    }
  }
});

test("only a completed check reports the latest version and ignores stale failures", () => {
  assert.equal(updateMessage({ ...base, channel: "beta", issue: "signature" }, false), "已是最新版本");
  assert.match(updateMessage({ ...base, channel: "stable" }, true), /stable/);
  for (const en of [false, true]) {
    assert.match(updateMessage(base, en), /已是最新|up to date/i);
    for (const phase of ["idle", "disabled", "checking", "check_failed", "download_failed"] as const) {
      assert.doesNotMatch(updateMessage({ ...base, phase }, en), /已是最新|up to date/i);
    }
    assert.doesNotMatch(updateMessage({ ...base, issue: "signature" }, en), /签名|signature/i);
  }
});

test("a catalog-only shell checks its own architecture without authorizing native downloads", async () => {
  const raw = { ...base, phase: "disabled" as const, platform: "macos", arch: "aarch64" };
  const catalog = async () => ({
    "mac-arm64": { version: "0.2.10", preview: true },
    "win-x64": { version: base.version, preview: false },
  });
  const current = await resolveUpdate({ ...raw, version: "0.2.10" }, "auto", undefined, "Win32", catalog);
  assert.equal(current.phase, "current");
  const newer = await resolveUpdate(raw, "check", undefined, "Win32", catalog);
  assert.equal(newer.phase, "available");
  assert.equal(newer.next, "0.2.10");
  assert.equal(newer.installable, false);
  assert.equal(newer.can_download, false);
  assert.equal(nextAutoCheck(newer, 0), 86_400_000);
  assert.equal(installerLink(newer, "Win32")?.filename, "Savalet-0.2.10-macOS-arm64.dmg");
  for (const read of [async () => ({}), async () => { throw new Error("offline"); },
    async () => ({ "mac-arm64": { version: "0.2.1", preview: false } })]) {
    const failed = await resolveUpdate(raw, "auto", newer, "Win32", read);
    assert.equal(failed.phase, "check_failed");
    assert.equal(installerLink(failed, "Win32")?.version, newer.next);
  }
});

test("native hosts and manual catalog mode never make an extra automatic catalog request", async () => {
  const unexpected = async () => assert.fail("unexpected catalog request");
  const raw = { ...base, phase: "disabled" as const, mode: "manual" as const };
  const initial = await resolveUpdate(raw, "auto", undefined, "Win32", unexpected);
  assert.equal(initial.phase, "idle");
  assert.equal(nextAutoCheck(initial, 0), null);
  const changed = await resolveUpdate(raw, "mode-check", initial, "Win32", unexpected);
  assert.ok(resumeAutoChecks(initial.mode, changed));
  const native = { ...base, installable: false, can_download: true };
  assert.equal(await resolveUpdate(native, "auto", changed, "Win32", unexpected), native);
  for (const phase of ["ready", "saving", "saved"] as const) {
    const result = { ...native, phase, next: "0.2.2" };
    assert.match(updateMessage(result, false), /保存/);
    assert.equal(installerLink(result, "Win32")?.version, result.next);
  }
  assert.match(updateMessage({ ...native, phase: "ready", issue: "save" }, false), /未能保存/);
});

test("manual updates use the release list including pre-releases and platform-specific installers", () => {
  assert.equal(RELEASES_URL, "https://github.com/InfiniteScope/Savalet/releases");
  for (const en of [false, true]) {
    for (const platform of ["Win32", "Windows"]) {
      const { url, hint } = manualDownload(platform, en);
      assert.equal(url, "https://savalet.infinitescope.site/#windows");
      assert.match(hint, /Assets.*x64-setup\.exe/);
    }
    for (const [platform, suffix] of [["MacIntel", ".dmg"], ["Linux aarch64", ".deb"]]) {
      const { url, hint } = manualDownload(platform, en);
      assert.equal(url, "https://savalet.infinitescope.site/#beta");
      for (const term of [suffix, "x64", "arm64"]) assert.ok(hint.includes(term));
      assert.doesNotMatch(hint, /\.exe/);
    }
  }
});
