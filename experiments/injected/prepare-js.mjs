// Extract only pinned Relay sources. Install dependencies separately in each output.
import {control} from './android/prepare.mjs';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

const [source, output, variant] = process.argv.slice(2);
assert(source && output, 'Usage: node prepare-js.mjs RELAY NEW_DIRECTORY [--control]');
const revision = 'e954cb9059af9c512f0d23f438701953fe2fc54f';
assert(!variant || variant === '--control');
if (variant) {
  control(source, output);
  execFileSync('ruby', ['-r', join(import.meta.dirname, 'ios/relay.rb'), '-e',
    'Relay.control(Pathname(ARGV.fetch(0)))', join(output, 'ios')]);
} else {
  const files = execFileSync('git', ['-C', source, 'archive', revision, 'src', 'App.tsx', 'index.js',
    'app.json', 'package.json', 'package-lock.json', 'babel.config.js', 'metro.config.js',
    'tsconfig.json', 'android', 'ios', '.watchmanconfig', 'TEMPLATE-LICENSE']);
  mkdirSync(output, {mode: 0o700});
  execFileSync('tar', ['-xf', '-', '-C', output], {input: files});
}
const root = realpathSync(output);
const path = join(root, 'src/Inbox.tsx');
const inbox = readFileSync(path, 'utf8');
const anchor = '<SafeAreaView style={s.fill}>';
assert.equal(inbox.split(anchor).length, 2);
copyFileSync(new URL('./InjectedProbe.tsx', import.meta.url), join(root, 'src/InjectedProbe.tsx'));
writeFileSync(path, "import {InjectedProbe} from './InjectedProbe';\n" +
  inbox.replace(anchor, anchor + '\n      <InjectedProbe />'));
writeFileSync(join(root, '.injected-test.json'), JSON.stringify({root, revision}), {flag: 'wx'});
