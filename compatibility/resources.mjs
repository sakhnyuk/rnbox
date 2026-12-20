import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Client } from '../dist/src/client.js';
import { json } from './contract.mjs';
import { destination } from './hosts/fixtures.mjs';
import { check, failure } from './sessions.mjs';
import { copies, generate } from './resources/fixtures.mjs';
import { origin } from './resources/http.mjs';
import { live } from './resources/live.mjs';
import { identify, resume } from './resources/run.mjs';

const string = { type: 'string' };
const commands = {
  prepare: { source: string, case: string, count: string },
  run: { platform: string, host: string, home: string, start: string, copies: string, 'timeout-ms': string,
    seed: { type: 'boolean' }, previous: string },
};

async function main() {
  const [command, ...args] = process.argv.slice(2);
  check(Object.hasOwn(commands, command), 'EXPECTED_PREPARE_OR_RUN');
  const { values } = parseArgs({ args, options: { ...commands[command], out: string } });
  check(values.out, 'EXPECTED_OUT');
  if (command === 'prepare') {
    console.log(generate(values.source, values.out, values.case, Number(values.count ?? 3)));
    return;
  }
  const data = copies(values.copies);
  const home = realpathSync(values.home);
  const out = destination(values.out, [data.root, home]);
  const timeoutMs = Number(values['timeout-ms'] ?? 600_000);
  check(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2_147_000_000, 'INVALID_TIMEOUT');
  const identity = identify(data, json(values.start), values.platform, values.host);
  check(!(values.seed && values.previous), 'CONFLICTING_PHASES');
  const previous = values.previous && resume(identity, json(values.previous));
  mkdirSync(out, { mode: 0o700 });
  const cancel = new AbortController();
  const stop = () => cancel.abort();
  const http = await origin(data.nonce, previous?.port);
  if (previous) http.counters.hits = previous.hits;
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const report = await live(new Client(home), { identity, http, roots: data.roots, timeoutMs,
      seed: values.seed, previous }, cancel.signal);
    if (previous) {
      report.previousHostRunId = previous.hostRunId;
      report.limits.push('process-restart-needs-external-evidence');
    }
    try {
      copies(data.root);
    } catch {
      report.failed = true;
      report.inputsChanged = true;
    }
    writeFileSync(join(out, 'run.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    console.log(JSON.stringify({ stage: report.stage, failed: report.failed, error: report.error, probes: report.probes }));
    if (report.failed) process.exitCode = 1;
  } finally {
    http.close();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

try {
  await main();
} catch (error) {
  console.error(JSON.stringify(failure(error)));
  process.exitCode = 2;
}
