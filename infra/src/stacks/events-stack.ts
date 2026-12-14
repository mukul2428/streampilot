import { Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';
import { names } from '../config';

/** A queue and its dead-letter queue (after 5 failed receives), as in LocalStack. */
export interface QueueWithDlq {
  queue: sqs.Queue;
  dlq: sqs.Queue;
}

/**
 * The event backbone, kept identical to docker/localstack/init/ready.d/01-bootstrap.sh:
 * the EventBridge bus and its routing rules, SQS work queues with dead-letter queues,
 * SNS topics, and the Kinesis stream for playback telemetry (Kafka's counterpart).
 */
export class EventsStack extends Stack {
  readonly bus: events.EventBus;
  readonly aiJobs: QueueWithDlq;
  readonly workflowEvents: QueueWithDlq;
  readonly bffEvents: QueueWithDlq;
  readonly notificationsTopic: sns.Topic;
  readonly alertsTopic: sns.Topic;
  readonly telemetryStream: kinesis.Stream;

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    this.bus = new events.EventBus(this, 'Bus', { eventBusName: names.eventBus });

    // Visibility timeouts as in LocalStack: AI jobs call the LLM and can take minutes.
    this.aiJobs = this.queue('ai-jobs', 300);
    this.workflowEvents = this.queue('workflow-events', 60);
    this.bffEvents = this.queue('bff-events', 30);

    this.notificationsTopic = new sns.Topic(this, 'NotificationsTopic', {
      topicName: names.notificationsTopic,
    });
    this.alertsTopic = new sns.Topic(this, 'AlertsTopic', { topicName: names.alertsTopic });

    // route <rule> <target> <detail-type>... ("<EventType>.v<version>", source streampilot.*)
    this.route('ToWorkflow', new targets.SqsQueue(this.workflowEvents.queue), [
      'TitleUploaded.v1',
      'TitleEnriched.v1',
      'TitleModerated.v1',
    ]);
    this.route('ToAiJobs', new targets.SqsQueue(this.aiJobs.queue), [
      'TitleEnrichmentRequested.v1',
      'TitleModerationRequested.v1',
      'TitlePublished.v1',
    ]);
    this.route('ToBff', new targets.SqsQueue(this.bffEvents.queue), ['TitlePublished.v1']);
    this.route('NotifyPublish', new targets.SnsTopic(this.notificationsTopic), [
      'TitlePublished.v1',
    ]);
    this.route('AlertPlayback', new targets.SnsTopic(this.alertsTopic), ['PlaybackError.v1']);

    // One provisioned shard (~$11/month) carries ~1,000 records/s: plenty for a demo.
    this.telemetryStream = new kinesis.Stream(this, 'TelemetryStream', {
      streamName: names.telemetryStream,
      streamMode: kinesis.StreamMode.PROVISIONED,
      shardCount: 1,
      retentionPeriod: Duration.hours(24),
      encryption: kinesis.StreamEncryption.MANAGED,
      removalPolicy: RemovalPolicy.DESTROY,
    });
  }

  private queue(name: string, visibilityTimeoutSec: number): QueueWithDlq {
    const dlq = new sqs.Queue(this, `${name}-dlq`, {
      queueName: `${name}-dlq`,
      retentionPeriod: Duration.days(14),
      enforceSSL: true,
    });
    const queue = new sqs.Queue(this, name, {
      queueName: name,
      visibilityTimeout: Duration.seconds(visibilityTimeoutSec),
      deadLetterQueue: { queue: dlq, maxReceiveCount: 5 },
      enforceSSL: true,
    });
    return { queue, dlq };
  }

  private route(id: string, target: events.IRuleTarget, detailTypes: string[]): void {
    new events.Rule(this, id, {
      eventBus: this.bus,
      eventPattern: {
        source: events.Match.prefix('streampilot.'),
        detailType: detailTypes,
      },
      targets: [target],
    });
  }
}
