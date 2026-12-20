import type { HostAnalysis, HostMode, HostRequest, HostSelection } from './types.js';

export const hostAppId = {
  managed: 'local.rnbox.host',
  injected: 'local.rnbox.injected',
} as const satisfies Record<HostMode, string>;

function needsNativeProject(managed: HostAnalysis['managed']) {
  return !managed.ok && managed.issue.stage === 'project' && managed.issue.code === 'PROJECT_INCOMPATIBLE';
}

export function selectHost(requested: HostRequest, candidates: HostAnalysis): HostSelection {
  const { managed, injected } = candidates;
  if (requested !== 'auto') {
    if (candidates[requested].ok) return { requested, selected: requested, reason: 'explicit', candidates };
  } else {
    if (managed.ok) return { requested, selected: 'managed', reason: 'standard', candidates };
    if (needsNativeProject(managed) && injected.ok) {
      return { requested, selected: 'injected', reason: 'native-required', candidates };
    }
  }
  return { requested, selected: null, reason: 'unsupported', candidates };
}

// Report the last eligible candidate, including when both modes are unavailable.
export function rejectedHost({ requested, candidates, reason }: HostSelection) {
  if (requested !== 'auto') return candidates[requested];
  const { managed, injected } = candidates;
  return reason === 'unsupported' && needsNativeProject(managed) ? injected : managed;
}
