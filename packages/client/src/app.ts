import { networkPolicy } from './network-policy.js';
import type { NetworkInspector, NetworkStatus } from './network.js';
import { z } from 'zod';
import { evidence, owner, results, source } from './devtools.js';

export const operation = z.enum([
  'inspect',
  'press',
  'fill',
  'owners',
  'react',
  'network',
  'logs',
  'errors',
  'profile',
]);
export type Operation = z.infer<typeof operation>;
export const capabilities = z
  .array(operation)
  .max(operation.options.length)
  .refine((a) => new Set(a).size === a.length);
export const EMBEDDED_VERSION = 5;
export const policy = z.strictObject({
  capabilities, testData: z.boolean(), networkInspector: networkPolicy.optional(),
}).refine(p => !p.networkInspector || p.capabilities.includes('network'));
export type Policy = z.infer<typeof policy>;
export const platform = z.enum(['android', 'ios']);
export const installation = z.strictObject({
  version: z.literal(EMBEDDED_VERSION),
  projectRoot: z.string().startsWith('/'),
  installationId: z.uuid(),
  platform,
  policy,
});
export type Installation = z.infer<typeof installation>;
export const label = z.string().min(1).max(256).regex(/\S/);
export const selector = z.strictObject({ testID: label });
export const condition = selector
  .extend({
    absent: z.literal(true).optional(),
    text: z.string().max(2048).optional(),
    value: z.string().max(2048).optional(),
  })
  .refine((q) => !q.absent || (q.text === undefined && q.value === undefined));
export type Selector = z.infer<typeof selector>;
export type Condition = z.infer<typeof condition>;
export const action = z.strictObject({
  method: z.enum(['js', 'native']),
  handlerDelivered: evidence,
  changeObserved: evidence,
  nativeConfirmed: evidence,
});
export type AppAction = z.infer<typeof action> & { actionId?: string };
export const ownerChain = owner.extend({
  commitSeq: z.int().nonnegative().optional(),
  omitted: z.int().nonnegative().optional(),
});
export const pageOptions = z.strictObject({ since: z.int().nonnegative().optional(), historyId: z.uuid().optional() });
export const eventPage = z
  .strictObject({
    historyId: z.uuid(),
    nextCursor: z.int().nonnegative(),
    hasMore: z.boolean(),
    lost: z.int().nonnegative(),
    events: z
      .array(
        z.strictObject({
          seq: z.int().nonnegative(),
          at: z.number().nonnegative(),
          code: z.string().regex(/^[A-Z0-9_]{1,64}$/),
          source: z.string().regex(/^[a-z_-]{1,32}$/),
          level: z.enum(['info', 'warning', 'error', 'fatal']),
          location: source.optional(),
          dropped: z.int().nonnegative().optional(),
          recovered: z.boolean().optional(),
        }),
      )
      .max(100),
  })
  .refine((p) => p.events.every((item, i) => item.seq <= p.nextCursor && (!i || item.seq > p.events[i - 1]!.seq)));
// Profile samples may attribute renders even when duration measurements are
// unavailable. Keep the Hosted schemas (including react.commits) unchanged.
const count = z.int().nonnegative();
const position = source.refine(({ file }) => !/[\0\r\n]/.test(file));
const componentName = label.refine(name => !/^(?:\/|\w+:)|[\\\0\r\n]/.test(name));
const rendered = z.strictObject({ id: z.int().positive(), name: componentName, source: position.optional() });
const sample = results.react.shape.commits.unwrap().element.extend({
  components: z
    .array(rendered)
    .max(40)
    .refine((rows) => new Set(rows.map((row) => row.id)).size === rows.length)
    .optional(),
});
const dispatch = z.strictObject({ ms: z.number().nonnegative(), source: position, afterCommitSeq: count });
export const profileResult = results.profile
  .safeExtend({
    samples: z.array(sample).max(100).optional(),
    firstSeq: count.optional(),
    lastSeq: count.optional(),
    dispatches: z.array(dispatch).max(200).optional(),
    dispatchDropped: count.optional(),
    topOmitted: count.optional(),
  })
  .refine(({ samples, commits, firstSeq, lastSeq, dispatches }) => {
    if (firstSeq !== undefined && lastSeq !== undefined && firstSeq > lastSeq) return false;
    // The retained tail can start later than the window. Never infer its first
    // commit from the first surviving sample or collapse gaps in the sequence.
    if (samples?.length) {
      if (
        samples.length > commits ||
        (firstSeq !== undefined && samples[0]!.seq < firstSeq) ||
        (lastSeq !== undefined && samples.at(-1)!.seq !== lastSeq)
      )
        return false;
      if (samples.some((s, i) => i > 0 && (s.seq <= samples[i - 1]!.seq || s.ms < samples[i - 1]!.ms))) return false;
    }
    // A setter can precede the first observed commit or follow the last one.
    return !dispatches?.some(
      (d, i) =>
        (lastSeq !== undefined && d.afterCommitSeq > lastSeq) ||
        (i > 0 && (d.ms < dispatches[i - 1]!.ms || d.afterCommitSeq < dispatches[i - 1]!.afterCommitSeq)),
    );
  });
