import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { expoLinks } from './expo/link.js';
import { nativeInputs } from './catalog.js';
import { rejectedHost, selectHost } from './hosts.js';
import { DiagnosticError, issueFor, nativeProblem, problem } from './diagnostics.js';
import { canonical, copySources, digest, inside, source, tree } from './files.js';
import { autolink, hostManifest, inspectProject } from './project.js';
import { runner } from './run.js';
import type { BuildContext, Context, HostRequest, Inputs, PlatformAdapter, Project } from './types.js';

export function sourceInputs(project: Project, template: string): Inputs {
  const { root, platform, modules } = project;
  const installed = join(root, 'node_modules');
  const inputs: Inputs = {
    template: tree(join(template, platform), source).sha256,
    manifest: digest(canonical(hostManifest(project))),
    hermes: readFileSync(join(installed, 'react-native/sdks/.hermesv1version'), 'utf8').trim(),
  };
  if (project.expo) {
    inputs.expo = digest(canonical(project.expo));
    inputs.plugins = tree(join(import.meta.dirname, 'expo/plugins.js')).sha256;
    // Some Expo packages live under expo/node_modules. Use the physical installation
    // reported by autolinking, including the actual plugin and generation tools.
    for (const [name, dir] of Object.entries(project.expo.roots)) {
      if (Object.hasOwn(modules, name)) continue;
      inputs['native.' + name] = tree(join(root, dir), path => source(name + '/' + path)).sha256;
    }
  }
  const tools = project.expo ? ['expo-modules-autolinking', '@expo/config-plugins', '@expo/config',
    'expo-modules-macros', '@expo/plist'] : ['@react-native-community'];
  for (const name of ['react-native', '@react-native/codegen', '@react-native/gradle-plugin',
    ...tools, 'hermes-compiler', ...Object.keys(modules), ...Object.keys(nativeInputs(project))]) {
    inputs['native.' + name] = tree(join(installed, name), path => source(name + '/' + path)).sha256;
  }
  return inputs;
}

interface Task { project: Project; template: string; hostDir?: string; injected: boolean }

// The default Android debug signing key is part of the standard RN template.
function nativeSource(path: string) {
  return source(path) &&
    !/(^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|key\.properties|secrets\.properties)$/i.test(path) &&
    !/\.(?:p12|p8|pfx|pem|jks|mobileprovision)$/i.test(path) &&
    (!/\.keystore$/i.test(path) || path === 'app/debug.keystore');
}

function injectedFiles(project: Project, hostDir?: string) {
  const { platform, root } = project;
  const paths = ['package.json', 'app.json', 'index.js', 'babel.config.js', 'metro.config.js', 'package-lock.json'];
  if (platform === 'ios') paths.push('.xcode.env');
  if (hostDir) {
    copySources(join(root, platform), join(hostDir, platform), nativeSource);
    for (const name of paths) {
      const path = join(root, name);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isFile()) throw new Error('Недопустимый файл проекта');
      copyFileSync(path, join(hostDir, name));
    }
  }
  const dir = hostDir ?? root;
  const inputs: Inputs = { ['project.' + platform]: tree(join(dir, platform), nativeSource).sha256 };
  for (const name of paths) {
    if (name.endsWith('.js')) continue; // Metro loads application JS at runtime.
    const path = join(dir, name);
    inputs['project.' + name] = existsSync(path) ? tree(path).sha256 : 'absent';
  }
  return inputs;
}

// Native trees can contain thousands of files. Keep the daemon available to other sessions.
function scan({ project, template, hostDir, injected }: Task): Inputs {
  const { root, platform } = project;
  if (hostDir) {
    mkdirSync(hostDir, { mode: 0o700 });
    copySources(join(root, 'node_modules'), join(hostDir, 'node_modules'));
    if (!injected) {
      copySources(join(template, platform), join(hostDir, platform));
      writeFileSync(join(hostDir, 'package.json'), canonical(hostManifest(project)), { flag: 'wx' });
      return sourceInputs({ ...project, root: hostDir }, hostDir);
    }
  }
  const extra = injected ? injectedFiles(project, hostDir) : {};
  const inputs: Inputs = { ...sourceInputs(hostDir ? { ...project, root: hostDir } : project, template), ...extra };
  if (!hostDir) {
    for (const name of injected ? ['patches'] : [platform, 'patches']) {
      const path = join(root, name);
      if (existsSync(path)) inputs['project.' + name] = tree(path, source).sha256;
    }
  }
  return inputs;
}

if (parentPort && workerData?.scan) parentPort.postMessage(scan(workerData.scan));

function scanAsync(task: Task, signal?: AbortSignal) {
  return new Promise<Inputs>((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = new Worker(import.meta.filename, { workerData: { scan: task }, execArgv: [] });
    const abort = () => { void worker.terminate(); };
    signal?.addEventListener('abort', abort, { once: true });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => {
      signal?.removeEventListener('abort', abort);
      reject(new Error('Проверка файлов прервана'));
    });
  });
}

