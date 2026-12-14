import { CfnOutput, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';
import type { StreamPilotConfig } from '../config';
import type { DataStack } from './data-stack';
import type { RegistryStack } from './registry-stack';

export interface MigrateStackProps extends StackProps {
  config: StreamPilotConfig;
  vpc: ec2.IVpc;
  appSecurityGroup: ec2.ISecurityGroup;
  registry: RegistryStack;
  data: DataStack;
}

/** Family of the migrate task definition; the deploy role may run only this family. */
export const MIGRATE_FAMILY = 'streampilot-migrate';
/** A cluster for one-off tasks (an ECS cluster costs nothing on Fargate). */
export const JOBS_CLUSTER = 'streampilot-jobs';

/**
 * The one-off migrate task (docker/migrate): per-service roles, databases and schemas,
 * then the catalog's Prisma migrations. In its own stack, apart from the services, so
 * the deploy workflow can update it to the new image and run it *before* the services
 * roll out, and on the very first deploy, before any service exists.
 */
export class MigrateStack extends Stack {
  readonly taskDefinition: ecs.FargateTaskDefinition;
  readonly cluster: ecs.Cluster;

  constructor(scope: Construct, id: string, props: MigrateStackProps) {
    super(scope, id, props);
    const { data } = props;

    this.cluster = new ecs.Cluster(this, 'Cluster', { vpc: props.vpc, clusterName: JOBS_CLUSTER });

    this.taskDefinition = new ecs.FargateTaskDefinition(this, 'Task', {
      family: MIGRATE_FAMILY,
      cpu: 256,
      memoryLimitMiB: 512,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.ARM64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });
    this.taskDefinition.addContainer('migrate', {
      containerName: 'migrate',
      image: ecs.ContainerImage.fromEcrRepository(
        props.registry.repositories.migrate,
        props.config.imageTag,
      ),
      environment: {
        PGHOST: data.database.dbInstanceEndpointAddress,
        PGPORT: data.database.dbInstanceEndpointPort,
      },
      secrets: {
        POSTGRES_USER: ecs.Secret.fromSecretsManager(data.databaseSecret, 'username'),
        POSTGRES_PASSWORD: ecs.Secret.fromSecretsManager(data.databaseSecret, 'password'),
        CATALOG_DB_PASSWORD: ecs.Secret.fromSecretsManager(data.catalogDbPassword),
        AI_DB_PASSWORD: ecs.Secret.fromSecretsManager(data.aiDbPassword),
      },
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: 'migrate',
        logGroup: new logs.LogGroup(this, 'Logs', {
          logGroupName: '/streampilot/migrate',
          retention: logs.RetentionDays.TWO_WEEKS,
          removalPolicy: RemovalPolicy.DESTROY,
        }),
      }),
    });

    // What `aws ecs run-task` needs (read by .github/workflows/deploy.yml).
    const subnets = props.vpc.selectSubnets({ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS });
    new CfnOutput(this, 'ClusterName', { value: this.cluster.clusterName });
    new CfnOutput(this, 'TaskDefinitionArn', { value: this.taskDefinition.taskDefinitionArn });
    new CfnOutput(this, 'SubnetIds', { value: subnets.subnetIds.join(',') });
    new CfnOutput(this, 'SecurityGroupId', { value: props.appSecurityGroup.securityGroupId });
  }
}
