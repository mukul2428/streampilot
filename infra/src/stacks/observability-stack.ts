import { Duration, Stack, type StackProps } from 'aws-cdk-lib';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import type { Construct } from 'constructs';
import type { StreamPilotConfig } from '../config';
import type { ComputeStack } from './compute-stack';
import type { EventsStack } from './events-stack';

export interface ObservabilityStackProps extends StackProps {
  config: StreamPilotConfig;
  compute: ComputeStack;
  events: EventsStack;
}

/** CloudWatch metrics the OTel collector writes (src/otel-collector.yaml). */
const NAMESPACE = 'StreamPilot';

/**
 * The AWS side of Phase 5's observability: a CloudWatch dashboard, alarms on the
 * spec's signals (5xx, p95 latency, anything in a dead-letter queue, LLM spend per day)
 * and a monthly budget. Alarms and budget alerts go to the streampilot-alerts topic,
 * and to an email address when one is configured.
 * Traces are in X-Ray, logs in CloudWatch Logs under /streampilot/<service>.
 */
export class ObservabilityStack extends Stack {
  readonly alarms: cloudwatch.Alarm[] = [];

  constructor(scope: Construct, id: string, props: ObservabilityStackProps) {
    super(scope, id, props);
    const { compute, events, config } = props;
    const topic = events.alertsTopic;
    if (config.alertEmail) {
      topic.addSubscription(new subscriptions.EmailSubscription(config.alertEmail));
    }
    const notify = new actions.SnsAction(topic);
    const alarm = (id: string, alarmProps: cloudwatch.AlarmProps) => {
      const created = new cloudwatch.Alarm(this, id, {
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        ...alarmProps,
      });
      created.addAlarmAction(notify);
      created.addOkAction(notify);
      this.alarms.push(created);
      return created;
    };

    // --- Errors and latency --------------------------------------------------------
    const publicAlb = compute.publicAlb.metrics;
    const public5xx = new cloudwatch.MathExpression({
      expression: 'FILL(elb, 0) + FILL(target, 0)',
      label: '5xx (load balancer + apps)',
      usingMetrics: {
        elb: publicAlb.httpCodeElb(elbv2.HttpCodeElb.ELB_5XX_COUNT),
        target: publicAlb.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT),
      },
      period: Duration.minutes(5),
    });
    alarm('Public5xx', {
      alarmName: 'streampilot-public-5xx',
      alarmDescription: 'web or ops answer 5xx',
      metric: public5xx,
      threshold: 10,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    });

    const [bffBlue, bffGreen] = compute.bffTargetGroups;
    if (!bffBlue || !bffGreen) throw new Error('BFF target groups missing');
    const bffP95 = new cloudwatch.MathExpression({
      expression: 'MAX([blue, green])',
      label: 'BFF p95 (s)',
      usingMetrics: {
        blue: bffBlue.metrics.targetResponseTime({ statistic: 'p95' }),
        green: bffGreen.metrics.targetResponseTime({ statistic: 'p95' }),
      },
      period: Duration.minutes(5),
    });
    alarm('BffLatencyP95', {
      alarmName: 'streampilot-bff-p95',
      alarmDescription: 'BFF p95 latency above 1.5 s for 15 minutes',
      metric: bffP95,
      threshold: 1.5,
      evaluationPeriods: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
    });

