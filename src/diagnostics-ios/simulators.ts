import { z } from 'zod';
import { DiagnosticError, issueFor } from '../build/diagnostics.js';
import type { ProbeContext } from '../build/types.js';

const errors = {
  NO_RUNTIME: ['Не установлена среда iOS Simulator 16+.', 'Установите iOS Simulator 16 или новее в Xcode.'],
  RUNTIME_UNAVAILABLE: ['Среда iOS Simulator недоступна.', 'Проверьте совместимость установленной среды с выбранным Xcode.'],
  NO_DEVICES: ['Нет созданных симуляторов iOS 16+.', 'Создайте и запустите симулятор iOS в Xcode.'],
  DEVICE_STOPPED: ['Симулятор iOS выключен.', 'Запустите выбранный симулятор iOS.'],
  DEVICE_UNAVAILABLE: ['Симулятор iOS недоступен.', 'Проверьте состояние симулятора в Xcode и дождитесь полной загрузки.'],
  DEVICE_AMBIGUOUS: ['Запущено несколько симуляторов iOS.', 'Выберите один из доступных UDID через --device.'],
  DEVICE_NOT_FOUND: ['Симулятор iOS 16+ с указанным UDID не найден.', 'Проверьте UDID через xcrun simctl list devices.'],
  DEVICE_INVALID: ['Требуется UDID симулятора iOS.', 'Укажите UUID устройства из xcrun simctl list devices.'],
  SIMCTL_FAILED: ['Не удалось получить список симуляторов через simctl.', 'Проверьте активный Xcode и доступность CoreSimulator.'],
} as const;

export function deviceError(code: keyof typeof errors, candidates?: string[]) {
  const [reason, hint] = errors[code];
  const issue = issueFor('ios', 'device', code, reason, hint, code === 'SIMCTL_FAILED' || code === 'DEVICE_UNAVAILABLE');
  if (candidates) issue.candidates = candidates.slice(0, 16);
  return new DiagnosticError(issue);
}

const inventory = z.object({
  runtimes: z.array(z.object({ identifier: z.string(), isAvailable: z.boolean() })).optional(),
  devices: z.record(z.string(), z.array(z.object({
    udid: z.uuid(), state: z.string(), isAvailable: z.boolean(),
  }))),
});

function supported(identifier: string) {
  const version = /^com\.apple\.CoreSimulator\.SimRuntime\.iOS-(\d+)(?:-\d+)*$/.exec(identifier);
  return !!version && Number(version[1]) >= 16;
}

// Read both lists from the same snapshot. Filtering "available" in simctl
// would erase the distinction between a missing runtime and a disabled one.
function chooseSimulator(stdout: string, requested?: string) {
  let json: unknown;
  try { json = JSON.parse(stdout); } catch { throw deviceError('SIMCTL_FAILED'); }
  const result = inventory.safeParse(json);
  if (!result.success) throw deviceError('SIMCTL_FAILED');
  const { devices, runtimes } = result.data;
  const installed = runtimes?.filter(r => supported(r.identifier));
  if (installed && !installed.length) throw deviceError('NO_RUNTIME');
  const available = installed?.filter(r => r.isAvailable).map(r => r.identifier);
  if (available && !available.length) throw deviceError('RUNTIME_UNAVAILABLE');

  const matches = Object.entries(devices).flatMap(([identifier, list]) =>
    supported(identifier) ? list.filter(d => requested === undefined ||
      requested.toLowerCase() === d.udid.toLowerCase()).map(device => ({ identifier, device })) : []);
  if (!matches.length) {
    if (requested !== undefined) throw deviceError('DEVICE_NOT_FOUND');
    throw deviceError(installed ? 'NO_DEVICES' : 'SIMCTL_FAILED');
  }
  const candidates = matches.filter(({ identifier }) => !available || available.includes(identifier));
  if (!candidates.length) throw deviceError('RUNTIME_UNAVAILABLE');
  const usable = candidates.map(c => c.device).filter(d => d.isAvailable);
  const booted = usable.filter(d => d.state === 'Booted');
  if (booted.length > 1) throw deviceError('DEVICE_AMBIGUOUS', booted.map(d => d.udid));
  if (booted[0]) return booted[0].udid;
  if (usable.length && usable.every(d => d.state === 'Shutdown')) throw deviceError('DEVICE_STOPPED');
  throw deviceError('DEVICE_UNAVAILABLE');
}

export async function selectDevice(ctx: ProbeContext, requested?: string) {
  ctx.signal?.throwIfAborted();
  if (requested !== undefined && !z.uuid().safeParse(requested).success) throw deviceError('DEVICE_INVALID');
  const { stdout } = await ctx.run('xcrun', ['simctl', 'list', '--json'], {
    sensitive: true, timeoutMs: 5000,
  }).catch(() => {
    ctx.signal?.throwIfAborted();
    throw deviceError('SIMCTL_FAILED');
  });
  ctx.signal?.throwIfAborted();
  return chooseSimulator(stdout, requested);
}
