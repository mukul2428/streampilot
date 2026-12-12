/** A response arrived with a non-2xx status. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
    readonly body: unknown,
    /** Parsed `Retry-After` header, if the server sent one. */
    readonly retryAfterMs?: number,
  ) {
    super(`HTTP ${status} from ${url}`);
    this.name = 'HttpError';
  }
}

/** The attempt took longer than its timeout and was aborted. */
export class TimeoutError extends Error {
  constructor(
    readonly url: string,
    readonly timeoutMs: number,
  ) {
    super(`Request to ${url} timed out after ${timeoutMs}ms`);
    this.name = 'TimeoutError';
  }
}

/** The request never got a response: connection refused, DNS failure, reset socket. */
export class NetworkError extends Error {
  constructor(
    readonly url: string,
    options: { cause: unknown },
  ) {
    super(`Network error calling ${url}`, options);
    this.name = 'NetworkError';
  }
}

/** The breaker is open: the call failed fast without reaching the dependency. */
export class CircuitOpenError extends Error {
  constructor(readonly breakerName: string) {
    super(`Circuit breaker "${breakerName}" is open`);
    this.name = 'CircuitOpenError';
  }
}

/** 408, 429 and the gateway errors are usually transient. Other 4xx/5xx are not retried. */
export const RETRYABLE_STATUS_CODES: ReadonlySet<number> = new Set([408, 429, 502, 503, 504]);

/** Whether an error is worth retrying, ignoring the method. Caller aborts and open breakers are not. */
export function isTransientError(error: unknown): boolean {
  if (error instanceof TimeoutError || error instanceof NetworkError) {
    return true;
  }
  return error instanceof HttpError && RETRYABLE_STATUS_CODES.has(error.status);
}

/** Whether an error says the dependency is unhealthy and should count toward opening the breaker. */
export function isDependencyFailure(error: unknown): boolean {
  if (error instanceof TimeoutError || error instanceof NetworkError) {
    return true;
  }
  // 4xx (429 included) means the dependency is up and answering: not a breaker failure.
  return error instanceof HttpError && error.status >= 500;
}
