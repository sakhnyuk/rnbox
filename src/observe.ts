import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Condition, Input, SessionCommand, SessionResult } from './commands.js';
import type { Action, ElementRef, Failure, Hello, Request, Response } from './protocol.js';
import { failure } from './sessions.js';

type Base = Pick<Request, 'version' | 'hostRunId' | 'sessionId' | 'generation' | 'timeoutMs' | 'requestId'>;
type Inspect = Extract<Response, { op: 'inspect' }>;
type Recording = Extract<Response, { op: 'trace' }>;
type ReactQuery = Extract<SessionCommand, { op: 'react' }>;
type Trace = Extract<SessionCommand, { op: 'trace' }>;
type Diagnostics = NonNullable<Failure['error']['diagnostics']>;

function diagnose(reply: Failure, details: Diagnostics): Failure {
  return { ...reply, error: { ...reply.error, diagnostics: details } };
}

function check(tree: Inspect['tree'], condition: Condition) {
  const { testID, text, visibility, route, absent, value, changedFrom } = condition;
  const routeMatches = route === undefined || tree.route?.name === route;
  if (!testID && text === undefined) return { satisfied: routeMatches, matches: 0 };
  const found = tree.nodes.filter(n => testID ? n.testID === testID : n.text === text);
  const matches = found.length;
  const node = found[0];
  if (absent || !node) return { satisfied: !!absent && !node && routeMatches, matches };
  const current = node.value ?? node.text;
  return {
    matches,
    satisfied: routeMatches && (visibility === undefined || node.sessionVisibility === visibility) &&
      (text === undefined || node.text === text) && (value === undefined || node.value === value) &&
      (changedFrom === undefined || (current !== undefined && current !== changedFrom)),
  };
}

// A command keeps a single resolved address and a shared monotonic deadline across all reads and actions.
export class Observation {
  constructor(
    private readonly base: Base,
    private readonly capabilities: Hello['capabilities'],
    private readonly send: (request: Request) => Promise<Response>,
    private readonly remaining: () => number,
  ) {}

  async wait(condition: Condition, progress?: () => Promise<Failure | undefined>): Promise<Inspect | Failure> {
    let interval = 10;
    const details: Diagnostics = { stage: 'wait', conditionObserved: 'unknown' };
    while (true) {
      const inspect = { ...this.base, op: 'inspect' as const, requestId: randomUUID(),
        ...(condition.route && { react: true as const }) };
      const result = await this.send(inspect);
      if (!result.ok) return diagnose(result, details);
      if (result.op !== 'inspect') throw new Error('Expected inspect');
      const { matches, satisfied } = check(result.tree, condition);
      details.matches = matches;
      details.revision = result.tree.revision;
      if (matches > 1) return diagnose(failure(inspect, 'AMBIGUOUS', 'Multiple matching nodes'), details);
      if (satisfied) return result;
      const error = await progress?.();
      if (error) return diagnose(error, details);
      const left = this.remaining();
      if (left <= 0) return diagnose(failure(inspect, 'TIMEOUT', 'Condition not observed'), details);
      await delay(Math.min(interval, left));
      interval = Math.min(200, interval * 2);
    }
  }

