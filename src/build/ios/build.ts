import { verifyIOSRTL } from '../expo/artifact.js';
import { access, constants, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DiagnosticError, issueFor } from '../diagnostics.js';
import type { Artifact, BuildContext } from '../types.js';
import { verifyCodegen, verifyPods } from './pods.js';
import { hostAppId } from '../hosts.js';
import { checkProject, expoIOS } from './project.js';

const relativePath = 'RNBox.app';

async function verifyApp(ctx: BuildContext, app: string, name: string, appId: string) {
  const binary = join(app, name);
  const { stdout } = await ctx.run('plutil', ['-convert', 'json', '-o', '-', join(app, 'Info.plist')]);
  const info = JSON.parse(stdout);
  if (info.CFBundleIdentifier !== appId || info.CFBundleExecutable !== name ||
      info.RNBoxBuildKey !== ctx.key || info.DTPlatformName !== 'iphonesimulator') {
    throw new Error('RNBox.app — неверный идентификатор, платформа или ключ сборки');
  }
  if (ctx.host === 'injected') {
    const scenes = info.UIApplicationSceneManifest?.UISceneConfigurations?.UIWindowSceneSessionRoleApplication;
    if (scenes?.length !== 1 || scenes[0].UISceneDelegateClassName !== name + '.RNBoxSceneDelegate') {
      throw new Error('Injected scene missing');
    }
  }
  if (ctx.project.expo) verifyIOSRTL(ctx.project.expo.config, info.ExpoLocalization_supportsRTL);
  if (ctx.project.expo && (info.MinimumOSVersion !== expoIOS.deploymentTarget ||
      !info.NSUserActivityTypes?.includes(appId + '.expo.index_route') ||
      info.CFBundleURLTypes?.some((entry: any) => entry.CFBundleURLSchemes?.some((scheme: string) => scheme.startsWith('exp+'))))) {
    throw new Error('Не подтверждены настройки Expo Router и launcher');
  }
  await access(binary, constants.X_OK);
  const result = await ctx.run('xcrun', ['vtool', '-show-build', binary]);
  if (!/\bplatform\s+IOSSIMULATOR\b/.test(result.stdout)) throw new Error('RNBox требует iOS Simulator');
  await ctx.run('xcrun', ['lipo', binary, '-verify_arch', 'arm64']);
  for (const name of ['React', 'ReactNativeDependencies', 'hermesvm']) {
    await access(join(app, 'Frameworks', name + '.framework', name), constants.R_OK);
  }
  if (ctx.project.features.asyncStorage) await access(join(app, 'RNCAsyncStorage_resources.bundle'));
  if (Object.hasOwn(ctx.project.modules, 'react-native-svg')) {
    await access(join(app, 'RNSVGFilters.bundle/Info.plist'), constants.R_OK);
  }
}

const failures = {
  setup: ['Не удалось подготовить копию проекта RNBox.', 'Проверьте место на диске и доступ к шаблону iOS.'],
  pods: ['CocoaPods не установил зависимости хоста.', 'Проверьте pod --version и доступ к источникам Pods.'],
  lock: ['Состав Podfile.lock не соответствует профилю RNBox.', 'Сверьте версии React Native, Hermes и нативных модулей.'],
  inject: ['Не удалось подключить RNBox в Debug.', 'Проверьте xcodeproj, исходники app target, bridging header и настройки сцены.'],
  xcode: ['Сборка RNBox через xcodebuild завершилась ошибкой.', 'Проверьте Debug arm64, SDK iOS Simulator и свободное место.'],
  verify: ['Не удалось проверить RNBox.app и ключ сборки.', 'Проверьте платформу Simulator, архитектуру arm64 и состав приложения.'],
} as const;

