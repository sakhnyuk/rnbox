import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { finish, readCache, reserve, type Location } from './cache.js';
import { evaluateUpdates, type ReleaseSnapshot, type UpdateInput } from './evaluate.js';
import { source } from './source.js';

function launch(location: Location, id: string) {
  const { home, source } = location;
  function failed() {
    try { finish(location, id, Date.now()); } catch { /* The lease expires independently. */ }
  }
  try {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./worker.js', import.meta.url))], {
      cwd: home, detached: true, stdio: 'ignore',
      env: { RNBOX_HOME: home, RNBOX_UPDATE_SOURCE: source.address,
        RNBOX_UPDATE_CHANNEL: source.channel, RNBOX_UPDATE_ID: id },
    });
    child.once('error', failed);
    child.unref();
  } catch { failed(); }
}

function snapshot(schedule: boolean): ReleaseSnapshot {
  try {
    const config = source(process.env);
    if (typeof config === 'string') return { state: config };
    const home = resolve(process.env.RNBOX_HOME ?? join(homedir(), '.rnbox'));
    const location = { home, source: config };
    if (!schedule) return readCache(location).snapshot;
    const work = reserve(location);
    if (work.id) launch(location, work.id);
    return work.snapshot;
  } catch { return { state: 'unknown' }; }
}

export function readUpdates(input: UpdateInput) {
  return evaluateUpdates(input, snapshot(false));
}

export function scheduleUpdates(input: UpdateInput) {
  return evaluateUpdates(input, snapshot(true));
}

export async function checkUpdates(input: UpdateInput) {
  const end = performance.now() + 3500;
  let data = snapshot(true);
  while (data.state === 'pending' && performance.now() < end) {
    await delay(50);
    data = snapshot(false);
  }
  return evaluateUpdates(input, data);
}
