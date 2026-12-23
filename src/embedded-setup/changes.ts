import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { installation } from '@rnbox/client';
import { EMBEDDED_VERSION, config } from '@rnbox/client/embedded';
import { Files } from './project.js';
import { expoInputs, expoMetro, registration, unregister } from './expo-project.js';
import { expoPluginPath, planRequest, traceGrants, type AdapterInput, type InstallPlan, type NativeChange, type NativeInput } from './contracts.js';

export class SetupError extends Error {
  constructor(readonly code: string, readonly hint: string, readonly file?: string) { super(code); }
}

export function check(ok: unknown, file?: string): asserts ok {
  if (!ok) throw new SetupError('SETUP_CONFLICT', 'Check the path, permissions and changes to the RNBox block. Preserve unrelated edits.', file);
}

export function overlap(): never {
  throw new SetupError('ALREADY_INSTALLED',
    'The shared entry point is already in use in this copy. To change platforms or profiles, remove the previous installation or use a separate copy.');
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
// A journal can authorize removal only within the generated layout. Never
// treat a user file as a newly created file just because its bytes match.
function managedEntry({ path, before, after, insertions }: Entry, platform: 'android' | 'ios', expo: boolean) {
  if (expo && path === 'metro.config.js' && before === null) return !insertions.length && after === hash(expoMetro);
  if (expo && path === 'app.json') return before !== null && insertions.length === 1 &&
    ['', ',', ',"plugins":['].some(prefix => insertions[0] === prefix + JSON.stringify('./' + expoPluginPath) +
      (prefix.endsWith('[') ? ']' : ''));
  if (expo && platform === 'ios' && /^ios\/[\w.-]+\/[\w.-]+-Bridging-Header\.h$/.test(path))
    return before !== null && insertions.length > 0;
  if (path === '.gitignore') return insertions.length === 1;
  if (before !== null) {
    if (!insertions.length) return false;
    if (path === 'index.js' || path === 'metro.config.js') return true;
    return platform === 'android'
      ? path === 'android/app/build.gradle' || (path.startsWith('android/app/src/main/') && path.endsWith('.kt'))
      : path.startsWith('ios/') && (path.endsWith('/SceneDelegate.swift') || path.endsWith('.xcodeproj/project.pbxproj'));
  }
  if (insertions.length) return false;
  if (path === skill || path === '.rnbox/embedded/probe.js' || path === '.rnbox/embedded/probe.' + platform + '.js' ||
      /^\.rnbox\/embedded\/[a-z0-9-]+\.cjs$/.test(path)) return true;
  return platform === 'android'
    ? path === 'android/app/src/debug/rnbox/RNBoxPress.cpp' ||
      /^android\/app\/src\/debug\/java\/(?:\w+\/)+RNBox(?:Embedded\.kt|Connection\.kt|Trace\.kt|Press\.java|Network\.java|Metrics\.java)$/.test(path)
    : /^ios\/RNBoxEmbedded\/RNBox(?:Embedded\.(?:mm|h)|Connection\.h)$/.test(path);
}

export const journal = z.strictObject({
  version: z.literal(1), phase: z.enum(['applying', 'installed', 'removing']),
  sourceRoot: z.string().startsWith('/'), installation,
  request: planRequest, port: z.int().min(1024).max(65535), device: z.string().optional(),
  expo: z.strictObject({ identity: digest, project: digest, generation: digest.nullable(), replaying: z.int().nonnegative().nullable(),
    manualReplay: z.literal(true).optional() }).optional(),
  digest, files: z.array(entry).nonempty(), directories: z.array(z.strictObject({ path: relativeFile, dev: z.string(), ino: z.string() })), connectionHash: digest,
  pending: z.int().nonnegative(), restored: z.record(relativeFile, digest.nullable()),
}).refine(({ installation: { policy, platform }, request }) =>
  platform === request.platform && isDeepStrictEqual(request.networkInspector, policy.networkInspector))
  .refine(({ phase, files, pending, restored, directories, installation, expo }) => {
    if (expo?.replaying != null && (phase === 'applying' ||
        expo.replaying > files.filter(item => item.path.startsWith(installation.platform + '/')).length)) return false;
    if (expo && !(expo.manualReplay ? ['metro.config.js'] : [expoPluginPath, 'app.json', 'metro.config.js'])
      .every(path => files.some(item => item.path === path))) return false;
    if (!files.every(item => managedEntry(item, installation.platform, !!expo)) ||
        files.filter(item => secretFile(item.path)).length !== 1 ||
        (installation.policy.networkInspector && !files.some(item => item.path === worker))) return false;
    const paths = new Set(files.map(item => item.path.toLowerCase()));
    if (paths.size !== files.length || pending > files.length ||
        (phase !== 'applying' && pending !== files.length) ||
        (phase === 'installed' && Object.keys(restored).length)) return false;
    const owned = new Set(files.slice(0, pending).map(item => item.path));
    return Object.keys(restored).every(path => owned.has(path)) &&
      new Set(directories.map(dir => dir.path)).size === directories.length &&
      directories.every(dir => files.some(item => item.path.startsWith(dir.path + '/')));
  });
export type Journal = z.infer<typeof journal>;
export type Change = NativeChange;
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
  if (path === 'app.json') return [registration(before).block];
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
  if (item.path === 'app.json') {
    try { return unregister(text, item.insertions[0]!); } catch { check(false, item.path); }
  }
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
  secretFile(path) || (path === worker && !!policy.networkInspector);
export const setupConfig = config;

// Exercise the packaged transform on disk bytes without loading app code or
// copying pins. A missing marker or hash mismatch leaves the source unchanged.
export function traceSites(root: string, platform: 'android' | 'ios', press = true, transport = true) {
  const rn = 'react-native/';
  const lib = rn + 'Libraries/';
  const paths = [rn + 'src/setup-env.js', 'metro-runtime/src/modules/HMRClient.js', lib + 'Network/XMLHttpRequest.js',
    ...(transport ? [lib + 'Network/RCTNetworking.' + platform + '.js'] : []),
    ...(press ? [lib + 'Core/setUpReactDevTools.js', lib + 'Core/setUpReactRefresh.js',
      rn + 'src/private/webapis/dom/events/EventTarget.js', rn + 'src/private/renderer/events/dispatchNativeEvent.js',
      lib + 'Pressability/Pressability.js', lib + 'Renderer/implementations/ReactFabric-dev.js'] : []),
  ];
  const scope = { version: EMBEDDED_VERSION, platform, files: press ? ['network-correlation'] : [],
    policy: { networkInspector: { routes: [{ extensions: transport ? ['transport'] : [] }] } } };
  const options = { projectRoot: root, platform, dev: true };
  return paths.map(path => {
    try {
      const transform = createRequire(import.meta.url)('../../../src/devtools/network-transforms.cjs');
      const name = 'node_modules/' + path;
      const src = inspectFile(root, name)?.text;
      if (src && transform({ filename: join(root, name), options, src }, scope) !== src)
        return { path, state: 'confirmed' };
    } catch { /* Only return fixed package paths. */ }
    return { path, state: 'limited' };
  });
}

export function checkTraceSites(root: string, adapter: AdapterInput) {
  const { correlation, transport } = traceGrants(adapter.policy);
  const press = correlation.routes > 0 && !correlation.missing.length;
  if (!press && !transport.routes) return;
  if (traceSites(root, adapter.native.platform, press, transport.routes > 0).some(site => site.state !== 'confirmed'))
    throw new SetupError('UNSUPPORTED_TRACE_INPUT', 'Check React Native and Metro versions and source files with embedded doctor.');
}

export async function prepare(root: string, plan: InstallPlan, port: number, device?: string,
  actual?: z.infer<typeof setupConfig>, standalone?: string) {
  const { adapter, request } = plan;
  if (!adapter) throw new SetupError('BLOCKED', 'Resolve the issues reported by embedded doctor and rerun plan.');
  if (adapter.native.platform === 'ios' && 'manager' in adapter.native && adapter.native.manager === 'swiftpm') {
    if (adapter.native.resolution !== 'resolved')
      throw new SetupError('SWIFTPM_REQUIRED', 'Complete Expo Swift package setup and generate a new plan.');
  } else if (adapter.native.platform === 'ios' && adapter.native.pods !== 'installed')
    throw new SetupError('PODS_REQUIRED', adapter.js.expo ?
      'Finish CocoaPods installation in ios and generate a new plan.' : 'Run pod install --deployment in ios and generate a new plan.');
  const { platform } = request;
  check(isDeepStrictEqual(adapter.policy.networkInspector, request.networkInspector));
  // Fixed all-zero credentials can also be valid literal segments in a profile.
  // Bind preview markers to the policy and normalize them out of the digest.
  const marker = hash(JSON.stringify(adapter.policy));
  const input = setupConfig.parse(actual ?? {
    version: EMBEDDED_VERSION, installation: { version: EMBEDDED_VERSION, platform, projectRoot: root, policy: adapter.policy,
      installationId: '00000000-0000-4000-8000-' + marker.slice(0, 12) },
    connection: { port, token: marker, serverToken: hash(marker) },
  });
  const { connection, installation } = input;
  check(connection.port === port && installation.platform === platform &&
    isDeepStrictEqual(installation.policy, adapter.policy));
  const templates: [string, string][] = [];
  const grants = traceGrants(adapter.policy);
  if (grants.correlation.routes || grants.transport.routes) {
    checkTraceSites(root, adapter);
    const press = grants.correlation.routes > 0 && !grants.correlation.missing.length;
    const transport = grants.transport.routes > 0;
    const native = platform === 'android' ? [
      'RNBoxEmbedded.kt', 'trace.mjs', 'RNBoxTrace.kt',
      ...(press || transport ? ['RNBoxJni.gradle'] : []),
      ...(press ? ['RNBoxClick.gradle', 'RNBoxPress.java', 'RNBoxPress.cpp'] : []),
      ...(transport ? ['RNBoxCall.gradle', 'RNBoxNetwork.java', 'RNBoxMetrics.java'] : []),
    ] : [
      'RNBoxEmbedded.h', 'RNBoxEmbedded.mm', 'RNBoxTrace.inc',
      ...(press ? ['RNBoxPress.inc'] : []), ...(transport ? ['RNBoxTransport.inc'] : []),
    ];
    for (const file of ['src/devtools/embedded.cjs', 'experiments/embedded/probe.js', 'experiments/embedded/devtools.js',
      ...['index.mjs', ...native].map(name => 'experiments/embedded/' + platform + '/' + name)]) {
      const template = inspectFile(sourceRoot, file);
      check(template);
      templates.push([file, hash(template.text)]);
    }
  }
  const { nativeChanges } = await import(source('experiments/embedded/' + platform + '/index.mjs').href);
  const { jsChanges } = (await import(source('src/devtools/embedded.cjs').href)).default;
  const native = adapter.native;
  const changes: Change[] = await nativeChanges({ project: root, adapter, installation, connection });
  const expo = 'expo' in native ? expoState(root, adapter, changes) : undefined;
  changes.push(...await jsChanges({ project: root, adapter, installation }));
  if (expo && !expo.manualReplay) {
    const before = new Files(root).read('app.json');
    const plugin = readFileSync(source('src/embedded-setup/expo-plugin.cjs'), 'utf8')
      .replace('__PLATFORM__', platform).replace('__PLUGIN__', './' + expoPluginPath);
    changes.push({ path: expoPluginPath, before: null, after: plugin },
      { path: 'app.json', before, after: registration(before).after });
  }
  const secrets = changes.filter(c => secretFile(c.path));
  check(secrets.length === 1 && secrets[0]!.before === null);
  const ignore = inspectFile(root, '.gitignore')?.text ?? null;
  const eol = ignore?.includes('\r\n') ? '\r\n' : '\n';
  const ignored = changes.filter(c => protectedFile(c.path, installation.policy)).map(c => '/' + c.path);
  check(ignored.length === (installation.policy.networkInspector ? 2 : 1));
  const block = ['', '# RNBoxEmbedded begin', ...ignored, '# RNBoxEmbedded end', ''].join(eol);
  check(!ignore?.includes('# RNBoxEmbedded begin'), '.gitignore');
  changes.unshift({ path: '.gitignore', before: ignore, after: (ignore ?? '') + block });
  if (!standalone) {
    const guide = readFileSync(source('src/embedded-setup/SKILL.md'), 'utf8');
    changes.push({ path: skill, before: null, after: guide });
  }
  const { files, directories } = describeFiles(root, changes, input);
  const normalized = files.map(item => secretFile(item.path) ? { ...item, after: hash(secrets[0]!.after
    .replace(connection.token, '<token>').replace(connection.serverToken, '<server>').replace(installation.installationId, '<id>')) } : item);
  const inputs = ['package.json', 'app.json', 'babel.config.js', 'metro.config.js', adapter.js.transformer,
    ...('expo' in native ? native.inputs : native.platform === 'android' ? ['android/settings.gradle', 'android/build.gradle', 'android/gradle.properties',
      native.module + '/build.gradle', native.module + '/src/main/AndroidManifest.xml',
      native.module + '/src/debug/AndroidManifest.xml', native.activity] :
      ['ios/Podfile', 'ios/Podfile.lock', 'ios/Pods/Manifest.lock', native.plist,
        native.workspace + '/contents.xcworkspacedata', native.project + '/xcshareddata/xcschemes/' + native.scheme + '.xcscheme'])];
  const fingerprints = inputs.map(path => [path, hash(JSON.stringify(inspectFile(root, path)))]);
  const digest = hash(JSON.stringify({ version: 1, root, request, port, device, adapter, fingerprints, expo, ...(templates.length && { templates }), files: normalized, directories, standalone }));
  return { changes, files, directories, digest, expo };
}

export function describeFiles(root: string, changes: Change[], { connection, installation }: z.infer<typeof setupConfig>) {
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
  return { files, directories: [...missing] };
}

type ExpoInput = Extract<NativeInput, { expo: unknown }>;

export function expoIdentity(native: ExpoInput) {
  // Dependency installation can change readiness and the evidence list.
  return hash(JSON.stringify(native, (key, value) => ['inputs', 'resolution', 'pods'].includes(key) ? undefined : value));
}

export function fingerprint(root: string, paths: string[]) {
  return hash(JSON.stringify(paths.map(path => [path, inspectFile(root, path)])));
}

export function expoProject(root: string, adapter: AdapterInput) {
  const platform = adapter.native.platform;
  const inputs = ['package.json', 'babel.config.js', adapter.js.transformer, ...expoInputs(new Files(root))];
  const templates = ['index.mjs', ...(platform === 'android' ? ['RNBoxEmbedded.kt'] : ['RNBoxEmbedded.mm', 'RNBoxEmbedded.h'])];
  return hash(JSON.stringify([adapter.js, adapter.observers, fingerprint(root, inputs),
    fingerprint(sourceRoot, templates.map(name => 'experiments/embedded/' + platform + '/' + name))]));
}

export function expoState(root: string, adapter: AdapterInput, changes: Change[]) {
  const native = adapter.native;
  check('expo' in native && isDeepStrictEqual(native.expo, adapter.js.expo));
  const edits = native.platform === 'android' ? [native.application] :
    [native.scene, native.bridgingHeader, native.project + '/project.pbxproj'];
  const created = native.platform === 'android' ? ['RNBoxEmbedded.kt', 'RNBoxConnection.kt'].map(name =>
    native.debugSources + '/' + native.namespace.replaceAll('.', '/') + '/' + name) :
    ['RNBoxEmbedded.mm', 'RNBoxEmbedded.h', 'RNBoxConnection.h'].map(name => 'ios/RNBoxEmbedded/' + name);
  for (const [expected, create] of [[edits, false], [created, true]] as const)
    check(isDeepStrictEqual(changes.filter(c => (c.before === null) === create).map(c => c.path).sort(), expected.sort()));
  return { identity: expoIdentity(native), project: expoProject(root, adapter),
    generation: fingerprint(root, native.inputs), replaying: null,
    ...(native.expo.manualReplay && { manualReplay: true as const }) };
}
