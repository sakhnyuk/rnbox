import { randomUUID } from 'node:crypto';
import { AppError } from './app.js';
import { networkLimits, directAction, type NetworkExtension, type NetworkPolicy } from './network.js';
import { inspectorCommand, inspectorCommandV4, inspectorResult, inspectorResultV4, inspectorWrite, matchesInspectorResult,
  type InspectorCommandV4 as InspectorCommand, type InspectorIntentV4 as InspectorIntent, type InspectorOwner, type InspectorResultV4 as InspectorResult } from './network-wire.js';
import type { ActionTicket, PeerV3, PeerV4 } from './embedded.js';
type InspectorPeer = PeerV3 | PeerV4;

type Capture = { captureId: string; generation: number; owner: InspectorOwner; expires: number;
  until: number; active: boolean; extensions: NetworkExtension[]; actions: Set<string> };
type Row = Extract<InspectorResult, { action: 'get' }>['row'];

function checkRow(peer: InspectorPeer, row: Row) {
  const profile: NetworkPolicy = peer.policy.networkInspector;
  const rule = profile.routes.find(route =>
    row.url === route.origin + route.path && route.methods.includes(row.method));
  if (!rule && row.url !== undefined) throw new AppError('BAD_RESPONSE');
  for (const side of ['request', 'response'] as const) {
    const data = row[side];
    if (!rule && data.state !== 'denied' && data.state !== 'interrupted') throw new AppError('BAD_RESPONSE');
    const pointers = rule?.[side].pointers.length;
    if (pointers && data.state === 'notRequested') throw new AppError('BAD_RESPONSE');
    if ((!pointers || data.state === 'denied') && (data.size || data.truncated)) throw new AppError('BAD_RESPONSE');
  }
  return rule;
}

export function checkIntent(peer: InspectorPeer, intent: InspectorIntent) {
  const ready = peer.networkInspector;
  if (!ready) throw new AppError('UNSUPPORTED');
  const q = intent.query;
  if (q.action === 'start' && q.policy !== ready.policy) throw new AppError('SECURE');
  const live = peer.version === 4 ? peer.networkInspector?.extensions : undefined;
  if (intent.requireCorrelation && (!live?.correlation?.ready || !live.correlation.measures.includes('press')))
    throw new AppError('UNSUPPORTED');
  if (q.action === 'start' && q.extensions?.some(name => !live?.[name]?.ready))
    throw new AppError('UNSUPPORTED');
  if (q.action === 'get') {
    const fields = 'select' in q.selection ? [q.selection.section] : q.selection.include ?? [];
    if (fields.some(field => field === 'correlation' || field === 'transport'
        ? !live?.[field]?.ready : !ready.fields.includes(field))) throw new AppError('UNSUPPORTED');
  }
}

// Apply the installed ceiling at both Node boundaries, independently of the device's projection.
export function checkedResult(peer: InspectorPeer, intent: InspectorIntent, input: unknown): InspectorResult {
  checkIntent(peer, intent);
  const parsed = (peer.version === 4 ? inspectorResultV4 : inspectorResult).safeParse(input);
  const bad = () => new AppError('BAD_RESPONSE', inspectorWrite(intent.query) ? 'unknown' : 'rejected');
  if (!parsed.success) throw bad();
  const r: InspectorResult = parsed.data;
  if (intent.expected && (intent.expected.captureId !== r.captureId ||
      (intent.expected.generation !== undefined && intent.expected.generation !== r.generation))) throw bad();
  const command = { op: 'networkInspector' as const, captureId: r.captureId, generation: r.generation, ...intent.query };
  if (!matchesInspectorResult(command, r)) throw bad();
  if (r.action === 'list') for (const row of r.rows) checkRow(peer, row);
  if (r.action === 'get') {
    const rule = checkRow(peer, r.row);
    const s = r.sections;
    if (!rule) {
      // An unlisted request may repeat the two timestamps already in its summary.
      if (Object.keys(s).some(k => k !== 'timing') || (s.timing &&
          (s.timing.sendMs !== r.row.ms || s.timing.loadendMs !==
            (r.row.durationMs === undefined ? undefined : r.row.ms + r.row.durationMs)))) throw bad();
      return r;
    }
    if (peer.version === 4) {
      const live = peer.networkInspector?.extensions;
      for (const key of ['transport','correlation'] as const) {
        const section = s[key];
        if (!section) continue;
        if (!rule.extensions?.includes(key) || !live?.[key]?.ready || r.row.request.state === 'denied' ||
            (r.row.response.state === 'denied' && section.state !== 'denied' &&
              !(key === 'correlation' && section.state === 'partial' && section.reason === 'policy'))) throw bad();
      }
      const graph = s.correlation;
      if (graph && 'nodes' in graph) {
        const ready = live?.correlation;
        for (const node of graph.nodes) {
          if (!ready?.ready || !ready.measures.includes(node.kind === 'action' ? 'press' : node.kind)) throw bad();
          if (node.kind === 'send' && node.ms !== r.row.ms) throw bad();
          if (node.kind === 'loadend' && (r.row.durationMs === undefined ||
              Math.abs(node.ms - (r.row.ms + r.row.durationMs)) > 1e-6)) throw bad();
        }
      }
      const transport = s.transport;
      if (transport && 'transactions' in transport) {
        const ready = live?.transport;
        for (const item of [...transport.connections, ...transport.transactions]) {
          for (const m of item.metrics) {
            if (!ready?.ready || ready.sources[0] !== m.source || !ready.measures.includes(m.name)) throw bad();
            const side = m.name.startsWith('request') ? 'request' : m.name.startsWith('response') &&
              m.name !== 'response' ? 'response' : undefined;
            if (side && (!rule[side].pointers.length || ['notRequested','denied'].includes(r.row[side].state) ||
                (m.name.endsWith('Headers') && !rule[side].headers.length))) throw bad();
          }
        }
      }
    }
    const q = intent.query;
    if (q.action === 'get' && 'select' in q.selection &&
        !rule[q.selection.section].pointers.includes(q.selection.select)) throw new AppError('SECURE');
    if (s.query && (r.row.request.state === 'denied' || s.query.some(pair => !rule.query.includes(pair.name)))) throw bad();
    for (const side of ['request', 'response'] as const) {
      const data = s[side];
      if (r.row[side].state === 'denied' && (data || s.headers?.[side].length)) throw bad();
      if (data && !peer.networkInspector?.fields.includes(side)) throw bad();
      if (s.headers?.[side].some(pair => !rule[side].headers.includes(pair.name))) throw bad();
      for (const items of [data?.preview, data?.body]) {
        if (items?.some(item => !rule[side].pointers.includes(item.pointer))) throw bad();
      }
    }
  }
  return r;
}

