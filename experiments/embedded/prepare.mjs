import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, constants } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';

const app = resolve(process.argv[2]);
assert(!existsSync(resolve(app, '.git')), 'Use a disposable git archive, not a checkout');
assert(!existsSync(resolve(app, '../connection.json')), 'Use a fresh directory');
const serverToken = randomBytes(32).toString('hex');
const port = Number(process.argv[3]);
assert(Number.isInteger(port) && port > 1023 && port < 65536, 'Expected Relay copy and port');
const token = randomBytes(32).toString('hex');
const application = 'android/app/src/main/java/com/relaytasks/MainApplication.kt';
const edits = [
  [application, '// add(MyReactNativePackage())', `if (BuildConfig.DEBUG) {
                val probe = Class.forName("com.relaytasks.ProbePackage")
                add(probe.getDeclaredConstructor().newInstance() as com.facebook.react.ReactPackage)
              }`],
  ['metro.config.js', 'module.exports = mergeConfig(getDefaultConfig(__dirname), config);',
    `module.exports = require(${JSON.stringify(fileURLToPath(new URL('../../src/devtools/metro.cjs', import.meta.url)))}).withDevTools(mergeConfig(getDefaultConfig(__dirname), config), {projectRoot: __dirname});`],
  ['index.js', 'AppRegistry.registerComponent(appName, () => App);',
    "AppRegistry.registerComponent(appName, () => App);\nif (__DEV__ && require('react-native').Platform.OS === 'android') require('./probe');"],
].map(([file, before, after]) => {
  const path = resolve(app, file);
  const source = readFileSync(path, 'utf8');
  assert.equal(source.split(before).length, 2, file);
  return [path, source.replace(before, after)];
});
mkdirSync(resolve(app, 'android/app/src/debug/java'), {recursive: true});
for (const [file, dest] of [['Probe.kt', 'android/app/src/debug/java/Probe.kt'], ['probe.js', 'probe.js']]) {
  copyFileSync(new URL(file, import.meta.url), resolve(app, dest), constants.COPYFILE_EXCL);
}
for (const [file, source] of edits) writeFileSync(file, source);

writeFileSync(resolve(app, 'android/app/src/debug/java/Connection.kt'),
  `package com.relaytasks\ninternal const val PROBE_TOKEN = "${token}"\ninternal const val SERVER_TOKEN = "${serverToken}"\ninternal const val PROBE_PORT = ${port}\n`,
  { mode: 0o600, flag: 'wx' });
writeFileSync(resolve(app, '../connection.json'), JSON.stringify({port, token, serverToken}), {mode: 0o600, flag: 'wx'});
