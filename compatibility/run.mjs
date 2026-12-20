import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { builds, json, ordinary, projects, select } from './contract.mjs';
import { disposable } from './refresh.mjs';
import { check, failure, Sessions } from './sessions.mjs';
import { probe } from './scenario.mjs';
import { markdown, matrix } from './report.mjs';

const string = { type: 'string' };

function inputs() {
  const { values } = parseArgs({ options: {
    contract: string, platform: string, profile: string, home: string, out: string,
    project: { ...string, multiple: true }, case: string, 'hmr-copy': string,
    baseline: string, cold: string, warm: string, 'timeout-ms': string, offline: { type: 'boolean' },
  } });
  for (const key of ['contract', 'platform', 'profile', 'out']) check(values[key], 'MISSING_OPTION', { key });
  const spec = select(json(values.contract), values.profile, values.platform);
  const timeoutMs = Number(values['timeout-ms'] ?? 600_000);
  check(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2_147_000_000, 'INVALID_TIMEOUT');
  const cases = spec.cases.filter(item => !values.case || item.id === values.case);
  check(cases.length, 'UNKNOWN_CASE');
  const baseline = values.baseline && ordinary(json(values.baseline), spec);
  check(!values.warm || values.cold, 'EXPECTED_BUILD_PAIR');
  const build = values.cold && builds(json(values.cold), values.warm && json(values.warm), spec);
  const out = join(realpathSync(dirname(resolve(values.out))), basename(resolve(values.out)));
  if (values.offline) {
    check(!values.home && !values.project && !values['hmr-copy'] && !values.case, 'INVALID_OFFLINE_OPTIONS');
    return { spec, baseline, build, out };
  }
  check(values.home && values.project, 'EXPECTED_HOME_AND_PROJECTS');
  check(!build?.issue, 'USE_OFFLINE_FOR_BUILD_FAILURE');
  const home = realpathSync(values.home);
  const roots = projects(values.project, spec);
  check(!roots.some(root => out.startsWith(root + sep) || home === root || home.startsWith(root + sep)),
    'OUTPUT_IN_PROJECT');
  const refresh = values['hmr-copy'] && disposable(values['hmr-copy'], roots[0], spec.profile);
  return { spec, baseline, build, out, cases, timeoutMs, roots, home, refresh };
}

async function run(options) {
  const { spec, out, baseline, build, roots, cases, home, timeoutMs } = options;
  mkdirSync(out, { mode: 0o700 });
  const report = { schemaVersion: 1, spec, build, baseline, probes: [], sessions: roots?.length ?? 0 };
  const cancel = new AbortController();
  const stop = () => cancel.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    if (roots) {
      const { Client } = await import('../dist/src/client.js');
      const api = new Sessions(new Client(home), timeoutMs, cancel.signal);
      report.host = await api.attach(spec, roots, build);
      for (const scenario of cases) {
        api.budget();
        const result = await probe(api, options, scenario);
        report.probes.push(result);
        console.error(scenario.id, result.stage, result.error?.code ?? '', result.elapsedMs + 'ms');
        if (result.cleanup.length || (result.error && result.stage === 'hmr')) break;
      }
    }
  } catch (error) {
    report.error = failure(error);
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  const data = matrix(report);
  const save = (name, content) => writeFileSync(join(out, name), content, { mode: 0o600, flag: 'wx' });
  save('run.json', JSON.stringify(report, null, 2) + '\n');
  save('matrix.json', JSON.stringify(data, null, 2) + '\n');
  save('report.md', markdown(data));
  console.log(JSON.stringify(data));
  if (build?.issue || report.error || data.rows.some(r => r.rnbox === 'failed' || r.status === 'incompatible' ||
    r.ordinary === 'failed') || [baseline?.launch, baseline?.build.clean, baseline?.build.cache].includes('failed')) {
    process.exitCode = 1;
  }
}

try {
  await run(inputs());
} catch (error) {
  const detail = error.details ?? (error.name === 'ZodError'
    ? { code: 'BAD_SCHEMA', fields: error.issues.map(issue => issue.path) }
    : { code: error.code ?? 'INVALID_INPUT', ...(!error.code && !(error instanceof SyntaxError) && { message: error.message }) });
  console.error(JSON.stringify(detail));
  process.exitCode = 2;
}
