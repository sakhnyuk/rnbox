import { sessionUpdates } from '../session-updates.js';
import { AppError, connect } from '../app/index.js';
import { appHome, choose, installations, projectRoot } from '../app/registry.js';
import { startListener, stopListener } from '../embedded-cli/index.js';
import { list } from '../app/hosted.js';
import { Client } from '../client.js';
import { networkCommand } from './network.js';
import { parse } from './parse.js';

type Request = NonNullable<ReturnType<typeof parse>>;

async function readInput(ms: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  const timer = setTimeout(() => process.stdin.destroy(new AppError('TIMEOUT')), ms);
  try {
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 4 * 2048) throw new AppError('INVALID_OPTIONS');
      chunks.push(chunk);
    }
    const value = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
    if (value.length > 2048) throw new AppError('INVALID_OPTIONS');
    return value;
  } catch (e) {
    throw e instanceof AppError ? e : new AppError('INVALID_OPTIONS');
  } finally { clearTimeout(timer); }
}

class AmbiguousCommand extends AppError {
  constructor(readonly op: 'network' | 'profile', readonly mode: string) { super('AMBIGUOUS_COMMAND'); }
}

async function checkConflict(request: Request) {
  if ('conflict' in request && request.conflict) {
    // Hosted names have always been global to the daemon, even outside this checkout.
    const info = await list(new Client(appHome()), 3000);
    if (info && (!Array.isArray(info.sessions) || info.sessions.some(s => typeof s?.name !== 'string')))
      throw new AppError('DISCOVERY_FAILED');
    if (info?.sessions.some(s => s.name === request.conflict))
      throw new AmbiguousCommand(request.op === 'profile' ? 'profile' : 'network', request.conflict);
  }
}

async function dispatch(request: Exclude<Request, { op: 'networkInspector' }>) {
  const { op, selection } = request;
  if (op === 'embedded') {
    const home = appHome();
    let root;
    try { root = projectRoot(selection.project); }
    catch { throw new AppError('NO_PROJECT'); }
    const candidates = installations(home)
      .filter(i => i.projectRoot === root && (!request.platform || request.platform === i.platform))
      .map(item => ({ mode: 'embedded' as const, item }));
    const contextId = process.env.RNBOX_CONTEXT;
    const { target } = choose(home, root, {
      ...selection, ...(contextId !== undefined && { contextId }),
    }, candidates);
    if (target.mode !== 'embedded') throw new AppError('NO_TARGET');
    return request.action === 'start' ? startListener(target.item) : stopListener(target.item);
  }
  const { timeout } = request;
  const input = request.op === 'fill' ? request.value ?? await readInput(timeout.timeoutMs ?? 10000) : undefined;
  const app = await connect(selection);
  try {
    switch (request.op) {
      case 'status': case 'inspect': return await app[request.op](timeout);
      case 'press': case 'owners': return await app[request.op](request.query, timeout);
      case 'react': return await app.react(request.query, timeout);
      case 'fill': return await app.fill(request.query, input!, timeout);
      case 'wait': return await app.wait(request.query, timeout);
      case 'logs': case 'errors': return await app[request.op]({ ...request.page, ...timeout });
      case 'network': return await app.network(request.mode, timeout);
      case 'profile': return await app.profile(request.mode, timeout);
    }
  } finally { await app.close(); }
}

export async function appCommand(args: string[]): Promise<number | undefined> {
  const json = args.includes('--json');
  let request: Request | undefined;
  try {
    request = parse(args);
    if (!request) return;
    await checkConflict(request);
    if (request.op === 'networkInspector') return await networkCommand(request, json);
    const result = await dispatch(request);
    if (request.op === 'embedded' && request.action === 'start') await sessionUpdates();
    const op = request.op === 'embedded' ? 'embedded ' + request.action : request.op;
    console.log(JSON.stringify({ ok: true, op, result }, null, json ? 0 : 2));
    return 0;
  } catch (e) {
    const error = e instanceof AppError && /^[A-Z0-9_]{1,64}$/.test(e.code) ? e : new AppError('HOST_ERROR');
    const { code, outcome, reason, targets } = error;
    const hint = e instanceof AmbiguousCommand
      ? `Use rnbox ${e.op} ${e.mode} read to read the session. For the app, run rnbox ${e.op} ${e.mode} --target <id> with the ID from rnbox status.`
      : error.hint;
    const status = request?.op === 'status' ? { result: { connected: false, code, hint, targets } } : {};
    if (json) console.log(JSON.stringify({ ok: false, code, outcome, reason, hint, targets, ...status }));
    else console.error(reason, hint);
    return code === 'INVALID_OPTIONS' || code === 'AMBIGUOUS_COMMAND' ? 2 : 1;
  }
}
