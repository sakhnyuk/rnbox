import { randomUUID } from 'node:crypto';
import { AppError } from './app.js';
import { networkLimits } from './network.js';
import { inspectorCommand, inspectorResult, inspectorWrite, matchesInspectorResult,
  type InspectorCommand, type InspectorIntent, type InspectorOwner, type InspectorResult } from './network-wire.js';
import type { PeerV3 } from './embedded.js';

type Capture = { captureId: string; generation: number; owner: InspectorOwner; expires: number };
type Row = Extract<InspectorResult, { action: 'get' }>['row'];

function checkRow(peer: PeerV3, row: Row) {
  const rule = peer.policy.networkInspector.routes.find(route =>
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

export function checkIntent(peer: PeerV3, intent: InspectorIntent) {
  const ready = peer.networkInspector;
  if (!ready) throw new AppError('UNSUPPORTED');
  const q = intent.query;
  if (q.action === 'start' && q.policy !== ready.policy) throw new AppError('SECURE');
  if (q.action === 'get') {
    const fields = 'select' in q.selection ? [q.selection.section] : q.selection.include ?? [];
    if (fields.some(field => !ready.fields.includes(field))) throw new AppError('UNSUPPORTED');
  }
}

// Apply the installed ceiling at both Node boundaries, independently of the device's projection.
export function checkedResult(peer: PeerV3, intent: InspectorIntent, input: unknown): InspectorResult {
  const parsed = inspectorResult.safeParse(input);
  const bad = () => new AppError('BAD_RESPONSE', inspectorWrite(intent.query) ? 'unknown' : 'rejected');
  if (!parsed.success) throw bad();
  const r = parsed.data;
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
  async run(peer: PeerV3, owner: InspectorOwner, intent: InspectorIntent,
    send: (command: InspectorCommand) => Promise<unknown>) {
    checkIntent(peer, intent);
    const { query, expected } = intent;
    if (this.capture && this.capture.expires <= Date.now()) this.reset();
    const stale = query.action === 'list' ? 'STALE_CURSOR' : 'STALE_REF';
    if (query.action === 'start') {
      if (this.capture) throw new AppError('SESSION_BUSY');
      this.capture = { captureId: randomUUID(), generation: ++this.generation, owner, expires: 0 };
      this.expire(this.capture, (query.durationMs ?? networkLimits.defaultDurationMs) + networkLimits.retentionMs);
    }
    const c = this.capture;
    if (!c) throw new AppError(expected ? stale : 'NOT_FOUND');
    if (c.owner.kind !== owner.kind || c.owner.id !== owner.id) throw new AppError('SESSION_BUSY');
    if (expected && (c.captureId !== expected.captureId ||
        (expected.generation !== undefined && expected.generation !== c.generation))) throw new AppError(stale);
    const scope = { captureId: c.captureId, generation: c.generation };
    try {
      const command = inspectorCommand.parse({ op: 'networkInspector', ...scope, ...query });
      const result = checkedResult(peer, { query, expected: scope }, await send(command));
      if (this.capture !== c || c.expires <= Date.now())
        throw new AppError('EXPIRED', inspectorWrite(query) ? 'unknown' : 'rejected');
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
