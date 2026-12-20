import { DiagnosticError, type EnvironmentIssue } from './build/diagnostics.js';
import { once } from 'node:events';
import { diagnosticText } from './diagnostics/format.js';
import type { DiagnosticResult } from './diagnostics/history.js';
import { parseArgs } from 'node:util';
import { VisualError, rectSchema } from './visual-api.js';
import { Client } from './client.js';
import { commandSchema, isDiagnostic, type Command } from './commands.js';
import { doctor } from './doctor.js';
import { setupCommand } from './embedded-setup/index.js';
import { appCommand } from './app-cli/index.js';
import { boundMode, projectRoot } from './app/registry.js';
import { cacheEntries, cacheRoot } from './build/cache.js';
import { platformAdapter } from './build/platform.js';
import { buildProject, platformDoctor } from './build/service.js';
import { sessionUpdates } from './session-updates.js';

const usage = `Инструкции для агента
rnbox skills [install|debug|network|e2e|performance|sessions|visual] [--json]
rnbox skills meta plan | apply --plan <digest> | remove [--project <path>] [--json]
rnbox updates [--connected] [--json]

Приложение Embedded или Hosted
rnbox status | inspect
rnbox press | owners --test-id <id>
rnbox fill --test-id <id> (--stdin | --text <value>)
rnbox wait --test-id <id> [--absent | --text <text> | --value <value>]
rnbox react [--test-id <id>]
rnbox network [read|clear]
rnbox profile [start|read|stop]
rnbox logs | errors [--since <n>] [--history-id <id>]
Общие параметры
  [--project <path>] [--target <id> | --session <name>] [--test-data] [--timeout-ms <n>] [--json]
Переменная RNBOX_CONTEXT закрепляет приложение за задачей. Явный выбор действует на один вызов.

Network Inspector в Embedded Debug
Для всех команд требуется привязка RNBOX_CONTEXT и разрешённый профиль. Подробности в rnbox skills network.
rnbox network start --capture details --policy <name> [--extensions correlation,transport] [--duration-ms <n>]
rnbox network list [--limit <n>]
rnbox network get <ref> [--payload | --response] [--select <pointer>] [--headers] [--initiator] [--timing] [--correlation] [--transport]
rnbox network wait | watch | waterfall
rnbox network stop
rnbox network clear --details
Фильтры list, wait, watch и waterfall
  [--since <cursor>] [--action <uuid>] [--method <method>] [--status <code|class>] [--url <fragment>] [--failed] [--pending] [--slower-than <ms>]

Подготовка Embedded
rnbox embedded doctor [--project <path>] [--json]
rnbox embedded plan --platform android|ios --operations <list> [--port <n>] [--network-policy <file>]
  [--test-data] [--project <path>] [--device <id>] [--json]
rnbox embedded apply --platform android|ios --operations <list> --port <n> --plan <digest>
  [--network-policy <file>] [--test-data] [--project <path>] [--device <id>] [--json]
rnbox embedded verify | remove --target <id> [--project <path>] [--json]
rnbox embedded start | stop [--project <path>] [--target <id>] [--platform android|ios] [--json]

Управление Hosted и команды с указанием сессии
rnbox doctor [--project <path>] [--platform android|ios [--host auto|managed|injected]] [--device <id>] [--json]
rnbox build | start --platform android|ios [--host auto|managed|injected] [--project <path>] [--device <id>]
rnbox cache list | prune
rnbox start | stop | session list
rnbox session create <name> [--project <path>] [--require-isolated <resource,...>]
rnbox session reset <name> [--require-isolated <resource,...>]
Ресурсы для --require-isolated — asyncStorage, mmkv, files, cookies, network.
rnbox session destroy | hide | unpin | back <name>
rnbox show <name> [--switch] [--pin]
rnbox screenshot <name> [--test-id <id> | --ref <json>] [--wait stable] --out <file.png>
rnbox diff <before.png> <after.png> --out <diff.png> [--mask <json>] [--threshold <0..255>] [--max-diff-pixels <n>]
rnbox panel
rnbox inspect <name> [--react]
rnbox react <name> [--test-id <id> | --ref <json>] [--component <name>]
rnbox profile <name> [start|read|stop]
rnbox network <name> [read|clear]
rnbox press <name> (--test-id <id> | --ref <json>)
rnbox fill <name> (--test-id <id> | --ref <json>) --text <value>
rnbox errors <name> [--since <n>]
rnbox logs <name> [--since <n>] [--follow]
rnbox health | diagnose <name>
rnbox wait <name> --healthy
rnbox wait <name> [--test-id <id>] [--text <value>] [--route <name>]
  [--value <value> | --changed-from <value> | --absent] [--visibility visible|hidden]
rnbox trace <name> press|fill|back [аргументы действия] [--until <text>]
  [--until-test-id <id>] [--until-route <name>] [--until-value <value>]
  [--until-visibility visible|hidden] [--until-absent] [--until-changed-from <value>]
Вместо имени можно задать --host-run-id <run> --session-id <id> --generation <n>.
Сессионные команды принимают --timeout-ms <n>. Для JSON вместо интерактивной panel используйте session list --json.`;

