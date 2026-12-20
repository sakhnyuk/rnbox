import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { diagnosticFrameSchema, jsSignalSchema } from '../src/diagnostics-protocol.js';

test('Android JVM fixtures match the v1 contract and preserve both loss counters', () => {
  const root = new URL('../../', import.meta.url);
  const fixture = (name: string) => {
    const basename = 'diagnostics-' + name + '.jsonl';
    const text = readFileSync(new URL('host/android/app/src/test/resources/' + basename, root), 'utf8');
    assert.equal(text, readFileSync(new URL('examples/' + basename, root), 'utf8'));
    return text.trim().split('\n').map(line => JSON.parse(line));
  };
  const [, frame] = fixture('android');
  const log = fixture('js').find(event => event.code === 'CONSOLE_LOG');
  const diagnostic = { ...log, logDropped: 6, dropped: 2 };
  assert.deepEqual(diagnosticFrameSchema.parse({ ...frame, diagnostic }).diagnostic, diagnostic);
  assert.equal(jsSignalSchema.safeParse({ ...diagnostic, logDropped: 0 }).success, false);
  assert.equal(jsSignalSchema.safeParse({ ...diagnostic, code: 'CONSOLE_WARNING' }).success, false);
});
