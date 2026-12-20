import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { AdbError, emulatorAbi, emulatorSerial, listDevices, type Device } from '../adb.js';
import { DiagnosticError, issueFor, type EnvironmentCode, type EnvironmentIssue } from '../build/diagnostics.js';
import type { Check, ProbeContext } from '../build/types.js';

export const ndk = '27.1.12297006';
export const abi = 'arm64-v8a';
const probe = { sensitive: true, timeoutMs: 3000 };

export function environment({ env }: ProbeContext) {
  const JAVA_HOME = env.JAVA_HOME || '/opt/homebrew/opt/openjdk@21';
  const ANDROID_HOME = env.ANDROID_HOME || env.ANDROID_SDK_ROOT || join(homedir(), 'Library/Android/sdk');
  return {
    JAVA_HOME, ANDROID_HOME, ANDROID_SDK_ROOT: ANDROID_HOME,
    PATH: [dirname(process.execPath), join(JAVA_HOME, 'bin'), env.PATH].join(':'),
  };
}

export function failure(stage: EnvironmentIssue['stage'], code: EnvironmentCode,
  reason: string, hint: string, retryable = false) {
  return new DiagnosticError(issueFor('android', stage, code, reason, hint, retryable));
}

export async function check(name: string, read: () => string | Promise<string>): Promise<Check> {
  try { return { name, ok: true, value: await read() }; }
  catch (error) {
    if (!(error instanceof DiagnosticError)) throw error;
    return { name, ok: false, reason: error.issue.reason, issue: error.issue };
  }
}

function installed(path: string) {
  try { return statSync(path).isFile(); } catch { return false; }
}

export function sdk(root: string) {
  if (!installed(join(root, 'platforms/android-37.0/android.jar')) ||
      !installed(join(root, 'build-tools/37.0.0/aapt2'))) {
    throw failure('environment', 'SDK_MISSING', 'Отсутствует Android SDK Platform 37 или Build Tools 37.0.0',
      'Проверьте ANDROID_HOME и установите Platform 37 и Build Tools 37.0.0 через SDK Manager');
  }
  return 'Android SDK 37, Build Tools 37.0.0';
}

export function nativeTools(root: string) {
  if (!installed(join(root, 'ndk', ndk, 'ndk-build'))) {
    throw failure('environment', 'NDK_MISSING', 'Не найден Android NDK ' + ndk, 'Установите NDK ' + ndk + ' через SDK Manager');
  }
  return ndk;
}

export async function java(ctx: ProbeContext) {
  const { JAVA_HOME } = environment(ctx);
  let version: string;
  try { version = (await ctx.run(join(JAVA_HOME, 'bin/java'), ['--version'], probe)).stdout.trim(); }
  catch {
    ctx.signal?.throwIfAborted();
    throw failure('environment', 'JDK_MISSING', 'Не удалось запустить Java', 'Укажите путь к JDK 21 в JAVA_HOME');
  }
  if (!/^(openjdk|java) 21\b/.test(version)) {
    throw failure('environment', 'JDK_VERSION', 'Версия Java несовместима с профилем Android', 'Укажите JDK 21 в JAVA_HOME');
  }
  return version; // Used only in the build fingerprint. Do not print tool output.
}

async function adb(ctx: ProbeContext) {
  try {
    const { stdout } = await ctx.run('adb', ['version'], probe);
    const version = /^(?:Android Debug Bridge version|adb) (\d+\.\d+\.\d+)\b/.exec(stdout);
    if (version) return 'adb ' + version[1];
  } catch { ctx.signal?.throwIfAborted(); }
  throw failure('environment', 'ADB_MISSING', 'Не удалось проверить клиент adb', 'Установите SDK Platform Tools и добавьте adb в PATH');
}

async function avds(ctx: ProbeContext) {
  const emulator = join(environment(ctx).ANDROID_HOME, 'emulator/emulator');
  if (!installed(emulator)) throw failure('environment', 'EMULATOR_MISSING', 'Не найден Android Emulator',
    'Установите Android Emulator в SDK Manager и проверьте ANDROID_HOME');
  let stdout: string;
  try { ({ stdout } = await ctx.run(emulator, ['-list-avds'], probe)); }
  catch {
    ctx.signal?.throwIfAborted();
    throw failure('environment', 'AVD_LIST_FAILED', 'Не удалось получить список AVD', 'Проверьте emulator -list-avds и ANDROID_AVD_HOME', true);
  }
  if (!stdout.trim()) throw failure('device', 'NO_AVD', 'Нет настроенных AVD', 'Создайте Android Virtual Device с образом arm64-v8a');
  return 'AVD настроен';
}

