import { isDeepStrictEqual as equal } from 'node:util';
import { z } from 'zod';
import { hostAppId, rejectedHost, selectHost } from '../../dist/src/build/hosts.js';
import { environmentIssueSchema } from '../../dist/src/build/diagnostics.js';
import { check } from '../sessions.mjs';

export const profiles = ['minimal', 'relay', 'relay-module', 'full', 'expo', 'expo-plugin'];
export const platforms = ['android', 'ios'];
export const requests = ['auto', 'managed', 'injected'];
export const identity = z.object({ profile: z.enum(profiles), platform: z.enum(platforms), requested: z.enum(requests) });
const support = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }), z.object({ ok: z.literal(false), issue: environmentIssueSchema }),
]);
const candidates = z.object({ managed: support, injected: support });
export const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const token = z.string().regex(/^[\w.-]{1,128}$/);
export const versions = z.record(z.string().regex(/^(?:@[\w.-]+\/)?[\w.-]+$/), z.string().regex(/^[\w.+-]+$/));

function selection(report, { requested, platform }) {
  const host = report.host;
  check(report.platform === platform && host?.requested === requested, 'WRONG_REQUEST');
  const pair = candidates.parse(host.candidates);
  for (const item of Object.values(pair)) {
    if (!item.ok) check(item.issue.platform === platform && item.issue.hint.trim() && item.issue.reason.trim(), 'BAD_ISSUE');
  }
  const expected = selectHost(requested, pair);
  if (host.reason === 'invalid-project') {
    check(!pair.managed.ok && !pair.injected.ok, 'INVALID_CANDIDATES');
    expected.reason = 'invalid-project';
  }
  check(host.selected === expected.selected && host.reason === expected.reason, 'BAD_SELECTION');
  return expected;
}

// Project failures carry the selected candidate's issue. Build/installation failures
// after selection must retain the selection and must never look like unsupported input.
function rejection(report, platform) {
  const { source, stage, code, retryable, reason, hint } = report;
  environmentIssueSchema.parse({ platform, source, stage, code, retryable, reason, hint });
  check(reason.trim() && hint.trim(), 'MISSING_REMEDY');
  return { stage, code };
}

export function analyze(options, files) {
  const id = identity.parse(options);
  const { profile, requested, platform } = id;
  const { doctor, cold, warm, start } = files;
  const decision = selection(doctor, id);
  const { selected, reason } = decision;
  const checks = z.array(z.object({ ok: z.boolean(), name: z.string(), issue: environmentIssueSchema.optional() })
    .passthrough()).nonempty().parse(doctor.checks);
  check(doctor.ok === checks.every(c => c.ok), 'INVALID_DOCTOR');
  const row = { ...id, selected, reason, stages: { doctor: doctor.ok }, adapterVersion: token.parse(doctor.adapterVersion) };
  const manual = profile === 'relay-module';
  const rejected = rejectedHost(decision);
  if (selected) {
    const expected = manual ? 'injected' : requested === 'auto' ? 'managed' : requested;
    check(expected === selected, 'UNEXPECTED_MODE');
    if (manual) check(!decision.candidates.managed.ok, 'MANUAL_REGISTRATION_MISSED');
  } else {
    const project = checks.find(c => !c.ok && c.issue?.stage === 'project');
    check(project && !warm, 'MISSING_PROJECT_REJECTION');
    row.issue = rejection(project.issue, platform);
    check(equal(project.issue, rejected.issue), 'DIFFERENT_REJECTION');
    const optionalInjected = requested === 'injected' && !profile.startsWith('relay') && decision.candidates.managed.ok;
    const manualManaged = manual && requested === 'managed' && decision.candidates.injected.ok;
    row.expectedRejection = (optionalInjected || manualManaged) && reason === 'unsupported' &&
      row.issue.code === 'PROJECT_INCOMPATIBLE';
  }
  if (!doctor.ok && selected) row.issue = rejection(checks.find(c => !c.ok).issue, platform);
  let previous;
  for (const [stage, report] of Object.entries({ cold, warm, start })) {
    if (!report) continue;
    check(equal(selection(report, id), decision), 'HOST_CHANGED');
    check(typeof report.ok === 'boolean', 'INVALID_REPORT');
    row.stages[stage] = report.ok;
    if (!report.ok) {
      const issue = rejection(report, platform);
      if (!selected) check(equal(issue, row.issue) && report.reason === rejected.issue.reason &&
        report.hint === rejected.issue.hint, 'DIFFERENT_REJECTION');
      else {
        check(!previous || previous.ok, 'RETRY_AFTER_FAILURE');
        row.issue = issue;
      }
      previous = report;
      continue;
    }
    check(selected && report.adapterVersion === row.adapterVersion && report.appId === hostAppId[selected] &&
      report.op === (stage === 'start' ? 'start' : 'build'), 'WRONG_ADAPTER');
    check(stage === 'cold' ? report.cache === 'miss' : previous?.ok && report.cache === 'hit', 'BAD_CACHE');
    const key = digest.parse(report.key);
    const modules = versions.parse(report.modules);
    z.int().positive().parse(report.bytes);
    check(typeof report.artifact === 'string' && report.artifact.length, 'MISSING_ARTIFACT');
    check(report.native && equal(Object.keys(report.native).sort(), Object.keys(modules).sort()) &&
      Object.entries(modules).every(([name, version]) => report.native[name]?.version === version), 'WRONG_MODULES');
    if (stage === 'cold') {
      const found = checks.find(c => c.name === 'modules' && c.ok);
      check(found && equal(JSON.parse(found.value), modules), 'DOCTOR_MODULES');
      Object.assign(row, { key, modules });
    } else {
      check(previous.key === key && previous.bytes === report.bytes && equal(previous.native, report.native) &&
        equal(previous.modules, report.modules) && previous.artifact === report.artifact, 'ARTIFACT_CHANGED');
    }
    if (stage === 'start') {
      check(warm?.ok, 'MISSING_WARM_BUILD');
      row.hostRunId = token.parse(start.hostRunId);
      row.device = token.parse(start.device);
    }
    previous = report;
  }
  return row;
}

export function connected(row, list) {
  check(row.stages.start && list.mode === 'managed' && list.hostMode === row.selected &&
    list.host?.platform === row.platform && list.host.hostRunId === row.hostRunId &&
    list.host.buildKey === row.key && list.sessions.length === 0, 'WRONG_LIVE_HOST');
}
