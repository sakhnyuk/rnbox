import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { abi, failure } from '../../diagnostics-android/environment.js';
import { nativeModule } from '../native.js';
import type { NativeModules } from '../types.js';

function mismatch() {
  return failure('build', 'BUILD_FAILED', 'Состав Android в Gradle или PackageList отличается от проекта',
    'Сверьте Android autolinking, пути и конструкторы пакетов в выводе локального CLI config');
}

function codegenFailure() {
  return failure('build', 'BUILD_FAILED', 'Не подтверждены цели CMake или провайдеры Codegen Android',
    'Проверьте libraryName, cmakeListsPath и генерацию JNI для arm64-v8a');
}

// RN 0.88 emits a fully qualified constructor for each Java/Kotlin dependency.
// Compare the complete list, including classes whose names do not end in Package.
export function checkPackages(list: string, native: NativeModules) {
  const expected = ['new MainReactPackage(mConfig)'];
  for (const { android } of Object.values(native)) {
    if (!android) throw mismatch();
    if (android.isPureCxxDependency) continue;
    const fqcn = /^import\s+([\w.]+)\s*;$/.exec(android.packageImportPath ?? '')?.[1];
    if (!fqcn || android.packageInstance !== 'new ' + fqcn.split('.').at(-1) + '()') throw mismatch();
    expected.push('new ' + fqcn + '()');
  }
  const body = /Arrays\.<ReactPackage>asList\(([\s\S]*?)\)\);/.exec(list.replace(/\/\/[^\n]*/g, ''))?.[1];
  const actual = body?.split(',').map(item => item.trim());
  if (!actual || new Set(expected).size !== expected.length ||
      !isDeepStrictEqual(actual.sort(), expected.sort())) throw mismatch();
}

function checkGradle(root: string, native: NativeModules) {
  const config = JSON.parse(readFileSync(join(root, 'android/build/generated/autolinking/autolinking.json'), 'utf8'));
  if (config.root !== root || config.reactNativePath !== join(root, 'node_modules/react-native')) throw mismatch();
  const remaining = new Set(Object.keys(native));
  for (const name of Object.keys(config.dependencies)) {
    const dep = config.dependencies[name];
    const platform = dep.platforms.android;
    if (platform == null) continue;
    const expected = native[name];
    if (!remaining.delete(name) || !expected || dep.name !== name || dep.root !== join(root, expected.root)) throw mismatch();
    const actual = nativeModule(root, dep.root, 'android', platform, expected.version, null, []);
    if (!isDeepStrictEqual(actual.android, expected.android)) throw mismatch();
  }
  if (remaining.size) throw mismatch();
}

// These packages also load their own libraries independently of RN Codegen.
const jni = new Map([
  ['react-native-nitro-modules', ['NitroModules']],
  ['react-native-mmkv', ['NitroMmkv', 'mmkv']],
  ['react-native-worklets', ['worklets']],
  ['react-native-reanimated', ['reanimated']],
  ['react-native-gesture-handler', ['gesturehandler']],
  ['react-native-screens', ['rnscreens']],
  ['@shopify/react-native-skia', ['rnskia']],
]);

export function checkAndroidBuild(root: string, native: NativeModules, contents: string) {
  const build = join(root, 'android/app/build');
  const generated = join(build, 'generated/autolinking/src/main');
  try {
    checkGradle(root, native);
    checkPackages(readFileSync(join(generated, 'java/com/facebook/react/PackageList.java'), 'utf8'), native);
  } catch { throw mismatch(); }

  const shared: string[] = [];
  try {
    const providers = readFileSync(join(generated, 'jni/autolinking.cpp'), 'utf8');
    const targets = readFileSync(join(build, 'rnbox', abi + '.txt'), 'utf8').split('\n').filter(Boolean);
    const expected = new Map<string, string>();
    for (const { android, codegen } of Object.values(native)) {
      const id = android?.libraryName;
      if (!id) {
        if (codegen || android?.isPureCxxDependency) throw codegenFailure();
        continue;
      }
      if (!android.cmakeListsPath && !android.isPureCxxDependency) throw codegenFailure();
      const path = android.cmakeListsPath ? join(root, android.cmakeListsPath) :
        join(build, 'generated/source/codegen/pureCxx', id, 'jni/CMakeLists.txt');
      const target = 'react_codegen_' + id;
      if (!statSync(path).isFile() || expected.has(target) ||
          !providers.includes('= ' + id + '_ModuleProvider(moduleName, params)')) throw codegenFailure();
      expected.set(target, dirname(path));
    }
    for (const line of targets) {
      const [target, kind, source] = line.split('\t');
      if (!target || !source || expected.get(target) !== source || !expected.delete(target)) throw codegenFailure();
      if (kind === 'SHARED_LIBRARY') shared.push(target);
      else if (kind !== 'OBJECT_LIBRARY' && kind !== 'STATIC_LIBRARY') throw codegenFailure();
    }
    if (expected.size) throw codegenFailure();
  } catch { throw codegenFailure(); }

  checkJni(contents, native, shared);
}

export function checkJni(contents: string, native: NativeModules, shared: string[]) {
  const files = new Set(contents.split(/\r?\n/));
  const packaged = (name: string) => files.has('lib/' + abi + '/lib' + name + '.so');
  for (const [name, libraries] of jni) {
    if (libraries.some(lib => packaged(lib) !== Object.hasOwn(native, name))) {
      throw failure('build', 'BUILD_FAILED', 'Состав JNI в APK не соответствует профилю для ' + name,
        'Проверьте зависимости и упаковку библиотек arm64-v8a для ' + name);
    }
  }
  if (!['appmodules', 'reactnative', 'hermesvm', ...shared].every(packaged)) {
    throw failure('build', 'BUILD_FAILED', 'В APK отсутствует обязательная библиотека JNI для arm64-v8a',
      'Проверьте упаковку Hermes, React Native, Codegen и нативных модулей Android');
  }
}
