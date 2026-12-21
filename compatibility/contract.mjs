import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

const id = z.string().regex(/^[a-z][a-z0-9-]*$/);
const pkg = z.string().regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/);
const versions = z.record(pkg, z.string().regex(/^\d+\.\d+\.\d+$/));
const platform = z.enum(['android', 'ios']);
const profile = z.enum(['minimal', 'navigation', 'storage', 'animation', 'rendering', 'full']);
const scenario = z.object({
  package: pkg, operation: id, result: z.literal('input'), requires: z.array(id),
  key: z.string().optional(), store: z.string().optional(),
  evidence: z.enum(['state', 'event', 'metrics', 'native', 'storage', 'runtime', 'gesture', 'visual']),
});
const contract = z.object({
  schemaVersion: z.literal(1), versions, profiles: z.record(profile, z.array(id).nonempty()),
  scenarios: z.record(id, scenario),
});

export function json(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function select(raw, name, target) {
  const data = contract.parse(raw);
  const ids = data.profiles[profile.parse(name)];
  const packages = new Set(['react-native']);
  if (data.versions.react) packages.add('react');
  if (new Set(ids).size !== ids.length || data.versions['react-native'] !== '0.88.2') {
    throw new Error('Invalid RN 0.88.2 profile');
  }
  for (const key of ids) {
    const item = data.scenarios[key];
    if (!item || !data.versions[item.package] || item.requires.some(dep => !ids.includes(dep))) {
      throw new Error('Incomplete scenario ' + key);
    }
    packages.add(item.package);
  }
  return {
    profile: name, platform: platform.parse(target), arch: 'arm64', hermes: true, fabric: true,
    versions: Object.fromEntries([...packages].map(p => [p, data.versions[p]])),
    cases: ids.map(key => ({ id: key, ...data.scenarios[key] })),
  };
}

export function projects(paths, spec) {
  const roots = paths.map(path => realpathSync(path));
  if (roots.length < 2 || new Set(roots).size !== roots.length) {
    throw new Error('Independent Metro servers require at least two distinct directories');
  }
  for (const root of roots) {
    const manifest = json(join(root, 'package.json'));
    if (manifest.name !== 'native-playground') throw new Error('Expected a Playground project');
    for (const [name, version] of Object.entries(spec.versions)) {
      const installed = json(join(root, 'node_modules', name, 'package.json'));
      if (installed.name !== name || installed.version !== version) throw new Error('Mismatch for ' + name);
    }
  }
  return roots;
}

const status = z.enum(['passed', 'failed', 'unverified']);
const evidence = z.string().trim().min(1).max(256);
const baseline = z.object({
  schemaVersion: z.literal(1), source: z.literal('ordinary'), platform, profile, versions,
  arch: z.literal('arm64'), hermes: z.literal(true), fabric: z.literal(true),
  build: z.object({ clean: status, cache: status, evidence }), launch: status,
  cases: z.array(z.object({
    id, input: z.string().min(1).max(128), observed: z.string().max(256), status, evidence,
  })),
});

export function ordinary(raw, spec) {
  const report = baseline.parse(raw);
  if (spec.platform !== report.platform || spec.profile !== report.profile ||
      !isDeepStrictEqual(report.versions, spec.versions)) {
    throw new Error('The platform, profile or versions differ from the standard build');
  }
  const seen = new Set();
  for (const item of report.cases) {
    if (seen.has(item.id) || !spec.cases.some(c => c.id === item.id) ||
        (item.status === 'passed' && item.input !== item.observed)) {
      throw new Error('Check the standard build result for ' + item.id);
    }
    seen.add(item.id);
  }
  return report;
}

// Strip artifact paths, logs and unrelated CLI fields before saving a report.
const build = z.object({
  ok: z.literal(true), op: z.literal('build'), platform, key: z.string().regex(/^[a-f0-9]{64}$/),
  cache: z.enum(['miss', 'hit']), modules: versions, bytes: z.int().positive(),
  native: z.record(pkg, z.object({ version: z.string(), requires: z.array(pkg), codegen: z.string().nullable() })),
});

export function builds(first, second, spec) {
  if (first?.ok === false || second?.ok === false) {
    const issue = z.object({
      ok: z.literal(false), platform: z.literal(spec.platform), stage: id,
      code: z.string().regex(/^[A-Z_]+$/),
    }).parse(first.ok === false ? first : second);
    if (first.ok === false && second) throw new Error('A failed first build cannot be repeated');
    if (first.ok !== false && (build.parse(first).platform !== spec.platform || first.cache !== 'miss')) {
      throw new Error('Could not verify the first build');
    }
    return { clean: first.ok ? 'miss' : 'failed', cache: first.ok ? 'failed' : 'unverified', issue };
  }
  const cold = build.parse(first);
  const warm = build.parse(second);
  if (cold.platform !== spec.platform || warm.platform !== cold.platform || warm.key !== cold.key ||
      cold.cache !== 'miss' || warm.cache !== 'hit' || cold.bytes !== warm.bytes ||
      !isDeepStrictEqual(cold.modules, warm.modules) || !isDeepStrictEqual(cold.native, warm.native)) {
    throw new Error('Could not verify a clean build and a repeat build of the same host');
  }
  // RN itself is not an autolinked dependency. Bottom Sheet and FlashList
  // are JS-only in this Playground contract.
  const expected = spec.cases.filter(c => !['control', 'bottom-sheet', 'flash-list'].includes(c.id));
  if (Object.keys(cold.modules).length !== expected.length ||
      expected.some(c => cold.modules[c.package] !== spec.versions[c.package]) ||
      Object.keys(cold.native).length !== Object.keys(cold.modules).length ||
      Object.entries(cold.modules).some(([p, v]) => cold.native[p]?.version !== v ||
        (spec.versions[p] && v !== spec.versions[p]) ||
        cold.native[p].requires.some(dep => !Object.hasOwn(cold.modules, dep)))) {
    throw new Error('The native modules do not match the profile or a dependency is missing');
  }
  return { key: cold.key, bytes: cold.bytes, native: cold.native, clean: cold.cache, cache: warm.cache };
}
