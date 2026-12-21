import type { HostMode } from './build/types.js';
import { History } from './diagnostics/history.js';
import type { MetroDiagnosticsLease, MetroReporter } from './diagnostics-protocol.js';
import { WindowQueue, type WindowIO } from './window.js';
import { randomUUID } from 'node:crypto';
import { Observation } from './observe.js';
import { timeout, type SessionCommand, type SessionResult, type SessionInfo, type Target } from './commands.js';
import { MetroPool, type MetroLease } from './metro.js';
import { relayProject } from './project.js';
import { cacheRoot, mismatch } from './build/cache.js';
import { DiagnosticError } from './build/diagnostics.js';
import { fingerprint } from './build/inputs.js';
import { platformAdapter } from './build/platform.js';
import { hostCommandFor, type Hello, type HostCommand, type Request, type Response, type Runtime } from './protocol.js';
import { resourceMap, type ResourceName } from './resource-protocol.js';
import { failure, SessionModel } from './sessions.js';

function actionKey(target: Exclude<Target, string>) {
  return JSON.stringify([target.hostRunId, target.sessionId, target.generation]);
}

interface Pending {
  request: Request;
  timer: NodeJS.Timeout;
  resolve: (reply: Response) => void;
  check?: AbortController;
}
interface Resource {
  name: string;
  project: string;
  metro: MetroLease & Partial<MetroDiagnosticsLease>;
  runtime?: Runtime;
}

// No callback from this connection has access to the next connection or its workers.
export class HostRun {
  readonly window: WindowQueue;
  private readonly model: SessionModel;
  private readonly waiting = new Map<string, Pending>();
  private readonly resources = new Map<string, Resource>();
  private readonly names = new Set<string>();
  private readonly releasing = new Set<Promise<void>>();
  private readonly acting = new Set<string>();
  private closed = false;
  private readonly pool: MetroPool;

  constructor(
    readonly hello: Hello,
    private readonly send: (frame: HostCommand) => void | false,
    pool?: MetroPool,
    private readonly now = () => performance.now(),
    readonly history = new History(),
    readonly hostMode?: HostMode,
    readonly declarations = resourceMap(hello.sharedResources),
  ) {
    const Pool: new (devTools: boolean, report: MetroReporter) => MetroPool = MetroPool;
    this.pool = pool ?? new Pool(hello.capabilities.includes('react'), input => {
      if (!this.closed) history.metro(hello, input);
    });
    this.model = new SessionModel(hello, now, declarations);
    this.window = new WindowQueue(this.model, hello, now,
      (request, deadline, wireDeadline) => this.submit(request, deadline, { wireDeadline, window: true }),
      id => this.cancel(id, 'Capture retired'),
      target => this.acting.has(actionKey(target)));
  }

  list(): SessionInfo[] {
    if (this.closed) return [];
    return this.model.list().map(session => {
      const { project, metro, runtime } = this.resources.get(session.sessionId)!;
      return { ...session, hostRunId: this.hello.hostRunId, project, metroPid: metro.pid,
        metroAlive: metro.alive, bundleUrl: runtime!.bundleUrl };
    });
  }

  private address(target: Target) {
    if (typeof target !== 'string') return target;
    const found = this.model.list().find(s => s.name === target);
    if (!found) throw new Error('Session not found');
    return { hostRunId: this.hello.hostRunId, sessionId: found.sessionId, generation: found.generation };
  }

