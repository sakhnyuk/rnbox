import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { temp } from './fixture.js';

const android = 'android/src/debug/java/dev/rnbox/embedded/';
const activation = [
  'RNBoxEmbedded.podspec', 'ios/Package.swift', 'ios/RNBoxEmbedded.mm',
  ...['Channel', 'Commands', 'Extensions', 'Ownership', 'Press', 'Session', 'Surface', 'Wire']
    .map(name => 'ios/RNBox' + name + '.inc'),
  'android/build.gradle', 'android/press.gradle', 'android/src/main/AndroidManifest.xml',
  'android/src/debug/cpp/RNBoxPress.cpp',
  ...['Channel', 'Metro', 'RNBoxEmbedded', 'RNBoxPackage', 'RNBoxTrace', 'Views', 'Wire']
    .map(name => android + name + '.kt'),
  ...['Metrics', 'Network', 'Press'].map(name => android + 'RNBox' + name + '.java'),
  ...['bootstrap', 'handlers', 'locations', 'map', 'transform', 'worker']
    .map(name => 'src/devtools/embedded-' + name + '.cjs'),
];

const rootFiles = ['metro.cjs', 'react-native.config.js', 'src/devtools/dispatcher.cjs', ...activation];
const clientFiles = ['session', 'session-probe', 'session-channel', 'network-local', 'network-local-client']
  .flatMap(name => ['dist/' + name + '.js', 'dist/' + name + '.d.ts']);

test('archives ship Debug adapters, session APIs and a standalone CommonJS Metro entry under an ESM root', t => {
  const root = resolve(import.meta.dirname, '../..');
  const project = temp(t);
  const modules = join(project, 'node_modules');
  const env = { ...process.env, NODE_PATH: '', RNBOX_HOME: temp(t), RNBOX_NO_UPDATE_CHECK: '1' };
  const archives = [root, join(root, 'packages/client')].map(cwd => {
    const [pkg] = JSON.parse(execFileSync('npm', [
      'pack', '--offline', '--json', '--ignore-scripts', '--pack-destination', project,
    ], { cwd, env, encoding: 'utf8' }));
    const files = new Set<string>(pkg.files.map((item: { path: string }) => item.path));
    if (pkg.name === 'rnbox') {
      const inputs = [...files].filter(path => /^(ios\/|android\/|src\/devtools\/embedded-)|\.podspec$/.test(path));
      assert.deepEqual(inputs.sort(), [...activation].sort());
    }
    for (const path of pkg.name === 'rnbox' ? rootFiles : clientFiles) assert(files.has(path), path);
    t.diagnostic(pkg.name + ' archive bytes ' + pkg.size);
    return join(project, pkg.filename);
  });
  writeFileSync(join(project, 'package.json'), '{"private":true,"type":"module"}');
  execFileSync('npm', ['install', '--offline', '--no-audit', '--no-fund', '--ignore-scripts', ...archives],
    { cwd: project, env, stdio: 'pipe' });
  const run = (type: string, script: string) =>
    execFileSync(process.execPath, ['--input-type=' + type, '-e', script], { cwd: project, env, stdio: 'pipe' });
  const pkg = join(modules, 'rnbox');
  const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
  assert.equal(manifest.type, 'module');
  assert.equal(manifest.swiftpmConfig.name, 'RNBoxEmbedded');
  const extracted = temp(t);
  execFileSync('tar', ['-xzf', archives[0]!, '-C', extracted]);
  for (const file of rootFiles) {
    const packed = readFileSync(join(extracted, 'package', file));
    assert.deepEqual(packed, readFileSync(join(root, file)), file);
    assert.deepEqual(readFileSync(join(pkg, file)), packed, file);
  }
  run('module', `
    import assert from 'node:assert/strict';
    import { Client, connect } from 'rnbox';
    import { SESSION_VERSION, hostMessage } from '@rnbox/client/session';
    assert.equal(SESSION_VERSION, 7);
    for (const fn of [Client, connect, hostMessage.parse]) assert.equal(typeof fn, 'function');
  `);
  // These files are removed only from the disposable installation. The Metro config
  // must load even when none of the Node CLI or client code can run.
  rmSync(join(pkg, 'dist'), { recursive: true });
  rmSync(join(modules, '@rnbox/client'), { recursive: true });
  run('commonjs', `
    const assert = require('node:assert/strict');
    const { withRNBox } = require('rnbox/metro');
    assert.equal(typeof withRNBox, 'function');
    const root = require('node:path').dirname(require.resolve('rnbox/package.json'));
    const config = require(root + '/react-native.config.js');
    assert.equal(config.dependency, config.default.dependency);
    assert.deepEqual(config.dependency.platforms, {
      ios: { configurations: ['Debug'] }, android: { buildTypes: ['debug'] },
    });
  `);
  run('module', `
    import assert from 'node:assert/strict';
    import { withRNBox } from 'rnbox/metro';
    import config, { dependency } from './node_modules/rnbox/react-native.config.js';
    assert.equal(config.dependency, dependency);
    assert.deepEqual(dependency.platforms, {
      ios: { configurations: ['Debug'] }, android: { buildTypes: ['debug'] },
    });
    assert.equal(typeof withRNBox, 'function');
  `);
});
