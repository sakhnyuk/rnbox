import { parseArgs } from 'node:util';
import { z } from 'zod';
import { AppError, status } from '../app/index.js';
import { projectRoot } from '../app/registry.js';
import { doctor } from './doctor.js';

function parse([command, ...args]: string[]) {
  if (command !== 'doctor' && command !== 'verify') return;
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    project: { type: 'string' }, json: { type: 'boolean' }, target: { type: 'string' },
  } });
  if (tokens.length !== Object.keys(values).length || !(values.project ?? '.').trim()) return;
  if (values.target !== undefined && (command === 'doctor' || !z.uuid().safeParse(values.target).success)) return;
  return { command, project: values.project, target: values.target };
}

export function verification(live: Awaited<ReturnType<typeof status>>, target?: string) {
  if ('code' in live) return { ready: false, code: live.code, hint: live.hint, targets: live.targets, choices: live.choices };
  if (!live.connected) return { ready: false, code: 'DISCONNECTED' };
  if (live.mode !== 'embedded') return { ready: false, code: 'NO_TARGET', hint: 'Select an Embedded Debug app.' };
  const { mode, targetId, runtime, connectionId, platform, appId, bridgeVersion, capabilities, limitations,
    networkSources, networkInspector } = live;
  if ((target && target !== targetId) || !targetId || !runtime || !connectionId)
    return { ready: false, code: 'STALE_TARGET' };
  const snapshot = { mode, targetId, runtime, connectionId, platform, appId, bridgeVersion, capabilities, limitations,
    networkSources, networkInspector };
  if (!Object.values(capabilities).some(Boolean)) return {
    ready: false, code: 'UNSUPPORTED', hint: 'Check the live capabilities and limitations for this Debug app.', status: snapshot,
  };
  return { ready: true, status: snapshot };
}

export async function setupCommand(args: string[]): Promise<number> {
  function print(value: unknown, exit: number) {
    console.log(JSON.stringify(value, null, args.includes('--json') ? undefined : 2));
    return exit;
  }
  let options;
  try { options = parse(args); } catch { /* Avoid echoing untrusted arguments. */ }
  if (!options) return print({ code: 'INVALID_SETUP_REQUEST',
    hint: 'Use embedded doctor or embedded verify [--target <id>] with optional --project <path> and --json.' }, 2);
  try {
    const project = projectRoot(options.project);
    if (options.command === 'doctor') {
      const report = doctor(project);
      return print(report, report.ok ? 0 : 1);
    }
    const targetId = options.target;
    const result = verification(await status({ project, ...(targetId && { targetId }) }), targetId);
    return print(result, result.ready ? 0 : 1);
  } catch (error) {
    if (error instanceof AppError) return print({ code: error.code, hint: error.hint }, 1);
    return print({ code: 'SETUP_ANALYSIS_FAILED', hint: 'Check the project directory and its package.json.' }, 1);
  }
}
