import { appendFileSync, constants, copyFileSync, cpSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { failure } from '../../diagnostics-android/environment.js';
import type { BuildContext } from '../types.js';
import { androidProfile } from './project.js';

const read = (path: string) => readFileSync(path, 'utf8');

function create(path: string, source: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, source, { flag: 'wx' });
}

// Mutate only the verified private copy. Keep the original main entries
// byte-for-byte in release, or leave existing debug/release splits intact.
export function injectAndroid({ hostDir, templateDir, project }: BuildContext) {
  const profile = androidProfile(hostDir, project.componentName);
  const { namespace, application, activity } = profile;
  const template = join(templateDir, 'android');
  const adapter = join(template, 'injected');
  const app = join(hostDir, 'android/app');
  const src = join(app, 'src');
  const debug = join(src, 'debug');
  function adapt(path: string, text: string) {
    if (path.startsWith('main/')) {
      const release = join(src, path.replace(/^main\//, 'release/'));
      mkdirSync(dirname(release), { recursive: true });
      copyFileSync(join(src, path), release, constants.COPYFILE_EXCL);
      unlinkSync(join(src, path));
      create(join(src, path.replace(/^main\//, 'debug/')), text);
    } else {
      writeFileSync(join(src, path), text);
    }
  }
  try {
    const factory = `private val sessions by lazy { isSessionProcess() }
  internal val services = local.rnbox.host.SessionServices { packagesForHost() }
  private fun packagesForHost() = ${profile.packages}

  private val ordinaryHost: ReactHost by lazy {
    getDefaultReactHost(context = applicationContext, packageList = packagesForHost())
  }

  override val reactHost: ReactHost?
    get() = if (sessions) services.hosts.current else ordinaryHost`;
    adapt(application.path, application.text
      .replace('package ' + namespace, 'package ' + namespace + '\nimport local.rnbox.host.isSessionProcess\nimport local.rnbox.host.prepareSessions')
      .replace(profile.host, () => factory)
      .replace('loadReactNative(this)', 'loadReactNative(this)\n    if (sessions) prepareSessions()'));
    adapt(activity.path, activity.text.replace(/class\s+MainActivity\b/, 'open class MainActivity'));

    const runtime = 'java/local/rnbox/host';
    const output = join(debug, runtime);
    const copy = (from: string, to: string) => cpSync(from, to, {
      recursive: true, force: false, errorOnExist: true, filter: path => !path.endsWith('/Managed.kt'),
    });
    const sources = join(template, 'app/src');
    copy(join(sources, 'main', runtime), output);
    const storage = project.features.asyncStorage ? 'storage' : 'noStorage';
    copy(join(sources, storage, runtime, 'SessionStoragePackage.kt'), join(output, 'SessionStoragePackage.kt'));
    copy(join(adapter, 'SessionDelegate.kt'), join(output, 'SessionDelegate.kt'));
    create(join(output, 'Injected.kt'), read(join(adapter, 'Injected.kt')).replaceAll('APP_NAMESPACE', namespace));
    copy(join(sources, 'test', runtime), join(src, 'testDebug', runtime));
    const resources = join(sources, 'test/resources');
    for (const name of readdirSync(resources)) {
      copy(join(resources, name), join(src, 'testDebug/resources', name));
    }
    if (project.features.asyncStorage) {
      const test = join(runtime, 'SessionStoragePackageTest.kt');
      copy(join(sources, 'storageTest', test), join(src, 'testDebug', test));
    }
    copy(join(sources, 'main/jni/CMakeLists.txt'), join(app, 'rnbox/CMakeLists.txt'));

    const manifest = profile.debug || '<manifest xmlns:android="http://schemas.android.com/apk/res/android">\n    <application />\n</manifest>';
    writeFileSync(join(debug, 'AndroidManifest.xml'), manifest.replace('/>', '>\n' + read(join(adapter, 'activity.xml')) + '    </application>'));
    appendFileSync(join(app, 'build.gradle'), '\n' + read(join(adapter, 'debug.gradle')));
    return namespace;
  } catch {
    throw failure('build', 'BUILD_FAILED', 'Could not prepare Debug entry points and sources',
      'Check write access in the copy and conflicts with src/debug, src/release and the local.rnbox.host package.');
  }
}

export function verifyInjectedApk(namespace: string, badging: string, manifest: string) {
  const activities = manifest.split('E: activity ').slice(1);
  const window = activities.find(block => block.includes('"local.rnbox.host.MainActivity"'));
  if (!window?.includes('":injected"') || !manifest.includes('"' + namespace + '.MainApplication"') ||
      !badging.includes("launchable-activity: name='" + namespace + ".MainActivity'")) {
    throw failure('build', 'BUILD_FAILED', 'Could not verify app entry points or the Injected process in the APK',
      'Check Debug manifest merging and process settings.');
  }
}
