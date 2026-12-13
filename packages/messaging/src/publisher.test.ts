import { type EventBridgeClient, type PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { createEvent, EVENT_SOURCES, type StreamPilotEvent } from '@streampilot/contracts';
import { EventBridgePublisher, EventPublishError } from './publisher';

function event(slug: string): StreamPilotEvent {
  return createEvent(
    'TitlePublished.v1',
    {
      titleId: '11111111-1111-4111-8111-111111111111',
      slug,
      publishedAt: '2026-12-13T00:00:00.000Z',
      publishedBy: 'u-editor',
    },
    { source: EVENT_SOURCES.catalog },
  );
}

/** A stand-in client that records calls and answers with `reply`. */
function fakeClient(reply: (entries: number) => object): {
  client: EventBridgeClient;
  batches: number[];
} {
  const batches: number[] = [];
  const client = {
    send: (command: PutEventsCommand) => {
      const count = command.input.Entries?.length ?? 0;
      batches.push(count);
      return Promise.resolve(reply(count));
    },
  } as unknown as EventBridgeClient;
  return { client, batches };
}

describe('EventBridgePublisher', () => {
  it('splits more than 10 events into several calls', async () => {
    const { client, batches } = fakeClient(() => ({ FailedEntryCount: 0, Entries: [] }));
    const events = Array.from({ length: 23 }, (_, index) => event(`t-${index}`));

    await new EventBridgePublisher(client, 'bus').publish(...events);

    expect(batches).toEqual([10, 10, 3]);
  });

  it('throws when EventBridge rejects some entries, naming them', async () => {
    const { client } = fakeClient(() => ({
      FailedEntryCount: 1,
      Entries: [{ EventId: 'ok' }, { ErrorCode: 'ThrottlingException', ErrorMessage: 'slow down' }],
    }));
    const [first, second] = [event('a'), event('b')];

    const failure = new EventBridgePublisher(client, 'bus').publish(first, second);

    await expect(failure).rejects.toBeInstanceOf(EventPublishError);
    await expect(failure).rejects.toMatchObject({
      failed: [{ id: second.id, code: 'ThrottlingException', message: 'slow down' }],
    });
  });
});
