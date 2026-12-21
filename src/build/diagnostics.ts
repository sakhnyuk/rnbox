import type { HostSelection } from './types.js';
import { z } from 'zod';
import type { Platform } from '../protocol.js';

export const environmentCode = z.enum([
  'DEVICE_NOT_FOUND', 'DEVICE_INVALID', 'DEVICE_AMBIGUOUS', 'DEVICE_OFFLINE', 'DEVICE_UNAUTHORIZED',
  'DEVICE_STOPPED', 'DEVICE_UNAVAILABLE', 'DEVICE_ABI', 'NO_AVD', 'AVD_LIST_FAILED', 'EMULATOR_MISSING',
  'NO_RUNTIME', 'NO_DEVICES', 'RUNTIME_UNAVAILABLE', 'SIMCTL_FAILED',
  'ADB_MISSING', 'ADB_UNAVAILABLE', 'ADB_PROTOCOL', 'JDK_MISSING', 'JDK_VERSION', 'SDK_MISSING',
  'NDK_MISSING', 'XCODE_MISSING', 'PODS_MISSING', 'ARCH_UNSUPPORTED', 'TOOL_FAILED', 'VERSION_MISMATCH',
  'PROJECT_INVALID', 'PROJECT_INCOMPATIBLE', 'FINGERPRINT_FAILED', 'BUILD_FAILED', 'INSTALL_FAILED',
  'LAUNCH_FAILED', 'HANDSHAKE_FAILED', 'DAEMON_FAILED', 'HOST_DISCONNECTED', 'CANCELLED',
]);
export type EnvironmentCode = z.infer<typeof environmentCode>;
const description = z.string().min(1).max(256).regex(/^[^\r\n\0]+$/);
export const environmentIssueSchema = z.strictObject({
  platform: z.enum(['android', 'ios']), source: z.enum(['android', 'ios', 'core']),
  stage: z.enum(['environment', 'device', 'project', 'fingerprint', 'build', 'install', 'launch', 'handshake', 'connection']),
  code: environmentCode, retryable: z.boolean(), reason: description, hint: description,
  candidates: z.array(z.union([z.uuid(), z.string().regex(/^emulator-\d{1,6}$/)])).max(16).optional(),
});
export type EnvironmentIssue = z.infer<typeof environmentIssueSchema>;

// Only constant descriptions from the adapter's catalogue. Never pass tool output or user input.
export class DiagnosticError extends Error {
  readonly issue: EnvironmentIssue;
  constructor(issue: EnvironmentIssue, readonly host?: HostSelection) {
    const parsed = environmentIssueSchema.parse(issue);
    super(parsed.reason);
    this.issue = parsed;
  }
}

export function issueFor(platform: Platform, stage: EnvironmentIssue['stage'], code: EnvironmentCode,
  reason: string, hint: string, retryable = false): EnvironmentIssue {
  return environmentIssueSchema.parse({ platform, source: platform, stage, code, reason, hint, retryable });
}

type Stage = EnvironmentIssue['stage'];
const fallback: Record<Stage, [EnvironmentCode, string, string]> = {
  environment: ['TOOL_FAILED', 'Could not verify the environment', 'Run doctor to check the tools.'],
  device: ['DEVICE_UNAVAILABLE', 'Could not verify the device', 'Run doctor --device to check the device.'],
  project: ['PROJECT_INVALID', 'Could not verify the project', 'Check the path, dependency profile and autolinking.'],
  fingerprint: ['FINGERPRINT_FAILED', 'Could not verify native inputs', 'Check the template, files and tool versions.'],
  build: ['BUILD_FAILED', 'Host build incomplete', 'Check doctor output and native dependencies.'],
  install: ['INSTALL_FAILED', 'Could not confirm host installation', 'Check device availability and free space.'],
  launch: ['LAUNCH_FAILED', 'Could not confirm app launch', 'Check the device and installed host.'],
  handshake: ['HANDSHAKE_FAILED', 'The host did not confirm the platform and key', 'Check the host connection and build version.'],
  connection: ['DAEMON_FAILED', 'Local server unavailable', 'Check session list and the active RNBOX_HOME.'],
};

export function problem(error: unknown, platform: Platform, stage: Stage): DiagnosticError {
  if (error instanceof DiagnosticError) return error;
  const [code, reason, hint] = fallback[stage];
  const issue = issueFor(platform, stage, code, reason, hint);
  return new DiagnosticError({ ...issue, source: 'core' });
}

export function failedCheck(name: string, issue: EnvironmentIssue) {
  return { name, ok: false as const, reason: issue.reason, issue };
}

// Use only catalogue descriptions, never raw manifest fields or CLI output.
export function nativeProblem(platform: Platform, code: 'PROJECT_INCOMPATIBLE' | 'VERSION_MISMATCH' |
  'PROJECT_INVALID' | 'BUILD_FAILED', reason: string, hint: string) {
  const issue = issueFor(platform, code === 'BUILD_FAILED' ? 'build' : 'project', code, reason, hint);
  return new DiagnosticError({ ...issue, source: 'core' });
}
