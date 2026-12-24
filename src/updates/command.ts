import type { GetUpdateInput, UpdateReport } from './evaluate.js';
import { stableSource } from './source.js';
import { checkUpdates } from './service.js';

const help = `rnbox updates [--connected] [--json] [--help]
Check package versions without installing anything. Add --connected to check the current target protocol.
The stable channel uses ${stableSource} by default.
Set RNBOX_UPDATE_SOURCE to override it. Other RNBOX_UPDATE_CHANNEL values require a source.
Set RNBOX_NO_UPDATE_CHECK=1 to disable checks.`;

function describe(report: UpdateReport) {
  const lines = [`Release metadata — ${report.state}`];
  const b = report.bridge;
  lines.push(b === 'unknown' ? 'Protocol unverified.' :
    `${b.mode} — protocol ${b.protocol}, supported ${b.supported} (${b.state})`);
  for (const issue of report.issues) lines.push(`${issue.package} — ${issue.code}`);
  for (const i of report.items)
    lines.push(`${i.package} ${i.current} → ${i.target} — ${i.level} (${i.reason}${i.operation ? ', ' + i.operation : ''}), rebuild ${i.rebuild}`);
  return lines.join('\n');
}

export async function updatesCommand(args: string[], getInput: GetUpdateInput): Promise<number> {
  const json = args.includes('--json');
  const connected = args.includes('--connected');
  const usage = args.includes('--help') || args.includes('-h');
  function fail(status: number, code: string, message: string) {
    if (json) console.log(JSON.stringify({ ok: false, op: 'updates', error: { code, message } }));
    else console.error(message);
    return status;
  }
  if (args.length !== Number(json) + Number(connected) + Number(usage))
    return fail(2, 'UPDATES_USAGE', help);
  try {
    const result = usage ? { help } : await checkUpdates(await getInput({ connected }));
    console.log(json ? JSON.stringify({ ok: true, op: 'updates', result }) : 'help' in result ? help : describe(result));
    return 0;
  } catch { return fail(1, 'UPDATES_UNAVAILABLE', 'Could not check the installed packages.'); }
}
