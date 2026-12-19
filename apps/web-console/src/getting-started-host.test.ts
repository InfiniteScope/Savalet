import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { saveHarnessSettings } from "./client/lib/api.ts";
import {
  evaluateGettingStartedAutoOpen,
  gettingStartedSaveFailedMessage,
  mergeFetchedHarnessSettings,
  mergeOnboardingSnapshot,
  resolveGuideCloseDestination,
  shouldBlockGlobalShortcuts,
  shouldPersistGettingStartedSeen,
  type GettingStartedAutoCheckInput,
} from "./client/lib/getting-started-host.ts";
import type { HarnessSettingsSnapshot } from "./client/lib/types.ts";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const CLIENT_DIR = join(SRC_DIR, "client");

function makeSnapshot(seen?: boolean): HarnessSettingsSnapshot {
  return {
    schema_version: "savalet.harness_settings.v1",
    updated_at: "2026-12-15T10:00:00.000Z",
    instructions: {
      tone: "partner",
      output_language: "auto",
      citation_density: "standard",
      custom_prompt: "Keep answers direct.",
    },
    orchestration: {
      max_agent_steps: 4,
      max_output_tokens: 0,
      temperature: 0.2,
      reasoning_effort: "auto",
      step_timeout_sec: 60,
      compaction_tail_turns: 4,
      enable_model_router_fallback: true,
    },
    safety: {
      default_permission_mode: "controlled_write",
      default_strict_grounding: false,
      allow_web_search: true,
      auto_extract_profile_drafts: true,
      auto_approve_local_agent_annotations: false,
    },
    ...(seen === undefined ? {} : { onboarding: { getting_started_seen: seen } }),
  };
}

function readyFreshInput(
  overrides: Partial<GettingStartedAutoCheckInput> = {},
): GettingStartedAutoCheckInput {
  return {
    authReady: true,
    ownerView: true,
    publicAtlasRoute: false,
    harnessLoaded: true,
    sessionsLoaded: true,
    harnessSettings: makeSnapshot(false),
    savedSessionsCount: 0,
    hasBlockingOverlay: false,
    guideOpen: false,
    autoDecided: false,
    ...overrides,
  };
}

test("evaluateGettingStartedAutoOpen gates on ownerView, data readiness, existing sessions, and overlays", () => {
  // Waits until auth, owner view, main workbench route, and both initial fetches settle
  assert.equal(evaluateGettingStartedAutoOpen(readyFreshInput({ authReady: false })), "wait");
  assert.equal(evaluateGettingStartedAutoOpen(readyFreshInput({ ownerView: false })), "wait");
  assert.equal(evaluateGettingStartedAutoOpen(readyFreshInput({ publicAtlasRoute: true })), "wait");
  assert.equal(evaluateGettingStartedAutoOpen(readyFreshInput({ harnessLoaded: false })), "wait");
  assert.equal(evaluateGettingStartedAutoOpen(readyFreshInput({ sessionsLoaded: false })), "wait");

  // Opens once for a fresh owner with no blocking overlays
  assert.equal(evaluateGettingStartedAutoOpen(readyFreshInput()), "open");

  // Skips on failure, legacy server missing onboarding, already seen, existing sessions, overlays, or StrictMode/re-render repeat
  assert.equal(evaluateGettingStartedAutoOpen(readyFreshInput({ harnessSettings: null })), "skip");
  assert.equal(
    evaluateGettingStartedAutoOpen(readyFreshInput({ harnessSettings: makeSnapshot(undefined) })),
    "skip",
  );
  assert.equal(
    evaluateGettingStartedAutoOpen(readyFreshInput({ harnessSettings: makeSnapshot(true) })),
    "skip",
  );
  assert.equal(evaluateGettingStartedAutoOpen(readyFreshInput({ savedSessionsCount: 1 })), "skip");
  assert.equal(evaluateGettingStartedAutoOpen(readyFreshInput({ hasBlockingOverlay: true })), "skip");
  assert.equal(evaluateGettingStartedAutoOpen(readyFreshInput({ guideOpen: true })), "skip");
  assert.equal(evaluateGettingStartedAutoOpen(readyFreshInput({ autoDecided: true })), "skip");
});

test("shouldPersistGettingStartedSeen avoids guest writes and redundant replay writes", () => {
  assert.equal(
    shouldPersistGettingStartedSeen({
      ownerView: true,
      harnessSettings: makeSnapshot(false),
      persistedLocally: false,
    }),
    true,
  );
  assert.equal(
    shouldPersistGettingStartedSeen({
      ownerView: false,
      harnessSettings: makeSnapshot(false),
      persistedLocally: false,
    }),
    false,
  );
  assert.equal(
    shouldPersistGettingStartedSeen({
      ownerView: true,
      harnessSettings: makeSnapshot(true),
      persistedLocally: false,
    }),
    false,
  );
  assert.equal(
    shouldPersistGettingStartedSeen({
      ownerView: true,
      harnessSettings: makeSnapshot(false),
      persistedLocally: true,
    }),
    false,
  );
});

test("resolveGuideCloseDestination returns replay dismissals to help and routes model CTA to models", () => {
  assert.equal(resolveGuideCloseDestination("auto", "dismiss"), null);
  assert.equal(resolveGuideCloseDestination("auto", "open_models"), "models");
  assert.equal(resolveGuideCloseDestination("replay", "dismiss"), "help");
  assert.equal(resolveGuideCloseDestination("replay", "open_models"), "models");
  assert.equal(resolveGuideCloseDestination(null, "dismiss"), null);
});

