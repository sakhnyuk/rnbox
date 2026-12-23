import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { AppError } from '@rnbox/client';
import { installations } from '../app/registry.js';
import { apply, remove, verify } from './lifecycle.js';
import { installedExpoReport } from './expo-replay.js';
import { expoPluginPath, planRequest, type Observations } from './contracts.js';
import { analyzeEmbedded } from './doctor.js';
import { planEmbedded } from './plan.js';
import { standaloneState } from './meta.js';
import { publicPlan, publicPolicy, readNetwork } from './network.js';
import { Store } from './storage.js';
import { checkTraceSites, exists, overlap, prepare, traceSites, SetupError } from './changes.js';

function parse(args: string[]) {
  const [command, ...rest] = args;
  const { values, tokens } = parseArgs({
    args: rest, tokens: true, options: {
      project: { type: 'string' }, json: { type: 'boolean' }, platform: { type: 'string' },
      operations: { type: 'string' }, 'test-data': { type: 'boolean' }, device: { type: 'string' },
      'network-policy': { type: 'string' }, target: { type: 'string' }, port: { type: 'string' }, plan: { type: 'string' },
    },
  });
  const names = tokens.filter(t => t.kind === 'option').map(t => t.name);
  if (new Set(names).size !== names.length || tokens.length !== names.length) return;
  const project = values.project ?? '.';
  if (!project.trim()) return;
  if (command === 'doctor' || command === 'verify' || command === 'remove') {
    if (names.some(name => !['project', 'json', 'target'].includes(name))) return;
    if (command === 'doctor') return values.target === undefined ? { command, project } as const : undefined;
    if (!z.uuid().safeParse(values.target).success) return;
    return { command, project, target: values.target! } as const;
  }
  if ((command !== 'plan' && command !== 'apply') || values.target !== undefined) return;
  const request = planRequest.safeParse({
    platform: values.platform, operations: values.operations?.split(','), testData: !!values['test-data'],
  });
  const device = values.device;
  if (!request.success || (device !== undefined && !/^[\w.:-]{1,128}$/.test(device))) return;
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && (!/^[1-9]\d{3,4}$/.test(values.port!) || port < 1024 || port > 65535)) return;
  const networkFile = values['network-policy'];
  if (networkFile !== undefined && (!networkFile.trim() || !request.data.operations.includes('network'))) return;
  const options = { project, request: request.data, device, networkFile };
  if (command === 'plan') return values.plan === undefined ? { command, ...options, port } as const : undefined;
  if (port && values.plan && /^[0-9a-f]{64}$/.test(values.plan))
    return { command, ...options, port, digest: values.plan } as const;
}

export async function setupCommand(args: string[], observations: Observations = {},
  resolveProject: (project: string) => string | Promise<string> = project => project): Promise<number> {
  const json = args.includes('--json');
  function print(value: unknown, code: number) {
    console.log(JSON.stringify(value, null, json ? undefined : 2));
    return code;
  }
  let options;
  try { options = parse(args); } catch { /* Do not echo arbitrary arguments. */ }
  if (!options) return print({ code: 'INVALID_SETUP_REQUEST',
    hint: 'doctor | plan --platform android|ios --operations inspect,network [--network-policy file] [--port n] [--test-data] [--device id] | apply with the plan options and --port n --plan digest | verify|remove --target uuid. Common options [--project path] [--json]' }, 2);
  try {
    const project = realpathSync(await resolveProject(options.project));
    if (options.command === 'doctor') {
      let report = await analyzeEmbedded({ project }, observations);
      const active = installations().filter(i => i.projectRoot === project)
        .map(({ installationId: targetId, policy, platform }) => ({ targetId, ...publicPolicy(policy), platform }));
      const installedExpo = active.length > 0 && exists(join(project, expoPluginPath));
      if (installedExpo) {
        try { report = await installedExpoReport(project, observations); }
        catch {
          report.checks.push({ name: 'installation', state: 'limited', reason: 'Could not verify the managed Expo files.',
            hint: 'Check the installation and any interrupted prebuild before rebuilding.' });
        }
      }
      const trace = installedExpo || report.js?.expo ? { android: [], ios: [] } : { android: traceSites(project, 'android'), ios: traceSites(project, 'ios') };
      return print({ ...report, active, trace }, active.length || report.android.input || report.ios.input ? 0 : 1);
    }
    if ('target' in options) {
      if (options.command === 'remove') return print(await remove(project, options.target), 0);
      const result = await verify(project, options.target);
      return print(result, result.ready ? 0 : 1);
    }
    const { networkFile, device } = options;
    const request = networkFile ? { ...options.request, ...readNetwork(networkFile) } : options.request;
    if (options.command === 'apply') return print(await apply(project, { ...options, request }, observations), 0);
    const { port } = options;
    if (port && exists(join(project, '.rnbox/embedded'))) overlap();
    const devices = device ? { [request.platform]: device } : {};
    const plan = planEmbedded(await analyzeEmbedded({ project, devices }, observations), request);
    if (!port && plan.adapter) checkTraceSites(project, plan.adapter);
    if (!port || !plan.adapter) return print(publicPlan(plan), plan.state === 'candidate' ? 0 : 1);
    const store = new Store(project);
    const { digest, files } = await store.exclusive(async state => {
      if (state) overlap();
      store.available();
      return prepare(project, plan, port, device, undefined, standaloneState(store)?.identity);
    }, { preview: true });
    return print({ ...publicPlan(plan), port, digest, files: files.map(({ path, before }) => ({
      path, action: before === null ? 'create' : 'insert',
    })) }, 0);
  } catch (error) {
    if (error instanceof AppError) return print({ code: error.code, hint: error.hint, outcome: error.outcome }, 1);
    if (error instanceof SetupError) return print({ code: error.code, hint: error.hint, file: error.file }, 1);
    if (['apply', 'remove', 'verify'].includes(options.command))
      return print({ code: 'SETUP_FAILED', hint: 'Check inputs, permissions and the journal. If interrupted, repeat the same command.' }, 1);
    return print({ code: 'SETUP_ANALYSIS_FAILED', hint: 'Check access to the project directory and verify adapter inputs.' }, 1);
  }
}
