import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import type { StreamPilotStacks } from '../src/app';
import { loadConfig } from '../src/config';
import { IMAGES } from '../src/stacks/registry-stack';
import { cdkContext, resources, synth } from './helpers';

let stacks: StreamPilotStacks;
let network: Template;
let data: Template;
let events: Template;
let auth: Template;

beforeAll(() => {
  stacks = synth();
  network = Template.fromStack(stacks.network);
  data = Template.fromStack(stacks.data);
  events = Template.fromStack(stacks.events);
  auth = Template.fromStack(stacks.auth);
});

describe('config', () => {
  const load = (overrides: Record<string, unknown>) =>
    loadConfig(new App({ context: { ...cdkContext(), ...overrides } }).node);

  it('reads cdk.json, with defaults', () => {
    const config = load({});
    expect(config.region).toBe('us-east-1');
    expect(config.bedrock.embeddingDimensions).toBe(1024);
    expect(config.google).toBeUndefined();
  });

  it('rejects bad or half-set values', () => {
    expect(() => load({ githubRepository: 'not a repo' })).toThrow('owner/name');
    expect(() => load({ domainName: '' })).toThrow('domainName');
    expect(() => load({ monthlyBudgetUsd: -1 })).toThrow('positive');
    expect(() => load({ googleClientId: 'id' })).toThrow('both');
  });
});

describe('registry', () => {
  it('has one immutable, scanned repository per image', () => {
    const template = Template.fromStack(stacks.registry);
    template.resourceCountIs('AWS::ECR::Repository', IMAGES.length);
    template.hasResourceProperties('AWS::ECR::Repository', {
      RepositoryName: 'streampilot/bff',
      ImageTagMutability: 'IMMUTABLE',
      ImageScanningConfiguration: { ScanOnPush: true },
    });
  });
});

describe('network', () => {
  it('spans two AZs with one NAT gateway', () => {
    network.resourceCountIs('AWS::EC2::Subnet', 6);
    network.resourceCountIs('AWS::EC2::NatGateway', 1);
  });

  it('keeps S3 and DynamoDB traffic off the NAT gateway', () => {
    const endpoints = resources(network, 'AWS::EC2::VPCEndpoint');
    expect(endpoints).toHaveLength(2);
    for (const [, endpoint] of endpoints) {
      expect(endpoint.Properties.VpcEndpointType).toBe('Gateway');
    }
  });
});

describe('data', () => {
  it('runs Postgres 16 in isolated subnets, encrypted, not public', () => {
    data.hasResourceProperties('AWS::RDS::DBInstance', {
      Engine: 'postgres',
      EngineVersion: Match.stringLikeRegexp('^16\\.'),
      DBInstanceClass: 'db.t4g.micro',
      StorageEncrypted: true,
      PubliclyAccessible: false,
    });
  });

  it('only lets app tasks reach Postgres and the cache', () => {
    for (const port of [5432, 6379]) {
      data.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
        FromPort: port,
        ToPort: port,
        SourceSecurityGroupId: Match.anyValue(),
      });
    }
    // No CIDR ingress anywhere in the data stack.
    expect(JSON.stringify(data.toJSON())).not.toContain('0.0.0.0/0');
  });

  it('creates the DynamoDB tables with the keys the services use', () => {
    data.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'streampilot-entitlements',
      KeySchema: [
        { AttributeName: 'PK', KeyType: 'HASH' },
        { AttributeName: 'SK', KeyType: 'RANGE' },
      ],
      GlobalSecondaryIndexes: [Match.objectLike({ IndexName: 'GSI1' })],
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
      BillingMode: 'PAY_PER_REQUEST',
    });
    data.hasResourceProperties('AWS::DynamoDB::Table', { TableName: 'streampilot-playback' });
  });

  it('encrypts cache traffic', () => {
    data.hasResourceProperties('AWS::ElastiCache::ReplicationGroup', {
      Engine: 'valkey',
      TransitEncryptionEnabled: true,
      AtRestEncryptionEnabled: true,
    });
  });

  it('blocks public access to buckets and lets only the ops app PUT uploads', () => {
    for (const [, bucket] of resources(data, 'AWS::S3::Bucket')) {
      expect(bucket.Properties.PublicAccessBlockConfiguration).toEqual({
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      });
    }
    data.hasResourceProperties('AWS::S3::Bucket', {
      CorsConfiguration: {
        CorsRules: [
          Match.objectLike({
            AllowedMethods: ['PUT'],
            AllowedOrigins: ['https://ops.streampilot.example.com'],
          }),
        ],
      },
    });
  });

  it('generates URL-safe service secrets', () => {
    data.hasResourceProperties('AWS::SecretsManager::Secret', {
      GenerateSecretString: Match.objectLike({ ExcludePunctuation: true }),
    });
  });

  it('gives Camunda EFS folders owned by its user', () => {
    data.resourceCountIs('AWS::EFS::AccessPoint', 2);
    data.hasResourceProperties('AWS::EFS::AccessPoint', {
      PosixUser: { Uid: '1001', Gid: '1001' },
    });
  });
});

