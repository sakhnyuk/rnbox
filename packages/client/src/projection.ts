import { z } from 'zod';
import type { NetworkResult, Profile, ReactResult } from './app.js';

// The raw Hosted protocol is also used by legacy clients. Project parsed copies
// here, without changing its schemas or relying on the producer's redaction.
const sensitive =
  /pass(word|code|phrase)?|pin|otp|token|secret|credential|cookie|auth|api.?key|session|private|secure|bearer|signature|header|^(defaultValue|value|text|children|ref|key)$/i;
const actionId = z.uuid();
const anonymous = /^(?:state|Context)\[\d+\]$/;
function field(key: string) {
  return anonymous.test(key) || (/^[A-Za-z_$][\w$]{0,63}$/.test(key) && !sensitive.test(key));
}
function preview(value: string, style: boolean, key: string) {
  if (anonymous.test(key) && value !== '[absent]') return '[redacted]';
  if (/^(?:null|true|false|\[(?:redacted|absent|object|function|symbol|bigint|undefined)\])$/.test(value)) return value;
  if (Number.isFinite(Number(value)) && String(Number(value)) === value) return value;
  if (
    style &&
    /^(?:#[a-f\d]{3,8}|row|column|center|stretch|flex-start|flex-end|absolute|relative|none|flex|bold|normal)$/i.test(
      value,
    )
  )
    return value;
  return '[redacted]';
}
export function projectReact(data: ReactResult) {
  if (data.reason) data.reason = 'React inspection limited';
  for (const c of data.components) {
    const protectedInput = c.reason === 'Protected input';
    if (c.reason && !protectedInput) c.reason = 'Component inspection limited';
    for (const section of ['props', 'styles', 'hooks', 'context'] as const) {
      const fields = c[section];
      if (protectedInput) delete c[section];
      else if (fields)
        c[section] = fields
          .filter((f) => field(f.name))
          .map(({ name, value }) => ({ name, value: preview(value, section === 'styles', name) }));
    }
    if (protectedInput) delete c.changes;
    else if (c.changes)
      c.changes = c.changes.flatMap(({ name, before, after }) => {
        const match = /^(props|styles|hooks|context)\.(.+)$/.exec(name);
        if (!match || !field(match[2]!)) return [];
        const style = match[1] === 'styles';
        const key = match[2]!;
        return [{ name, before: preview(before, style, key), after: preview(after, style, key) }];
      });
  }
  return data;
}
export function projectNetwork(data: Exclude<NetworkResult, { generation: number }>) {
  if (data.reason) data.reason = 'XHR observation limited';
  for (const request of data.requests) {
    if (request.actionId !== undefined && !actionId.safeParse(request.actionId).success) delete request.actionId;
  }
  return data;
}
export function projectProfile(data: Profile) {
  if (data.reason) data.reason = data.timing ? 'Profile limited' : 'Timing unavailable';
  return data;
}
