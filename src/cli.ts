import { createRequire } from 'node:module';
import type { UpdateInput } from './updates/index.js';

// Reading local package metadata must work without loading the SDKs or an app.
async function input({ connected }: { connected: boolean }): Promise<UpdateInput> {
  const { readInstalledPackages } = await import('./skills/index.js');
  const installed = readInstalledPackages();
  if (connected) {
    try {
      const { connect } = await import('./app/index.js');
      const app = await connect();
      try {
        const { mode, connected, bridgeVersion } = await app.status({ timeoutMs: 2000 });
        // Both adapters require an exact protocol match before reporting connected.
        if (connected) {
          const protocol = mode === 'embedded' ? bridgeVersion : 1;
          if (protocol === undefined) return { installed };
          return { installed, bridge: { mode, protocol } };
        }
      } finally { await app.close(); }
    } catch { /* Discovery or a failed handshake cannot establish a protocol version. */ }
  }
  return { installed };
}

export async function main(args: string[]): Promise<number> {
  if (args.length === 1 && (args[0] === '--version' || args[0] === '-v')) {
    console.log(createRequire(import.meta.url)('rnbox/package.json').version);
    return 0;
  }
  if (args[0] !== 'skills' && args[0] !== 'updates') return (await import('./runtime-cli.js')).main(args);
  const meta = args[0] === 'skills' && args[1] === 'meta';
  try {
    if (args[0] === 'updates') {
      const { updatesCommand } = await import('./updates/index.js');
      return updatesCommand(args.slice(1), input);
    }
    if (meta) {
      const { metaCommand } = await import('./embedded-setup/index.js');
      return metaCommand(args.slice(2));
    }
    const { skillsCommand } = await import('./skills/index.js');
    return skillsCommand(args.slice(1), {
      updates: async installed => (await import('./updates/index.js')).scheduleUpdates({ installed }),
    });
  } catch {
    // A damaged installation can prevent even the command's error handler from loading.
    const error = { code: 'PACKAGE_INVALID', hint: 'Check the build and dependencies of the trusted RNBox installation.' };
    if (args.includes('--json')) console.log(JSON.stringify({ ok: false, op: meta ? 'skills meta' : args[0], error }));
    else console.error(error.hint);
    return 1;
  }
}
