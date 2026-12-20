import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { installation } from '@rnbox/client';
import { config, configV3, installationV3, type Config, type ConfigV3 } from '@rnbox/client/embedded';
import { planRequest, type InstallPlan } from './contracts.js';

export class SetupError extends Error {
  constructor(readonly code: string, readonly hint: string, readonly file?: string) { super(code); }
}

export function check(ok: unknown, file?: string): asserts ok {
  if (!ok) throw new SetupError('SETUP_CONFLICT', 'Сверьте путь, права и изменения блока RNBox. Сохраните сторонние правки.', file);
}

export function overlap(): never {
  throw new SetupError('ALREADY_INSTALLED',
    'В этой копии общая точка входа уже занята. Для смены платформы или профиля удалите прежнюю установку либо используйте отдельную копию.');
}

export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const relativeFile = z.string().regex(/^[\w@.-]+(?:\/[\w@.-]+)*$/)
  .refine(path => path.split('/').every(part => !['.', '..', '.git'].includes(part.toLowerCase())));
export const skill = '.agents/skills/rnbox/SKILL.md';
const entry = z.strictObject({
  path: relativeFile, mode: z.int().min(0).max(0o777),
  before: digest.nullable(), after: digest, insertions: z.array(z.string().min(1)),
});
export type Entry = z.infer<typeof entry>;
export const journal = z.strictObject({
  version: z.literal(1), phase: z.enum(['applying', 'installed', 'removing']),
  sourceRoot: z.string().startsWith('/'), installation: z.union([installation, installationV3]),
  request: planRequest, port: z.int().min(1024).max(65535), device: z.string().optional(),
  digest, files: z.array(entry).nonempty(), directories: z.array(z.strictObject({ path: relativeFile, dev: z.string(), ino: z.string() })), connectionHash: digest,
  pending: z.int().nonnegative(), restored: z.record(relativeFile, digest.nullable()),
}).refine(({ installation: { policy, platform }, request }) =>
  platform === request.platform && isDeepStrictEqual(request.networkInspector,
    'networkInspector' in policy ? policy.networkInspector : undefined));
export type Journal = z.infer<typeof journal>;
export type Change = { path: string, before: string | null, after: string };
export const exists = (file: string) => lstatSync(file, { throwIfNoEntry: false });

export function inspectFile(root: string, path: string, missing?: Set<string>) {
  check(relativeFile.safeParse(path).success);
  check(realpathSync(root) === root && lstatSync(root).isDirectory());
  let parent = root;
  for (const name of path.split('/').slice(0, -1)) {
    parent = join(parent, name);
    const dir = exists(parent);
    if (!dir) missing?.add(parent.slice(root.length + 1));
    else check(dir.isDirectory() && realpathSync(parent) === parent, path);
  }
  const file = join(root, path);
  const stat = exists(file);
  if (!stat) return null;
  check(stat.isFile() && stat.nlink === 1 && stat.size <= 4 * 1024 * 1024 &&
    stat.uid === process.getuid!() && realpathSync(file) === file, path);
  const bytes = readFileSync(file);
  const text = bytes.toString('utf8');
  check(Buffer.from(text).equals(bytes), path);
  return { text, mode: stat.mode & 0o777 };
}

// The generators only insert. Save their additions, never a copy of the user's file.
function additions({ before, after, path }: Change): string[] {
  if (before === null) return path === '.gitignore' ? [after] : [];
  if (after.startsWith(before)) return [after.slice(before.length)];
  if (path.endsWith('.kt')) {
    const marker = after.indexOf('// RNBoxEmbedded begin');
    const at = after.lastIndexOf('\n', marker) - (before.includes('\r\n') ? 1 : 0);
    check(marker >= 0 && at >= 0, path);
    return [after.slice(at, at + after.length - before.length)];
  }
  // Xcode inserts after a section/field opener. Swift inserts before an existing line.
  const parts: string[] = [];
  const lines = after.split('\n');
  let i = 0;
  for (const original of before.split('\n')) {
    const start = i;
    while (i < lines.length && lines[i] !== original) i++;
    check(i < lines.length, path);
    if (i > start) parts.push(lines.slice(start, i).join('\n') + '\n');
    i++;
  }
  check(i === lines.length, path);
  return parts;
}

export function subtract(text: string, item: Entry) {
  for (const block of item.insertions) {
    const at = text.indexOf(block);
    check(at >= 0 && at === text.lastIndexOf(block), item.path);
    text = text.slice(0, at) + text.slice(at + block.length);
  }
  return text;
}

export function describe(change: Change, mode: number): Entry {
  const { before, after, path } = change;
  check(before !== after && after, path);
  const item = { path, mode, before: before === null ? null : hash(before), after: hash(after), insertions: additions(change) };
  if (before !== null) check(subtract(after, item) === before, path);
  return item;
}

