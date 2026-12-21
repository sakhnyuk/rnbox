import { ndk } from '../diagnostics-android/environment.js';
import type { AndroidInput, Check } from './contracts.js';
import { checked, type Files, one, requireMatch } from './project.js';

const app = 'android/app';
const main = app + '/src/main';
const debug = app + '/src/debug';

// Hide comments and arbitrary string content from the structural patterns.
function code(text: string) {
  requireMatch(!text.includes('"""') && !text.includes("'''"));
  return text.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    part => part.startsWith('/') ? ' ' : /^["'][\w.:/-]+["']$/.test(part) ? part : '""');
}

function gradle(files: Files) {
  const settings = code(files.read('android/settings.gradle'));
  requireMatch(one(settings.match(/\binclude\b.*$/gm) ?? []).match(/^include\s*\(?['"]:app['"]\)?\s*$/));
  requireMatch(/\bautolinkLibrariesFromCommand\s*\(\s*\)/.test(settings));
  const root = code(files.read('android/build.gradle'));
  const build = code(files.read(app + '/build.gradle'));
  requireMatch(!/\b(?:productFlavors|sourceSets|projectDir|androidComponents|applicationVariants|debuggableVariants|entryFile|debuggable|applicationIdSuffix|bundleConfig|srcDirs?)\b|apply\s+from\s*:/.test([settings, root, build].join('\n')));
  requireMatch(/\bautolinkLibrariesWithApp\s*\(\s*\)/.test(build));
  for (const [key, value] of Object.entries({
    compileSdkVersion: '37', targetSdkVersion: '36', buildToolsVersion: '37.0.0', ndkVersion: ndk,
  })) {
    const match = one([...root.matchAll(new RegExp('\\b' + key + '\\s*=\\s*([^\\s;]+)', 'g'))]);
    requireMatch(match[1]!.replace(/['"]/g, '') === value);
    const setting = key === 'compileSdkVersion' ? 'compileSdk' : key;
    const ref = one([...build.matchAll(new RegExp('\\b' + setting + '\\s+(?:=\\s*)?([^\\s;]+)', 'g'))]);
    requireMatch(ref[1] === 'rootProject.ext.' + key);
  }
  const namespace = one([...build.matchAll(/\bnamespace\s+(?:=\s*)?["']([\w.]+)["']/g)])[1]!;
  const applicationId = one([...build.matchAll(/\bapplicationId\s+(?:=\s*)?["']([\w.]+)["']/g)])[1]!;
  for (const id of [namespace, applicationId]) requireMatch(/^[a-zA-Z]\w*(?:\.[a-zA-Z]\w*)+$/.test(id));
  const variants = one([...build.matchAll(/\bbuildTypes\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)])[1]!;
  requireMatch(variants.replace(/\{[^{}]*\}/g, '').trim().split(/\s+/).sort().join(',') === 'debug,release');
  return { namespace, applicationId };
}

function sources(files: Files, dir: string): string[] {
  if (!files.exists(dir)) return [];
  return files.list(dir).flatMap(name => {
    const path = dir + '/' + name;
    if (/\.(?:kt|java)$/.test(name)) return [path];
    return /^[\w]+$/.test(name) ? sources(files, path) : [];
  });
}

function checkDebugManifest(files: Files) {
  const path = debug + '/AndroidManifest.xml';
  if (!files.exists(path)) return;
  const xml = files.read(path).replace(/<!--[\s\S]*?-->/g, '').replace(/^\s*<\?xml[^?]*\?>/, '').trim();
  // Only a network policy may be overlaid. Merging a second component tree
  // would require understanding the effective manifest produced by Gradle.
  const wrapper = /^<manifest\s+xmlns:android\s*=\s*"http:\/\/schemas\.android\.com\/apk\/res\/android"\s*>\s*<application\s+([^<>]*?)\s*(?:\/>|>\s*<\/application>)\s*<\/manifest>$/;
  const attributes = wrapper.exec(xml)?.[1];
  requireMatch(attributes && !attributes.replace(/android:(?:networkSecurityConfig\s*=\s*"@xml\/[\w]+"|usesCleartextTraffic\s*=\s*"true")/g, '').trim());
}

function entries(files: Files, component: string, namespace: string) {
  checkDebugManifest(files);
  const xml = files.read(main + '/AndroidManifest.xml').replace(/<!--[\s\S]*?-->/g, '');
  requireMatch(xml.includes('android.permission.INTERNET') && xml.includes('android.intent.action.MAIN') &&
    xml.includes('android.intent.category.LAUNCHER') && !/android:process\s*=|<activity-alias\b/.test(xml));
  const paths = [main, debug].flatMap(dir => ['java', 'kotlin'].flatMap(lang => sources(files, dir + '/' + lang)));
  function find(tag: string) {
    const node = one(xml.match(new RegExp('<' + tag + '\\b[^>]*>', 'g')) ?? []);
    const attr = /\bandroid:name\s*=\s*"([\w.]+)"/.exec(node)?.[1];
    requireMatch(attr);
    const fqcn = attr.startsWith('.') ? namespace + attr : attr;
    const name = fqcn.split('.').pop()!;
    requireMatch(fqcn === namespace + '.' + name);
    const path = one(paths.filter(p => p.endsWith('/' + name + '.kt') || p.endsWith('/' + name + '.java')));
    requireMatch(path.startsWith(main + '/') && path.endsWith('.kt'));
    const source = code(files.read(path));
    requireMatch(/^\s*package\s+([\w.]+)/.exec(source)?.[1] === namespace &&
      new RegExp('\\bclass\\s+' + name + '\\s*:').test(source));
    return { path, source };
  }
  const application = find('application');
  const activity = find('activity');
  requireMatch(/\bgetMainComponentName\s*\(\s*\)\s*:\s*String\s*=\s*"([\w.-]+)"/.exec(activity.source)?.[1] === component);
  requireMatch(/\bDefaultReactActivityDelegate\s*\(\s*this\s*,\s*mainComponentName\s*,\s*fabricEnabled\s*\)/.test(activity.source));
  const source = application.source;
  requireMatch(/\bloadReactNative\s*\(\s*this\s*\)/.test(source));
  one(source.match(/\bPackageList\s*\(/g) ?? []);
  one(source.match(/\bgetDefaultReactHost\s*\(/g) ?? []);
  const factory = /override\s+val\s+reactHost\s*:\s*ReactHost\s+by\s+lazy\s*\{\s*getDefaultReactHost\s*\(\s*context\s*=\s*applicationContext\s*,\s*packageList\s*=\s*PackageList\s*\(\s*this\s*\)\s*\.\s*packages\s*\.\s*apply\s*\{([^{}]*)\}\s*,?\s*\)\s*\}/;
  const additions = factory.exec(source)?.[1];
  requireMatch(additions !== undefined && !additions.replace(/\badd\s*\(\s*[\w.]+\(\)\s*\)\s*;?/g, '').trim());
  return { application: application.path, activity: activity.path };
}

export function android(files: Files, checks: Check[], component?: string): AndroidInput | undefined {
  const build = checked(checks, 'gradle', 'Could not verify the :app module with Debug and Release.',
    'Check namespace, applicationId, variants, SDK 37, target 36 and NDK.', () => gradle(files));
  checked(checks, 'hermes-fabric', 'Could not verify Hermes and Fabric.',
    'Check android/gradle.properties and app dependencies.', () => {
      const props = files.read('android/gradle.properties').split(/\r?\n/);
      for (const flag of ['newArchEnabled', 'hermesEnabled']) {
        const line = one(props.filter(line => line.trim().startsWith(flag)));
        requireMatch(line.replace(/\s/g, '') === flag + '=true');
      }
      requireMatch(code(files.read(app + '/build.gradle')).includes('com.facebook.react:hermes-android'));
    });
  if (!build || !component) return;
  const points = checked(checks, 'packageList', 'Could not verify Android entry points.',
    'Check the manifest, ReactActivity, ReactHost and single PackageList.', () => entries(files, component, build.namespace));
  if (points && checks.every(c => c.state === 'confirmed')) {
    return { platform: 'android', module: app, ...build, ...points, debugSources: debug + '/java', packageList: 'PackageList.apply' };
  }
}
