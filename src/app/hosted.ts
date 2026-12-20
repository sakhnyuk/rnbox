import { projectReact, projectProfile, projectNetwork } from '@rnbox/client/embedded';
import { AppError, eventPage, operation, type AppStatus, type Operation } from '@rnbox/client';
import type { Client } from '../client.js';
import type { Command, Status } from '../commands.js';
import { refSchema, responseSchema } from '../protocol.js';
import { application, identity, node, support, type Params, type Result } from './client.js';
import { targetId, type Target } from './registry.js';

type Hosted = Extract<Target, { mode: 'hosted' }>;
export type Daemon = Pick<Client, 'request'>;
export async function list(client: Daemon, ms: number): Promise<Status | undefined> {
  const signal = AbortSignal.timeout(ms);
  try {
    const r = await client.request({ op: 'list' }, signal);
    if (!r.ok || r.op !== 'list') throw new AppError('BAD_RESPONSE');
    return r;
  } catch (e) {
    if (['ENOENT', 'ECONNREFUSED'].includes((e as NodeJS.ErrnoException).code ?? '')) return;
    throw new AppError(signal.aborted ? 'TIMEOUT' : 'DISCOVERY_FAILED');
  }
}
export function sessions(status: Status | undefined, root: string): Hosted[] {
  if (!status?.host) return [];
  const platform = status.host.platform ?? 'unknown';
  return status.sessions
    .filter((a) => a.project === root && a.hostRunId === status.host!.hostRunId)
    .map(({ hostRunId, sessionId, generation, name }) => ({
      mode: 'hosted',
      address: { hostRunId, sessionId, generation },
      name,
      platform,
    }));
}
export function hostedApp(client: Daemon, root: string, t: Hosted, testData: boolean) {
  const target = t.address;
  const id = targetId(t);
  const close = new AbortController();
  async function execute(s: AppStatus, op: Operation, p: Params, timeoutMs: number) {
    const common = { target, timeoutMs };
    const ref = p.ref === undefined ? undefined : refSchema.parse(p.ref);
    function command(): Command {
      switch (op) {
        case 'inspect': return { ...common, op };
        case 'owners': return { ...common, op: 'inspect', react: true };
        case 'logs': case 'errors': return { ...common, op, ...p.page };
        case 'fill': return { ...common, op, text: p.value!, ref: refSchema.parse(ref) };
        case 'press': return { ...common, op, ref: refSchema.parse(ref) };
        case 'react': return { ...common, op, ...(ref && { ref }) };
        case 'profile': return { ...common, op, mode: p.mode as 'start' | 'stop' | 'read' };
        case 'network': return { ...common, op, mode: p.mode as 'read' | 'clear' };
      }
    }
    const cmd = command();
    const writing = op === 'press' || op === 'fill' || p.mode === 'clear' || p.mode === 'start' || p.mode === 'stop';
    const signal = AbortSignal.any([close.signal, AbortSignal.timeout(timeoutMs)]);
    const r = await client.request(cmd, signal).catch(() => {
      throw new AppError(
        close.signal.aborted ? 'CLOSED' : signal.aborted ? 'TIMEOUT' : 'DISCONNECTED',
        writing ? 'unknown' : 'rejected',
      );
    });
    if (!r.ok) {
      if ('error' in r) throw new AppError(r.error.code, r.error.outcome);
      throw new AppError('code' in r ? r.code : 'HOST_ERROR', writing ? 'unknown' : 'rejected');
    }
    if (r.op !== cmd.op) throw new AppError('BAD_RESPONSE', writing ? 'unknown' : 'rejected');
    if ('events' in r) {
      if (
        r.address.hostRunId !== target.hostRunId ||
        r.address.sessionId !== target.sessionId ||
        r.address.generation !== target.generation ||
        r.ended
      )
        throw new AppError('STALE_TARGET');
      const page = eventPage.safeParse({
        historyId: r.historyId,
        nextCursor: r.nextCursor,
        hasMore: r.hasMore,
        lost: r.lost,
        events: r.events.map(({ seq, at, code, source, level, dropped }) => ({
          seq,
          at,
          code,
          source,
          level,
          dropped,
        })),
      });
      if (!page.success) throw new AppError('BAD_RESPONSE');
      return page.data;
    }
    const parsed = responseSchema.safeParse(r);
    if (
      !parsed.success ||
      !parsed.data.ok ||
      parsed.data.hostRunId !== target.hostRunId ||
      parsed.data.sessionId !== target.sessionId ||
      parsed.data.generation !== target.generation
    )
      throw new AppError('BAD_RESPONSE', writing ? 'unknown' : 'rejected');
    const result = parsed.data;
    switch (result.op) {
      case 'inspect': {
        const { revision, nodes, commitSeq, omitted } = result.tree;
        if (op === 'owners') {
          const current = refSchema.parse(ref);
          const n = nodes.find((n) => n.elementId === current.elementId);
          if (!n || revision !== current.revision) throw new AppError('STALE_REF');
          if (n.secure) throw new AppError('SECURE');
          if (!n.react?.components.length) throw new AppError('NOT_FOUND');
          return { components: n.react.components, commitSeq, omitted };
        }
        return {
          ...identity(s),
          revision,
          nodes: nodes.map(({ elementId, role, testID, secure, enabled, visibility, text, value }) =>
            node(
              s,
              { ...target, revision, elementId },
              { type: role, testID, secure, enabled, visibility, text, value },
            ),
          ),
        };
      }
      case 'press':
      case 'fill': {
        const { method, handlerDelivered, nativeConfirmed, changeObserved } = result.action;
        return { method, handlerDelivered, nativeConfirmed, changeObserved };
      }
      case 'react':
        return projectReact(result.react);
      case 'network':
        return projectNetwork(result.network);
      case 'profile':
        return projectProfile(result.profile);
      default:
        throw new AppError('BAD_RESPONSE');
    }
  }
  return application({
    async status(ms) {
      const info = await list(client, ms);
      if (!info?.host || !sessions(info, root).some((x) => targetId(x) === id)) throw new AppError('STALE_TARGET');
      const caps = info.host.capabilities;
      const available = operation.options.filter((op) =>
        op === 'logs' || op === 'errors'
          ? caps.includes('diagnostics')
          : op === 'owners'
            ? caps.includes('react') && caps.includes('inspect')
            : caps.includes(op),
      );
      return {
        mode: 'hosted',
        platform: t.platform,
        targetId: id,
        runtime: id,
        connectionId: id,
        connected: true,
        testData,
        ...support(operation.options, available),
      };
    },
    run: <K extends Operation>(s: AppStatus, op: K, p: Params, ms: number) =>
      execute(s, op, p, ms) as Promise<Result<K>>,
    async close() {
      close.abort();
    },
  });
}
