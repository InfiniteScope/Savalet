// @savalet doc_id=d_local_retry_code
// @savalet title=指数退避重试工具
// @savalet workspace_id=ws_savalet
// @savalet visibility=ws:savalet
// @savalet source_type=code
// @savalet published_at=2026-11-08T08:00:00Z
// @savalet updated_at=2026-11-16T09:30:00Z
// @savalet tags=["工具","重试","可靠性"]

export interface RetryOptions {
  /** 最大尝试次数，包含第一次调用。 */
  maxAttempts: number;
  /** 第一次退避等待的毫秒数。 */
  baseDelayMs: number;
  /** 退避倍数，通常取 2。 */
  factor: number;
  /** 单次等待上限，防止指数增长到不可接受的值。 */
  maxDelayMs: number;
  /** 是否加入随机抖动，避免多个客户端同时重试。 */
  jitter: boolean;
}

export const DEFAULT_RETRY_OPTIONS: RetryOptions = {
  maxAttempts: 4,
  baseDelayMs: 100,
  factor: 2,
  maxDelayMs: 2_000,
  jitter: true,
};

/**
 * 指数退避重试：第 n 次失败后等待 baseDelayMs * factor^(n-1)。
 * 只对调用方标记为可重试的错误生效，避免把参数错误反复重放。
 */
export async function retryWithBackoff<T>(
  operation: () => Promise<T>,
  isRetryable: (error: unknown) => boolean = () => true,
  options: Partial<RetryOptions> = {},
): Promise<T> {
  const config: RetryOptions = { ...DEFAULT_RETRY_OPTIONS, ...options };
  let lastError: unknown;

  for (let attempt = 1; attempt <= config.maxAttempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt === config.maxAttempts || !isRetryable(error)) {
        throw error;
      }

      const exponential = config.baseDelayMs * config.factor ** (attempt - 1);
      const capped = Math.min(exponential, config.maxDelayMs);
      const delay = config.jitter ? Math.round(capped * (0.5 + Math.random() * 0.5)) : capped;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  throw lastError;
}
