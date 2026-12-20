import { networkPolicy, operation, type Policy } from '@rnbox/client';
import { z } from 'zod';
import type { Platform } from '../protocol.js';

export const capabilities = operation.options;
export type Capability = typeof capabilities[number];
export type { Policy };
export const planRequest = z.strictObject({
  platform: z.enum(['android', 'ios']),
  operations: z.array(z.enum([...capabilities, 'wait'])).min(1).max(capabilities.length + 1)
    .refine(list => new Set(list).size === list.length),
  testData: z.boolean().optional(),
  networkInspector: networkPolicy.optional(),
  networkSource: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).refine(r => r.networkInspector ? r.operations.includes('network') : r.networkSource === undefined);
export type PlanRequest = z.infer<typeof planRequest>;

export interface Check {
  name: string;
  state: 'confirmed' | 'limited' | 'unknown';
  value?: string;
  reason?: string;
  hint?: string;
}

export interface AndroidInput {
  platform: 'android';
  module: string;
  namespace: string;
  applicationId: string;
  application: string;
  activity: string;
  debugSources: string;
  packageList: 'PackageList.apply';
}
export interface IOSInput {
  platform: 'ios';
  project: string;
  workspace: string;
  target: string;
  targetId: string;
  scheme: string;
  bundleId: string;
  plist: string;
  scene: string;
  entry: 'SceneDelegate.startReactNative';
  pods: 'installed' | 'pending' | 'drift';
}
export interface JSInput {
  entry: string;
  component: string;
  metro: string;
  transformer: string;
}
export interface OperationEvidence {
  operation: Capability | 'wait';
  configuration: 'candidate' | 'blocked';
  live: 'unknown' | 'verified' | 'unavailable';
}

// Only observations of the requested project and platform belong here.
// Merely receiving hello does not verify that an operation works.
export interface Observations {
  devices?: Partial<Record<Platform, string[]>>;
  tools?: Partial<Record<'npm' | 'java' | 'xcode' | 'cocoaPods', string>>;
  live?: Partial<Record<Platform, Partial<Record<OperationEvidence['operation'], 'verified' | 'unavailable'>>>>;
}

export interface PlatformReport<T> {
  checks: Check[];
  environment: Check[];
  device: Check;
  operations: OperationEvidence[];
  input?: T;
}

export interface Report {
  version: 1;
  checks: Check[];
  environment: Check[];
  js?: JSInput;
  android: PlatformReport<AndroidInput>;
  ios: PlatformReport<IOSInput>;
}

export interface AdapterInput {
  build: 'Debug';
  native: AndroidInput | IOSInput;
  js: JSInput;
  policy: Policy;
  observers: ('fiber' | 'jsx' | 'xhr' | 'console' | 'exceptions' | 'recorder')[];
}

export interface InstallPlan {
  version: 1;
  request: PlanRequest;
  state: 'blocked' | 'candidate';
  reasons: { capability: Capability; source: 'requested' | 'selector' }[];
  blockers: Check[];
  prerequisites: Check[];
  changes: { path: string; action: string; undo: string }[];
  verify: string[];
  adapter?: AdapterInput;
}

export function traceGrants({ capabilities, networkInspector }: Policy) {
  const count = (name: 'correlation' | 'transport') =>
    networkInspector?.routes.filter(r => r.extensions?.includes(name)).length ?? 0;
  const missing = (['inspect', 'press', 'react'] as const).filter(op => !capabilities.includes(op));
  return {
    correlation: { routes: count('correlation'), missing },
    transport: { routes: count('transport') },
  };
}
