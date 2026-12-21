import { helloSchema, requestSchema, responseSchema } from './protocol.js';
import type { Failure, Hello, Request, Response } from './protocol.js';
import { resourceMap, unmetResources, type ResourceMap, type ResourceName } from './resource-protocol.js';

interface Session {
  required: ResourceName[];
  name: string;
  generation: number;
  revision: number;
  elements: Map<string, boolean>;
  route?: { name: string; revision: number };
}

interface Pending {
  required: ResourceName[];
  request: Request;
  deadline: number;
  dispatched: boolean;
}

export function failure(
  { version, hostRunId, requestId, sessionId, generation, op }: Pick<Request, 'version' | 'hostRunId' | 'requestId' | 'sessionId' | 'generation' | 'op'>,
  code: Failure['error']['code'], reason: string, outcome: Failure['error']['outcome'] = 'rejected',
): Failure {
  return { version, hostRunId, requestId, sessionId, generation, op, ok: false, error: { code, reason, outcome } };
}

// One instance per host run. The model does no I/O and never retries a request.
export class SessionModel {
  private readonly host: Hello;
  private readonly resources: ResourceMap;
  private readonly sessions = new Map<string, Session>();
  private readonly generations = new Map<string, number>();
  private readonly seen = new Set<string>();
  private readonly pending = new Map<string, Pending>();
  private readonly uncertain = new Set<string>();
  private windowUncertain = false;
  private owner: string | undefined;

  constructor(hello: unknown, private readonly now = () => performance.now(), resources?: ResourceMap) {
    this.host = helloSchema.parse(hello);
    this.resources = resources ?? resourceMap(this.host.sharedResources);
  }

  list() {
    return Array.from(this.sessions, ([sessionId, { name, generation, revision, route, required }]) => ({
      ...(required.length && { requireIsolated: [...required] }),
      sessionId, name, generation, revision, shown: sessionId === this.owner, ...(route && { route }),
    }));
  }

  get windowUnknown() { return this.windowUncertain; }

  currentOwner() {
    if (!this.owner) return null;
    return { hostRunId: this.host.hostRunId, sessionId: this.owner, generation: this.sessions.get(this.owner)!.generation };
  }

  busy(id: string) {
    if (this.uncertain.has(id)) return true;
    for (const {request} of this.pending.values()) {
      if (request.sessionId === id && ['reset', 'destroy', 'press', 'fill', 'back'].includes(request.op)) return true;
    }
    return false;
  }

  nextGeneration(sessionId: string) {
    return (this.generations.get(sessionId) ?? 0) + 1;
  }

  private current(req: Request): boolean {
    if (req.hostRunId !== this.host.hostRunId) return false;
    const session = this.sessions.get(req.sessionId);
    return req.op === 'create'
      ? !session && req.generation === this.nextGeneration(req.sessionId)
      : session?.generation === req.generation;
  }