// One instance per authenticated socket. A dropped acknowledgement must never free a potentially live claim.
export class NetworkSession {
  private capture: Capture | undefined;
  private generation = 0;
  private timer: NodeJS.Timeout | undefined;

  reset() {
    clearTimeout(this.timer);
    this.capture = undefined;
  }
  private expire(c: Capture, ms: number) {
    clearTimeout(this.timer);
    c.expires = Date.now() + ms;
    this.timer = setTimeout(() => { if (this.capture === c) this.reset(); }, ms).unref();
  }
  ticket(peer: PeerV4, owner: InspectorOwner, ms: number): ActionTicket | undefined {
    const c = this.capture;
    const live = peer.networkInspector?.extensions.correlation;
    if (!c?.active || owner.kind !== c.owner.kind || owner.id !== c.owner.id ||
        !c.extensions.includes('correlation') || !live?.ready || !live.measures.includes('press') ||
        c.actions.size >= networkLimits.changes) return;
    const remainingMs = Math.min(ms, c.until - Date.now());
    if (remainingMs < 1) return;
    return { captureId: c.captureId, generation: c.generation, actionId: randomUUID(), nonce: randomUUID(), remainingMs };
  }

  confirm(ticket: ActionTicket, nativeConfirmed: string) {
    const c = this.capture;
    if (!c?.active || c.captureId !== ticket.captureId || c.generation !== ticket.generation || c.until <= Date.now())
      throw new AppError('EXPIRED', 'unknown');
    if (nativeConfirmed === 'yes') c.actions.add(ticket.actionId);
  }

  async run(peer: InspectorPeer, owner: InspectorOwner, intent: InspectorIntent,
    send: (command: InspectorCommand) => Promise<unknown>) {
    checkIntent(peer, intent);
    const { query, expected } = intent;
    if (this.capture && this.capture.expires <= Date.now()) this.reset();
    const stale = query.action === 'list' ? 'STALE_CURSOR' : 'STALE_REF';
    if (query.action === 'start') {
      if (this.capture) throw new AppError('SESSION_BUSY');
      const until = Date.now() + (query.durationMs ?? networkLimits.defaultDurationMs);
      this.capture = { captureId: randomUUID(), generation: ++this.generation, owner, expires: 0,
        until, active: false, extensions: query.extensions ?? [], actions: new Set() };
      this.expire(this.capture, (query.durationMs ?? networkLimits.defaultDurationMs) + networkLimits.retentionMs);
    }
    const c = this.capture;
    if (!c) throw new AppError(expected ? stale : 'NOT_FOUND');
    if (c.owner.kind !== owner.kind || c.owner.id !== owner.id) throw new AppError('SESSION_BUSY');
    if (expected && (c.captureId !== expected.captureId ||
        (expected.generation !== undefined && expected.generation !== c.generation))) throw new AppError(stale);
    if (intent.requireCorrelation && !c.extensions.includes('correlation')) throw new AppError('SECURE');
    if (query.action === 'get' && 'include' in query.selection &&
        query.selection.include?.some(f => (f === 'correlation' || f === 'transport') && !c.extensions.includes(f)))
      throw new AppError('SECURE');
    if (query.action === 'stop' || query.action === 'clear') c.active = false;
    const scope = { captureId: c.captureId, generation: c.generation };
    try {
      const command = (peer.version === 4 ? inspectorCommandV4 : inspectorCommand).parse({ op: 'networkInspector', ...scope, ...query });
      const result = checkedResult(peer, { query, expected: scope }, await send(command));
      if (this.capture !== c || c.expires <= Date.now())
        throw new AppError('EXPIRED', inspectorWrite(query) ? 'unknown' : 'rejected');
      if (result.action === 'start') c.active = true;
      if (result.action === 'list' && !result.active) c.active = false;
      if (result.action === 'get') {
        const id = directAction(result.sections.correlation);
        if (id && !c.actions.has(id)) throw new AppError('BAD_RESPONSE');
      }
      if (query.action === 'stop') this.expire(c, Math.min(c.expires - Date.now(), networkLimits.retentionMs));
      if (query.action === 'clear') this.reset();
      return result;
    } catch (e) {
      if (this.capture === c && e instanceof AppError && e.outcome === 'rejected' &&
          (query.action === 'start' || e.code === 'EXPIRED' || (query.action === 'list' && e.code === 'NOT_FOUND')))
        this.reset();
      throw e;
    }
  }
}
