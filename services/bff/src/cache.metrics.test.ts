import { metrics } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { type Redis } from 'ioredis';
import { ResponseCache } from './cache';

const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
const provider = new MeterProvider({ readers: [reader] });

beforeAll(() => {
  // Set before the cache creates its counter (on first use).
  metrics.setGlobalMeterProvider(provider);
});
afterAll(async () => {
  await provider.shutdown();
  metrics.disable();
});

async function counted(): Promise<Record<string, number>> {
  const { resourceMetrics } = await reader.collect();
  const counts: Record<string, number> = {};
  for (const scope of resourceMetrics.scopeMetrics) {
    for (const metric of scope.metrics) {
      if (metric.descriptor.name !== 'streampilot.cache.requests') continue;
      for (const point of metric.dataPoints) {
        const { 'cache.kind': kind, 'cache.result': result } = point.attributes;
        counts[`${String(kind)}/${String(result)}`] = point.value as number;
      }
    }
  }
  return counts;
}

it('counts cache hits, misses and Redis errors by kind of key', async () => {
  const store = new Map<string, string>();
  let down = false;
  const redis = {
    get: (key: string) =>
      down ? Promise.reject(new Error('down')) : Promise.resolve(store.get(key) ?? null),
    set: (key: string, value: string) => {
      store.set(key, value);
      return Promise.resolve('OK');
    },
  } as unknown as Redis;
  const cache = new ResponseCache(redis);
  const load = () => Promise.resolve({ rails: [] });

  await cache.getOrLoad('bff:v1:home:WEB', 60, load); // miss, then stored
  await cache.getOrLoad('bff:v1:home:WEB', 60, load); // hit
  await cache.getOrLoad('bff:v1:home:WEB', 60, load); // hit
  down = true;
  await cache.getOrLoad('bff:v1:title:slug:orbit-heist', 60, load); // error, origin answers

  expect(await counted()).toEqual({ 'home/miss': 1, 'home/hit': 2, 'title/error': 1 });
});
