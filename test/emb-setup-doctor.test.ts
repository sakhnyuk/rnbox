import assert from 'node:assert/strict';
import { existsSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { doctor } from '../src/embedded-setup/doctor.js';
import { temp } from './fixture.js';

function app(t: TestContext) {
  const root = temp(t);
  const file = (path: string, text: string) => writeFileSync(join(root, path), text);
  file('package.json', JSON.stringify({ devDependencies: { rnbox: 'file:../rnbox.tgz' } }));
  const install = () => {
    mkdirSync(join(root, 'node_modules'));
    symlinkSync(resolve('.'), join(root, 'node_modules/rnbox'));
  };
  const check = (name: string) => doctor(root).checks.find(c => c.name === name)!;
  return { root, file, install, check };
}

test('a declaration, the resolved Metro entry and the wrapper are independent static checks', t => {
  const { root, file, install, check } = app(t);
  assert.equal(check('devDependency').state, 'found');
  assert.equal(check('rnbox/metro').state, 'missing');
  assert.match(check('metroConfig').hint!, /@react-native\/metro-config/);
  install();
  file('metro.config.js', "const {withRNBox} = require('rnbox/metro'); module.exports = withRNBox(final);");
  assert(doctor(root).ok);
  file('package.json', '{"dependencies":{"rnbox":"*"}}');
  assert.equal(check('devDependency').state, 'missing');
  assert.equal(check('rnbox/metro').state, 'found');
  assert(!doctor(root).ok);
});

test('Expo needs no generated native tree and dynamic config is never evaluated', t => {
  const { root, file, install, check } = app(t);
  install();
  file('package.json', '{"dependencies":{"expo":"*"},"devDependencies":{"rnbox":"*"}}');
  const trap = 'throw Error("PRIVATE")';
  file('app.config.ts', trap);
  file('babel.config.js', trap);
  assert.match(check('metroConfig').hint!, /expo\/metro-config/);
  file('metro.config.mjs', "import { withRNBox } from 'rnbox/metro'; export default withRNBox(config); " + trap);
  assert(doctor(root).ok);
  file('metro.config.cjs', trap);
  assert.equal(check('metroConfig').state, 'unknown');
  assert.doesNotMatch(JSON.stringify(doctor(root)), /PRIVATE/);
  assert(!existsSync(join(root, '.rnbox')));
});

test('linked, oversized and indirect config cannot establish static wrapper evidence', t => {
  const { root, file, check } = app(t);
  file('metro.config.js', "module.exports = require('./config')");
  assert.equal(check('metroConfig').state, 'unknown');
  file('metro.config.js', "require('rnbox/metro').withRNBox(config);" + ' '.repeat(600000));
  assert.equal(check('metroConfig').state, 'unknown');
  renameSync(join(root, 'metro.config.js'), join(root, 'other'));
  file('other', "require('rnbox/metro').withRNBox(config);");
  symlinkSync('other', join(root, 'metro.config.js'));
  assert.equal(check('metroConfig').state, 'unknown');
});

test('resolving the Metro export never executes an installed package', t => {
  const { root, file } = app(t);
  mkdirSync(join(root, 'node_modules/rnbox'), { recursive: true });
  file('node_modules/rnbox/package.json', '{"name":"rnbox","exports":{"./metro":"./metro.cjs"}}');
  const marker = join(root, 'loaded');
  file('node_modules/rnbox/metro.cjs', 'require("node:fs").writeFileSync(' + JSON.stringify(marker) + ', "unsafe")');
  file('metro.config.cjs', "module.exports = require('rnbox/metro').withRNBox(config);");
  assert(doctor(root).ok);
  assert(!existsSync(marker));
});

test('only an exported Metro wrapper is static evidence', t => {
  const { file, check } = app(t);
  const wrap = "require('rnbox/metro').withRNBox(config)";
  const load = "const {withRNBox} = require('rnbox/metro');";
  const guard = "process.env.NODE_ENV !== 'production'";
  for (const source of [
    '// module.exports = ' + wrap + '\nmodule.exports = config',
    '/* ' + wrap + ' */ module.exports = config',
    'module.exports = ' + JSON.stringify(wrap),
    'const example = `' + wrap + '`; module.exports = config',
    "const text = /withRNBox/; require('rnbox/metro'); module.exports = config",
    load + ' module.exports = config', load + ' withRNBox(config); module.exports = config',
    load + ' module.exports = withRNBox(config); module.exports = config',
    load + ' module.exports = () => withRNBox(config)',
    load + ' if (false) module.exports = withRNBox(config)',
    "const require = mock; module.exports = " + wrap,
    "import {load as require} from './other.js'; module.exports = " + wrap,
    "const {withRNBox} = require('another'); module.exports = withRNBox(config)",
    'module.exports = ' + wrap + '(',
  ]) {
    file('metro.config.js', source);
    assert.equal(check('metroConfig').state, 'unknown', source);
  }
  for (const source of [
    'module.exports = ' + wrap,
    '/* const require = mock */ module.exports = ' + wrap,
    'module.exports = config; if (' + guard + ') module.exports = ' + wrap,
    "import {createRequire} from 'node:module'; export default " + guard +
      " ? createRequire(import.meta.url)('rnbox/metro').withRNBox(config) : config",
  ]) {
    file('metro.config.js', source);
    assert.equal(check('metroConfig').state, 'found', source);
  }
});
