import { Stack, type StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import type { Construct } from 'constructs';

/**
 * VPC in two Availability Zones:
 * - public subnets: the public load balancer and the NAT gateway;
 * - private subnets (egress through NAT): ECS tasks and the Lambda;
 * - isolated subnets (no internet): RDS and ElastiCache.
 *
 * One NAT gateway, not one per AZ: about $33/month saved for a demo, at the cost of
 * outbound traffic stopping if that AZ fails. S3 and DynamoDB traffic skips the NAT
 * through free gateway endpoints.
 */
export class NetworkStack extends Stack {
  readonly vpc: ec2.Vpc;
  /**
   * Shared by every ECS task and the Lambda. The database and the cache accept this
   * group only, and defining it here (not with the services) keeps stacks free of cycles.
   */
  readonly appSecurityGroup: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    this.vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.40.0.0/16'),
      maxAzs: 2,
      natGateways: 1,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 22 },
        { name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
      gatewayEndpoints: {
        S3: { service: ec2.GatewayVpcEndpointAwsService.S3 },
        DynamoDB: { service: ec2.GatewayVpcEndpointAwsService.DYNAMODB },
      },
    });

    this.appSecurityGroup = new ec2.SecurityGroup(this, 'AppSecurityGroup', {
      vpc: this.vpc,
      description: 'StreamPilot ECS tasks and Lambda functions',
    });
    // Services call each other directly (Service Connect) inside the group.
    this.appSecurityGroup.addIngressRule(
      this.appSecurityGroup,
      ec2.Port.allTcp(),
      'Service to service',
    );
  }
}
