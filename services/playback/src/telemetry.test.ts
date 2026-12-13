import {
  KafkaTelemetryPublisher,
  type PlaybackTelemetryEvent,
  type TelemetryProducer,
} from './telemetry';

function fakeProducer(): TelemetryProducer & { sent: unknown[]; closed: boolean } {
  const fake = {
    sent: [] as unknown[],
    closed: false,
    send(request: unknown) {
      fake.sent.push(request);
      return Promise.resolve();
    },
    close() {
      fake.closed = true;
      return Promise.resolve();
    },
  };
  return fake;
}

const event = (titleId: string): PlaybackTelemetryEvent => ({
  eventId: '0b8a4f0e-2a7e-4d6b-9a52-0c3b8f8f2a10',
  type: 'START',
  sessionId: 's-1',
  userId: 'u-1',
  titleId,
  startupMs: 900,
  occurredAt: '2026-12-13T10:00:00.000Z',
});

describe('KafkaTelemetryPublisher', () => {
  it('sends each event as JSON keyed by title id, waiting for all replicas', async () => {
    const producer = fakeProducer();
    const publisher = new KafkaTelemetryPublisher(producer, 'playback.events');

    await publisher.publish([event('t-1'), event('t-2')]);

    expect(producer.sent).toEqual([
      {
        acks: -1,
        messages: [
          { topic: 'playback.events', key: 't-1', value: JSON.stringify(event('t-1')) },
          { topic: 'playback.events', key: 't-2', value: JSON.stringify(event('t-2')) },
        ],
      },
    ]);
  });

  it('skips empty batches and closes the producer on shutdown', async () => {
    const producer = fakeProducer();
    const publisher = new KafkaTelemetryPublisher(producer, 'playback.events');
    await publisher.publish([]);
    await publisher.onApplicationShutdown();
    expect(producer.sent).toEqual([]);
    expect(producer.closed).toBe(true);
  });
});
