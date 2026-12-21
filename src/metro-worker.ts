// This process belongs to one project. Resolve Metro exactly as the RN plugin does.
import { createRequire } from 'node:module';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { expoMetroOwner, metroOwner } from './project.js';
import { captureMaps, VersionedMaps } from './diagnostics-js/maps.js';
import { jsSignalSchema, sourceFramesSchema, metroSignalSchema, type MetroSignal } from './diagnostics-protocol.js';
import { reporter } from './diagnostics-js/reporter.js';

let inFlight = 0, dropped = 0;
function emit(event: MetroSignal) {
  if (!process.connected) return;
  if (inFlight >= 32) { dropped = Math.min(2147483647, dropped + 1); return; }
  const diagnostic = metroSignalSchema.safeParse(dropped ? {...event, dropped} : event).data;
  if (!diagnostic) return;
  dropped = 0;
  inFlight++;
  process.send!({ diagnostic }, () => { inFlight--; });
}

let startupError = 'METRO_CONFIG';
let shutdown: () => void = () => process.exit();
process.once('disconnect', () => shutdown());
try {
  const cwd = process.cwd();
  const expo = process.argv.includes('--expo');
  const owner = expo ? expoMetroOwner : metroOwner;
  const load = createRequire(owner(join(cwd, 'package.json')));
  const metro = load('metro');
  const loaded = await metro.loadConfig({ cwd, port: 0, maxWorkers: 1, verbose: false });
  if (loaded.projectRoot !== cwd) throw new Error('Metro projectRoot must match the app directory');
  if (expo) {
    // Keep the host protocol and RN's HMR URL identical. Expo resolves its virtual entry
    // to the application's main, router root and Hermes transform for both requests.
    const rewrite = loaded.server?.rewriteRequestUrl;
    if (typeof rewrite !== 'function') throw new Error('Expo Metro is not configured');
    const resolve = loaded.resolver.resolveRequest;
    loaded.resolver.resolveRequest = (context: any, name: string, platform: string) => {
      if (/^expo-dev-(client|launcher|menu|menu-interface)(\/|$)/.test(name)) {
        throw new Error('RNBox uses its own launcher. The Expo Dev Client API and menu are unavailable.');
      }
      return (resolve ?? context.resolveRequest)(context, name, platform);
    };
    loaded.server.rewriteRequestUrl = (url: string) =>
      rewrite(url.replace('/index.bundle?', '/.expo/.virtual-metro-entry.bundle?'));
  }
  // Resolve from RNBox, never from the app. The same config serves every runtime of this project.
  const config = process.argv.includes('--devtools')
    ? createRequire(import.meta.url)('../../src/devtools/metro.cjs').withDevTools(loaded, { projectRoot: cwd })
    : loaded;
  startupError = 'METRO_START';
  // runMetro reports an initialization failure but still returns a server.
  // Do not advertise its port as ready in that case.
  let initializationFailed = false;
  const metrics = reporter(cwd, config.reporter, emit);
  const observed = {...config, reporter: {update(event: any) {
    if (event?.type === 'initialize_failed') initializationFailed = true;
    return metrics.update(event);
  }}};
  const maps = new VersionedMaps();
  let onServerCreated;
  if (process.argv.includes('--devtools')) {
    try {
      onServerCreated = captureMaps(observed, createRequire(load.resolve('metro')), maps,
        () => emit({source: 'metro', code: 'METRO_BUILD_OK', stage: 'bundle'}));
    } catch { /* Custom Metro configuration without default serializer helpers. */ }
  }
  process.on('message', (message: any) => {
    if (!process.connected || !Number.isSafeInteger(message?.symbolicate)) return;
    const parsed = jsSignalSchema.safeParse(message.event);
    if (!parsed.success) return;
    try {
      const frames = sourceFramesSchema.parse(maps.lookup(parsed.data));
      process.send!({symbolicated: message.symbolicate, frames}, () => {});
    } catch { /* The caller bounds the wait and keeps the unsymbolicated event. */ }
  });
  const { httpServer } = await metro.runServer(observed, {
    unstable_onServerCreated: onServerCreated,
    host: '127.0.0.1', waitForBundler: true,
    // Metro calls onClose after its middleware and transformer workers have stopped.
    onClose: () => process.exit(),
  });
  if (initializationFailed) throw new Error(startupError);
  const sockets = new Set<Socket>();
  httpServer.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  shutdown = () => {
    shutdown = () => {};
    httpServer.close();
    for (const socket of sockets) socket.destroy(); // Includes upgraded HMR connections.
    setTimeout(() => process.exit(1), 1800).unref();
  };
  process.once('SIGTERM', () => shutdown());
  process.send!({ port: httpServer.address().port });
} catch {
  process.send!({ startupError }, () => process.exit(1));
}
