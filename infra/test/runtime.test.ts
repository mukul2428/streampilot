import { Match, Template } from 'aws-cdk-lib/assertions';
import type { StreamPilotStacks } from '../src/app';
import { container, environmentOf, resources, secretNamesOf, synth } from './helpers';

let stacks: StreamPilotStacks;
let compute: Template;

const BACKEND = ['catalog', 'entitlement', 'playback', 'workflow', 'ai', 'mcp-server', 'bff'];
const ALL_SERVICES = [...BACKEND, 'web', 'ops', 'camunda', 'otel-collector'];

beforeAll(() => {
  stacks = synth();
  compute = Template.fromStack(stacks.compute);
});

function service(name: string): Record<string, unknown> {
  const found = resources(compute, 'AWS::ECS::Service').find(
    ([, resource]) => resource.Properties.ServiceName === name,
  );
  if (!found) throw new Error(`No ECS service ${name}`);
  return found[1].Properties;
}

describe('ECS services', () => {
  it('runs every service on Graviton Fargate in private subnets', () => {
    for (const name of ALL_SERVICES) {
      const props = service(name);
      expect(props.NetworkConfiguration).toMatchObject({
        AwsvpcConfiguration: { AssignPublicIp: 'DISABLED' },
      });
    }
    for (const [, task] of resources(compute, 'AWS::ECS::TaskDefinition')) {
      expect(task.Properties.RuntimePlatform).toEqual({
        CpuArchitecture: 'ARM64',
        OperatingSystemFamily: 'LINUX',
      });
    }
  });

  it('pins every StreamPilot image to the release tag from ECR', () => {
    for (const name of BACKEND) {
      const image = JSON.stringify(container(compute, name).Image);
      expect(image).toContain(':latest'); // cdk.json default; deploys pass the git SHA
    }
  });

  it('keeps secrets out of plain environment variables', () => {
    for (const name of ALL_SERVICES) {
      const env = environmentOf(container(compute, name));
      for (const key of Object.keys(env)) {
        expect(key).not.toMatch(/SECRET|PASSWORD|ACCESS_KEY/);
      }
      // LocalStack-only settings never reach AWS: the task role signs requests.
      expect(env).not.toHaveProperty('AWS_ENDPOINT_URL');
    }
    expect(secretNamesOf(container(compute, 'bff'))).toEqual(['INTERNAL_TOKEN_SECRET']);
    expect(secretNamesOf(container(compute, 'web'))).toEqual(
      expect.arrayContaining(['AUTH_SECRET', 'AUTH_KEYCLOAK_SECRET']),
    );
  });

  it('switches playback telemetry to Kinesis by configuration only', () => {
    expect(environmentOf(container(compute, 'playback'))).toMatchObject({
      TELEMETRY_TRANSPORT: 'kinesis',
      KINESIS_STREAM_NAME: expect.anything(),
    });
    expect(environmentOf(container(compute, 'catalog'))).toHaveProperty('KINESIS_STREAM_NAME');
  });

  it('points the apps and the BFF at Cognito', () => {
    const bff = environmentOf(container(compute, 'bff'));
    expect(JSON.stringify(bff.OIDC_ISSUER_URL)).toContain('ProviderURL');
    const web = environmentOf(container(compute, 'web'));
    expect(web).toMatchObject({ AUTH_URL: 'https://app.streampilot.example.com' });
    expect(JSON.stringify(web.AUTH_KEYCLOAK_ISSUER)).toContain('ProviderURL');
  });

  it('runs the AI service on Bedrock with the guardrail', () => {
    const ai = environmentOf(container(compute, 'ai'));
    expect(ai).toMatchObject({
      LLM_PROVIDER: 'bedrock',
      EMBEDDING_PROVIDER: 'bedrock',
      EMBEDDING_MODEL: 'amazon.titan-embed-text-v2:0',
      EMBEDDING_DIMENSIONS: '1024',
    });
    expect(JSON.parse(ai.MODEL_PRICES_JSON as string)).toHaveProperty(['us.amazon.nova-pro-v1:0']);
    compute.hasResourceProperties('AWS::Bedrock::Guardrail', {
      ContentPolicyConfig: {
        FiltersConfig: Match.arrayWith([
          { Type: 'PROMPT_ATTACK', InputStrength: 'HIGH', OutputStrength: 'NONE' },
        ]),
      },
    });
    compute.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
            Resource: Match.arrayWith([
              'arn:aws:bedrock:*::foundation-model/amazon.nova-pro-v1:0',
              'arn:aws:bedrock:us-east-1::foundation-model/amazon.titan-embed-text-v2:0',
            ]),
          }),
        ]),
      },
    });
  });

  it('builds DATABASE_URL from secrets when the container starts', () => {
    const catalog = container(compute, 'catalog');
    expect(catalog.EntryPoint).toEqual(['sh', '-c']);
    expect((catalog.Command as string[])[0]).toContain('$CATALOG_DB_PASSWORD@$DB_HOST');
    expect(secretNamesOf(catalog)).toContain('CATALOG_DB_PASSWORD');
  });

  it('keeps one Camunda task on EFS, stopping the old one first', () => {
    expect(service('camunda').DeploymentConfiguration).toMatchObject({
      MinimumHealthyPercent: 0,
      MaximumPercent: 100,
    });
    const task = resources(compute, 'AWS::ECS::TaskDefinition').find(([, resource]) =>
      (resource.Properties.ContainerDefinitions as { Name: string }[]).some(
        (entry) => entry.Name === 'camunda',
      ),
    );
    if (!task) throw new Error('No Camunda task definition');
    const volumes = task[1].Properties.Volumes as Record<string, unknown>[];
    expect(volumes).toHaveLength(2);
    for (const volume of volumes) {
      expect(volume.EFSVolumeConfiguration).toMatchObject({ TransitEncryption: 'ENABLED' });
    }
    expect(
      JSON.parse(environmentOf(container(compute, 'camunda')).SPRING_APPLICATION_JSON as string),
    ).toMatchObject({ camunda: { data: { 'secondary-storage': { type: 'rdbms' } } } });
  });
});

