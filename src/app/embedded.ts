import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { AppError, networkLimits, type AppStatus, type Installation, type Operation } from '@rnbox/client';
import { bridgeVersion, command, type Channel, type Peer, type InspectorOwner, type Reply } from '@rnbox/client/embedded';
import { application, identity, node, support, type Params, type Result } from './client.js';

// Live probes own their listener. Only connect() owns the disposable IPC proxy.
export function embeddedApp(item: Installation, channel: Channel, testData = item.policy.testData) {
  return embeddedAdapter(item, channel, testData, async () => {});
}
export function embeddedAdapter(item: Installation, channel: Channel, testData: boolean, close: () => Promise<void>,
  owner: InspectorOwner | null = { kind: 'temporary', id: randomUUID() }) {
  let temporary: Peer | undefined;
  let clearing: Promise<unknown> | undefined;
  const peers = new WeakMap<AppStatus, Peer>();
  return application({
    async status(ms, signal) {
      const p = await channel.status(ms, signal);
      if (item.installationId !== p.installationId || p.platform !== item.platform) throw new AppError('STALE_TARGET');
      if (p.version !== bridgeVersion(item.policy)) throw new AppError('VERSION_MISMATCH');
      if (p.version !== 2 && !isDeepStrictEqual(item.policy, p.policy)) throw new AppError('STALE_TARGET');
      const status: AppStatus = {
        mode: 'embedded',
        connected: true,
        platform: p.platform,
        ...(p.version !== 2 && { bridgeVersion: p.version }),
        targetId: p.installationId,
        runtime: p.runtime,
        connectionId: p.connectionId,
        testData: testData && item.policy.testData && p.policy.testData,
        ...(owner && channel.inspector && p.version !== 2 && p.networkInspector &&
          { networkInspector: { ...p.networkInspector, limits: networkLimits } }),
        ...support(item.policy.capabilities, p.capabilities, p.unavailable),
      };
      peers.set(status, p);
      return status;
    },
    async inspector(status, intent, ms, signal) {
      if (!owner || !channel.inspector) throw new AppError('UNSUPPORTED');
      const peer = peers.get(status)!;
      if (owner.kind === 'temporary' && intent.query.action === 'start') temporary = peer;
      try {
        const pending = channel.inspector(peer, owner, intent, ms, signal);
        if (intent.query.action === 'clear') clearing = pending;
        const result = await pending;
        if (result.action === 'clear') temporary = undefined;
        return result;
      } catch (e) {
        // A lost acknowledgement must not turn close() into an automatic replay.
        if (intent.query.action === 'clear' && e instanceof AppError && e.outcome === 'unknown') temporary = undefined;
        throw e;
      } finally {
        clearing = undefined;
      }
    },
    async run<K extends Operation>(s: AppStatus, op: K, params: Params, ms: number): Promise<Result<K>> {
      const { page, ...rest } = params;
      const parsed = command.safeParse({ op, ...rest, ...page });
      if (!parsed.success) throw new AppError('INVALID_REQUEST');
      const q = parsed.data;
      const result = await channel.call<Operation>(peers.get(s)!, q, ms,
        s.bridgeVersion === 4 && op === 'press' && s.networkInspector ? owner ?? undefined : undefined);
      if (op === 'inspect') {
        const { nodes, appState } = result as Reply['inspect'];
        return {
          ...identity(s),
          appState,
          nodes: nodes.map(({ root, element, tag, ...data }) =>
            node(s, { root, element, runtime: s.runtime, testID: data.testID, ...(tag && { tag }) }, data),
          ),
        } as Result<K>;
      }
      if (op === 'owners') {
        const { owners, commitSeq, omitted } = result as Reply['owners'];
        const [owner] = owners;
        if (!owner?.components.length) throw new AppError('NOT_FOUND');
        return { components: owner.components, commitSeq, omitted } as Result<K>;
      }
      return result as Result<K>;
    },
    async close() {
      try {
        // Closing aborts the caller's IPC exchange. Let its outcome settle before
        // deciding whether we still own a capture that needs its first clear.
        if (clearing) await clearing.catch(() => {});
        if (temporary && channel.inspector && owner) {
          await channel.inspector(temporary, owner, { query: { action: 'clear', details: true } }, 3000)
            .catch(e => {
              if (!(e instanceof AppError && ['DISCONNECTED', 'NOT_FOUND', 'SESSION_BUSY', 'EXPIRED'].includes(e.code))) throw e;
            });
        }
      } finally { await close(); }
    },
  });
}
