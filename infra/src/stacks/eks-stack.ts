import { CfnOutput, Stack, type StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { CfnPodIdentityAssociation } from 'aws-cdk-lib/aws-eks';
import * as eks from 'aws-cdk-lib/aws-eks-v2';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';
import type { StreamPilotConfig } from '../config';
import { bedrockModelArns } from './compute-stack';
import type { DataStack } from './data-stack';
import type { EventsStack } from './events-stack';

/** The namespace the Helm chart (deploy/helm/streampilot) is installed in. */
export const EKS_NAMESPACE = 'streampilot';

export interface EksStackProps extends StackProps {
  config: StreamPilotConfig;
  vpc: ec2.IVpc;
  data: DataStack;
  events: EventsStack;
  /** Gets cluster admin, to run `helm upgrade` from the deploy workflow. */
  deployRole: iam.IRole;
}

/**
 * Optional (`-c eks=true`): an EKS cluster in the same VPC, for the Helm chart instead of
 * ECS (ADR 0018). The data, event and auth stacks are shared; only compute changes.
 *
 * - Auto Mode: EKS runs the nodes, the load balancer controller and the storage driver,
 *   so there are no node groups to patch and no kubectl Lambda in the stack.
 * - Pod Identity: each service's ServiceAccount (created by the chart) gets its own IAM
 *   role with the same grants as its ECS task role.
 */
export class EksStack extends Stack {
  readonly cluster: eks.Cluster;

  constructor(scope: Construct, id: string, props: EksStackProps) {
    super(scope, id, props);
    const { config, data, events } = props;

    this.cluster = new eks.Cluster(this, 'Cluster', {
      clusterName: 'streampilot',
      version: eks.KubernetesVersion.V1_34,
      vpc: props.vpc,
      vpcSubnets: [{ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }],
      defaultCapacityType: eks.DefaultCapacityType.AUTOMODE,
      compute: { nodePools: ['system', 'general-purpose'] },
      clusterLogging: [eks.ClusterLoggingTypes.API, eks.ClusterLoggingTypes.AUDIT],
    });
    this.cluster.grantAccess('DeployAdmin', props.deployRole.roleArn, [
      eks.AccessPolicy.fromAccessPolicyName('AmazonEKSClusterAdminPolicy', {
        accessScopeType: eks.AccessScopeType.CLUSTER,
      }),
    ]);

    // Auto Mode nodes carry the cluster security group: let them reach Postgres and Valkey.
    // The rules live in this stack, so the data stack never depends on the cluster.
    const allowPods = (id: string, securityGroup: ec2.ISecurityGroup, port: number) =>
      new ec2.CfnSecurityGroupIngress(this, id, {
        groupId: securityGroup.securityGroupId,
        sourceSecurityGroupId: this.cluster.clusterSecurityGroupId,
        ipProtocol: 'tcp',
        fromPort: port,
        toPort: port,
        description: 'EKS pods',
      });
    allowPods('DatabaseFromPods', data.databaseSecurityGroup, 5432);
    allowPods('CacheFromPods', data.cacheSecurityGroup, 6379);

    // --- One IAM role per service, the same grants as on ECS ------------------------------
    const podRole = (serviceAccount: string) => {
      const role = new iam.Role(this, `${toId(serviceAccount)}PodRole`, {
        description: `StreamPilot ${serviceAccount} pods (EKS Pod Identity)`,
        assumedBy: new iam.ServicePrincipal('pods.eks.amazonaws.com').withSessionTags(),
      });
      new CfnPodIdentityAssociation(this, `${toId(serviceAccount)}PodIdentity`, {
        clusterName: this.cluster.clusterName,
        namespace: EKS_NAMESPACE,
        serviceAccount,
        roleArn: role.roleArn,
      });
      return role;
    };

    const catalog = podRole('catalog');
    events.bus.grantPutEventsTo(catalog);
    events.telemetryStream.grantRead(catalog);

    const entitlement = podRole('entitlement');
    data.entitlementTable.grantReadWriteData(entitlement);
    events.bus.grantPutEventsTo(entitlement);

    const playback = podRole('playback');
    data.playbackTable.grantReadWriteData(playback);
    data.mediaBucket.grantRead(playback);
    events.telemetryStream.grantWrite(playback);
    events.bus.grantPutEventsTo(playback);

    const workflow = podRole('workflow');
    events.workflowEvents.queue.grantConsumeMessages(workflow);
    events.notificationsTopic.grantPublish(workflow);
    data.uploadsBucket.grantPut(workflow);
    events.bus.grantPutEventsTo(workflow);

    const bff = podRole('bff');
    events.bffEvents.queue.grantConsumeMessages(bff);
    events.bus.grantPutEventsTo(bff);

    const ai = podRole('ai');
    events.aiJobs.queue.grantConsumeMessages(ai);
    events.bus.grantPutEventsTo(ai);
    ai.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
        resources: bedrockModelArns(this, config),
      }),
    );
    ai.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ['bedrock:ApplyGuardrail'],
        resources: [`arn:aws:bedrock:${this.region}:${this.account}:guardrail/*`],
      }),
    );
    // web, ops and mcp-server call no AWS API: their ServiceAccounts get no role.

    new CfnOutput(this, 'ClusterName', { value: this.cluster.clusterName });
    new CfnOutput(this, 'KubeconfigCommand', {
      value: `aws eks update-kubeconfig --region ${this.region} --name ${this.cluster.clusterName}`,
      description:
        'Then: helm upgrade --install streampilot deploy/helm/streampilot -n streampilot',
    });
  }
}

/** "mcp-server" -> "McpServer", for construct ids. */
function toId(name: string): string {
  return name
    .split('-')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}
