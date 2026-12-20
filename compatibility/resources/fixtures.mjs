import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { z } from 'zod';
import { json } from '../contract.mjs';
import { destination, inputHash, installedVersions, prepare } from '../hosts/fixtures.mjs';
import { digest, versions } from '../hosts/evidence.mjs';
import { check } from '../sessions.mjs';

const profile = z.enum(['storage', 'full', 'relay', 'relay-module']);
const count = z.int().min(3);
const marker = z.object({ profile, count, nonce: z.string().regex(/^[a-f0-9]{16}$/), hash: digest, root: z.string() });

function installScreen(root, name, nonce) {
  const source = file => readFileSync(new URL(file, import.meta.url), 'utf8').replaceAll('LAB_NONCE', nonce);
  const mmkv = name.startsWith('relay') ? 'null' : "require('react-native-mmkv').createMMKV";
  const screen = source('App.jsx').replace('LAB_FACTORY', mmkv)
    .replace('LAB_FILES', String(name === 'relay-module'));
  writeFileSync(join(root, 'App.tsx'), screen);
  if (name !== 'relay-module') return;

  // Extend only the Debug control's existing registration, in the new copy.
  for (const [path, fragment, end] of [
    ['android/app/src/debug/java/com/relaytasks/InjectedProbe.kt', 'files.kt', '}'],
    ['ios/Relay/InjectedProbe.m', 'files.m', '@end'],
  ]) {
    const file = join(root, path);
    const code = readFileSync(file, 'utf8').trimEnd();
    check(code.endsWith(end) && code.includes('InjectedProbe'), 'UNKNOWN_CONTROL');
    writeFileSync(file, code.slice(0, -end.length) + source(fragment) + end + '\n');
  }
}

export function generate(source, out, name, size = 3) {
  profile.parse(name);
  count.parse(size);
  const origin = realpathSync(source);
  const root = destination(out, [origin, resolve(import.meta.dirname, '../..')]);
  mkdirSync(root, { mode: 0o700 });
  const first = join(root, '1');
  if (name.startsWith('relay')) {
    prepare({ source: origin, out: first, profile: name });
    unlinkSync(join(first, '.host-lab.json'));
    unlinkSync(join(first, '.injected-test.json'));
  } else {
    execFileSync(process.execPath, [join(origin, 'scripts/generate.mjs'), '--out', first,
      '--disposable', '--profile', name], { stdio: 'pipe' });
    unlinkSync(join(first, '.playground-generated.json'));
  }
  // Reject links before writing the screen or copying inputs.
  inputHash(first);
  check(!existsSync(join(first, 'node_modules')), 'UNEXPECTED_INSTALL');
  const nonce = randomBytes(8).toString('hex');
  installScreen(first, name, nonce);
  const hash = inputHash(first);
  for (let i = 2; i <= size; i++) {
    const next = join(root, String(i));
    cpSync(first, next, { recursive: true, force: false, errorOnExist: true });
    check(inputHash(next) === hash, 'COPY_CHANGED');
  }
  const data = { profile: name, count: size, nonce, hash, root };
  writeFileSync(join(root, 'copies.json'), JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 });
  return hash;
}

export function copies(path) {
  const root = realpathSync(path);
  const data = marker.parse(json(join(root, 'copies.json')));
  check(data.root === root, 'WRONG_COPIES');
  const roots = Array.from({ length: data.count }, (_, i) => join(root, String(i + 1)));
  let installed;
  for (const dir of roots) {
    check(realpathSync(dir) === dir && !existsSync(join(dir, '.git')) && inputHash(dir) === data.hash,
      'INPUT_CHANGED');
    const packages = join(dir, 'node_modules');
    check(realpathSync(packages) === packages, 'LINKED_INSTALL');
    const found = versions.parse(installedVersions(dir));
    check(!installed || equal(installed, found), 'DIFFERENT_VERSIONS');
    installed = found;
  }
  const mmkv = !data.profile.startsWith('relay');
  check(installed['react-native'] === '0.88.2' && installed['@react-native-async-storage/async-storage'] === '2.2.0'
    && (mmkv ? installed['react-native-mmkv'] === '4.3.2' && installed['react-native-nitro-modules'] === '0.37.2'
      : !installed['react-native-mmkv']), 'WRONG_PROFILE');
  return { ...data, roots, versions: installed };
}