export function buildKey(inputs: Inputs) {
  return digest(canonical(inputs));
}

export async function context(path: string, adapter: PlatformAdapter, signal?: AbortSignal, requested: HostRequest = 'auto') {
  const env = { ...process.env, NODE_BINARY: process.execPath };
  const run = runner(env, signal);
  const { platform } = adapter;
  try {
    const { project, autolinking } = await inspectProject(path, platform, run);
    const ctx: Context = {
      project, templateDir: join(import.meta.dirname, '../../../host'), env, run, ...(signal && { signal }),
    };
    const candidates = adapter.analyze ? await adapter.analyze(ctx) : {
      managed: { ok: true as const },
      injected: { ok: false as const, issue: issueFor(platform, 'project', 'PROJECT_INCOMPATIBLE',
        'Адаптер не поддерживает Injected', 'Используйте --host managed.') },
    };
    const host = selectHost(requested, candidates);
    if (!host.selected) {
      const rejected = rejectedHost(host);
      if (!rejected.ok) throw new DiagnosticError(rejected.issue, host);
      throw new Error('Invalid host selection');
    }
    ctx.host = host.selected;
    return { ctx, autolinking, host };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof DiagnosticError && error.host) throw error;
    const { issue } = problem(error, platform, 'project');
    const failure = { ok: false as const, issue };
    throw new DiagnosticError(issue, { requested, selected: null, reason: 'invalid-project',
      candidates: { managed: failure, injected: failure } });
  }
}

export async function fingerprint(path: string, adapter: PlatformAdapter, signal?: AbortSignal, host?: HostRequest) {
  return fingerprintContext(await context(path, adapter, signal, host), adapter);
}

export async function fingerprintContext({ ctx, autolinking }: Awaited<ReturnType<typeof context>>, adapter: PlatformAdapter) {
  const { signal } = ctx;
  const [files, tools] = await Promise.all([
    scanAsync({ project: ctx.project, template: ctx.templateDir, injected: ctx.host === 'injected' }, signal),
    adapter.fingerprint(ctx),
  ]);
  const inputs: Inputs = {
    ...files, autolinking, generator: '3', host: ctx.host!, adapterVersion: adapter.adapterVersion ?? '1',
    platform: adapter.platform, node: process.versions.node,
    modules: canonical(ctx.project.modules), native: digest(canonical(ctx.project.native)),
  };
  for (const [name, value] of Object.entries(tools)) inputs[adapter.platform + '.' + name] = value;
  return { ctx, inputs, key: buildKey(inputs) };
}

export async function stage(ctx: BuildContext, inputs: Inputs) {
  const { hostDir, project, templateDir: template } = ctx;
  const work = realpathSync.native(ctx.workDir);
  if (hostDir !== join(work, 'host') || inside(project.root, work)) {
    throw nativeProblem(project.platform, 'BUILD_FAILED', 'Каталог сборки пересекается с исходниками',
      'Укажите отдельный RNBOX_HOME вне приложения.');
  }
  const files = await scanAsync({ project, template, hostDir, injected: ctx.host === 'injected' }, ctx.signal);
  if (Object.entries(files).some(([name, value]) => inputs[name] !== value)) {
    throw nativeProblem(project.platform, 'BUILD_FAILED', 'Входы изменились при копировании',
      'Дождитесь окончания установки зависимостей и повторите сборку.');
  }
  if (project.expo) {
    writeFileSync(join(hostDir, 'app.json'), canonical({ expo: project.expo.config }), { flag: 'wx' });
    if (project.platform === 'android') {
      copyFileSync(join(hostDir, 'android/settings.expo.gradle'), join(hostDir, 'android/settings.gradle'));
    }
    await ctx.run(process.execPath, [join(import.meta.dirname, 'expo/plugins.js'), project.platform],
      { cwd: hostDir, sensitive: true }).catch(() => {
      throw nativeProblem(project.platform, 'BUILD_FAILED', 'Не подтверждены эффекты плагинов Expo Router и Dev Client',
        'Проверьте config plugins и их версии в установленных зависимостях.');
    });
  }
  const staged = await (project.expo ? expoLinks(hostDir, project.platform, ctx.run, true)
    : autolink(hostDir, project.platform, ctx.run)).catch(() => undefined);
  if (!staged || staged.autolinking !== inputs.autolinking || canonical(staged.modules) !== inputs.modules ||
      digest(canonical(staged.native)) !== inputs.native) {
    throw nativeProblem(project.platform, 'BUILD_FAILED', 'Autolinking в копии хоста отличается от проекта',
      'Проверьте локальные зависимости и пути нативных пакетов.');
  }
}
