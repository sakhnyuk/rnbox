import { fork } from 'node:child_process';
import { z } from 'zod';
import { AppError } from '@rnbox/client';
import { EMBEDDED_VERSION, start } from '@rnbox/client/embedded';
import { appHome } from '../app/registry.js';
import { exclusive, lookup, stop, type ListenerTarget } from './control.js';

export type { ListenerTarget };

const ready = z.strictObject({ processId: z.uuid(), started: z.boolean() });

export async function startListener(target: ListenerTarget): Promise<z.infer<typeof ready>> {
  const home = appHome();
  const { installationId, platform } = lookup(home, target);
  const address = start.parse({ version: EMBEDDED_VERSION, installationId, platform });
  const child = fork(new URL('./listener.js', import.meta.url), [], {
    detached: true, stdio: 'ignore', execArgv: [], env: { RNBOX_HOME: home },
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new AppError('TIMEOUT', 'unknown'));
    }, 10000);
    function failed() {
      clearTimeout(timer);
      reject(new AppError('DISCONNECTED', 'unknown'));
    }
    child.once('error', failed);
    child.once('exit', failed);
    child.once('message', message => {
      clearTimeout(timer);
      child.unref();
      const result = ready.safeParse(message);
      if (result.success) return resolve(result.data);
      const error = z.strictObject({ code: z.string().regex(/^[A-Z_]{1,48}$/) }).safeParse(message);
      reject(new AppError(error.success ? error.data.code : 'HOST_ERROR'));
    });
    child.send(address);
  });
}

export function stopListener(target: ListenerTarget, expectedProcessId?: string): Promise<{ stopped: boolean }> {
  return exclusive(target, (item, path) => stop(item, path, expectedProcessId));
}

export function withListenerStopped<T>(target: ListenerTarget, callback: () => Promise<T> | T): Promise<T> {
  return exclusive(target, async (item, path) => {
    await stop(item, path);
    return callback();
  });
}
