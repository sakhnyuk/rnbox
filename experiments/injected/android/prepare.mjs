import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const revision = 'e954cb9059af9c512f0d23f438701953fe2fc54f';
const here = import.meta.dirname;
const host = join(here, '../../../host/android/app/src');
const read = path => readFileSync(path, 'utf8');
const template = name => read(join(here, name));
const relay = 'java/com/relaytasks';
const runtime = 'java/local/rnbox/host';

export function verifyInput(project) {
  const git = (...args) => execFileSync('git', ['--no-optional-locks', '-C', project, ...args], {encoding: 'utf8'}).trim();
  assert.equal(git('rev-parse', 'HEAD'), revision, 'Unexpected Relay revision');
  assert.equal(git('status', '--porcelain'), '', 'Expected a clean Relay checkout');
}

// The caller supplies a fresh private temporary directory. Never edit project.
export function control(project, root) {
  verifyInput(project);
  mkdirSync(root, {mode: 0o700});
  const archive = execFileSync('git', ['-C', project, 'archive', revision], {maxBuffer: 16 * 1024 ** 2});
  execFileSync('tar', ['-xf', '-', '-C', root], {input: archive});
  const app = join(root, 'android/app');
  const debug = join(app, 'src/debug', relay);
  const release = join(app, 'src/release', relay);
  mkdirSync(debug, {recursive: true});
  mkdirSync(release, {recursive: true});
  for (const file of ['MainActivity.kt', 'MainApplication.kt']) {
    renameSync(join(app, 'src/main', relay, file), join(release, file));
  }
  const application = replaceOnce(read(join(release, 'MainApplication.kt')),
    '  override val reactHost', '  internal val startup = Startup()\n\n  override val reactHost');
  const registered = replaceOnce(application, '// add(MyReactNativePackage())', 'add(InjectedProbePackage())');
  writeFileSync(join(debug, 'MainApplication.kt'), replaceOnce(registered,
    '    loadReactNative(this)', '    loadReactNative(this)\n    startup.applicationReady = true'));
  writeFileSync(join(debug, 'MainActivity.kt'), replaceOnce(read(join(release, 'MainActivity.kt')),
    '    super.onCreate(savedInstanceState)',
    '    (application as MainApplication).startup.activityReady = true\n    super.onCreate(savedInstanceState)'));
  cpSync(join(here, 'InjectedProbe.kt'), join(debug, 'InjectedProbe.kt'));
  const gradle = join(app, 'build.gradle');
  writeFileSync(gradle, read(gradle) + '\nandroid.buildTypes.debug.applicationIdSuffix = ".control"\n');
}

function replaceOnce(source, anchor, replacement) {
  const parts = source.split(anchor);
  assert.equal(parts.length, 2, 'Expected exactly one occurrence of ' + anchor);
  return parts.join(replacement);
}

// Accept only the pinned Relay factory. Keep its whole package expression, including manual adds.
export function adaptApplication(source) {
  const expression = source.match(/^        PackageList\(this\)\.packages\.apply \{\n(?:          .*\n|\n)*        \}/gm);
  assert.equal(expression?.length, 1, 'Expected Relay package factory');
  const factory = expression[0];
  const adapted = replaceOnce(source,
    `  override val reactHost: ReactHost by lazy {
    getDefaultReactHost(
      context = applicationContext,
      packageList =
${factory},
    )
  }`,
    `  private val sessions by lazy { isSessionProcess() }
  internal val sessionHosts = SessionHosts<ReactHost>()
  internal fun packagesForHost() =
${factory}

  private val ordinaryHost: ReactHost by lazy {
    getDefaultReactHost(context = applicationContext, packageList = packagesForHost())
  }

  override val reactHost: ReactHost?
    get() = if (sessions) sessionHosts.current else ordinaryHost`);
  const imports = replaceOnce(adapted, 'package com.relaytasks', `package com.relaytasks

import local.rnbox.host.SessionHosts
import local.rnbox.host.isSessionProcess
import local.rnbox.host.prepareSessions`);
  return replaceOnce(imports, '    loadReactNative(this)', `    loadReactNative(this)
    if (sessions) prepareSessions()`);
}

function sessionWindow(source) {
  // Keep the transport, lifecycle and UI from the same checkout as Sessions.
  const body = source.split('class MainActivity : AppCompatActivity() {');
  assert.equal(body.length, 2, 'Expected host window');
  const imports = body[0].split('class HostApplication : Application(), ReactApplication {');
  assert.equal(imports.length, 2, 'Expected host application');
  let window = imports[0] + `import com.relaytasks.BuildConfig

class MainActivity : com.relaytasks.MainActivity() {
    override fun createReactActivityDelegate(): com.facebook.react.ReactActivityDelegate = SessionDelegate(this)
` + body[1];
  window = replaceOnce(window, '        super.onCreate(null)',
    '        val request = intent.takeRequest(cacheDir)\n        super.onCreate(null)');
  window = replaceOnce(window, '        connect(intent)\n    }\n\n    override fun onNewIntent(intent: Intent) {',
    '        connect(request)\n    }\n\n    override fun onNewIntent(intent: Intent) {\n        val request = intent.takeRequest(cacheDir)');
  return replaceOnce(window, `        connect(intent)
    }

    private fun connect(intent: Intent) {
        if (!BuildConfig.DEBUG || intent.action != Intent.ACTION_VIEW) return
        val link = intent.getStringExtra("rnboxConnect") ?: intent.dataString
        intent.removeExtra("rnboxConnect")
        val request = connectionRequest(link.orEmpty())
        intent.data = null // Do not expose the connection link to app code via Linking.`,
    `        connect(request)
    }

    private fun connect(request: Request?) {`);
}

export function inject(root) {
  const app = join(root, 'android/app');
  const debug = join(app, 'src/debug');
  const application = join(debug, relay, 'MainApplication.kt');
  const activity = join(debug, relay, 'MainActivity.kt');
  const manifest = join(debug, 'AndroidManifest.xml');
  const gradle = join(app, 'build.gradle');
  const output = join(debug, runtime);
  const input = join(host, 'main', runtime);

  const changes = new Map([
    [application, adaptApplication(read(application))],
    [activity, replaceOnce(read(activity), 'class MainActivity : ReactActivity()', 'open class MainActivity : ReactActivity()')],
    [manifest, replaceOnce(read(manifest), ' />\n</manifest>', '>\n' + template('activity.xml') + '    </application>\n</manifest>')],
    [gradle, replaceOnce(read(gradle), '".control"', '".injected"') + template('debug.gradle')],
    [join(output, 'MainActivity.kt'), sessionWindow(read(join(input, 'MainActivity.kt')))],
    [join(output, 'AndroidRuntime.kt'), replaceOnce(read(join(input, 'AndroidRuntime.kt')),
      'PackageList(activity.application).packages', '(activity.application as HostApplication).packagesForHost()')],
  ]);

  cpSync(input, output, {recursive: true, force: false, errorOnExist: true});
  for (const [file, contents] of changes) writeFileSync(file, contents);
  cpSync(join(host, 'storage', runtime, 'SessionStoragePackage.kt'), join(output, 'SessionStoragePackage.kt'));
  for (const file of ['SessionDelegate.kt', 'ConnectionLink.kt', 'SessionProcess.kt']) {
    cpSync(join(here, file), join(output, file));
  }
  const tests = join(app, 'src/testDebug');
  for (const folder of ['test', 'storageTest']) cpSync(join(host, folder), tests, {recursive: true});
  cpSync(join(here, 'InjectionTest.kt'), join(tests, runtime, 'InjectionTest.kt'));
}
