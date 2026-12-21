import { verifyAndroidManifest } from './expo/artifact.js';
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { abi, check, device, environment, failure, java, nativeTools, ndk, preflight, probeDevice, sdk }
  from '../diagnostics-android/environment.js';
import { hostAppId } from './hosts.js';
import { injectAndroid, verifyInjectedApk } from './android/inject.js';
import { analyzeAndroid } from './android/project.js';
import { checkAndroidBuild } from './android/autolinking.js';
import { DiagnosticError } from './diagnostics.js';
import { digest, tree } from './files.js';
import type { BuildContext, Context, PlatformAdapter } from './types.js';

function project(ctx: Context) {
  const candidate = analyzeAndroid(ctx)[ctx.host ?? 'managed'];
  if (!candidate.ok) throw new DiagnosticError(candidate.issue);
  return 'Hermes, Fabric';
}

async function tools(ctx: Context) {
  const gradleHome = ctx.env.GRADLE_USER_HOME || join(homedir(), '.gradle');
  const settings: Record<string, string> = {};
  for (const name of ['gradle.properties', 'init.gradle', 'init.gradle.kts', 'init.d']) {
    const file = join(gradleHome, name);
    if (existsSync(file)) settings[name] = tree(file).sha256;
  }
  const { ANDROID_HOME } = environment(ctx);
  const version = await java(ctx);
  sdk(ANDROID_HOME);
  nativeTools(ANDROID_HOME);
  const revision = (path: string) => digest(readFileSync(join(ANDROID_HOME, path, 'source.properties'), 'utf8'));
  return {
    ...settings, java: digest(version), sdk: revision('platforms/android-37.0'), buildTools: revision('build-tools/37.0.0'),
    ndk: revision('ndk/' + ndk), abi, configuration: 'Debug', engine: 'Hermes', architecture: 'Fabric',
  };
}

export const androidAdapter: PlatformAdapter = {
  platform: 'android',
  adapterVersion: 'android-1',
  async analyze(ctx) { return analyzeAndroid(ctx); },
  preflight,
  probeDevice,
  async doctor(ctx, requested) {
    return [await check('android', () => project(ctx)), ...await preflight(ctx, requested)];
  },
  selectDevice: device,
  async fingerprint(ctx) {
    project(ctx);
    try { return await tools(ctx); }
    catch (error) {
      ctx.signal?.throwIfAborted();
      if (error instanceof DiagnosticError) throw error;
      throw failure('fingerprint', 'FINGERPRINT_FAILED', 'Could not verify Android build settings',
        'Check access to Gradle files and SDK and NDK metadata');
    }
  },
  async build(ctx) {
    try { return await build(ctx); }
    catch (error) {
      ctx.signal?.throwIfAborted();
      if (error instanceof DiagnosticError) throw error;
      throw failure('build', 'BUILD_FAILED', 'Could not build or verify the host APK',
        'Check Gradle dependencies, autolinking, applicationId and the arm64-v8a ABI');
    }
  },
  async installAndConnect(ctx) {
    const args = ['-s', ctx.device];
    const appId = hostAppId[ctx.host ?? 'managed'];
    const port = /^rnbox:\/\/connect\?port=(\d{1,5})&token=[a-f0-9]{64}$/.exec(ctx.connectUrl)?.[1];
    if (!port || Number(port) < 1 || Number(port) > 65535) {
      throw failure('launch', 'LAUNCH_FAILED', 'Invalid connection link', 'Restart RNBox');
    }
    try {
      const install = await ctx.run('adb', [...args, 'install', '-r', ctx.artifact], { timeoutMs: 120_000, sensitive: true });
      if (!/^Success\s*$/m.test(install.stdout)) throw new Error();
    } catch {
      ctx.signal?.throwIfAborted();
      throw failure('install', 'INSTALL_FAILED', 'Could not install the RNBox APK',
        'Check the emulator connection, available space and signing compatibility');
    }
    try {
      // shell -T keeps stdin byte-exact. Only the completed private file
      // is visible to the activity. No Intent, argv or env carries the token.
      const stage = 'run-as ' + appId + ' sh -c "umask 077 && mkdir -p cache && cd cache && ' +
        'rm -f rnbox-connect.tmp && set -C && cat > rnbox-connect.tmp && mv -f rnbox-connect.tmp rnbox-connect.once"';
      await ctx.run('adb', [...args, 'shell', '-T', stage], { sensitive: true, input: ctx.connectUrl });
      const launch = await ctx.run('adb', [...args, 'shell', 'am', 'start', '-W', '-n',
        appId + '/local.rnbox.host.MainActivity', '-a', 'android.intent.action.VIEW'], { sensitive: true });
      if (!/^Status: ok\s*$/m.test(launch.stdout) || /^Error(:| type )/m.test(launch.stdout)) throw new Error();
    } catch {
      await ctx.run('adb', [...args, 'shell', 'run-as', appId, 'rm', '-f',
        'cache/rnbox-connect.tmp', 'cache/rnbox-connect.once'], { sensitive: true }).catch(() => {});
      ctx.signal?.throwIfAborted();
      throw failure('launch', 'LAUNCH_FAILED', 'Could not confirm that the RNBox activity started',
        'Check run-as access to the Debug APK and the activity state on the emulator');
    }
  },
};

