import { z } from 'zod';
import { AppError, discover, type ConnectedAppClient } from '@rnbox/client';
import { embeddedApp } from './embedded.js';
import { hostedApp, list, sessions } from './hosted.js';
import { sharedProfile } from './profile.js';
import {
  appHome,
  bindTarget,
  choose,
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
  const local = (await discover(root))
    .map((item) => ({ mode: 'embedded' as const, item }));
  const targets = [...local, ...sessions(await list(client, 3000), root)];
  return { home, root, client, contextId, ...choose(home, root, input, targets) };
}
export async function bind(options: ConnectOptions) {
  if (!options.targetId && !options.session) throw new AppError('INVALID_OPTIONS');
  const { home, root, target, testData } = await resolve(options, true);
  return bindTarget(home, root, target, testData);
}
export async function connect(options: ConnectOptions = {}): Promise<ConnectedAppClient> {
  const { home, client, root, target, testData, contextId } = await resolve(options);
  const app = target.mode === 'hosted' ? hostedApp(client, root, target, testData) : embeddedApp(target.item);
  return sharedProfile(app, home, root, targetId(target), contextId);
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
    return { connected: false as const, code: e.code, hint: e.hint, targets: e.targets, ...(e.choices && { choices: e.choices }) };
  }
}
