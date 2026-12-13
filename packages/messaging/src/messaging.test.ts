import {
  CreateEventBusCommand,
  EventBridgeClient,
  PutRuleCommand,
  PutTargetsCommand,
} from '@aws-sdk/client-eventbridge';
import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { LocalstackContainer, type StartedLocalStackContainer } from '@testcontainers/localstack';
import { createEvent, EVENT_SOURCES, type StreamPilotEvent } from '@streampilot/contracts';
import {
  EventBridgePublisher,
  eventFromBody,
  InMemoryEventPublisher,
  SqsEventConsumer,
} from './index';

const BUS = 'test-bus';
const REGION = 'us-east-1';

function published(slug: string): StreamPilotEvent {
  return createEvent(
    'TitlePublished.v1',
    {
      titleId: '11111111-1111-4111-8111-111111111111',
      slug,
      publishedAt: new Date().toISOString(),
      publishedBy: 'u-editor',
    },
    { source: EVENT_SOURCES.catalog },
  );
}

describe('EventBridge → SQS', () => {
  let container: StartedLocalStackContainer;
  let sqs: SQSClient;
  let publisher: EventBridgePublisher;
  let queueUrl: string;
  let otherQueueUrl: string;

  beforeAll(async () => {
    container = await new LocalstackContainer('localstack/localstack:4.14')
      .withEnvironment({ SERVICES: 'events,sqs' })
      .start();
    const config = {
      region: REGION,
      endpoint: container.getConnectionUri(),
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    };
    const events = new EventBridgeClient(config);
    sqs = new SQSClient(config);

    await events.send(new CreateEventBusCommand({ Name: BUS }));
    // A short visibility timeout, so a failed message comes back quickly.
    queueUrl = (
      await sqs.send(
        new CreateQueueCommand({ QueueName: 'published', Attributes: { VisibilityTimeout: '1' } }),
      )
    ).QueueUrl!;
    otherQueueUrl = (await sqs.send(new CreateQueueCommand({ QueueName: 'other' }))).QueueUrl!;
    const arn = async (url: string): Promise<string> =>
      (
        await sqs.send(
          new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: ['QueueArn'] }),
        )
      ).Attributes!.QueueArn!;

    await events.send(
      new PutRuleCommand({
        Name: 'published',
        EventBusName: BUS,
        EventPattern: JSON.stringify({ 'detail-type': ['TitlePublished.v1'] }),
      }),
    );
    await events.send(
      new PutTargetsCommand({
        Rule: 'published',
        EventBusName: BUS,
        Targets: [{ Id: '1', Arn: await arn(queueUrl) }],
      }),
    );
    await events.send(
      new PutRuleCommand({
        Name: 'other',
        EventBusName: BUS,
        EventPattern: JSON.stringify({ 'detail-type': ['TitleUploaded.v1'] }),
      }),
    );
    await events.send(
      new PutTargetsCommand({
        Rule: 'other',
        EventBusName: BUS,
        Targets: [{ Id: '1', Arn: await arn(otherQueueUrl) }],
      }),
    );
    publisher = new EventBridgePublisher(events, BUS);
  });

  afterAll(async () => {
    await container.stop();
  });

  it('routes a published event by detail-type and hands the validated envelope to the handler', async () => {
    const event = published('orbit-heist');
    await publisher.publish(event);

    const received: StreamPilotEvent[] = [];
    const consumer = new SqsEventConsumer({
      client: sqs,
      queueUrl,
      handler: (incoming) => {
        received.push(incoming);
        return Promise.resolve();
      },
    });
    expect(await consumer.pollOnce(5)).toBe(1);
    expect(received).toEqual([event]);

    // Deleted after success; and the other rule's queue got nothing.
    expect(await consumer.pollOnce(1)).toBe(0);
    const other = new SqsEventConsumer({
      client: sqs,
      queueUrl: otherQueueUrl,
      handler: () => Promise.resolve(),
    });
    expect(await other.pollOnce(1)).toBe(0);
  });

  it('keeps a message whose handler fails, so it is retried', async () => {
    await publisher.publish(published('retry-me'));
    let calls = 0;
    const consumer = new SqsEventConsumer({
      client: sqs,
      queueUrl,
      handler: () => {
        calls += 1;
        return calls === 1 ? Promise.reject(new Error('database down')) : Promise.resolve();
      },
    });

    expect(await consumer.pollOnce(5)).toBe(0);
    // Visible again after the 1-second visibility timeout.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(await consumer.pollOnce(5)).toBe(1);
    expect(calls).toBe(2);
  });

  it('never deletes an invalid message (it goes to the DLQ)', async () => {
    await sqs.send(
      new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: '{"not":"an event"}' }),
    );
    const consumer = new SqsEventConsumer({
      client: sqs,
      queueUrl,
      handler: () => Promise.resolve(),
    });
    expect(await consumer.pollOnce(5)).toBe(0);
  });

  it('runs as a background loop until stopped', async () => {
    const received: string[] = [];
    const consumer = new SqsEventConsumer({
      client: sqs,
      queueUrl,
      waitTimeSec: 1,
      handler: (event) => {
        if (event.type === 'TitlePublished') received.push(event.data.slug);
        return Promise.resolve();
      },
    });
    // Drain the invalid message from the previous test first.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    consumer.start();
    await publisher.publish(published('in-the-loop'));
    for (let i = 0; i < 50 && !received.includes('in-the-loop'); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    await consumer.stop();
    expect(received).toContain('in-the-loop');
  });
});

describe('eventFromBody', () => {
  it('accepts a bare envelope as well as an EventBridge wrapper', () => {
    const event = published('bare');
    expect(eventFromBody(JSON.stringify(event))).toEqual(event);
    expect(
      eventFromBody(JSON.stringify({ 'detail-type': 'TitlePublished.v1', detail: event })),
    ).toEqual(event);
  });

  it('rejects empty and invalid bodies', () => {
    expect(() => eventFromBody(undefined)).toThrow('Empty message body');
    expect(() => eventFromBody('{"detail":{"type":"Nope"}}')).toThrow();
  });
});

describe('InMemoryEventPublisher', () => {
  it('records events and filters by type', async () => {
    const publisher = new InMemoryEventPublisher();
    await publisher.publish(published('a'), published('b'));
    expect(publisher.ofType('TitlePublished').map((event) => event.data.slug)).toEqual(['a', 'b']);
    expect(publisher.ofType('TitleUploaded')).toEqual([]);
  });
});