/**
 * The LocalStack bootstrap script is the local twin of the events stack. Parse its
 * `route` lines and queue specs so the two cannot drift apart.
 */
describe('events (same wiring as LocalStack)', () => {
  const bootstrap = readFileSync(
    join(__dirname, '../../docker/localstack/init/ready.d/01-bootstrap.sh'),
    'utf8',
  );

  it('routes the same detail types to the same targets', () => {
    const local = [...bootstrap.matchAll(/^route \S+\s+"\$\((queue|topic)_arn ([\w-]+)\)" (.+)$/gm)]
      .map(([, , target, types]) => ({
        target,
        types: (types ?? '').trim().split(/\s+/).sort(),
      }))
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    expect(local).toHaveLength(5);

    const names = new Map<string, string>();
    for (const [id, queue] of resources(events, 'AWS::SQS::Queue')) {
      names.set(id, queue.Properties.QueueName as string);
    }
    for (const [id, topic] of resources(events, 'AWS::SNS::Topic')) {
      names.set(id, topic.Properties.TopicName as string);
    }
    const onAws = resources(events, 'AWS::Events::Rule')
      .map(([, rule]) => {
        const pattern = rule.Properties.EventPattern as { 'detail-type': string[] };
        const [target] = rule.Properties.Targets as { Arn: Record<string, unknown> }[];
        const ref = /"(?:Ref|Fn::GetAtt)":\[?"([A-Za-z0-9]+)"/.exec(JSON.stringify(target?.Arn));
        return { target: names.get(ref?.[1] ?? ''), types: [...pattern['detail-type']].sort() };
      })
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

    expect(onAws).toEqual(local);
  });

  it('matches only StreamPilot sources on the streampilot bus', () => {
    events.hasResourceProperties('AWS::Events::EventBus', { Name: 'streampilot' });
    for (const [, rule] of resources(events, 'AWS::Events::Rule')) {
      expect(rule.Properties.EventPattern).toMatchObject({
        source: [{ prefix: 'streampilot.' }],
      });
    }
  });

  it('gives each work queue the same visibility timeout and a dead-letter queue', () => {
    const specs = [...bootstrap.matchAll(/([\w-]+):(\d+)/g)].filter(([, name]) =>
      ['ai-jobs', 'workflow-events', 'bff-events'].includes(name ?? ''),
    );
    expect(specs).toHaveLength(3);
    for (const [, name, visibility] of specs) {
      events.hasResourceProperties('AWS::SQS::Queue', {
        QueueName: name,
        VisibilityTimeout: Number(visibility),
        RedrivePolicy: { deadLetterTargetArn: Match.anyValue(), maxReceiveCount: 5 },
      });
      events.hasResourceProperties('AWS::SQS::Queue', {
        QueueName: `${name ?? ''}-dlq`,
        MessageRetentionPeriod: 1_209_600,
      });
    }
  });

  it('carries telemetry on a one-shard Kinesis stream', () => {
    events.hasResourceProperties('AWS::Kinesis::Stream', {
      Name: 'playback-events',
      ShardCount: 1,
      StreamEncryption: Match.objectLike({ EncryptionType: 'KMS' }),
    });
  });
});

describe('auth (Cognito)', () => {
  it('has the three role groups and no self sign-up', () => {
    for (const group of ['viewer', 'editor', 'admin']) {
      auth.hasResourceProperties('AWS::Cognito::UserPoolGroup', { GroupName: group });
    }
    auth.hasResourceProperties('AWS::Cognito::UserPool', {
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
    });
  });

  it('registers the Auth.js callback of each app', () => {
    for (const host of ['app', 'ops']) {
      auth.hasResourceProperties('AWS::Cognito::UserPoolClient', {
        GenerateSecret: true,
        AllowedOAuthFlows: ['code'],
        CallbackURLs: [`https://${host}.streampilot.example.com/api/auth/callback/keycloak`],
        LogoutURLs: [`https://${host}.streampilot.example.com/signin`],
      });
    }
  });

  it('gives MCP clients a public client (PKCE, no secret)', () => {
    auth.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ClientName: 'mcp',
      GenerateSecret: false,
      CallbackURLs: Match.arrayWith(['http://localhost:6274/oauth/callback']),
    });
  });

  it('outputs what creating users and MCP clients need', () => {
    for (const name of ['UserPoolId', 'IssuerUrl', 'McpClientId']) auth.hasOutput(name, {});
  });

  it('adds Google sign-in only when configured', () => {
    auth.resourceCountIs('AWS::Cognito::UserPoolIdentityProvider', 0);
    const withGoogle = synth({
      googleClientId: 'google-client',
      googleClientSecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:google',
    });
    Template.fromStack(withGoogle.auth).hasResourceProperties(
      'AWS::Cognito::UserPoolIdentityProvider',
      { ProviderName: 'Google', ProviderType: 'Google' },
    );
  });
});
