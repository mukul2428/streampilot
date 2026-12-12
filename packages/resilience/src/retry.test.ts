import { backoffDelay, withRetry } from './retry';

describe('backoffDelay', () => {
  const policy = { baseDelayMs: 100, maxDelayMs: 1_000 };

  it('grows exponentially and is capped at maxDelayMs', () => {
    const max = () => 1;
    expect([0, 1, 2, 3, 4, 10].map((attempt) => backoffDelay(attempt, policy, max))).toEqual([
      100, 200, 400, 800, 1_000, 1_000,
    ]);
  });

  it('applies full jitter between 0 and the ceiling', () => {
    expect(backoffDelay(2, policy, () => 0)).toBe(0);
    expect(backoffDelay(2, policy, () => 0.5)).toBe(200);
  });
});

describe('withRetry', () => {
  const noSleep = jest.fn(() => Promise.resolve());

  it('returns the first success', async () => {
    const operation = jest.fn().mockResolvedValue('ok');
    await expect(withRetry(operation, { sleep: noSleep })).resolves.toBe('ok');
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('retries up to `retries` times and then rethrows the last error', async () => {
    const operation = jest
      .fn<Promise<string>, [number]>()
      .mockRejectedValueOnce(new Error('1'))
      .mockRejectedValueOnce(new Error('2'))
      .mockRejectedValueOnce(new Error('3'));
    const onRetry = jest.fn();

    await expect(withRetry(operation, { retries: 2, sleep: noSleep, onRetry })).rejects.toThrow(
      '3',
    );
    expect(operation.mock.calls.map(([attempt]) => attempt)).toEqual([0, 1, 2]);
    expect(onRetry.mock.calls.map(([event]) => (event as { retry: number }).retry)).toEqual([1, 2]);
  });

  it('stops when shouldRetry says no', async () => {
    const operation = jest.fn().mockRejectedValue(new Error('fatal'));
    await expect(
      withRetry(operation, { retries: 5, sleep: noSleep, shouldRetry: () => false }),
    ).rejects.toThrow('fatal');
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('uses delayFor when given, capped at maxDelayMs', async () => {
    const sleep = jest.fn(() => Promise.resolve());
    const operation = jest.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValue('ok');

    await withRetry(operation, { sleep, maxDelayMs: 500, delayFor: () => 60_000 });
    expect(sleep).toHaveBeenCalledWith(500);
  });

  it('waits with real timers by default', async () => {
    const operation = jest.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValue('ok');
    await expect(withRetry(operation, { baseDelayMs: 1, maxDelayMs: 1 })).resolves.toBe('ok');
  });
});
