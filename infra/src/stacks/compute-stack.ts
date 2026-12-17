import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpAlbIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as bedrock from 'aws-cdk-lib/aws-bedrock';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as codedeploy from 'aws-cdk-lib/aws-codedeploy';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3n from 'aws-cdk-lib/aws-s3-notifications';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import type { Construct } from 'constructs';
import { names, type StreamPilotConfig } from '../config';
import { AppService, nodeHealthCheck, pythonHealthCheck } from '../constructs/app-service';
import type { AuthStack } from './auth-stack';
import type { DataStack } from './data-stack';
import type { EventsStack } from './events-stack';
import type { ImageName, RegistryStack } from './registry-stack';

export interface ComputeStackProps extends StackProps {
  config: StreamPilotConfig;
  vpc: ec2.IVpc;
  appSecurityGroup: ec2.ISecurityGroup;
  registry: RegistryStack;
  data: DataStack;
  events: EventsStack;
  auth: AuthStack;
  webUrl: string;
  opsUrl: string;
}

/** The on-upload Lambda bundle, built by `pnpm build` (esbuild) before synth. */
export const ON_UPLOAD_BUNDLE = join(__dirname, '../../../lambdas/on-upload/dist/bundle');

const CAMUNDA_IMAGE = 'camunda/camunda:8.10.13';
const OTEL_COLLECTOR_IMAGE = 'public.ecr.aws/aws-observability/aws-otel-collector:v0.49.0';
const CAMUNDA_USER = 'streampilot';
const BFF_PORT = 4000;
const MCP_PORT = 4005;
const NEXT_PORT = 3000;
/** Per client IP, on the public load balancer (web and ops). */
const WAF_REQUESTS_PER_IP_PER_MINUTE = 600;

/**
 * Everything that runs: the ECS cluster and its services, the load balancers, the
 * public API and the on-upload Lambda. (The one-off migrate task is in MigrateStack.)
 *
 *   browser -> public ALB (HTTPS, app.<domain> / ops.<domain>) -> web, ops
 *   web, ops (server side), API clients -> internal ALB -> BFF (blue/green), MCP server
 *   API Gateway HTTP API -> VPC link -> internal ALB          (public API: /graphql, /mcp)
 *   services -> each other through ECS Service Connect: http://<name>:<port>
 */
export class ComputeStack extends Stack {
  readonly cluster: ecs.Cluster;
  readonly publicAlb: elbv2.ApplicationLoadBalancer;
  readonly internalAlb: elbv2.ApplicationLoadBalancer;
  readonly api: apigwv2.HttpApi;
  readonly services: Record<string, AppService> = {};
  readonly bffTargetGroups: elbv2.ApplicationTargetGroup[];
  readonly onUpload: lambda.Function;
  readonly onUploadAlias: lambda.Alias;

