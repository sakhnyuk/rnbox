import { z } from 'zod';
import { DiagnosticError, issueFor } from '../build/diagnostics.js';
import type { ProbeContext } from '../build/types.js';

const errors = {
  NO_RUNTIME: ['No iOS Simulator runtime for iOS 16 or later is installed.', 'Install iOS Simulator 16 or later in Xcode.'],
  RUNTIME_UNAVAILABLE: ['iOS Simulator runtime unavailable.', 'Check runtime compatibility with the selected Xcode version.'],
  NO_DEVICES: ['No simulators configured for iOS 16 or later.', 'Create and start an iOS simulator in Xcode.'],
  DEVICE_STOPPED: ['The iOS simulator is shut down.', 'Start the selected iOS simulator.'],
  DEVICE_UNAVAILABLE: ['iOS simulator unavailable.', 'Check the simulator in Xcode and wait for it to finish booting.'],
  DEVICE_AMBIGUOUS: ['Multiple iOS simulators are running.', 'Use --device to select an available UDID.'],
  DEVICE_NOT_FOUND: ['No simulator for iOS 16 or later matches the specified UDID.', 'Check the UDID with xcrun simctl list devices.'],
  DEVICE_INVALID: ['An iOS simulator UDID is required.', 'Specify the device UUID from xcrun simctl list devices.'],
  SIMCTL_FAILED: ['Could not list simulators with simctl.', 'Check the active Xcode version and CoreSimulator availability.'],
} as const;

export function deviceError(code: keyof typeof errors, candidates?: string[]) {
  const [reason, hint] = errors[code];
  const issue = issueFor('ios', 'device', code, reason, hint, code === 'SIMCTL_FAILED' || code === 'DEVICE_UNAVAILABLE');
  if (candidates) issue.candidates = candidates.slice(0, 16);
  return new DiagnosticError(issue);
}

const inventory = z.object({
  runtimes: z.array(z.object({ identifier: z.string(), isAvailable: z.boolean() })).optional(),
  devices: z.record(z.string(), z.array(z.object({
    udid: z.uuid(), state: z.string(), isAvailable: z.boolean(),
  }))),
});

function supported(identifier: string) {
  const version = /^com\.apple\.CoreSimulator\.SimRuntime\.iOS-(\d+)(?:-\d+)*$/.exec(identifier);
  return !!version && Number(version[1]) >= 16;
}

// Read both lists from the same snapshot. Filtering "available" in simctl
// would erase the distinction between a missing runtime and a disabled one.
function chooseSimulator(stdout: string, requested?: string) {
  let json: unknown;
  try { json = JSON.parse(stdout); } catch { throw deviceError('SIMCTL_FAILED'); }
  const result = inventory.safeParse(json);
  if (!result.success) throw deviceError('SIMCTL_FAILED');
  const { devices, runtimes } = result.data;
  const installed = runtimes?.filter(r => supported(r.identifier));
  if (installed && !installed.length) throw deviceError('NO_RUNTIME');
  const available = installed?.filter(r => r.isAvailable).map(r => r.identifier);
  if (available && !available.length) throw deviceError('RUNTIME_UNAVAILABLE');

  const matches = Object.entries(devices).flatMap(([identifier, list]) =>
    supported(identifier) ? list.filter(d => requested === undefined ||
      requested.toLowerCase() === d.udid.toLowerCase()).map(device => ({ identifier, device })) : []);
  if (!matches.length) {
    if (requested !== undefined) throw deviceError('DEVICE_NOT_FOUND');
    throw deviceError(installed ? 'NO_DEVICES' : 'SIMCTL_FAILED');
  }
  const candidates = matches.filter(({ identifier }) => !available || available.includes(identifier));
  if (!candidates.length) throw deviceError('RUNTIME_UNAVAILABLE');
  const usable = candidates.map(c => c.device).filter(d => d.isAvailable);
  const booted = usable.filter(d => d.state === 'Booted');
  if (booted.length > 1) throw deviceError('DEVICE_AMBIGUOUS', booted.map(d => d.udid));
  if (booted[0]) return booted[0].udid;
  if (usable.length && usable.every(d => d.state === 'Shutdown')) throw deviceError('DEVICE_STOPPED');
  throw deviceError('DEVICE_UNAVAILABLE');
}

export async function selectDevice(ctx: ProbeContext, requested?: string) {
  ctx.signal?.throwIfAborted();
  if (requested !== undefined && !z.uuid().safeParse(requested).success) throw deviceError('DEVICE_INVALID');
  const { stdout } = await ctx.run('xcrun', ['simctl', 'list', '--json'], {
    sensitive: true, timeoutMs: 5000,
  }).catch(() => {
    ctx.signal?.throwIfAborted();
    throw deviceError('SIMCTL_FAILED');
  });
  ctx.signal?.throwIfAborted();
  return chooseSimulator(stdout, requested);
}
