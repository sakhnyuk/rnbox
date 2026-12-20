import { z } from 'zod';

export const resourceHeader = 'x-rnbox-resources';
const name = z.enum(['asyncStorage', 'mmkv', 'files', 'cookies', 'network']);
const state = z.enum(['isolated', 'shared', 'unsupported', 'unknown']);
export type ResourceName = z.infer<typeof name>;
export type ResourceState = z.infer<typeof state>;
export type ResourceMap = Readonly<Record<ResourceName, ResourceState>>;
export type UnmetResources = Partial<Record<ResourceName, Exclude<ResourceState, 'isolated'>>>;

export const isolationSchema = z.array(name).min(1).max(name.options.length)
  .refine(keys => new Set(keys).size === keys.length);

// Keep the v1 hello strict. Only the authenticated upgrade for this socket can
// supply additional evidence. An omitted legacy resource is never isolated.
export function resourceMap(shared: string[], headers: string[] = []): ResourceMap {
  const invalid = () => { throw new Error('Invalid resource declaration'); };
  const header = headers[0];
  if (headers.length > 1 || (header !== undefined &&
      (header.length > 256 || !/^[1-9][0-9]*;[!-~]*$/.test(header)))) return invalid();
  const resources = {} as Record<ResourceName, ResourceState>;
  if (!header?.startsWith('1;')) {
    for (const key of name.options) resources[key] = shared.includes(key) ? 'shared' : 'unknown';
  } else {
    const fields = header.split(';').slice(1);
    if (fields.length !== name.options.length) return invalid();
    for (const field of fields) {
      const [key, value, extra] = field.split('=');
      const k = name.safeParse(key);
      const v = state.safeParse(value);
      if (extra !== undefined || !k.success || !v.success || Object.hasOwn(resources, k.data) ||
          // Only the session AsyncStorage adapter has an isolation contract in v1.
          (v.data === 'isolated' && k.data !== 'asyncStorage') ||
          (v.data === 'shared') !== shared.includes(k.data)) return invalid();
      resources[k.data] = v.data;
    }
  }
  return Object.freeze(resources);
}

export function unmetResources(resources: ResourceMap, required: ResourceName[]): UnmetResources | undefined {
  const unmet: UnmetResources = {};
  for (const key of required) {
    const state = resources[key];
    if (state !== 'isolated') unmet[key] = state;
  }
  if (Object.keys(unmet).length) return unmet;
}
