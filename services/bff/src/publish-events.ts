import { SQSClient } from '@aws-sdk/client-sqs';
import { Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import type { StreamPilotEvent } from '@streampilot/contracts';
import { SqsEventConsumer } from '@streampilot/messaging';
import { cacheKeys, type ResponseCache } from './cache';
import { DeviceType } from './graphql/models';

/**
 * A title was published: drop the cached pages that would hide it, so it shows on the viewer
 * home at once instead of after the cache TTL. Deleting a key is idempotent, so an SQS
 * redelivery does no harm.
 */
export async function invalidateForEvent(cache: ResponseCache, event: StreamPilotEvent) {
  if (event.type !== 'TitlePublished') return;
  await cache.invalidate(
    ...Object.values(DeviceType).map((device) => cacheKeys.home(device)),
    cacheKeys.titleBySlug(event.data.slug),
  );
}

export class PublishEventsConsumer implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(PublishEventsConsumer.name);
  private readonly consumer: SqsEventConsumer;

  constructor(
    queueUrl: string,
    aws: { region: string; endpoint?: string },
    private readonly cache: ResponseCache,
  ) {
    this.consumer = new SqsEventConsumer({
      client: new SQSClient(aws),
      queueUrl,
      handler: async (event) => {
        await invalidateForEvent(this.cache, event);
        this.logger.log({ type: event.type }, 'Cache invalidated');
      },
    });
  }

  onApplicationBootstrap(): void {
    this.consumer.start();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.consumer.stop();
  }
}