  validate(req: Request, required?: ResourceName[]): Failure | undefined {
    if (this.uncertain.has(req.sessionId)) return failure(req, 'SESSION_BUSY', 'Host state unknown, restart host');
    if (this.windowUncertain && (req.op === 'show' || req.op === 'hide')) {
      return failure(req, 'WINDOW_BUSY', 'Window state unknown, restart host');
    }
    if (!this.current(req)) return failure(req, 'STALE_SESSION', 'Wrong host run or session generation');
    if (required?.length) {
      const resources = unmetResources(this.resources, required);
      if (resources) {
        const details = Object.entries(resources).map(([name, state]) => `${name} (${state})`).join(', ');
        const reply = failure(req, 'UNSUPPORTED', 'Isolation unavailable for ' + details);
        const error = { ...reply.error, resources };
        return { ...reply, error };
      }
    }
    if (!this.host.capabilities.includes(req.op)) return failure(req, 'UNSUPPORTED', 'Operation unavailable');
    if (req.op === 'hide' && req.temporary && !this.host.capabilities.includes('cancelCapture')) {
      return failure(req, 'UNSUPPORTED', 'Temporary hide unavailable');
    }
    if (req.op === 'inspect' && req.react && !this.host.capabilities.includes('react')) {
      return failure(req, 'UNSUPPORTED', 'React inspection unavailable');
    }
    if ('ref' in req && req.ref) {
      const { ref } = req;
      const session = this.sessions.get(req.sessionId);
      if (ref.hostRunId !== req.hostRunId || ref.sessionId !== req.sessionId ||
          ref.generation !== req.generation || session?.revision !== ref.revision ||
          !session.elements.has(ref.elementId)) {
        return failure(req, 'STALE_REF', 'Inspect the session again');
      }
      if (session.elements.get(ref.elementId) && (req.op === 'fill' || req.op === 'react' || req.op === 'screenshot')) {
        return failure(req, 'UNSUPPORTED', 'Protected input');
      }
    }
    if (req.op === 'screenshot' || req.op === 'frame') {
      if (this.windowUncertain || this.owner !== req.sessionId) return failure(req, 'WINDOW_BUSY', 'Not the window owner');
      if (req.op === 'screenshot') {
        const session = this.sessions.get(req.sessionId)!;
        if (req.revision !== session.revision) return failure(req, 'STALE_TREE', 'Inspect the session again');
        if ([...session.elements.values()].some(Boolean)) return failure(req, 'UNSUPPORTED', 'Protected input');
      }
    }
    if (req.op === 'show' && this.owner !== undefined && this.owner !== req.sessionId) {
      return failure(req, 'WINDOW_BUSY', 'Another session owns the window');
    }
  }

  enqueue(input: unknown, deadline = Infinity, requireIsolated?: ResourceName[]): Failure | undefined {
    const request = requestSchema.parse(input);
    // Requirements are local policy. Commit them only with the native lifecycle acknowledgement.
    const previous = request.op === 'reset' ? this.sessions.get(request.sessionId)?.required : undefined;
    const required = requireIsolated ? [...new Set([...(previous ?? []), ...requireIsolated])] : previous ?? [];
    const reason = this.validate(request, required);
    if (reason) return reason;
    if (this.seen.has(request.requestId)) return failure(request, 'DUPLICATE_REQUEST', 'Request ID already used');
    this.seen.add(request.requestId);
    this.pending.set(request.requestId, { request, required, deadline: Math.min(deadline, this.now() + request.timeoutMs), dispatched: false });
  }

  private conflict(request: Request): Failure | undefined {
    const window = ['show', 'hide'];
    for (const other of this.pending.values()) {
      if (!other.dispatched) continue;
      const active = other.request;
      if (active.sessionId === request.sessionId && ['create', 'reset', 'destroy'].includes(active.op)) {
        return failure(request, 'SESSION_BUSY', 'Session lifecycle change in progress');
      }
      if (active.sessionId === request.sessionId && window.includes(active.op) &&
          (request.op === 'reset' || request.op === 'destroy')) {
        return failure(request, 'SESSION_BUSY', 'Window operation in progress');
      }
      if (window.includes(request.op) && window.includes(active.op)) {
        return failure(request, 'WINDOW_BUSY', 'Window operation in progress');
      }
    }
  }

  // Last check immediately before a host would perform the action.
  dispatch(requestId: string): Request | Failure | undefined {
    const item = this.pending.get(requestId);
    if (!item || item.dispatched) return;
    const { request } = item;
    const reason = this.validate(request, item.required) ?? this.timeout(item) ?? this.conflict(request);
    if (reason) {
      this.pending.delete(requestId);
      return reason;
    }
    item.dispatched = true;
    return structuredClone(request);
  }

  private markUnknown({ op, sessionId }: Request) {
    if (op === 'create' || op === 'reset' || op === 'destroy') this.uncertain.add(sessionId);
    if (op === 'show' || op === 'hide' || ((op === 'destroy' || op === 'reset') && this.owner === sessionId)) {
      this.windowUncertain = true;
    }
  }

  private timeout(item: Pending): Failure | undefined {
    if (this.now() < item.deadline) return;
    this.pending.delete(item.request.requestId);
    if (item.dispatched) this.markUnknown(item.request);
    return failure(item.request, 'TIMEOUT', 'Deadline exceeded', item.dispatched ? 'unknown' : 'rejected');
  }

