import CircuitBreaker from 'opossum';
import {
  CircuitOpenError,
  HttpError,
  isDependencyFailure,
  isTransientError,
  NetworkError,
  TimeoutError,
} from './errors';
import { DEFAULT_RETRY_POLICY, withRetry, type RetryPolicy } from './retry';

export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Methods that are safe to repeat. POST and PATCH retry only when the caller opts in. */
const IDEMPOTENT_METHODS: ReadonlySet<HttpMethod> = new Set(['GET', 'HEAD', 'PUT', 'DELETE']);

export interface CircuitBreakerSettings {
  /** Failure percentage in the rolling window that opens the breaker. */
  errorThresholdPercentage: number;
  /** How long the breaker stays open before letting one trial request through. */
  resetTimeoutMs: number;
  /** Minimum calls in the window before the breaker may open. */
  volumeThreshold: number;
  rollingWindowMs: number;
}

export const DEFAULT_CIRCUIT_BREAKER: CircuitBreakerSettings = {
  errorThresholdPercentage: 50,
  resetTimeoutMs: 10_000,
  volumeThreshold: 10,
  rollingWindowMs: 10_000,
};

export type HttpClientEvent =
  | {
      type: 'retry';
      client: string;
      method: HttpMethod;
      url: string;
      retry: number;
      delayMs: number;
      error: unknown;
    }
  | { type: 'breaker'; client: string; state: BreakerState };

export type BreakerState = 'closed' | 'open' | 'half-open';

type HeaderValues = Record<string, string>;

export interface HttpClientOptions {
  /** Dependency name, used for the breaker and in events, e.g. "catalog". */
  name: string;
  baseUrl: string;
  /** Per-attempt timeout. */
  timeoutMs?: number;
  retry?: Partial<RetryPolicy>;
  circuitBreaker?: Partial<CircuitBreakerSettings>;
  /** Headers on every request. A function runs per request, e.g. to mint a short-lived token. */
  headers?: HeaderValues | (() => HeaderValues | Promise<HeaderValues>);
  /** Hook for logs and metrics. */
  onEvent?: (event: HttpClientEvent) => void;
  fetch?: typeof fetch;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  headers?: HeaderValues;
  timeoutMs?: number;
  /** Allow retries for POST/PATCH, e.g. when the request carries an idempotency key. */
  idempotent?: boolean;
  signal?: AbortSignal;
}

interface PreparedRequest {
  method: HttpMethod;
  url: string;
  headers: HeaderValues;
  body: string | undefined;
  timeoutMs: number;
  signal: AbortSignal | undefined;
}

function isOpenBreakerError(error: unknown): boolean {
  return error instanceof Error && (error as Error & { code?: string }).code === 'EOPENBREAKER';
}

/** Retry-After is either delay-seconds or an HTTP date. */
export function parseRetryAfter(
  value: string | null,
  now: number = Date.now(),
): number | undefined {
  if (value === null || value.trim() === '') {
    return undefined;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000);
  }
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

async function readBody(response: Response): Promise<unknown> {
  if (response.status === 204 || response.status === 205) {
    return undefined;
  }
  const text = await response.text();
  if (text === '') {
    return undefined;
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('json')) {
    return text;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // A body labelled JSON that does not parse: keep the raw text for the error message.
    return text;
  }
}

/**
 * HTTP client for calls between services. Each attempt has a timeout and runs
 * through a circuit breaker; transient failures of idempotent requests are retried
 * with jittered backoff. An open breaker fails fast with CircuitOpenError and is
 * never retried, so a dead dependency costs one quick rejection rather than
 * N timeouts.
 */
