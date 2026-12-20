import { parseArgs } from 'node:util';
import { AppError, condition, networkFiltersV4, networkLimits, networkSelectionV4, networkStartV4,
  operation, pageOptions, selector } from '@rnbox/client';
import { networkOptions, profileOptions } from '@rnbox/client/devtools';
import { z } from 'zod';

// Include the value-taking options of the legacy parser. Values may themselves be verbs.
const inspectorStrings = ['capture', 'policy', 'duration-ms', 'limit', 'method', 'status', 'url', 'slower-than', 'select', 'extensions', 'action'];
const inspectorFlags = ['failed', 'pending', 'payload', 'response', 'headers', 'initiator', 'timing', 'correlation', 'transport', 'details'];
const strings = [
  ...inspectorStrings,
  'project', 'platform', 'host', 'device', 'session', 'target', 'host-run-id', 'session-id', 'generation',
  'timeout-ms', 'test-id', 'text', 'value', 'ref', 'since', 'history-id', 'component', 'route', 'visibility',
  'changed-from', 'wait', 'out', 'mask', 'threshold', 'max-diff-pixels', 'require-isolated', 'until',
  'until-test-id', 'until-route', 'until-value', 'until-visibility', 'until-changed-from',
];
const options = {
  ...Object.fromEntries(strings.map(key => [key, { type: 'string' as const }])),
  ...Object.fromEntries(['json', 'test-data', 'stdin', 'react', 'follow', 'healthy', 'switch', 'pin', 'absent',
    'until-absent', ...inspectorFlags].map(key => [key, { type: 'boolean' as const }])),
};
const legacyAddress = ['host-run-id', 'session-id', 'generation'];

function invalid(): never { throw new AppError('INVALID_OPTIONS'); }
function valid<T>(schema: z.ZodType<T>, value: unknown) {
  const result = schema.safeParse(value);
  if (!result.success) return invalid();
  return result.data;
}

const verbs = z.enum([...operation.options, 'status', 'wait', 'embedded']);
const named = new Set(['inspect', 'press', 'fill', 'react', 'wait', 'logs', 'errors', 'network', 'profile']);

