import { isDeepStrictEqual } from 'node:util';
import { capabilities, expoPluginPath, planRequest, traceGrants, type AdapterInput, type InstallPlan, type PlanRequest, type Report } from './contracts.js';

export function planEmbedded(report: Report, request: PlanRequest): InstallPlan {
  const parsed = planRequest.safeParse(request);
  if (report.version !== 1 || !parsed.success) throw new Error('INVALID_SETUP_REQUEST');
  const { platform, operations, testData, networkInspector } = parsed.data;
  const target = report[platform];
  const selector = operations.some(op => ['wait', 'press', 'fill', 'owners', 'react'].includes(op));
  const selected = capabilities.filter(op => operations.includes(op) || (op === 'inspect' && selector));
  const blockers = [...report.checks, ...target.checks].filter(c => c.state !== 'confirmed');
  if (target.device.state === 'limited') blockers.push(target.device);
  const prerequisites = [...report.environment, ...target.environment, target.device]
    .filter(c => c.state !== 'confirmed' && !blockers.includes(c));
  const plan: InstallPlan = {
    version: 1, state: 'blocked', request: parsed.data, blockers, prerequisites,
    reasons: selected.map(capability => ({ capability, source: operations.includes(capability) ? 'requested' : 'selector' })),
    changes: [], verify: [],
  };
  const native = target.input;
  if (blockers.length || !report.js || !native || native.platform !== platform) return plan;

  const expo = report.js.expo;
  if (expo || 'expo' in native) {
    if (!expo || !('expo' in native) || !isDeepStrictEqual(native.expo, expo) ||
        (native.platform === 'ios' && (native.manager === 'swiftpm' ? native.resolution : native.pods) === 'drift'))
      blockers.push({ name: 'expo', state: 'limited', reason: 'Inconsistent Expo project or dependency manager.' });
    const trace = traceGrants({ capabilities: selected, testData: false, ...(networkInspector && { networkInspector }) });
    if (trace.correlation.routes || trace.transport.routes)
      blockers.push({ name: 'trace', state: 'limited', reason: 'Extended network tracing is unavailable for Expo.' });
    if (blockers.length) return plan;
  }

  const observers: AdapterInput['observers'] = [];
  if (selected.some(op => op === 'owners' || op === 'react' || op === 'profile')) observers.push('fiber', 'jsx');
  if (selected.includes('network')) observers.push('xhr');
  if (selected.includes('logs')) observers.push('console');
  if (selected.includes('errors')) observers.push('exceptions');
  if (selected.includes('profile')) observers.push('recorder');
  const policy = { capabilities: selected, testData: testData === true && selected.includes('inspect'),
    ...(networkInspector && { networkInspector }) };
  plan.adapter = { native, js: report.js, build: 'Debug', policy, observers };
  plan.state = 'candidate';
  function change(path: string, action: string, undo = 'Remove only the unchanged RNBox block.') {
    plan.changes.push({ path, action, undo });
  }
  if (expo?.manualReplay) {
    plan.verify.push('After each native regeneration, repeat this apply command to restore the bridge.');
  } else if (expo) {
    change('app.json', 'Register the local Expo prebuild plugin.');
    change(expoPluginPath, 'Replay the selected native integration after prebuild.', 'Remove the unchanged plugin.');
  } else change(report.js.entry, 'Enable the bridge only in Debug on ' + platform + '.');
  if (expo || observers.length) change(report.js.metro, 'Restrict development sources and transformation to the selected platform.',
    'Remove the owned block or unchanged generated config.');
  const { correlation, transport } = traceGrants(policy);
  if (native.platform === 'android') {
    if (transport.routes || (correlation.routes && !correlation.missing.length))
      change(native.module + '/build.gradle', 'Enable the selected transforms only in Debug.');
    change(native.application, 'Register the Debug module in PackageList.');
    change(native.debugSources, 'Add the adapter sources.', 'Verify hashes and remove only the generated files.');
  } else {
    if ('expo' in native) change(native.bridgingHeader, 'Import the bridge only in Debug.');
    change(native.scene, 'Connect the Debug module to the window and scene factory.');
    change(native.project + '/project.pbxproj', 'Enable the adapter in Debug.', 'Remove only the RNBox project entries.');
  }
  plan.verify.push(
    'After rebuilding Debug, compare the private installation and platform with hello.',
    'Test each selected operation and confirm that requests for disabled capabilities fail.',
    'Verify that the full Release build contains no diagnostic tools and makes no connection.',
    'After removal, stop your listener, revoke access and verify normal startup.');
  if (networkInspector) plan.verify.push(
    'Check status.networkInspector and available fields. Use network start separately to capture XHR details.');
  if (correlation.routes || transport.routes) plan.verify.push(
    'Check each source in status.networkInspector.extensions before recording.');
  return plan;
}
