import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';

export function expoFixture(t: TestContext, sdk: 58 | 59 = 59) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rnbox-expo-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = (name: string, text: string) => {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  };
  const read = (name: string) => readFileSync(join(root, name), 'utf8');
  const dependencies = { expo: sdk + '.0.7', 'expo-dev-client': sdk + '.0.4', 'expo-router': sdk + '.0.1',
    'react-native': sdk === 58 ? '0.88.2' : '0.89.1', react: '19.3.0' };
  const app = { expo: { name: 'Example', slug: 'example', ios: { bundleIdentifier: 'org.example.app', useCocoaPods: sdk === 58 },
    android: { package: 'org.example.app' }, plugins: ['expo-router', ['custom', { argument: '],}' }], 'expo-dev-client'] } };
  file('package.json', JSON.stringify({ main: 'expo-router/entry', dependencies }));
  file('app.json', JSON.stringify(app, null, 2));
  for (const [name, version] of Object.entries({ ...dependencies, 'babel-preset-expo': sdk + '.0.3',
    '@expo/metro-config': sdk + '.0.4', '@expo/metro': '58.1.1', metro: '0.88.2' })) {
    file('node_modules/' + name + '/package.json', JSON.stringify({ name, version }));
  }
  file('node_modules/expo-router/entry.js', "import 'expo-router/entry-classic';\n");
  file('node_modules/expo/metro-config.js', "throw Error('must not execute')");
  file('node_modules/@expo/metro-config/babel-transformer.js',
    'exports.transform = args => args; exports.getCacheKey = () => "stock";');
  return { root, file, read, app, dependencies };
}
