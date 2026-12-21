import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { failure, ndk } from '../../diagnostics-android/environment.js';
import { DiagnosticError } from '../diagnostics.js';
import { hostAppId } from '../hosts.js';
import type { Context, HostAnalysis, HostSupport } from '../types.js';

const read = (path: string) => readFileSync(path, 'utf8');
const optional = (path: string) => existsSync(path) ? read(path) : '';
const xml = (text: string) => text.replace(/<!--[\s\S]*?-->/g, '').trim();
// Only accept the simple literal and comment syntax of the RN templates.
function code(text: string) {
  return text.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    part => part.startsWith('/') ? ' ' : part);
}

function incompatible(reason: string, hint = 'Check the standard Kotlin entry points and React Native Debug configuration.') {
  return failure('project', 'PROJECT_INCOMPATIBLE', reason, hint);
}

function gradle(dir: string) {
  const props = read(join(dir, 'gradle.properties'));
  for (const flag of ['hermesEnabled', 'newArchEnabled']) {
    const values = props.split(/\r?\n/).map(line => line.split('=').map(part => part.trim())).filter(([k]) => k === flag);
    if (values.length !== 1 || values[0]!.length !== 2 || values[0]![1] !== 'true') {
      throw incompatible('Expected ' + flag + '=true');
    }
  }
  const settings = code(read(join(dir, 'settings.gradle')));
  const includes = settings.match(/\binclude\b.*$/gm) ?? [];
  if (includes.length !== 1 || !/^include\s*\(?['"]:app['"]\)?\s*$/.test(includes[0]!) ||
      !settings.includes('autolinkLibrariesFromCommand()')) {
    throw incompatible('Expected a standard React Native settings.gradle with a single :app module');
  }
  const app = code(read(join(dir, 'app/build.gradle')));
  const root = code(optional(join(dir, 'build.gradle')));
  const config = [app, settings, root].join('\n');
  if (!app.includes('autolinkLibrariesWithApp()') ||
      /\b(externalNativeBuild|productFlavors|flavorDimensions|sourceSets|srcDirs?|projectDir|androidComponents|applicationVariants|debuggableVariants|buildConfigField|resValue|manifestPlaceholders|jniLibs|packagingOptions|debuggable|splits|buildTypes\.create)\b|apply\s+from\s*:/.test(config)) {
    throw incompatible('Expected a standard :app Gradle configuration with autolinking and no overrides for source sets or variants');
  }
  for (const line of app.match(/\b(?:\w*implementation|\w*api|kapt|ksp)\b.*$/gim) ?? []) {
    if (!/^implementation\s*(?:\(["']com\.facebook\.react:(react|hermes)-android["']\)|jscFlavor)\s*$/.test(line)) {
      throw incompatible('Manual Gradle dependencies are unsupported');
    }
  }
  const toolchain: Record<string, string> = {
    buildToolsVersion: '37.0.0', compileSdkVersion: '37', targetSdkVersion: '36',
    minSdkVersion: '24', ndkVersion: ndk, kotlinVersion: '2.2.0',
  };
  for (const [name, required] of Object.entries(toolchain)) {
    const assignments = [...root.matchAll(new RegExp('\\b' + name + '\\s*=\\s*([^\\s]+)', 'g'))];
    if (assignments.length !== 1 || assignments[0]![1]!.replace(/['"]/g, '') !== required) {
      throw incompatible('Could not verify ' + name + ' in android/build.gradle', 'Check the version of ' + name + ' ' + required + '.');
    }
  }
  for (const setting of app.match(/^\s*(?:compileSdk|minSdkVersion|targetSdkVersion|ndkVersion|buildToolsVersion)\b.*$/gm) ?? []) {
    const [key, value, extra] = setting.trim().split(/\s+/);
    if (extra || value !== 'rootProject.ext.' + (key === 'compileSdk' ? 'compileSdkVersion' : key)) {
      throw incompatible('Local SDK override in app/build.gradle');
    }
  }
  const names = [...app.matchAll(/\bnamespace\s+["']([a-zA-Z]\w*(?:\.[a-zA-Z]\w*)+)["']/g)];
  const ids = [...app.matchAll(/\bapplicationId\s+["']([\w.]+)["']/g)];
  const namespace = names[0]?.[1];
  if (!namespace || names.length !== 1 || ids.length !== 1 || ids[0]?.[1] !== namespace ||
      namespace === hostAppId.managed || namespace === hostAppId.injected) {
    throw incompatible('Expected unambiguous namespace and applicationId values distinct from the RNBox ID');
  }
  return { namespace, suffix: /\bapplicationIdSuffix\b/.test(app) };
}

function manifests(src: string, namespace: string) {
  const main = xml(read(join(src, 'main/AndroidManifest.xml')));
  const overlay = join(src, 'debug/AndroidManifest.xml');
  const debug = xml(optional(overlay));
  function entry(tag: string, name: string) {
    const matches = main.match(new RegExp('<' + tag + '\\b[^>]*>', 'g'));
    const value = matches?.[0]?.match(/\bandroid:name="([^"]+)"/)?.[1];
    const exported = tag !== 'activity' || matches?.[0]?.includes('android:exported="true"');
    return matches?.length === 1 && exported && (value === '.' + name || value === namespace + '.' + name);
  }
  if (!entry('application', 'MainApplication') || !entry('activity', 'MainActivity') ||
      !main.includes('android.intent.action.MAIN') || !main.includes('android.intent.category.LAUNCHER') ||
      !main.includes('android.permission.INTERNET') || !main.endsWith('</manifest>') ||
      /<(provider|receiver|service|activity-alias)\b|android:(process|networkSecurityConfig|appComponentFactory)=/.test(main)) {
    throw incompatible('AndroidManifest.xml must declare a single MainApplication and MainActivity with standard launch settings');
  }
  if (existsSync(overlay)) {
    const network = xml(optional(join(src, 'debug/res/xml/network_security_config.xml')));
    if (!/^<manifest\s+xmlns:android="http:\/\/schemas.android.com\/apk\/res\/android"\s*>\s*<application\s+android:networkSecurityConfig="@xml\/network_security_config"\s*\/>\s*<\/manifest>$/.test(debug) ||
        !/<domain-config\s+cleartextTrafficPermitted="true">\s*(?:<domain>[\w.]+<\/domain>\s*)*<domain>10\.0\.2\.2<\/domain>/.test(network)) {
      throw incompatible('Unsupported manifest or network configuration in src/debug',
        'Check entry points and Debug access to 10.0.2.2.');
    }
  } else if (!/android:usesCleartextTraffic="(?:\$\{usesCleartextTraffic\}|true)"/.test(main)) {
    throw incompatible('Could not verify Debug HTTP access to 10.0.2.2');
  }
  return { debug, custom: (main.match(/<uses-permission\b/g)?.length !== 1 ||
    main.match(/<intent-filter\b/g)?.length !== 1 || /<(?:meta-data|data|uses-feature)\b/.test(main)) };
}

function packageFactory(body: string) {
  const factory = /override\s+val\s+reactHost\s*:\s*ReactHost\s+by\s+lazy\s*\{\s*getDefaultReactHost\(\s*context\s*=\s*applicationContext\s*,\s*packageList\s*=\s*(PackageList\(this\)\.packages\.apply\s*\{([^{}]*)\})\s*,?\s*\)\s*\}/;
  const match = factory.exec(body);
  const additions = match?.[2]?.trim();
  if (!match || additions === undefined || additions.replace(/\badd\([\w.]+\(\)\)\s*;?/g, '').trim()) {
    throw incompatible('Could not verify the MainApplication package factory',
      'Use a lazy getDefaultReactHost and PackageList(this).packages.apply with separate add(Package()) calls.');
  }

  // Match the complete class, not just an anchor in an unknown lifecycle.
  // Besides the template, allow one per-Application object with a startup flag.
  const app = compact(body.replace(factory, 'HOST'));
  const prefix = compact('class MainApplication : Application(), ReactApplication {');
  const create = compact('HOST override fun onCreate() { super.onCreate() loadReactNative(this)');
  const standard = prefix + create + '}}';
  const hooks = app.replace(/(?:internal)?val(\w+)=\w+\(\)HOST/, 'HOST').replace(/\w+\.\w+=true\}\}$/, '}}');
  if (app !== standard && !(additions && hooks === standard)) {
    throw incompatible('Unsupported MainApplication initialization');
  }
  return { host: match[0], packages: match[1]!, manual: !!additions };
}

function compact(text: string) {
  return text.replace(/\s/g, '');
}

function activityStartup(body: string, componentName: string) {
  const component = /getMainComponentName\(\)\s*:\s*String\s*=\s*"([\w.-]+)"/.exec(body);
  if (component && component[1] !== componentName) {
    throw incompatible('The MainActivity component name differs from app.json', 'Check getMainComponentName and AppRegistry registration.');
  }
  const window = compact(body);
  const prefix = compact('class MainActivity : ReactActivity() {');
  const delegate = compact(`override fun createReactActivityDelegate(): ReactActivityDelegate =
    DefaultReactActivityDelegate(this, mainComponentName, fabricEnabled) }`);
  const start = window.indexOf('overridefungetMainComponentName');
  if (!window.startsWith(prefix) || start < 0 ||
      window.slice(start).replace(/^overridefungetMainComponentName\(\):String="[\w.-]+"/, '') !== delegate) {
    throw incompatible('Unsupported MainActivity component or delegate');
  }
  const startup = window.slice(prefix.length, start);
  if (!startup) return false;
  const hook = /\(applicationasMainApplication\)\.\w+\.\w+=true/;
  const plain = startup
    .replace(/supportFragmentManager\.fragmentFactory=(?:com\.swmansion\.rnscreens\.fragment\.restoration\.)?RNScreensFragmentFactory\(\)/, '')
    .replace(hook, '');
  if (!/^overridefunonCreate\(savedInstanceState:(?:android\.os\.)?Bundle\?\)\{super\.onCreate\((?:savedInstanceState|null)\)\}$/.test(plain)) {
    throw incompatible('Unsupported MainActivity lifecycle');
  }
  return hook.test(startup);
}

function entries(src: string, namespace: string, componentName: string) {
  const files: string[] = [];
  let custom = false;
  for (const set of ['main', 'debug']) {
    const dir = join(src, set);
    if (!existsSync(dir)) continue;
    for (const path of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
      if (/^(java|kotlin)\/.*\.(kt|java)$/.test(path)) files.push(join(set, path));
      else if (/\.(kt|java|cpp|c|so|aar|jar|aidl|rs)$/.test(path)) {
        throw incompatible('Additional native sources outside java and kotlin are unsupported');
      } else if (/^(assets|res)\//.test(path) && /\.[^/]+$/.test(path) &&
          !/^res\/(mipmap-\w+\/ic_launcher(_round)?\.png|values\/(strings|styles)\.xml|drawable\/rn_edit_text_material\.xml|xml\/network_security_config\.xml)$/.test(path)) custom = true;
    }
  }
  function entry(name: string) {
    const matches = files.filter(file => file.endsWith('/' + name + '.kt'));
    if (matches.length !== 1) throw incompatible('Expected exactly one entry point across main and debug for ' + name + '.kt');
    const path = matches[0]!;
    if (files.some(other => other.endsWith('/' + name + '.java'))) {
      throw incompatible('Conflicting Java and Kotlin sources for ' + name);
    }
    const text = code(read(join(src, path))).replace(/\r\n/g, '\n').trim();
    if (!text.startsWith('package ' + namespace + '\n') || /\bimport\b[^\n]*\bas\b/.test(text)) {
      throw incompatible('Ambiguous namespace in ' + name);
    }
    return { path, text, body: text.replace(/^(package|import)\s+[\w.]+\s*$/gm, '').trim() };
  }
  const application = entry('MainApplication');
  const activity = entry('MainActivity');
  const startup = activityStartup(activity.body, componentName);
  return { application, activity, ...packageFactory(application.body), custom: custom || files.length > 2 || startup };
}

export function androidProfile(root: string, componentName: string) {
  const dir = join(root, 'android');
  const { namespace, suffix } = gradle(dir);
  const src = join(dir, 'app/src');
  const manifest = manifests(src, namespace);
  const kotlin = entries(src, namespace, componentName);
  return { namespace, debug: manifest.debug, ...kotlin, custom: suffix || kotlin.custom || manifest.custom };
}

function denied(error: DiagnosticError): HostSupport {
  return { ok: false, issue: error.issue };
}

export function analyzeAndroid({ project, env, templateDir }: Context): HostAnalysis {
  const ok = { ok: true } as const;
  try {
    if (Object.keys(env).some(k => /^(ORG_GRADLE_PROJECT_|GRADLE_OPTS$|JAVA_TOOL_OPTIONS$|_JAVA_OPTIONS$|JDK_JAVA_OPTIONS$)/.test(k))) {
      throw failure('environment', 'PROJECT_INCOMPATIBLE', 'Gradle and JDK overrides are unsupported',
        'Remove overrides from the RNBox process environment');
    }
    if (project.expo) return { managed: ok, injected: denied(incompatible('Injected does not support Expo wrappers', 'Use --host managed.')) };
    const { manual, custom, application, activity } = androidProfile(project.root, project.componentName);
    const managed = manual || custom ? denied(incompatible(manual ? 'Found manual package registration in main or debug'
      : 'Managed would omit native project sources, resources or settings', 'Use --host injected.')) : ok;
    const src = join(project.root, 'android/app/src');
    const collision = [application, activity].some(({ path }) =>
      path.startsWith('main/') && existsSync(join(src, path.replace(/^main\//, 'release/'))));
    const resources = join(src, 'testDebug/resources');
    const conflict = existsSync(resources) && readdirSync(resources).some(name =>
      existsSync(join(templateDir, 'android/app/src/test/resources', name)));
    const injected = collision || conflict || existsSync(join(src, 'debug/java/local/rnbox/host')) ||
      existsSync(join(src, 'testDebug/java/local/rnbox/host')) || existsSync(join(project.root, 'android/app/rnbox'))
      ? denied(incompatible('Source conflict while preparing Debug and Release', 'Check the entry points, local.rnbox.host package, testDebug resources and app/rnbox directory.'))
      : ok;
    return { managed, injected };
  } catch (error) {
    const refusal = denied(error instanceof DiagnosticError ? error : incompatible('Could not read the Android project'));
    return { managed: refusal, injected: refusal };
  }
}