async function devices(ctx: ProbeContext) {
  try { return (await listDevices(undefined, ctx)).filter(d => emulatorSerial.test(d.serial)); }
  catch (error) {
    ctx.signal?.throwIfAborted();
    if (error instanceof AdbError && error.kind === 'protocol') {
      throw failure('device', 'ADB_PROTOCOL', 'Неверный ответ сервера adb', 'Проверьте порт и версию локального сервера adb', true);
    }
    throw failure('device', 'ADB_UNAVAILABLE', 'Локальный сервер adb недоступен',
      'Проверьте локальный порт adb и запустите сервер вручную без переадресации', true);
  }
}

function validateSerial(requested?: string) {
  if (requested !== undefined && !emulatorSerial.test(requested)) {
    throw failure('device', 'DEVICE_INVALID', 'Неверный идентификатор Android Emulator', 'Укажите --device emulator-<порт>', false);
  }
}

function choose(list: Device[], requested?: string) {
  const candidates = list.filter(d => d.state === 'device');
  const ids = candidates.map(d => d.serial).slice(0, 16);
  const reject = (code: EnvironmentCode, reason: string, hint: string, retryable = true): never => {
    throw new DiagnosticError({ ...issueFor('android', 'device', code, reason, hint, retryable), candidates: ids });
  };
  if (requested === undefined && candidates.length > 1) {
    return reject('DEVICE_AMBIGUOUS', 'Доступно несколько эмуляторов', 'Укажите --device <serial> из списка доступных', false);
  }
  const target = requested !== undefined ? list.find(d => d.serial === requested) : candidates[0] ?? list[0];
  if (!target) return reject('DEVICE_NOT_FOUND', 'Выбранный эмулятор отсутствует в adb', 'Проверьте --device и состояние эмулятора', false);
  if (target.state === 'device') return target.serial;
  if (target.state === 'offline') return reject('DEVICE_OFFLINE', 'Эмулятор в состоянии offline', 'Дождитесь подключения эмулятора к adb');
  if (target.state === 'unauthorized') {
    return reject('DEVICE_UNAUTHORIZED', 'Нет разрешения на отладку через adb', 'Подтвердите разрешение на отладку на эмуляторе');
  }
  return reject('DEVICE_UNAVAILABLE', 'Эмулятор недоступен', 'Проверьте состояние эмулятора и adb');
}

// Connection loss does not justify selecting a replacement or opening a shell.
export function probeDevice(ctx: ProbeContext, serial: string) {
  return check('device', async () => {
    validateSerial(serial);
    return choose(await devices(ctx), serial);
  });
}

export async function device(ctx: ProbeContext, requested?: string) {
  validateSerial(requested);
  const list = await devices(ctx);
  if (!list.length && requested === undefined) {
    await avds(ctx);
    throw failure('device', 'DEVICE_STOPPED', 'Нет подключённых эмуляторов', 'Запустите AVD arm64-v8a и дождитесь подключения к adb', false);
  }
  const serial = choose(list, requested);
  let actual: string;
  try { actual = await emulatorAbi(serial, ctx); }
  catch {
    ctx.signal?.throwIfAborted();
    // A target can disappear between enumeration and transport selection.
    choose(await devices(ctx), serial);
    throw failure('device', 'DEVICE_UNAVAILABLE', 'Не удалось проверить ABI эмулятора', 'Дождитесь полной загрузки Android', true);
  }
  if (actual !== abi) throw failure('device', 'DEVICE_ABI', 'Несовместимая ABI эмулятора', 'Выберите эмулятор arm64-v8a');
  return serial;
}

export async function preflight(ctx: ProbeContext, requested?: string): Promise<Check[]> {
  const { ANDROID_HOME } = environment(ctx);
  const checks = await Promise.all([
    check('java', async () => { await java(ctx); return 'JDK 21'; }),
    check('android-37.0', () => sdk(ANDROID_HOME)),
    check('ndk', () => nativeTools(ANDROID_HOME)),
    check('adb', () => adb(ctx)),
    check('device', () => device(ctx, requested)),
  ]);
  // Even without a running adb daemon, doctor can independently inspect local AVDs.
  if (checks.some(c => !c.ok && c.issue?.code === 'ADB_UNAVAILABLE')) checks.push(await check('avd', () => avds(ctx)));
  return checks;
}
