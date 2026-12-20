import type { DiagnosticEvent } from './events.js';
import type { DiagnosticResult } from './history.js';

function describe(event: DiagnosticEvent) {
  const lines = [
    `#${event.seq} [${event.platform} · ${event.scope} · ${event.source}/${event.stage}] ${event.level} ${event.code} — ${event.reason}`,
    `  ${event.hint} Повтор — ${event.retryable ? 'да' : 'нет'}.`,
  ];
  if (event.outcome) lines.push(`  ${event.operation} — ${event.outcome}`);
  if (event.logDropped) lines.push(`  Пропущено сообщений console.log — ${event.logDropped}`);
  if (event.dropped) lines.push(`  Источник пропустил ${event.dropped} событий`);
  for (const frame of event.frames ?? []) lines.push('  ' + [frame.file, frame.line, frame.column].filter(Boolean).join(':'));
  return lines.join('\n');
}

export function diagnosticText(report: DiagnosticResult): string {
  if (!report.ok) return [report.code, report.reason, 'health' in report && report.health.status].filter(Boolean).join(' — ');
  const { hostRunId, sessionId, generation } = report.address;
  const lines = [`${hostRunId}/${sessionId} · поколение ${generation}`];
  if ('events' in report) {
    if (report.lost) lines.push(`Вытеснено записей общего журнала — ${report.lost}`);
    lines.push(...[...report.events, ...report.shared].sort((a, b) => a.seq - b.seq).map(describe));
    lines.push(`Курсор ${report.nextCursor}${report.hasMore ? ' · есть ещё' : ''}${report.ended ? ' · завершено' : ''}`);
  } else {
    lines.push(`${report.platform} · ${report.status} · ${report.phase} · устройство ${report.device} · наблюдение ${report.coverage}`);
    if (report.lastConfirmed) lines.push('Последнее подтверждение — ' + report.lastConfirmed.op);
    lines.push(...report.active.map(describe));
    if (report.sharedActive.length) lines.push('Активные общие сбои', ...report.sharedActive.map(describe));
    if (report.lastFailure && !report.active.some(event => event.seq === report.lastFailure?.seq)) {
      lines.push('Последний сбой', describe(report.lastFailure));
    }
    if ('last' in report) {
      if (report.resources) {
        lines.push('Ресурсы — ' + Object.entries(report.resources).map(([key, value]) => key + ' ' + value).join(', '));
      }
      lines.push('Последние наблюдения', JSON.stringify(report.last, null, 2), 'История', ...report.recent.map(describe));
      if (report.shared.length) lines.push('Общие события', ...report.shared.map(describe));
      for (const attempt of report.attempts) lines.push('Попытка ' + attempt.runtimeId, ...attempt.events.map(describe));
    }
  }
  return lines.join('\n');
}