export type Profile = z.infer<typeof profileResult>;
export type EventPage = z.infer<typeof eventPage>;
export type ReactResult = z.infer<typeof results.react>;
export type NetworkResult = z.infer<typeof results.network>;
export type OwnerChain = z.infer<typeof ownerChain>;
export type PageOptions = z.infer<typeof pageOptions>;
export type ProfileMode = 'start' | 'read' | 'stop';
export type NetworkMode = 'read' | 'clear';
export type Timeout = { timeoutMs?: number };
export type AppStatus = {
  /** Embedded protocol, independent of capture permissions. */
  bridgeVersion?: typeof EMBEDDED_VERSION;
  networkInspector?: NetworkStatus;
  connected: boolean;
  mode: 'embedded' | 'hosted';
  platform: z.infer<typeof platform> | 'unknown';
  targetId: string;
  runtime: string;
  connectionId: string;
  testData: boolean;
  capabilities: Record<Operation, boolean>;
  limitations: Partial<Record<Operation, 'disabled' | 'missing' | 'unavailable'>>;
};
export type AppIdentity = Pick<AppStatus, 'targetId' | 'runtime' | 'connectionId'>;
declare const opaque: unique symbol;
export type AppRef = { readonly [opaque]: true };
export type AppNode = {
  ref: AppRef;
  testID?: string | undefined;
  type: string;
  text?: string | undefined;
  value?: string | undefined;
  secure?: boolean | undefined;
  enabled?: z.infer<typeof evidence> | undefined;
  visibility?: 'visible' | 'hidden' | 'unknown' | undefined;
};
export type AppSnapshot = AppIdentity & { nodes: AppNode[]; appState?: string | null; revision?: number };
export type Locator = Selector | AppRef;
export type ConnectedAppClient = AppClient & { networkInspector: NetworkInspector };
export interface AppClient {
  status(options?: Timeout): Promise<AppStatus>;
  inspect(options?: Timeout): Promise<AppSnapshot>;
  press(target: Locator, options?: Timeout): Promise<AppAction>;
  fill(target: Locator, value: string, options?: Timeout): Promise<AppAction>;
  owners(target: Locator, options?: Timeout): Promise<OwnerChain>;
  wait(condition: Condition, options?: Timeout): Promise<AppSnapshot>;
  waitFor(predicate: (snapshot: AppSnapshot) => boolean, options?: Timeout): Promise<AppSnapshot>;
  react(target?: Locator, options?: Timeout): Promise<ReactResult>;
  network(mode?: NetworkMode, options?: Timeout): Promise<NetworkResult>;
  logs(options?: PageOptions & Timeout): Promise<EventPage>;
  errors(options?: PageOptions & Timeout): Promise<EventPage>;
  profile(mode: ProfileMode, options?: Timeout & { expected?: AppIdentity }): Promise<Profile>;
  close(): Promise<void>;
}

export class AppError extends Error {
  readonly reason: string;
  readonly hint: string;
  constructor(
    readonly code: string,
    readonly outcome: 'rejected' | 'unknown' = 'rejected',
    readonly targets?: string[],
  ) {
    super(code);
    this.reason = outcome === 'unknown' ? 'Нет подтверждения результата команды.' : code;
    const hints: Record<string,string> = {
      VERSION_MISMATCH: 'Обновите клиент и Debug-мост до согласованной версии и перезапустите слушатель.',
      EVENTS_LOST: 'Запись неполная. Проверьте счётчики потерь и получите новый курсор.',
      AMBIGUOUS_TARGET: 'Укажите targetId или session.',
      UNSUPPORTED: 'Проверьте доступные операции в status.',
      NO_TARGET: 'Подключите приложение в текущем проекте.',
      NO_LISTENER: 'Запустите rnbox embedded start для этой установки.',
      DISCONNECTED: 'Проверьте подключение Debug-приложения.',
      CONTEXT_REQUIRED: 'Восстановите RNBOX_CONTEXT или выберите цель явно.',
      CONTEXT_LOST: 'Проверьте проект и RNBOX_CONTEXT или выберите цель явно.',
      STALE_TARGET: 'Подтвердите новый адрес приложения.',
      STALE_REF: 'Получите новую ссылку через inspect.',
    };
    this.hint = outcome === 'unknown' ? 'Проверьте состояние приложения перед повтором.' :
      hints[code] ?? 'Проверьте контекст и адрес приложения в status.';
  }
}
export function selectNode(tree: AppSnapshot, testID: string) {
  const nodes = tree.nodes.filter((n) => n.testID === testID);
  if (nodes.length > 1) throw new AppError('AMBIGUOUS');
  if (!nodes[0]) throw new AppError('NOT_FOUND');
  return nodes[0];
}