  async execute(command: SessionCommand, io: WindowIO = {}): Promise<SessionResult> {
    if (this.closed) throw new Error('Host disconnected');
    const timeoutMs = timeout(command);
    const deadline = this.now() + timeoutMs;
    const common = { version: 1 as const, requestId: randomUUID(), timeoutMs };
    if (command.op === 'create') {
      const { name, project } = command;
      if (this.names.has(name)) throw new Error('Session name already in use');
      return this.direct({ ...common, op: command.op, name, project, hostRunId: this.hello.hostRunId,
        sessionId: randomUUID(), generation: 1 }, deadline, command.requireIsolated);
    }

    // Resolve once. Neither a later reset nor reusing the name can retarget a lookup or wait.
    const base = { ...common, ...this.address(command.target) };
    if (command.op === 'reset') return this.direct({ ...base, op: 'reset' }, deadline, command.requireIsolated);
    if (command.op === 'withDevice' || command.op === 'unpin' || command.op === 'screenshot' ||
        command.op === 'show' || command.op === 'hide') {
      return this.window.enqueue(command, base, deadline, io);
    }
    const observation = new Observation(base, this.hello.capabilities,
      request => this.submit(request, deadline), () => deadline - this.now());
    if (command.op === 'wait') return observation.wait(command);
    if (command.op === 'react') return observation.target(command);
    if (command.op === 'press' || command.op === 'fill' || command.op === 'back' ||
        command.op === 'trace' || command.op === 'profile') {
      const key = actionKey(base);
      if (this.acting.has(key)) return failure({ ...base, op: command.op }, 'SESSION_BUSY', 'Action in progress');
      this.acting.add(key);
      try {
        if (command.op === 'profile') return await this.direct({ ...base, op: command.op, mode: command.mode }, deadline);
        if (command.op === 'trace') return await observation.trace(command);
        return await observation.target(command);
      } finally {
        this.acting.delete(key);
      }
    }
    const { target: _, timeoutMs: _timeout, ...fields } = command;
    return this.direct({ ...base, ...fields }, deadline);
  }

  private async direct(request: Request, deadline: number, required?: ResourceName[]): Promise<SessionResult> {
    const response = await this.submit(request, deadline, { required });
    if (response.ok && response.op === 'trace') throw new Error('Unexpected trace');
    return response;
  }

  private async submit(request: Request, deadline: number,
    { wireDeadline = deadline, window = false, required }: {
      wireDeadline?: number | undefined; window?: boolean; required?: ResourceName[] | undefined;
    } = {}): Promise<Response> {
    if (!window) {
      const blocked = this.window.blocks(request);
      if (blocked) return blocked;
    }
    if (this.closed) return failure(request, 'HOST_ERROR', 'Host disconnected');
    const { requestId, sessionId } = request;
    const timeoutMs = Math.ceil(deadline - this.now());
    if (timeoutMs <= 0) return failure(request, 'TIMEOUT', 'Deadline exceeded');
    const rejection = this.model.enqueue(request, deadline, required);
    if (rejection) return rejection;
    this.history.begin(this.hello, request, this.declarations);
    const result = Promise.withResolvers<Response>();
    const tick = () => {
      this.expire();
      const item = this.waiting.get(requestId);
      if (item) item.timer = setTimeout(tick, Math.max(1, Math.ceil(deadline - this.now())));
    };
    this.waiting.set(requestId, { request, resolve: result.resolve, timer: setTimeout(tick, timeoutMs) });

    const prepare = async () => {
      if (request.op === 'create') {
        this.names.add(request.name);
        let project;
        if (this.hello.buildKey) {
          const check = new AbortController();
          this.waiting.get(requestId)!.check = check;
          const adapter = await platformAdapter(this.hello.platform ?? 'android');
          const snapshot = await fingerprint(request.project, adapter, check.signal, this.hostMode);
          if (!this.waiting.has(requestId)) return;
          if (snapshot.key !== this.hello.buildKey) {
            return this.cancel(requestId, mismatch(cacheRoot(), this.hello.buildKey, snapshot.inputs));
          }
          project = snapshot.ctx.project;
        } else project = relayProject(request.project, this.hello.platform);
        const metro = this.pool.acquire(project, workerId => this.history.bind(requestId, { workerId }));
        this.resources.set(sessionId, { name: request.name, project: project.root, metro });
      }
      if (request.op === 'create' || request.op === 'reset') {
        const resource = this.resources.get(sessionId)!;
        this.history.bind(requestId, resource.metro);
        void resource.metro.ready.then(runtime => {
          if (!this.waiting.has(requestId)) return;
          if (!resource.metro.alive) throw new Error('Metro stopped');
          hostCommandFor(this.hello.platform).parse({ request, runtime });
          resource.runtime = runtime;
          this.dispatch(requestId, deadline, runtime);
        }).catch(() => this.cancel(requestId, 'Could not prepare Metro'));
      } else {
        this.dispatch(requestId, wireDeadline);
      }
    };
    void prepare().catch(error => this.cancel(requestId, error instanceof DiagnosticError
      ? error.issue.reason : 'Could not verify the project for the host'));
    return result.promise;
  }

