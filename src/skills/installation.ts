import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readlinkSync, readSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { clientRange, ids, packages, version, type InstalledPackage, type InstalledPackages, type SkillPackage, type TopicId } from './schema.js';

const cliRoot = resolve(import.meta.dirname, '../../..');
const manifest = z.object({
  name: z.enum(packages), version,
  dependencies: z.object({ '@rnbox/client': clientRange.optional() }).optional(),
  exports: z.object({ '.': z.literal('./dist/index.js') }).optional(),
});

// Only descend through real directories. The caller supplies fixed path segments.
function directory(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory()) throw Error();
  return true;
}

function bytes(path: string, limit: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw Error();
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const n = readSync(fd, data, offset, data.length - offset, offset);
      if (!n) throw Error();
      offset += n;
    }
    return data;
  } finally {
    closeSync(fd);
  }
}

export function resource(root: string, id?: TopicId) {
  if (id !== undefined && !ids.includes(id)) throw Error();
  const dir = join(root, 'skills');
  if (!directory(dir)) throw Error();
  return id === undefined ? decode(bytes(join(dir, 'catalog.json'), 65536))
    : decode(bytes(join(dir, id + '.md'), 262144));
}

function decode(data: Buffer) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
}

// Hash compiled runtime code only. Lengths and relative names distinguish file boundaries.
function buildId(root: string, cli: boolean) {
  const dist = join(root, 'dist');
  if (!directory(dist) || (cli && !directory(join(dist, 'src')))) throw Error();
  const hash = createHash('sha256');
  let remaining = 16 * 1024 * 1024;
  let entries = 2048;
  let entry = false;
  function visit(dir: string, depth: number) {
    if (depth > 16) throw Error();
    for (const name of readdirSync(join(dist, dir)).sort()) {
      if (--entries < 0) throw Error();
      const path = join(dir, name);
      const file = join(dist, path);
      const stat = lstatSync(file);
      if (stat.isSymbolicLink()) throw Error();
      if (stat.isDirectory()) visit(path, depth + 1);
      else if (name.endsWith('.js')) {
        if (path === (cli ? 'src/cli.js' : 'index.js')) entry = true;
        const data = bytes(file, remaining);
        remaining -= data.length;
        hash.update(JSON.stringify([path, data.length])).update(data);
      }
    }
  }
  visit(cli ? 'src' : '', 0);
  if (!entry) throw Error();
  return hash.digest('hex');
}

function installed(root: string, name: SkillPackage): InstalledPackage {
  const pkg = manifest.parse(JSON.parse(decode(bytes(join(root, 'package.json'), 65536))));
  if (pkg.name !== name || (name !== 'rnbox' && !pkg.exports)) throw Error();
  const range = pkg.dependencies?.['@rnbox/client'];
  return { state: 'installed', version: pkg.version, buildId: buildId(root, name === 'rnbox'),
    ...(range !== undefined && { clientRange: range }) };
}

function candidate(modules: string, name: SkillPackage, workspace?: string) {
  if (!directory(modules) || !directory(join(modules, '@rnbox'))) return;
  const path = join(modules, name);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isDirectory()) return path;
  if (!workspace || !stat.isSymbolicLink()) throw Error();
  const target = join(workspace, 'packages', basename(name));
  const link = readlinkSync(path);
  if ((link !== target && link !== relative(dirname(path), target)) ||
      !directory(join(workspace, 'packages')) || !directory(target)) throw Error();
  return target;
}

export function installation(root = cliRoot) {
  const roots = new Map<SkillPackage, string>();
  const parent = dirname(root);
  const workspace = basename(parent) !== 'node_modules';
  const shared = workspace ? join(root, 'node_modules') : parent;

  function select(name: SkillPackage): InstalledPackage {
    try {
      let path = root;
      if (name !== 'rnbox') {
        const common = candidate(shared, name, workspace ? root : undefined);
        const nested = workspace ? undefined : candidate(join(root, 'node_modules'), name);
        if (common && nested) return { state: 'conflict' };
        if (!common && !nested) return { state: 'missing' };
        path = common ?? nested!;
      }
      const result = installed(path, name);
      roots.set(name, path);
      return result;
    } catch {
      return { state: 'invalid' };
    }
  }

  const selected = Object.fromEntries(packages.map(name => [name, select(name)])) as Record<SkillPackage, InstalledPackage>;
  // An SDK importing its own private client would see a different instance from rnbox.
  for (const name of ['@rnbox/test', '@rnbox/performance'] as const) {
    const dir = roots.get(name);
    if (!dir) continue;
    try {
      if (candidate(join(dir, 'node_modules'), '@rnbox/client')) selected[name] = { state: 'conflict' };
    } catch {
      selected[name] = { state: 'invalid' };
    }
  }
  return { selected, roots };
}

export function readInstalledPackages(): InstalledPackages {
  return installation().selected;
}
