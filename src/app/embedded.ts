import { AppError, metroChannel, networkLimits, operation, type AppStatus, type Destination, type Operation } from '@rnbox/client';
import { command, type InspectorResult, type Reply } from '@rnbox/client/embedded';
import { application, identity, node, support, type Params, type Result } from './client.js';

export function embeddedApp(item: Destination) {
  const channel = metroChannel(item);
  const closing = new AbortController();
  return application({
    async status(ms, signal) {
      const p = await channel.status(ms, signal ?? closing.signal);
      const { targetId, runtime, connectionId } = p.binding;
      return {
        mode: 'embedded', connected: true, platform: p.platform, appId: p.appId, bridgeVersion: p.version,
        targetId, runtime, connectionId,
        ...(p.bundleRevision && { bundleRevision: p.bundleRevision }),
        ...(p.networkSources && { networkSources: p.networkSources }),
        ...(p.networkInspector && { networkInspector: { ...p.networkInspector, limits: networkLimits } }),
        ...support(operation.options, p.capabilities, p.unavailable),
      };
    },
    async inspector(_status, intent, ms, signal) {
      return await channel.call(intent, ms, signal) as InspectorResult;
    },
    async run<K extends Operation>(s: AppStatus, op: K, params: Params, ms: number): Promise<Result<K>> {
      const { page, ...rest } = params;
      const parsed = command.safeParse({ op, ...rest, ...page });
      if (!parsed.success) throw new AppError('INVALID_REQUEST');
      const q = parsed.data;
      const result = await channel.call(q, ms, closing.signal);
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
    async close() { closing.abort(); },
  });
}