  async target(command: Input | ReactQuery): Promise<Exclude<Response, Recording>> {
    const action = { ...this.base, op: command.op };
    let ref: ElementRef | undefined = 'ref' in command ? command.ref : undefined;
    if ('testID' in command && command.testID !== undefined) {
      if (!this.capabilities.includes(command.op)) return failure(action, 'UNSUPPORTED', 'Operation unavailable');
      const result = await this.send({ ...this.base, op: 'inspect', requestId: randomUUID() });
      // An uncertain lookup means the action itself was never sent.
      if (!result.ok) return failure(action, result.error.code, result.error.reason);
      if (result.op !== 'inspect') throw new Error('Expected inspect');
      const { revision, nodes } = result.tree;
      const matches = nodes.filter(node => node.testID === command.testID);
      if (matches.length !== 1) {
        return diagnose(matches.length ? failure(action, 'AMBIGUOUS', 'Multiple matching testIDs')
          : failure(action, 'NOT_FOUND', 'No matching testID'), { stage: 'lookup', matches: matches.length, revision });
      }
      const { hostRunId, sessionId, generation } = this.base;
      ref = { hostRunId, sessionId, generation, revision, elementId: matches[0]!.elementId };
    }
    let request: Request;
    if (command.op === 'react') request = { ...this.base, op: command.op, ...(ref && { ref }),
      ...(command.component && { component: command.component }) };
    else if (command.op === 'back') request = { ...this.base, op: command.op };
    else if (!ref) return failure(action, 'NOT_FOUND', 'Action requires a target');
    else request = command.op === 'fill' ? { ...this.base, op: 'fill', ref, text: command.text }
      : { ...this.base, op: 'press', ref };
    const response = await this.send(request);
    if (response.ok && response.op === 'trace') throw new Error('Unexpected trace');
    return response;
  }

  async trace({ action, until }: Trace): Promise<SessionResult> {
    const actionId = this.base.requestId;
    const recordingId = randomUUID();
    const trace = { ...this.base, op: 'trace' as const, recordingId, actionId };
    const required: Request['op'][] = ['trace', action.op];
    if (until || 'testID' in action) required.push('inspect');
    if (until?.route) required.push('react');
    if (required.some(op => !this.capabilities.includes(op))) {
      return failure(trace, 'UNSUPPORTED', 'Required trace operation unavailable');
    }

    let latest: Recording | undefined;
    const record = async (mode: 'start' | 'read' | 'stop') => {
      const result = await this.send({ ...trace, mode, requestId: randomUUID() });
      if (!result.ok) return result;
      if (result.op !== 'trace') throw new Error('Expected recording');
      if (mode !== 'start') latest = result;
    };
    const start = await record('start');
    if (start) return diagnose(failure(trace, start.error.code, start.error.reason),
      { stage: 'start', actionId, conditionObserved: 'unknown' });
    // A rejected cleanup only describes stop. Preserve delivery uncertainty of the action.
    let actionOutcome: Failure['error']['outcome'] = 'rejected';
    let evidence: Action | undefined;
    let revision: number | undefined;
    let failed: Failure | undefined;
    let stage = 'action';
    try {
      const sent = await this.target(action);
      actionOutcome = sent.ok ? 'unknown' : sent.error.outcome;
      if (!sent.ok) failed = sent;
      else if ('action' in sent) {
        evidence = sent.action;
        if (until) {
          stage = 'wait';
          const result = await this.wait(until, () => record('read'));
          if (!result.ok) failed = result;
          else revision = result.tree.revision;
        }
      }
    } finally {
      // The recorder expires itself at the original deadline, including when JS is blocked.
      if (!failed) stage = 'stop';
      const stop = await record('stop');
      if (stop?.error.code === 'STALE_SESSION') failed = stop;
      else failed ??= stop;
    }
    const observed = revision === undefined ? 'unknown' : 'yes';
    if (failed) {
      const { code, reason, diagnostics } = failed.error;
      if (code === 'STALE_SESSION') return failure(trace, code, reason, actionOutcome);
      const reply = diagnose(failure(trace, code, reason, actionOutcome), {
        stage, ...diagnostics, actionId, conditionObserved: observed, ...(revision && { revision }),
        ...(latest && { pendingRequests: latest.trace.pendingRequests, pendingHandlers: latest.trace.pendingHandlers }),
      });
      return { ...reply, ...(evidence && { action: evidence }), ...(latest && { trace: latest.trace }) };
    }
    if (!evidence || !latest) throw new Error('Missing recording or action evidence');
    return { ...latest, actionId, action: evidence, conditionObserved: observed, ...(revision && { revision }) };
  }
}
