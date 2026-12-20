import { fixtureProject } from './build-fixture.js';

export function iosModule(name: string, version: string, pod: string, codegen: string | null, requires: string[] = []) {
  const root = 'node_modules/' + name;
  return { version, root, codegen, requires, ios: { podspecPath: root + '/' + pod + '.podspec' } };
}

export const relay = fixtureProject('.', 'ios', 'relay');
for (const [name, pod, codegen] of [
  ['react-native-screens', 'RNScreens', 'rnscreens'],
  ['react-native-safe-area-context', 'react-native-safe-area-context', 'safeareacontext'],
  ['@react-native-async-storage/async-storage', 'RNCAsyncStorage', 'rnasyncstorage'],
] as const) {
  relay.native[name] = iosModule(name, relay.modules[name]!, pod, codegen);
}