const source = (path: string) => new URL('../../../' + path, import.meta.url);
export const sourceRoot = realpathSync(source(''));
export const secretFile = (path: string) => /\/RNBoxConnection\.(kt|h)$/.test(path);

const worker = '.rnbox/embedded/worker.cjs';
export const protectedFile = (path: string, policy: Journal['installation']['policy']) =>
  secretFile(path) || (path === worker && 'networkInspector' in policy);
export const setupConfig = z.discriminatedUnion('version', [config, configV3]);

export async function prepare(root: string, plan: InstallPlan, port: number, device?: string,
  actual?: Config | ConfigV3, standalone?: string) {
  const { adapter, request } = plan;
  if (!adapter) throw new SetupError('BLOCKED', 'Устраните ограничения из embedded doctor и повторите plan.');
  if (adapter.native.platform === 'ios' && adapter.native.pods !== 'installed')
    throw new SetupError('PODS_REQUIRED', 'Выполните pod install --deployment в ios и заново получите план.');
  const { platform } = request;
  check(isDeepStrictEqual(adapter.policy.networkInspector, request.networkInspector));
  // Fixed all-zero credentials can also be valid literal segments in a profile.
  // Bind preview markers to the policy and normalize them out of the digest.
  const marker = hash(JSON.stringify(adapter.policy));
  const input = setupConfig.parse(actual ?? {
    version: request.networkInspector ? 3 : 2, installation: { version: 1, platform, projectRoot: root, policy: adapter.policy,
      installationId: '00000000-0000-4000-8000-' + marker.slice(0, 12) },
    connection: { port, token: marker, serverToken: hash(marker) },
  });
  const { connection, installation } = input;
  check(connection.port === port && installation.platform === platform &&
    isDeepStrictEqual(installation.policy, adapter.policy));
  const { nativeChanges } = await import(source('experiments/embedded/' + platform + '/index.mjs').href);
  const { jsChanges } = (await import(source('src/devtools/embedded.cjs').href)).default;
  const changes: Change[] = [
    ...await nativeChanges({ project: root, adapter, installation, connection }),
    ...await jsChanges({ project: root, adapter, installation }),
  ];
  const secrets = changes.filter(c => secretFile(c.path));
  check(secrets.length === 1 && secrets[0]!.before === null);
  const ignore = inspectFile(root, '.gitignore')?.text ?? null;
  const eol = ignore?.includes('\r\n') ? '\r\n' : '\n';
  const ignored = changes.filter(c => protectedFile(c.path, installation.policy)).map(c => '/' + c.path);
  check(ignored.length === (input.version === 3 ? 2 : 1));
  const block = ['', '# RNBoxEmbedded begin', ...ignored, '# RNBoxEmbedded end', ''].join(eol);
  check(!ignore?.includes('# RNBoxEmbedded begin'), '.gitignore');
  changes.unshift({ path: '.gitignore', before: ignore, after: (ignore ?? '') + block });
  if (!standalone) {
    const guide = readFileSync(source('src/embedded-setup/SKILL.md'), 'utf8');
    changes.push({ path: skill, before: null, after: guide });
  }
  const missing = new Set<string>();
  const names = new Set<string>();
  const files = changes.map(change => {
    const { path, before, after } = change;
    const privateSource = secretFile(path);
    check(!names.has(path.toLowerCase()), path);
    names.add(path.toLowerCase());
    check(after.includes(connection.token) === privateSource && after.includes(connection.serverToken) === privateSource &&
      after.includes(installation.installationId) === privateSource && !after.includes(root) &&
      !after.includes(fileURLToPath(source(''))), path);
    const current = inspectFile(root, path, missing);
    check((current?.text ?? null) === before, path);
    return describe(change, current?.mode ?? 0o600);
  });
  const directories = [...missing];
  const native = adapter.native;
  const inputs = ['package.json', 'app.json', 'babel.config.js', 'metro.config.js', adapter.js.transformer,
    ...(native.platform === 'android' ? ['android/settings.gradle', 'android/build.gradle', 'android/gradle.properties',
      native.module + '/build.gradle', native.module + '/src/main/AndroidManifest.xml',
      native.module + '/src/debug/AndroidManifest.xml', native.activity] :
      ['ios/Podfile', 'ios/Podfile.lock', 'ios/Pods/Manifest.lock', native.plist,
        native.workspace + '/contents.xcworkspacedata', native.project + '/xcshareddata/xcschemes/' + native.scheme + '.xcscheme'])];
  const fingerprints = inputs.map(path => [path, hash(JSON.stringify(inspectFile(root, path)))]);
  const normalized = files.map(item => secretFile(item.path) ? { ...item, after: hash(secrets[0]!.after
    .replace(connection.token, '<token>').replace(connection.serverToken, '<server>').replace(installation.installationId, '<id>')) } : item);
  const digest = hash(JSON.stringify({ version: 1, root, request, port, device, adapter, fingerprints, files: normalized, directories, standalone }));
  return { changes, files, directories, digest };
}
