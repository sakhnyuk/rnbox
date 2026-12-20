import { createConnection } from 'node:net';

export interface Device {
  serial: string;
  state: string;
}

interface AdbOptions {
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export const emulatorSerial = /^emulator-[0-9]{1,6}$/;

export class AdbError extends Error {
  constructor(readonly kind: 'server' | 'protocol' | 'config' | 'transport', reason: string) {
    super(reason);
  }
}

function serverPort(env: NodeJS.ProcessEnv, port?: number) {
  if (port === undefined && (env.ADB_SERVER_SOCKET || env.ANDROID_ADB_SERVER_ADDRESS)) {
    throw new AdbError('config', 'Поддерживается только локальный сервер adb без переадресации');
  }
  const value = String(port ?? env.ANDROID_ADB_SERVER_PORT ?? 5037);
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
    throw new AdbError('config', 'Некорректный порт adb, укажите число от 1 до 65535');
  }
  return Number(value);
}

// The adb client can start or replace the daemon. Send only these read-only
// requests to an existing local server and never forward a FAIL payload.
async function query(options: AdbOptions, port?: number, serial?: string) {
  const { signal, env = process.env } = options;
  signal?.throwIfAborted();
  const socket = createConnection({ host: '127.0.0.1', port: serverPort(env, port), signal });
  const timer = setTimeout(() => socket.destroy(new AdbError('server', 'Таймаут ответа adb')), 3000);
  const invalid = new AdbError('protocol', 'Неверный ответ adb');
  const send = (command: string) => socket.write(command.length.toString(16).padStart(4, '0') + command);
  try {
    let data = Buffer.alloc(0);
    let shell = false;
    send(serial ? 'host:transport:' + serial : 'host:devices');
    for await (const chunk of socket) {
      if (data.length + chunk.length > (serial ? 256 : 65543)) throw invalid;
      data = Buffer.concat([data, chunk]);
      if (data.length < 4) continue;
      if (data.toString('utf8', 0, 4) !== 'OKAY') {
        if (serial) throw new AdbError('transport', 'Не удалось проверить ABI эмулятора');
        throw invalid;
      }
      if (serial) {
        if (!shell) {
          if (data.length !== 4) throw invalid;
          shell = true;
          data = Buffer.alloc(0);
          send('shell:getprop ro.product.cpu.abi');
        }
        continue; // Legacy shell streams until EOF, without a length prefix.
      }
      if (data.length < 8) continue;
      const header = data.toString('utf8', 4, 8);
      if (!/^[\da-f]{4}$/i.test(header)) throw invalid;
      const end = 8 + parseInt(header, 16);
      if (data.length > end) throw invalid;
      if (data.length === end) return data.toString('utf8', 8);
    }
    if (shell && data.length > 4) {
      const abi = data.toString('utf8', 4).trim();
      if (/^[a-z0-9_-]{1,32}$/.test(abi)) return abi;
    }
    throw invalid;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof AdbError) throw error;
    throw new AdbError('server', 'Не удалось подключиться к локальному серверу adb');
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}

export async function emulatorAbi(serial: string, options: AdbOptions) {
  if (!emulatorSerial.test(serial)) throw new AdbError('config', 'Ожидался идентификатор эмулятора');
  return query(options, undefined, serial);
}

export async function listDevices(port?: number, options: AdbOptions = {}): Promise<Device[]> {
  const payload = await query(options, port);
  const devices: Device[] = [];
  const seen = new Set<string>();
  for (const line of payload.split('\n')) {
    if (!line) continue;
    const [serial, state, extra] = line.split('\t');
    if (!serial || !state || extra !== undefined || seen.has(serial) || /[\x00-\x1f\x7f]/.test(line.replace('\t', ''))) {
      throw new AdbError('protocol', 'Неверный список устройств adb');
    }
    seen.add(serial);
    devices.push({ serial, state });
  }
  return devices;
}

export function selectDevice(devices: Device[], serial?: string): string {
  const candidates = devices.filter(d => serial !== undefined ? d.serial === serial : d.state === 'device');
  const [candidate] = candidates;
  if (!candidate || candidate.state !== 'device') throw new Error('Устройство Android недоступно');
  if (candidates.length > 1) throw new Error('Укажите --device <serial>');
  return candidate.serial;
}