export function parse(args: string[]) {
  const parsed = (() => {
    try { return parseArgs({ args, options, allowPositionals: true, tokens: true }); }
    catch { return invalid(); }
  })();
  const { values, positionals, tokens } = parsed;
  const [first, suffix] = positionals;
  const verb = verbs.safeParse(first);
  if (!verb.success) return;
  const op = verb.data;
  const names = Object.keys(values);
  const text = (key: string) => values[key] as string | undefined;
  const project = text('project'), targetId = text('target'), session = text('session');
  const explicit = targetId !== undefined || session !== undefined;
  const full = legacyAddress.some(key => names.includes(key));
  const mode = op === 'profile' ? profileOptions.mode : op === 'network' ? networkOptions.mode : undefined;
  const possibleMode = positionals.length === 2 && mode?.safeParse(suffix).success;

  const details = names.some(k => inspectorStrings.includes(k) || inspectorFlags.includes(k));
  if (details && (op !== 'network' || full)) invalid();
  // Preserve "network <session> read|clear", even for a session called get.
  // A bare start or get has no inspector meaning without its required arguments.
  const inspector = op === 'network' && !full && (details ||
    (suffix === 'get' && positionals.length >= 3 && !networkOptions.mode.safeParse(positionals[2]).success) ||
    (positionals.length === 2 && ['list', 'wait', 'waterfall', 'watch', 'stop'].includes(suffix!)));
  // Remaining named forms and the old address triple belong to Hosted.
  if (!inspector && named.has(op) && (full || (suffix !== undefined && !possibleMode))) {
    if (explicit) invalid();
    return;
  }
  const flags = tokens.filter(t => t.kind === 'option');
  if (flags.length !== names.length || tokens.some(t => t.kind === 'option-terminator')) invalid();
  if (targetId !== undefined && session !== undefined) invalid();
  for (const value of [targetId, project, session])
    if (value !== undefined && !value.trim()) invalid();
  const selection = {
    ...(project && { project }), ...(targetId && { targetId }), ...(session && { session }),
    ...(values['test-data'] && { testData: true }),
  };
  function allow(...extras: string[]) {
    const common = op === 'embedded' ? ['platform'] : ['session', 'test-data', 'timeout-ms'];
    if (names.some(k => !['json', 'project', 'target', ...common, ...extras].includes(k))) invalid();
  }
  if (op === 'embedded') {
    allow();
    if (positionals.length !== 2 || (suffix !== 'start' && suffix !== 'stop')) invalid();
    const platform = values.platform;
    if (platform !== undefined && platform !== 'android' && platform !== 'ios') invalid();
    return { op, action: suffix, platform, selection } as const;
  }
  if (!inspector && suffix !== undefined && !possibleMode) invalid();
  const budget = text('timeout-ms');
  if (budget !== undefined && (!/^\d+$/.test(budget) || Number(budget) < 1 || Number(budget) > 120000)) invalid();
  const timeout = budget === undefined ? {} : { timeoutMs: Number(budget) };
  if (inspector) {
    if (session !== undefined || values['test-data']) invalid();
    const action = suffix;
    if (positionals.length !== (action === 'get' ? 3 : 2)) invalid();
    const conflict = explicit || details || names.includes('since') || action === 'get' ? undefined : action;
    const base = { op: 'networkInspector', selection, timeout, conflict } as const;
    function numeric(key: string, decimal = false) {
      const raw = text(key);
      if (raw === undefined) return;
      if (!(decimal ? /^\d+(?:\.\d+)?$/ : /^\d+$/).test(raw)) invalid();
      return Number(raw);
    }
    switch (action) {
      case 'start': {
        allow('capture', 'policy', 'duration-ms', 'extensions');
        const extensions = text('extensions')?.split(',');
        const options = valid(networkStartV4, {
          ...(extensions && { extensions }),
          capture: text('capture'), policy: text('policy'), durationMs: numeric('duration-ms'),
        });
        return { ...base, action, options } as const;
      }
      case 'get': {
        const fields = ['payload', 'response', 'headers', 'initiator', 'timing', 'correlation', 'transport'];
        allow(...fields, 'select');
        const ref = positionals[2];
        if (!ref || networkOptions.mode.safeParse(ref).success) invalid();
        const include = fields.filter(k => values[k]).map(k => k === 'payload' ? 'request' : k);
        const select = text('select');
        if (select !== undefined && include.length !== 1) invalid();
        const options = valid(networkSelectionV4, select !== undefined ? { section: include[0], select }
          : include.length ? { include } : {});
        return { ...base, action, options, ref } as const;
      }
      case 'list': case 'watch': case 'wait': case 'waterfall': {
        allow('since', 'action', 'method', 'url', 'failed', 'pending', 'slower-than', 'status', ...(action === 'list' ? ['limit'] : []));
        const status = text('status');
        const actionId = text('action');
        const filters = valid(networkFiltersV4, {
          ...(actionId !== undefined && { actionId }),
          status: status && /^\d{3}$/.test(status) ? Number(status) : status,
          method: text('method'), url: text('url'), failed: values.failed, pending: values.pending,
          slowerThanMs: numeric('slower-than', true),
        });
        const since = text('since');
        const limit = numeric('limit');
        if (limit !== undefined && (limit < 1 || limit > networkLimits.rows)) invalid();
        const options = { ...filters, ...(since !== undefined && { since }), ...(limit !== undefined && { limit }) };
        return { ...base, action, options } as const;
      }
      case 'stop': allow(); return { ...base, action } as const;
      case 'clear':
        allow('details');
        if (!values.details) invalid();
        return { ...base, action } as const;
      default: return invalid();
    }
  }
  const common = { selection, timeout };
  const testID = text('test-id'), value = text('text');
  switch (op) {
    case 'status': case 'inspect':
      allow();
      return { ...common, op };
    case 'react': case 'press': case 'owners':
      allow('test-id');
      if (op === 'react' && testID === undefined) return { ...common, op, query: undefined };
      return { ...common, op, query: valid(selector, { testID }) };
    case 'fill':
      allow('test-id', 'text', 'stdin');
      if ((value !== undefined) === !!values.stdin || (value && value.length > 2048)) invalid();
      return { ...common, op, query: valid(selector, { testID }), value };
    case 'wait':
      allow('test-id', 'text', 'value', 'absent');
      return { ...common, op, query: valid(condition, { testID, text: value, value: text('value'), absent: values.absent }) };
    case 'logs': case 'errors': {
      allow('since', 'history-id');
      const since = text('since');
      if (since !== undefined && !/^\d+$/.test(since)) invalid();
      const page = valid(pageOptions, {
        ...(since !== undefined && { since: Number(since) }),
        ...(values['history-id'] !== undefined && { historyId: text('history-id') }),
      });
      return { ...common, op, page };
    }
    case 'network': case 'profile': {
      allow();
      const conflict = explicit ? undefined : suffix;
      return op === 'network'
        ? { ...common, op, conflict, mode: valid(networkOptions.mode, suffix ?? 'read') }
        : { ...common, op, conflict, mode: valid(profileOptions.mode, suffix ?? 'read') };
    }
  }
}
