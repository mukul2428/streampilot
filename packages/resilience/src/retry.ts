export interface RetryPolicy {
  /** Retries after the first attempt. 2 means up to 3 attempts. */
  retries: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  retries: 2,
  baseDelayMs: 100,
  maxDelayMs: 2_000,
};

/**
 * Exponential backoff with "full jitter": a random delay between 0 and
 * min(maxDelay, base * 2^attempt). The jitter spreads clients out so they do not
 * all retry at once against a dependency that is recovering.
 */
export function backoffDelay(
  attempt: number,
  policy: Pick<RetryPolicy, 'baseDelayMs' | 'maxDelayMs'>,
  random: () => number = Math.random,
): number {
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** attempt);
  return Math.round(random() * ceiling);
}

export interface RetryEvent {
  /** The retry about to run, counted from 1. */
  retry: number;
  delayMs: number;
  error: unknown;
}

export interface RetryOptions extends Partial<RetryPolicy> {
  /** Return false to stop retrying and rethrow. Defaults to retrying every error. */
  shouldRetry?: (error: unknown, attempt: number) => boolean;
  /** Override the computed delay, e.g. from a Retry-After header. Return undefined to keep it. */
  delayFor?: (error: unknown, attempt: number) => number | undefined;
  onRetry?: (event: RetryEvent) => void;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

export async function withRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const policy: RetryPolicy = {
    retries: options.retries ?? DEFAULT_RETRY_POLICY.retries,
    baseDelayMs: options.baseDelayMs ?? DEFAULT_RETRY_POLICY.baseDelayMs,
    maxDelayMs: options.maxDelayMs ?? DEFAULT_RETRY_POLICY.maxDelayMs,
  };
  const shouldRetry = options.shouldRetry ?? (() => true);
  const sleep = options.sleep ?? defaultSleep;

  for (let attempt = 0; ; attempt++) {
    try {
      return await operation(attempt);
    } catch (error) {
      if (attempt >= policy.retries || !shouldRetry(error, attempt)) {
        throw error;
      }
      const override = options.delayFor?.(error, attempt);
      const delayMs =
        override === undefined
          ? backoffDelay(attempt, policy)
          : Math.min(override, policy.maxDelayMs);
      options.onRetry?.({ retry: attempt + 1, delayMs, error });
      await sleep(delayMs);
    }
  }
}
