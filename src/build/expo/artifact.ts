import type { ExpoConfig } from './profile.js';

// expo-localization 58.0.5 writes only false on iOS. The native default is true.
export function verifyIOSRTL(config: ExpoConfig, value: unknown) {
  const expected = config.plugins[2]?.[1].supportsRTL;
  if ((value !== undefined && typeof value !== 'boolean') || (value ?? true) !== (expected ?? true)) {
    throw new Error('Info.plist does not match expo-localization.supportsRTL');
  }
}

export function verifyAndroidManifest(config: ExpoConfig, xml: string) {
  const schemes = [...xml.matchAll(/android:scheme\([^)]*\)="([^"]+)"/g)].map(match => match[1]!);
  if (!schemes.includes('rnbox') || schemes.some(scheme => scheme.startsWith('exp+'))) {
    throw new Error('Invalid Expo URL schemes in the APK');
  }
  const expected = config.plugins[2]?.[1].supportsRTL;
  if (expected === undefined) return;
  const raw = /android:supportsRtl\([^)]*\)=\(type 0x12\)0x([a-f\d]+)/i.exec(xml);
  if (!raw || (parseInt(raw[1]!, 16) !== 0) !== expected) {
    throw new Error('AndroidManifest.xml does not match expo-localization.supportsRTL');
  }
}
