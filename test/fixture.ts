import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

export function temp(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rnbox test-')));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

export function project(t: TestContext, mode = 'normal') {
  const root = temp(t);
  function file(name: string, text: string | object) {
    writeFileSync(join(root, name), typeof text === 'string' ? text : JSON.stringify(text));
  }
  const dependencies = {
    react: '19.3.0', 'react-native': '0.88.2', 'react-native-screens': '4.31.0',
    'react-native-safe-area-context': '5.11.1', '@react-native-async-storage/async-storage': '2.2.0',
    '@react-native/metro-config': '0.88.2', '@react-native/babel-preset': '0.88.2',
  };
  file('package.json', { dependencies });
  file('app.json', { name: 'Example' });
  for (const name of ['index.js', 'metro.config.js', 'babel.config.js']) file(name, '');
  for (const [name, version] of Object.entries({
    ...dependencies, '@react-native/community-cli-plugin': '0.88.2', metro: '0.87.3',
  })) {
    mkdirSync(join(root, 'node_modules', name), { recursive: true });
    file('node_modules/' + name + '/package.json', { name, version, dependencies: { metro: '^0.87.0' } });
  }
  // Exercise actual forks, IPC, loopback binding and shutdown without installing RN.
  file('node_modules/metro/index.js', `
    exports.loadConfig = ({cwd}) => ({projectRoot: cwd});
    // The reader treats the appearance of pid as a readiness signal. Publish it atomically.
    function publishPid() {
      const fs = require('node:fs');
      const pending = 'pid.' + process.pid;
      fs.writeFileSync(pending, String(process.pid));
      fs.renameSync(pending, 'pid');
    }
    exports.runServer = async (_, {host, onClose}) => {
      if ('${mode}' === 'late') {
        await new Promise(resolve => {
          process.once('SIGTERM', () => {
            // Reply after cancellation, with a new host connected in the meantime.
            const gate = setInterval(() => {
              if (!require('node:fs').existsSync('resume')) return;
              clearInterval(gate);
              resolve();
              setTimeout(() => process.exit(0), 100);
            }, 10);
          });
          publishPid();
        });
      } else publishPid();
      if ('${mode}' === 'error') throw Error('test config failed');
      if ('${mode}' === 'wait') await new Promise(() => {});
      const httpServer = require('node:http').createServer((req, res) => res.end(process.cwd()));
      await new Promise(resolve => httpServer.listen(0, host, resolve));
      httpServer.once('close', onClose);
      return { httpServer };
    };
  `);
  return root;
}
