import { Duration, RemovalPolicy } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

export interface AppServiceProps {
  cluster: ecs.ICluster;
  securityGroup: ec2.ISecurityGroup;
  /** Service Connect name (other services call http://<name>:<port>) and log stream prefix. */
  name: string;
  image: ecs.ContainerImage;
  port: number;
  /** vCPU units (256 = 0.25 vCPU) and memory in MiB, a valid Fargate pair. */
  cpu: number;
  memoryMiB: number;
  environment?: Record<string, string>;
  secrets?: Record<string, ecs.Secret>;
  /** Overrides the image's command, e.g. to build DATABASE_URL from a secret first. */
  command?: string[];
  entryPoint?: string[];
  /** Container health check, run inside the container (see `nodeHealthCheck`). */
  healthCheck?: ecs.HealthCheck;
  /** Other services call this one through Service Connect. False for clients only. */
  serviceConnectServer?: boolean;
  /** Fargate Spot (cheaper, may be stopped with a 2-minute warning). */
  spot?: boolean;
  /** Extra service settings (deployment strategy, counts) for special cases. */
  serviceProps?: Partial<ecs.FargateServiceProps>;
}

/** A health check for a Node image (node:24-slim has no curl). */
export function nodeHealthCheck(port: number, path: string): ecs.HealthCheck {
  const script = `fetch('http://127.0.0.1:${String(port)}${path}').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))`;
  return {
    command: ['CMD', 'node', '-e', script],
    interval: Duration.seconds(30),
    timeout: Duration.seconds(5),
    retries: 3,
    startPeriod: Duration.seconds(60),
  };
}

/** A health check for the Python image. */
export function pythonHealthCheck(port: number, path: string): ecs.HealthCheck {
  const script = `import sys,urllib.request as u; sys.exit(0 if u.urlopen('http://127.0.0.1:${String(port)}${path}',timeout=4).status==200 else 1)`;
  return {
    command: ['CMD', 'python', '-c', script],
    interval: Duration.seconds(30),
    timeout: Duration.seconds(5),
    retries: 3,
    startPeriod: Duration.seconds(90),
  };
}

/**
 * One StreamPilot service on Fargate (Graviton/ARM64), in the private subnets:
 * its task definition, log group (2 weeks), Service Connect entry and rolling deployment
 * with the circuit breaker (a release that never gets healthy rolls back by itself).
 */
export class AppService extends Construct {
  readonly service: ecs.FargateService;
  readonly taskDefinition: ecs.FargateTaskDefinition;
  readonly container: ecs.ContainerDefinition;
  readonly logGroup: logs.LogGroup;

  constructor(scope: Construct, id: string, props: AppServiceProps) {
    super(scope, id);

    this.logGroup = new logs.LogGroup(this, 'Logs', {
      logGroupName: `/streampilot/${props.name}`,
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    this.taskDefinition = new ecs.FargateTaskDefinition(this, 'Task', {
      cpu: props.cpu,
      memoryLimitMiB: props.memoryMiB,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.ARM64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });

    this.container = this.taskDefinition.addContainer('app', {
      containerName: props.name,
      image: props.image,
      environment: props.environment,
      secrets: props.secrets,
      command: props.command,
      entryPoint: props.entryPoint,
      healthCheck: props.healthCheck,
      portMappings: [{ name: props.name, containerPort: props.port, protocol: ecs.Protocol.TCP }],
      logging: ecs.LogDrivers.awsLogs({ logGroup: this.logGroup, streamPrefix: props.name }),
      // Lets the app finish in-flight requests on SIGTERM (Nest shutdown hooks).
      stopTimeout: Duration.seconds(30),
    });

    this.service = new ecs.FargateService(this, 'Service', {
      cluster: props.cluster,
      taskDefinition: this.taskDefinition,
      serviceName: props.name,
      desiredCount: 1,
      securityGroups: [props.securityGroup],
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      assignPublicIp: false,
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      circuitBreaker: { enable: true, rollback: true },
      capacityProviderStrategies: [
        { capacityProvider: props.spot ? 'FARGATE_SPOT' : 'FARGATE', weight: 1 },
      ],
      serviceConnectConfiguration: {
        services:
          props.serviceConnectServer === false
            ? []
            : [{ portMappingName: props.name, dnsName: props.name, port: props.port }],
        logDriver: ecs.LogDrivers.awsLogs({
          logGroup: this.logGroup,
          streamPrefix: `${props.name}-connect`,
        }),
      },
      ...props.serviceProps,
    });
  }
}