  constructor(scope: Construct, id: string, props: ComputeStackProps) {
    super(scope, id, props);
    const { config, data, events, auth } = props;

    // Imported so the security-group rules below live in this stack (no cross-stack cycle).
    const appSg = ec2.SecurityGroup.fromSecurityGroupId(
      this,
      'AppSg',
      props.appSecurityGroup.securityGroupId,
      { mutable: true },
    );

    this.cluster = new ecs.Cluster(this, 'Cluster', {
      vpc: props.vpc,
      clusterName: 'streampilot',
      enableFargateCapacityProviders: true,
      defaultCloudMapNamespace: {
        name: names.namespace,
        type: servicediscovery.NamespaceType.HTTP,
        useForServiceConnect: true,
      },
    });

    const image = (name: ImageName) =>
      ecs.ContainerImage.fromEcrRepository(props.registry.repositories[name], config.imageTag);
    const secret = (value: Parameters<typeof ecs.Secret.fromSecretsManager>[0], field?: string) =>
      ecs.Secret.fromSecretsManager(value, field);
    const internalToken = { INTERNAL_TOKEN_SECRET: secret(data.internalTokenSecret) };
    const dbHost = data.database.dbInstanceEndpointAddress;
    const dbPort = data.database.dbInstanceEndpointPort;

    /** Settings every Node service shares. */
    const nodeEnv = (name: string, port: number): Record<string, string> => ({
      NODE_ENV: 'production',
      SERVICE_NAME: name,
      PORT: String(port),
      LOG_LEVEL: 'info',
      AWS_REGION: this.region,
      EVENT_BUS_NAME: events.bus.eventBusName,
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otel-collector:4318',
    });

    const service = (
      name: string,
      props_: Omit<
        ConstructorParameters<typeof AppService>[2],
        'cluster' | 'securityGroup' | 'name'
      >,
    ) => {
      const created = new AppService(this, toId(name), {
        cluster: this.cluster,
        securityGroup: appSg,
        name,
        ...props_,
      });
      this.services[name] = created;
      return created;
    };

    // --- OpenTelemetry collector (X-Ray + CloudWatch metrics) -------------------------
    const collector = service('otel-collector', {
      image: ecs.ContainerImage.fromRegistry(OTEL_COLLECTOR_IMAGE),
      port: 4318,
      cpu: 256,
      memoryMiB: 512,
      environment: {
        AWS_REGION: this.region,
        AOT_CONFIG_CONTENT: readFileSync(join(__dirname, '../otel-collector.yaml'), 'utf8'),
      },
      spot: config.useSpot,
    });
    for (const policy of ['AWSXrayWriteOnlyAccess', 'CloudWatchAgentServerPolicy']) {
      collector.taskDefinition.taskRole.addManagedPolicy(
        iam.ManagedPolicy.fromAwsManagedPolicyName(policy),
      );
    }

    // --- Camunda 8, lightweight: one task, H2 + Zeebe state on EFS (ADR 0011) ---------
    const camundaVolumes = { data: 'camunda-data', h2: 'camunda-h2' } as const;
    const camunda = service('camunda', {
      image: ecs.ContainerImage.fromRegistry(CAMUNDA_IMAGE),
      port: 8080,
      cpu: 1024,
      memoryMiB: 2048,
      environment: {
        // docker/camunda/application.yaml as JSON: settings, without the demo user.
        SPRING_APPLICATION_JSON: JSON.stringify(camundaSettings()),
        CAMUNDA_SECURITY_INITIALIZATION_USERS_0_USERNAME: CAMUNDA_USER,
        CAMUNDA_SECURITY_INITIALIZATION_USERS_0_NAME: 'StreamPilot workflow',
        CAMUNDA_SECURITY_INITIALIZATION_USERS_0_EMAIL: 'workflow@streampilot.local',
      },
      secrets: {
        CAMUNDA_SECURITY_INITIALIZATION_USERS_0_PASSWORD: secret(data.camundaPassword),
      },
      healthCheck: {
        // Same probe as docker-compose: the image's /bin/sh has no /dev/tcp, bash does.
        command: [
          'CMD',
          'bash',
          '-c',
          'exec 3<>/dev/tcp/127.0.0.1/9600 && printf \'GET /actuator/health/readiness HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: close\\r\\n\\r\\n\' >&3 && grep -q \'"status":"UP"\' <&3',
        ],
        interval: Duration.seconds(30),
        timeout: Duration.seconds(5),
        retries: 3,
        startPeriod: Duration.seconds(180),
      },
      spot: false,
      // H2 and Zeebe hold file locks: the old task must stop before the new one starts.
      serviceProps: { minHealthyPercent: 0, maxHealthyPercent: 100 },
    });
    for (const [key, volumeName] of Object.entries(camundaVolumes)) {
      const accessPoint = data.camundaAccessPoints[key as keyof typeof camundaVolumes];
      camunda.taskDefinition.addVolume({
        name: volumeName,
        efsVolumeConfiguration: {
          fileSystemId: data.camundaFileSystem.fileSystemId,
          transitEncryption: 'ENABLED',
          authorizationConfig: { accessPointId: accessPoint.accessPointId, iam: 'ENABLED' },
        },
      });
    }
    camunda.container.addMountPoints(
      {
        sourceVolume: camundaVolumes.data,
        containerPath: '/usr/local/camunda/data',
        readOnly: false,
      },
      {
        sourceVolume: camundaVolumes.h2,
        containerPath: '/usr/local/camunda/camunda-data',
        readOnly: false,
      },
    );
    data.camundaFileSystem.grantReadWrite(camunda.taskDefinition.taskRole);

    // --- Backend services --------------------------------------------------------------
    const catalog = service('catalog', {
      image: image('catalog'),
      port: 4001,
      cpu: 256,
      memoryMiB: 512,
      environment: {
        ...nodeEnv('catalog', 4001),
        DB_HOST: dbHost,
        DB_PORT: dbPort,
        KINESIS_STREAM_NAME: events.telemetryStream.streamName,
      },
      secrets: { ...internalToken, CATALOG_DB_PASSWORD: secret(data.catalogDbPassword) },
      // DATABASE_URL is built from the secret when the container starts ($VAR, not ${VAR}:
      // CloudFormation would read that as its own substitution). TLS without verifying
      // the RDS certificate chain, which Node does not trust by default.
      entryPoint: ['sh', '-c'],
      command: [
        'export DATABASE_URL="postgresql://catalog_svc:$CATALOG_DB_PASSWORD@$DB_HOST:$DB_PORT/catalog?schema=catalog&sslmode=no-verify" && exec node dist/main.js',
      ],
      healthCheck: nodeHealthCheck(4001, '/health/ready'),
      spot: config.useSpot,
    });
    events.bus.grantPutEventsTo(catalog.taskDefinition.taskRole);
    events.telemetryStream.grantRead(catalog.taskDefinition.taskRole);

    const entitlement = service('entitlement', {
      image: image('entitlement'),
      port: 4002,
      cpu: 256,
      memoryMiB: 512,
      environment: {
        ...nodeEnv('entitlement', 4002),
        ENTITLEMENT_TABLE: data.entitlementTable.tableName,
      },
      secrets: internalToken,
      healthCheck: nodeHealthCheck(4002, '/health/ready'),
      spot: config.useSpot,
    });
    data.entitlementTable.grantReadWriteData(entitlement.taskDefinition.taskRole);
    events.bus.grantPutEventsTo(entitlement.taskDefinition.taskRole);

    const playback = service('playback', {
      image: image('playback'),
      port: 4003,
      cpu: 256,
      memoryMiB: 512,
      environment: {
        ...nodeEnv('playback', 4003),
        CATALOG_URL: 'http://catalog:4001',
        ENTITLEMENT_URL: 'http://entitlement:4002',
        PLAYBACK_TABLE: data.playbackTable.tableName,
        MEDIA_BUCKET: data.mediaBucket.bucketName,
        // Kafka locally, Kinesis here: the TelemetryPublisher binding is the only change.
        TELEMETRY_TRANSPORT: 'kinesis',
        KINESIS_STREAM_NAME: events.telemetryStream.streamName,
      },
      secrets: internalToken,
      healthCheck: nodeHealthCheck(4003, '/health/ready'),
      spot: config.useSpot,
    });
    data.playbackTable.grantReadWriteData(playback.taskDefinition.taskRole);
    data.mediaBucket.grantRead(playback.taskDefinition.taskRole); // signs manifest GET URLs
    events.telemetryStream.grantWrite(playback.taskDefinition.taskRole);
    events.bus.grantPutEventsTo(playback.taskDefinition.taskRole);

    const workflow = service('workflow', {
      image: image('workflow'),
      port: 4004,
      cpu: 256,
      memoryMiB: 512,
      environment: {
        ...nodeEnv('workflow', 4004),
        CATALOG_URL: 'http://catalog:4001',
        CAMUNDA_REST_ADDRESS: 'http://camunda:8080',
        CAMUNDA_USERNAME: CAMUNDA_USER,
        WORKERS_ENABLED: 'true',
        WORKFLOW_EVENTS_QUEUE_URL: events.workflowEvents.queue.queueUrl,
        NOTIFICATIONS_TOPIC_ARN: events.notificationsTopic.topicArn,
        UPLOADS_BUCKET: data.uploadsBucket.bucketName,
      },
      secrets: { ...internalToken, CAMUNDA_PASSWORD: secret(data.camundaPassword) },
      healthCheck: nodeHealthCheck(4004, '/health/ready'),
      spot: config.useSpot,
    });
    events.workflowEvents.queue.grantConsumeMessages(workflow.taskDefinition.taskRole);
    events.notificationsTopic.grantPublish(workflow.taskDefinition.taskRole);
    data.uploadsBucket.grantPut(workflow.taskDefinition.taskRole); // signs upload PUT URLs
    events.bus.grantPutEventsTo(workflow.taskDefinition.taskRole);

    // --- AI service on Bedrock, with a guardrail on every call ------------------------
    const guardrail = new bedrock.CfnGuardrail(this, 'Guardrail', {
      name: 'streampilot',
      description: 'Safety net on every LLM call; title moderation itself is the AI service job',
      blockedInputMessaging: 'This request was blocked by the content policy.',
      blockedOutputsMessaging: 'The answer was blocked by the content policy.',
      contentPolicyConfig: {
        // Film synopses mention violence and romance: those filters stay low so that
        // ordinary catalog text passes; hate and prompt attacks are filtered hard.
        filtersConfig: [
          { type: 'HATE', inputStrength: 'HIGH', outputStrength: 'HIGH' },
          { type: 'INSULTS', inputStrength: 'MEDIUM', outputStrength: 'MEDIUM' },
          { type: 'SEXUAL', inputStrength: 'MEDIUM', outputStrength: 'MEDIUM' },
          { type: 'VIOLENCE', inputStrength: 'LOW', outputStrength: 'LOW' },
          { type: 'MISCONDUCT', inputStrength: 'MEDIUM', outputStrength: 'MEDIUM' },
          { type: 'PROMPT_ATTACK', inputStrength: 'HIGH', outputStrength: 'NONE' },
        ],
      },
    });
    const guardrailVersion = new bedrock.CfnGuardrailVersion(this, 'GuardrailVersion', {
      guardrailIdentifier: guardrail.attrGuardrailId,
      description: 'Published version used by the AI service',
    });

    const ai = service('ai', {
      image: image('ai'),
      port: 8000,
      cpu: 512,
      memoryMiB: 1024,
      environment: {
        ENVIRONMENT: 'production',
        PORT: '8000',
        LOG_LEVEL: 'info',
        DB_HOST: dbHost,
        DB_PORT: dbPort,
        REDIS_URL: data.redisUrl,
        CATALOG_URL: 'http://catalog:4001',
        LLM_PROVIDER: 'bedrock',
        LLM_MODEL_LARGE: config.bedrock.modelLarge,
        LLM_MODEL_SMALL: config.bedrock.modelSmall,
        EMBEDDING_PROVIDER: 'bedrock',
        EMBEDDING_MODEL: config.bedrock.embeddingModel,
        EMBEDDING_DIMENSIONS: String(config.bedrock.embeddingDimensions),
        EMBED_BACKFILL_ON_START: 'true',
        BEDROCK_GUARDRAIL_ID: guardrail.attrGuardrailId,
        BEDROCK_GUARDRAIL_VERSION: guardrailVersion.attrVersion,
        MODEL_PRICES_JSON: JSON.stringify(config.bedrock.prices),
        AI_JOBS_QUEUE_URL: events.aiJobs.queue.queueUrl,
        EVENT_BUS_NAME: events.bus.eventBusName,
        AWS_REGION: this.region,
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otel-collector:4318',
      },
      secrets: { ...internalToken, AI_DB_PASSWORD: secret(data.aiDbPassword) },
      entryPoint: ['sh', '-c'],
      command: [
        'export DATABASE_URL="postgresql://ai_svc:$AI_DB_PASSWORD@$DB_HOST:$DB_PORT/ai?sslmode=require" && exec uvicorn app.main:app --host 0.0.0.0 --port 8000 --no-access-log',
      ],
      healthCheck: pythonHealthCheck(8000, '/health/ready'),
      spot: config.useSpot,
    });
    events.aiJobs.queue.grantConsumeMessages(ai.taskDefinition.taskRole);
    events.bus.grantPutEventsTo(ai.taskDefinition.taskRole);
    ai.taskDefinition.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
        resources: bedrockModelArns(this, config),
      }),
    );
    ai.taskDefinition.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ['bedrock:ApplyGuardrail'],
        resources: [guardrail.attrGuardrailArn],
      }),
    );

    // --- Internal load balancer: BFF (blue/green) and the MCP server ------------------
    const internalAlbSg = new ec2.SecurityGroup(this, 'InternalAlbSg', {
      vpc: props.vpc,
      description: 'Internal ALB: web, ops and API Gateway',
    });
    internalAlbSg.addIngressRule(appSg, ec2.Port.tcp(80), 'Apps');
    internalAlbSg.addIngressRule(appSg, ec2.Port.tcp(8080), 'Blue/green smoke test');
    appSg.addIngressRule(internalAlbSg, ec2.Port.tcp(BFF_PORT), 'Internal ALB to BFF');
    appSg.addIngressRule(internalAlbSg, ec2.Port.tcp(MCP_PORT), 'Internal ALB to MCP');

    this.internalAlb = new elbv2.ApplicationLoadBalancer(this, 'InternalAlb', {
      vpc: props.vpc,
      internetFacing: false,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroup: internalAlbSg,
    });
    const bffUrl = `http://${this.internalAlb.loadBalancerDnsName}`;

    const targetGroup = (id: string, port: number, healthPath: string) =>
      new elbv2.ApplicationTargetGroup(this, id, {
        vpc: props.vpc,
        port,
        protocol: elbv2.ApplicationProtocol.HTTP,
        targetType: elbv2.TargetType.IP,
        deregistrationDelay: Duration.seconds(30),
        healthCheck: { path: healthPath, healthyHttpCodes: '200', interval: Duration.seconds(15) },
      });
    const bffBlue = targetGroup('BffBlue', BFF_PORT, '/health/ready');
    const bffGreen = targetGroup('BffGreen', BFF_PORT, '/health/ready');
    const mcpTargets = targetGroup('McpTargets', MCP_PORT, '/health/live');
    this.bffTargetGroups = [bffBlue, bffGreen];

    const notFound = elbv2.ListenerAction.fixedResponse(404, { contentType: 'text/plain' });
    const prodListener = this.internalAlb.addListener('Prod', {
      port: 80,
      protocol: elbv2.ApplicationProtocol.HTTP,
      defaultAction: notFound,
    });
    const testListener = this.internalAlb.addListener('Test', {
      port: 8080,
      protocol: elbv2.ApplicationProtocol.HTTP,
      defaultAction: notFound,
    });
    new elbv2.ApplicationListenerRule(this, 'McpRule', {
      listener: prodListener,
      priority: 10,
      conditions: [elbv2.ListenerCondition.pathPatterns(['/mcp', '/mcp/*'])],
      action: elbv2.ListenerAction.forward([mcpTargets]),
    });
    // ECS moves the weights between blue and green during a deployment.
    const bffForward = elbv2.ListenerAction.weightedForward([
      { targetGroup: bffBlue, weight: 100 },
      { targetGroup: bffGreen, weight: 0 },
    ]);
    const bffProdRule = new elbv2.ApplicationListenerRule(this, 'BffProdRule', {
      listener: prodListener,
      priority: 20,
      conditions: [elbv2.ListenerCondition.pathPatterns(['/*'])],
      action: bffForward,
    });
    const bffTestRule = new elbv2.ApplicationListenerRule(this, 'BffTestRule', {
      listener: testListener,
      priority: 10,
      conditions: [elbv2.ListenerCondition.pathPatterns(['/*'])],
      action: bffForward,
    });

    // --- BFF: ECS native blue/green with a smoke test and alarm rollback --------------
    const bff5xx = new cloudwatch.Alarm(this, 'Bff5xxAlarm', {
      alarmName: 'streampilot-bff-5xx',
      alarmDescription: 'BFF answers 5xx: rolls back a blue/green deployment in progress',
      metric: new cloudwatch.MathExpression({
        expression: 'FILL(blue, 0) + FILL(green, 0)',
        usingMetrics: {
          blue: bffBlue.metrics.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT),
          green: bffGreen.metrics.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT),
        },
        period: Duration.minutes(1),
      }),
      threshold: 5,
      evaluationPeriods: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    const bff = service('bff', {
      image: image('bff'),
      port: BFF_PORT,
      cpu: 512,
      memoryMiB: 1024,
      environment: {
        ...nodeEnv('bff', BFF_PORT),
        OIDC_ISSUER_URL: auth.issuerUrl,
        // Cognito access tokens name the app client: the web and ops clients.
        OIDC_AUDIENCE: `${auth.webClient.userPoolClientId},${auth.opsClient.userPoolClientId}`,
        CORS_ORIGINS: `${props.webUrl},${props.opsUrl}`,
        REDIS_URL: data.redisUrl,
        CATALOG_URL: 'http://catalog:4001',
        ENTITLEMENT_URL: 'http://entitlement:4002',
        PLAYBACK_URL: 'http://playback:4003',
        WORKFLOW_URL: 'http://workflow:4004',
        AI_URL: 'http://ai:8000',
        BFF_EVENTS_QUEUE_URL: events.bffEvents.queue.queueUrl,
      },
      secrets: internalToken,
      healthCheck: nodeHealthCheck(BFF_PORT, '/health/live'),
      // Reached through the internal ALB only, so blue/green controls all its traffic.
      serviceConnectServer: false,
      spot: false,
      serviceProps: {
        deploymentStrategy: ecs.DeploymentStrategy.BLUE_GREEN,
        bakeTime: Duration.minutes(5),
        deploymentAlarms: {
          alarmNames: [bff5xx.alarmName],
          behavior: ecs.AlarmBehavior.ROLLBACK_ON_ALARM,
        },
      },
    });
    bff.service
      .loadBalancerTarget({
        containerName: 'bff',
        containerPort: BFF_PORT,
        alternateTarget: new ecs.AlternateTarget('BffGreen', {
          alternateTargetGroup: bffGreen,
          productionListener: ecs.ListenerRuleConfiguration.applicationListenerRule(bffProdRule),
          testListener: ecs.ListenerRuleConfiguration.applicationListenerRule(bffTestRule),
        }),
      })
      .attachToApplicationTargetGroup(bffBlue);
    bff.service.node.addDependency(bffProdRule, bffTestRule);
    bff.service.addLifecycleHook(
      new ecs.DeploymentLifecycleLambdaTarget(
        this.smokeTestFunction(
          props.vpc,
          appSg,
          `http://${this.internalAlb.loadBalancerDnsName}:8080`,
        ),
        'BffSmokeTest',
        { lifecycleStages: [ecs.DeploymentLifecycleStage.POST_TEST_TRAFFIC_SHIFT] },
      ),
    );
    bff.service
      .autoScaleTaskCount({ minCapacity: 1, maxCapacity: 4 })
      .scaleOnCpuUtilization('Cpu', { targetUtilizationPercent: 60 });
    events.bffEvents.queue.grantConsumeMessages(bff.taskDefinition.taskRole);
    events.bus.grantPutEventsTo(bff.taskDefinition.taskRole);

    // --- Public API: API Gateway HTTP API -> VPC link -> internal ALB ------------------
    const vpcLinkSg = new ec2.SecurityGroup(this, 'VpcLinkSg', {
      vpc: props.vpc,
      description: 'API Gateway VPC link',
    });
    internalAlbSg.addIngressRule(vpcLinkSg, ec2.Port.tcp(80), 'API Gateway');
    const vpcLink = new apigwv2.VpcLink(this, 'VpcLink', {
      vpc: props.vpc,
      subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [vpcLinkSg],
    });
    this.api = new apigwv2.HttpApi(this, 'HttpApi', {
      apiName: 'streampilot',
      description: 'Public API: GraphQL (BFF) and MCP',
      createDefaultStage: false,
    });
    this.api.addStage('PublicStage', {
      stageName: '$default',
      autoDeploy: true,
      throttle: { rateLimit: 50, burstLimit: 100 },
    });
    this.api.addRoutes({
      path: '/{proxy+}',
      methods: [apigwv2.HttpMethod.ANY],
      integration: new HttpAlbIntegration('InternalAlb', prodListener, { vpcLink }),
    });
    const apiHost = `${this.api.apiId}.execute-api.${this.region}.amazonaws.com`;

    // --- MCP server (Streamable HTTP, OAuth with Cognito) ------------------------------
    const mcp = service('mcp-server', {
      image: image('mcp-server'),
      port: MCP_PORT,
      cpu: 256,
      memoryMiB: 512,
      environment: {
        NODE_ENV: 'production',
        PORT: String(MCP_PORT),
        HOST: '0.0.0.0',
        CATALOG_URL: 'http://catalog:4001',
        AI_URL: 'http://ai:8000',
        WORKFLOW_URL: 'http://workflow:4004',
        OIDC_ISSUER_URL: auth.issuerUrl,
        OIDC_AUDIENCE: auth.mcpClient.userPoolClientId,
        // DNS-rebinding protection: the Host header is the API's or the ALB's.
        MCP_ALLOWED_HOSTS: `${apiHost},${this.internalAlb.loadBalancerDnsName}`,
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otel-collector:4318',
      },
      secrets: internalToken,
      healthCheck: nodeHealthCheck(MCP_PORT, '/health/live'),
      serviceConnectServer: false,
      spot: config.useSpot,
    });
    mcp.service.attachToApplicationTargetGroup(mcpTargets);

    // --- Public load balancer: the two Next.js apps, HTTPS by host name ---------------
    const publicAlbSg = new ec2.SecurityGroup(this, 'PublicAlbSg', {
      vpc: props.vpc,
      description: 'Public ALB: HTTPS from anywhere',
    });
    publicAlbSg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS');
    publicAlbSg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), 'Redirect to HTTPS');
    appSg.addIngressRule(publicAlbSg, ec2.Port.tcp(NEXT_PORT), 'Public ALB to web and ops');

    this.publicAlb = new elbv2.ApplicationLoadBalancer(this, 'PublicAlb', {
      vpc: props.vpc,
      internetFacing: true,
      securityGroup: publicAlbSg,
      // The ops copilot streams long answers.
      idleTimeout: Duration.seconds(120),
      dropInvalidHeaderFields: true,
    });
    this.publicAlb.addRedirect({ sourcePort: 80, targetPort: 443 });
    this.protectWithWaf(this.publicAlb);
    const https = this.publicAlb.addListener('Https', {
      port: 443,
      protocol: elbv2.ApplicationProtocol.HTTPS,
      certificates: [elbv2.ListenerCertificate.fromArn(config.certificateArn)],
      sslPolicy: elbv2.SslPolicy.RECOMMENDED_TLS,
      defaultAction: notFound,
    });

    const nextApp = (name: 'web' | 'ops', url: string, priority: number) => {
      const isWeb = name === 'web';
      const client = isWeb ? auth.webClient : auth.opsClient;
      const app = service(name, {
        image: image(name),
        port: NEXT_PORT,
        cpu: 512,
        memoryMiB: 1024,
        environment: {
          NODE_ENV: 'production',
          PORT: String(NEXT_PORT),
          ...(isWeb ? { BFF_GRAPHQL_URL: `${bffUrl}/graphql` } : { BFF_URL: bffUrl }),
          AUTH_URL: url,
          AUTH_TRUST_HOST: 'true',
          // The Keycloak provider is plain OIDC: Cognito is a drop-in issuer (ADR 0011).
          AUTH_KEYCLOAK_ISSUER: auth.issuerUrl,
          AUTH_KEYCLOAK_ID: client.userPoolClientId,
          OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otel-collector:4318',
        },
        secrets: {
          AUTH_SECRET: secret(data.authSecret),
          AUTH_KEYCLOAK_SECRET: secret(isWeb ? auth.webClientSecret : auth.opsClientSecret),
        },
        healthCheck: nodeHealthCheck(NEXT_PORT, '/api/health'),
        serviceConnectServer: false,
        spot: false,
      });
      https.addTargets(toId(name), {
        priority,
        conditions: [elbv2.ListenerCondition.hostHeaders([new URL(url).host])],
        port: NEXT_PORT,
        protocol: elbv2.ApplicationProtocol.HTTP,
        targets: [app.service],
        deregistrationDelay: Duration.seconds(30),
        healthCheck: {
          path: '/api/health',
          healthyHttpCodes: '200',
          interval: Duration.seconds(15),
        },
      });
      return app;
    };
    nextApp('web', props.webUrl, 10);
    nextApp('ops', props.opsUrl, 20);

    // --- on-upload Lambda: S3 uploads/* -> TitleUploaded.v1, released as a canary -----
    const { fn, alias } = this.onUploadFunction(events);
    this.onUpload = fn;
    this.onUploadAlias = alias;
    // Imported, so the bucket notification is created in this stack (no cross-stack cycle).
    const uploads = s3.Bucket.fromBucketAttributes(this, 'UploadsRef', {
      bucketName: data.uploadsBucket.bucketName,
      bucketArn: data.uploadsBucket.bucketArn,
    });
    uploads.addEventNotification(s3.EventType.OBJECT_CREATED, new s3n.LambdaDestination(alias), {
      prefix: 'uploads/',
    });

    // --- Outputs the deploy workflow reads ---------------------------------------------
    const output = (id: string, value: string, description: string) =>
      new CfnOutput(this, id, { value, description });
    output('ClusterName', this.cluster.clusterName, 'ECS cluster');
    output('PublicAlbDns', this.publicAlb.loadBalancerDnsName, 'CNAME app. and ops. here');
    output('ApiUrl', this.api.apiEndpoint, 'Public API (GraphQL at /graphql, MCP at /mcp)');
    output('WebUrl', props.webUrl, 'Viewer app');
    output('OpsUrl', props.opsUrl, 'Ops console');
  }

  /**
   * Runs during a BFF blue/green deployment, after test traffic reaches the new tasks
   * (test listener, port 8080) and before production traffic does: the new BFF must be
   * ready and answer GraphQL, or ECS rolls the deployment back.
   */
  private smokeTestFunction(vpc: ec2.IVpc, sg: ec2.ISecurityGroup, testUrl: string) {
    return new lambda.Function(this, 'BffSmokeTest', {
      functionName: 'streampilot-bff-smoke-test',
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      timeout: Duration.seconds(30),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [sg],
      environment: { TEST_URL: testUrl },
      logGroup: new logs.LogGroup(this, 'BffSmokeTestLogs', {
        retention: logs.RetentionDays.TWO_WEEKS,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
      code: lambda.Code.fromInline(SMOKE_TEST_SOURCE),
    });
  }

  private onUploadFunction(events: EventsStack) {
    if (!existsSync(join(ON_UPLOAD_BUNDLE, 'index.js'))) {
      throw new Error(`${ON_UPLOAD_BUNDLE}/index.js is missing: run pnpm build first`);
    }
    const fn = new lambda.Function(this, 'OnUpload', {
      functionName: 'streampilot-on-upload',
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(ON_UPLOAD_BUNDLE),
      timeout: Duration.seconds(30),
      memorySize: 256,
      environment: { EVENT_BUS_NAME: events.bus.eventBusName },
      logGroup: new logs.LogGroup(this, 'OnUploadLogs', {
        logGroupName: '/streampilot/on-upload',
        retention: logs.RetentionDays.TWO_WEEKS,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    events.bus.grantPutEventsTo(fn);

    // S3 invokes the `live` alias. A new version gets 10% of invocations for 5 minutes;
    // errors in that window roll the alias back to the old version.
    const alias = new lambda.Alias(this, 'OnUploadLive', {
      aliasName: 'live',
      version: fn.currentVersion,
    });
    const errors = new cloudwatch.Alarm(this, 'OnUploadErrors', {
      alarmName: 'streampilot-on-upload-errors',
      alarmDescription: 'on-upload failed: rolls back a canary release',
      metric: alias.metricErrors({ period: Duration.minutes(1) }),
      threshold: 1,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    new codedeploy.LambdaDeploymentGroup(this, 'OnUploadCanary', {
      alias,
      deploymentConfig: codedeploy.LambdaDeploymentConfig.CANARY_10PERCENT_5MINUTES,
      alarms: [errors],
      autoRollback: { failedDeployment: true, deploymentInAlarm: true },
    });
    return { fn, alias };
  }

  /**
   * AWS WAF in front of the web and ops apps: a per-IP rate limit (the BFF limits per user,
   * because it only sees the apps' servers; ADR 0012) and AWS's rules against known exploit
   * patterns. Blocked requests are counted in CloudWatch metrics.
   */
  private protectWithWaf(alb: elbv2.ApplicationLoadBalancer): void {
    const visibility = (metricName: string) => ({
      cloudWatchMetricsEnabled: true,
      metricName,
      sampledRequestsEnabled: true,
    });
    const acl = new wafv2.CfnWebACL(this, 'PublicWaf', {
      scope: 'REGIONAL',
      defaultAction: { allow: {} },
      visibilityConfig: visibility('streampilot-public'),
      rules: [
        {
          name: 'RateLimitPerIp',
          priority: 0,
          // A page load is a few dozen requests (HTML, scripts, images, server actions).
          statement: {
            rateBasedStatement: {
              aggregateKeyType: 'IP',
              limit: WAF_REQUESTS_PER_IP_PER_MINUTE,
              evaluationWindowSec: 60,
            },
          },
          action: { block: {} },
          visibilityConfig: visibility('rate-limit-per-ip'),
        },
        {
          name: 'KnownBadInputs',
          priority: 1,
          statement: {
            managedRuleGroupStatement: {
              vendorName: 'AWS',
              name: 'AWSManagedRulesKnownBadInputsRuleSet',
            },
          },
          overrideAction: { none: {} },
          visibilityConfig: visibility('known-bad-inputs'),
        },
      ],
    });
    new wafv2.CfnWebACLAssociation(this, 'PublicWafAssociation', {
      resourceArn: alb.loadBalancerArn,
      webAclArn: acl.attrArn,
    });
  }
}

/** "otel-collector" -> "OtelCollector", for construct ids. */
function toId(name: string): string {
  return name
    .split('-')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

/** docker/camunda/application.yaml as an object (users come from the environment). */
function camundaSettings() {
  return {
    camunda: {
      backup: { webapps: { enabled: false } },
      system: { 'cpu-thread-count': '2', 'io-thread-count': '2' },
      security: {
        authentication: { method: 'basic', unprotectedApi: false },
        authorizations: { enabled: false },
        initialization: { defaultRoles: { admin: { users: [CAMUNDA_USER] } } },
      },
      data: {
        'secondary-storage': {
          type: 'rdbms',
          rdbms: {
            url: 'jdbc:h2:file:./camunda-data/h2db',
            username: 'sa',
            password: '',
            flushInterval: 'PT0.5S',
            queueSize: 1000,
          },
        },
      },
      mcp: { enabled: false },
    },
  };
}

/**
 * Bedrock resources the AI service may invoke. A `us.` model id is a cross-region
 * inference profile: it needs the profile and the model in every region it routes to.
 */
export function bedrockModelArns(stack: Stack, config: StreamPilotConfig): string[] {
  const ids = [config.bedrock.modelLarge, config.bedrock.modelSmall, config.bedrock.embeddingModel];
  return [...new Set(ids)].flatMap((id) => {
    const profile = /^(us|eu|apac|global)\.(.+)$/.exec(id);
    if (!profile) return [`arn:aws:bedrock:${stack.region}::foundation-model/${id}`];
    return [
      `arn:aws:bedrock:${stack.region}:${stack.account}:inference-profile/${id}`,
      `arn:aws:bedrock:*::foundation-model/${profile[2] ?? id}`,
    ];
  });
}

const SMOKE_TEST_SOURCE = `
exports.handler = async () => {
  const base = process.env.TEST_URL;
  const call = (path, init) => fetch(base + path, { ...init, signal: AbortSignal.timeout(5000) });
  try {
    const ready = await call('/health/ready');
    const graphql = await call('/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '{ __typename }' }),
    });
    console.log(JSON.stringify({ ready: ready.status, graphql: graphql.status }));
    return { hookStatus: ready.ok && graphql.ok ? 'SUCCEEDED' : 'FAILED' };
  } catch (error) {
    console.error(error);
    return { hookStatus: 'FAILED' };
  }
};
`;
