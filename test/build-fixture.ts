import type { Project, Run, RunOptions } from '../src/build/types.js';
import type { Platform } from '../src/protocol.js';

export function fixtureProject(root: string, platform: Platform, profile: 'plain' | 'relay'): Project {
  const relay = profile === 'relay';
  const modules: Project['modules'] = relay ? {
    'react-native-screens': '4.31.0',
    'react-native-safe-area-context': '5.11.1',
    '@react-native-async-storage/async-storage': '2.2.0',
  } : {};
  const native: Project['native'] = {};
  for (const [name, version] of Object.entries(modules)) {
    const dir = 'node_modules/' + name;
    native[name] = { root: dir, version, requires: [], codegen: null,
      ...(platform === 'android' ? { android: { sourceDir: dir + '/android' } }
        : { ios: { podspecPath: dir + '/Example.podspec' } }) };
  }
  return {
    root, platform, componentName: 'Example', modules, native,
    features: { screens: relay, safeArea: relay, asyncStorage: relay },
  };
}

export function fixtureRun(respond: Run) {
  const calls: { file: string; args: readonly string[]; options: RunOptions }[] = [];
  const run: Run = (file, args, options = {}) => {
    calls.push({ file, args, options });
    return respond(file, args, options);
  };
  return { run, calls };
}
