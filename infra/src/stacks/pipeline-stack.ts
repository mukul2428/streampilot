import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';
import type { StreamPilotConfig } from '../config';
import type { ComputeStack } from './compute-stack';
import { IMAGES, type RegistryStack } from './registry-stack';

export interface PipelineStackProps extends StackProps {
  config: StreamPilotConfig;
  registry: RegistryStack;
  compute: ComputeStack;
}

const GITHUB_OIDC = 'token.actions.githubusercontent.com';

/**
 * Lets the deploy workflow (.github/workflows/deploy.yml) reach AWS without stored keys:
 * GitHub's OIDC token for a job in the `production` environment of this repository is
 * exchanged for short-lived credentials of the deploy role.
 *
 * The role can push images, run the migrate task and assume the CDK bootstrap roles
 * (which do the CloudFormation work); nothing else. Deploy this stack once by hand:
 * the workflow cannot create the role it needs to run.
 */
export class PipelineStack extends Stack {
  readonly deployRole: iam.Role;

  constructor(scope: Construct, id: string, props: PipelineStackProps) {
    super(scope, id, props);
    const { config, registry, compute } = props;

    // An account holds one provider per URL: import it when it already exists.
    const provider = config.githubOidcProviderArn
      ? iam.OidcProviderNative.fromOidcProviderArn(this, 'GitHub', config.githubOidcProviderArn)
      : new iam.OidcProviderNative(this, 'GitHub', {
          url: `https://${GITHUB_OIDC}`,
          clientIds: ['sts.amazonaws.com'],
        });

    this.deployRole = new iam.Role(this, 'DeployRole', {
      roleName: 'streampilot-github-deploy',
      description: `GitHub Actions deploys of ${config.githubRepository} (production environment)`,
      maxSessionDuration: Duration.hours(1),
      assumedBy: new iam.WebIdentityPrincipal(provider.oidcProviderArn, {
        StringEquals: {
          [`${GITHUB_OIDC}:aud`]: 'sts.amazonaws.com',
          // Only jobs that run in the protected `production` environment.
          [`${GITHUB_OIDC}:sub`]: `repo:${config.githubRepository}:environment:production`,
        },
      }),
    });

    // cdk deploy: CloudFormation and asset uploads go through the bootstrap roles.
    this.deployRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['sts:AssumeRole'],
        resources: [
          `arn:aws:iam::${this.account}:role/cdk-hnb659fds-*-${this.account}-${this.region}`,
        ],
      }),
    );
    this.deployRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['cloudformation:DescribeStacks'],
        resources: [`arn:aws:cloudformation:${this.region}:${this.account}:stack/StreamPilot-*/*`],
      }),
    );

    // Image pushes.
    this.deployRole.addToPolicy(
      new iam.PolicyStatement({ actions: ['ecr:GetAuthorizationToken'], resources: ['*'] }),
    );
    for (const name of IMAGES) registry.repositories[name].grantPullPush(this.deployRole);

    // The migrate task: run it, wait for it, read its logs.
    const migrate = compute.migrateTask;
    this.deployRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['ecs:RunTask'],
        resources: [migrate.taskDefinitionArn],
      }),
    );
    this.deployRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['ecs:DescribeTasks'],
        resources: [`arn:aws:ecs:${this.region}:${this.account}:task/streampilot/*`],
      }),
    );
    this.deployRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['iam:PassRole'],
        resources: [migrate.taskRole, migrate.executionRole]
          .filter((role): role is iam.IRole => role !== undefined)
          .map((role) => role.roleArn),
      }),
    );
    this.deployRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['logs:GetLogEvents', 'logs:FilterLogEvents'],
        resources: [`arn:aws:logs:${this.region}:${this.account}:log-group:/streampilot/migrate:*`],
      }),
    );

    new CfnOutput(this, 'DeployRoleArn', {
      value: this.deployRole.roleArn,
      description: 'Set as the AWS_DEPLOY_ROLE_ARN variable of the production environment',
    });
  }
}