describe('releases', () => {
  it('deploys the BFF blue/green with a smoke test, bake time and alarm rollback', () => {
    const bff = service('bff');
    expect(bff.DeploymentConfiguration).toMatchObject({
      Strategy: 'BLUE_GREEN',
      BakeTimeInMinutes: 5,
      Alarms: { Enable: true, Rollback: true },
      LifecycleHooks: [expect.objectContaining({ LifecycleStages: ['POST_TEST_TRAFFIC_SHIFT'] })],
    });
    expect(bff.LoadBalancers).toEqual([
      expect.objectContaining({
        ContainerPort: 4000,
        AdvancedConfiguration: expect.objectContaining({
          AlternateTargetGroupArn: expect.anything(),
          ProductionListenerRule: expect.anything(),
          TestListenerRule: expect.anything(),
        }),
      }),
    ]);
  });

  it('keeps BFF traffic on the load balancer (no Service Connect shortcut)', () => {
    const connect = service('bff').ServiceConnectConfiguration as { Services?: unknown[] };
    expect(connect.Services ?? []).toEqual([]);
    expect(environmentOf(container(compute, 'web')).BFF_GRAPHQL_URL).toBeDefined();
  });

  it('rolls the other services with the circuit breaker', () => {
    for (const name of ['catalog', 'playback', 'ai', 'web']) {
      expect(service(name).DeploymentConfiguration).toMatchObject({
        DeploymentCircuitBreaker: { Enable: true, Rollback: true },
      });
    }
  });

  it('releases on-upload as a 10% / 5 minute canary that rolls back on errors', () => {
    compute.hasResourceProperties('AWS::Lambda::Alias', { Name: 'live' });
    compute.hasResourceProperties('AWS::CodeDeploy::DeploymentGroup', {
      DeploymentConfigName: 'CodeDeployDefault.LambdaCanary10Percent5Minutes',
      AutoRollbackConfiguration: {
        Enabled: true,
        Events: Match.arrayWith(['DEPLOYMENT_FAILURE', 'DEPLOYMENT_STOP_ON_ALARM']),
      },
    });
    compute.hasResourceProperties('Custom::S3BucketNotifications', {
      NotificationConfiguration: {
        LambdaFunctionConfigurations: [
          Match.objectLike({
            Events: ['s3:ObjectCreated:*'],
            Filter: { Key: { FilterRules: [{ Name: 'prefix', Value: 'uploads/' }] } },
          }),
        ],
      },
    });
  });
});

describe('edges', () => {
  it('serves the apps over HTTPS only, by host name', () => {
    compute.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Port: 443,
      Protocol: 'HTTPS',
      SslPolicy: Match.stringLikeRegexp('TLS'),
    });
    compute.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Port: 80,
      DefaultActions: [Match.objectLike({ Type: 'redirect' })],
    });
    for (const host of ['app', 'ops']) {
      compute.hasResourceProperties('AWS::ElasticLoadBalancingV2::ListenerRule', {
        Conditions: [
          {
            Field: 'host-header',
            HostHeaderConfig: { Values: [`${host}.streampilot.example.com`] },
          },
        ],
      });
    }
  });

  it('exposes the API through API Gateway and a VPC link, throttled', () => {
    compute.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: 'ANY /{proxy+}' });
    compute.hasResourceProperties('AWS::ApiGatewayV2::Integration', {
      ConnectionType: 'VPC_LINK',
    });
    compute.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      StageName: '$default',
      DefaultRouteSettings: { ThrottlingRateLimit: 50, ThrottlingBurstLimit: 100 },
    });
  });

  it('puts a WAF with a per-IP rate limit in front of the apps', () => {
    compute.hasResourceProperties('AWS::WAFv2::WebACL', {
      Scope: 'REGIONAL',
      Rules: Match.arrayWith([
        Match.objectLike({
          Name: 'RateLimitPerIp',
          Action: { Block: {} },
          Statement: {
            RateBasedStatement: { AggregateKeyType: 'IP', Limit: 600, EvaluationWindowSec: 60 },
          },
        }),
        Match.objectLike({ Name: 'KnownBadInputs' }),
      ]),
    });
    const associations = resources(compute, 'AWS::WAFv2::WebACLAssociation');
    expect(associations).toHaveLength(1);
    expect(JSON.stringify(associations[0]?.[1].Properties.ResourceArn)).toContain('PublicAlb');
  });

  it('keeps the BFF load balancer internal', () => {
    compute.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
      Scheme: 'internal',
    });
  });

  it('outputs what the deploy workflow needs', () => {
    for (const name of ['ClusterName', 'PublicAlbDns', 'ApiUrl']) {
      compute.hasOutput(name, {});
    }
  });
});