async function build(ctx: BuildContext) {
  if (!/^[a-f0-9]{64}$/.test(ctx.key)) throw new Error('Invalid Android build key');
  const appId = hostAppId[ctx.host ?? 'managed'];
  const namespace = ctx.host === 'injected' ? injectAndroid(ctx) : undefined;
  const cwd = join(ctx.hostDir, 'android');
  const env = environment(ctx);
  await ctx.run('./gradlew', [
    '--no-daemon', '--console=plain', '-PreactNativeArchitectures=' + abi,
    '-PrnboxKey=' + ctx.key, '-PrnboxStorage=' + ctx.project.features.asyncStorage,
    ':app:testDebugUnitTest', ':app:assembleDebug',
  ], { cwd, env, timeoutMs: 1_200_000, sensitive: true }).catch(() => {
    throw failure('build', 'BUILD_FAILED', 'Gradle did not finish the tests or Android build',
      'Check module, Codegen and CMake compatibility in a standard arm64-v8a build');
  });
  const relativePath = 'app-debug.apk';
  const apk = join(cwd, 'app/build/outputs/apk/debug', relativePath);
  const aapt = join(env.ANDROID_HOME, 'build-tools/37.0.0/aapt');
  const { stdout } = await ctx.run(aapt, ['dump', 'badging', apk], { env, sensitive: true });
  if (!stdout.includes("package: name='" + appId + "'") || !/^native-code: 'arm64-v8a'\s*$/m.test(stdout)) {
    throw new Error('Incorrect applicationId or ABI in the APK');
  }
  const contents = await ctx.run(aapt, ['list', apk], { env, sensitive: true });
  checkAndroidBuild(ctx.hostDir, ctx.project.native, contents.stdout);
  if (namespace) {
    const xml = await ctx.run(aapt, ['dump', 'xmltree', apk, 'AndroidManifest.xml'], { env, sensitive: true });
    verifyInjectedApk(namespace, stdout, xml.stdout);
  }
  if (ctx.project.expo) {
    const xml = await ctx.run(aapt, ['dump', 'xmltree', apk, 'AndroidManifest.xml'], { env, sensitive: true });
    verifyAndroidManifest(ctx.project.expo.config, xml.stdout);
    const provider = readFileSync(join(ctx.hostDir,
      'node_modules/expo/android/build/generated/expo/src/main/java/expo/modules/ExpoModulesPackageList.kt'), 'utf8');
    // SDK 58 discovers v2 modules in a Kotlin compiler pass, outside the v1 package list.
    const v2 = readFileSync(join(ctx.hostDir,
      'node_modules/expo/android/build/tmp/kotlin-classes/debug/expo/modules/ExpoModulesV2ModuleList.class'));
    const crypto = !!ctx.project.expo.packages['expo-crypto'];
    if (v2.includes('expo/modules/crypto/CryptoModule') !== crypto ||
        !provider.includes('expo.modules.localization.LocalizationModule::class.java') ||
        /DevLauncher|DevMenu/.test(provider) || v2.includes('DevLauncher') || v2.includes('DevMenu') ||
        provider.includes('expo.modules.crypto.aes.AesCryptoModule::class.java') !== crypto) {
      throw failure('build', 'BUILD_FAILED', 'ExpoModulesPackageList does not match Expo autolinking',
        'Check the generated Expo module list and Gradle dependencies');
    }
  }
  copyFileSync(apk, join(ctx.outDir, relativePath));
  return { relativePath, appId };
}