function parse(args: string[]) {
  return parseArgs({
    args, allowPositionals: true,
    options: {
      'require-isolated': { type: 'string', multiple: true },
      since: { type: 'string' }, follow: { type: 'boolean' }, healthy: { type: 'boolean' },
      switch: { type: 'boolean' }, pin: { type: 'boolean' }, wait: { type: 'string' }, out: { type: 'string' },
      mask: { type: 'string' }, threshold: { type: 'string' }, 'max-diff-pixels': { type: 'string' },
      'test-id': { type: 'string' }, text: { type: 'string' }, ref: { type: 'string' },
      react: { type: 'boolean' }, component: { type: 'string' }, route: { type: 'string' },
      value: { type: 'string' }, 'changed-from': { type: 'string' }, visibility: { type: 'string' },
      absent: { type: 'boolean' }, until: { type: 'string' }, 'until-test-id': { type: 'string' },
      'until-route': { type: 'string' }, 'until-value': { type: 'string' }, 'until-absent': { type: 'boolean' },
      'until-visibility': { type: 'string' }, 'until-changed-from': { type: 'string' },
      host: { type: 'string' }, project: { type: 'string' }, device: { type: 'string' }, json: { type: 'boolean' }, platform: { type: 'string' },
      'host-run-id': { type: 'string' }, 'session-id': { type: 'string' },
      generation: { type: 'string' }, 'timeout-ms': { type: 'string' },
    },
  });
}

function command({ positionals, values }: ReturnType<typeof parse>): Command | 'start' | 'doctor' {
  const [first, second, third] = positionals;
  const session = first === 'session';
  const op = session ? second : first;
  const { 'host-run-id': hostRunId, 'session-id': sessionId, generation, 'timeout-ms': budget,
    'require-isolated': isolation, json, project, device, platform, host, out, wait, since, 'test-id': testID, ref, text, 'changed-from': changedFrom,
    until, 'until-test-id': untilID, 'until-route': untilRoute, 'until-value': untilValue,
    'until-visibility': untilVisibility, 'until-absent': untilAbsent, 'until-changed-from': untilChanged,
    ...other } = values;
  if (isolation && (isolation.length !== 1 || (op !== 'create' && op !== 'reset'))) throw new Error(usage);
  const policy = isolation ? { requireIsolated: isolation[0]!.split(',') } : {};
  if (since !== undefined && (!['errors', 'logs'].includes(op ?? '') || !/^\d+$/.test(since))) throw new Error(usage);
  const explicit = hostRunId !== undefined || sessionId !== undefined || generation !== undefined;
  const name = explicit ? undefined : session ? third : second;
  const suffix = positionals.slice((session ? 2 : 1) + (explicit ? 0 : 1));
  const timeoutMs = budget === undefined ? undefined : Number(budget);
  const extra = Object.keys(other).length || testID !== undefined || ref !== undefined ||
    text !== undefined || changedFrom !== undefined;
  const hasUntil = Object.keys(values).some(k => k.startsWith('until'));
  if (op === 'withDevice' || (op === 'screenshot' ? !out?.trim() || (wait !== undefined && wait !== 'stable')
    : out !== undefined || wait !== undefined)) throw new Error(usage);
  if (!op || suffix.length > (['profile', 'network', 'trace'].includes(op) ? 1 : 0) ||
      session !== ['create', 'reset', 'destroy', 'list'].includes(op) ||
      (extra && ['doctor', 'start', 'stop', 'list', 'create'].includes(op)) ||
      (hasUntil && op !== 'trace') || (explicit && op === 'create') ||
      (device !== undefined && (op !== 'doctor' || !device)) ||
      (project !== undefined && (!['doctor', 'create'].includes(op) || !project))) {
    throw new Error(usage);
  }
  if (op === 'doctor' || op === 'start' || op === 'stop' || op === 'list') {
    if (name !== undefined || explicit || timeoutMs !== undefined) throw new Error(usage);
    return op === 'doctor' || op === 'start' ? op : { op };
  }
  if (op === 'create') {
    if (explicit || !name) throw new Error(usage);
    const result = commandSchema.safeParse({ op, name, project: values.project ?? '.', timeoutMs, ...policy });
    if (!result.success) throw new Error(usage);
    return result.data;
  }
  const target = explicit ? { hostRunId, sessionId, generation: Number(generation) } : name;
  let reference: unknown;
  if (ref !== undefined) {
    try { reference = JSON.parse(ref); } catch { throw new Error('Некорректный JSON ссылки'); }
  }
  const args = {
    ...other, ...(since !== undefined && { since: Number(since) }), ...(testID !== undefined && { testID }), ...(text !== undefined && { text }),
    ...(ref !== undefined && { ref: reference }), ...(changedFrom !== undefined && { changedFrom }),
  };
  const fields = op === 'trace' ? {
    action: { op: suffix[0], ...args },
    ...(hasUntil && { until: { testID: untilID, text: until, route: untilRoute, value: untilValue,
      visibility: untilVisibility, absent: untilAbsent, changedFrom: untilChanged } }),
  } : { ...args, ...((op === 'profile' || op === 'network') && { mode: suffix[0] ?? 'read' }) };
  const command = commandSchema.safeParse({ op, target, timeoutMs, ...fields, ...policy });
  if (!command.success) throw new Error(usage);
  return command.data;
}

