import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { issueFor } from '../src/build/diagnostics.js';
import { selectHost } from '../src/build/hosts.js';
import { runner } from '../src/build/run.js';
import { temp } from './fixture.js';

const unsupported = { ok: false as const, issue: issueFor('android', 'project', 'PROJECT_INCOMPATIBLE',
  'Требуется нативный код приложения', 'Используйте Injected.') };
const supported = { ok: true as const };

test('auto prefers managed and only selects injected on confirmed structural incompatibility', () => {
  const both = { managed: supported, injected: supported };
  assert.equal(selectHost('auto', both).selected, 'managed');
  assert.equal(selectHost('injected', both).selected, 'injected');
  const native = { managed: unsupported, injected: supported };
  assert.equal(selectHost('auto', native).selected, 'injected');
  assert.equal(selectHost('managed', native).selected, null);
  assert.equal(selectHost('injected', { managed: supported, injected: unsupported }).selected, null);
  assert.equal(selectHost('auto', { managed: unsupported, injected: unsupported }).selected, null);
  for (const code of ['VERSION_MISMATCH', 'PROJECT_INVALID', 'TOOL_FAILED'] as const) {
    const issue = { ...unsupported.issue, code };
    assert.equal(selectHost('auto', { managed: { ok: false, issue }, injected: supported }).selected, null);
  }
});

test('runner sends input only on stdin and keeps child output out of errors', async () => {
  const run = runner({});
  const script = `
    const value = require('node:fs').readFileSync(0, 'utf8');
    if (!value || process.argv.includes(value) || Object.values(process.env).includes(value)) process.exit(1);
    console.log(value.length);
  `;
  const input = 'private-test-value';
  const options = { input, sensitive: true };
  const result = await run(process.execPath, ['-e', script], options);
  assert.equal(result.stdout.trim(), String(input.length));
  await assert.rejects(run(process.execPath, ['-e', script + 'console.error(value); process.exit(1)'], options),
    error => error instanceof Error && !String(error).includes(input));
});

test('platform CLI returns machine-readable host refusals and keeps manual commands separate', t => {
  const root = temp(t);
  function cli(...args: string[]) {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, '../../bin/rnbox'), ...args, '--json'],
      { cwd: root, encoding: 'utf8', env: { PATH: '', JAVA_HOME: root, RNBOX_HOME: root } });
    assert.equal(result.stdout.trim().split('\n').length, 1);
    return { status: result.status, report: JSON.parse(result.stdout) };
  }
  for (const op of ['doctor', 'build']) {
    const { status, report } = cli(op, '--platform', 'android', '--host', 'injected');
    assert.equal(status, 1);
    assert.equal(report.host.requested, 'injected');
    assert.equal(report.host.selected, null);
    assert.equal(report.host.reason, 'invalid-project');
    assert.equal(report.host.candidates.injected.issue.code, 'PROJECT_INVALID');
  }
  for (const args of [['start'], ['doctor'], ['session', 'list'], ['build', '--platform', 'ios']]) {
    assert.equal(cli(...args, '--host', args[0] === 'build' ? 'bad' : 'managed').status, 2);
  }
});
