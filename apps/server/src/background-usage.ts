import type { LlmGateway } from "@savalet/llm-gateway";

// One counter per active minute, no prompts, identifiers, endpoints or timers.
// "nonlocal" includes user-managed proxies where billing cannot be determined.
export function createBackgroundUsage(now: () => number) {
  const minutes = new Map<number, { calls: number; tokens: number; nonlocal: number }>();
  function sweep() {
    const current = Math.floor(now() / 60_000);
    for (const minute of minutes.keys()) {
      if (minute > current || minute <= current - 60) minutes.delete(minute);
    }
    return current;
  }
  return {
    wrap(service: LlmGateway, local: (tier: "fast" | "main") => boolean): LlmGateway {
      return {
        async generate(...args) {
          // Classify before awaiting the request. The owner may change routing while it runs.
          const offline = local(args[1].model_tier === "main" ? "main" : "fast");
          const response = await service.generate(...args);
          const minute = sweep();
          const row = minutes.get(minute) ?? { calls: 0, tokens: 0, nonlocal: 0 };
          const count = (n: number) => Number.isSafeInteger(n) && n > 0 ? n : 0;
          const tokens = count(response.usage?.input_tokens) + count(response.usage?.output_tokens);
          row.calls++;
          row.tokens += tokens;
          if (!offline) row.nonlocal += tokens;
          minutes.set(minute, row);
          return response;
        },
      };
    },
    snapshot() {
      sweep();
      const total = { calls: 0, tokens: 0, nonlocal: 0 };
      for (const row of minutes.values()) {
        total.calls += row.calls;
        total.tokens += row.tokens;
        total.nonlocal += row.nonlocal;
      }
      return total;
    },
  };
}