function describeIssue(issue: EnvironmentIssue) {
  const candidates = issue.candidates?.length ? ' ' + issue.candidates.join(', ') : '';
  return '[' + issue.platform + '/' + issue.stage + '] ' + issue.code + ' — ' + issue.reason +
    ' ' + issue.hint + ' Повтор — ' + (issue.retryable ? 'да' : 'нет') + '.' + candidates;
}

export async function main(args: string[]): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(usage);
    return 0;
  }
  if (args[0] === 'embedded' && ['doctor', 'plan', 'apply', 'verify', 'remove'].includes(args[1] ?? ''))
    return setupCommand(args.slice(1), {}, projectRoot);
  const code = await appCommand(args);
  if (code !== undefined) return code;
  try {
    const parsed = parse(args);
    const { values, positionals } = parsed;
    const [op, action] = positionals;
    const host = values.host;
    if (host !== undefined && (!values.platform || !['doctor', 'build', 'start'].includes(op ?? '') ||
        (host !== 'auto' && host !== 'managed' && host !== 'injected'))) throw new Error(usage);
    const client = new Client();
    if (op === 'panel') {
      if (positionals.length !== 1 || Object.keys(values).length) throw new Error(usage);
      await client.panel();
      return 0;
    }
    if (op === 'diff') {
      const after = positionals[2];
      const { out, mask, threshold, 'max-diff-pixels': limit } = values;
      if (!action || !after || !out?.trim() || positionals.length !== 3 ||
          Object.keys(values).some(k => !['out', 'json', 'mask', 'threshold', 'max-diff-pixels'].includes(k)) ||
          (threshold !== undefined && (!/^\d+$/.test(threshold) || Number(threshold) > 255)) ||
          (limit !== undefined && (!/^\d+$/.test(limit) || !Number.isSafeInteger(Number(limit))))) throw new Error(usage);
      let regions;
      if (mask !== undefined) {
        try { regions = rectSchema.array().max(128).parse(JSON.parse(mask)); }
        catch { throw new VisualError('INVALID_OPTIONS', 'Ожидается JSON-массив прямоугольников --mask'); }
      }
      const result = await client.diff({ before: action, after, out, ...(regions && { mask: regions }),
        ...(threshold !== undefined && { threshold: Number(threshold) }),
        ...(limit !== undefined && { maxDiffPixels: Number(limit) }) });
      console.log(JSON.stringify({ ok: true, op, ...result }, null, values.json ? 0 : 2));
      return result.match ? 0 : 1;
    }
    if (op === 'cache') {
      if (positionals.length !== 2 || (action !== 'list' && action !== 'prune') ||
          Object.keys(values).some(k => k !== 'json')) throw new Error(usage);
      const entries = await cacheEntries(cacheRoot(), action === 'prune');
      console.log(JSON.stringify({ ok: true, op: 'cache', action, entries }, null, values.json ? 0 : 2));
      return 0;
    }
    const platform = values.platform;
    if (platform !== undefined) {
      if ((platform !== 'android' && platform !== 'ios') || positionals.length !== 1 ||
          !['doctor', 'build', 'start'].includes(op ?? '') || values.device === '' || values.project === '' ||
          Object.keys(values).some(k => !['json', 'platform', 'device', 'project', 'host'].includes(k))) throw new Error(usage);
      if (op !== 'doctor') {
        const result = await buildProject(values.project ?? '.', await platformAdapter(platform),
          op === 'start', values.device, client, undefined, host);
        if (op === 'start') await sessionUpdates();
        console.log(JSON.stringify(result, null, values.json ? 0 : 2));
        return 0;
      }
    }
    const input = command(parsed);
    if (input === 'doctor') {
      const report = platform ? await platformDoctor(values.project ?? '.', await platformAdapter(platform), values.device, host)
        : await doctor(values);
      if (values.json) console.log(JSON.stringify(report));
      else console.log(`RNBox doctor — ${report.project} — ${report.ok ? 'OK' : 'ошибка'}`);
      if (!values.json && report.host) console.log(`host: ${report.host.selected ?? '—'} (${report.host.reason})`);
      for (const check of report.checks) {
        if (!check.ok) console.error(check.name + ': ' + (check.issue ? describeIssue(check.issue) : check.reason));
        else if (!values.json) console.log(`${check.name}: ${check.value}`);
      }
      return report.ok ? 0 : 1;
    }
    if (input !== 'start' && input.op === 'stop' && process.env.RNBOX_CONTEXT !== undefined) {
      let mode;
      try { mode = boundMode(process.env.RNBOX_CONTEXT); } catch { /* Unknown contexts cannot authorize stop. */ }
      if (mode !== 'hosted') {
        const code = mode === 'embedded' ? 'EMBEDDED_CONTEXT' : 'CONTEXT_LOST';
        const reason = 'Не подтверждён контекст Hosted. Команда остановки не отправлена.';
        const hint = mode === 'embedded' ? 'Для остановки слушателя используйте rnbox embedded stop.'
          : 'Проверьте каталог проекта и RNBOX_CONTEXT.';
        if (values.json) console.log(JSON.stringify({ ok: false, code, outcome: 'rejected', reason, hint }));
        else console.error(reason, hint);
        return 2;
      }
    }
    if (input !== 'start' && isDiagnostic(input)) {
      const controller = new AbortController();
      const cancel = () => controller.abort();
      process.once('SIGINT', cancel);
      process.once('SIGTERM', cancel);
      try {
        const print = async (report: DiagnosticResult) => {
          const text = values.json ? JSON.stringify(report) : diagnosticText(report);
          if (!process.stdout.write(text + '\n')) await once(process.stdout, 'drain', { signal: controller.signal });
        };
        if (input.op === 'logs' && input.follow) {
          for await (const page of client.followLogs(input.target, {
            since: input.since, timeoutMs: input.timeoutMs, signal: controller.signal,
          })) {
            await print(page);
            if (!page.ok) return 1;
          }
          return 0;
        }
        const result = await client.request(input, controller.signal) as DiagnosticResult;
        await print(result);
        return result.ok ? 0 : 1;
      } catch (error) {
        if (controller.signal.aborted) return 130;
        throw error;
      } finally {
        process.off('SIGINT', cancel);
        process.off('SIGTERM', cancel);
      }
    }
    const result = input === 'start' ? await client.start() : input.op === 'screenshot'
      ? await client.screenshot(input.target, { out: values.out!, timeoutMs: input.timeoutMs, testID: input.testID, ref: input.ref })
      : await client.request(input);
    if (result.ok && (input === 'start' || input.op === 'create')) await sessionUpdates();
    if (values.json) console.log(JSON.stringify(result));
    else if (result.ok) {
      if (result.op === 'start') console.log(`RNBox PID ${result.pid}\n${result.connectUrl}`);
      else if (result.op === 'list' && !result.host) console.log('Ожидается подключение хоста');
      else console.log(JSON.stringify(result, null, 2));
    }
    if (!result.ok) {
      if (!values.json && 'error' in result && result.error.diagnostics) console.error(JSON.stringify(result, null, 2));
      else console.error('reason' in result ? result.reason : result.error.code + ': ' + result.error.reason);
    }
    return result.ok ? 0 : 1;
  } catch (error) {
    if (error instanceof DiagnosticError) {
      if (args.includes('--json')) console.log(JSON.stringify({ ok: false, ...error.issue, host: error.host }));
      console.error(describeIssue(error.issue));
      return 1;
    }
    const reason = error instanceof Error && 'code' in error && String(error.code).startsWith('ERR_PARSE_ARGS')
      ? usage : error instanceof Error ? error.message : 'Ошибка команды';
    if (args.includes('--json')) console.log(JSON.stringify({ ok: false, reason,
      ...(error instanceof VisualError && { code: error.code }) }));
    console.error(reason);
    return 2;
  }
}
