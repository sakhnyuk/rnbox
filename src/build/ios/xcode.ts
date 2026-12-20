import { readFile, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { hostAppId } from '../hosts.js';
import type { Context } from '../types.js';
import { checkEntry, checkScene, unsupported } from './scene.js';

const objectsSchema = z.record(z.string(), z.object({
  isa: z.string(), name: z.string().optional(), path: z.string().optional(),
  files: z.array(z.string()).optional(), fileRef: z.string().optional(),
  sourceTree: z.string().optional(), children: z.array(z.string()).optional(),
  productType: z.string().optional(), buildPhases: z.array(z.string()).optional(),
  buildConfigurationList: z.string().optional(), buildConfigurations: z.array(z.string()).optional(),
  buildSettings: z.record(z.string(), z.unknown()).optional(),
}));

const nativeFlags = new Set([
  '$(inherited)', '$(OTHER_CFLAGS)', '-ObjC', '-lc++', 'DEBUG', 'DEBUG=1',
  '-DRCT_REMOVE_LEGACY_ARCH=1', '-DFOLLY_NO_CONFIG', '-DFOLLY_MOBILE=1', '-DFOLLY_USE_LIBCPP=1',
  '-DFOLLY_CFG_NO_COROUTINES=1', '-DFOLLY_HAVE_CLOCK_GETTIME=1',
]);

function checkSettings(settings: Record<string, unknown>) {
  for (const [key, value] of Object.entries(settings)) {
    if (/^(CODE_SIGN_ENTITLEMENTS|EXCLUDED_SOURCE_FILE_NAMES|INCLUDED_SOURCE_FILE_NAMES|OTHER_SWIFT_FLAGS|SWIFT_OBJC_INTERFACE_HEADER_NAME)/.test(key) ||
        (key.includes('[') && !/^(CODE_SIGN_IDENTITY|EXCLUDED_ARCHS)\[sdk=/.test(key))) {
      throw unsupported('Неподдерживаемая настройка Xcode.');
    }
    if (/^(?:OTHER_(?:LD|C|CPLUSPLUS)FLAGS|GCC_PREPROCESSOR_DEFINITIONS|SWIFT_ACTIVE_COMPILATION_CONDITIONS)$/.test(key)) {
      const flags = Array.isArray(value) ? value : String(value).split(/\s+/);
      if (flags.some(flag => !nativeFlags.has(flag))) {
        throw unsupported('Изменены флаги компилятора или линковки Xcode.', 'Проверьте параметры Debug и Release приложения.');
      }
    }
  }
}

export async function checkXcode(ctx: Context, projectFile: string) {
  const name = basename(projectFile, '.xcodeproj');
  const dir = await realpath(join(ctx.project.root, 'ios'));
  async function local(path: string) {
    if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(path) || path.split('/').some(p => p === '..' || p === '.')
        || await realpath(join(dir, path)) !== join(dir, path)) {
      throw unsupported('Неподдерживаемый путь Xcode.', 'Используйте обычные файлы внутри ios/ без ссылок.');
    }
    return join(dir, path);
  }
  async function plist(path: string) {
    const { stdout } = await ctx.run('plutil', ['-convert', 'json', '-o', '-', await local(path)], { sensitive: true });
    return JSON.parse(stdout);
  }
  const objects = objectsSchema.parse((await plist(projectFile + '/project.pbxproj')).objects);
  const entries = Object.values(objects);
  const targets = entries.filter(o => o.isa === 'PBXNativeTarget');
  const target = targets[0];
  if (targets.length !== 1 || target?.productType !== 'com.apple.product-type.application' ||
      !/^[A-Za-z_]\w*$/.test(name) || target.name !== name) {
    throw unsupported('Требуется один app target Xcode с именем проекта.');
  }
  let manual = false;
  for (const object of entries) {
    checkSettings(object.buildSettings ?? {});
    if (/SwiftPackage|PBXFileSystemSynchronized|PBXCopyFilesBuildPhase|PBXAggregateTarget/.test(object.isa) ||
        (object.isa === 'PBXShellScriptBuildPhase' && !object.name?.startsWith('[CP] ') &&
         object.name !== 'Bundle React Native code and images')) {
      throw unsupported('Неподдерживаемая настройка Xcode.');
    }
  }
  const configs = objects[target.buildConfigurationList ?? '']?.buildConfigurations?.map(id => objects[id]);
  if (configs?.map(c => c?.name).sort().join() !== 'Debug,Release') {
    throw unsupported('Нужны конфигурации Debug и Release.');
  }
  for (const object of Object.values(objects)) {
    if (object.buildSettings?.SWIFT_OBJC_BRIDGING_HEADER !== undefined && !configs.includes(object)) {
      throw unsupported('Bridging header поддерживается только на уровне app target.');
    }
  }
  for (const config of configs) {
    const settings = config!.buildSettings ?? {};
    if (settings.INFOPLIST_FILE !== name + '/Info.plist' || settings.PRODUCT_NAME !== name ||
        typeof settings.PRODUCT_BUNDLE_IDENTIFIER !== 'string' || !/^[a-zA-Z0-9.-]+$/.test(settings.PRODUCT_BUNDLE_IDENTIFIER) ||
        Object.values(hostAppId).some(id => id === String(settings.PRODUCT_BUNDLE_IDENTIFIER).toLowerCase())) {
      throw unsupported('Не подтверждены имя продукта, Info.plist или отдельный bundle ID приложения.');
    }
    if (settings.SWIFT_OBJC_BRIDGING_HEADER !== undefined) {
      await local(z.string().parse(settings.SWIFT_OBJC_BRIDGING_HEADER));
      manual = true;
    }
  }
  const phases = target.buildPhases?.map(id => objects[id]) ?? [];
  if (phases.some(p => !p) || phases.filter(p => p?.isa === 'PBXSourcesBuildPhase').length !== 1) {
    throw unsupported('Нужна одна фаза Sources приложения.');
  }
  const sources = new Map<string, string>();
  for (const phase of phases) {
    for (const id of phase?.files ?? []) {
      const ref = objects[id]?.fileRef;
      const file = ref && objects[ref];
      if (!ref || !file || !file.path) throw unsupported('Не подтверждён состав фаз сборки Xcode.');
      const path = file.path;
      if (phase?.isa === 'PBXFrameworksBuildPhase') {
        if (path !== 'libPods-' + name + '.a') throw unsupported('Ручное подключение библиотек Xcode не поддерживается.');
        continue;
      }
      if (file.sourceTree !== '<group>' || entries.some(group => group.path && group.children?.includes(ref))) {
        throw unsupported('Не поддерживаются вложенные пути групп Xcode.');
      }
      if (phase?.isa === 'PBXResourcesBuildPhase') {
        await local(path);
        if (!/^(Images\.xcassets|LaunchScreen\.storyboard|PrivacyInfo\.xcprivacy)$/.test(basename(path))) manual = true;
      }
      if (phase?.isa !== 'PBXSourcesBuildPhase') continue;
      const base = basename(path);
      if (/^(?:main|AppDelegate|SceneDelegate)\.mm?$/.test(base)) {
        throw unsupported('Точка входа Objective-C или Objective-C++ не поддерживается.',
          'Используйте Swift AppDelegate и SceneDelegate. Дополнительные модули Objective-C допустимы в Injected.');
      }
      if (sources.has(base) || /^RNBox_/i.test(base)) throw unsupported('Конфликт имён исходников Xcode.');
      const text = await readFile(await local(path), 'utf8');
      if (base !== 'AppDelegate.swift' && base !== 'SceneDelegate.swift') {
        if (!/\.mm?$/.test(base) || /\b(?:UIApplicationMain\b|main\s*\(|RCTReactNativeFactory\b|RCTAppDependencyProvider\b)/.test(text)) {
          throw unsupported('Неподдерживаемый дополнительный исходник Xcode.', 'Допустимы модули Objective-C без второй точки запуска.');
        }
        manual = true;
      }
      sources.set(base, text);
    }
  }
  const app = sources.get('AppDelegate.swift');
  const scene = sources.get('SceneDelegate.swift');
  if (!app || !scene) throw unsupported('В Sources требуются Swift AppDelegate и SceneDelegate.');
  const initialized = checkEntry(app);
  checkScene(scene, ctx.project.componentName);
  const info = await plist(name + '/Info.plist');
  const manifest = info.UIApplicationSceneManifest;
  const roles = manifest?.UISceneConfigurations;
  const scenes = roles?.UIWindowSceneSessionRoleApplication;
  if (manifest?.UIApplicationSupportsMultipleScenes !== false || Object.keys(roles ?? {}).length !== 1 ||
      !Array.isArray(scenes) || scenes.length !== 1 ||
      scenes[0]?.UISceneDelegateClassName !== '$(PRODUCT_MODULE_NAME).SceneDelegate' ||
      scenes[0]?.UISceneStoryboardFile || info.RNBoxBuildKey !== undefined ||
      info.CFBundleIdentifier !== '$(PRODUCT_BUNDLE_IDENTIFIER)' || info.RCTNewArchEnabled !== true) {
    throw unsupported('Не подтверждены одна Swift-сцена, bundle ID и новая архитектура в Info.plist.');
  }
  const customInfo = Object.keys(info).some(key => /^(?:CFBundleURLTypes|UIBackgroundModes|UIAppFonts|UISupportedExternalAccessoryProtocols|LSApplicationQueriesSchemes|NSUserActivityTypes|NS.+UsageDescription)$/.test(key) && info[key]);
  return { name, manual: manual || initialized || customInfo };
}
