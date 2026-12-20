import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { reporter } from '../src/diagnostics-js/reporter.js';
import { type MetroReporter, type MetroSignal } from '../src/diagnostics-protocol.js';
import { MetroPool } from '../src/metro.js';
import { relayProject } from '../src/project.js';
import { project } from './fixture.js';

test('shared worker sends bounded diagnostics before ready and once per worker, including unexpected exit', async t => {
  const root = project(t);
  writeFileSync(join(root, 'node_modules/metro/index.js'), `
    exports.loadConfig = ({cwd}) => ({projectRoot: cwd});
    exports.runServer = async ({reporter}) => {
      reporter.update({type:'bundle_build_failed', buildID:'1'});
      reporter.update({type:'bundling_error', error:{type:'TransformError', filename:'src/App.tsx',
        lineNumber:4, column:0, snippet:'private', stack:'private', message:'private'}});
      process.send({diagnostic:{source:'metro', code:'METRO_EXIT', stage:'bundle', message:'private'}});
      return {httpServer:{address:()=>({port:1234}), on(){}, close(){process.exit()}}};
    };
  `);
  const events: Parameters<MetroReporter>[0][] = [];
  const exit = Promise.withResolvers<void>();
  const pool = new MetroPool(false, input => {
    events.push(input);
    if (input.event.code === 'METRO_EXIT') exit.resolve();
  });
  const a = pool.acquire(relayProject(root)), b = pool.acquire(relayProject(root));
  t.after(async () => { await a.release(); await b.release(); });
  await Promise.all([a.ready, b.ready]);
  assert.equal(a.workerId, b.workerId);
  assert.deepEqual(events, [{workerId: a.workerId, event: {source: 'babel', stage: 'transform',
    code: 'BABEL_TRANSFORM', frames: [{file: 'src/App.tsx', line: 4, column: 1}]}}]);
  await a.release();
  process.kill(b.pid, 'SIGTERM');
  await exit.promise;
  await b.release();
  assert.deepEqual(events.map(e => e.event.code), ['BABEL_TRANSFORM', 'METRO_EXIT']);
});

test('config failures omit raw text and expected shutdown is silent', async t => {
  const root = project(t);
  const events: MetroSignal[] = [];
  const pool = new MetroPool(false, ({event}) => events.push(event));
  const normal = pool.acquire(relayProject(root));
  await normal.ready;
  await normal.release();
  assert.deepEqual(events.map(e => e.code), []);
  writeFileSync(join(root, 'node_modules/metro/index.js'), "exports.loadConfig = () => { throw Error('private'); };");
  const broken = pool.acquire(relayProject(root));
  await assert.rejects(broken.ready, {message: 'METRO_CONFIG'});
  await broken.release();
  assert.deepEqual(events.map(e => e.code), ['METRO_CONFIG']);
});

test('reporter preserves app reporter and excludes client logs, unsafe paths and unrelated successes', () => {
  const calls: unknown[] = [], events: MetroSignal[] = [];
  const original = {update(event: unknown) { assert.equal(this, original); calls.push(event); }};
  const {update} = reporter('/app', original, event => events.push(event));
  update({type: 'client_log', data: ['private']});
  for (const filename of ['../../private.js', '/app/node_modules/x/index.js', '/app/token.js', 'index.ts?private']) {
    update({type: 'bundling_error', error: {type: 'TransformError', filename, lineNumber: 1}});
  }
  update({type: 'bundling_error', error: {type: 'UnableToResolveError', targetModuleName: 'private'}});
  for (const bundleType of ['map', 'bundle']) {
    update({type: 'bundle_build_started', bundleDetails: {bundleType, entryFile: '/app/index.js'}, buildID: 'a'});
    update({type: 'bundle_build_done', buildID: 'a'});
  }
  assert.equal(calls.length, 10);
  assert.deepEqual(events.map(e => e.code), [...Array(4).fill('BABEL_TRANSFORM'), 'MODULE_RESOLUTION', 'METRO_BUILD_OK']);
  assert.doesNotMatch(JSON.stringify(events), /frames|private/);
});

test('Metro initialize_failed rejects startup even if runServer returns an HTTP server', async t => {
  const root = project(t);
  writeFileSync(join(root, 'node_modules/metro/index.js'), `
    exports.loadConfig = ({cwd}) => ({projectRoot: cwd});
    exports.runServer = async ({reporter}) => {
      reporter.update({type: 'initialize_failed', error: Error('private')});
      return {httpServer:{address:()=>({port:1234}), on(){}, close(){process.exit()}}};
    };
  `);
  const events: MetroSignal[] = [];
  const lease = new MetroPool(false, ({event}) => events.push(event)).acquire(relayProject(root));
  t.after(() => lease.release());
  await assert.rejects(lease.ready, {message: 'METRO_START'});
  await lease.release();
  assert.deepEqual(events, [{source: 'metro', stage: 'bundle', code: 'METRO_START'}]);
});

test('maps cannot be delivered across leases after release or outside the source schema', async t => {
  const root = project(t);
  writeFileSync(join(root, 'node_modules/metro/index.js'), `
    exports.loadConfig = ({cwd}) => ({projectRoot: cwd});
    exports.runServer = async () => {
      process.prependListener('message', ({symbolicate, event}) => {
        process.send({symbolicated: symbolicate, frames: [{
          file: event.frames[0].line === 2 ? '../private' : 'App.tsx', line: 42
        }]});
      });
      return {httpServer:{address:()=>({port:1234}), on(){}, close(){process.exit()}}};
    };
  `);
  const pool = new MetroPool();
  const a = pool.acquire(relayProject(root)), b = pool.acquire(relayProject(root));
  t.after(async () => { await a.release(); await b.release(); });
  await Promise.all([a.ready, b.ready]);
  const input = (line: number) => ({source: 'js' as const, code: 'JS_EXCEPTION' as const, stage: 'runtime' as const,
    bundleId: '0123456789abcdef', frames: [{line, column: 0}]});
  const pending = a.symbolicate!(input(1));
  await a.release();
  assert.deepEqual(await pending, []);
  assert.deepEqual(await b.symbolicate!(input(2)), []);
  assert.deepEqual(await b.symbolicate!(input(1)), [{file: 'App.tsx', line: 42}]);
});
