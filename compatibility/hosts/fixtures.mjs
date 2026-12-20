import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync,
  unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { json } from '../contract.mjs';
import { revision } from '../refresh.mjs';
import { check } from '../sessions.mjs';
import { profiles } from './evidence.mjs';

const marker = '.host-lab.json';
const moduleDir = 'java/com/relaytasks';
const bare = name => ['minimal', 'full'].includes(name);

export function destination(path, inputs) {
  const out = join(realpathSync(dirname(resolve(path))), basename(resolve(path)));
  check(!existsSync(out) && !inputs.some(root => out.startsWith(root + sep)), 'UNSAFE_DESTINATION');
  return out;
}

export function inputHash(root) {
  const hash = createHash('sha256');
  function walk(relative) {
    const path = join(root, relative);
    const entry = lstatSync(path);
    if (entry.isDirectory()) {
      if (relative) hash.update(JSON.stringify([relative, entry.mode]));
      for (const name of readdirSync(path).sort()) {
        if (!relative && ['node_modules', marker, '.playground-generated.json', '.injected-test.json'].includes(name)) continue;
        walk(join(relative, name));
      }
    } else {
      check(entry.isFile() && entry.nlink === 1, 'UNSAFE_INPUT');
      hash.update(JSON.stringify([relative, entry.mode, entry.size])).update(readFileSync(path));
    }
  }
  walk('');
  return hash.digest('hex');
}

function relay(source, root, profile, main) {
  const control = profile === 'relay-module';
  const generator = join(import.meta.dirname, '../../experiments/injected/prepare-js.mjs');
  execFileSync(process.execPath, [generator, source, root, ...(control ? ['--control'] : [])], { stdio: 'pipe' });
  if (main) {
    const src = join(root, 'android/app/src');
    for (const file of ['MainActivity.kt', 'MainApplication.kt', 'InjectedProbe.kt']) {
      renameSync(join(src, 'debug', moduleDir, file), join(src, 'main', moduleDir, file));
      if (file !== 'InjectedProbe.kt') unlinkSync(join(src, 'release', moduleDir, file));
    }
  }
  if (!control) {
    // Same UI and AsyncStorage exercise, but plain Relay has no native echo.
    const file = join(root, 'src/InjectedProbe.tsx');
    const code = readFileSync(file, 'utf8');
    const updated = code.replace('NativeModules, ', '').replace(
      /const probe = NativeModules\.InjectedProbe;[\s\S]+?const response = await probe\.echo\(value\);/,
      "const response = 'stored:' + value;");
    check(!updated.includes('NativeModules') && updated.includes("'stored:'"), 'UNKNOWN_PROBE');
    writeFileSync(file, updated);
    const { revision } = json(join(root, '.injected-test.json'));
    const archive = execFileSync('git', ['-C', source, 'archive', revision, 'server']);
    execFileSync('tar', ['-xf', '-', '-C', root], { input: archive });
  }
  check(existsSync(join(root, 'server/main.ts')) && json(join(root, 'package.json')).scripts.api, 'NO_RELAY_API');
}

export function prepare({ source, out, profile, main = false, copy = false }) {
  check(profiles.includes(profile) && (!main || profile === 'relay-module'), 'INVALID_CASE');
  const origin = realpathSync(source);
  const root = destination(out, [origin]);
  if (copy) {
    // Xcode generates UUIDs for new PBX objects. Duplicate A before installing
    // dependencies, so B has exactly the same native inputs.
    const spec = fixture(origin, profile);
    check(!existsSync(join(origin, 'node_modules')) && spec.main === main, 'COPY_BEFORE_INSTALL');
    mkdirSync(root, { mode: 0o700 });
    for (const name of readdirSync(origin)) {
      if (name === marker) continue;
      const to = join(root, name);
      cpSync(join(origin, name), to, { recursive: true, errorOnExist: true, force: false });
      if (['.playground-generated.json', '.injected-test.json'].includes(name)) {
        writeFileSync(to, JSON.stringify({ ...json(to), root }) + '\n');
      }
    }
    check(inputHash(root) === spec.hash, 'COPY_CHANGED');
  } else if (profile.startsWith('relay')) relay(origin, root, profile, main);
  else {
    const script = join(origin, 'scripts', bare(profile) ? 'generate.mjs' : 'generate-expo.mjs');
    execFileSync(process.execPath, [script, '--out', root, '--disposable',
      ...(bare(profile) ? ['--profile', profile] : [])], { stdio: 'pipe' });
    if (profile === 'expo-plugin') {
      const file = join(root, 'app.json');
      const app = json(file);
      check(equal(app.expo.plugins, ['expo-router', 'expo-dev-client']), 'UNKNOWN_EXPO_TEMPLATE');
      app.expo.plugins.push(['expo-localization', { supportsRTL: false }]);
      writeFileSync(file, JSON.stringify(app, null, 2) + '\n');
    }
  }
  const data = { profile, root, main, hash: inputHash(root) };
  writeFileSync(join(root, marker), JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  return data.hash;
}

export function fixture(root, profile) {
  const data = json(join(root, marker));
  check(data.root === root && realpathSync(root) === root && data.profile === profile &&
    !existsSync(join(root, '.git')) && data.hash === inputHash(root), 'INPUT_CHANGED');
  return data;
}

export function installedVersions(root) {
  const manifest = json(join(root, 'package.json'));
  const lock = json(join(root, 'package-lock.json')).packages;
  return Object.fromEntries(Object.keys(manifest.dependencies).map(name => {
    const key = 'node_modules/' + name;
    const installed = json(join(root, key, 'package.json'));
    check(installed.name === name && installed.version === lock[key]?.version, 'LOCK_MISMATCH');
    return [name, installed.version];
  }));
}

export function projects(paths, profile) {
  const roots = paths.map(path => realpathSync(path));
  check(roots.length === 2 && new Set(roots).size === 2, 'EXPECTED_TWO_COPIES');
  const [first, second] = roots.map(root => fixture(root, profile));
  check(first.hash === second.hash, 'DIFFERENT_INPUTS');
  const versions = roots.map(installedVersions);
  check(equal(...versions), 'DIFFERENT_VERSIONS');
  const file = profile.startsWith('relay') ? 'InjectedProbe.tsx' : 'Revision.tsx';
  return { roots, versions: versions[0], hash: first.hash, main: first.main,
    refresh: revision(join(first.root, 'src', file)) };
}
