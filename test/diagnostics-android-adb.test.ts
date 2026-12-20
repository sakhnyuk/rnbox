import assert from 'node:assert/strict';
import { mockAdb } from './diagnostics-android-fixture.js';
import { test } from 'node:test';
import { emulatorAbi, listDevices, selectDevice } from '../src/adb.js';

test('adb FAIL does not expose its payload', async t => {
  const port = await mockAdb(t, (_, socket) => socket.end('FAIL0006secret'));
  await assert.rejects(listDevices(port), (error: Error) => !error.message.includes('secret'));
});

test('device selection does not echo arbitrary serials and state values', () => {
  assert.throws(() => selectDevice([{ serial: 'secret', state: 'offline' }], 'requested-secret'),
    (error: Error) => !error.message.includes('secret'));
});

test('rejects malformed, ambiguous and incomplete adb lists', async t => {
  for (const data of ['OKAY0009a\tdevice', 'OKAY000ba\tdevice\tx\n', 'OKAY0012a\tdevice\na\tdevice\n']) {
    const port = await mockAdb(t, (_, socket) => socket.end(data));
    await assert.rejects(listDevices(port));
  }
});

test('ABI uses only the chosen transport on the existing server', async t => {
  const seen: string[] = [];
  const port = await mockAdb(t, (request, socket) => {
    seen.push(request);
    if (seen.length === 1) socket.write('OKAY');
    else { socket.write('OK'); setImmediate(() => socket.end('AYarm64-v8a\r\n')); }
  });
  const options = { env: { ANDROID_ADB_SERVER_PORT: String(port) } };
  assert.equal(await emulatorAbi('emulator-5554', options), 'arm64-v8a');
  await assert.rejects(emulatorAbi('emulator-5554:shell', options));
  assert.deepEqual(seen, ['host:transport:emulator-5554', 'shell:getprop ro.product.cpu.abi']);
});

test('aborting a stalled probe closes the local socket', async t => {
  const abort = new AbortController();
  const port = await mockAdb(t, () => abort.abort());
  await assert.rejects(listDevices(port, { signal: abort.signal }), { name: 'AbortError' });
});