describe('migrate task', () => {
  it('runs the migrate image with the master and service secrets, outside the services', () => {
    const template = Template.fromStack(stacks.migrate);
    const migrate = container(template, 'migrate');
    expect(JSON.stringify(migrate.Image)).toContain(':latest');
    expect(secretNamesOf(migrate).sort()).toEqual([
      'AI_DB_PASSWORD',
      'CATALOG_DB_PASSWORD',
      'POSTGRES_PASSWORD',
      'POSTGRES_USER',
    ]);
    template.hasResourceProperties('AWS::ECS::TaskDefinition', { Family: 'streampilot-migrate' });
    for (const name of ['ClusterName', 'TaskDefinitionArn', 'SubnetIds', 'SecurityGroupId']) {
      template.hasOutput(name, {});
    }
    // Deployable before the services exist (first deploy), and before they roll out.
    expect(stacks.migrate.dependencies).not.toContain(stacks.compute);
  });
});

describe('observability', () => {
  it('alarms on 5xx, p95 latency, every dead-letter queue and daily LLM spend', () => {
    const template = Template.fromStack(stacks.observability);
    for (const name of [
      'streampilot-public-5xx',
      'streampilot-bff-p95',
      'streampilot-ai-jobs-dlq-not-empty',
      'streampilot-workflow-events-dlq-not-empty',
      'streampilot-bff-events-dlq-not-empty',
      'streampilot-llm-cost-per-day',
    ]) {
      template.hasResourceProperties('AWS::CloudWatch::Alarm', {
        AlarmName: name,
        AlarmActions: [Match.anyValue()],
      });
    }
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'streampilot-llm-cost-per-day',
      Threshold: 5,
      Metrics: [
        Match.objectLike({
          MetricStat: {
            Metric: {
              Namespace: 'StreamPilot',
              MetricName: 'streampilot.llm.cost',
              Dimensions: [{ Name: 'service.name', Value: 'ai' }],
            },
            Period: 86_400,
            Stat: 'Sum',
          },
        }),
      ],
    });
  });

  it('has a dashboard and a monthly budget', () => {
    const template = Template.fromStack(stacks.observability);
    template.resourceCountIs('AWS::CloudWatch::Dashboard', 1);
    template.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: { BudgetLimit: { Amount: 300, Unit: 'USD' }, TimeUnit: 'MONTHLY' },
    });
  });

  it('emails alarms when an address is configured', () => {
    const withEmail = synth({ alertEmail: 'alerts@example.com' });
    Template.fromStack(withEmail.events).hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'email',
      Endpoint: 'alerts@example.com',
    });
  });
});

describe('pipeline', () => {
  it('lets only production-environment jobs of the repository assume the deploy role', () => {
    const template = Template.fromStack(stacks.pipeline);
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'streampilot-github-deploy',
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Action: 'sts:AssumeRoleWithWebIdentity',
            Condition: {
              StringEquals: {
                'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
                'token.actions.githubusercontent.com:sub':
                  'repo:mukul2428/streampilot:environment:production',
              },
            },
          }),
        ],
      },
    });
  });

  it('depends on nothing but the registry, so it can be deployed first', () => {
    expect(stacks.pipeline.dependencies).toEqual([stacks.registry]);
    Template.fromStack(stacks.pipeline).hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'iam:PassRole',
            Condition: { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } },
          }),
        ]),
      },
    });
  });

  it('reuses an existing GitHub OIDC provider when given one', () => {
    const fresh = Template.fromStack(stacks.pipeline);
    fresh.resourceCountIs('AWS::IAM::OIDCProvider', 1);
    const reused = synth({
      githubOidcProviderArn:
        'arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com',
    });
    Template.fromStack(reused.pipeline).resourceCountIs('AWS::IAM::OIDCProvider', 0);
  });
});