export async function build(ctx: BuildContext): Promise<Artifact> {
  let stage: keyof typeof failures = 'setup';
  try {
    ctx.signal?.throwIfAborted();
    if (!/^[a-f0-9]{64}$/.test(ctx.key)) throw new Error('Неверный ключ сборки iOS');
    const cwd = join(ctx.hostDir, 'ios');
    const injected = ctx.host === 'injected';
    const appId = hostAppId[ctx.host ?? 'managed'];
    let name = 'RNBox';
    if (injected) {
      await checkProject({ ...ctx, project: { ...ctx.project, root: ctx.hostDir } });
      name = (await readdir(cwd)).find(file => file.endsWith('.xcodeproj'))!.slice(0, -'.xcodeproj'.length);
    }
    const env = { COCOAPODS_DISABLE_STATS: 'true', NODE_BINARY: process.execPath,
      ...(ctx.project.expo && expoIOS.env),
      PATH: [dirname(process.execPath), ctx.env.PATH].filter(Boolean).join(':') };
    const derived = join(ctx.workDir, 'DerivedData');
    const lock = join(cwd, 'Podfile.lock');
    const original = await readFile(lock, 'utf8');
    const template = injected ? await readFile(join(ctx.templateDir, 'ios/Podfile.lock'), 'utf8') : original;
    const flags = [
      '#define RNBOX_EXPO ' + Number(!!ctx.project.expo),
      '#define RNBOX_ASYNC_STORAGE ' + Number(ctx.project.features.asyncStorage),
      '#define RNBOX_MMKV ' + Number(Object.hasOwn(ctx.project.modules, 'react-native-mmkv')),
      '',
    ].join('\n');
    if (!injected) await writeFile(join(cwd, 'RNBoxBuild.h'), flags);

    if (ctx.project.expo) {
      const path = join(cwd, 'RNBox.xcodeproj/project.pbxproj');
      const source = await readFile(path, 'utf8');
      await writeFile(path, source.replaceAll('IPHONEOS_DEPLOYMENT_TARGET = 16.0;',
        'IPHONEOS_DEPLOYMENT_TARGET = ' + expoIOS.deploymentTarget + ';'));
    }
    // Managed prunes the template graph. Injected must preserve the app's lock.
    stage = 'pods';
    await ctx.run('pod', injected ? ['install', '--deployment'] : ['install'], { cwd, env, sensitive: true, timeoutMs: 600_000 });
    stage = 'lock';
    const resolved = await readFile(lock, 'utf8');
    if (injected && original !== resolved) throw new Error('Podfile.lock changed');
    verifyPods(template, resolved, ctx.project);
    if (ctx.project.expo) {
      const screens = await readFile(join(cwd, 'Pods/Target Support Files/RNScreens/RNScreens.debug.xcconfig'), 'utf8');
      if (!screens.includes('-DRNS_GAMMA_ENABLED=' + expoIOS.RNS_GAMMA_ENABLED)) {
        throw new DiagnosticError(issueFor('ios', 'build', 'BUILD_FAILED', 'Не подтверждён флаг Router для RNScreens.',
          'Проверьте плагин expo-router и RNS_GAMMA_ENABLED в настройках CocoaPods.'));
      }
    }
    await verifyCodegen(cwd, ctx.project);
    if (injected) {
      stage = 'inject';
      await ctx.run('ruby', [join(ctx.templateDir, 'ios/Injected/prepare.rb'), name, appId], { cwd, env, sensitive: true });
      await writeFile(join(cwd, 'RNBoxInjected/RNBoxBuild.h'), flags);
    }
    stage = 'xcode';
    await ctx.run('xcodebuild', [
      '-workspace', name + '.xcworkspace', '-scheme', name, '-configuration', 'Debug',
      '-sdk', 'iphonesimulator', '-destination', 'generic/platform=iOS Simulator',
      '-derivedDataPath', derived, 'ARCHS=arm64', 'ONLY_ACTIVE_ARCH=YES', 'CODE_SIGNING_ALLOWED=NO',
      ...(ctx.project.expo || injected ? ['-jobs', '4'] : []),
      ...(injected ? ['SKIP_BUNDLING=1'] : []), 'RNBOX_BUILD_KEY=' + ctx.key, 'build',
    ], { cwd, env, sensitive: true, timeoutMs: 1_800_000 });

    stage = 'verify';
    const app = join(derived, 'Build/Products/Debug-iphonesimulator', name + '.app');
    await verifyApp(ctx, app, name, appId);
    if (ctx.project.expo) {
      const provider = await readFile(join(cwd, 'Pods/Target Support Files/Pods-RNBox/ExpoModulesProvider.swift'), 'utf8');
      if (!provider.includes('LocalizationModule.self') || /DevLauncher|DevMenu/.test(provider) ||
          /\bCryptoModule\.self/.test(provider) !== !!ctx.project.expo.packages['expo-crypto']) {
        throw new Error('Expo Modules provider mismatch');
      }
    }
    ctx.signal?.throwIfAborted();
    await rename(app, join(ctx.outDir, relativePath));
    return { relativePath, appId };
  } catch (error) {
    ctx.signal?.throwIfAborted();
    if (error instanceof DiagnosticError) throw error;
    const [reason, hint] = failures[stage];
    throw new DiagnosticError(issueFor('ios', 'build', 'BUILD_FAILED', reason, hint));
  }
}
