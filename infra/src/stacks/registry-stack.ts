import { RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import type { Construct } from 'constructs';

/** One image per deployable, built from docker/*.Dockerfile by the deploy workflow. */
export const IMAGES = [
  'bff',
  'catalog',
  'entitlement',
  'playback',
  'workflow',
  'mcp-server',
  'ai',
  'web',
  'ops',
  'migrate',
] as const;
export type ImageName = (typeof IMAGES)[number];

/**
 * ECR repositories, in their own stack: the deploy workflow creates this stack first,
 * pushes the images, then deploys the stacks whose services run them.
 */
export class RegistryStack extends Stack {
  readonly repositories: Record<ImageName, ecr.Repository>;

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);
    const repositories: Partial<Record<ImageName, ecr.Repository>> = {};
    for (const name of IMAGES) {
      repositories[name] = new ecr.Repository(this, `Repo-${name}`, {
        repositoryName: `streampilot/${name}`,
        imageScanOnPush: true,
        imageTagMutability: ecr.TagMutability.IMMUTABLE,
        // Old images cost storage; ten releases are enough to roll back.
        lifecycleRules: [{ maxImageCount: 10 }],
        removalPolicy: RemovalPolicy.DESTROY,
        emptyOnDelete: true,
      });
    }
    this.repositories = repositories as Record<ImageName, ecr.Repository>;
  }
}
