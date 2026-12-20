import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { project, temp } from './fixture.js';

test('worker loads the package helper only for capable hosts and uses its returned config', async t => {
  const root = temp(t);
  const app = project(t);
  symlinkSync(new URL('../../node_modules', import.meta.url), join(root, 'node_modules'));
  const files = ['metro.config.js', 'babel.config.js', 'index.js', 'package.json'];
  const sources = () => files.map(file => readFileSync(join(app, file), 'utf8'));
  const before = sources();
  mkdirSync(join(root, 'dist/src'), { recursive: true });
  mkdirSync(join(root, 'src/devtools'), { recursive: true });
  cpSync(new URL('../src/diagnostics-js', import.meta.url), join(root, 'dist/src/diagnostics-js'), { recursive: true });
  for (const file of ['metro-worker.js', 'project.js', 'diagnostics-protocol.js']) {
    copyFileSync(new URL('../src/' + file, import.meta.url), join(root, 'dist/src', file));
  }
  writeFileSync(join(root, 'src/devtools/metro.cjs'), `
    exports.withDevTools = (config, { projectRoot }) => {
      if (config.projectRoot !== projectRoot || projectRoot !== process.cwd()) throw Error('Root mismatch');
      return {...config, transformed: true};
    };
  `);
  writeFileSync(join(app, 'node_modules/metro/index.js'), `
    exports.loadConfig = ({cwd}) => ({projectRoot:cwd});
    exports.runServer = config => ({httpServer:{
      address: () => ({port: config.transformed ? 1234 : 5678}), on() {}, close() { process.exit(); }
    }});
  `);
  for (const devTools of [true, false]) {
    const worker = fork(join(root, 'dist/src/metro-worker.js'), devTools ? ['--devtools'] : [], {
      cwd: app, execArgv: [],
    });
    const guard = setTimeout(() => worker.kill(), 5000);
    const exit = once(worker, 'exit');
    try {
      const [message] = await Promise.race([once(worker, 'message'), exit]);
      assert.deepEqual(message, { port: devTools ? 1234 : 5678 });
    } finally {
      if (worker.connected) worker.disconnect();
      await exit;
      clearTimeout(guard);
    }
  }
  assert.deepEqual(sources(), before);
});
