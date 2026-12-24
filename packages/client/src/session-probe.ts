import { z } from 'zod';
import { capabilities, platform, type ReactResult } from './app.js';
import { networkSources, networkReadiness } from './network-local.js';

const scope = z.strictObject({ runtime: z.uuid(), connectionId: z.uuid() });
export const configure = z.strictObject({ type: z.literal('configure'), scope, platform });
export const probeReady = z.strictObject({
  type: z.literal('ready'), scope, capabilities, missing: capabilities, unavailable: capabilities,
  networkSources: networkSources.optional(), networkInspector: networkReadiness.optional(), bundleRevision: z.uuid().optional(),
}).refine(r => {
  const ops = [...r.capabilities, ...r.missing, ...r.unavailable];
  return ops.length === 6 && new Set(ops).size === 6 &&
    ops.every(op => !['inspect', 'press', 'fill'].includes(op)) &&
    r.capabilities.includes('network') === !!r.networkSources && (!r.networkInspector || !!r.networkSources);
});
export type ProbeReady = z.infer<typeof probeReady>;

export function credentialInput(type: string, key: string) {
  if (!/(?:^input$|TextInput(?:ComponentView|View)?$|EditText$|TextField$)/i.test(type)) return false;
  return /(?:^|[^a-z0-9])(?:password|passcode|passphrase|pin|otp|one[ _-]?time[ _-]?code|token|secret|api[ _-]?key|credit[ _-]?card)(?:$|[^a-z0-9])/i
    .test(key.replace(/([a-z0-9])([A-Z])/g, '$1 $2'));
}
export function protectedField(key: string) {
  return /(?:^|[^a-z0-9])(?:password|passcode|passphrase|pin|otp|token|secret|credentials?|cookie|auth|authorization|bearer|signature|session|api[ _-]?key|private[ _-]?key)(?:$|[^a-z0-9])/i
    .test(key.replace(/([a-z0-9])([A-Z])/g, '$1 $2'));
}
export function maskText(text: string) {
  return /\b(?:bearer|basic)\s+\S+|(?:password|passcode|passphrase|\bpin|\botp|token|secret|credentials?|cookie|\bauth|authorization|signature|session(?:id)?|api[_-]?key)["']?\s*[:=]|\beyJ[\w-]+\.[\w-]+\.|:\/\/[^/\s]+@/i.test(text)
    ? '[redacted]' : text;
}
export function projectLocal(data: ReactResult) {
  for (const c of data.components) {
    const protectedInput = c.reason === 'Protected input';
    for (const section of ['props', 'styles', 'hooks', 'context'] as const) {
      if (protectedInput) delete c[section];
      else if (c[section]) c[section] = c[section].filter(f => !protectedField(f.name))
        .map(f => ({ name: f.name, value: maskText(f.value) }));
    }
    if (protectedInput) delete c.changes;
    else if (c.changes) c.changes = c.changes.filter(f => !protectedField(f.name))
      .map(f => ({ name: f.name, before: maskText(f.before), after: maskText(f.after) }));
  }
  return data;
}