export class HttpClient {
  private readonly breaker: CircuitBreaker<[PreparedRequest]>;
  private readonly timeoutMs: number;
  private readonly retryPolicy: RetryPolicy;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: HttpClientOptions) {
    this.timeoutMs = options.timeoutMs ?? 3_000;
    this.retryPolicy = { ...DEFAULT_RETRY_POLICY, ...options.retry };
    this.fetchImpl = options.fetch ?? fetch;
    const breaker = { ...DEFAULT_CIRCUIT_BREAKER, ...options.circuitBreaker };

    this.breaker = new CircuitBreaker((request: PreparedRequest) => this.attempt(request), {
      name: options.name,
      // Each attempt enforces its own timeout via AbortSignal, so the breaker's timer is off.
      timeout: false,
      errorThresholdPercentage: breaker.errorThresholdPercentage,
      resetTimeout: breaker.resetTimeoutMs,
      volumeThreshold: breaker.volumeThreshold,
      rollingCountTimeout: breaker.rollingWindowMs,
      // Returning true means "do not count this error as a failure".
      errorFilter: (error: unknown) => !isDependencyFailure(error),
    });
    this.breaker.on('open', () => {
      this.emit({ type: 'breaker', client: options.name, state: 'open' });
    });
    this.breaker.on('halfOpen', () => {
      this.emit({ type: 'breaker', client: options.name, state: 'half-open' });
    });
    this.breaker.on('close', () => {
      this.emit({ type: 'breaker', client: options.name, state: 'closed' });
    });
  }

  get breakerState(): BreakerState {
    if (this.breaker.opened) return 'open';
    if (this.breaker.halfOpen) return 'half-open';
    return 'closed';
  }

  get<T>(path: string, options?: RequestOptions): Promise<T> {
    return this.request<T>('GET', path, options);
  }

  post<T>(path: string, body?: unknown, options?: RequestOptions): Promise<T> {
    return this.request<T>('POST', path, { ...options, body });
  }

  put<T>(path: string, body?: unknown, options?: RequestOptions): Promise<T> {
    return this.request<T>('PUT', path, { ...options, body });
  }

  patch<T>(path: string, body?: unknown, options?: RequestOptions): Promise<T> {
    return this.request<T>('PATCH', path, { ...options, body });
  }

  delete<T>(path: string, options?: RequestOptions): Promise<T> {
    return this.request<T>('DELETE', path, options);
  }

  async request<T>(method: HttpMethod, path: string, options: RequestOptions = {}): Promise<T> {
    const request = await this.prepare(method, path, options);
    const idempotent = options.idempotent ?? IDEMPOTENT_METHODS.has(method);

    const result = await withRetry(() => this.fire(request), {
      ...this.retryPolicy,
      shouldRetry: (error) => idempotent && isTransientError(error),
      delayFor: (error) => (error instanceof HttpError ? error.retryAfterMs : undefined),
      onRetry: ({ retry, delayMs, error }) => {
        this.emit({
          type: 'retry',
          client: this.options.name,
          method,
          url: request.url,
          retry,
          delayMs,
          error,
        });
      },
    });
    return result as T;
  }

  /** Stop the breaker's timers, e.g. on shutdown or at the end of a test. */
  shutdown(): void {
    this.breaker.shutdown();
  }

  private async prepare(
    method: HttpMethod,
    path: string,
    options: RequestOptions,
  ): Promise<PreparedRequest> {
    const url = new URL(path.replace(/^\//, ''), this.options.baseUrl.replace(/\/?$/, '/'));
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) {
        url.searchParams.set(key, String(value));
      }
    }

    const defaults =
      typeof this.options.headers === 'function'
        ? await this.options.headers()
        : (this.options.headers ?? {});
    const headers: HeaderValues = { accept: 'application/json', ...defaults, ...options.headers };

    let body: string | undefined;
    if (options.body !== undefined) {
      if (typeof options.body === 'string') {
        body = options.body;
      } else {
        body = JSON.stringify(options.body);
        headers['content-type'] ??= 'application/json';
      }
    }

    return {
      method,
      url: url.toString(),
      headers,
      body,
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      signal: options.signal,
    };
  }

  private async fire(request: PreparedRequest): Promise<unknown> {
    try {
      return await this.breaker.fire(request);
    } catch (error) {
      if (isOpenBreakerError(error)) {
        throw new CircuitOpenError(this.options.name);
      }
      throw error;
    }
  }

  private async attempt(request: PreparedRequest): Promise<unknown> {
    const timeout = AbortSignal.timeout(request.timeoutMs);
    const signal = request.signal ? AbortSignal.any([timeout, request.signal]) : timeout;

    try {
      const response = await this.fetchImpl(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body ?? null,
        signal,
      });
      const body = await readBody(response);
      if (!response.ok) {
        throw new HttpError(
          response.status,
          request.url,
          body,
          parseRetryAfter(response.headers.get('retry-after')),
        );
      }
      return body;
    } catch (error) {
      if (error instanceof HttpError) {
        throw error;
      }
      if (timeout.aborted) {
        throw new TimeoutError(request.url, request.timeoutMs);
      }
      if (request.signal?.aborted) {
        // The caller cancelled: pass their abort reason through, never retried.
        throw error;
      }
      throw new NetworkError(request.url, { cause: error });
    }
  }

  private emit(event: HttpClientEvent): void {
    this.options.onEvent?.(event);
  }
}

export function createHttpClient(options: HttpClientOptions): HttpClient {
  return new HttpClient(options);
}
