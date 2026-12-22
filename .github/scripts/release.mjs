import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const names = ['@rnbox/client', 'rnbox', '@rnbox/test', '@rnbox/performance'];
const registry = 'https://registry.npmjs.org/';
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const output = (key, value) => appendFileSync(process.env.GITHUB_OUTPUT, key + '=' + value + '\n');
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function versionChanged(previous, version) {
  if (previous === version) return false;
  assert(stable.test(previous) && stable.test(version), 'Expected a stable release version');
  const before = previous.split('.').map(Number);
  const after = version.split('.').map(Number);
  const first = after.findIndex((n, i) => n !== before[i]);
  assert(after[first] > before[first], 'The release version must increase');
  return true;
}

export function releaseNotes(changelog, version) {
  const sections = changelog.split(/^## /m);
  const notes = sections[1]?.split('\n');
  assert.equal(notes?.shift()?.trim(), version, 'Add the release to the top of CHANGELOG.md');
  const body = notes.join('\n').trim();
  assert(body, 'Empty release notes');
  return body;
}

export function checkPackages(packages, version) {
  assert(stable.test(version) && version !== '0.0.0', 'Invalid release version');
  assert.deepEqual(packages.map(p => p.name).sort(), [...names].sort());
  for (const pkg of packages) {
    assert.equal(pkg.version, version, pkg.name);
    assert(!pkg.private && pkg.publishConfig?.access === 'public', pkg.name);
    if (pkg.name !== '@rnbox/client') assert.equal(pkg.dependencies?.['@rnbox/client'], version, pkg.name);
  }
}

function pack(dir) {
  const manifests = names.map(name => read(name === 'rnbox' ? 'package.json' : 'packages/' + name.slice(7) + '/package.json'));
  const { version } = read('package.json');
  checkPackages(manifests, version);
  releaseNotes(readFileSync('CHANGELOG.md', 'utf8'), version);
  const archives = JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--offline',
    '--workspaces', '--include-workspace-root', '--pack-destination', dir], { encoding: 'utf8' }));
  assert.equal(archives.length, names.length);
  const packages = names.map(name => {
    const pkg = archives.find(item => item.name === name);
    assert.equal(pkg?.version, version);
    const filename = name.replace('@', '').replace('/', '-') + '-' + version + '.tgz';
    assert.equal(pkg.filename, filename);
    const bytes = readFileSync(join(dir, filename));
    const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
    assert.equal(integrity, pkg.integrity);
    return { name, version, filename, integrity, shasum: pkg.shasum };
  });
  output('packages', JSON.stringify(packages));
  output('version', version);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
    '## RNBox ' + version, '', '| Package | SHA-1 shown by npm |', '| --- | --- |',
    ...packages.map(pkg => '| ' + pkg.name + ' | ' + pkg.shasum + ' |'), '',
  ].join('\n'));
}

export async function published(pkg, request = fetch) {
  const url = new URL(pkg.name.replace('/', '%2f'), registry);
  const options = { signal: AbortSignal.timeout(20000), redirect: 'error' };
  const metadata = await request(url, options);
  if (metadata.status === 404) return false;
  assert(metadata.ok, 'Registry returned ' + metadata.status);
  const data = await metadata.json();
  const entry = data.versions?.[pkg.version];
  if (!entry) return false;
  assert.equal(entry.name, pkg.name);
  assert.equal(entry.version, pkg.version);
  assert.equal(entry.dist.integrity, pkg.integrity, 'Unexpected registry integrity for ' + pkg.name);
  if (data['dist-tags']?.latest !== pkg.version) return false;
  const tarball = new URL(entry.dist.tarball);
  assert.equal(tarball.origin, new URL(registry).origin);
  const response = await request(tarball, options);
  if (response.status === 404) return false;
  assert(response.ok, 'Archive returned ' + response.status);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal('sha512-' + createHash('sha512').update(bytes).digest('base64'), pkg.integrity);
  return true;
}

async function verify(packages) {
  assert.deepEqual(packages.map(pkg => pkg.name), names);
  const end = Date.now() + 30 * 60_000;
  for (;;) {
    const ready = await Promise.all(packages.map(pkg => published(pkg)));
    const missing = names.filter((_, i) => !ready[i]);
    if (!missing.length) break;
    assert(Date.now() < end, 'Still waiting for ' + missing.join(', ') + '. Re-run failed jobs after approval.');
    console.log('Waiting for approval or registry availability of ' + missing.join(', '));
    await delay(30000);
  }
  for (const full of [false, true]) {
    const cwd = mkdtempSync(join(tmpdir(), 'rnbox-install-'));
    try {
      const selected = packages.filter(p => p.name === 'rnbox' || (full && p.name !== '@rnbox/client'));
      execFileSync('npm', ['install', '--ignore-scripts', '--save-exact', '--no-audit', '--no-fund',
        '--registry', registry, '--cache', join(cwd, 'cache'), ...selected.map(p => p.name + '@' + p.version)],
      { cwd, stdio: 'inherit' });
      const lock = read(join(cwd, 'package-lock.json'));
      for (const pkg of full ? packages : packages.slice(0, 2)) {
        const item = lock.packages['node_modules/' + pkg.name];
        assert.equal(item.version, pkg.version);
        assert.equal(item.integrity, pkg.integrity);
      }
      const catalog = JSON.parse(execFileSync('node_modules/.bin/rnbox', ['skills', '--json'], { cwd }));
      assert.equal(catalog.result.topics.filter(t => t.state === 'available').length, full ? 7 : 5);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
}

if (import.meta.main) {
  switch (process.argv[2]) {
    case 'changed': {
      const previous = JSON.parse(execFileSync('git', ['show', 'HEAD^:package.json'])).version;
      output('changed', versionChanged(previous, read('package.json').version));
      break;
    }
    case 'pack': pack(process.argv[3]); break;
    case 'verify': await verify(JSON.parse(process.env.PACKAGES)); break;
    case 'notes': console.log(releaseNotes(readFileSync('CHANGELOG.md', 'utf8'), read('package.json').version)); break;
    default: throw Error('Unknown release command');
  }
}