    // --- Dead-letter queues: one message is already a problem -------------------------
    const queues = [events.aiJobs, events.workflowEvents, events.bffEvents];
    for (const { dlq } of queues) {
      alarm(`Dlq-${dlq.node.id}`, {
        alarmName: `streampilot-${dlq.node.id}-not-empty`,
        alarmDescription: `Messages in ${dlq.node.id}: inspect, fix, redrive (docs/aws-deployment.md)`,
        metric: dlq.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(5) }),
        threshold: 0,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      });
    }

    // --- LLM spend: the AI service's streampilot.llm.cost counter, in USD ------------
    const llmCost = new cloudwatch.Metric({
      namespace: NAMESPACE,
      metricName: 'streampilot.llm.cost',
      dimensionsMap: { 'service.name': 'ai' },
      statistic: 'Sum',
      period: Duration.days(1),
      label: 'LLM cost (USD/day)',
    });
    alarm('LlmCostPerDay', {
      alarmName: 'streampilot-llm-cost-per-day',
      alarmDescription: `LLM spend above $${String(config.llmDailyCostAlarmUsd)} in a day`,
      metric: llmCost,
      threshold: config.llmDailyCostAlarmUsd,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
    });

    // --- Release alarms live with what they roll back; notify on them too -------------
    for (const construct of compute.node.findAll()) {
      if (construct instanceof cloudwatch.Alarm) construct.addAlarmAction(notify);
    }

    this.dashboard({ compute, events, public5xx, bffP95, llmCost });

    // --- Monthly budget ------------------------------------------------------------------
    topic.addToResourcePolicy(
      new iam.PolicyStatement({
        actions: ['sns:Publish'],
        principals: [new iam.ServicePrincipal('budgets.amazonaws.com')],
        resources: [topic.topicArn],
      }),
    );
    const subscribers = [
      { subscriptionType: 'SNS', address: topic.topicArn },
      ...(config.alertEmail ? [{ subscriptionType: 'EMAIL', address: config.alertEmail }] : []),
    ];
    new budgets.CfnBudget(this, 'MonthlyBudget', {
      budget: {
        budgetName: 'streampilot-monthly',
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: config.monthlyBudgetUsd, unit: 'USD' },
      },
      notificationsWithSubscribers: [
        {
          notification: {
            notificationType: 'ACTUAL',
            comparisonOperator: 'GREATER_THAN',
            threshold: 80,
            thresholdType: 'PERCENTAGE',
          },
          subscribers,
        },
        {
          notification: {
            notificationType: 'FORECASTED',
            comparisonOperator: 'GREATER_THAN',
            threshold: 100,
            thresholdType: 'PERCENTAGE',
          },
          subscribers,
        },
      ],
    });
  }

  private dashboard(input: {
    compute: ComputeStack;
    events: EventsStack;
    public5xx: cloudwatch.IMetric;
    bffP95: cloudwatch.IMetric;
    llmCost: cloudwatch.IMetric;
  }): void {
    const { compute, events } = input;
    const graph = (title: string, left: cloudwatch.IMetric[], width = 8) =>
      new cloudwatch.GraphWidget({ title, left, width, height: 6 });
    const custom = (metricName: string, label: string, statistic = 'Sum') =>
      new cloudwatch.Metric({
        namespace: NAMESPACE,
        metricName,
        dimensionsMap: { 'service.name': 'ai' },
        statistic,
        period: Duration.hours(1),
        label,
      });
    const ecsMetric = (serviceName: string, metricName: string) =>
      new cloudwatch.Metric({
        namespace: 'AWS/ECS',
        metricName,
        dimensionsMap: { ClusterName: compute.cluster.clusterName, ServiceName: serviceName },
        statistic: 'Average',
        period: Duration.minutes(5),
        label: serviceName,
      });
    const serviceNames = Object.keys(compute.services);

    const board = new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: 'StreamPilot',
      defaultInterval: Duration.hours(6),
    });
    board.addWidgets(
      new cloudwatch.TextWidget({
        markdown:
          '# StreamPilot\nTraces: X-Ray. Logs: CloudWatch Logs `/streampilot/<service>`. ' +
          'Alarms notify the `streampilot-alerts` topic.',
        width: 24,
        height: 2,
      }),
    );
    board.addWidgets(
      graph('Public requests', [compute.publicAlb.metrics.requestCount()]),
      graph('Public 5xx', [input.public5xx]),
      graph('BFF p95 latency (s)', [input.bffP95]),
    );
    board.addWidgets(
      graph(
        'Work queues (visible)',
        [events.aiJobs, events.workflowEvents, events.bffEvents].map(({ queue }) =>
          queue.metricApproximateNumberOfMessagesVisible({ label: queue.node.id }),
        ),
      ),
      graph(
        'Dead-letter queues (visible)',
        [events.aiJobs, events.workflowEvents, events.bffEvents].map(({ dlq }) =>
          dlq.metricApproximateNumberOfMessagesVisible({ label: dlq.node.id }),
        ),
      ),
      graph('Telemetry stream', [
        events.telemetryStream.metricIncomingRecords({ label: 'records in' }),
        events.telemetryStream.metricGetRecordsIteratorAgeMilliseconds({
          label: 'consumer lag (ms)',
          statistic: 'Maximum',
        }),
      ]),
    );
    board.addWidgets(
      graph('LLM cost (USD/day)', [input.llmCost]),
      graph('LLM calls / hour', [custom('streampilot.llm.calls', 'calls')]),
      graph('on-upload Lambda', [
        compute.onUploadAlias.metricInvocations({ label: 'invocations' }),
        compute.onUploadAlias.metricErrors({ label: 'errors' }),
      ]),
    );
    board.addWidgets(
      graph(
        'ECS CPU %',
        serviceNames.map((name) => ecsMetric(name, 'CPUUtilization')),
        12,
      ),
      graph(
        'ECS memory %',
        serviceNames.map((name) => ecsMetric(name, 'MemoryUtilization')),
        12,
      ),
    );
  }
}
