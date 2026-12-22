import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { checkPackages, names, published, releaseNotes, versionChanged } from './release.mjs';

test('only increasing stable versions start a release', () => {
  assert(!versionChanged('0.1.0', '0.1.0'));
  assert(versionChanged('0.9.8', '0.10.0'));
  assert(versionChanged('0.10.1', '1.0.0'));
  for (const version of ['0.1.0', '0.10.2-rc.1', '0.11', '0.11.01']) {
    assert.throws(() => versionChanged('0.10.1', version));
  }
});

test('the release uses only the current changelog entry', () => {
  const log = '# Changelog\n\n## 1.0.0\n\nFirst\n\n### Details\n\nNotes\n\n## 0.9.0\nOld';
  assert.equal(releaseNotes(log, '1.0.0'), 'First\n\n### Details\n\nNotes');
  assert.throws(() => releaseNotes(log, '0.9.0'));
  assert.throws(() => releaseNotes('## 1.0.0\n\n', '1.0.0'));
});

test('all four manifests must be public and agree on the exact client', () => {
  const version = '0.2.0';
  const manifests = names.map(name => ({
    name, version, publishConfig: { access: 'public' },
    dependencies: name === '@rnbox/client' ? {} : { '@rnbox/client': version },
  }));
  checkPackages(manifests, version);
  assert.throws(() => checkPackages(manifests.slice(1), version));
  for (const override of [{ private: true }, { version: '0.1.0' }, { publishConfig: {} },
    { dependencies: { '@rnbox/client': '^0.2.0' } }]) {
    const changed = manifests.with(1, { ...manifests[1], ...override });
    assert.throws(() => checkPackages(changed, version));
  }
});

test('approval requires the exact public version, latest tag and matching bytes', async () => {
  const bytes = Buffer.from('archive');
  const pkg = { name: '@rnbox/test', version: '0.2.0',
    integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64') };
  const dist = { integrity: pkg.integrity, tarball: 'https://registry.npmjs.org/@rnbox/test/-/test-0.2.0.tgz' };
  const metadata = { versions: { [pkg.version]: { ...pkg, dist } }, 'dist-tags': { latest: pkg.version } };
  const missing = () => new Response(null, { status: 404 });
  const mock = (data, download) => async url => {
    if (url.href === 'https://registry.npmjs.org/@rnbox%2ftest') return Response.json(data);
    assert.equal(url.href, dist.tarball);
    return download;
  };
  assert(!await published(pkg, missing));
  assert(!await published(pkg, mock({})));
  assert(!await published(pkg, mock({ ...metadata, 'dist-tags': { latest: '0.1.0' } })));
  assert(!await published(pkg, mock(metadata, missing())));
  assert(await published(pkg, mock(metadata, new Response(bytes))));
  await assert.rejects(published(pkg, mock(metadata, new Response('other'))));
  dist.integrity = 'sha512-other';
  await assert.rejects(published(pkg, mock(metadata)), /Unexpected registry integrity/);
});

test('only manual rehearsals accept different gzip encodings of the exact same tar', async () => {
  const digest = bytes => 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  const tar = Buffer.from('package contents');
  const rebuilt = gzipSync(tar, { level: 1 });
  const original = gzipSync(tar, { level: 9 });
  const pkg = { name: 'rnbox', version: '0.1.0', integrity: digest(rebuilt),
    tarIntegrity: digest(tar), tarSize: tar.length };
  const mock = (bytes, integrity = digest(bytes)) => async url => {
    const dist = { integrity, tarball: 'https://registry.npmjs.org/rnbox/-/rnbox-0.1.0.tgz' };
    if (url.href === dist.tarball) return new Response(bytes);
    return Response.json({ versions: { [pkg.version]: { ...pkg, dist } }, 'dist-tags': { latest: pkg.version } });
  };
  await assert.rejects(published(pkg, mock(original)), /Unexpected registry integrity/);
  const rehearse = request => published(pkg, request, { rehearsal: true });
  assert.equal((await rehearse(mock(original))).integrity, digest(original));
  await assert.rejects(rehearse(mock(original, pkg.integrity)), /Unexpected download integrity/);
  await assert.rejects(rehearse(mock(gzipSync('changed contents'))), /Unexpected tar contents/);
});

test('the release PR keeps npm manifests, release notes and installation pins together', () => {
  const files = ['README.md', 'docs/EMBEDDED-PROMPT-v1.md', 'docs/EMBEDDED-SETUP.md',
    'skills/install.md', 'src/embedded-setup/SKILL.md', 'website/src/prompt.js',
    'website/src/Landing.jsx', 'website/src/content/docs/docs/install.md'];
  const manifests = names.map(name => {
    const prefix = name === 'rnbox' ? '' : 'packages/' + name.slice(7) + '/';
    if (prefix) files.push(prefix + 'README.md');
    return JSON.parse(readFileSync(prefix + 'package.json', 'utf8'));
  });
  const version = manifests[0].version;
  checkPackages(manifests, version);
  releaseNotes(readFileSync('CHANGELOG.md', 'utf8'), version);
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const [, pin] of text.matchAll(/(?:rnbox@|@rnbox\/(?:test|performance)@|\.rnbox-tools\/)(\d+\.\d+\.\d+)/g)) {
      assert.equal(pin, version, file + ' still references ' + pin);
    }
  }
});
