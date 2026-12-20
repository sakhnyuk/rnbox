import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError, ipcChannel, type ConnectedAppClient } from '@rnbox/client';
import { embeddedApp, embeddedAdapter } from './embedded.js';
import { hostedApp, list, sessions } from './hosted.js';
import { sharedProfile } from './profile.js';
import { withInstallation } from './installation.js';
import {
  appHome,
  bindTarget,
  choose,
  embeddedSocket,
  installations,
  key,
  projectRoot,
  targetId,
  type ConnectOptions,
} from './registry.js';
export type { ConnectOptions };
export type { AppClient, AppStatus, AppSnapshot, AppRef, AppAction, AppNode } from '@rnbox/client';
export { AppError, selectNode } from '@rnbox/client';
export { embeddedApp };

const choice = z.string().trim().min(1).optional();
const connectOptions = z
  .strictObject({
    project: choice,
    contextId: choice,
    targetId: choice,
    session: choice,
    testData: z.boolean().optional(),
    networkInspector: z.boolean().optional(),
  })
  .refine((o) => o.session === undefined || o.targetId === undefined);

async function resolve(options: ConnectOptions, binding = false) {
  if (!connectOptions.safeParse(options).success) throw new AppError('INVALID_OPTIONS');
  const home = appHome();
  const input = { ...options };
  const contextId = input.contextId ?? process.env.RNBOX_CONTEXT;
  if (!binding && contextId !== undefined) input.contextId = contextId;
  let root;
  try {
    root = projectRoot(input.project);
  } catch {
    throw new AppError('NO_PROJECT');
  }
  // The root entry also re-exports connect. Resolve the legacy client only on demand.
  const { Client } = await import('../client.js');
  const client = new Client(home);
  const local = installations(home)
    .filter((x) => x.projectRoot === root)
    .map((item) => ({ mode: 'embedded' as const, item }));
  const targets = [...local, ...sessions(await list(client, 3000), root)];
  return { home, root, client, contextId, ...choose(home, root, input, targets) };
}
export async function bind(options: ConnectOptions) {
  if (!options.targetId && !options.session) throw new AppError('INVALID_OPTIONS');
  const { home, root, target, testData, networkInspector } = await resolve(options, true);
  // A concurrent removal must either see the new binding or prevent its creation.
  if (target.mode === 'embedded')
    return withInstallation(home, target.item, item => {
      if (key(item.policy) !== key(target.item.policy)) throw new AppError('STALE_TARGET');
      return bindTarget(home, root, { mode: 'embedded', item }, testData, networkInspector);
    });
  return bindTarget(home, root, target, testData);
}
export async function connect(options: ConnectOptions = {}): Promise<ConnectedAppClient> {
  const { home, client, root, target, testData, contextId, networkInspector } = await resolve(options);
  function adapter() {
    if (target.mode === 'hosted') return hostedApp(client, root, target, testData);
    const channel = ipcChannel(embeddedSocket(target.item, home), target.item);
    return embeddedAdapter(target.item, channel, testData, () => channel.close(),
      !networkInspector ? null : contextId ? { kind: 'context', id: contextId } : { kind: 'temporary', id: randomUUID() });
  }
  return sharedProfile(adapter(), home, root, targetId(target), contextId);
}
export async function status(options: ConnectOptions = {}) {
  try {
    const app = await connect(options);
    try {
      return await app.status();
    } finally {
      await app.close();
    }
  } catch (e) {
    if (!(e instanceof AppError)) throw e;
    return { connected: false as const, code: e.code, hint: e.hint, targets: e.targets };
  }
}
