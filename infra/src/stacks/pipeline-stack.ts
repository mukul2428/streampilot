import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';
import type { StreamPilotConfig } from '../config';
import { JOBS_CLUSTER, MIGRATE_FAMILY } from './migrate-stack';
import { IMAGES, type RegistryStack } from './registry-stack';

export interface PipelineStackProps extends StackProps {
  config: StreamPilotConfig;
  registry: RegistryStack;
}

const GITHUB_OIDC = 'token.actions.githubusercontent.com';

/**
 * Lets the deploy workflow (.github/workflows/deploy.yml) reach AWS without stored keys:
 * GitHub's OIDC token for a job in the `production` environment of this repository is
 * exchanged for short-lived credentials of the deploy role.
 *
 * The role can push images, run the migrate task and assume the CDK bootstrap roles
 * (which do the CloudFormation work); nothing else. Deploy this stack (with the registry)
 * once by hand: the workflow cannot create the role it needs to run.
 */
export class PipelineStack extends Stack {
  readonly deployRole: iam.Role;

  constructor(scope: Construct, id: string, props: PipelineStackProps) {
    super(scope, id, props);
    const { config, registry } = props;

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

    // The migrate task: register its new revision (cdk deploy does), run it, wait for it,
    // read its logs. Matched by name, so this stack does not depend on the others and can
    // be deployed first, before anything else exists.
    const arn = (service: string, resource: string) =>
      `arn:aws:${service}:${this.region}:${this.account}:${resource}`;
    this.deployRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['ecs:RunTask'],
        resources: [arn('ecs', `task-definition/${MIGRATE_FAMILY}:*`)],
      }),
    );
    this.deployRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['ecs:DescribeTasks'],
        resources: [arn('ecs', `task/${JOBS_CLUSTER}/*`)],
      }),
    );
    this.deployRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['iam:PassRole'],
        resources: [`arn:aws:iam::${this.account}:role/StreamPilot-Migrate-*`],
        conditions: { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } },
      }),
    );
    this.deployRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['logs:GetLogEvents', 'logs:FilterLogEvents'],
        resources: [arn('logs', 'log-group:/streampilot/migrate:*')],
      }),
    );
    // Rollback reads which image the BFF runs before the release (read-only calls).
    this.deployRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['ecs:DescribeServices', 'ecs:DescribeTaskDefinition'],
        resources: ['*'],
      }),
    );

    new CfnOutput(this, 'DeployRoleArn', {
      value: this.deployRole.roleArn,
      description: 'Set as the AWS_DEPLOY_ROLE_ARN variable of the production environment',
    });
  }
}
