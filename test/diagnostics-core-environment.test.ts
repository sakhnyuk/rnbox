import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { androidAdapter } from '../src/build/android.js';
import { DiagnosticError, issueFor } from '../src/build/diagnostics.js';
import { runner } from '../src/build/run.js';
import { buildProject, platformDoctor } from '../src/build/service.js';
import type { PlatformAdapter } from '../src/build/types.js';
import { temp } from './fixture.js';

test('managed start checks the requested device before project IO, fingerprint and build', async t => {
  const project = join(temp(t), 'missing');
  const calls: string[] = [];
  const issue = issueFor('android', 'device', 'DEVICE_OFFLINE', 'Эмулятор недоступен', 'Проверьте adb.', true);
  const adapter: PlatformAdapter = {
    ...androidAdapter,
    async preflight(_, requested) {
      calls.push('probe ' + requested);
      return [{ name: 'device', ok: false, reason: issue.reason, issue }];
    },
    async fingerprint() { calls.push('fingerprint'); throw Error(); },
    async build() { calls.push('build'); throw Error(); },
  };
  await assert.rejects(buildProject(project, adapter, true, 'emulator-5554'),
    error => error instanceof DiagnosticError && error.issue.code === 'DEVICE_OFFLINE');
  assert.deepEqual(calls, ['probe emulator-5554']);
  const report = await platformDoctor(project, adapter, 'emulator-5554');
  assert.deepEqual(report.checks.filter(c => !c.ok).map(c => c.name), ['project', 'device']);
  assert.deepEqual(calls, ['probe emulator-5554', 'probe emulator-5554']);
  await assert.rejects(buildProject(project, adapter, false));
  assert.equal(calls.length, 2);
});

test('tool failures never echo stdout, stderr or arguments', async () => {
  await assert.rejects(runner(process.env)(process.execPath, ['-e', 'throw Error("secret-token")']),
    (error: Error) => !String(error).includes('secret-token'));
});
