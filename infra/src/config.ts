import type { Node } from 'constructs';

/** A Bedrock model price in USD per 1M tokens, for the AI service's cost tracking. */
export interface ModelPrice {
  input: number;
  output: number;
}

/**
 * Everything that differs between deployments. Values come from CDK context: cdk.json
 * holds working defaults for `cdk synth`; a real deployment overrides them with
 * `-c key=value` (the deploy workflow passes them from repository variables).
 */
export interface StreamPilotConfig {
  /** Undefined during synth without credentials: stacks are then environment-agnostic. */
  account: string | undefined;
  region: string;
  /** Image tag pushed to every ECR repository by the deploy workflow (the git SHA). */
  imageTag: string;
  /** Public apps: web on `app.<domain>`, ops on `ops.<domain>`. Cognito needs HTTPS. */
  domainName: string;
  /** ACM certificate in `region` covering app.<domain> and ops.<domain>. */
  certificateArn: string;
  /** owner/name: only this repository's workflows may assume the deploy role. */
  githubRepository: string;
  /** The account's GitHub OIDC provider, when it already has one (one per account). */
  githubOidcProviderArn: string | undefined;
  /** Alarms and budget notifications; optional (the SNS topic is created either way). */
  alertEmail: string | undefined;
  monthlyBudgetUsd: number;
  llmDailyCostAlarmUsd: number;
  bedrock: {
    modelLarge: string;
    modelSmall: string;
    embeddingModel: string;
    embeddingDimensions: number;
    prices: Record<string, ModelPrice>;
  };
  /** Sign in with Google too, when both are set (the secret holds the client secret). */
  google: { clientId: string; clientSecretArn: string } | undefined;
  /** Backend services on Fargate Spot (about 70% cheaper; a task can be stopped). */
  useSpot: boolean;
  /** Also create the optional EKS cluster for the Helm chart (ADR 0018). Off by default. */
  eks: boolean;
}

function text(node: Node, key: string, fallback?: string): string {
  const value: unknown = node.tryGetContext(key) ?? fallback;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`Missing CDK context "${key}" (set it in cdk.json or with -c ${key}=...)`);
  }
  return value.trim();
}

function optionalText(node: Node, key: string): string | undefined {
  const value: unknown = node.tryGetContext(key);
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function number(node: Node, key: string, fallback: number): number {
  const value: unknown = node.tryGetContext(key) ?? fallback;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`CDK context "${key}" must be a positive number`);
  }
  return parsed;
}

function bool(node: Node, key: string, fallback: boolean): boolean {
  const value: unknown = node.tryGetContext(key) ?? fallback;
  return value === true || value === 'true';
}

function googleConfig(node: Node): StreamPilotConfig['google'] {
  const clientId = optionalText(node, 'googleClientId');
  const clientSecretArn = optionalText(node, 'googleClientSecretArn');
  if (clientId === undefined && clientSecretArn === undefined) return undefined;
  if (clientId === undefined || clientSecretArn === undefined) {
    throw new Error('Set both googleClientId and googleClientSecretArn, or neither');
  }
  return { clientId, clientSecretArn };
}

/** Read and check the configuration from the app's context. */
export function loadConfig(node: Node): StreamPilotConfig {
  const githubRepository = text(node, 'githubRepository');
  if (!/^[\w.-]+\/[\w.-]+$/.test(githubRepository)) {
    throw new Error('CDK context "githubRepository" must look like owner/name');
  }
  const prices: unknown = node.tryGetContext('bedrockPrices') ?? {};
  return {
    account: optionalText(node, 'account') ?? process.env.CDK_DEFAULT_ACCOUNT,
    region: text(node, 'region', process.env.CDK_DEFAULT_REGION ?? 'us-east-1'),
    imageTag: text(node, 'imageTag', 'latest'),
    domainName: text(node, 'domainName'),
    certificateArn: text(node, 'certificateArn'),
    githubRepository,
    githubOidcProviderArn: optionalText(node, 'githubOidcProviderArn'),
    alertEmail: optionalText(node, 'alertEmail'),
    monthlyBudgetUsd: number(node, 'monthlyBudgetUsd', 300),
    llmDailyCostAlarmUsd: number(node, 'llmDailyCostAlarmUsd', 5),
    bedrock: {
      modelLarge: text(node, 'bedrockModelLarge'),
      modelSmall: text(node, 'bedrockModelSmall'),
      embeddingModel: text(node, 'bedrockEmbeddingModel'),
      embeddingDimensions: number(node, 'bedrockEmbeddingDimensions', 1024),
      prices: prices as Record<string, ModelPrice>,
    },
    google: googleConfig(node),
    useSpot: bool(node, 'useSpot', true),
    eks: bool(node, 'eks', false),
  };
}

/** Names shared by several stacks, kept equal to the LocalStack bootstrap. */
export const names = {
  eventBus: 'streampilot',
  uploadsBucketPrefix: 'streampilot-uploads',
  mediaBucketPrefix: 'streampilot-media',
  entitlementTable: 'streampilot-entitlements',
  playbackTable: 'streampilot-playback',
  telemetryStream: 'playback-events',
  notificationsTopic: 'streampilot-notifications',
  alertsTopic: 'streampilot-alerts',
  /** Service Connect namespace: services call each other at http://<name>:<port>. */
  namespace: 'streampilot.local',
} as const;
