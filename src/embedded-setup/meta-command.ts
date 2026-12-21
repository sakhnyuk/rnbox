import { parseArgs } from 'node:util';
import { AppError } from '@rnbox/client';
import { projectRoot } from '../app/registry.js';
import { SetupError } from './changes.js';
import { manageMeta } from './meta.js';

const help = `rnbox skills meta plan [--legacy]
rnbox skills meta apply --plan <digest> [--legacy]
rnbox skills meta remove
Common options [--project path] [--json] [--help]
Check the action and owner in plan. Repeat the same options for apply.
remove only removes a standalone installation. Before reverting to the old CLI,
finish any interrupted operation and restore the Embedded guide with
plan --legacy and apply --legacy --plan <digest>.`;

function parse(args: string[]) {
  const { values, positionals, tokens } = parseArgs({
    args, allowPositionals: true, tokens: true, options: {
      project: { type: 'string' }, json: { type: 'boolean' }, legacy: { type: 'boolean' },
      plan: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
  });
  const names = tokens.filter(t => t.kind === 'option').map(t => t.name);
  if (names.length !== new Set(names).size || names.length + positionals.length !== tokens.length ||
      positionals.length > 1 || !(values.project ?? '.').trim()) return;
  const [command] = positionals;
  if (values.help && !command) return { help };
  if (command !== 'plan' && command !== 'apply' && command !== 'remove') return;
  if (command === 'remove' && values.legacy || command !== 'apply' && values.plan !== undefined) return;
  if (values.help) return { help };
  if (command === 'apply' && !/^[a-f0-9]{64}$/.test(values.plan ?? '')) return;
  return { command, project: values.project, legacy: !!values.legacy, digest: values.plan } as const;
}

export async function metaCommand(args: string[]): Promise<number> {
  const json = args.includes('--json');
  const op = 'skills meta';
  function failure(code: string, hint: string, status = 1) {
    if (json) console.log(JSON.stringify({ ok: false, op, error: { code, hint } }));
    else console.error(code, hint);
    return status;
  }
  let options;
  try { options = parse(args); } catch { /* Never echo arguments. */ }
  if (!options) return failure('META_USAGE', help, 2);
  try {
    const result = 'help' in options ? { help } : await manageMeta(projectRoot(options.project), options);
    if (json) console.log(JSON.stringify({ ok: true, op, result }));
    else console.log('help' in result ? help : [result.action, result.owner, result.path, result.digest].join(' '));
    return 0;
  } catch (error) {
    if (error instanceof SetupError || error instanceof AppError) return failure(error.code, error.hint);
    return failure('META_FAILED', 'Check the project directory, permissions and journal. If interrupted, repeat the same command.');
  }
}
