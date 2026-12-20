import { spawn } from 'node:child_process';
import type { Run } from './types.js';

export function runner(env: NodeJS.ProcessEnv, parent?: AbortSignal): Run {
  return (file, args, options = {}) => new Promise((resolve, reject) => {
    const signals = [parent, options.signal].filter((s): s is AbortSignal => !!s);
    const signal = AbortSignal.any(signals);
    signal.throwIfAborted();
    const child = spawn(file, args, {
      cwd: options.cwd, env: { ...env, ...options.env }, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '', failure = '';
    // Keep only the tail of verbose build output. Never echo spawn arguments.
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-4_194_304); });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-262144); });
    let force: NodeJS.Timeout | undefined;
    function kill(how: NodeJS.Signals) {
      if (child.pid) {
        try { process.kill(-child.pid, how); } catch { /* process group already exited */ }
      }
    }
    function stop(reason: string) {
      if (failure) return;
      failure = reason;
      kill('SIGTERM');
      force = setTimeout(() => kill('SIGKILL'), 3000);
    }
    child.stdin.on('error', () => stop('не удалось передать входные данные'));
    child.stdin.end(options.input);
    const abort = () => stop('операция отменена');
    signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => stop('таймаут'), options.timeoutMs ?? 30_000);
    child.once('error', error => { failure = (error as NodeJS.ErrnoException).code ?? 'ошибка запуска'; });
    child.once('close', (code, how) => {
      signal.removeEventListener('abort', abort);
      clearTimeout(timer);
      clearTimeout(force);
      if (force) kill('SIGKILL');
      if (!failure && code === 0) return resolve({ stdout, stderr });
      // Neither the executable path nor the output of project-controlled tools is safe to publish.
      reject(new Error(failure || how || 'код ' + code));
    });
  });
}