test("mergeOnboardingSnapshot preserves sibling section references to avoid clobbering unsaved drafts", () => {
  const prev = makeSnapshot(false);
  const incoming: HarnessSettingsSnapshot = {
    ...makeSnapshot(true),
    updated_at: "2026-12-15T10:05:00.000Z",
  };
  const merged = mergeOnboardingSnapshot(prev, incoming);

  assert.equal(merged.onboarding?.getting_started_seen, true);
  assert.equal(merged.updated_at, "2026-12-15T10:05:00.000Z");
  assert.equal(merged.instructions, prev.instructions);
  assert.equal(merged.orchestration, prev.orchestration);
  assert.equal(merged.safety, prev.safety);
  assert.equal(mergeOnboardingSnapshot(null, incoming), incoming);
});

test("mergeFetchedHarnessSettings prevents stale GET responses from regressing confirmed seen state", () => {
  const staleGet = makeSnapshot(false);
  const protectedSnap = mergeFetchedHarnessSettings(makeSnapshot(true), staleGet, true);
  assert.equal(protectedSnap.onboarding?.getting_started_seen, true);

  const freshGet = makeSnapshot(false);
  assert.equal(mergeFetchedHarnessSettings(null, freshGet, false), freshGet);
});

test("global shortcuts block while GettingStarted or other modal dialogs are open", () => {
  assert.equal(
    shouldBlockGlobalShortcuts({
      settingsOpen: false,
      guideOpen: false,
      loginOpen: false,
      approvalOpen: false,
    }),
    false,
  );
  assert.equal(
    shouldBlockGlobalShortcuts({
      settingsOpen: false,
      guideOpen: true,
      loginOpen: false,
      approvalOpen: false,
    }),
    true,
  );
  assert.equal(
    shouldBlockGlobalShortcuts({
      settingsOpen: true,
      guideOpen: false,
      loginOpen: false,
      approvalOpen: false,
    }),
    true,
  );
  assert.equal(
    shouldBlockGlobalShortcuts({
      settingsOpen: false,
      guideOpen: false,
      loginOpen: true,
      approvalOpen: false,
    }),
    true,
  );
  assert.equal(
    shouldBlockGlobalShortcuts({
      settingsOpen: false,
      guideOpen: false,
      loginOpen: false,
      approvalOpen: true,
    }),
    true,
  );

  assert.ok(gettingStartedSaveFailedMessage("zh").includes("引导"));
  assert.ok(gettingStartedSaveFailedMessage("en").includes("Guide"));
});

test("saveHarnessSettings sends minimal onboarding-only payload over authenticated same-origin API", async (t) => {
  let calledUrl = "";
  let calledInit: RequestInit | undefined;
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    calledUrl = url;
    calledInit = init;
    return Response.json({ settings: makeSnapshot(true) });
  });

  const res = await saveHarnessSettings({ onboarding: { getting_started_seen: true } });
  assert.equal(calledUrl, "/api/admin/harness-settings");
  assert.equal(calledInit?.method, "PUT");
  assert.equal(calledInit?.credentials, "same-origin");
  assert.deepEqual(JSON.parse(String(calledInit?.body)), {
    onboarding: { getting_started_seen: true },
  });
  assert.equal(res.settings.onboarding?.getting_started_seen, true);
});

test("App lazily loads GettingStarted on demand with fallback, wires onReplayGuide, shortcut blocking, and zero browser storage", () => {
  const hostSource = readFileSync(join(CLIENT_DIR, "lib", "getting-started-host.ts"), "utf8");
  assert.doesNotMatch(hostSource, /\b(?:localStorage|sessionStorage)\b/);
  assert.doesNotMatch(hostSource, /\bfetch\s*\(/);
  assert.doesNotMatch(hostSource, /dangerouslySetInnerHTML|\binnerHTML\b|\bstyle\s*=\s*\{/);

  const appSource = readFileSync(join(CLIENT_DIR, "App.tsx"), "utf8");
  assert.doesNotMatch(
    appSource,
    /import\s*\{\s*GettingStarted\s*\}\s*from\s*"\.\/components\/GettingStarted\.tsx"/,
    "GettingStarted 必须按需懒加载，避免直接打入主包",
  );
  assert.match(appSource, /lazy<ComponentType<GettingStartedHostProps>>\(\(\)\s*=>\s*import\("\.\/components\/GettingStarted\.tsx"\)/);
  assert.match(appSource, /\.then\(\(mod\)\s*=>\s*\{[\s\S]*?default:\s*mod\.GettingStarted/);
  assert.match(appSource, /\.catch\(\(\)\s*=>\s*\{[\s\S]*?default:\s*GettingStartedLoadFallback/);
  assert.match(appSource, /onReplayGuide=\{handleReplayGuide\}/);
  assert.match(
    appSource,
    /\{guideOpen\s*\?\s*\(\s*<Suspense\s+fallback=\{null\}>\s*<LazyGettingStarted\s+language=\{language\}\s+onDismiss=\{handleDismissGuide\}\s+local=\{canManageLocal\}\s+desktop=\{health\?\.desktop_host === true\}\s+onNavigate=\{handleGuideTarget\}\s*\/>\s*<\/Suspense>\s*\)\s*:\s*null\}/,
  );
  assert.match(appSource, /openSettingsAt\("help"\)/);
  assert.match(appSource, /openSettingsAt\("models"\)/);
  assert.match(appSource, /saveHarnessSettings\(\{\s*onboarding:\s*\{\s*getting_started_seen:\s*true\s*\}\s*\}\)/);
  assert.match(appSource, /shouldBlockGlobalShortcuts\(\{/);
});
