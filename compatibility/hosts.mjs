import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { Client } from '../dist/src/client.js';
import { builds, json, select } from './contract.mjs';
import { check, failure } from './sessions.mjs';
import { analyze } from './hosts/evidence.mjs';
import { destination, prepare, projects } from './hosts/fixtures.mjs';
import { live } from './hosts/live.mjs';
import { markdown, matrix } from './hosts/report.mjs';

const string = { type: 'string' };
const multiple = { ...string, multiple: true };
const flag = { type: 'boolean' };
const commands = {
  prepare: { source: string, case: string, main: flag, copy: flag },
  record: { case: string, platform: string, host: string, evidence: string, home: string, project: multiple,
    contract: string, pause: flag, 'timeout-ms': string },
  matrix: { run: multiple, observations: string },
};

function save(dir, name, data) {
  writeFileSync(join(dir, name), typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n',
    { mode: 0o600, flag: 'wx' });
}

async function record(args, profile) {
  const inputs = realpathSync(args.evidence);
  const files = {};
  for (const step of ['doctor', 'cold', 'warm', 'start']) {
    const path = join(inputs, step + '.json');
    if (existsSync(path)) files[step] = json(path);
  }
  const row = analyze({ platform: args.platform, requested: args.host, profile }, files);
  const paths = args.project ?? [];
  const protectedDirs = [inputs, ...paths.map(path => realpathSync(path))];
  check(args.home || (!paths.length && !args.pause && !args.contract && !args['timeout-ms']), 'EXPECTED_HOME');
  const out = destination(args.out, protectedDirs);
  if (args.home) {
    check(row.stages.start, 'EXPECTED_START');
    const home = realpathSync(args.home);
    const copies = projects(paths, profile);
    const { roots, versions, hash, main } = copies;
    check(realpathSync(files.doctor.project) === roots[0] &&
      roots.every(root => home !== root && !home.startsWith(root + '/')), 'WRONG_PROJECT');
    check(Object.entries(row.modules).every(([name, version]) => !versions[name] || versions[name] === version),
      'MODULE_VERSION');
    Object.assign(row, { versions, hash, main });
    let spec;
    if (profile === 'minimal' || profile === 'full') {
      spec = select(json(args.contract), profile, row.platform);
      builds(files.cold, files.warm, spec);
      check(Object.entries(spec.versions).every(([name, version]) => versions[name] === version), 'CONTRACT_VERSION');
    }
    const timeoutMs = Number(args['timeout-ms'] ?? 900_000);
    check(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2_147_000_000, 'INVALID_TIMEOUT');
    check(!args.pause || (process.stdin.isTTY && profile === 'relay'), 'PAUSE_REQUIRES_RELAY_TTY');
    mkdirSync(out, { mode: 0o700 });
    const cancel = new AbortController();
    const stop = () => cancel.abort();
    const terminal = args.pause ? createInterface({ input: process.stdin, output: process.stderr }) : undefined;
    terminal?.on('SIGINT', stop);
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(timeoutMs - Math.min(15_000, timeoutMs / 5))]);
    const checkpoint = async phase => {
      if (terminal) await terminal.question(phase + ' · Record memory usage and press Enter\n', { signal });
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      row.live = await live(new Client(home), row, { ...copies, profile, out, spec, timeoutMs, checkpoint }, signal);
    } finally {
      terminal?.close();
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  } else mkdirSync(out, { mode: 0o700 });
  save(out, 'run.json', row);
  return matrix([row]);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  check(Object.hasOwn(commands, command), 'EXPECTED_PREPARE_RECORD_OR_MATRIX');
  const { values } = parseArgs({ args, options: { ...commands[command], out: string } });
  check(values.out, 'EXPECTED_OUT');
  const profile = values.case;
  if (command === 'prepare') {
    console.log(prepare({ ...values, profile }));
    return;
  }
  let data;
  if (command === 'record') data = await record(values, profile);
  else {
    data = matrix((values.run ?? []).map(json), values.observations ? json(values.observations) : []);
    for (const row of data.rows) {
      for (const { evidence } of row.runs) {
        for (const name of ['ordinary', 'release', 'plugin']) {
          if (!evidence?.[name]) continue;
          const file = lstatSync(join(dirname(values.observations), evidence[name]));
          check(file.isFile() && file.size > 0, 'EMPTY_EXTERNAL_EVIDENCE');
        }
      }
    }
    mkdirSync(values.out, { mode: 0o700 });
    save(values.out, 'matrix.json', data);
    save(values.out, 'report.md', markdown(data));
  }
  console.log(JSON.stringify(data.rows.filter(row => row.runs.length).map(({ profile, platform, requested, status }) =>
    ({ profile, platform, requested, status }))));
  if (data.failed) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  console.error(JSON.stringify(failure(error)));
  process.exitCode = 2;
}
