import { type App, Tags } from 'aws-cdk-lib';
import { loadConfig, type StreamPilotConfig } from './config';
import { AuthStack } from './stacks/auth-stack';
import { ComputeStack } from './stacks/compute-stack';
import { DataStack } from './stacks/data-stack';
import { EksStack } from './stacks/eks-stack';
import { EventsStack } from './stacks/events-stack';
import { MigrateStack } from './stacks/migrate-stack';
import { NetworkStack } from './stacks/network-stack';
import { ObservabilityStack } from './stacks/observability-stack';
import { PipelineStack } from './stacks/pipeline-stack';
import { RegistryStack } from './stacks/registry-stack';

export interface StreamPilotStacks {
  config: StreamPilotConfig;
  registry: RegistryStack;
  network: NetworkStack;
  data: DataStack;
  events: EventsStack;
  auth: AuthStack;
  migrate: MigrateStack;
  compute: ComputeStack;
  observability: ObservabilityStack;
  pipeline: PipelineStack;
  /** Only with `-c eks=true`. */
  eks: EksStack | undefined;
}

/**
 * Builds every stack. Used by bin/streampilot.ts and by the tests, so the tests check
 * exactly what `cdk synth` produces.
 */
export function buildApp(app: App): StreamPilotStacks {
  const config = loadConfig(app.node);
  const env = { account: config.account, region: config.region };
  const webUrl = `https://app.${config.domainName}`;
  const opsUrl = `https://ops.${config.domainName}`;

  const registry = new RegistryStack(app, 'StreamPilot-Registry', { env });
  const network = new NetworkStack(app, 'StreamPilot-Network', { env });
  const data = new DataStack(app, 'StreamPilot-Data', {
    env,
    vpc: network.vpc,
    appSecurityGroup: network.appSecurityGroup,
    opsOrigin: opsUrl,
  });
  const events = new EventsStack(app, 'StreamPilot-Events', { env });
  const auth = new AuthStack(app, 'StreamPilot-Auth', { env, config, webUrl, opsUrl });

  const migrate = new MigrateStack(app, 'StreamPilot-Migrate', {
    env,
    config,
    vpc: network.vpc,
    appSecurityGroup: network.appSecurityGroup,
    registry,
    data,
  });
  const compute = new ComputeStack(app, 'StreamPilot-Compute', {
    env,
    config,
    vpc: network.vpc,
    appSecurityGroup: network.appSecurityGroup,
    registry,
    data,
    events,
    auth,
    webUrl,
    opsUrl,
  });

  const observability = new ObservabilityStack(app, 'StreamPilot-Observability', {
    env,
    config,
    compute,
    events,
  });
  const pipeline = new PipelineStack(app, 'StreamPilot-Pipeline', {
    env,
    config,
    registry,
  });

  // Optional: the same services on Kubernetes, next to ECS (ADR 0018).
  const eks = config.eks
    ? new EksStack(app, 'StreamPilot-Eks', {
        env,
        config,
        vpc: network.vpc,
        data,
        events,
        deployRole: pipeline.deployRole,
      })
    : undefined;

  Tags.of(app).add('project', 'streampilot');
  return {
    config,
    registry,
    network,
    data,
    events,
    auth,
    migrate,
    compute,
    observability,
    pipeline,
    eks,
  };
}
