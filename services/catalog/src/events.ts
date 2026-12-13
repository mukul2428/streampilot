import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { EventBridgePublisher, type EventPublisher } from '@streampilot/messaging';
import { type CatalogEnv } from './env';

/** Injection token for the catalog's event publisher (EventBridge; in memory in tests). */
export const EVENT_PUBLISHER = Symbol('EVENT_PUBLISHER');

export function eventBridgePublisher(env: CatalogEnv): EventPublisher {
  // AWS_ENDPOINT_URL (LocalStack) is picked up by the SDK from the environment.
  return new EventBridgePublisher(
    new EventBridgeClient({ region: env.AWS_REGION }),
    env.EVENT_BUS_NAME,
  );
}
