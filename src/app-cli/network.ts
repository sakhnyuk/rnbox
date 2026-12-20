import { AppError, type ConnectedAppClient } from '@rnbox/client';
import { connect } from '../app/index.js';
import { formatNetwork } from './network-output.js';
import type { parse } from './parse.js';

type Request = Extract<ReturnType<typeof parse>, { op: 'networkInspector' }>;
type Target = Pick<ConnectedAppClient, 'status' | 'networkInspector' | 'close'>;

export async function inspectNetwork(request: Request, app: Target, signal: AbortSignal,
  json: boolean, write: (line: string) => Promise<void>) {
  const status = await app.status(request.timeout);
  if (request.selection.targetId && request.selection.targetId !== status.targetId) throw new AppError('STALE_TARGET');
  if (!status.capabilities.network || !status.networkInspector) throw new AppError('UNSUPPORTED');
  const net = app.networkInspector;
  const read = { ...request.timeout, signal };
  const { action } = request;
  const send = (result: Parameters<typeof formatNetwork>[1]) => write(formatNetwork(action, result, json));
  switch (action) {
    case 'watch':
      for await (const change of net.watch({ ...request.options, ...read })) await send(change);
      return;
    case 'start': return send(await net.start({ ...request.options, ...read }));
    case 'list': return send(await net.list({ ...request.options, ...read }));
    case 'get': return send(await net.get(request.ref, { ...request.options, ...read }));
    case 'wait': return send(await net.wait({ ...request.options, ...read }));
    case 'waterfall': return send(await net.waterfall({ ...request.options, ...read }));
    case 'stop': return send(await net.stop(undefined, read));
    case 'clear': return send(await net.clear({ details: true, ...read }));
  }
}

const hints: Record<string, string> = {
  CONTEXT_REQUIRED: 'Для деталей требуется заранее привязанный RNBOX_CONTEXT.',
  CONTEXT_LOST: 'Восстановите RNBOX_CONTEXT в исходном проекте и проверьте rnbox status.',
  STALE_REF: 'Получите актуальную ссылку через rnbox network list.',
  STALE_CURSOR: 'Получите новый курсор через rnbox network list.',
  VERSION_MISMATCH: 'Сверьте версии CLI, SDK и моста. Согласуйте ручное обновление и пересборку Debug.',
  UNSUPPORTED: 'Проверьте network и networkInspector в rnbox status --json для текущего контекста.',
};

export async function networkCommand(request: Request, json: boolean) {
  const controller = new AbortController();
  let broken = false, interrupted = false, writing = false;
  function disconnect() {
    broken = true;
    controller.abort();
  }
  function cancel() {
    interrupted = true;
    controller.abort();
    // A pipe whose reader stopped draining must not keep watch alive.
    if (writing) process.stdout.destroy();
  }
  async function write(line: string) {
    writing = true;
    try {
      await new Promise<void>((resolve, reject) => {
        process.stdout.write(line + '\n', err => err ? reject(err) : resolve());
      });
    } catch {
      disconnect();
      throw new AppError('OUTPUT_FAILED');
    } finally { writing = false; }
  }
  process.stdout.on('error', disconnect).on('close', disconnect);
  if (request.action === 'watch') process.on('SIGINT', cancel);
  try {
    const contextId = process.env.RNBOX_CONTEXT;
    if (!contextId) throw new AppError('CONTEXT_REQUIRED');
    // An explicit SDK selector can override a missing binding. Resolve only
    // the binding and treat --target as an assertion about that live target.
    const { project } = request.selection;
    const app = await connect({ contextId, ...(project && { project }) });
    try {
      await inspectNetwork(request, app, controller.signal, json, write);
    } finally { await app.close(); }
    return interrupted ? 130 : broken ? 1 : 0;
  } catch (e) {
    if (interrupted) return 130;
    if (broken) return 1;
    const error = e instanceof AppError && /^[A-Z0-9_]{1,64}$/.test(e.code) ? e : new AppError('HOST_ERROR');
    const { code, reason, outcome } = error;
    const hint = outcome === 'unknown' ? 'Не повторяйте действие автоматически. Проверьте состояние записи.'
      : hints[code] ?? error.hint;
    if (json) await write(JSON.stringify({ ok: false, code, outcome, reason, hint })).catch(disconnect);
    else console.error(reason, hint);
    return code === 'INVALID_OPTIONS' ? 2 : 1;
  } finally {
    process.off('SIGINT', cancel);
    process.stdout.off('error', disconnect).off('close', disconnect);
  }
}
