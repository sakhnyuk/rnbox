import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { temp } from './fixture.js';

const load = createRequire(import.meta.url);
const metro = load('../../src/devtools/metro.cjs');

test('instrumented injection preserves original module code, thrown errors and refresh results', t => {
  const projectRoot = temp(t);
  for (const name of ['metro-config', 'metro-babel-transformer']) {
    const dir = join(projectRoot, 'node_modules/@react-native', name);
    mkdirSync(dir, {recursive: true});
    writeFileSync(join(dir, 'index.js'), 'exports.transform = args => args;');
  }
  const transform = (file: string, src: string) => metro.transform({
    filename: 'node_modules/' + file, src, options: {projectRoot, dev: true},
  }).src;
  const signals: string[] = [];
  const diagnostics = load('../../src/devtools/diagnostics.cjs')({
    __RNBoxBundleId: '0123456789abcdef', RN$registerExceptionListener() {},
  });
  diagnostics.connect({diagnostic: (json: string) => signals.push(JSON.parse(json).code)});
  const revisionId = 'abcdef0123456789';
  const item = {module: [5, 'untouched'], sourceURL: 'http://127.0.0.1:8081/App.bundle'};
  const context = {
    __RNBoxDiagnostics: diagnostics,
    inject(input: typeof item) {
      assert.equal(input.module, item.module);
      assert.equal(input.sourceURL, item.sourceURL + '#rnbox=' + revisionId + '00000005');
    },
    update: {revisionId, added: [], modified: [item]},
    ReactRefreshRuntime: {performReactRefresh() {
      diagnostics.commit({current: {child: {}}}, false, 2);
    }},
  };
  const inject = transform('metro-runtime/src/modules/HMRClient.js',
    'update.added.forEach(inject);\n  update.modified.forEach(inject);');
  const refresh = transform('react-native/Libraries/Core/setUpReactRefresh.js',
    'ReactRefreshRuntime.performReactRefresh();');
  runInNewContext(inject, context);
  runInNewContext(refresh, context);
  assert.deepEqual(signals, ['HMR_APPLIED', 'REACT_COMMIT']);
  const failure = Error('private');
  assert.throws(() => runInNewContext(inject, {...context, inject() { throw failure; }}), e => e === failure);
  runInNewContext(refresh, {...context});
  assert.deepEqual(signals.slice(2), ['HMR_ERROR']);
  const fallback = transform('metro-runtime/src/modules/HMRClient.js', 'inject(update.modified[0]);');
  runInNewContext(fallback, {...context, inject(input: typeof item) { assert.equal(input, item); }});
  assert.equal(signals.at(-1), 'JS_COVERAGE_INCOMPLETE');
});
