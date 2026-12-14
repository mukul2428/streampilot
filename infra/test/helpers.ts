import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { App } from 'aws-cdk-lib';
import { type Template } from 'aws-cdk-lib/assertions';
import { buildApp, type StreamPilotStacks } from '../src/app';

/** The context in cdk.json, so tests check what `cdk synth` produces. */
export function cdkContext(): Record<string, unknown> {
  const file = JSON.parse(readFileSync(join(__dirname, '../cdk.json'), 'utf8')) as {
    context: Record<string, unknown>;
  };
  return file.context;
}

export function synth(overrides: Record<string, unknown> = {}): StreamPilotStacks {
  const app = new App({
    context: { ...cdkContext(), account: '123456789012', ...overrides },
  });
  return buildApp(app);
}

export interface CfnResource {
  Type: string;
  Properties: Record<string, unknown>;
}

/** Every resource of a type, with its logical id. */
export function resources(template: Template, type: string): [string, CfnResource][] {
  return Object.entries(template.findResources(type)) as [string, CfnResource][];
}

/** An ECS task definition's first container, by container name. */
export function container(template: Template, name: string): Record<string, unknown> {
  for (const [, resource] of resources(template, 'AWS::ECS::TaskDefinition')) {
    const containers = resource.Properties.ContainerDefinitions as Record<string, unknown>[];
    const found = containers.find((entry) => entry.Name === name);
    if (found) return found;
  }
  throw new Error(`No container named ${name}`);
}

/** A container's environment as a plain object (values may be CloudFormation tokens). */
export function environmentOf(containerDef: Record<string, unknown>): Record<string, unknown> {
  const entries = (containerDef.Environment ?? []) as { Name: string; Value: unknown }[];
  return Object.fromEntries(entries.map((entry) => [entry.Name, entry.Value]));
}

export function secretNamesOf(containerDef: Record<string, unknown>): string[] {
  return ((containerDef.Secrets ?? []) as { Name: string }[]).map((entry) => entry.Name);
}
