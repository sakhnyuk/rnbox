import assert from 'node:assert/strict';
import test from 'node:test';
import { checkRelease, scanProduct } from './embedded-release.mjs';

const profile = {
  nativeMarkers: ['ExampleBridge', 'ExamplePair'],
  registrationMarkers: ['ExamplePackage'],
  graphMarkers: ['example/bootstrap'],
  forbidden: ['hidden-canary']
};
const bytes = Buffer.from;
const mach = Buffer.from('cffaedfe', 'hex');

function fixture(platform) {
  const expected = { run: 'fresh-case', platform };
  const samples = {};
  const startup = {};
  for (const phase of ['baseline', 'debug', 'release', 'repeat']) {
    const debug = phase === 'debug' || phase === 'repeat';
    const code = debug ? 'ExampleBridge ExamplePair' : 'Application';
    const entries = platform === 'android'
      ? [['AndroidManifest.xml', bytes('manifest')], ['classes.dex', bytes('dex\n' + code)],
        ['lib/arm64-v8a/libapp.so', bytes('\x7fELF')], ['assets/index.android.bundle', bytes('Hermes')]]
      : [['Info.plist', bytes('info')], ['App', Buffer.concat([mach, bytes(code)])], ['main.jsbundle', bytes('Hermes')]];
    if (debug) entries.pop();
    const started = 1 + Object.keys(samples).length;
    samples[phase] = { started, finished: started + 1,
      ...expected, phase, receipt: 'build-' + phase, success: true, entries,
      graph: bytes(debug ? 'main\nexample/bootstrap' : 'main'),
      registration: bytes(debug ? 'OtherPackage ExamplePackage' : 'OtherPackage')
    };
  }
  for (const mode of ['control', 'canary', 'offline']) {
    const debug = mode === 'control';
    const { entries, receipt } = samples[debug ? 'debug' : 'release'];
    const product = scanProduct(entries, { ...profile, platform, debug });
    startup[mode] = { ...expected, mode, receipt, product: product.hash, listener: mode !== 'offline',
      metro: debug, rendered: true, attempts: debug ? 1 : mode === 'offline' ? null : 0 };
  }
  return { samples, startup, check: () => checkRelease(expected, samples, startup, profile) };
}

for (const platform of ['android', 'ios']) {
  test(platform + ' compares every payload and accepts repeated Debug controls', () => {
    const { samples, check } = fixture(platform);
    samples.release.entries.reverse();
    assert.equal(check().files, samples.baseline.entries.length);
    samples.release.entries.push(['extra', bytes('unexpected')]);
    assert.throws(check, /payload differences/);
  });

  test(platform + ' rejects contamination even in identical products without printing canaries', () => {
    for (const entry of [['hidden-canary', bytes('safe')], ['file', bytes('hidden-canary', 'utf16le')],
      ['file', bytes('ExampleBridge')], ['file', bytes('example/bootstrap')]]) {
      const { samples, check } = fixture(platform);
      for (const phase of ['baseline', 'release']) samples[phase].entries.push(entry);
      assert.throws(check, error => /Release marker/.test(error.message) && !error.message.includes('hidden-canary'));
    }
  });

  test(platform + ' requires native Debug evidence and all packaged components', () => {
    const { samples, check } = fixture(platform);
    for (const phase of ['debug', 'repeat']) {
      const original = samples[phase].entries;
      samples[phase].entries = [...samples.baseline.entries, ['ExampleBridge', bytes('ExamplePair')]];
      assert.throws(check, /native Debug control/);
      samples[phase].entries = original;
    }
    const entries = samples.release.entries;
    for (let i = 0; i < entries.length; i++) {
      samples.release.entries = entries.filter((_, index) => index !== i);
      assert.throws(check, /Missing product component/);
    }
    samples.release.entries = [...entries, entries[0]];
    assert.throws(check, /Duplicate/);
  });
}

test('rejects missing, failed, replayed and mismatched builds', () => {
  for (const patch of [null, { success: false }, { run: 'old' }, { receipt: 'build-debug' },
    { phase: 'baseline' }, { platform: 'ios' }]) {
    const { samples, check } = fixture('android');
    samples.release = patch && { ...samples.release, ...patch };
    assert.throws(check, /stale build evidence/);
  }
});

test('requires chronological evidence even when build receipts are distinct', () => {
  const { samples, check } = fixture('android');
  samples.repeat.started = samples.debug.started;
  assert.throws(check, /Invalid build order/);
});

test('requires unchanged unrelated registrations and graphs with Debug controls', () => {
  for (const field of ['graph', 'registration']) {
    const { samples, check } = fixture('android');
    samples.release[field] = bytes('other');
    assert.throws(check, /Release difference/);
    samples.release[field] = samples.debug[field];
    assert.throws(check, /Release marker/);
    samples.release[field] = samples.baseline[field];
    samples.debug[field] = samples.baseline[field];
    assert.throws(check, /Missing Debug control/);
    samples.release[field] = undefined;
    samples.debug[field] = samples.repeat[field];
    assert.throws(check, /Missing/);
  }
});

test('requires a working listener and distinct online and offline Release launches', () => {
  for (const [mode, patch] of [['control', { attempts: 0 }], ['canary', { attempts: 1 }],
    ['canary', { listener: false }], ['offline', { listener: true }], ['offline', { metro: true }],
    ['offline', null], ['offline', { attempts: 1 }], ['canary', { rendered: false }], ['canary', { product: 'old' }],
    ['offline', { receipt: 'build-debug' }], ['control', { run: 'old' }]]) {
    const { startup, check } = fixture('ios');
    startup[mode] = patch && { ...startup[mode], ...patch };
    assert.throws(check, /startup evidence/);
  }
});
