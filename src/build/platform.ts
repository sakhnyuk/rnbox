import type { Platform } from '../protocol.js';
import type { HostMode, PlatformAdapter } from './types.js';

export async function platformAdapter(platform: Platform): Promise<PlatformAdapter> {
  if (platform === 'android') return (await import('./android.js')).androidAdapter;
  const file = './ios.js';
  return (await import(file)).iosAdapter;
}

// The daemon owns the device in either generated host mode.
export interface Managed {
  hostMode?: HostMode;
  platform: Platform;
  key: string;
  root: string;
  device: string;
}