  expire(): Failure[] {
    const expired = [];
    for (const item of this.pending.values()) {
      if (!this.current(item.request)) {
        this.pending.delete(item.request.requestId);
        if (!item.dispatched) expired.push(failure(item.request, 'STALE_SESSION', 'Wrong host run or session generation'));
        continue;
      }
      const error = this.timeout(item);
      if (error) expired.push(error);
    }
    return expired;
  }

  cancel(requestId: string, reason: string, delivery?: 'not-sent'): Failure | undefined {
    const item = this.pending.get(requestId);
    if (!item) return;
    this.pending.delete(requestId);
    const uncertain = item.dispatched && delivery !== 'not-sent';
    if (uncertain) this.markUnknown(item.request);
    return failure(item.request, 'HOST_ERROR', reason, uncertain ? 'unknown' : 'rejected');
  }

  receive(input: unknown, onRetire?: (error: Failure) => void): Response | undefined {
    const reply = responseSchema.parse(input);
    const item = this.pending.get(reply.requestId);
    if (!item?.dispatched) return;
    const { request } = item;
    if (reply.hostRunId !== request.hostRunId || reply.op !== request.op ||
        reply.sessionId !== request.sessionId || reply.generation !== request.generation) return;
    const timeout = this.timeout(item);
    if (timeout) return timeout;
    if (!this.current(request)) {
      this.pending.delete(reply.requestId);
      return;
    }
    // A lifecycle acknowledgement addresses the old generation. Commit its transition once.
    if (reply.ok && reply.op === 'cancelCapture' && request.op === 'cancelCapture' &&
        reply.captureId !== request.captureId) return;
    if (reply.ok && reply.op === 'reset' && reply.nextGeneration !== request.generation + 1) return;
    if (reply.ok && reply.op === 'trace' && request.op === 'trace' &&
        reply.trace.recordingId !== request.recordingId) return;
    this.pending.delete(reply.requestId);
    if (!reply.ok) {
      if (reply.error.outcome === 'unknown') this.markUnknown(request);
      return reply;
    }

    const id = reply.sessionId;
    const session = this.sessions.get(id);
    if (request.op === 'react' && request.ref && session?.revision !== request.ref.revision) {
      return failure(request, 'STALE_REF', 'A newer snapshot replaced the requested element');
    }
    if (reply.op === 'screenshot' && request.op === 'screenshot') {
      const invalid = this.validate(request);
      if (invalid) return invalid;
      if (reply.image.revision !== request.revision || reply.image.elementId !== request.ref?.elementId ||
          reply.image.platform !== (this.host.platform ?? 'android')) {
        return failure(request, 'HOST_ERROR', 'Capture metadata does not match request');
      }
    }
    switch (reply.op) {
      case 'create':
        if (request.op !== 'create') return;
        this.generations.set(id, reply.generation);
        this.sessions.set(id, { required: item.required,
          name: request.name, generation: reply.generation, revision: 0, elements: new Map() });
        break;
      case 'reset':
        if (!session) return;
        this.generations.set(id, reply.nextGeneration);
        this.sessions.set(id, { required: item.required,
          name: session.name, generation: reply.nextGeneration, revision: 0, elements: new Map() });
        break;
      case 'destroy':
        this.sessions.delete(id);
        if (this.owner === id) this.owner = undefined;
        break;
      case 'inspect':
        if (!session || reply.tree.revision < session.revision) {
          return failure(request, 'STALE_TREE', 'Newer tree already received');
        }
        session.revision = reply.tree.revision;
        if (reply.tree.route?.name) session.route = { name: reply.tree.route.name, revision: reply.tree.revision };
        else if (reply.tree.route) delete session.route;
        session.elements = new Map(reply.tree.nodes.map(node => [node.elementId, !!node.secure]));
        break;
      case 'show':
        this.owner = id;
        break;
      case 'hide':
        if (this.owner === id) this.owner = undefined;
        break;
    }
    if (reply.op === 'reset' || reply.op === 'destroy') {
      // A queued command still gets a STALE_SESSION refusal at dispatch.
      for (const [key, pending] of this.pending) {
        if (pending.dispatched && pending.request.sessionId === id) {
          this.pending.delete(key);
          onRetire?.(failure(pending.request, 'STALE_SESSION', 'Session generation retired', 'unknown'));
        }
      }
    }
    return reply;
  }
}
