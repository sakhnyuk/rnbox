import type { DiagnosticEvent } from './events.js';
import type { DiagnosticResult } from './history.js';

function describe(event: DiagnosticEvent) {
  const lines = [
    `#${event.seq} [${event.platform} · ${event.scope} · ${event.source}/${event.stage}] ${event.level} ${event.code} — ${event.reason}`,
    `  ${event.hint} Retryable — ${event.retryable ? 'yes' : 'no'}.`,
  ];
  if (event.outcome) lines.push(`  ${event.operation} — ${event.outcome}`);
  if (event.logDropped) lines.push(`  Dropped console.log messages — ${event.logDropped}`);
  if (event.dropped) lines.push(`  The source dropped ${event.dropped} events`);
  for (const frame of event.frames ?? []) lines.push('  ' + [frame.file, frame.line, frame.column].filter(Boolean).join(':'));
  return lines.join('\n');
}

export function diagnosticText(report: DiagnosticResult): string {
  if (!report.ok) return [report.code, report.reason, 'health' in report && report.health.status].filter(Boolean).join(' — ');
  const { hostRunId, sessionId, generation } = report.address;
  const lines = [`${hostRunId}/${sessionId} · generation ${generation}`];
  if ('events' in report) {
    if (report.lost) lines.push(`Shared log entries evicted — ${report.lost}`);
    lines.push(...[...report.events, ...report.shared].sort((a, b) => a.seq - b.seq).map(describe));
    lines.push(`Cursor ${report.nextCursor}${report.hasMore ? ' · more available' : ''}${report.ended ? ' · ended' : ''}`);
  } else {
    lines.push(`${report.platform} · ${report.status} · ${report.phase} · device ${report.device} · coverage ${report.coverage}`);
    if (report.lastConfirmed) lines.push('Last confirmation — ' + report.lastConfirmed.op);
    lines.push(...report.active.map(describe));
    if (report.sharedActive.length) lines.push('Active shared failures', ...report.sharedActive.map(describe));
    if (report.lastFailure && !report.active.some(event => event.seq === report.lastFailure?.seq)) {
      lines.push('Last failure', describe(report.lastFailure));
    }
    if ('last' in report) {
      if (report.resources) {
        lines.push('Resources — ' + Object.entries(report.resources).map(([key, value]) => key + ' ' + value).join(', '));
      }
      lines.push('Recent observations', JSON.stringify(report.last, null, 2), 'History', ...report.recent.map(describe));
      if (report.shared.length) lines.push('Shared events', ...report.shared.map(describe));
      for (const attempt of report.attempts) lines.push('Attempt ' + attempt.runtimeId, ...attempt.events.map(describe));
    }
  }
  return lines.join('\n');
}