  private dispatch(id: string, deadline: number, runtime?: Runtime) {
    const request = this.model.dispatch(id);
    if (!request) return;
    if ('error' in request) return this.finish(request);
    request.timeoutMs = Math.max(1, Math.ceil(deadline - this.now()));
    if (request.op === 'create') request.project = this.resources.get(request.sessionId)!.project;
    this.history.sent(request, this.resources.get(request.sessionId)?.metro);
    if (this.send(runtime ? { request, runtime } : { request }) === false) {
      const failure = this.model.cancel(id, 'Host disconnected', 'not-sent');
      if (failure) this.finish(failure);
    }
  }

  receive(input: unknown) {
    if (this.closed) return;
    if (input && typeof input === 'object' && 'diagnostic' in input) {
      this.history.signal(this.hello, input, id => this.resources.get(id)?.metro);
      return;
    }
    const reply = this.model.receive(input, error => this.finish(error));
    if (reply && !reply.ok) {
      // The host may include arbitrary exception text or input in its failure message.
      reply.error.reason = reply.error.outcome === 'unknown' ? 'Command outcome unknown' : 'Host rejected the command';
      if (reply.error.diagnostics) {
        const { matches, revision, pendingRequests, pendingHandlers, conditionObserved } = reply.error.diagnostics;
        reply.error.diagnostics = { stage: 'response', matches, revision, pendingRequests, pendingHandlers, conditionObserved };
      }
    }
    if (reply) this.finish(reply);
  }

  expire() {
    for (const reply of this.model.expire()) this.finish(reply);
  }

  private cancel(id: string, reason: string) {
    const reply = this.model.cancel(id, reason);
    if (reply) this.finish(reply);
  }

  private release(id: string) {
    const resource = this.resources.get(id);
    this.resources.delete(id);
    if (!resource) return;
    const done = resource.metro.release();
    this.releasing.add(done);
    void done.then(() => this.releasing.delete(done));
    return done;
  }

  private finish(reply: Response) {
    const item = this.waiting.get(reply.requestId);
    if (!item) return;
    this.waiting.delete(reply.requestId);
    item.check?.abort();
    clearTimeout(item.timer);
    const { request } = item;
    this.history.finish(request, reply);
    if (!reply.ok && this.closed) {
      reply.error.diagnostics = { stage: reply.error.outcome === 'unknown' ? 'sent' : 'prepare' };
    }
    let released: Promise<void> | undefined;
    if (request.op === 'create' && !reply.ok) {
      if (reply.error.outcome === 'rejected') this.names.delete(request.name);
      released = this.release(request.sessionId);
    }
    if (reply.ok && reply.op === 'destroy') {
      this.names.delete(this.resources.get(reply.sessionId)!.name);
      released = this.release(reply.sessionId);
    }
    if (released) void released.then(() => item.resolve(reply));
    else item.resolve(reply);
  }

  async close() {
    this.closed = true;
    this.window.close();
    for (const id of this.waiting.keys()) this.cancel(id, 'Host disconnected');
    for (const id of this.resources.keys()) this.release(id);
    await Promise.all(this.releasing);
  }
}
