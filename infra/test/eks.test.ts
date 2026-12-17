import { Match, Template } from 'aws-cdk-lib/assertions';
import type { StreamPilotStacks } from '../src/app';
import { resources, synth } from './helpers';

/** Services that call AWS APIs; web, ops and the MCP server get no role. */
const WITH_ROLE = ['ai', 'bff', 'catalog', 'entitlement', 'playback', 'workflow'];

let stacks: StreamPilotStacks;
let eks: Template;

beforeAll(() => {
  stacks = synth({ eks: 'true' });
  if (!stacks.eks) throw new Error('eks=true did not create the EKS stack');
  eks = Template.fromStack(stacks.eks);
});

/** IAM policy statements attached to the role behind one service's Pod Identity. */
function statementsOf(serviceAccount: string): Record<string, unknown>[] {
  const association = resources(eks, 'AWS::EKS::PodIdentityAssociation').find(
    ([, resource]) => resource.Properties.ServiceAccount === serviceAccount,
  );
  if (!association) throw new Error(`No Pod Identity for ${serviceAccount}`);
  const roleRef = association[1].Properties.RoleArn as { 'Fn::GetAtt': [string, string] };
  const roleId = roleRef['Fn::GetAtt'][0];
  return resources(eks, 'AWS::IAM::Policy')
    .filter(([, policy]) =>
      (policy.Properties.Roles as { Ref: string }[]).some((r) => r.Ref === roleId),
    )
    .flatMap(([, policy]) => {
      const document = policy.Properties.PolicyDocument as { Statement: Record<string, unknown>[] };
      return document.Statement;
    });
}

function actionsOf(serviceAccount: string): string[] {
  return statementsOf(serviceAccount).flatMap((statement) => [statement.Action].flat() as string[]);
}

describe('EKS (optional)', () => {
  it('is not created unless asked for', () => {
    expect(synth().eks).toBeUndefined();
  });

  it('runs an Auto Mode cluster in the private subnets', () => {
    eks.hasResourceProperties('AWS::EKS::Cluster', {
      Name: 'streampilot',
      Version: '1.34',
      ComputeConfig: { Enabled: true, NodePools: ['system', 'general-purpose'] },
      ResourcesVpcConfig: Match.objectLike({ SubnetIds: Match.anyValue() }),
    });
    expect(resources(eks, 'AWS::EKS::Nodegroup')).toHaveLength(0);
  });

  it('gives each service account in the chart namespace its own role', () => {
    const associations = resources(eks, 'AWS::EKS::PodIdentityAssociation').map(
      ([, resource]) => resource.Properties,
    );
    expect(associations.map((a) => a.ServiceAccount).sort()).toEqual(WITH_ROLE);
    expect(new Set(associations.map((a) => a.Namespace))).toEqual(new Set(['streampilot']));
    const roleArns = associations.map((a) => JSON.stringify(a.RoleArn));
    expect(new Set(roleArns).size).toBe(WITH_ROLE.length);

    eks.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Action: ['sts:AssumeRole', 'sts:TagSession'],
            Principal: { Service: 'pods.eks.amazonaws.com' },
          }),
        ],
      },
    });
  });

  it('grants the same least privilege as the ECS task roles', () => {
    expect(actionsOf('ai')).toEqual(expect.arrayContaining(['bedrock:InvokeModel']));
    for (const name of WITH_ROLE.filter((n) => n !== 'ai')) {
      expect(actionsOf(name).filter((action) => action.startsWith('bedrock:'))).toEqual([]);
    }
    expect(actionsOf('playback')).toEqual(
      expect.arrayContaining(['kinesis:PutRecord', 's3:GetObject*']),
    );
    expect(actionsOf('entitlement')).not.toEqual(expect.arrayContaining(['s3:GetObject*']));
  });

  it('lets the pods reach Postgres and Valkey', () => {
    for (const port of [5432, 6379]) {
      eks.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
        IpProtocol: 'tcp',
        FromPort: port,
        ToPort: port,
        SourceSecurityGroupId: Match.anyValue(),
      });
    }
  });

  it('makes the deploy role a cluster admin, for helm', () => {
    const entries = resources(eks, 'AWS::EKS::AccessEntry').map(([, entry]) => entry.Properties);
    const admin = entries.find((entry) =>
      JSON.stringify(entry.AccessPolicies).includes('AmazonEKSClusterAdminPolicy'),
    );
    expect(admin?.AccessPolicies).toEqual([
      expect.objectContaining({ AccessScope: { Type: 'cluster' } }),
    ]);
    expect(JSON.stringify(admin?.PrincipalArn)).toContain('DeployRole');
  });
});
